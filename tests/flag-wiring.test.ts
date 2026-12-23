/**
 * Every allowlisted flag must observably do something, guarding the
 * certified-but-unwired class (`send --body` dropped bodies for 44h).
 *
 * Two layers, because one alone lies: a completeness check that iterates all of
 * COMMAND_FLAGS catches a future unwired flag on a new verb; the behavioral
 * cases then prove the wiring actually reaches the request.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createSign, generateKeyPairSync } from "node:crypto";
import { existsSync, statSync, mkdirSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Registry } from "../src/broker/registry.ts";
import { Router } from "../src/broker/router.ts";
import { startBroker, type BrokerHandle } from "../src/broker/server.ts";
import { Client } from "../src/client.ts";
import { COMMAND_FLAGS, run } from "../src/cli.ts";
import { config } from "../src/config.ts";
import type { OwnerCard } from "../src/models.ts";
import { cardSignedBytes } from "../src/ownerCard.ts";
import type { Request } from "../src/protocol.ts";
import { MemoryBackend } from "../src/storage/memoryBackend.ts";

describe("flag wiring — COMPLETENESS: every allowlisted flag is read by its verb", () => {
  // The mechanical guard the RCA asked for: a verb added with an
  // allowlisted-but-unread flag fails here with no case written for it.
  const source = readFileSync(join(import.meta.dir, "..", "src", "cli.ts"), "utf8");
  // slice the run() switch into per-verb blocks, keyed by `case "<verb>":`
  const runBody = source.slice(source.indexOf("export async function run("));
  const blocks = new Map<string, string>();
  const caseRe = /case "([^"]+)":/g;
  const marks: { verb: string; at: number }[] = [];
  for (let m = caseRe.exec(runBody); m; m = caseRe.exec(runBody)) marks.push({ verb: m[1]!, at: m.index });
  const defaultAt = runBody.indexOf("default:");
  marks.forEach((mk, i) => {
    const end = i + 1 < marks.length ? marks[i + 1]!.at : defaultAt > mk.at ? defaultAt : runBody.length;
    // a verb can share a block with the case above it (fallthrough, e.g. -i/interactive)
    blocks.set(mk.verb, (blocks.get(mk.verb) ?? "") + runBody.slice(mk.at, end));
  });

  for (const [verb, flags] of Object.entries(COMMAND_FLAGS)) {
    for (const flag of flags) {
      test(`${verb} reads --${flag}`, () => {
        // fallthrough verbs (-i shares interactive's body) — search both if the
        // verb's own slice is a bare `case "x":` with no body
        const block = blocks.get(verb) ?? "";
        const dotted = !flag.includes("-") ? `flags.${flag}` : null;
        const bracket = `flags["${flag}"]`;
        const bracketAlt = `flags['${flag}']`;
        const read = block.includes(bracket) || block.includes(bracketAlt) || (dotted !== null && block.includes(dotted));
        // a verb with an empty allowlist has no flags to check; a bodyless
        // fallthrough case (e.g. "-i" → "interactive") reads via its sibling
        const isFallthrough = block.trim().endsWith(`case "${verb}":`) || block.replace(`case "${verb}":`, "").trim().length < 5;
        expect(read || isFallthrough).toBe(true);
      });
    }
  }
});

const tmpSock = (): string => `/tmp/cipc-fw-${process.pid}-${Math.random().toString(36).slice(2, 10)}.sock`;

describe("flag wiring — every allowlisted flag observably does something", () => {
  let broker: BrokerHandle;
  let sock: string;
  let seen: Request[] = [];
  let scratch: string;
  const origLog = console.log;
  const origErr = console.error;
  let errs: string[] = [];
  let idn = 0;

  beforeEach(async () => {
    idn = 0;
    seen = [];
    errs = [];
    const backend = new MemoryBackend();
    const registry = new Registry(backend, () => 1000, { idleS: 300, offlineS: 1800 });
    const real = new Router(backend, registry, () => 1000, () => `msg-${++idn}`, 60, () => {}, {}, false, null, 600, {
      checkPassword: async (p) => p === "owner-pw",
    });
    // the spy IS the point: capture every request the CLI's argv layer produces
    const spy = {
      handle: (req: Request) => {
        seen.push(req);
        return real.handle(req);
      },
      unlockOwner: (req: Request) => real.unlockOwner(req),
    } as unknown as Router;
    sock = tmpSock();
    broker = startBroker({ router: spy, socketPath: sock });
    scratch = mkdtempSync(join(tmpdir(), "ipc-fw-"));
    console.log = () => {};
    console.error = (...a: unknown[]) => {
      errs.push(a.map(String).join(" "));
    };
    // a live peer to address, plus one owned message to act on
    const c = new Client(sock, undefined, join(scratch, "tokens"));
    await c.register("peer", { sessionId: "sid-peer", cwd: "/p" });
    await c.register("me", { sessionId: "sid-me", cwd: "/m" });
    await c.send({ from: "peer", to: "me", kind: "request", body: "act on this" }); // msg-1
    seen = [];
  });
  afterEach(() => {
    console.log = origLog;
    console.error = origErr;
    broker.stop();
    rmSync(scratch, { recursive: true, force: true });
  });

  const cli = (args: string[]) => run(args, { socketPath: sock, askPassword: async () => "owner-pw" });
  const captured = (op: string) => seen.filter((r) => r.op === op).map((r) => r.args as Record<string, unknown>);

  test("send: to/from/kind/ttl/reply-by reach the broker; no-reply-expected nulls the deadline", async () => {
    await cli(["send", "--to", "peer", "--from", "me", "--kind", "query", "--ttl", "90s", "--reply-by", "5m", "S1"]);
    const [a] = captured("send");
    expect(a).toMatchObject({ to: "peer", from: "me", kind: "query", ttlS: 90, replyByS: 300, body: "S1" });
    seen = [];
    await cli(["send", "--to", "peer", "--from", "me", "--kind", "query", "--no-reply-expected", "S2"]);
    expect(captured("send")[0]).toMatchObject({ replyByS: null });
  });

  test("send: several names and a conversation reach the broker", async () => {
    expect(await cli(["send", "--to", "peer", "--conversation", "conv-none", "--from", "me", "S3"])).toBe(2);
    expect(captured("send")).toEqual([]);
    seen = [];
    await cli(["send", "--to", "peer, other", "--conversation", "conv-msg-1", "--from", "me", "--kind", "query", "S4"]);
    expect(captured("conversation")[0]).toMatchObject({ id: "conv-msg-1" });
    expect(captured("send")[0]).toMatchObject({ to: ["peer", "other"], conversationId: "conv-msg-1" });
  });

  test("send: body-file carries the file's bytes; --body is a loud guard, not a silent drop", async () => {
    const f = join(scratch, "b.txt");
    writeFileSync(f, "from the file");
    await cli(["send", "--to", "peer", "--from", "me", "--body-file", f]);
    expect(captured("send")[0]).toMatchObject({ body: "from the file" });
    seen = [];
    expect(await cli(["send", "--to", "peer", "--from", "me", "--body", "oops"])).toBe(2);
    expect(errs.join("\n")).toContain("positional");
    expect(captured("send").length).toBe(0); // refused before the broker
  });

  test("reply: from/corr/status/partial/body-file all observable; --body guarded", async () => {
    const f = join(scratch, "r.txt");
    writeFileSync(f, "the answer");
    await cli(["reply", "--corr", "msg-1", "--from", "me", "--partial", "--body-file", f]);
    expect(captured("reply")[0]).toMatchObject({ corrId: "msg-1", from: "me", terminal: false, body: "the answer" });
    seen = [];
    await cli(["reply", "msg-1", "--from", "me", "--status", "error", "--cc"]);
    expect(captured("reply")[0]).toMatchObject({ status: "error", cc: true });
    seen = [];
    expect(await cli(["reply", "msg-1", "--from", "me", "--body", "oops"])).toBe(2);
    expect(errs.join("\n")).toContain("positional");
    expect(captured("reply").length).toBe(0);
  });

  test("inbox: alias/consume/project observable", async () => {
    await cli(["inbox", "--alias", "me", "--consume"]);
    expect(captured("check")[0]).toMatchObject({ alias: "me", consume: true });
    seen = [];
    await cli(["inbox", "--project", "/m"]);
    expect(captured("check")[0]).toMatchObject({ project: "/m" });
  });

  test("count: --alias reaches the broker (the live unwired-flag fixture) and --project too", async () => {
    await cli(["count", "--alias", "me"]);
    expect(captured("count")[0]).toMatchObject({ alias: "me" });
    seen = [];
    await cli(["count", "--project", "/m"]);
    expect(captured("count")[0]).toMatchObject({ project: "/m" });
  });

  test("count: --unseen reaches the broker for alias and project", async () => {
    await cli(["count", "me", "--unseen"]);
    expect(captured("count")[0]).toMatchObject({ alias: "me", unseen: true });
    seen = [];
    await cli(["count", "--project", "/m", "--unseen"]);
    expect(captured("count")[0]).toMatchObject({ project: "/m", unseen: true });
  });

  test("digest --project reaches the broker; asks --all sends the op", async () => {
    await cli(["digest", "--project", "/m", "--json"]);
    expect(captured("digest")[0]).toMatchObject({ project: "/m" });
    seen = [];
    await cli(["asks", "--all", "--json"]);
    expect(seen.filter((r) => r.op === "asks").length).toBe(1);
  });

  test("orphans/prune/log/status flags reach the broker", async () => {
    await cli(["orphans", "--project", "/m"]);
    expect(captured("orphans")[0]).toMatchObject({ project: "/m" });
    await cli(["prune", "--offline-for", "2h"]);
    // plain prune is one request with the window and nothing else
    expect(captured("prune").length).toBe(1);
    expect(captured("prune")[0]).toEqual({ offlineForS: 7200 });
    seen = [];
    // a dry run is one request: the real window rides as windowS, and offlineForS is one nothing can meet
    await cli(["prune", "--dry-run"]);
    expect(captured("prune").length).toBe(1);
    expect(captured("prune")[0]).toMatchObject({ dryRun: true, windowS: 86400, offlineForS: 1e12 });
    seen = [];
    await cli(["log", "--peer", "peer", "--since", "5", "--operator"]);
    expect(captured("history")[0]).toMatchObject({ peer: "peer", since: 5, operator: true });
    seen = [];
    await cli(["log", "--all"]);
    expect(captured("history")[0]).toMatchObject({ operator: true });
    await cli(["status", "msg-1", "--operator"]);
    expect(captured("status")[0]).toMatchObject({ msgId: "msg-1", operator: true });
  });

  test("accept/decline/snooze --as and --reason; cancel --corr", async () => {
    await cli(["accept", "msg-1", "--as", "me"]);
    expect(captured("accept")[0]).toMatchObject({ alias: "me", msgId: "msg-1" });
    await cli(["snooze", "msg-1", "--as", "me"]);
    expect(captured("snooze")[0]).toMatchObject({ alias: "me", msgId: "msg-1" });
    await cli(["decline", "msg-1", "--as", "me", "--reason", "not mine"]);
    expect(captured("decline")[0]).toMatchObject({ from: "me", msgId: "msg-1", reason: "not mine" });
    await cli(["cancel", "--corr", "msg-1"]);
    expect(captured("cancel")[0]).toMatchObject({ corrId: "msg-1" });
  });

  test("send --wake reaches the broker on an inform and is refused for a query; done --as ends one note", async () => {
    await cli(["send", "--to", "peer", "--from", "me", "--wake", "PR 41 reviewed"]);
    expect(captured("send")[0]).toMatchObject({ kind: "inform", wake: true });
    seen = [];
    expect(await cli(["send", "--to", "peer", "--from", "me", "--kind", "query", "--wake", "which port?"])).toBe(2);
    expect(captured("send")).toEqual([]); // refused before the broker saw anything
    const note = await new Client(sock, undefined, join(scratch, "tokens")).send({ from: "peer", to: "me", kind: "inform", body: "fyi" });
    seen = [];
    mkdirSync(config.tokensDir, { recursive: true });
    writeFileSync(join(config.tokensDir, "me"), readFileSync(join(scratch, "tokens", "me")), { mode: 0o600 });
    try {
      expect(await cli(["done", note.msgId, "--as", "me"])).toBe(0);
      expect(captured("done")[0]).toMatchObject({ alias: "me", msgIds: [note.msgId] });
      const ask = await new Client(sock, undefined, join(scratch, "tokens")).send({ from: "peer", to: "me", kind: "query", body: "which port?" });
      expect(await cli(["done", ask.msgId, "--as", "me"])).toBe(1); // a question someone waits on is kept, so nothing ended
    } finally {
      rmSync(join(config.tokensDir, "me"), { force: true });
    }
  });

  test("register: --as and --tty reach the broker (needs a session id)", async () => {
    const prev = process.env.CLAUDE_CODE_SESSION_ID;
    process.env.CLAUDE_CODE_SESSION_ID = "sid-fw-reg";
    try {
      await cli(["register", "--as", "fw-name", "--tty", "/dev/ttys009"]);
      expect(captured("register")[0]).toMatchObject({ alias: "fw-name", tty: "/dev/ttys009" });
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
      else process.env.CLAUDE_CODE_SESSION_ID = prev;
    }
  });

  test("send --source sends as a registered service; register --takeover reaches the broker", async () => {
    await cli(["send", "--source", "fw-tool", "--to", "peer", "hello"]);
    expect(captured("register")[0]).toMatchObject({ alias: "fw-tool", service: true, sessionId: "svc:fw-tool" });
    expect(captured("send")[0]).toMatchObject({ from: "fw-tool", to: "peer", body: "hello" });
    seen = [];
    const prev = process.env.CLAUDE_CODE_SESSION_ID;
    process.env.CLAUDE_CODE_SESSION_ID = "sid-fw-take";
    try {
      await cli(["register", "fw-take", "--takeover"]);
      expect(captured("register")[0]).toMatchObject({ alias: "fw-take", takeover: true });
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
      else process.env.CLAUDE_CODE_SESSION_ID = prev;
    }
  });

  test("send --quote attaches the turn it found, and refuses before the broker when it finds none", async () => {
    const proj = join(config.transcriptRoot, "-fw");
    mkdirSync(proj, { recursive: true });
    writeFileSync(
      join(proj, "sid-me.jsonl"),
      JSON.stringify({ type: "user", uuid: "fw-u1", origin: { kind: "human" }, message: { content: "please go ahead and merge" } }) + "\n",
    );
    const prev = process.env.CLAUDE_CODE_SESSION_ID;
    process.env.CLAUDE_CODE_SESSION_ID = "sid-me";
    try {
      await cli(["send", "--to", "peer", "--from", "me", "--quote", "go ahead and merge", "Q1"]);
      expect(captured("send")[0]).toMatchObject({
        contextPtr: { ownerQuote: { words: "go ahead and merge", sessionId: "sid-me", entryUuid: "fw-u1" } },
      });
      seen = [];
      expect(await cli(["send", "--to", "peer", "--from", "me", "--quote", "something never typed here", "Q2"])).toBe(2);
      expect(captured("send").length).toBe(0);
      await cli(["send", "--to", "peer", "--from", "me", "--for-owner", "Q3"]);
      expect(captured("send")[0]).toMatchObject({ contextPtr: { ownerQuote: { words: "please go ahead and merge", entryUuid: "fw-u1" } } });
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
      else process.env.CLAUDE_CODE_SESSION_ID = prev;
      rmSync(proj, { recursive: true, force: true });
    }
  });

  test("board post and read carry --topic, --kind, --ttl, --quote, --all and --from to the broker", async () => {
    const proj = join(config.transcriptRoot, "-fw-board");
    mkdirSync(proj, { recursive: true });
    writeFileSync(
      join(proj, "sid-me.jsonl"),
      JSON.stringify({ type: "user", uuid: "fw-b1", origin: { kind: "human" }, message: { content: "keep the posts short and plain" } }) + "\n",
    );
    mkdirSync(config.tokensDir, { recursive: true });
    writeFileSync(join(config.tokensDir, "me"), readFileSync(join(scratch, "tokens", "me")), { mode: 0o600 });
    const prev = process.env.CLAUDE_CODE_SESSION_ID;
    process.env.CLAUDE_CODE_SESSION_ID = "sid-me";
    try {
      expect(await cli(["board", "post", "--topic", "owner", "--kind", "lesson", "--ttl", "1h", "--quote", "keep the posts short and plain", "--from", "me", "short posts"])).toBe(0);
      expect(captured("board_post")[0]).toMatchObject({
        from: "me", topic: "owner", kind: "lesson", ttlS: 3600, text: "short posts",
        ownerQuote: { words: "keep the posts short and plain", sessionId: "sid-me", entryUuid: "fw-b1" },
      });
      seen = [];
      expect(await cli(["board", "post", "--topic", "owner", "--quote", "words nobody typed here", "--from", "me", "x"])).toBe(2);
      expect(captured("board_post").length).toBe(0); // refused before the broker
      await cli(["board", "read", "--topic", "owner", "--all", "--from", "me"]);
      expect(captured("board_read")[0]).toMatchObject({ alias: "me", topic: "owner", all: true });
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CODE_SESSION_ID;
      else process.env.CLAUDE_CODE_SESSION_ID = prev;
      rmSync(proj, { recursive: true, force: true });
      rmSync(join(config.tokensDir, "me"), { force: true });
    }
  });

  test("send --card puts the forwarded card in the request, and refuses before the broker for a message with none", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ipc-fw-keys-"));
    const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    writeFileSync(join(dir, "day.pem"), pair.publicKey.export({ type: "spki", format: "pem" }));
    const writable = config as { ownerKeysDir: string };
    const savedKeys = config.ownerKeysDir;
    writable.ownerKeysDir = dir;
    const now = Math.floor(Date.now() / 1000);
    const unsigned: OwnerCard = { id: "fw1", verb: "task", project: null, session: "peer", text: "do the thing", created: now, expires: now + 3600, nonce: "n", sig: null };
    const card: OwnerCard = { ...unsigned, sig: { key_id: "day", alg: "ES256", value: createSign("SHA256").update(cardSignedBytes(unsigned), "utf8").sign(pair.privateKey).toString("base64") } };
    const c = new Client(sock, undefined, join(scratch, "tokens"));
    await c.unlockOwner("owner-pw");
    await c.register("user", { sessionId: "svc:user", cwd: "/", service: true });
    const sent = (await c.send({ from: "user", to: "me", kind: "request", body: "Owner card fw1 (task)\n\ndo the thing", contextPtr: { sessionId: "svc:user", transcriptPath: "", cwd: "/", card } })) as { msgId: string };
    seen = [];
    // the CLI reads its own token store, so hand it the token this scratch client was given
    mkdirSync(config.tokensDir, { recursive: true });
    writeFileSync(join(config.tokensDir, "me"), readFileSync(join(scratch, "tokens", "me")), { mode: 0o600 });
    try {
      expect(await cli(["send", "--to", "peer", "--from", "me", "--card", sent.msgId, "C1"])).toBe(0);
      expect(captured("send")[0]).toMatchObject({ from: "me", to: "peer", body: "C1", contextPtr: { relayedCard: { card, via: sent.msgId } } });
      seen = [];
      expect(await cli(["send", "--to", "peer", "--from", "me", "--card", "msg-1", "C2"])).toBe(2); // msg-1 holds no card
      expect(captured("send").length).toBe(0);
    } finally {
      writable.ownerKeysDir = savedKeys;
      rmSync(dir, { recursive: true, force: true });
      rmSync(join(config.tokensDir, "me"), { force: true });
    }
  });

  test("grant and revoke carry --project to the broker", async () => {
    const saved = { id: process.env.CLAUDE_CODE_SESSION_ID, cc: process.env.CLAUDECODE };
    delete process.env.CLAUDE_CODE_SESSION_ID;
    delete process.env.CLAUDECODE;
    try {
      await cli(["grant", "coordinator", "peer", "--project", "/m"]);
      expect(captured("grant")[0]).toMatchObject({ alias: "peer", role: "coordinator", project: "/m" });
      await cli(["revoke", "coordinator", "peer", "--project", "/m"]);
      expect(captured("revoke")[0]).toMatchObject({ alias: "peer", project: "/m" });
    } finally {
      if (saved.id !== undefined) process.env.CLAUDE_CODE_SESSION_ID = saved.id;
      if (saved.cc !== undefined) process.env.CLAUDECODE = saved.cc;
    }
  });

  test("verify --json and release reach their ops", async () => {
    await cli(["verify", "msg-1", "--json"]);
    expect(captured("status")[0]).toMatchObject({ msgId: "msg-1" });
    await cli(["release", "me"]);
    expect(captured("release")[0]).toMatchObject({ alias: "me" });
  });

  test("tail --once returns after one snapshot with --operator observable", async () => {
    expect(await cli(["tail", "--once", "--operator"])).toBe(0);
    expect(captured("history")[0]).toMatchObject({ operator: true });
  });

  test("dash words are plain values wherever a value goes: bodies, queries and flag values", async () => {
    for (const body of ["-ok", "-h", "- x", "- deploy complete", "-5 degrees"]) {
      seen = [];
      await cli(["send", "--to", "peer", "--from", "me", body]);
      expect(captured("send")[0]).toMatchObject({ body });
    }
    seen = [];
    await cli(["feedback", "--from", "me", "-h"]);
    expect(captured("send")[0]).toMatchObject({ body: "[feedback] -h" });
    seen = [];
    await cli(["who", "-peer", "--json"]);
    expect(seen.some((r) => r.op === "list")).toBe(true);
    seen = [];
    await cli(["log", "--since", "-5"]);
    expect(captured("history")[0]).toMatchObject({ since: -5 });
  });

  test("--help is help only as the first word after a command, and then nothing runs", async () => {
    for (const argv of [["send", "--help"], ["feedback", "--help"], ["who", "--help", "x"], ["prune", "--help"]]) {
      seen = [];
      expect(await cli(argv)).toBe(0);
      expect(seen.length).toBe(0);
    }
    // later in the line it is an unknown flag, refused before anything is sent
    seen = [];
    expect(await cli(["send", "--to", "peer", "--from", "me", "--help"])).toBe(2);
    expect(seen.length).toBe(0);
  });

  // deliberately not covered: `compose --from` (interactive, needs a tty —
  // exercised by the compose flow itself), and verbs with empty allowlists.
});

test("seat CLI wires peers and TTL, pins --from to the seat credential, and retires its private file", async () => {
  const db = new MemoryBackend();
  let now = 1000;
  const clock = () => now;
  const registry = new Registry(db, clock, { idleS: 300, offlineS: 1800 });
  const router = new Router(db, registry, clock, () => crypto.randomUUID());
  const sock = tmpSock();
  const broker = startBroker({ router, socketPath: sock });
  const originalAlias = process.env.CLAUDE_IPC_ALIAS;
  const originalFile = process.env.CLAUDE_IPC_TOKEN_FILE;
  const log = console.log;
  const err = console.error;
  const lines: string[] = [];
  const parent = "seat-cli-parent";
  const peer = "seat-cli-peer";
  const alias = parent + "/gemini";
  const cli = (args: string[]) => run(args, { socketPath: sock });
  try {
    console.log = (value) => void lines.push(String(value));
    console.error = () => {};
    delete process.env.CLAUDE_IPC_TOKEN_FILE;
    process.env.CLAUDE_IPC_ALIAS = parent;
    const client = new Client(sock);
    await client.register(parent, { sessionId: parent, cwd: "/p" });
    await client.register(peer, { sessionId: peer, cwd: "/p" });
    expect(await cli(["seat", "open", "gemini", "--peers", peer, "--ttl", "2m"])).toBe(0);
    const assignment = lines.pop()!;
    expect(assignment.startsWith(`CLAUDE_IPC_ALIAS=${alias} CLAUDE_IPC_TOKEN_FILE='`)).toBe(true);
    const file = assignment.slice(assignment.indexOf("='") + 2, -1);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(file.startsWith(join(config.tokensDir, "@seats", parent) + "/")).toBe(true);
    expect(assignment.includes(readFileSync(file, "utf8").trim())).toBe(false);
    process.env.CLAUDE_IPC_ALIAS = alias;
    process.env.CLAUDE_IPC_TOKEN_FILE = file;
    expect(await cli(["send", "--to", peer, "hello"])).toBe(0);
    for (const flags of [["--from", parent], ["--from", "user"], ["--for-owner"], ["--kind", "request"]]) {
      expect(await cli(["send", "--to", peer, ...flags, "no"])).not.toBe(0);
    }
    expect(db.pending(peer).map(m => m.body)).toEqual(["hello"]);
    now += 120;
    expect(await cli(["send", "--to", peer, "expired"])).not.toBe(0);
    process.env.CLAUDE_IPC_ALIAS = parent;
    delete process.env.CLAUDE_IPC_TOKEN_FILE;
    expect(await cli(["seat", "open", "gemini"])).toBe(0);
    const next = lines.pop()!;
    const nextFile = next.slice(next.indexOf("='") + 2, -1);
    expect(nextFile).not.toBe(file);
    expect(existsSync(file)).toBe(false);
    expect(await cli(["seat", "close", "gemini"])).toBe(0);
    expect(existsSync(nextFile)).toBe(false);
  } finally {
    if (originalAlias === undefined) delete process.env.CLAUDE_IPC_ALIAS;
    else process.env.CLAUDE_IPC_ALIAS = originalAlias;
    if (originalFile === undefined) delete process.env.CLAUDE_IPC_TOKEN_FILE;
    else process.env.CLAUDE_IPC_TOKEN_FILE = originalFile;
    console.log = log;
    console.error = err;
    broker.stop();
  }
});
