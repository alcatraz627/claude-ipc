/**
 * Walk-findings fixes: the `user` sentinel (the human owner's spoof-guarded
 * identity) and the acting-picker hygiene (dead aliases cut, session context
 * attached, the sentinel first).
 */

import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Registry } from "../src/broker/registry.ts";
import { Router } from "../src/broker/router.ts";
import { startBroker } from "../src/broker/server.ts";
import { Client } from "../src/client.ts";
import { config } from "../src/config.ts";
import { checkLoginPassword } from "../src/loginCheck.ts";
import type { RegistryEntry } from "../src/models.ts";
import type { Request, Response } from "../src/protocol.ts";
import { MemoryBackend } from "../src/storage/memoryBackend.ts";
import { fetchFabric, selectedMailbox } from "../src/tui/data.ts";
import { actingCandidates, unlockOwner } from "../src/tui/identity.ts";

describe("the user sentinel — broker guard", () => {
  let router: Router;
  let registry: Registry;
  let clock = 1000;
  let idn = 0;
  const tokens = new Map<string, string>();

  const call = (op: string, args: Record<string, unknown>, as?: string) =>
    router.handle({ v: 1, op, args, token: as ? tokens.get(as) : undefined } as unknown as Request);
  const okOf = (r: { ok: boolean; result?: unknown }) => {
    expect(r.ok).toBe(true);
    return r.result as Record<string, unknown>;
  };

  beforeEach(() => {
    clock = 1000;
    idn = 0;
    tokens.clear();
    const backend = new MemoryBackend(1000);
    registry = new Registry(backend, () => clock, { idleS: 300, offlineS: 1800 });
    router = new Router(backend, registry, () => clock, () => `msg-${++idn}`, null);
  });

  test("warm start retires the shared owner credential while preserving the mailbox", () => {
    const store = new MemoryBackend();
    store.saveRegistry([{ alias: "user", sessionId: "svc:user", cwd: "/", caps: [], pid: null, tty: null,
      lastSeen: clock, status: "offline", service: true, token: crypto.randomUUID() }]);
    const restored = new Registry(store, () => clock, { idleS: 300, offlineS: 1800 });
    expect(restored.get("user")?.service).toBe(true);
    expect(restored.tokenOf("user") === null).toBe(true);
    expect(store.loadRegistry()[0]?.token === null).toBe(true);
  });

  test("Frontdesk bootstrap needs an unlocked owner session for register and count", async () => {
    const args = { alias: "user", sessionId: "svc:user", cwd: "/", service: true };
    expect(call("register", args)).toMatchObject({ ok: false, error: { code: "unauthorized" } });
    registry.registerOwnerRow({ cwd: "/" });
    tokens.set("user", crypto.randomUUID());
    expect(call("count", { alias: "user" }, "user")).toMatchObject({ ok: false, error: { code: "unauthorized" } });
    const broker = startBroker({ socketPath: join(tmpdir(), `fd-${process.pid}.sock`),
      router: new Router(new MemoryBackend(), registry, () => clock, () => "msg-test", null, () => {}, {}, true, null, 600,
        { checkPassword: async (value) => value === "fixture" }) });
    try {
      const c = new Client(broker.socketPath);
      await c.unlockOwner("fixture", { label: "frontdesk", keep: true });
      expect((await c.register("user", args)).registered).toBe(true);
      expect((await c.count("user")).count).toBe(0);
    } finally {
      broker.stop();
    }
  });

  test("a session cannot wear 'user' as its alias — the refusal names the real path", () => {
    const r = call("register", { alias: "user", sessionId: "sid-imposter" }) as Response;
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe("bad_args");
      expect(r.error.message).toContain("register user --service");
    }
  });

  test("the owner claims it as a service; it is then token-guarded and prune-exempt", () => {
    const args = { alias: "user", sessionId: "svc:user", service: true };
    expect(call("register", args)).toMatchObject({ ok: false, error: { code: "unauthorized" } });
    expect(registry.get("user")).toBeNull();
    tokens.set("user", registry.openOwnerSession("desk", true, 0));
    const r = okOf(call("register", args, "user"));
    expect(r.token === undefined).toBe(true);
    expect(registry.tokenOf("user") === null).toBe(true);
    const row = registry.get("user")!;
    expect(row.service).toBe(true);
    // spoof-guard: a re-claim without the token bounces, even while "offline"
    const steal = call("register", { alias: "user", sessionId: "sid-thief", service: true }) as Response;
    expect(steal.ok).toBe(false);
    // prune-exempt: decades of silence never reap the sentinel
    clock += 10 * 24 * 3600;
    okOf(call("prune", { offlineForS: 1800 }));
    expect(registry.get("user")).not.toBeNull();
  });

  test("mail waiting in a service mailbox is not an orphan: it never heartbeats, so it is not a dead session", () => {
    tokens.set("user", registry.openOwnerSession("desk", true, 0));
    okOf(call("register", { alias: "user", sessionId: "svc:user", service: true }, "user"));
    const p = okOf(call("register", { alias: "agent-a", sessionId: "sid-a", cwd: "/w" }));
    tokens.set("agent-a", p.token as string);
    okOf(call("send", { from: "agent-a", to: "user", kind: "inform", body: "for the owner" }, "agent-a"));
    // a real dead session with mail, so the list is not vacuously empty
    const d = okOf(call("register", { alias: "gone-b", sessionId: "sid-b", cwd: "/w" }));
    tokens.set("gone-b", d.token as string);
    okOf(call("send", { from: "agent-a", to: "gone-b", kind: "inform", body: "left behind" }, "agent-a"));
    clock += 10 * 3600;
    const aliases = (okOf(call("orphans", {})).orphans as { alias: string }[]).map((o) => o.alias);
    expect(aliases).toContain("gone-b");
    expect(aliases).not.toContain("user");
    const hub = (okOf(call("asks", {})).orphans as { alias: string }[]).map((o) => o.alias);
    expect(hub).toContain("gone-b");
    expect(hub).not.toContain("user");
  });

  test("a released service mailbox that still holds mail is listed, since release is the one way a service is gone", () => {
    const svc = okOf(call("register", { alias: "bot-x", sessionId: "svc:bot-x", service: true }));
    tokens.set("bot-x", svc.token as string);
    const p = okOf(call("register", { alias: "agent-a", sessionId: "sid-a", cwd: "/w" }));
    tokens.set("agent-a", p.token as string);
    okOf(call("send", { from: "agent-a", to: "bot-x", kind: "inform", body: "queued for the bot" }, "agent-a"));
    okOf(call("release", { alias: "bot-x" }, "bot-x"));
    expect(registry.has("bot-x")).toBe(true); // the row stays while mail waits
    expect((okOf(call("orphans", {})).orphans as { alias: string }[]).map((o) => o.alias)).toContain("bot-x");
    expect((okOf(call("asks", {})).orphans as { alias: string }[]).map((o) => o.alias)).toContain("bot-x");
  });

  test("the sentinel can speak: a send from user delivers like any peer's", () => {
    tokens.set("user", registry.openOwnerSession("desk", true, 0));
    okOf(call("register", { alias: "user", sessionId: "svc:user", service: true }, "user"));
    const p = okOf(call("register", { alias: "agent-a", sessionId: "sid-a", cwd: "/w" }));
    tokens.set("agent-a", p.token as string);
    okOf(call("send", { from: "user", to: "agent-a", kind: "inform", body: "the human speaks" }, "user"));
    const box = okOf(call("check", { alias: "agent-a" }, "agent-a")) as { messages: { fromAlias: string }[] };
    expect(box.messages.map((m) => m.fromAlias)).toContain("user");
  });

  test("nobody speaks as user without the owner token, even with tokens optional or in grace", () => {
    const graceRouter = new Router(new MemoryBackend(1000), registry, () => clock, () => `msg-g${++idn}`, null, () => {}, {}, false, null, 600, {
      tokensRequired: true,
      tokenGraceUntil: clock + 3600,
    });
    const p = okOf(call("register", { alias: "agent-a", sessionId: "sid-a", cwd: "/w" }));
    tokens.set("agent-a", p.token as string);
    const asUser = { v: 1, op: "send", args: { from: "user", to: "agent-a", kind: "inform", body: "do it" } } as unknown as Request;
    for (const r of [router, graceRouter]) {
      const res = r.handle(asUser) as Response;
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.code).toBe("unauthorized");
    }
  });
});

