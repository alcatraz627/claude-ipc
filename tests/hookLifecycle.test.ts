/**
 * The hooks driven END-TO-END as subprocesses — the layer nothing covered when
 * the register-time orphan surfacing shipped (the RPC had tests; the wiring had
 * none, and "does it fire on a resumed session" stayed an open question for two
 * days). Asserts the surfacing on fresh AND resume-shaped inputs, plus the
 * once-per-session UPS fallback with its marker semantics.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { closeSync, openSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Registry } from "../src/broker/registry.ts";
import { Router } from "../src/broker/router.ts";
import { startBroker, type BrokerHandle } from "../src/broker/server.ts";
import { Client } from "../src/client.ts";
import { makeMessage } from "../src/models.ts";
import { MAX_FRAME_BYTES } from "../src/protocol.ts";
import { MemoryBackend } from "../src/storage/memoryBackend.ts";

const HOME = mkdtempSync(join(tmpdir(), "ipc-hooks-"));
const sock = join(HOME, "ipc.sock");
// The project dir must be NON-ephemeral: sessionStart's isEphemeral() rightly
// skips /tmp and /var/folders (transient sub-agent cwds), so a tmp project dir
// would make the hook a no-op and the test would pass vacuously. Use a
// gitignored repo-local dir — non-ephemeral to the hook, and a crash-leaked
// dir stays inside the repo's ignored space, never in the user's $HOME.
const testTmp = join(import.meta.dir, "..", ".test-tmp");
mkdirSync(testTmp, { recursive: true });
const projDir = mkdtempSync(join(testTmp, "hooktest-"));

async function runHook(script: string, input: Record<string, unknown>): Promise<string> {
  const proc = Bun.spawn(["bun", "run", `${import.meta.dir}/../src/hooks/${script}`], {
    env: { ...process.env, CLAUDE_IPC_HOME: HOME, CLAUDE_IPC_SOCKET: sock, CLAUDE_IPC_BADGE: "0" },
    stdin: new TextEncoder().encode(JSON.stringify(input)),
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  return out;
}

describe("hook lifecycle — the wiring, not just the RPC", () => {
  let broker: BrokerHandle;

  const backend = new MemoryBackend();

  beforeAll(async () => {
    const legacy = { sessionId: "sid-preupgrade", cwd: projDir, caps: [], pid: null, tty: null, lastSeen: 0, status: "offline" as const };
    backend.saveRegistry(["older", "resume"].map(alias => ({ ...legacy, alias, token: "fixture-" + alias })));
    const registry = new Registry(backend, () => Math.floor(Date.now() / 1000), { idleS: 300, offlineS: 1800 });
    let idn = 0;
    const router = new Router(backend, registry, () => Math.floor(Date.now() / 1000), () => `msg-${++idn}`, null);
    broker = startBroker({ router, socketPath: sock });
    // a predecessor lane in this project dies holding an owner directive
    const c = new Client(sock, undefined, join(HOME, "tokens"));
    await c.register("hl-pred", { sessionId: "sid-hl-pred", cwd: projDir });
    await c.register("hl-mailer", { sessionId: "sid-hl-mailer", cwd: "/elsewhere" });
    await c.send({ from: "hl-mailer", to: "hl-pred", kind: "request", body: "owner directive needing ack" });
    await c.leave("hl-pred");
  });
  afterAll(() => {
    broker.stop();
    rmSync(projDir, { recursive: true, force: true });
  });

  test("SessionStart resumes a legacy sibling, drains its mail and explains a missing session token", async () => {
    const session = { session_id: "sid-preupgrade", cwd: projDir, source: "resume" };
    const first = await runHook("sessionStart.ts", { ...session, session_title: "unused-name" });
    expect(first).toContain("session token");
    expect(first).not.toContain("taken or reserved");
    const client = new Client(sock, undefined, join(HOME, "tokens"));
    await client.send({ from: "hl-mailer", to: "resume", kind: "inform", body: "queued before reconnect" });
    writeFileSync(join(HOME, "tokens", "resume"), "fixture-resume", { mode: 0o600 });
    const out = await runHook("sessionStart.ts", { ...session, session_title: "resume" });
    expect(out).toContain("queued before reconnect");
    writeFileSync(join(HOME, "tokens", "older"), "fixture-older", { mode: 0o600 });
    expect(await runHook("sessionStart.ts", { ...session, session_title: "older" })).toContain("You are older");
  });

  test("prompt hook delivers project mail alongside an oversized personal row", async () => {
    const alias = "hl-large";
    const session = { session_id: "sid-hl-large", cwd: projDir, session_title: alias };
    const client = new Client(sock, undefined, join(HOME, "tokens"));
    await client.register(alias, { sessionId: session.session_id, cwd: projDir });
    const large = makeMessage({ id: "legacy-large", kind: "inform", fromAlias: "hl-mailer", toAlias: alias,
      ts: 1, body: "x".repeat(MAX_FRAME_BYTES) });
    backend.append(large);
    backend.enqueue(large.id, alias);
    await client.send({ from: "hl-mailer", to: "proj:" + projDir, kind: "inform", body: "project mail arrived" });
    const out = await runHook("userPromptSubmit.ts", session);
    expect(out).toContain("project mail arrived");
    expect(out).toContain(large.id);
    expect(backend.deliveryStates(alias).get(large.id)).toBe("queued");
    expect(await runHook("userPromptSubmit.ts", session)).not.toContain("project mail arrived");
  });

  test("prompt hook says how much mail did not fit, and the next turn brings it", async () => {
    const alias = "hl-paged";
    const session = { session_id: "sid-hl-paged", cwd: "/elsewhere", session_title: alias };
    const client = new Client(sock, undefined, join(HOME, "tokens"));
    await client.register(alias, { sessionId: session.session_id, cwd: "/elsewhere" });
    for (const tag of ["first-half", "second-half"]) {
      await client.send({ from: "hl-mailer", to: alias, kind: "inform", body: tag + "x".repeat(MAX_FRAME_BYTES / 2) });
    }
    const first = await runHook("userPromptSubmit.ts", session);
    expect(first).toContain("first-half");
    expect(first).toContain("1 more message did not fit this delivery");
    const second = await runHook("userPromptSubmit.ts", session);
    expect(second).toContain("second-half");
    expect(second).not.toContain("did not fit");
  });

  test("PostToolUse shows mail that arrives mid-turn once, and prints nothing for an empty box", async () => {
    const alias = "hl-ptu";
    const session = { session_id: "sid-hl-ptu", cwd: projDir, session_title: alias, hook_event_name: "PostToolUse", tool_name: "Bash" };
    const client = new Client(sock, undefined, join(HOME, "tokens"));
    await client.register(alias, { sessionId: session.session_id, cwd: projDir });
    expect(await runHook("postToolUse.ts", session)).toBe("");
    await client.send({ from: "hl-mailer", to: alias, kind: "inform", body: "mid-turn note" });
    await client.send({ from: "hl-mailer", to: alias, kind: "query", body: "mid-turn question?" });
    const first = JSON.parse(await runHook("postToolUse.ts", session)) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
    expect(first.hookSpecificOutput.hookEventName).toBe("PostToolUse");
    expect(first.hookSpecificOutput.additionalContext).toContain("mid-turn note");
    expect(first.hookSpecificOutput.additionalContext).toContain("mid-turn question?");
    expect(await runHook("postToolUse.ts", session)).toBe(""); // shown once, never again
    // the note counted as read; the question still waits for an answer
    expect((await client.check(alias)).messages.map((m: { body: string }) => m.body)).toEqual(["mid-turn question?"]);
  });

  test("a helper agent's steps never take its parent's mail", async () => {
    const alias = "hl-parent";
    const session = { session_id: "sid-hl-parent", cwd: "/elsewhere", session_title: alias };
    const client = new Client(sock, undefined, join(HOME, "tokens"));
    await client.register(alias, { sessionId: session.session_id, cwd: "/elsewhere" });
    await client.send({ from: "hl-mailer", to: alias, kind: "inform", body: "for the main window" });
    const helper = { ...session, agent_id: "abuilder-2c961b970abf699b", agent_type: "builder" };
    for (const hook of ["postToolUse.ts", "userPromptSubmit.ts", "stop.ts"]) expect(await runHook(hook, helper)).toBe("");
    expect(await runHook("postToolUse.ts", session)).toContain("for the main window");
  });

  test("an unwritable hook stdout leaves the notice available in the inbox", async () => {
    const alias = "hl-write-error";
    const session = { session_id: "sid-write-error", cwd: projDir, session_title: alias, hook_event_name: "PostToolUse" };
    const client = new Client(sock, undefined, join(HOME, "tokens"));
    await client.register(alias, { sessionId: session.session_id, cwd: projDir });
    const { msgId } = await client.send({ from: "hl-mailer", to: alias, kind: "inform", body: "keep this notice" });
    const fd = openSync("/dev/null", "r");
    try {
      const proc = Bun.spawn(["bun", "run", join(import.meta.dir, "../src/hooks/postToolUse.ts")], {
        env: { ...process.env, CLAUDE_IPC_HOME: HOME, CLAUDE_IPC_SOCKET: sock },
        stdin: new TextEncoder().encode(JSON.stringify(session)), stdout: fd, stderr: "ignore",
      });
      await proc.exited;
    } finally { closeSync(fd); }
    expect(backend.deliveriesFor(msgId)[0]?.state).toBe("delivered");
    expect((await client.check(alias)).messages).toMatchObject([{ id: msgId }]);
  });

  test("PostToolUse with the broker down prints nothing and returns at once", async () => {
    const proc = Bun.spawn(["bun", "run", `${import.meta.dir}/../src/hooks/postToolUse.ts`], {
      env: { ...process.env, CLAUDE_IPC_HOME: HOME, CLAUDE_IPC_SOCKET: join(HOME, "nobody-home.sock") },
      stdin: new TextEncoder().encode(JSON.stringify({ session_id: "sid-hl-down", cwd: projDir })),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await new Response(proc.stdout).text()).toBe("");
    expect(await proc.exited).toBe(0);
  });

  test("a project wake names its mailbox and only a member can end the notice", async () => {
    const alias = "hl-project-wake";
    const cwd = join(projDir, "wake lane");
    const session = { session_id: alias, session_title: alias, cwd };
    const client = new Client(sock, undefined, join(HOME, "tokens"));
    await client.register(alias, { sessionId: alias, cwd });
    const { msgId } = await client.send({ from: "hl-mailer", to: "proj:" + cwd, kind: "inform", body: "Report ready.", wake: true });
    const nudge = JSON.parse(await runHook("stop.ts", session)).reason;
    expect(nudge).toContain(`claude-ipc inbox --project '${cwd}'`);
    expect(nudge).toContain(`claude-ipc done ${msgId}`);
    expect((await client.done("hl-mailer", [msgId])).ended).toEqual([]);
    expect(await runHook("userPromptSubmit.ts", session)).toContain("Report ready.");
    const second = await client.send({ from: "hl-mailer", to: "proj:" + cwd, kind: "inform", body: "Already shown.", wake: true });
    expect(await runHook("userPromptSubmit.ts", session)).toContain("Already shown.");
    expect(await runHook("stop.ts", session)).not.toContain(second.msgId);
    expect((await client.done(alias, [msgId])).ended).toEqual([msgId]);
    expect((await client.checkProject(cwd, false, alias)).messages.map((m: { id: string }) => m.id)).not.toContain(msgId);
  });

  test("the Stop hook nudges a big unread pile once per session, and never blocks a small one", async () => {
    const alias = "hl-pile";
    const session = { session_id: "sid-hl-pile", cwd: projDir, session_title: alias };
    const client = new Client(sock, undefined, join(HOME, "tokens"));
    await client.register(alias, { sessionId: session.session_id, cwd: projDir });
    await client.send({ from: "hl-mailer", to: alias, kind: "inform", body: "one note" });
    expect(await runHook("stop.ts", session)).toBe(""); // a single young note never holds the turn
    for (let i = 0; i < 11; i++) await client.send({ from: "hl-mailer", to: alias, kind: "inform", body: `bot notice ${i}` });
    const first = JSON.parse(await runHook("stop.ts", session)) as { decision: string; reason: string };
    expect(first.decision).toBe("block");
    expect(first.reason).toContain("12 unread for hl-pile");
    expect(first.reason).toContain("hl-mailer 12");
    expect(await runHook("stop.ts", session)).toBe(""); // the second turn end is left alone
  });

  test("a question already reminded about does not hide a growing pile from the Stop hook", async () => {
    const alias = "hl-pile2";
    const session = { session_id: "sid-hl-pile2", cwd: projDir, session_title: alias };
    const client = new Client(sock, undefined, join(HOME, "tokens"));
    await client.register(alias, { sessionId: session.session_id, cwd: projDir });
    await client.send({ from: "hl-mailer", to: alias, kind: "query", body: "still open?", replyByS: 300 });
    expect(await runHook("stop.ts", session)).toContain("you haven't answered"); // its one block
    for (let i = 0; i < 11; i++) await client.send({ from: "hl-mailer", to: alias, kind: "inform", body: `bot notice ${i}` });
    expect(await runHook("stop.ts", session)).toContain("12 unread for hl-pile2");
    const after = await runHook("stop.ts", session);
    expect(after).toContain("Still awaiting your reply");
    expect(after).not.toContain("unread");
  });

  test("sessionStart surfaces the dead predecessor on a FRESH start", async () => {
    const out = await runHook("sessionStart.ts", {
      session_id: "sid-hl-fresh",
      cwd: projDir,
      source: "startup",
      session_title: "hl-fresh-lane",
    });
    expect(out).toContain("hl-pred");
    expect(out).toContain("peek");
  });

  test("sessionStart surfaces it on a RESUME-shaped start too (source-agnostic)", async () => {
    const out = await runHook("sessionStart.ts", {
      session_id: "sid-hl-resumed",
      cwd: projDir,
      source: "resume",
      session_title: "hl-resumed-lane",
    });
    expect(out).toContain("hl-pred");
  });

  // Boot-survey U5 — 6/6 respondents: boot must lead with WHO I AM and WHAT I OWE,
  // not a directory of who exists. Identity first; open asks with the exact reply
  // command; the roster demoted to a count behind the peers verb.
  test("sessionStart leads with identity and demotes the roster to a count", async () => {
    const c = new Client(sock, undefined, join(HOME, "tokens"));
    // Same session id + shared tokens dir, so the hook's own register keeps ownership.
    await c.register("hl-digest-lane", { sessionId: "sid-hl-digest", cwd: projDir });
    await c.send({ from: "hl-mailer", to: "hl-digest-lane", kind: "query", body: "what is the plan?" });
    const out = await runHook("sessionStart.ts", {
      session_id: "sid-hl-digest",
      cwd: projDir,
      source: "startup",
      session_title: "hl-digest-lane",
    });
    const ctx = (JSON.parse(out) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput
      .additionalContext;
    expect(ctx.startsWith("You are hl-digest-lane")).toBe(true); // identity is the FIRST line
    expect(ctx).toContain("await YOUR reply"); // obligations, not inventory
    expect(ctx).toContain(`claude-ipc reply`); // with the exact command
    expect(ctx).toContain("full list: claude-ipc peers"); // roster demoted…
    expect(ctx).not.toContain("(message one with"); // …the 12-row dump is gone
  });

  // Boot-survey U6 — B7 ("does SessionStart fire on platform-resume?") closes by
  // design: the UPS fallback delivers the SAME digest once when no marker exists,
  // so the wire being untrustworthy no longer matters.
  test("UPS fallback delivers the full identity digest when SessionStart never ran", async () => {
    const first = await runHook("userPromptSubmit.ts", { session_id: "sid-hl-upsdigest", cwd: projDir });
    expect(first).toContain("You are"); // identity, not just the orphan note
    expect(first).toContain("dead mailbox"); // orphan note still rides along
    const second = await runHook("userPromptSubmit.ts", { session_id: "sid-hl-upsdigest", cwd: projDir });
    expect(second).not.toContain("You are"); // once per session, marker holds
  });

  test("UPS fallback notes the orphans exactly once per session", async () => {
    const first = await runHook("userPromptSubmit.ts", { session_id: "sid-hl-ups", cwd: projDir });
    expect(first).toContain("dead mailbox");
    expect(first).toContain("hl-pred");
    const second = await runHook("userPromptSubmit.ts", { session_id: "sid-hl-ups", cwd: projDir });
    expect(second).not.toContain("dead mailbox"); // the marker holds
  });

  test("a FRESH session is not told twice — SessionStart's note suppresses the UPS one", async () => {
    // same session id through both hooks: SessionStart surfaces + claims the
    // marker, so the following UPS turn must stay silent about orphans
    const sid = "sid-hl-nodup";
    const start = await runHook("sessionStart.ts", { session_id: sid, cwd: projDir, source: "startup", session_title: "nodup-lane" });
    expect(start).toContain("hl-pred"); // SessionStart showed it
    const ups = await runHook("userPromptSubmit.ts", { session_id: sid, cwd: projDir });
    expect(ups).not.toContain("dead mailbox"); // ...so UPS doesn't repeat it
  });
});
