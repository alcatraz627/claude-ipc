/**
 * SessionStart hook: register this session and drain its offline backlog.
 *
 * Fires on startup and on resume. Registering re-binds the alias so peers can
 * reach it; draining replays messages that queued while the session was gone,
 * delivering the "leave a note for an agent that's not running yet" guarantee.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clearAliasForSession, readAliasForSession, writeAliasForSession } from "../aliasStore.ts";
import { ttyForPid } from "../badge.ts";
import { BrokerError, Client } from "../client.ts";
import { config } from "../config.ts";
import { humanAge } from "../models.ts";
import { aliasFor, boardNote, bootDigest, deliverContext, emitContext, markOrphanShown, readHookInput } from "./shared.ts";

/** Transient/headless sessions shouldn't join the roster — sub-agents and
 *  `claude -p` runs (typically from a temp cwd) would pile up as dead peers. */
function isEphemeral(cwd: string): boolean {
  return config.noRegister || /^\/(private\/)?(tmp|var\/folders)\//.test(cwd);
}

/**
 * Did the broker REFUSE this alias, as opposed to being unreachable?
 *
 * A refusal (taken, reserved, or otherwise rejected) means the alias isn't ours — fall
 * back to the session id and don't drain or claim it. A broker that is DOWN throws a
 * connection error instead, and the durable-log drain still works, so ownership holds.
 */
export function isRegisterRejection(e: unknown): e is BrokerError {
  return e instanceof BrokerError;
}

export async function main(): Promise<void> {
  const input = await readHookInput();
  const cwd = input.cwd ?? process.cwd();
  if (isEphemeral(cwd)) return; // don't register transient sessions
  const alias = aliasFor(input);
  const client = new Client(config.socketPath, { dbPath: config.dbPath });

  // The alias→session mapping is written further down, only once the registry has
  // actually GIVEN us this alias. Recording it first meant that when two sessions wanted
  // the same name, the loser kept the mapping anyway — and then every later hook acted
  // as an alias it held no token for, was refused, and swallowed the error. It went
  // quietly deaf for the rest of its life, over a name it never owned.

  // Capture this session's transcript path for the MCP send path to attach as a
  // contextPtr — the hook is the only place it's natively available.
  if (input.transcript_path) {
    try {
      mkdirSync(config.metaDir, { recursive: true });
      writeFileSync(join(config.metaDir, encodeURIComponent(alias)), input.transcript_path);
    } catch {
      // best-effort side channel; a missing transcript pointer is non-fatal
    }
  }

  // Registration needs the live broker (the registry is in-broker) — best-effort.
  // If the broker refuses because another session owns this alias and we can't
  // prove ownership, the mailbox isn't ours: draining it would hand their mail to
  // us. Track ownership and gate the drain on it. Broker-down is a different error
  // — the drain still works off local SQLite there, so ownership stays true.
  let refusal: string | null = null;
  try {
    await client.register(alias, {
      sessionId: input.session_id ?? `hook-${alias}`,
      cwd: input.cwd ?? process.cwd(),
      pid: process.ppid, // the Claude process
      // Resolve the tty here (in this short-lived hook) rather than letting the
      // broker spawn `ps` on its event loop. Explicit env override wins.
      tty: process.env.CLAUDE_IPC_TTY ?? ttyForPid(process.ppid) ?? undefined,
    }, readAliasForSession(input.session_id), input.session_id);
  } catch (e) {
    if (isRegisterRejection(e)) {
      refusal = `claude-ipc: registration as "${alias}" refused (${e.message}). Backlog drain skipped.`;
      // A resumed session may find its old name taken since. Its recorded binding would
      // keep its hooks polling the new owner's mailbox, so drop it.
      if (e.code === "alias_taken" && readAliasForSession(input.session_id) === alias) clearAliasForSession(input.session_id);
      console.error(refusal);
    }
    // else: broker down at startup — the backlog drain below still works off the
    // durable log, so the offline-note guarantee holds.
  }

  // Now that the name is ours, point the per-turn hooks at it. A session that lost the
  // race keeps no mapping and stays addressable as its session id, which it does own.
  if (!refusal && input.session_id && alias !== input.session_id) {
    writeAliasForSession(input.session_id, alias);
  }
  // Drain the offline backlog independently: degraded mode reads it from SQLite,
  // so a session started while the broker is down still receives its queued notes.
  // Skipped when the alias is owned by another session — never drain their mailbox.
  let backlog: Awaited<ReturnType<typeof deliverContext>> = null;
  try {
    if (!refusal) backlog = await deliverContext(client, alias, "resume", cwd, input.session_id);
  } catch (e) {
    // Don't block startup — but log to stderr so a buggy drain (broker up) is
    // visible in the hook debug log rather than silently dropping the backlog.
    console.error("[claude-ipc] SessionStart drain:", e instanceof Error ? e.message : e);
  }

  // Identity + obligations first (boot survey: who am I, what do I owe — never
  // an inventory). Replaces the 12-row roster dump; the digest ends with the
  // live count and points at the peers verb for the full list.
  let digest: string | null = null;
  try {
    if (!refusal) digest = await bootDigest(client, alias, input.session_id, cwd);
  } catch {
    // broker down — the backlog drain above still works
  }

  // Successor discoverability: dead sessions of THIS project may still hold
  // mail. Surface their existence — the user usually points a new session at
  // old work, and that mail is part of the work.
  let orphanNote: string | null = null;
  try {
    const cwd = input.cwd ?? process.cwd();
    const list = ((await client.orphans(cwd)).orphans ?? []) as {
      alias: string;
      pending: number;
      chases?: number;
      oldestTs: number | null;
    }[];
    if (list.length) {
      const nowS = Math.floor(Date.now() / 1000);
      const shown = list.slice(0, 5).map((o) => {
        // Broker chase notices are bookkeeping, not obligations — show the split so
        // a box holding only stale nudges doesn't read as real inherited work.
        const chases = o.chases ?? 0;
        const real = o.pending - chases;
        const load = chases > 0 ? (real > 0 ? `${real} +${chases} chases` : `${chases} stale chases only`) : `${o.pending}`;
        return `${o.alias} (${load}${o.oldestTs ? `, ${humanAge(o.oldestTs, nowS)}` : ""})`;
      });
      const more = list.length > shown.length ? ` … +${list.length - shown.length} more` : "";
      orphanNote =
        `claude-ipc: dead sessions of this project still hold unread mail: ${shown.join(", ")}${more}` +
        ` — peek with: claude-ipc inbox <alias> (age shown; old mail may have been superseded — list: claude-ipc orphans --project)`;
      // Claim the once-per-session marker the UPS fallback checks, so a session
      // that DID get this note at start isn't told again on its first turn. A
      // resume that never fired SessionStart leaves no marker, so the UPS hook
      // still covers it — the two never both fire.
      if (input.session_id) markOrphanShown(input.session_id);
    }
  } catch {
    // broker down — orphan surfacing is best-effort
  }

  // What other sessions posted on the board since this one last heard. Advice, never mail.
  let boardText: string | null = null;
  try {
    if (!refusal) boardText = await boardNote(client, alias, input.session_id);
  } catch {
    // broker down: the board is best-effort
  }

  const parts = [digest, refusal, backlog?.text ?? null, orphanNote, boardText].filter((p): p is string => p !== null);
  if (parts.length) await emitContext("SessionStart", parts.join("\n\n"), backlog);
}

if (import.meta.main) void main();
