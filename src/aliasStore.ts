/**
 * The durable session → alias map that lets every hook agree on one identity.
 *
 * A session's friendly name is only handed to the SessionStart hook (as the
 * session title); the per-turn UserPromptSubmit and Stop hooks see only the raw
 * session id. Without a bridge they would poll the UUID mailbox while peers send
 * to the friendly name, and mail would sit undelivered. SessionStart records the
 * resolved alias here keyed by session id, and every later hook reads it back, so
 * all three hooks poll the one mailbox peers actually address.
 */

import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { config } from "./config.ts";

/**
 * Which agent session is making this call.
 *
 * Codex runs its shell with its own thread id in CODEX_THREAD_ID, and also inherits the
 * CLAUDE_CODE_SESSION_ID of the Claude session that launched it. Reading the inherited one
 * would make a Codex session speak, register and read mail as its parent, so the Codex
 * thread id wins whenever it is set. Every place that asks "who am I" goes through this.
 */
export function selfSessionId(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.CODEX_THREAD_ID || env.CLAUDE_CODE_SESSION_ID || undefined;
}

/**
 * What this message comes from: the program (claude code, codex, opencode, a plain cli) and its model.
 *
 * Printed in every receiver's frame beside the sender's name. IPC_RUNTIME and IPC_MODEL let a
 * wrapper (lm, a seat, a script) say what it is; otherwise the session's own markers decide.
 * The model is read where the runtime keeps it; when it cannot be found it is left out, never guessed.
 */
export function senderLabel(env: NodeJS.ProcessEnv = process.env): { runtime: string; model?: string } {
  const model = env.IPC_MODEL || undefined;
  const label = (runtime: string, found?: string) => ({ runtime, ...((model ?? found) ? { model: model ?? found } : {}) });
  if (env.IPC_RUNTIME) return label(env.IPC_RUNTIME);
  if (env.CODEX_THREAD_ID) return label("codex", model ? undefined : codexModel(env));
  if (env.CLAUDE_CODE_SESSION_ID) {
    const entry = env.CLAUDE_CODE_ENTRYPOINT ? ` ${env.CLAUDE_CODE_ENTRYPOINT}` : "";
    return label("claude code" + entry, model ? undefined : claudeModel(env.CLAUDE_CODE_SESSION_ID, env));
  }
  return label("cli");
}

/** The model of the last answer in this Claude Code session's transcript. */
function claudeModel(sessionId: string, env: NodeJS.ProcessEnv): string | undefined {
  const projects = join(env.HOME ?? "", ".claude", "projects");
  let dirs: string[] = [];
  try { dirs = readdirSync(projects); } catch { return undefined; }
  for (const d of dirs) {
    const file = join(projects, d, `${sessionId}.jsonl`);
    let text: string;
    try { text = readFileSync(file, "utf8"); } catch { continue; }
    const tail = text.slice(-400_000);
    const all = [...tail.matchAll(/"model":"(claude-[\w.-]+)"/g)];
    return all.at(-1)?.[1];
  }
  return undefined;
}

/** Codex's configured model; a run started with another --model should set IPC_MODEL. */
function codexModel(env: NodeJS.ProcessEnv): string | undefined {
  try {
    const conf = readFileSync(join(env.CODEX_HOME ?? join(env.HOME ?? "", ".codex"), "config.toml"), "utf8");
    return conf.match(/^model\s*=\s*"([^"]+)"/m)?.[1];
  } catch {
    return undefined;
  }
}

/** A session-id keyed file; the id is a UUID, so it is always a safe file name. */
const aliasFile = (sessionId: string): string => join(config.aliasDir, encodeURIComponent(sessionId));

/**
 * The friendly alias last bound to this session, or undefined if none.
 *
 * Undefined means "no side-file yet" — the caller falls back to the raw session
 * id, which is the pre-side-file behavior (a session with no title is addressable
 * by its UUID exactly as before).
 */
export function readAliasForSession(sessionId: string | undefined): string | undefined {
  if (!sessionId) return undefined;
  try {
    return readFileSync(aliasFile(sessionId), "utf8").trim() || undefined;
  } catch {
    return undefined; // no mapping recorded — fall back to the raw id
  }
}

/**
 * Bind this session id to a friendly alias for later hooks to read. Best-effort.
 *
 * Written by rename so no reader can catch it half-updated. The inbox watcher polls
 * this file every few seconds and adopts whatever it finds as the mailbox to watch;
 * a truncated read ("ipc-doc") is a name it would poll happily and forever, hearing
 * nothing. Replace the file whole or not at all.
 */
export function writeAliasForSession(sessionId: string, alias: string): void {
  const target = aliasFile(sessionId);
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    mkdirSync(config.aliasDir, { recursive: true });
    writeFileSync(tmp, alias);
    renameSync(tmp, target);
  } catch {
    // best-effort side channel; a missing mapping just falls back to the raw id
    try {
      rmSync(tmp, { force: true });
    } catch {
      // nothing to clean up
    }
  }
}

/**
 * Forget a session's alias binding, so its hooks stop polling a mailbox it no longer owns.
 *
 * Without this a session that lost its name kept reading the new owner's mail: the
 * token file is shared, so nothing else would stop it.
 */
export function clearAliasForSession(sessionId: string | undefined): void {
  if (!sessionId) return;
  try {
    rmSync(aliasFile(sessionId), { force: true });
  } catch {
    // best-effort, like the write above
  }
}

/** Forget every session's binding to this alias. Used when the name is released outright. */
export function clearAliasEverywhere(alias: string): void {
  let names: string[];
  try {
    names = readdirSync(config.aliasDir);
  } catch {
    return; // no bindings recorded yet
  }
  for (const name of names) {
    try {
      const file = join(config.aliasDir, name);
      if (readFileSync(file, "utf8").trim() === alias) rmSync(file, { force: true });
    } catch {
      // a binding that vanished underneath us is already gone
    }
  }
}

/**
 * Normalize a session title into an alias, or undefined if it can't be one.
 *
 * Slugged, not verbatim: an alias is interpolated into every command this system
 * prints, and it is the mailbox name the watcher polls. A space deafened the session
 * for good. "fix auth bug" is addressed as "fix-auth-bug"; the roster prints it, so
 * the name stays discoverable.
 */
export function sanitizeAlias(raw: string | undefined | null): string | undefined {
  if (!raw) return undefined;
  const t = raw
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-") // "fix auth bug" is what a human types; "fix-auth-bug" is what a shell can hold
    .replace(/[^a-z0-9.-]/g, "")
    .replace(/-{2,}/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
  if (!t) return undefined;
  return t.length > 64 ? t.slice(0, 64) : t;
}

/** Lowercase kebab slug of a path segment, or "" if nothing usable survives. */
const slug = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

/**
 * A stable, human-friendly name for a session that never claimed one.
 *
 * The old last resort was the raw session UUID, so most sessions were reachable
 * only by an id nobody would type. This gives a readable default (a `.claude`
 * session becomes `claude-4fd4ca0e`): the directory name plus an 8-char id fragment.
 * Eight chars (the full leading UUID segment) keeps it effectively unique, so two
 * sessions in one directory never collide onto one mailbox and steal each other's
 * mail. Deterministic from its inputs, so every hook derives the same name uncoordinated.
 */
export function deriveAlias(cwd: string | undefined, sessionId: string | undefined): string {
  const base = slug(basename(cwd ?? ""));
  const tag = (sessionId ?? "").replace(/[^a-z0-9]/gi, "").toLowerCase().slice(0, 8);
  if (base && tag) return `${base}-${tag}`;
  return base || tag || "session";
}
