/**
 * `send --expect-reply`: the sender of an inform says an answer is wanted, so the
 * recipient owes one exactly as for a query, gets one follow-up if it stays unanswered,
 * and the sender can see it is still open. A plain inform stays what it always was.
 *
 * Time is a fake clock handed to the broker and the sweeper, so the follow-up interval
 * is exercised without waiting.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Registry } from "../src/broker/registry.ts";
import { Router } from "../src/broker/router.ts";
import { startBroker, type BrokerHandle } from "../src/broker/server.ts";
import { sweepReplyDeadlines } from "../src/broker/sweeper.ts";
import { Client } from "../src/client.ts";
import { run } from "../src/cli.ts";
import { applyPush, decidePush, markReplyWindows } from "../src/hooks/stop.ts";
import { holdsAskPhrase, owesReply } from "../src/owed.ts";
import type { Request, Response } from "../src/protocol.ts";
import { MemoryBackend } from "../src/storage/memoryBackend.ts";
import { SqliteBackend } from "../src/storage/sqliteBackend.ts";
import type { StorageBackend } from "../src/storage/base.ts";

const tmpSock = (): string => `/tmp/cipc-er-${process.pid}-${Math.random().toString(36).slice(2, 10)}.sock`;

const PLAIN = "migration is pushed, branch is green";

describe("holdsAskPhrase: wording that asks without a question mark", () => {
  test("catches the usual ask phrases", () => {
    for (const body of [
      "Pushed it. Please confirm the migration ran on your side.",
      "let me know when the build is done",
      "Could you look at the parser",
      "waiting on you for the go-ahead",
      "need your approval before I merge",
    ]) {
      expect(holdsAskPhrase(body)).toBe(true);
    }
  });

  test("leaves plain announcements, code, links and explicit no-reply alone", () => {
    expect(holdsAskPhrase(PLAIN)).toBe(false);
    expect(holdsAskPhrase("see `let me know` in the log")).toBe(false);
    expect(holdsAskPhrase("details at https://x.test/can-you-see-this")).toBe(false);
    expect(holdsAskPhrase("let me know is the name of the file. No reply needed.")).toBe(false);
  });
});

for (const [name, make] of [
  ["MemoryBackend", () => new MemoryBackend()],
  ["SqliteBackend", () => new SqliteBackend(":memory:")],
] as [string, () => StorageBackend][]) {
  describe(`send --expect-reply on an inform · ${name}`, () => {
    let broker: BrokerHandle;
    let client: Client;
    let backend: StorageBackend;
    let clock = 1000;
    let idn = 0;
    const nid = (): string => `msg-n${++idn}`;

    beforeEach(async () => {
      clock = 1000;
      idn = 0;
      backend = make();
      const registry = new Registry(backend, () => clock, { idleS: 300, offlineS: 1800 });
      const router = new Router(backend, registry, () => clock, () => `msg-${++idn}`, null, () => {}, {}, false, 100, 200);
      broker = startBroker({ router, socketPath: tmpSock() });
      client = new Client(broker.socketPath);
      await client.register("alice", { sessionId: "sA", cwd: "/a" });
      await client.register("bob", { sessionId: "sB", cwd: "/b" });
    });
    afterEach(() => broker.stop());

    test("a plain inform is unchanged: nothing owed, nothing chased", async () => {
      const s = await client.send({ from: "alice", to: "bob", kind: "inform", body: PLAIN });
      expect(s.owed).toBe(false);
      expect(s.replyByS).toBeNull();
      expect(backend.getAwaiting(s.msgId)).toBeNull();
      const inbox = (await client.check("bob")).messages as { id: string; kind: string; body: string; contextPtr: unknown }[];
      expect(owesReply(inbox[0]! as never)).toBe(false);
      expect(inbox[0]!.contextPtr).toBeNull();
    });

    test("a question in a wake notice never opens an obligation", async () => {
      const s = await client.send({ from: "alice", to: "bob", kind: "inform", body: "What changed? Report ready.", wake: true });
      expect(s.owed).toBe(false);
      expect((await client.status(s.msgId, "alice")).awaiting).toBeNull();
      expect(owesReply((await client.check("bob")).messages[0])).toBe(false);
    });

    test("with the flag, an inform that holds no question is owed and chased on the default clock", async () => {
      const s = await client.send({ from: "alice", to: "bob", kind: "inform", body: PLAIN, expectReply: true });
      expect(s.owed).toBe(true);
      expect(s.replyByS).toBe(100);
      expect(backend.isAwaitingOpen(s.msgId)).toBe(true);
      const msg = ((await client.check("bob")).messages as Parameters<typeof owesReply>[0][])[0]!;
      expect(owesReply(msg)).toBe(true);
    });

    test("--follow-up (replyByS) sets the follow-up interval", async () => {
      const s = await client.send({ from: "alice", to: "bob", kind: "inform", body: PLAIN, expectReply: true, replyByS: 600 });
      expect(s.replyByS).toBe(600);
      expect(backend.getAwaiting(s.msgId)?.replyByS).toBe(600);
    });

    test("an explicit no-reply phrase does not beat the flag: the sender asked", async () => {
      const s = await client.send({ from: "alice", to: "bob", kind: "inform", body: "FYI only, but do tell me", expectReply: true });
      expect(s.owed).toBe(true);
    });

    test("a project lane can be asked too: the first session to answer settles it", async () => {
      const s = await client.send({ from: "alice", to: "proj:/b", kind: "inform", body: PLAIN, expectReply: true });
      expect(s.owed).toBe(true);
      expect(backend.isAwaitingOpen(s.msgId)).toBe(true);
    });

    test("a broadcast cannot be chased, so the flag is refused and nothing is sent", async () => {
      await expect(client.send({ from: "alice", to: "*", kind: "inform", body: PLAIN, expectReply: true })).rejects.toThrow(
        /broadcast/,
      );
      expect(backend.history({}).filter((m) => m.kind === "inform")).toHaveLength(0);
    });

    test("on a query it is redundant and harmless", async () => {
      const s = await client.send({ from: "alice", to: "bob", kind: "query", body: "which port", expectReply: true });
      expect(s.owed).toBe(true);
      const msg = ((await client.check("bob")).messages as { contextPtr: unknown }[])[0]!;
      expect(msg.contextPtr).toBeNull(); // the flag is only recorded on an inform
    });

    test("it shows in the digest's owed list for the recipient's session", async () => {
      const s = await client.send({ from: "alice", to: "bob", kind: "inform", body: PLAIN, expectReply: true });
      const d = (await client.digest("/b")) as { sessions: Record<string, { owed: { corr_id: string }[] }> };
      expect(d.sessions.sB?.owed.map((o) => o.corr_id)).toContain(s.msgId);
    });

    test("a service sender is a machine: the flag is not honoured, and the send says so", async () => {
      await client.register("bot", { sessionId: "svc:bot", cwd: "/x", service: true });
      const s = await client.send({ from: "bot", to: "bob", kind: "inform", body: PLAIN, expectReply: true });
      expect(s.owed).toBe(false);
      expect(backend.getAwaiting(s.msgId)).toBeNull();
    });

    test("unanswered, it is re-surfaced once when the follow-up interval passes, and that is recorded", async () => {
      const s = await client.send({ from: "alice", to: "bob", kind: "inform", body: PLAIN, expectReply: true });
      // just before the interval: nothing
      expect(sweepReplyDeadlines(backend, () => clock + 99, nid, 200)).toBe(0);
      // at the interval: one follow-up lands in bob's mailbox
      expect(sweepReplyDeadlines(backend, () => clock + 100, nid, 200)).toBe(1);
      const bobs = (await client.check("bob")).messages as { body: string; corrId?: string }[];
      expect(bobs.some((m) => m.corrId === s.msgId && m.body.includes("NUDGE") && m.body.includes(s.msgId))).toBe(true);
      expect(backend.getAwaiting(s.msgId)?.nudgedStage).toBe(1);
      // a second sweep does not nag again
      expect(sweepReplyDeadlines(backend, () => clock + 150, nid, 200)).toBe(0);
      // the sender can see it is still open, and that the follow-up went out
      const st = (await client.status(s.msgId, "alice")) as { awaiting: { state: string; followUp: string } };
      expect(st.awaiting).toMatchObject({ state: "open", followUp: "sent" });
      const asks = (await client.asksAll()) as { asks: { corr_id: string; nudge_stage: string }[] };
      expect(asks.asks.find((a) => a.corr_id === s.msgId)?.nudge_stage).toBe("nudge");
    });

    test("the sender is released after the grace window, and the ask stays answerable", async () => {
      const s = await client.send({ from: "alice", to: "bob", kind: "inform", body: PLAIN, expectReply: true });
      sweepReplyDeadlines(backend, () => clock + 100, nid, 200);
      sweepReplyDeadlines(backend, () => clock + 300, nid, 200);
      const alices = (await client.check("alice")).messages as { body: string }[];
      expect(alices.some((m) => m.body.includes("NO REPLY YET") && m.body.includes(s.msgId))).toBe(true);
      const st = (await client.status(s.msgId, "alice")) as { awaiting: { state: string; followUp: string } };
      expect(st.awaiting).toMatchObject({ state: "parked", followUp: "final" });
      const r = await client.reply({ from: "bob", corrId: s.msgId, body: "late, but here" });
      expect(r.terminal).toBe(true);
    });

    test("the answer settles it: status says answered and the sweeper leaves it alone", async () => {
      const s = await client.send({ from: "alice", to: "bob", kind: "inform", body: PLAIN, expectReply: true });
      await client.reply({ from: "bob", corrId: s.msgId, body: "checked, fine" });
      const st = (await client.status(s.msgId, "alice")) as { awaiting: { state: string } };
      expect(st.awaiting.state).toBe("responded");
      expect(sweepReplyDeadlines(backend, () => clock + 1000, nid, 200)).toBe(0);
    });

    test("status carries no awaiting for a plain inform", async () => {
      const s = await client.send({ from: "alice", to: "bob", kind: "inform", body: PLAIN });
      const st = (await client.status(s.msgId, "alice")) as { awaiting: unknown };
      expect(st.awaiting).toBeNull();
    });

    test("bob's turn-end hook blocks once, then only reminds: it never holds him forever", async () => {
      const s = await client.send({ from: "alice", to: "bob", kind: "inform", body: PLAIN, expectReply: true });
      const pending = (await client.check("bob")).messages as Parameters<typeof decidePush>[0];
      markReplyWindows(pending, await client.digest("/b"));
      const seen = new Set<string>();
      const first = decidePush(pending, "bob", (id) => seen.has(id));
      expect(first.kind).toBe("block");
      const applied = applyPush(first, (id) => (seen.add(id), true));
      expect(applied.kind).toBe("block");
      expect(decidePush(pending, "bob", (id) => seen.has(id)).kind).toBe("remind");
      // and a plain inform never turns his turn around
      const plain = await client.send({ from: "alice", to: "bob", kind: "inform", body: PLAIN });
      const both = (await client.check("bob")).messages as Parameters<typeof decidePush>[0];
      markReplyWindows(both, await client.digest("/b"));
      const idsBlocked = decidePush(both, "bob", () => false);
      expect(idsBlocked.kind === "block" && idsBlocked.mark).toEqual([s.msgId]);
      expect(idsBlocked.kind === "block" && idsBlocked.mark.includes(plain.msgId)).toBe(false);
    });

    test("a plain inform alone gives the turn-end hook nothing to do", async () => {
      await client.send({ from: "alice", to: "bob", kind: "inform", body: PLAIN });
      const pending = (await client.check("bob")).messages as Parameters<typeof decidePush>[0];
      expect(decidePush(pending, "bob", () => false).kind).toBe("none");
    });
  });
}

describe("claude-ipc send --expect-reply through the CLI", () => {
  let broker: BrokerHandle;
  let sock: string;
  let scratch: string;
  let seen: Request[] = [];
  let dropOwed = false;
  let errs: string[] = [];
  let logs: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  const origAlias = process.env.CLAUDE_IPC_ALIAS;
  let idn = 0;

  beforeEach(async () => {
    idn = 0;
    seen = [];
    errs = [];
    logs = [];
    dropOwed = false;
    const backend = new MemoryBackend();
    const registry = new Registry(backend, () => 1000, { idleS: 300, offlineS: 1800 });
    const real = new Router(backend, registry, () => 1000, () => `msg-${++idn}`, null, () => {}, {}, false, 300, 600);
    // The spy records what the CLI put on the wire, and can play a broker that predates
    // the flag by dropping the `owed` field from its answer.
    const spy = {
      handle: (req: Request): Response => {
        seen.push(req);
        const res = real.handle(req);
        if (dropOwed && req.op === "send" && res.ok) {
          const { owed: _owed, ...rest } = res.result as Record<string, unknown>;
          return { ok: true, result: rest };
        }
        return res;
      },
    } as unknown as Router;
    sock = tmpSock();
    broker = startBroker({ router: spy, socketPath: sock });
    scratch = mkdtempSync(join(tmpdir(), "ipc-er-"));
    // Default tokens dir (the isolated test home): the CLI reads the same one to act as alice.
    const c = new Client(sock);
    await c.register("alice", { sessionId: "sA", cwd: "/a" });
    await c.register("bob", { sessionId: "sB", cwd: "/b" });
    seen = [];
    console.log = (...a: unknown[]) => void logs.push(a.map(String).join(" "));
    console.error = (...a: unknown[]) => void errs.push(a.map(String).join(" "));
    process.env.CLAUDE_IPC_ALIAS = "alice";
  });
  afterEach(() => {
    console.log = origLog;
    console.error = origErr;
    if (origAlias === undefined) delete process.env.CLAUDE_IPC_ALIAS;
    else process.env.CLAUDE_IPC_ALIAS = origAlias;
    broker.stop();
    rmSync(scratch, { recursive: true, force: true });
  });

  const cli = (args: string[]) => run(args, { socketPath: sock });
  const sends = () => seen.filter((r) => r.op === "send").map((r) => r.args as Record<string, unknown>);

  test("--expect-reply and --follow-up reach the broker, and the contract says what was bought", async () => {
    expect(await cli(["send", "--to", "bob", "--from", "alice", "--expect-reply", "--follow-up", "10m", PLAIN])).toBe(0);
    expect(sends()[0]).toMatchObject({ kind: "inform", expectReply: true, replyByS: 600 });
    expect(errs.join("\n")).toContain("They get nudged at 10m");
    expect(errs.join("\n")).not.toContain("WARNING");
  });

  test("a plain inform sends no flag and prints no warning", async () => {
    expect(await cli(["send", "--to", "bob", "--from", "alice", PLAIN])).toBe(0);
    expect(sends()[0]).not.toHaveProperty("expectReply");
    expect(errs.join("\n")).not.toContain("warning");
    expect(errs.join("\n")).not.toContain("nudged");
  });

  test("an inform that reads like an ask but has no '?' warns and is NOT converted", async () => {
    expect(await cli(["send", "--to", "bob", "--from", "alice", "Pushed it. Please confirm the migration ran."])).toBe(0);
    expect(sends()[0]).not.toHaveProperty("expectReply");
    const err = errs.join("\n");
    expect(err).toContain("not owed");
    expect(err).toContain("--expect-reply");
    expect(err).toContain("--kind query");
  });

  test("an inform with a '?' is already owed, so no warning, just the contract", async () => {
    expect(await cli(["send", "--to", "bob", "--from", "alice", "Can you check the migration?"])).toBe(0);
    const err = errs.join("\n");
    expect(err).not.toContain("warning");
    expect(err).toContain("They get nudged at 5m");
  });

  test("--no-reply-expected on an ask-sounding inform sends no flag and opts out of any chase", async () => {
    expect(await cli(["send", "--to", "bob", "--from", "alice", "--no-reply-expected", "let me know if it breaks"])).toBe(0);
    expect(sends()[0]).toMatchObject({ replyByS: null });
    expect(sends()[0]).not.toHaveProperty("expectReply");
  });

  test("contradictory flags are refused before anything is sent", async () => {
    expect(await cli(["send", "--to", "bob", "--from", "alice", "--expect-reply", "--no-reply-expected", PLAIN])).toBe(2);
    expect(await cli(["send", "--to", "bob", "--from", "alice", "--follow-up", "5m", "--reply-by", "10m", PLAIN])).toBe(2);
    expect(await cli(["send", "--to", "bob", "--from", "alice", "--expect-reply", "--follow-up", "soon", PLAIN])).toBe(2);
    expect(sends().length).toBe(0);
  });

  test("a broker that dropped the flag is called out loudly, never read as success", async () => {
    dropOwed = true;
    expect(await cli(["send", "--to", "bob", "--from", "alice", "--expect-reply", PLAIN])).toBe(0);
    expect(errs.join("\n")).toContain("WARNING: --expect-reply was NOT recorded");
  });

  test("a broadcast with the flag fails loudly", async () => {
    const code = await cli(["send", "--to", "*", "--from", "alice", "--expect-reply", PLAIN]);
    expect(code).not.toBe(0);
    expect(errs.join("\n")).toContain("broadcast");
  });

  test("owed lists it for bob, and sent shows alice that it is still open", async () => {
    await cli(["send", "--to", "bob", "--from", "alice", "--expect-reply", PLAIN]);
    const id = "msg-1";
    logs = [];
    expect(await cli(["owed", "--as", "bob"])).toBe(0);
    expect(logs.join("\n")).toContain(`bob owes alice · inform ${id}`);
    logs = [];
    expect(await cli(["sent", id])).toBe(0);
    expect(logs.join("\n")).toContain("reply: still owed, follow-up not due yet");
  });
});