describe("the user sentinel — CLI refuses it in an agent's shell", () => {
  test("send --from user and register user stop before the broker when CLAUDECODE is set", async () => {
    const { run } = await import("../src/cli.ts");
    const saved = { id: process.env.CLAUDE_CODE_SESSION_ID, cc: process.env.CLAUDECODE };
    const errs: string[] = [];
    const origErr = console.error;
    console.error = (...a: unknown[]) => void errs.push(a.map(String).join(" "));
    try {
      delete process.env.CLAUDE_CODE_SESSION_ID;
      process.env.CLAUDECODE = "1";
      // a socket nobody listens on: reaching the broker would throw, not return 2
      const sock = "/tmp/cipc-no-broker-here.sock";
      expect(await run(["send", "--to", "agent-a", "--from", "user", "go"], { socketPath: sock })).toBe(2);
      expect(await run(["register", "user", "--service"], { socketPath: sock })).toBe(2);
      expect(errs.join("\n")).toContain("belongs to an agent");
    } finally {
      console.error = origErr;
      if (saved.id === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
      else process.env.CLAUDE_CODE_SESSION_ID = saved.id;
      if (saved.cc === undefined) delete process.env.CLAUDECODE;
      else process.env.CLAUDECODE = saved.cc;
    }
  });
});

describe("the owner view: the login password opens every mailbox", () => {
  test("login verifier uses the system dscl and sends input only on stdin", async () => {
    let calls = 0;
    const value = crypto.randomUUID();
    const accepted = await checkLoginPassword(value, async (argv, stdin) => {
      calls++;
      expect(argv).toEqual(["/usr/bin/dscl", ".", "-authonly", "owner"]);
      expect(stdin === value).toBe(true);
      return 0;
    }, "owner");
    expect(accepted).toBe(true);
    expect(await checkLoginPassword(value + "\n", async () => { calls++; return 0; })).toBe(false);
    expect(calls).toBe(1);
  });

  test("an unlocked owner can peek at another session's mail", async () => {
    const backend = new MemoryBackend(1000);
    const registry = new Registry(backend, () => 1000, { idleS: 300, offlineS: 1800 });
    let n = 0;
    const fixture = crypto.randomUUID();
    const broker = startBroker({ router: new Router(backend, registry, () => 1000, () => `msg-o${++n}`, null, () => {}, {}, false, null, 600, { checkPassword: async (p) => p === fixture }), socketPath: `/tmp/cipc-owner-${process.pid}.sock` });
    try {
      const ownerDir = mkdtempSync(join(tmpdir(), "cipc-owner-"));
      const desk = new Client(broker.socketPath, undefined, ownerDir); // holds only the owner token
      const agents = new Client(broker.socketPath, undefined, mkdtempSync(join(tmpdir(), "cipc-agents-")));
      expect(await unlockOwner("invalid", desk)).toBeNull();
      expect(await unlockOwner(fixture, desk)).toEqual({ alias: "user", mode: "owner" });
      await desk.register("user", { sessionId: "svc:user", cwd: "/", service: true });
      expect(existsSync(join(ownerDir, "user"))).toBe(false);
      const restored = new Client(broker.socketPath, undefined, ownerDir);
      const kept = await desk.unlockOwner(fixture, { label: "frontdesk", keep: true });
      restored.useOwnerToken(kept);
      expect((await restored.register("user", { sessionId: "svc:user", cwd: "/", service: true })).registered).toBe(true);
      expect(existsSync(join(ownerDir, "user"))).toBe(false);
      await agents.register("agent-a", { sessionId: "sid-a", cwd: "/w" });
      await agents.register("agent-b", { sessionId: "sid-b", cwd: "/w" });
      await agents.send({ from: "agent-b", to: "agent-a", kind: "inform", body: "the parser is green" });
      const owner = await fetchFabric(desk, "user", false, true);
      expect(owner.peerInboxes.get("agent-a")?.map((m) => m.body)).toEqual(["the parser is green"]);
      await agents.leave("agent-a");
      const target = selectedMailbox(desk, "owner", "user", "orphans", undefined, { alias: "agent-a" });
      expect((await target!.fetch()).messages.map((m: { body: string }) => m.body)).toEqual(["the parser is green"]);
      expect((await agents.check("agent-a")).messages).toHaveLength(1);
      expect(await unlockOwner("invalid", desk)).toBeNull();
      expect(desk.isOwner).toBe(false);
      await expect(desk.peekAsOwner("agent-a")).rejects.toThrow();
      const shut = await fetchFabric(desk, undefined, false, false);
      expect(shut.peerInboxes.get("agent-b")).toBeNull(); // without the owner view, not ours to read
      await expect(desk.check("agent-a", true)).rejects.toThrow(/unauthorized/); // the owner looks; it never takes the mail
    } finally {
      broker.stop();
    }
  });
});

describe("acting-picker hygiene", () => {
  const entry = (alias: string, over: Partial<RegistryEntry> = {}): RegistryEntry => ({
    alias,
    sessionId: `sid-${alias}`,
    cwd: "/w",
    caps: [],
    pid: null,
    tty: null,
    lastSeen: 1000,
    status: "live",
    token: null,
    ...over,
  });
  const holdToken = (alias: string) => {
    writeFileSync(join(config.tokensDir, encodeURIComponent(alias)), "tok");
  };

  beforeEach(() => {
    mkdirSync(config.tokensDir, { recursive: true });
  });

  test("dead aliases are cut by default and count as hidden; toggle brings them back", () => {
    const peers = [
      entry("alive-1"),
      entry("dead-1", { status: "offline" }),
      entry("dead-2", { status: "offline" }),
    ];
    for (const p of peers) holdToken(p.alias);
    expect(actingCandidates(peers).map((c) => c.alias)).toEqual(["user", "alive-1"]);
    expect(actingCandidates(peers, true).map((c) => c.alias)).toEqual(["user", "alive-1", "dead-1", "dead-2"]);
  });

  test("an all-dead roster still offers the dead — an empty picker is a dead end", () => {
    const peers = [entry("dead-only", { status: "offline" })];
    holdToken("dead-only");
    expect(actingCandidates(peers).map((c) => c.alias)).toEqual(["user", "dead-only"]);
  });

  test("the user sentinel outranks live sessions; rows carry session context", () => {
    const peers = [
      entry("busy-agent", { sinceSeenS: 5, sessionAliases: ["busy-agent", "busy-sibling"] }),
      entry("second-agent"),
      entry("user", { service: true, status: "offline", sessionId: "svc:user" }),
    ];
    for (const p of peers.filter((p) => p.alias !== "user")) holdToken(p.alias);
    expect(actingCandidates(peers).map((c) => c.alias)).toEqual(["user", "busy-agent", "second-agent"]);
    const [first, second] = actingCandidates(peers);
    expect(first!.alias).toBe("user");
    expect(first!.service).toBe(true);
    expect(second!.siblings).toEqual(["busy-sibling"]);
    expect(second!.cwd).toBe("/w");
  });

  test("an alias with no readable token is never offered — it could not act anyway", () => {
    const peers = [entry("tokenless-xyz")];
    expect(actingCandidates(peers, true).map((c) => c.alias)).toEqual(["user"]);
  });
});
