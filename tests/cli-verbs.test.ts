/**
 * The three verbs the field agents asked for: show (one readable message),
 * owed (every unanswered ask across ALL of a session's aliases + its project),
 * and feedback (the maintainer intake that outlives maintainer sessions).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Registry } from "../src/broker/registry.ts";
import { Router } from "../src/broker/router.ts";
import { startBroker, type BrokerHandle } from "../src/broker/server.ts";
import { Client } from "../src/client.ts";
import type { Request } from "../src/protocol.ts";
import { run } from "../src/cli.ts";
import { config } from "../src/config.ts";
import { MemoryBackend } from "../src/storage/memoryBackend.ts";

const tmpSock = (): string => `/tmp/cipc-cv-${process.pid}-${Math.random().toString(36).slice(2, 10)}.sock`;
const uniq = (p: string): string => `${p}-${Math.random().toString(36).slice(2, 8)}`;

describe("CLI verbs: show / owed / feedback", () => {
  let broker: BrokerHandle;
  let sock: string;
  let backend: MemoryBackend;
  let lines: string[] = [];
  let errs: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  let idn = 0;

  beforeEach(() => {
    idn = 0;
    backend = new MemoryBackend();
    const registry = new Registry(backend, () => 1000, { idleS: 300, offlineS: 1800 });
    const router = new Router(backend, registry, () => 1000, () => `msg-${++idn}`, null, () => {}, {}, false, null, 600, {
      checkPassword: async (p) => p === "owner-pw",
    });
    sock = tmpSock();
    broker = startBroker({ router, socketPath: sock });
    lines = [];
    errs = [];
    console.log = (...a: unknown[]) => {
      lines.push(a.map(String).join(" "));
    };
    console.error = (...a: unknown[]) => {
      errs.push(a.map(String).join(" "));
    };
  });
  afterEach(() => {
    console.log = origLog;
    console.error = origErr;
    broker.stop();
  });

  test("register refuses a name a service holds, and --takeover makes the session a running agent under it", async () => {
    const c = new Client(sock);
    const name = uniq("cv-svc");
    await c.register(name, { sessionId: `svc:${name}`, cwd: "/svc", service: true });
    const before = process.env.CLAUDE_CODE_SESSION_ID;
    process.env.CLAUDE_CODE_SESSION_ID = uniq("cv-session");
    try {
      const row = async () => ((await c.list()).peers as { alias: string; sessionId: string }[]).find((p) => p.alias === name)!.sessionId;
      expect(await run(["register", name], { socketPath: sock })).toBe(1);
      expect(errs.join("\n")).toContain("belongs to a service");
      expect(await row()).toBe(`svc:${name}`);
      expect(await run(["register", name, "--takeover"], { socketPath: sock })).toBe(0);
      expect(await row()).toBe(process.env.CLAUDE_CODE_SESSION_ID);
    } finally {
      if (before === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
      else process.env.CLAUDE_CODE_SESSION_ID = before;
    }
  });

  test("show renders one message readably, party-scoping the body", async () => {
    const c = new Client(sock);
    const asker = uniq("cv-asker");
    const worker = uniq("cv-worker");
    await c.register(asker, { sessionId: uniq("sid"), cwd: "/a" });
    await c.register(worker, { sessionId: uniq("sid"), cwd: "/b" });
    const sent = await c.send({ from: asker, to: worker, kind: "query", body: "what broke?" });
    await c.reply({ from: worker, corrId: sent.msgId, body: "the flag parser" });

    expect(await run(["show", sent.msgId, "--operator"], { socketPath: sock })).toBe(0);
    const outAll = lines.join("\n");
    expect(outAll).toContain(`query · ${asker} → ${worker}`);
    expect(outAll).toContain("what broke?");
    expect(outAll).toContain("1 reply:");

    lines = [];
    // a non-party caller (this shell has no session identity) sees the body scoped
    expect(await run(["show", sent.msgId], { socketPath: sock })).toBe(0);
    expect(lines.join("\n")).toContain("hidden");
  });

  test("owed sweeps every sibling alias and the project mailbox, with reply commands", async () => {
    const c = new Client(sock);
    const sid = uniq("sid-owed");
    const a1 = uniq("cv-main");
    const a2 = uniq("cv-sibling");
    const peer = uniq("cv-peer");
    await c.register(a1, { sessionId: sid, cwd: process.cwd() });
    await c.register(a2, { sessionId: sid, cwd: process.cwd() });
    await c.register(peer, { sessionId: uniq("sid"), cwd: "/p" });
    await c.send({ from: peer, to: a2, kind: "request", body: "please run the batch" }); // owed by the SIBLING
    await c.send({ from: peer, to: `proj:${process.cwd()}`, kind: "query", body: "whose lane is this?" });

    expect(await run(["owed", "--as", a1], { socketPath: sock })).toBe(0);
    const outAll = lines.join("\n");
    expect(outAll).toContain(`${a2} owes ${peer}`);
    expect(outAll).toContain(`--from ${a2}`); // the ready-to-run reply names the addressed alias
    expect(outAll).toContain("this project owes");

    lines = [];
    // settle both asks — owed sweeps the INVOKING shell's cwd, so the project
    // ask above is visible to any alias run from here until someone answers it
    const req = backend.history({}).find((m) => m.kind === "request")!;
    const projQ = backend.history({}).find((m) => m.kind === "query")!;
    await c.reply({ from: a2, corrId: req.id, body: "done" });
    await c.reply({ from: a1, corrId: projQ.id, body: "mine" });
    const lone = uniq("cv-lone");
    await c.register(lone, { sessionId: uniq("sid"), cwd: "/elsewhere" });
    expect(await run(["owed", "--as", lone], { socketPath: sock })).toBe(0);
    expect(lines.join("\n")).toContain("nothing owed");
  });

  test("owed skips a registered service's notice but still lists a real peer's question", async () => {
    const c = new Client(sock);
    const me = uniq("cv-me");
    const svc = uniq("cv-svc");
    const peer = uniq("cv-peer");
    await c.register(me, { sessionId: uniq("sid"), cwd: "/me" });
    await c.register(svc, { sessionId: `svc:${svc}`, cwd: "/svc", service: true });
    await c.register(peer, { sessionId: uniq("sid"), cwd: "/p" });
    await c.send({ from: svc, to: me, kind: "request", body: "decision page x answered. Read it" });
    await c.send({ from: peer, to: me, kind: "inform", body: "Pushed the fix. Can you check the migration?" });

    expect(await run(["owed", "--as", me], { socketPath: sock })).toBe(0);
    const outAll = lines.join("\n");
    expect(outAll).not.toContain(`owes ${svc}`);
    expect(outAll).toContain(`owes ${peer} · inform`);
  });

  test("feedback files a [feedback] inform to the maintainer address; empties refused", async () => {
    const c = new Client(sock);
    const sender = uniq("cv-fb");
    await c.register(sender, { sessionId: uniq("sid"), cwd: "/x" });

    expect(await run(["feedback", "--from", sender, "the", "nudge", "is", "too shy"], { socketPath: sock })).toBe(0);
    const msg = backend.history({}).find((m) => m.body.startsWith("[feedback]"));
    expect(msg).toBeDefined();
    expect(msg!.toAlias).toBe(config.feedbackAddr);
    expect(msg!.body).toBe("[feedback] the nudge is too shy");
    expect(errs.join("\n")).toContain("next maintainer session");

    expect(await run(["feedback", "--from", sender], { socketPath: sock })).toBe(2);
    expect(errs.join("\n")).toContain("feedback needs a body");
  });

  for (const verb of ["release", "cancel", "inbox", "count", "reply"]) {
    test(`owner unlock for ${verb}`, async () => {
      const saved = [process.env.CLAUDE_CODE_SESSION_ID, process.env.CLAUDECODE, process.env.CLAUDE_IPC_ALIAS];
      try {
        delete process.env.CLAUDE_CODE_SESSION_ID;
        delete process.env.CLAUDECODE;
        process.env.CLAUDE_IPC_ALIAS = "user";
        const c = new Client(sock);
        await c.unlockOwner("owner-pw");
        await c.register("user", { sessionId: "svc:user", cwd: "/", service: true });
        const peer = uniq("peer");
        await c.register(peer, { sessionId: peer, cwd: "/" });
        const target = verb === "cancel" ? (await c.send({ from: "user", to: peer, kind: "query", body: "Review?" })).msgId : "user";
        const args = verb === "reply"
          ? [verb, (await c.send({ from: peer, to: "user", kind: "query", body: "Review?" })).msgId, "Reviewed"]
          : [verb, target];
        let prompts = 0;
        expect(await run(args, { socketPath: sock, askPassword: async () => { prompts++; return "owner-pw"; } })).toBe(0);
        expect(prompts).toBe(1);
      } finally {
        ["CLAUDE_CODE_SESSION_ID", "CLAUDECODE", "CLAUDE_IPC_ALIAS"].forEach((key, i) => {
          if (saved[i] === undefined) delete process.env[key];
          else process.env[key] = saved[i];
        });
      }
    });
  }

  test("a hidden body is shown as a state with the flag for the CLI, and a failure reads as what failed and what to try", async () => {
    const c = new Client(sock);
    const a = uniq("cv-ha");
    const b = uniq("cv-hb");
    await c.register(a, { sessionId: uniq("sid"), cwd: "/a" });
    await c.register(b, { sessionId: uniq("sid"), cwd: "/b" });
    const sent = await c.send({ from: a, to: b, kind: "inform", body: "private words" });
    expect(await run(["show", sent.msgId], { socketPath: sock })).toBe(0);
    const shown = lines.join("\n");
    expect(shown).toContain("hidden · --operator");
    expect(shown).not.toContain("run with");
    // the machine shape keeps its flag, so agents that read bodyHidden still can
    lines = [];
    expect(await run(["show", sent.msgId, "--json"], { socketPath: sock })).toBe(0);
    expect(JSON.parse(lines.join("\n")).message.bodyHidden).toBe(true);

    expect(await run(["show", "msg-nope"], { socketPath: sock })).toBe(1);
    const failure = errs.at(-1)!;
    expect(failure).toBe("no message msg-nope · try: claude-ipc help show");
    expect(failure).not.toContain("not_found");
  });

  test("count on an unknown name points at finding it, not at registering the typo", async () => {
    expect(await run(["count", "nosuchalias-zz"], { socketPath: sock })).toBe(4);
    const text = errs.join("\n");
    expect(text).toContain("claude-ipc who nosuchalias-zz");
    expect(text).not.toContain("claude-ipc register");
    expect(text.match(/try:/g)).toBeNull(); // the broker already named the next command, so no second one is added
  });

  test("prune --dry-run on a broker that predates it deletes nothing and says so; plain prune still works there", async () => {
    let now = 1000;
    const backend2 = new MemoryBackend();
    const registry2 = new Registry(backend2, () => now, { idleS: 300, offlineS: 1800 });
    const real = new Router(backend2, registry2, () => now, () => `msg-o${++idn}`, null, () => {}, {}, false, null, 600, { checkPassword: async () => false });
    // an older broker reads only offlineForS: dryRun and windowS are ignored
    const old = { handle: (req: Request) => {
      if (req.op === "prune") req = { ...req, args: { offlineForS: (req.args as { offlineForS?: number }).offlineForS } } as Request;
      return real.handle(req);
    }, unlockOwner: (req: Request) => real.unlockOwner(req) } as unknown as Router;
    const sock2 = tmpSock();
    const broker2 = startBroker({ router: old, socketPath: sock2 });
    try {
      const c = new Client(sock2);
      const gone = uniq("cv-oldgone");
      await c.register(gone, { sessionId: uniq("sid"), cwd: "/g" });
      now += 4 * 3600;
      const onRoster = async () => ((await c.list()).peers as { alias: string }[]).some((p) => p.alias === gone);
      expect(await run(["prune", "--offline-for", "1h", "--dry-run"], { socketPath: sock2 })).toBe(2);
      expect(errs.join("\n")).toContain("predates --dry-run");
      expect(await onRoster()).toBe(true); // the refused preview deleted nothing
      lines = [];
      expect(await run(["prune", "--offline-for", "1h"], { socketPath: sock2 })).toBe(0);
      expect(lines).toEqual(["pruned 1 offline peer(s)"]);
      expect(await onRoster()).toBe(false);
    } finally {
      broker2.stop();
    }
  });

  test("--dry-run names who would go and changes nothing; a real prune names who it dropped", async () => {
    let now = 1000;
    const backend2 = new MemoryBackend();
    const registry2 = new Registry(backend2, () => now, { idleS: 300, offlineS: 1800 });
    const router2 = new Router(backend2, registry2, () => now, () => `msg-q${++idn}`, null, () => {}, {}, false, null, 600, { checkPassword: async () => false });
    const sock2 = tmpSock();
    const broker2 = startBroker({ router: router2, socketPath: sock2 });
    try {
      const c = new Client(sock2);
      const gone = uniq("cv-gone");
      await c.register(gone, { sessionId: uniq("sid"), cwd: "/g" });
      now += 4 * 3600;
      const stillOnRoster = async () => ((await c.list()).peers as { alias: string }[]).some((p) => p.alias === gone);

      expect(await run(["prune", "--offline-for", "1h", "--dry-run"], { socketPath: sock2 })).toBe(0);
      expect(lines).toEqual(["would prune 1 offline peer(s)"]);
      expect(errs.join("\n")).toBe(`would drop 1: ${gone}`);
      expect(await stillOnRoster()).toBe(true);

      lines = [];
      errs = [];
      expect(await run(["prune", "--offline-for", "1h"], { socketPath: sock2 })).toBe(0);
      expect(errs.join("\n")).toBe(`dropped 1: ${gone}`);
      expect(lines).toEqual(["pruned 1 offline peer(s)"]);
      expect(await stillOnRoster()).toBe(false);
    } finally {
      broker2.stop();
    }
  });

  test("daemon stop keeps its supervisor note off stdout", async () => {
    const child = Bun.spawn(["sleep", "30"]);
    const dir = mkdtempSync(join(tmpdir(), "cv-pid-"));
    const writable = config as { pidPath: string };
    const saved = writable.pidPath;
    writable.pidPath = join(dir, "broker.pid");
    writeFileSync(writable.pidPath, String(child.pid));
    try {
      expect(await run(["daemon", "stop"], { socketPath: sock })).toBe(0);
      expect(lines).toEqual([`stopped broker (pid ${child.pid})`]);
      expect(errs.join("\n")).toContain("launchctl bootout");
    } finally {
      writable.pidPath = saved;
      child.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("register's predecessor digest goes to stderr; stdout is the confirmation alone", async () => {
    // a clock the test can move, so a registered session can age to offline with mail waiting
    let now = 1000;
    const backend2 = new MemoryBackend();
    const registry2 = new Registry(backend2, () => now, { idleS: 300, offlineS: 1800 });
    const router2 = new Router(backend2, registry2, () => now, () => `msg-p${++idn}`, null, () => {}, {}, false, null, 600, { checkPassword: async () => false });
    const sock2 = tmpSock();
    const broker2 = startBroker({ router: router2, socketPath: sock2 });
    const saved = process.env.CLAUDE_CODE_SESSION_ID;
    try {
      const c = new Client(sock2);
      const old = uniq("cv-old");
      const sender = uniq("cv-snd");
      await c.register(old, { sessionId: uniq("sid"), cwd: process.cwd() });
      await c.register(sender, { sessionId: uniq("sid"), cwd: "/s" });
      await c.send({ from: sender, to: old, kind: "inform", body: "left behind" });
      now += 4000; // past the offline window: the old session is dead, its mail still waits
      process.env.CLAUDE_CODE_SESSION_ID = uniq("sid-new");
      expect(await run(["register", uniq("cv-new")], { socketPath: sock2 })).toBe(0);
      expect(lines.length).toBe(1);
      expect(lines[0]).toContain("registered as");
      expect(errs.join("\n")).toContain("predecessor mail in this project");
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
      else process.env.CLAUDE_CODE_SESSION_ID = saved;
      broker2.stop();
    }
  });

  test("compose asks on stderr, refuses an empty note and sends the note exactly as typed", async () => {
    const c = new Client(sock);
    const me = uniq("cv-cm");
    const peer = uniq("cv-cp");
    await c.register(me, { sessionId: uniq("sid"), cwd: "/me" });
    await c.register(peer, { sessionId: uniq("sid"), cwd: "/p" });
    const asked: string[] = [];
    const script = (a: string[]) => ({
      close: () => {},
      ask: async (q: string) => (asked.push(q), a.shift() ?? null),
    });
    // the numbering follows the live list the CLI prints
    const live = (await c.list()).peers.filter((p: { status: string }) => p.status !== "offline").map((p: { alias: string }) => p.alias);
    const pick = String(live.indexOf(peer) + 1);
    expect(pick).not.toBe("0");

    // an all-blank note is refused, and nothing is sent
    expect(await run(["compose", "--from", me], { socketPath: sock, reader: script([pick, "", "   "]) })).toBe(2);
    expect(errs.join("\n")).toContain("note empty · nothing sent");
    expect((await c.count(peer)).count).toBe(0);

    // three answers send; the list and prompts are on stderr, the result alone on stdout, the note untouched
    errs = [];
    lines = [];
    asked.length = 0;
    expect(await run(["compose", "--from", me], { socketPath: sock, reader: script([pick, "", "  the build is green  "]) })).toBe(0);
    expect(asked).toEqual(["to #: ", "kind inform|query|request [inform]: ", "note: "]);
    expect(errs.join("\n")).toContain(`[${pick}] ${peer}`);
    expect(lines.join("\n")).toContain("msgId");
    expect(lines.join("\n")).not.toContain("live peers");
    expect((await c.count(peer)).count).toBe(1);
    expect(backend.history({}).find((m) => m.body.includes("build is green"))?.body).toBe("  the build is green  ");
  });

  test("piped compose reads answers line by line, even when they arrive in one chunk", async () => {
    const c = new Client(sock);
    const me = uniq("cv-pc");
    const peer = uniq("cv-pd");
    await c.register(me, { sessionId: uniq("sid"), cwd: "/me" });
    await c.register(peer, { sessionId: uniq("sid"), cwd: "/p" });
    const live = (await c.list()).peers.filter((p: { status: string }) => p.status !== "offline").map((p: { alias: string }) => p.alias);
    const pick = String(live.indexOf(peer) + 1);
    // a real process, so the real stdin reader is the one under test
    const proc = Bun.spawn(["bun", join(import.meta.dir, "..", "src", "cli.ts"), "compose", "--from", me], {
      stdin: new Blob([`${pick}\ninform\n  hello  \n`]),
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, CLAUDE_IPC_SOCKET: sock },
    });
    const code = await proc.exited;
    expect(await new Response(proc.stderr).text()).not.toContain("note empty");
    expect(code).toBe(0);
    expect(backend.history({}).find((m) => m.body.includes("hello"))?.body).toBe("  hello  ");
  });

  test("compose gives the terminal back before it asks for the owner's password", async () => {
    const saved = [process.env.CLAUDE_CODE_SESSION_ID, process.env.CLAUDECODE, process.env.CLAUDE_IPC_ALIAS];
    delete process.env.CLAUDE_CODE_SESSION_ID;
    delete process.env.CLAUDECODE;
    try {
      const c = new Client(sock);
      await c.unlockOwner("owner-pw");
      await c.register("user", { sessionId: "svc:user", cwd: "/", service: true });
      const peer = uniq("cv-op");
      await c.register(peer, { sessionId: uniq("sid"), cwd: "/p" });
      const live = (await c.list()).peers.filter((p: { status: string }) => p.status !== "offline").map((p: { alias: string }) => p.alias);
      const a = [String(live.indexOf(peer) + 1), "", "for the record"];
      let open = true;
      let openAtPrompt = null as boolean | null;
      const reader = { close: () => void (open = false), ask: async () => a.shift() ?? null };
      const askPassword = async () => {
        openAtPrompt = open;
        return "owner-pw";
      };
      expect(await run(["compose", "--from", "user"], { socketPath: sock, reader, askPassword })).toBe(0);
      expect(openAtPrompt).toBe(false); // an echoing reader on the terminal would show the password as it is typed
    } finally {
      ["CLAUDE_CODE_SESSION_ID", "CLAUDECODE", "CLAUDE_IPC_ALIAS"].forEach((key, i) => {
        if (saved[i] === undefined) delete process.env[key];
        else process.env[key] = saved[i];
      });
    }
  });

  test("compose from a bare shell names the one fix", async () => {
    const saved = [process.env.CLAUDE_CODE_SESSION_ID, process.env.CLAUDE_IPC_ALIAS];
    delete process.env.CLAUDE_CODE_SESSION_ID;
    delete process.env.CLAUDE_IPC_ALIAS;
    try {
      expect(await run(["compose"], { socketPath: sock })).toBe(2);
      expect(errs.join("\n")).toBe("no sender · claude-ipc compose --from <alias>");
    } finally {
      if (saved[0] !== undefined) process.env.CLAUDE_CODE_SESSION_ID = saved[0];
      if (saved[1] !== undefined) process.env.CLAUDE_IPC_ALIAS = saved[1];
    }
  });

  test("grant, grants and revoke run from the owner's shell and are refused in an agent's", async () => {
    const owner = { socketPath: sock, askPassword: async () => "owner-pw" };
    const saved = { id: process.env.CLAUDE_CODE_SESSION_ID, cc: process.env.CLAUDECODE };
    try {
      process.env.CLAUDECODE = "1";
      expect(await run(["grant", "coordinator", "cv-coord", "--project", "/p"], owner)).toBe(2);
      delete process.env.CLAUDECODE;
      delete process.env.CLAUDE_CODE_SESSION_ID;
      expect(await run(["grant", "coordinator", "cv-coord", "--project", "/p"], { socketPath: sock, askPassword: async () => "wrong" })).toBe(2);
      expect(await run(["grant", "coordinator", "cv-coord", "--project", "/p"], owner)).toBe(0);
      lines = [];
      expect(await run(["grants"], { socketPath: sock })).toBe(0);
      expect(lines.join("\n")).toContain("cv-coord: coordinator for /p");
      expect(await run(["revoke", "coordinator", "cv-coord"], owner)).toBe(0);
      lines = [];
      expect(await run(["grants", "--json"], { socketPath: sock })).toBe(0);
      expect(JSON.parse(lines.join("\n")).grants).toEqual([]);
    } finally {
      if (saved.id !== undefined) process.env.CLAUDE_CODE_SESSION_ID = saved.id;
      if (saved.cc !== undefined) process.env.CLAUDECODE = saved.cc;
    }
  });
});
