import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Registry } from "../src/broker/registry.ts";
import { Router } from "../src/broker/router.ts";
import { startBroker, type BrokerHandle } from "../src/broker/server.ts";
import { Client } from "../src/client.ts";
import { formatRoster } from "../src/hooks/shared.ts";
import { decideBacklog, decidePush, markReplyWindows } from "../src/hooks/stop.ts";
import { MemoryBackend } from "../src/storage/memoryBackend.ts";

const tmpSock = (): string => `/tmp/cipc-${process.pid}-${Math.random().toString(36).slice(2, 10)}.sock`;
const ask = (id: string, kind: string, from = "backend", body = "run deploy") => ({ id, kind, fromAlias: from, body });

// P2 — turn-end push. decidePush is the pure core of the Stop hook: a waiting
// request/query blocks the turn exactly once, then degrades to a quiet reminder;
// an inform never blocks.
describe("P2 · Stop-hook turn-end push (V7)", () => {
  const never = (): boolean => false;

  test("the digest's reply window reaches the mail, end to end through the decision", () => {
    const digest = { sessions: { s1: { owed: [{ corr_id: "w1", reply_by_s: null }, { corr_id: "r1", reply_by_s: 300 }] } } };
    const wake = ask("w1", "request");
    const real = ask("r1", "request");
    markReplyWindows([wake, real], digest);
    const d = decidePush([wake, real], "me", never);
    expect(d.kind).toBe("block");
    if (d.kind === "block") expect(d.mark).toEqual(["r1"]);
  });

  test("a broadcast ask stays owed, since the digest has no ledger row for it", () => {
    const shout = { ...ask("b1", "request"), toAlias: "*" };
    markReplyWindows([shout], { sessions: { s1: { owed: [{ corr_id: "b1", reply_by_s: null }] } } });
    expect(decidePush([shout], "me", never).kind).toBe("block");
  });

  test("an unreadable digest leaves every ask owed", () => {
    const a = ask("m1", "request");
    markReplyWindows([a], null);
    expect(decidePush([a], "me", never).kind).toBe("block");
  });

  test("a gentle request never holds the turn and is never listed as awaited", () => {
    const gentle = { ...ask("g1", "request"), replyByS: 3600, contextPtr: { gentle: true } };
    expect(decidePush([gentle], "me", never).kind).toBe("none");
    expect(decidePush([gentle], "me", () => true).kind).toBe("none");
  });

  test("a request sent with no reply expected never holds the turn", () => {
    const wakeOnly = { ...ask("w1", "request"), replyByS: null };
    expect(decidePush([wakeOnly], "me", never).kind).toBe("none");
    const waiting = { ...ask("r1", "request"), replyByS: 300 };
    const d = decidePush([wakeOnly, waiting], "me", never);
    expect(d.kind).toBe("block");
    if (d.kind === "block") expect(d.mark).toEqual(["r1"]);
  });

  test("V7 · a fresh request blocks once, naming sender + message + how to reply", () => {
    const d = decidePush([ask("m1", "request")], "frontend", never);
    expect(d.kind).toBe("block");
    if (d.kind === "block") {
      expect(d.mark).toEqual(["m1"]);
      expect(d.reason).toContain("backend sent you a request");
      expect(d.reason).toContain("m1");
      expect(d.reason).toContain("claude-ipc reply m1 --from frontend");
      expect(d.reason).toContain("fires once");
    }
  });

  test("V7 · the same message on a later Stop degrades to additionalContext, never a second block", () => {
    const wasBlocked = (id: string): boolean => id === "m1";
    const d = decidePush([ask("m1", "request")], "frontend", wasBlocked);
    expect(d.kind).toBe("remind");
    if (d.kind === "remind") expect(d.context).toContain("m1");
  });

  test("V7 · a query blocks too (it also awaits a reply)", () => {
    expect(decidePush([ask("q1", "query")], "me", never).kind).toBe("block");
  });

  test("V7 · an inform NEVER blocks", () => {
    expect(decidePush([ask("i1", "inform")], "me", never).kind).toBe("none");
  });

  test("V7 · with an inform and a request pending, only the request is blocked on", () => {
    const d = decidePush([ask("i1", "inform"), ask("r1", "request")], "me", never);
    expect(d.kind).toBe("block");
    if (d.kind === "block") expect(d.mark).toEqual(["r1"]); // inform excluded from the block
  });

  test("V7 · nothing pending → no push", () => {
    expect(decidePush([], "me", never).kind).toBe("none");
  });

  test("a request from a machine sender (decision-page server) never holds the turn", () => {
    const notice = { ...ask("n1", "request", "dp-server", "decision page x answered"), contextPtr: { sessionId: "svc:dp-server" } };
    expect(decidePush([notice], "me", never).kind).toBe("none");
    const real = ask("r1", "request", "backend");
    const d = decidePush([notice, real], "me", never);
    expect(d.kind).toBe("block");
    if (d.kind === "block") expect(d.mark).toEqual(["r1"]); // the real peer still counts
  });

  test("an inform that holds a question holds the turn, once, in plain words", () => {
    const q = ask("i1", "inform", "backend", "Pushed the fix. Can you check the migration?");
    const d = decidePush([q], "me", never);
    expect(d.kind).toBe("block");
    if (d.kind === "block") expect(d.reason).toContain("backend sent you an inform you haven't answered");
    expect(decidePush([q], "me", (id) => id === "i1").kind).toBe("remind");
  });
});

