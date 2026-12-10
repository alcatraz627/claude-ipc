import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryBackend } from "../src/storage/memoryBackend.ts";
import { Registry } from "../src/broker/registry.ts";
import { Router } from "../src/broker/router.ts";
import { startBroker, type BrokerHandle } from "../src/broker/server.ts";
import { Client } from "../src/client.ts";
import { formatMessages } from "../src/hooks/shared.ts";
import { config } from "../src/config.ts";
import { makeMessage, type RegistryEntry } from "../src/models.ts";
import { PROTOCOL_VERSION, type Request } from "../src/protocol.ts";

const tmpSock = (): string => `/tmp/cipc-${process.pid}-${Math.random().toString(36).slice(2, 10)}.sock`;
const tmpTokens = (): string => mkdtempSync(join(tmpdir(), "cipc-tok-"));

// The capability-token model: holding an alias's token file is what authorizes
// acting as it. `owner` holds the tokens; `attacker` is a second client on the
// same broker with its own (empty) token dir — i.e. a process that never
// registered the alias and so cannot prove ownership.
describe("identity / token capability", () => {
  let broker: BrokerHandle;
  let owner: Client;
  let attacker: Client;
  let clock = 1000;

  beforeEach(() => {
    clock = 1000;
    const backend = new MemoryBackend();
    const registry = new Registry(backend, () => clock, { idleS: 300, offlineS: 1800 });
    let n = 0;
    const router = new Router(backend, registry, () => clock, () => `msg-${++n}`);
    broker = startBroker({ router, socketPath: tmpSock() });
    owner = new Client(broker.socketPath, undefined, tmpTokens());
    attacker = new Client(broker.socketPath, undefined, tmpTokens());
  });
  afterEach(() => broker.stop());

  test("a registered alias cannot be spoofed by a client without its token", async () => {
    await owner.register("backend", { sessionId: "s1", cwd: "/x" });
    await owner.register("frontend", { sessionId: "s2", cwd: "/y" }); // a real target
    const ok = await owner.send({ from: "backend", to: "frontend", kind: "inform", body: "hi" });
    expect(ok.msgId).toBeDefined(); // owner holds backend's token → allowed
    await expect(
      attacker.send({ from: "backend", to: "frontend", kind: "inform", body: "spoof" }),
    ).rejects.toThrow(/unauthorized/); // attacker has no token for backend → refused
  });

  test("an attacker cannot drain a registered alias's inbox", async () => {
    await owner.register("backend", { sessionId: "s1", cwd: "/x" });
    await expect(attacker.check("backend", true)).rejects.toThrow(/unauthorized/);
  });

  test("a live alias cannot be hijacked by re-register without the token", async () => {
    await owner.register("backend", { sessionId: "s1", cwd: "/x" });
    await expect(attacker.register("backend", { sessionId: "evil", cwd: "/z" })).rejects.toThrow(/alias_taken/);
    const re = await owner.register("backend", { sessionId: "s1b", cwd: "/x" }); // holder may re-bind
    expect(re.registered).toBe(true);
  });

  test("an owned alias stays protected after going offline; only the token-holder reconnects", async () => {
    await owner.register("backend", { sessionId: "s1", cwd: "/x" });
    clock += 2000; // past offlineS=1800 → backend shows offline (also models a warm-start after restart)
    // a tokenless attacker still cannot reclaim it — this is the post-restart hijack window, closed
    await expect(attacker.register("backend", { sessionId: "evil", cwd: "/z" })).rejects.toThrow(/alias_taken/);
    // the real owner reconnects because its token file persisted
    const re = await owner.register("backend", { sessionId: "s1b", cwd: "/x" });
    expect(re.registered).toBe(true);
  });

  test("a new client for the invoking session can resume after releasing its last alias", async () => {
    const dir = tmpTokens();
    const info = { sessionId: "sid-resume", cwd: "/w" };
    const client = new Client(broker.socketPath, undefined, dir);
    const first = await client.register("old-name", info, undefined, info.sessionId);
    await client.release("old-name");
    const resumed = await new Client(broker.socketPath, undefined, dir).register("new-name", info, undefined, info.sessionId);
    expect(resumed.token === first.token).toBe(true);
  });

  test("tokens never appear in the public peer list", async () => {
    await owner.register("backend", { sessionId: "s1", cwd: "/x" });
    const { peers } = (await owner.list()) as { peers: { token?: unknown }[] };
    expect(peers.length).toBe(1);
    expect(peers[0]?.token ?? null).toBeNull();
  });

  test("strict mode: an unregistered alias cannot send (closes the forge window)", async () => {
    const backend = new MemoryBackend();
    const registry = new Registry(backend, () => 1000, { idleS: 300, offlineS: 1800 });
    let n = 0;
    const strictRouter = new Router(backend, registry, () => 1000, () => `msg-${++n}`, null, () => {}, {}, true);
    const b = startBroker({ router: strictRouter, socketPath: tmpSock() });
    const c = new Client(b.socketPath, undefined, tmpTokens());
    await c.register("bob", { sessionId: "sB", cwd: "/b" }); // a registered target
    // alice never registered → strict refuses to let her send
    await expect(c.send({ from: "alice", to: "bob", kind: "inform", body: "x" })).rejects.toThrow(
      /must register|not_registered/,
    );
    await c.register("alice", { sessionId: "sA", cwd: "/a" }); // now she's a known actor
    expect((await c.send({ from: "alice", to: "bob", kind: "inform", body: "x" })).msgId).toBeDefined();
    b.stop();
  });
});