describe("inbox hygiene at turn end", () => {
  const never = (): boolean => false;
  const ptr = (wake: boolean) => ({ sessionId: "svc:pr-review", transcriptPath: "", cwd: "", wake });

  test("an inform sent with --wake holds the turn once and is never nagged about again", () => {
    const note = { ...ask("n1", "inform", "pr-review", "PR 41 reviewed"), contextPtr: ptr(true) };
    const d = decidePush([note], "me", never);
    expect(d.kind).toBe("block");
    if (d.kind === "block") {
      expect(d.reason).toContain("notice meant to wake you");
      expect(d.reason).toContain("claude-ipc done n1");
    }
    expect(decidePush([note], "me", (id) => id === "n1").kind).toBe("none"); // owes nothing, so no reminder either
    expect(decidePush([{ ...note, contextPtr: ptr(false) }], "me", never).kind).toBe("none");
  });

  const unread = (n: number, ts: number, from = "pr-review") =>
    Array.from({ length: n }, (_, i) => ({ ...ask(`u${i}`, "inform", from), ts, toAlias: "me" }));
  const NOW = 1_000_000;

  test("the backlog line fires past 10 unread or past 3 hours, and names who sent them", () => {
    expect(decideBacklog(unread(10, NOW - 60), "me", NOW)).toBeNull();
    const many = decideBacklog([...unread(9, NOW - 60), ...unread(3, NOW - 60, "dp-server")], "me", NOW);
    expect(many).toContain("12 unread for me");
    expect(many).toContain("pr-review 9, dp-server 3");
    const old = decideBacklog(unread(1, NOW - 4 * 3600), "me", NOW);
    expect(old).toContain("1 unread for me, the oldest 4h old");
    expect(decideBacklog(unread(1, NOW - 2 * 3600), "me", NOW)).toBeNull();
  });

  test("project mail is shared, so it is not this session's backlog", () => {
    const shared = unread(30, NOW - 9 * 3600).map((m) => ({ ...m, toAlias: "proj:/work/app" }));
    expect(decideBacklog(shared, "me", NOW)).toBeNull();
  });
});

// P2 — ambient awareness. The roster shows who else is registered so a session can
// decide on its own to message a peer; it is completely silent when alone.
describe("P2 · peers roster (V8)", () => {
  const peer = (alias: string, cwd: string, status: string) => ({ alias, cwd, status });

  test("V8 · silent when this session is the only peer", () => {
    expect(formatRoster([peer("me", "/x/me", "live")], "me")).toBeNull();
  });

  test("V8 · lists other peers as alias · project · status, excluding self", () => {
    const r = formatRoster(
      [peer("me", "/x/me", "live"), peer("backend", "/Users/x/Code/versable-builder", "live")],
      "me",
    );
    expect(r).not.toBeNull();
    expect(r).toContain("backend · versable-builder · live");
    expect(r).not.toContain("me ·"); // self is filtered out
  });

  test("V8 · orders live before idle before offline", () => {
    const r = formatRoster(
      [peer("z", "/p/z", "offline"), peer("a", "/p/a", "idle"), peer("m", "/p/m", "live")],
      "self",
    ) as string;
    expect(r.indexOf("m ·")).toBeLessThan(r.indexOf("a ·"));
    expect(r.indexOf("a ·")).toBeLessThan(r.indexOf("z ·"));
  });

  test("V8 · caps a long roster with a +N more tail", () => {
    const many = Array.from({ length: 15 }, (_, i) => peer(`p${i}`, `/p/${i}`, "live"));
    const r = formatRoster(many, "self") as string;
    expect(r).toContain("+3 more"); // 15 shown-capped-at-12
  });

  // A1 — two names, one agent. A session's aliases rendered as separate peers had
  // agents sending IDENTIFY YOURSELF probes at their own teammate's second name —
  // and one session messaging itself. One session = one roster line; and my own
  // sibling alias is me, not a peer.
  test("aliases of one session collapse to a single line, and my own sibling alias is excluded", () => {
    const withSibs = (alias: string, status: string, sessionAliases: string[]) => ({
      alias,
      cwd: "/p/vb",
      status,
      sessionAliases,
    });
    const r = formatRoster(
      [
        withSibs("me", "live", ["me", "me-old"]),
        withSibs("me-old", "idle", ["me", "me-old"]),
        withSibs("vb-opus", "live", ["catch-7c", "vb-opus"]),
        withSibs("catch-7c", "idle", ["catch-7c", "vb-opus"]),
      ],
      "me",
    ) as string;
    expect(r).toContain("vb-opus");
    expect(r).toContain("also: catch-7c"); // the sibling is labelled, not listed as a stranger
    expect((r.match(/catch-7c/g) ?? []).length).toBe(1); // one line for the session, not two
    expect(r).not.toContain("me-old"); // my own second alias is not a peer
  });
});

describe("P2 · roster reflects the live broker registry (V8)", () => {
  let broker: BrokerHandle;
  let client: Client;

  beforeEach(() => {
    const backend = new MemoryBackend();
    const registry = new Registry(backend, () => 1000, { idleS: 300, offlineS: 1800 });
    let n = 0;
    const router = new Router(backend, registry, () => 1000, () => `msg-${++n}`);
    broker = startBroker({ router, socketPath: tmpSock() });
    client = new Client(broker.socketPath);
  });
  afterEach(() => broker.stop());

  test("V8 · list() feeds a roster that names the other registered session", async () => {
    await client.register("me", { sessionId: "sMe", cwd: "/work/me" });
    await client.register("backend", { sessionId: "sBe", cwd: "/work/api-backend" });
    const peers = (await client.list()).peers as { alias: string; cwd: string; status: string }[];
    const roster = formatRoster(peers, "me") as string;
    expect(roster).toContain("backend · api-backend · live");
    expect(roster).not.toContain("me · me"); // self excluded
  });
});