describe("tokens are mandatory: no token on record, no send, reply or cancel", () => {
  const req = (op: string, args: Record<string, unknown>, token?: string) => ({ v: PROTOCOL_VERSION, op, args, token }) as Request;
  const legacy = { alias: "legacy", sessionId: "s-old", cwd: "/l", caps: [], pid: null, tty: null, lastSeen: 1000, status: "live", token: null } as RegistryEntry;
  const setup = (graceUntil: number | null) => {
    const backend = new MemoryBackend();
    backend.saveRegistry([legacy]); // a row from before tokens: registered, but no token on record
    const registry = new Registry(backend, () => 1000, { idleS: 300, offlineS: 1800 });
    let n = 0;
    const router = new Router(backend, registry, () => 1000, () => `msg-${++n}`, null, () => {}, {}, false, null, 600, {
      tokensRequired: true,
      tokenGraceUntil: graceUntil,
    });
    const reg = router.handle(req("register", { alias: "bob", sessionId: "sB", cwd: "/b" })) as { ok: true; result: { token: string } };
    return { router, backend, bobToken: reg.result.token };
  };

  test("a token-less send, reply and cancel are refused; the broker runs with tokens required", () => {
    expect(config.identity.tokensRequired).toBe(true);
    const { router, bobToken } = setup(null);
    const sent = router.handle(req("send", { from: "legacy", to: "bob", kind: "query", body: "hi?" }));
    expect(sent).toMatchObject({ ok: false, error: { code: "unauthorized" } });
    expect(router.handle(req("send", { from: "ghost", to: "bob", kind: "inform", body: "never registered" }))).toMatchObject({ ok: false });
    const ask = router.handle(req("send", { from: "bob", to: "legacy", kind: "query", body: "q?" }, bobToken)) as { ok: true; result: { msgId: string } };
    expect(router.handle(req("reply", { from: "legacy", corrId: ask.result.msgId, body: "a" }))).toMatchObject({ ok: false, error: { code: "unauthorized" } });
    const own = router.handle(req("send", { from: "bob", to: "legacy", kind: "query", body: "q2?" }, bobToken)) as { ok: true; result: { msgId: string } };
    expect(router.handle(req("cancel", { corrId: own.result.msgId }))).toMatchObject({ ok: false, error: { code: "unauthorized" } });
  });

  test("a coordinator grant belongs to the alias: it outlives a new token and a broker restart, and revoke ends it", () => {
    const backend = new MemoryBackend();
    let n = 0; // one id sequence across the restart, so no message id is reused
    const mk = () => {
      const registry = new Registry(backend, () => 1000, { idleS: 300, offlineS: 1800 });
      return { registry, router: new Router(backend, registry, () => 1000, () => `msg-${++n}`, null, () => {}, {}, false, null, 600, { tokensRequired: true }) };
    };
    let { router, registry } = mk();
    const tok = (alias: string, extra: Record<string, unknown> = {}) =>
      (router.handle(req("register", { alias, sessionId: `s-${alias}`, cwd: "/p", ...extra })) as { ok: true; result: { token: string } }).result.token;
    const owner = registry.openOwnerSession("desk", true, 0);
    const coordTok = tok("coord");
    const workerTok = tok("worker");
    expect(router.handle(req("grant", { alias: "coord", role: "coordinator", project: "/p" }, workerTok))).toMatchObject({ ok: false, error: { code: "unauthorized" } });
    expect(router.handle(req("grant", { alias: "coord", role: "coordinator", project: "/p" }, owner))).toMatchObject({ ok: true });
    const old = makeMessage({ id: "old", fromAlias: "coord", toAlias: "worker", kind: "inform", body: "archived note", ts: 100 });
    backend.append(old);
    backend.enqueue(old.id, "worker");
    const legacy = router.handle(req("check", { alias: "worker" }, workerTok));
    expect(legacy).toMatchObject({ ok: true, result: { messages: [{ contextPtr: { unverifiedIdentity: true } }] } });
    const roleOf = (token: string, ptr?: unknown) => {
      const r = router.handle(req("send", { from: "coord", to: "worker", kind: "inform", body: "do the parser next", contextPtr: ptr }, token)) as { ok: true; result: { msgId: string } };
      expect(backend.get(r.result.msgId)?.contextPtr?.coordinator).toBeUndefined();
      const inbox = router.handle(req("check", { alias: "worker" }, workerTok)) as { result: { messages: import("../src/models.ts").Message[] } };
      return inbox.result.messages.find((m) => m.id === r.result.msgId)?.contextPtr?.coordinator;
    };
    expect(roleOf(coordTok)).toEqual({ project: "/p" });
    // the name changes hands: released, then registered again by a new session with a new token
    router.handle(req("release", { alias: "coord" }, coordTok));
    const fresh = tok("coord", { sessionId: "s-coord-2" });
    expect(fresh).not.toBe(coordTok);
    expect(roleOf(fresh)).toEqual({ project: "/p" });
    ({ router } = mk()); // a broker restart over the same store
    expect(roleOf(fresh)).toEqual({ project: "/p" });
    expect(router.handle(req("revoke", { alias: "coord", role: "coordinator" }, owner))).toMatchObject({ ok: true, result: { revoked: 1 } });
    const inbox = router.handle(req("deliver", { alias: "worker" }, workerTok)) as { result: { messages: import("../src/models.ts").Message[] } };
    expect(inbox.result.messages.every((m) => !m.contextPtr?.coordinator)).toBe(true);
    expect(roleOf(fresh)).toBeUndefined();
    expect(roleOf(fresh, { sessionId: "", transcriptPath: "", cwd: "", coordinator: { project: "/p" } })).toBeUndefined(); // a claimed role is dropped
    void workerTok;
  });

  test("grace cancellation and project pass notices identify the unverified actor", () => {
    const { router, backend, bobToken } = setup(2000);
    const send = (from: string, to: string, token?: string) => {
      const result = router.handle(req("send", { from, to, kind: "request", body: "review" }, token));
      if (!result.ok) throw Error(result.error.code);
      return (result.result as { msgId: string }).msgId;
    };
    const personal = send("legacy", "bob");
    router.handle(req("deliver", { alias: "bob" }, bobToken));
    expect(router.handle(req("cancel", { corrId: personal })).ok).toBe(true);
    const delivery = router.handle(req("deliver", { alias: "bob" }, bobToken)) as { result: { messages: Parameters<typeof formatMessages>[0] } };
    const rendered = formatMessages(delivery.result.messages, "bob");
    expect(rendered).toContain("CANCELLED");
    expect(rendered).toContain("unverified actor");
    const project = send("bob", "proj:/l", bobToken);
    expect(router.handle(req("decline", { from: "legacy", msgId: project })).ok).toBe(true);
    for (const id of [personal, project]) {
      const notice = backend.history({ peer: "bob" }).find((m) => m.fromAlias === "ipc" && m.corrId === id);
      expect(notice?.contextPtr?.unverifiedIdentity).toBe(true);
      expect(formatMessages([notice!], "bob")).toContain("unverified actor");
    }
  });

  test("inside the grace window a token-less send arrives stamped unverified identity", () => {
    const { router, backend } = setup(2000);
    const sent = router.handle(req("send", { from: "legacy", to: "bob", kind: "inform", body: "hi" })) as { ok: true; result: { msgId: string } };
    expect(sent.ok).toBe(true);
    expect(backend.get(sent.result.msgId)?.contextPtr?.unverifiedIdentity).toBe(true);
    const late = setup(999); // the window closed before "now" (1000)
    expect(late.router.handle(req("send", { from: "legacy", to: "bob", kind: "inform", body: "hi" }))).toMatchObject({ ok: false });
  });
});
