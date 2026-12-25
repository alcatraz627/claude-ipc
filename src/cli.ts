#!/usr/bin/env bun
/**
 * CLI client for claude-ipc; `run()` is the testable core, the file's tail
 * wires it to the real process.
 */

import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { readAliasForSession, writeAliasForSession, selfSessionId } from "./aliasStore.ts";
import { checkDirectCard, ownerTerminalStamp, TIER_RULE, trustOf, USER_SENTINEL } from "./authority.ts";
import { BrokerError, Client } from "./client.ts";
import { config } from "./config.ts";
import { cardLines, formatBoard, markOrphanShown, orphanAlreadyShown } from "./hooks/shared.ts";
import { humanAge, humanDuration, MAX_RELAY_HOPS, type ContextPtr, type Grant, type Message, type RegistryEntry, type RelayHop, type OwnerCard } from "./models.ts";
import { mainHelp, verbHelp, verbPage, VERSION } from "./help.ts";
import { colorEnabled, monitorSnapshot, runTail } from "./monitor.ts";
import { holdsAskPhrase, owesReply, type OwedCandidate } from "./owed.ts";
import { verifyRelayedCard } from "./ownerCard.ts";
import { findOwnerQuote, latestOwnerTurn, verifyOwnerQuote, type OwnerQuote, type ProofResult } from "./ownerProof.ts";
import { resolveSessionPid } from "./sessionPid.ts";

/**
 * Show an agent that reads its mail from the shell the same marks the hooks show:
 * whether a signed card or quote checked out, and what an owner card asks of the reply.
 *
 * An agent woken by the monitor lands HERE, not on the hooks' rendered block. Written to
 * stderr on purpose: stdout is a JSON contract the watcher itself parses, and prose there
 * would break the wake loop.
 */
export function railIfPeerMail(box: unknown): void {
  const msgs = (box as { messages?: { id?: string; kind?: string; fromAlias?: string; toAlias?: string; body?: string; conversationId?: string | null; contextPtr?: ContextPtr | null }[] })?.messages ?? [];
  for (const m of msgs) {
    const trust = trustOf({ kind: m.kind, toAlias: m.toAlias, readerSessionId: selfSessionId(), conversationId: m.conversationId, fromAlias: m.fromAlias ?? "", body: m.body ?? "", contextPtr: m.contextPtr, self: m.toAlias });
    // A plain colleague's mail is the default and says nothing here; the rest name their tier.
    if (trust && (trust.tier !== "colleague" || trust.coordinator || trust.detail || m.contextPtr?.sessionId?.startsWith("seat:"))) {
      const rule = TIER_RULE[trust.coordinator ? "coordinator" : trust.tier];
      console.error(`\n${m.id} from ${m.fromAlias}: ${trust.tag}. ${trust.detail ?? rule}`);
    }
    const lines = cardLines({ id: m.id ?? "", fromAlias: m.fromAlias ?? "", contextPtr: m.contextPtr, kind: m.kind }, trust?.tier === "unverified");
    if (lines.length) console.error(lines.map((l) => l.trim()).join("\n"));
  }
}

/** A proof verdict in words for `verify`: the claim, where it was typed, and what it does not settle. */
function describeProof(msgId: string, from: string, proof: ProofResult, chain: RelayHop[] = []): string {
  if (!proof.ok) return `not verified: ${msgId} from ${from}. ${proof.code}: ${proof.detail}`;
  return [
    `verified: your user typed these words. ${msgId} from ${from}`,
    ...(chain.length ? [`  relayed: ${[...chain.map((h) => `${h.from} (${h.msgId})`), from].join(" → ")}`] : []),
    `  words: "${proof.words}"`,
    `  typed: ${proof.at ?? "at an unrecorded time"} in session ${proof.sessionId}${proof.cwd ? ` (${proof.cwd})` : ""}`,
    `  the whole turn:`,
    ...proof.turn.split("\n").map((l) => `    ${l}`),
    `This proves the words only. Whether they cover this request is your call, and they may have been said to another agent about something else.`,
  ].join("\n");
}

/** What `verify` says about a card: who signed it, whether it was relayed, and whom it was signed for. */
type CardVerdict =
  | { ok: true; relayed: boolean; keyId: string; scope: string; forReader: boolean; id: string; text: string }
  | { ok: false; relayed: boolean; code: string; detail: string };

/** Check the card a message carries, the way a receiver reading it now would. A relayed card is judged on its signature, key, expiry and scope. */
function verifyCardMessage(m: { kind?: string; toAlias?: string; fromAlias: string; body?: string; conversationId?: string | null; contextPtr?: ContextPtr | null }, self: string): CardVerdict {
  const ctx = { self, cardParent: m.contextPtr?.cardParent, conversationId: m.conversationId, cwd: process.cwd(), keysDir: config.ownerKeysDir, now: Math.floor(Date.now() / 1000) };
  const relayed = m.contextPtr?.relayedCard;
  if (relayed) {
    const c = verifyRelayedCard(relayed.card, ctx);
    return c.ok ? { ...c, relayed: true, id: relayed.card.id, text: relayed.card.text ?? "" } : { ...c, relayed: true };
  }
  const card = m.contextPtr?.card as OwnerCard;
  const c = checkDirectCard({ ...m, body: m.body ?? "", self, readerSessionId: selfSessionId() }, card);
  return c.ok ? { ok: true, relayed: false, keyId: c.keyId, scope: c.scope, forReader: true, id: card.id, text: card.text ?? "" } : { ...c, relayed: false };
}

function describeCard(msgId: string, from: string, v: CardVerdict): string {
  const kind = v.relayed ? "a relayed owner card" : "an owner card";
  if (!v.ok) return `not verified: ${msgId} from ${from}. ${kind} failed: ${v.code}: ${v.detail}`;
  return [
    `verified: your user signed ${kind}. ${msgId} from ${from}`,
    `  card: ${v.id}, key ${v.keyId}, signed for ${v.scope}${v.forReader ? " (this reader)" : " (NOT this reader: confirm with your user before acting)"}`,
    `  the signed text:`,
    ...v.text.split("\n").map((l) => `    ${l}`),
    v.relayed ? `${from} forwarded this card, and their own note is the message body. Only the signed text is your user's.` : `The signature covers the text above and nothing else.`,
  ].join("\n");
}

/** This session's own ipc alias. The explicit CLAUDE_IPC_ALIAS override wins
 *  (same precedence the hooks use), then the side-file the SessionStart hook
 *  writes (keyed by CLAUDE_CODE_SESSION_ID). Undefined if never registered.
 *  Lets `send`/`reply` infer --from so a session never has to name itself. */
function resolveSelfAlias(): string | undefined {
  return process.env.CLAUDE_IPC_ALIAS || readAliasForSession(selfSessionId());
}

/** Is this process running in an agent's shell? Claude Code sets one of these in every shell it starts. */
export function inAgentShell(): boolean {
  return Boolean(selfSessionId() || process.env.CLAUDECODE);
}

/**
 * Ask for the macOS login password at the terminal, without echoing it. Null when there is
 * no terminal to ask on, or the owner pressed Ctrl-C. The answer goes straight to the broker.
 */
async function askLoginPassword(): Promise<string | null> {
  const stdin = process.stdin;
  if (!stdin.isTTY || !process.stderr.isTTY) return null;
  process.stderr.write("macOS login password, to act as user: ");
  stdin.setRawMode(true);
  stdin.resume();
  return await new Promise((resolve) => {
    let typed = "";
    const done = (v: string | null): void => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stderr.write("\n");
      resolve(v);
    };
    const onData = (d: Buffer): void => {
      for (const ch of d.toString("utf8")) {
        if (ch === "\r" || ch === "\n") return done(typed);
        if (ch === "\u0003" || ch === "\u0004") return done(null);
        if (ch === "\u007f" || ch === "\b") typed = typed.slice(0, -1);
        else typed += ch;
      }
    };
    stdin.on("data", onData);
  });
}

type FlagValue = string | boolean;

/** One mailbox row as the `owed` verb reads it. */
type OwedMsg = OwedCandidate & { id: string; ts: number };

/**
 * How long the sender is willing to wait: `5m`, `90s`, a bare number of seconds, or
 * `none` to opt out (the last message in a chain, where no answer is expected).
 *
 * `undefined` means they didn't say, and the broker applies its default — the flag is
 * resolved there, not here, so an ask sent over MCP or by a stale binary is chased too.
 */
function parseReplyBy(raw: FlagValue | undefined, optedOut: boolean): number | null | undefined | "bad" {
  if (optedOut) return null;
  if (raw === undefined || raw === true) return undefined;
  const s = String(raw).trim().toLowerCase();
  if (s === "none" || s === "never" || s === "0") return null;
  const m = /^(\d+(?:\.\d+)?)(s|m|h)?$/.exec(s);
  if (!m) return "bad";
  const n = Number(m[1]);
  const mult = m[2] === "h" ? 3600 : m[2] === "m" ? 60 : 1;
  return n * mult;
}

/**
 * Say back what the sender just bought, so they know when they may stop waiting.
 *
 * The numbers come from the broker's own answer, never from a guess here — it is the
 * only party that knows what deadline it will actually honour.
 */
function replyByContract(msgId: string, to: string, replyByS: number | null, releaseAfterS: number | null): string {
  if (replyByS === null || releaseAfterS === null) {
    return `sent ${msgId} to ${to}. No reply expected.`;
  }
  const dur = (x: number): string => (x >= 60 && x % 60 === 0 ? `${x / 60}m` : `${x}s`);
  return (
    `sent ${msgId} to ${to}. They get nudged at ${dur(replyByS)}; at ${dur(releaseAfterS)} you are told if no answer came.\n` +
    `  Final message in a chain: --no-reply-expected`
  );
}

interface Conversation {
  conversationId: string;
  questions: {
    from: string;
    kind: string;
    ts: number;
    body: string;
    asked: { to: string; msgId: string; state: "answered" | "waiting" | "cancelled" | "told"; answeredBy: string | null; reminded: boolean; replies: Message[] }[];
  }[];
  messages: Message[];
  incomplete: boolean;
}

/** A conversation as a person reads it: each question, then every agent asked with its answer or its silence. */
export function describeConversation(c: Conversation, nowS: number): string {
  const lines: string[] = [];
  const shown = new Set<string>();
  const indent = (text: string): string => text.split("\n").map((l) => (l ? `  ${l}` : "")).join("\n");
  const ago = (ts: number): string => `${humanAge(ts, nowS)} ago`;
  for (const q of c.questions) {
    const answered = q.asked.filter((a) => a.state === "answered").length;
    const told = q.asked.every((a) => a.state === "told");
    const who = q.asked.length === 1 ? q.asked[0]!.to : `${q.asked.length} agents`;
    lines.push(`${q.from} ${told ? "told" : "asked"} ${who} · ${ago(q.ts)}${told ? "" : ` · ${answered} of ${q.asked.length} answered`}`, indent(q.body), "");
    for (const a of q.asked) {
      shown.add(a.msgId);
      const state = { answered: "answered", waiting: a.reminded ? "no answer yet, reminded" : "no answer yet", cancelled: "cancelled", told: "told" }[a.state];
      const by = a.answeredBy && a.answeredBy !== a.to ? ` by ${a.answeredBy}` : "";
      const last = a.replies.filter((r) => r.terminal).at(-1);
      lines.push(`${a.to} · ${state}${by}${last ? ` ${ago(last.ts)}` : ""}`);
      for (const r of a.replies) {
        shown.add(r.id);
        lines.push(indent(`${r.terminal ? "" : "so far: "}${r.body}`));
      }
      lines.push("");
    }
  }
  for (const m of c.messages) {
    if (shown.has(m.id) || m.fromAlias === "ipc") continue;
    lines.push(`${m.fromAlias} → ${m.toAlias} · ${ago(m.ts)}`, indent(m.body), "");
  }
  if (c.incomplete) lines.push("older messages are no longer kept");
  return lines.join("\n").trimEnd();
}

/**
 * Turn a --project / --to-project value into an absolute directory.
 * `true` (bare flag) means "this directory". A name is matched against known
 * project mailboxes and registered peers' cwds by basename; ambiguity is an
 * error listing the candidates — never a guess.
 */
async function resolveProjectDir(raw: FlagValue, client: Client): Promise<string | null> {
  if (raw === true) return process.cwd();
  const s = String(raw).trim();
  if (s === "." || s === "") return process.cwd();
  if (s.startsWith("/")) return s.replace(/\/+$/, "") || "/";
  const candidates = new Set<string>();
  try {
    const boxes = (await client.projects()).projects as { path: string }[];
    for (const b of boxes) if (b.path.split("/").pop() === s) candidates.add(b.path);
  } catch {
    // broker down — registry lookup below will also fail; fall through to the error
  }
  try {
    const peers = (await client.list()).peers as { cwd: string }[];
    for (const p of peers) if (p.cwd && p.cwd.split("/").pop() === s) candidates.add(p.cwd.replace(/\/+$/, ""));
  } catch {
    // same — an unreachable broker ends in the "unknown project" error
  }
  if (candidates.size === 1) return [...candidates][0]!;
  if (candidates.size === 0) {
    console.error(`unknown project "${s}" — use an absolute path, or see: claude-ipc projects`);
    return null;
  }
  console.error(`"${s}" is ambiguous:\n  ${[...candidates].join("\n  ")}\nuse the full path.`);
  return null;
}

/**
 * Read a message body from a file (or stdin via `-`) instead of the command line.
 *
 * A body typed as a shell argument loses backticks and `$(…)` — the shell eats them
 * before the CLI sees them, and agent-to-agent messages carry code. Reading raw bytes
 * keeps them intact. undefined = no flag; "bad" = unreadable.
 */
function bodyFromFile(raw: FlagValue | undefined): string | undefined | "bad" {
  if (raw === undefined || raw === true) return undefined;
  const p = String(raw);
  try {
    return readFileSync(p === "-" ? 0 : p, "utf8");
  } catch {
    return "bad";
  }
}

/** ", oldest 3h ago" for a predecessor-mail age hint, or "" when unknown. */
function ageHint(oldestTs: number | null): string {
  return oldestTs ? `, oldest ${humanAge(oldestTs, Math.floor(Date.now() / 1000))} ago` : "";
}

/**
 * "last seen 3h ago" vs "left explicitly" for an offline roster row. An alias
 * that ran `leave` is backdated to lastSeen=0, so a raw age would read "56 years
 * ago" and undercut the honest-status note it appears in — distinguish a
 * deliberate departure from a decayed-quiet one.
 */
function offlineSince(lastSeen: number): string {
  return lastSeen === 0 ? "they left the roster explicitly" : `last seen ${humanAge(lastSeen, Math.floor(Date.now() / 1000))} ago`;
}

/** Parse a duration like "30m", "2h", "1d" (or bare seconds) to seconds; null if malformed. */
function parseDuration(s: string): number | null {
  const m = /^(\d+)\s*([smhd]?)$/.exec(s.trim());
  if (!m) return null;
  const n = Number(m[1]);
  return n * { s: 1, m: 60, h: 3600, d: 86400, "": 1 }[m[2] ?? ""]!;
}

// Presence-only flags: never consume the following token as a value, so they can
// sit anywhere on the line (e.g. `reply <id> --from x --partial <body...>`).
const BOOLEAN_FLAGS = new Set(["partial", "cc", "consume", "no-reply-expected", "operator", "all", "service", "cursor", "unseen", "takeover", "expect-reply", "wake", "for-owner", "dry-run"]);

function parse(argv: string[]): { cmd: string; positional: string[]; flags: Record<string, FlagValue> } {
  const cmd = argv[0] ?? "help";
  const positional: string[] = [];
  const flags: Record<string, FlagValue> = {};
  for (let i = 1; i < argv.length; i++) {
    const t = argv[i] as string;
    if (t.startsWith("--")) {
      const key = t.slice(2);
      const next = argv[i + 1];
      if (!BOOLEAN_FLAGS.has(key) && next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(t);
    }
  }
  return { cmd, positional, flags };
}

// The flags each command actually reads. Validated PER COMMAND, not globally: a flag
// that is real for a different verb (`register --ttl`, `send --reason`) is still a
// silent no-op here, and the old flat allowlist waved it through. `body` appears on
// send/reply so the "body is positional" hint fires instead of a generic rejection.
// A command absent from this map (help, serve) skips the check.
export const COMMAND_FLAGS: Record<string, string[]> = {
  register: ["as", "tty", "service", "takeover"],
  release: [],
  verify: ["json"],
  seat: ["peers", "ttl"],
  send: ["to", "to-project", "conversation", "from", "source", "quote", "card", "relay", "for-owner", "kind", "ttl", "reply-by", "follow-up", "expect-reply", "wake", "no-reply-expected", "body", "body-file"],
  reply: ["from", "corr", "status", "partial", "cc", "body", "body-file"],
  inbox: ["alias", "consume", "project"],
  count: ["alias", "project", "cursor", "unseen"],
  digest: ["project", "json"],
  asks: ["all", "json"],
  orphans: ["project", "triage"],
  supersede: ["by", "from"],
  prune: ["offline-for", "dry-run"],
  log: ["peer", "since", "operator", "all"],
  status: ["operator", "all"],
  show: ["operator", "all", "json"],
  sent: ["json"],
  owed: ["as"],
  feedback: ["from", "body-file"],
  tail: ["once", "operator", "all"],
  accept: ["as"],
  decline: ["as", "reason"],
  snooze: ["as"],
  done: ["as"],
  cancel: ["corr"],
  grant: ["project"],
  revoke: ["project"],
  grants: ["json"],
  compose: ["from"],
  peers: ["by-session"],
  who: ["json"],
  board: ["topic", "kind", "quote", "ttl", "all", "json", "from"],
  projects: [],
  carry: ["host", "as", "for", "every"],
  hook: [],
  daemon: [],
  serve: [],
  "-i": [],
  interactive: [],
};

/**
 * Rank registered aliases against a half-remembered name — the shared core of
 * `who <query>` and the no_peer near-match suggestions. Tiers: exact > prefix >
 * substring > one-typo (withinOneEdit) > cwd-basename; a live/idle bonus breaks
 * ties toward sessions that can actually answer. Pure; returns [] on no signal
 * rather than inventing a match.
 */
export function rankAliasMatches(
  query: string,
  peers: { alias: string; sessionId: string; status: string; lastSeen: number | null; cwd: string; succeededSid?: string }[],
  limit = 3,
): { alias: string; sessionId: string; status: string; lastSeen: number | null; cwd: string; succeededSid?: string; score: number }[] {
  const q = query.toLowerCase();
  if (!q) return [];
  const scored = peers.flatMap((p) => {
    const a = p.alias.toLowerCase();
    let score = 0;
    if (a === q) score = 100;
    else if (a.startsWith(q) || q.startsWith(a)) score = 80;
    else if (a.includes(q) || q.includes(a)) score = 60;
    else if (withinOneEdit(a, q)) score = 45;
    else {
      const base = (p.cwd?.split("/").pop() ?? "").toLowerCase();
      if (base && (base.includes(q) || q.includes(base))) score = 30;
    }
    if (score === 0) return [];
    if (p.status === "live") score += 8;
    else if (p.status === "idle") score += 4;
    // a live near-miss beats a dead close-miss (picking a dead session was the
    // motivating incident) — but an EXACT match is the answer even when dead:
    // it surfaces first and carries its successor line
    else if (score < 100) score -= 15;
    return [{ ...p, score }];
  });
  scored.sort((x, y) => y.score - x.score || (y.lastSeen ?? 0) - (x.lastSeen ?? 0) || x.alias.localeCompare(y.alias));
  return scored.slice(0, limit);
}

// True when two names are a single typo apart: one substitution, insertion,
// deletion, or adjacent transposition ("opsu" for "opus"). Bounded on purpose —
// distance 2+ names don't get confused in practice.
export function withinOneEdit(a: string, b: string): boolean {
  if (a === b) return false;
  const [s, l] = a.length <= b.length ? [a, b] : [b, a];
  if (l.length - s.length > 1) return false;
  if (s.length === l.length) {
    const diffs: number[] = [];
    for (let i = 0; i < s.length; i++) if (s[i] !== l[i]) diffs.push(i);
    if (diffs.length === 1) return true;
    if (diffs.length === 2) {
      const [i, j] = diffs as [number, number];
      return j === i + 1 && s[i] === l[j] && s[j] === l[i];
    }
    return false;
  }
  let i = 0;
  let j = 0;
  let skipped = false;
  while (i < s.length && j < l.length) {
    if (s[i] === l[j]) {
      i++;
      j++;
      continue;
    }
    if (skipped) return false;
    skipped = true;
    j++;
  }
  return true;
}

class OwnerPromptError extends Error {}

/** A failure as `what failed · try: <command>`: the broker's words without its error code, and a next step. */
function failureLine(e: unknown, cmd: string): string {
  const text = e instanceof BrokerError ? e.detail : e instanceof Error ? e.message : String(e);
  if (!(e instanceof BrokerError) && /ENOENT|ECONNREFUSED|socket/i.test(text)) return "broker unreachable · try: claude-ipc daemon start";
  if (text.includes("claude-ipc ")) return text; // the broker already named the next command
  return `${text} · try: claude-ipc help ${cmd}`;
}

/** Up to twelve names, then a count of the rest. */
function listNames(names: string[]): string {
  return names.length > 12 ? `${names.slice(0, 12).join(", ")}, +${names.length - 12} more` : names.join(", ");
}

/** Where `compose` reads its answers, with questions written to stderr. */
export interface LineReader {
  ask(question: string): Promise<string | null>;
  /** Stop reading and give the terminal back; safe to call twice. */
  close(): void;
}

/**
 * Lines from stdin, one per question. Lines are queued as they arrive, so piped answers that land
 * in one chunk all count; the end of input answers null.
 */
function stdinReader(): LineReader {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const queue: string[] = [];
  let waiting: ((line: string | null) => void) | null = null;
  let ended = false;
  rl.on("line", (line) => {
    if (waiting) {
      const w = waiting;
      waiting = null;
      w(line);
    } else queue.push(line);
  });
  rl.on("close", () => {
    ended = true;
    waiting?.(null);
    waiting = null;
  });
  return {
    ask: (question) => {
      rl.setPrompt(question);
      rl.prompt();
      if (queue.length) return Promise.resolve(queue.shift()!);
      if (ended) return Promise.resolve(null);
      return new Promise((resolve) => void (waiting = resolve));
    },
    close: () => rl.close(),
  };
}

export async function run(
  argv: string[],
  opts: { socketPath?: string; askPassword?: () => Promise<string | null>; reader?: LineReader } = {},
): Promise<number> {
  const { cmd, positional, flags } = parse(argv);
  // `<command> --help` is help only as the first word after the command; `-h` after a command is a value like any other
  const help = argv[1] === "--help";
  const client = new Client(opts.socketPath ?? config.socketPath);
  // Small output goes through console.log (test-capturable, human-normal). A
  // large payload must use the process.stdout stream instead: Bun's console
  // channel has no flush handle, and a piped payload past one 64KB buffer
  // loses its tail at exit — nondeterministically (log/peers, live 07-16,
  // three times). The entry tail awaits stdoutDrain before letting go.
  const out = (v: unknown): void => {
    const s = typeof v === "string" ? v : JSON.stringify(v, null, 2);
    if (s.length > 32_768) {
      stdoutDrain = new Promise((resolve) => process.stdout.write(s + "\n", () => resolve()));
    } else console.log(s);
  };

  if (cmd === "-V" || cmd === "--version") {
    out(`claude-ipc ${VERSION}`);
    return 0;
  }
  // `help`, `-h` and `--help` are the same page; `help <command>` and `<command> -h` are that command's.
  const helpWord = cmd === "help" || cmd === "-h" || cmd === "--help";
  const topic = helpWord ? positional[0] : help ? cmd : undefined;
  if (helpWord || help) {
    if (!topic) {
      out(mainHelp(colorEnabled()));
      return 0;
    }
    const verb = verbHelp(topic);
    if (!verb) {
      console.error(`unknown command: ${topic}  try: claude-ipc help`);
      return 2;
    }
    out(verbPage(verb, colorEnabled(), Math.min(100, Math.max(60, process.stdout.columns || 100))));
    return 0;
  }
  if (!verbHelp(cmd)) {
    console.error(`unknown command: ${cmd}  try: claude-ipc help`);
    return 2;
  }

  if (config.seatTokenFile !== undefined && cmd !== "send" && cmd !== "inbox") {
    console.error("A seat can only send or read its inbox.");
    return 1;
  }
  const allowedFlags = COMMAND_FLAGS[cmd];
  if (allowedFlags) {
    const unknown = Object.keys(flags).filter((f) => !allowedFlags.includes(f));
    if (unknown.length) {
      const plural = unknown.length > 1 ? "s" : "";
      // `body` sits in the allowlist only so the "positional" redirect can fire
      // (see COMMAND_FLAGS note) — advertising it here as a real flag taught
      // agents to type --body and get rejected. Describe the documented
      // interface instead.
      const shown = allowedFlags.filter((f) => f !== "body");
      const hint = shown.length < allowedFlags.length ? "; the message body itself is positional (after the flags)" : "";
      console.error(
        `unknown flag${plural} for ${cmd}: ${unknown.map((f) => `--${f}`).join(", ")} — ${cmd} takes ${shown.length ? shown.map((f) => `--${f}`).join(", ") : "no flags"}${hint}. See: claude-ipc help`,
      );
      return 2;
    }
  }

  client.onOwnerRequired = async () => {
    if (inAgentShell()) {
      throw new OwnerPromptError(
        `"${USER_SENTINEL}" is the owner, and this shell belongs to an agent. ${cmd === "send" ? "NOTHING WAS SENT" : "Nothing was done"}. ` +
        `Act as yourself; to carry the owner's words, send with --for-owner or --quote "<their words>".`,
      );
    }
    const password = await (opts.askPassword ?? askLoginPassword)();
    if (!password) throw new OwnerPromptError(`Acting as the owner takes the macOS login password, typed at a terminal. Nothing was done.`);
    try {
      await client.unlockOwner(password, { label: "cli", ttlS: 120 });
    } catch (e) {
      throw new OwnerPromptError(e instanceof BrokerError && e.code === "unauthorized" ? "That is not the login password. Nothing was done." : `could not open an owner session: ${String(e)}`);
    }
  };

  try {
    switch (cmd) {
      case "seat": {
        const [action, name] = positional;
        const parent = resolveSelfAlias();
        if (!parent || !name || positional.length !== 2 || (action !== "open" && action !== "close")) {
          console.error("From a registered session, use claude-ipc seat open <name> or seat close <name>.");
          return 2;
        }
        if (action === "close") {
          if (Object.keys(flags).length) {
            console.error("seat close takes only the seat name");
            return 2;
          }
          out(await client.closeSeat(parent, name));
          return 0;
        }
        const ttl = parseDuration(String(flags.ttl ?? "4h"));
        const peers = typeof flags.peers === "string" ? flags.peers.split(",") : [];
        if (!ttl || flags.peers === true) {
          console.error("seat open takes --ttl 4h and --peers name,other");
          return 2;
        }
        const seat = await client.openSeat(parent, name, peers, ttl);
        out(`CLAUDE_IPC_ALIAS=${seat.alias} CLAUDE_IPC_TOKEN_FILE='${seat.tokenFile.replaceAll("'", "'\\''")}'`);
        return 0;
      }
      case "register": {
        const alias = positional[0] ?? String(flags.as ?? "");
        if (!alias) {
          console.error("register <alias> [--tty /dev/ttysNNN]");
          return 2;
        }
        // register rebinds THE CURRENT session's alias — it is not a standalone
        // mailbox claim. The harness exports CLAUDE_CODE_SESSION_ID to Bash; that
        // is the session we rewrite. Without it we can't know which session to
        // rebind, and minting a synthetic cli-<alias> row (the old behavior) would
        // create a third mailbox the hooks never poll — the exact orphan-queue bug
        // this whole change removes. Refuse rather than orphan.
        // --service (E2): a non-session identity — a web server, cron, bot. It has
        // no CLAUDE_CODE_SESSION_ID by nature; a synthetic svc: sid marks the tier,
        // pruneOffline exempts it, and its mailbox is DELIBERATELY standalone (its
        // consumer is the service process itself, never the session hooks).
        const service = flags.service === true;
        const sid = service ? `svc:${alias}` : selfSessionId();
        if (!sid) {
          console.error(
            "register must run inside a Claude Code session (CLAUDE_CODE_SESSION_ID is unset).\n" +
              "It rebinds the current session's ipc alias; run it from that session's shell,\n" +
              "or set CLAUDE_IPC_ALIAS in that session's environment instead.\n" +
              "Registering a non-session sender (server/cron/bot)? Use: register <name> --service",
          );
          return 2;
        }
        // A service keeps its name when a session registers it, so that session would stay invisible
        // as an agent while being told it was registered. Say so instead.
        if (!service && flags.takeover !== true) {
          const held = ((await client.list()).peers ?? []).find((p: { alias: string; service?: boolean }) => p.alias === alias && p.service === true);
          if (held) {
            console.error(
              `"${alias}" belongs to a service, so nobody would see this session as a running agent under it.\n` +
                `Take the name if that service is gone: claude-ipc register ${alias} --takeover\n` +
                `Or pick another: claude-ipc register ${alias}-dev`,
            );
            return 1;
          }
        }
        // Bind the alias to the real session, then record the side-file so the
        // per-turn hooks resolve to it immediately. (Mail already queued to the
        // session's previous alias is not chased — see the register-rebind note in
        // docs; a boundary rename converges it.)
        const res = (await client.register(alias, {
          sessionId: sid,
          cwd: process.cwd(),
          pid: service ? undefined : resolveSessionPid(),
          tty: flags.tty ? String(flags.tty) : undefined,
          service,
          takeover: flags.takeover === true,
        }, service ? undefined : readAliasForSession(sid))) as { replaced?: boolean };
        if (!service) writeAliasForSession(sid, alias); // the side-file is session plumbing; services have none
        // Print a confirmation, NOT the raw capability token that register returns — it is
        // a secret (whoever holds it can act as this alias), and dumping it to stdout puts
        // it in scrollback and any log that captures the command. It is already saved,
        // owner-only, to the token file; the CLI never needs to echo it.
        out(`registered as "${alias}"${res.replaced ? " (rebound from a prior name)" : ""} — peers can now reach you as ${alias}.`);
        // Concern-6 belt: a name one edit from the CLI's own name or from another
        // session's alias is the clade-ipc incident at birth — mail typed for one
        // lands with the other. The register stands (warn, never block); the
        // warning names the near-miss so the typo is caught now, not an hour in.
        try {
          const CLI_NAME = "claude-ipc";
          const near: string[] = [];
          if (alias === CLI_NAME) near.push(`it IS the CLI's own name — peers type "${CLI_NAME}" meaning the tool, not you`);
          else if (withinOneEdit(alias, CLI_NAME)) near.push(`it is one edit away from "${CLI_NAME}" (the CLI's own name)`);
          const roster = ((await client.list()).peers ?? []) as { alias: string; sessionId: string }[];
          for (const p of roster) {
            if (p.sessionId === sid) continue;
            if (withinOneEdit(alias, p.alias)) near.push(`it is one edit away from "${p.alias}" (another session's alias)`);
          }
          if (near.length) {
            console.error(
              `warning about "${alias}": ${near.join("; also ")}. Mail addressed to either name may reach the wrong box. If unintended, rebind: claude-ipc register <other-name>`,
            );
          }
        } catch {
          // advisory; the registration above already succeeded
        }
        // The moment a lane takes a name is the moment its predecessor's mail
        // matters: owner directives stranded in a dead alias's box were only ever
        // found when a peer said "go peek" by hand. Name the dead boxes still
        // holding mail here, with the commands ready to run. Best-effort — a
        // down broker must not fail the register.
        try {
          const list = ((await client.orphans(process.cwd())).orphans ?? []) as {
            alias: string;
            pending: number;
            chases?: number;
            oldestTs: number | null;
          }[];
          const preds = list.filter((o) => o.alias !== alias && o.pending > 0);
          // Show the predecessor digest ONCE per session: re-registering (a second
          // name, a rebind) used to reprint the whole block every call. Share the
          // marker the boot digest uses, so a session is told once whichever surface
          // gets there first.
          if (preds.length && !orphanAlreadyShown(sid)) {
            markOrphanShown(sid);
            const shown = preds.slice(0, 5);
            const tail =
              preds.length > shown.length ? [`  … +${preds.length - shown.length} more (claude-ipc orphans --project)`] : [];
            console.error(
              [
                `predecessor mail in this project: dead sessions hold unread messages (old mail may have been superseded):`,
                ...shown.map((o) => {
                  // Chase notices are broker bookkeeping — a successor triaging a dead
                  // box needs the real-mail count, not noise dressed as obligations.
                  const chases = o.chases ?? 0;
                  const real = o.pending - chases;
                  const held =
                    chases > 0
                      ? real > 0
                        ? `holds ${real} (+${chases} chase notice${chases > 1 ? "s" : ""})`
                        : `holds only ${chases} stale chase notice${chases > 1 ? "s" : ""}`
                      : `holds ${o.pending}`;
                  return `  ${o.alias} ${held}${ageHint(o.oldestTs)} — peek: claude-ipc inbox ${o.alias} · claim: claude-ipc inbox ${o.alias} --consume`;
                }),
                ...tail,
              ].join("\n"),
            );
          }
        } catch {
          // orphan discovery is advisory; the registration above already succeeded
        }
        return 0;
      }
      case "release": {
        const alias = positional[0] ?? "";
        if (!alias) {
          console.error("release <alias>");
          return 2;
        }
        const res = (await client.release(alias)) as { removed?: boolean };
        out(
          res.removed
            ? `released "${alias}": the name is free.`
            : `"${alias}" still holds unread mail, so it stays on the roster, offline, until that is read or pruned.`,
        );
        return 0;
      }
      case "verify": {
        const msgId = positional[0] ?? "";
        if (!msgId) {
          console.error("verify <msg-id> [--json]");
          return 2;
        }
        const st = (await client.status(msgId, resolveSelfAlias(), false)) as {
          message?: { fromAlias: string; body?: string; bodyHidden?: boolean; contextPtr?: ContextPtr | null };
        };
        if (!st.message) {
          console.error(`no message ${msgId}`);
          return 2;
        }
        const ptr = st.message.contextPtr;
        if (!st.message.bodyHidden && (ptr?.relayedCard || ptr?.card?.sig)) {
          const verdict = verifyCardMessage(st.message, resolveSelfAlias() ?? "");
          out(flags.json === true ? verdict : describeCard(msgId, st.message.fromAlias, verdict));
          return verdict.ok ? 0 : 1;
        }
        const proof: ProofResult = st.message.bodyHidden
          ? { ok: false, code: "hidden", detail: "you are not a party to this message, so its proof is withheld" }
          : verifyOwnerQuote(st.message.contextPtr?.ownerQuote);
        out(flags.json === true ? proof : describeProof(msgId, st.message.fromAlias, proof, st.message.contextPtr?.relayChain));
        return proof.ok ? 0 : 1;
      }
      case "send": {
        const named = String(flags.to ?? "");
        // A folder's name may hold a comma; an alias cannot.
        const recipients = named.startsWith("proj:") ? [named] : named.split(",").map((n) => n.trim()).filter(Boolean);
        if (flags["to-project"]) {
          const dir = await resolveProjectDir(flags["to-project"], client);
          if (typeof dir !== "string") return 2; // resolveProjectDir already explained
          recipients.push(`proj:${dir}`);
        }
        const several = recipients.length > 1;
        const to = recipients.join(",");
        if (!to) {
          console.error(
            "send needs a recipient. Add --to <alias> or --to-project <dir>. See who's reachable: claude-ipc peers",
          );
          return 2;
        }
        // --from is the current session by default: a session shouldn't have to
        // name itself. Resolve it from this session's registered alias; only ask
        // for --from when we genuinely can't tell who this is.
        const source = typeof flags.source === "string" ? flags.source : undefined;
        if (flags.source !== undefined && !source) {
          console.error(`--source wants the tool's name, such as: --source bfb`);
          return 2;
        }
        if (source && flags.from) {
          console.error(`--source and --from both name the sender. Use one.`);
          return 2;
        }
        if (source === USER_SENTINEL) {
          console.error(`--source names a tool, and "${USER_SENTINEL}" is the owner. Name the tool, such as: --source bfb`);
          return 2;
        }
        const from = source ?? (flags.from ? String(flags.from) : resolveSelfAlias());
        if (!from) {
          console.error(
            `couldn't tell who's sending — this session has no registered ipc alias.\n` +
              `  Fix:  claude-ipc register <your-name>    (then re-run your send)\n` +
              `  Or:   claude-ipc send --from <your-name> --to ${to} "<message>"\n` +
              `  A tool outside any session:  claude-ipc send --source <tool-name> --to ${to} "<message>"`,
          );
          return 2;
        }
        // Refused before anything else can happen: a sender asking to attach proof must
        // never end up sending the same claim without it.
        let contextPtr: ContextPtr | undefined = ownerTerminalStamp(from);
        const proofs = [flags.quote, flags.card, flags.relay, flags["for-owner"]].filter((p) => p !== undefined).length;
        if (config.seatTokenFile !== undefined && proofs) {
          console.error("A seat cannot send on behalf of the owner. NOTHING WAS SENT.");
          return 2;
        }
        if (proofs > 1) {
          console.error(`--quote, --card, --relay and --for-owner are different proofs. Pass one. NOTHING WAS SENT.`);
          return 2;
        }
        let quoteSession: string | undefined;
        if (flags["for-owner"] === true || flags.quote !== undefined) {
          const { peers } = await client.list() as { peers: RegistryEntry[] };
          quoteSession = selfSessionId();
          if (!quoteSession || peers.find((peer) => peer.alias === from)?.sessionId !== quoteSession) {
            console.error("A transcript quote requires a sender registered to the invoking session. NOTHING WAS SENT.");
            return 2;
          }
        }
        if (flags["for-owner"] === true) {
          const found = latestOwnerTurn(quoteSession);
          if (!found.ok) {
            console.error(`--for-owner: ${found.detail}. NOTHING WAS SENT.`);
            return 2;
          }
          contextPtr = { sessionId: found.quote.sessionId, transcriptPath: "", cwd: process.cwd(), ownerQuote: found.quote };
        } else if (flags.quote !== undefined) {
          if (typeof flags.quote !== "string") {
            console.error(`--quote wants the owner's exact words, such as: --quote "go ahead and push it"`);
            return 2;
          }
          const found = findOwnerQuote(flags.quote, quoteSession);
          if (!found.ok) {
            console.error(`--quote: ${found.detail}. NOTHING WAS SENT. Quote their words exactly, or ask them.`);
            return 2;
          }
          contextPtr = { sessionId: found.quote.sessionId, transcriptPath: "", cwd: process.cwd(), ownerQuote: found.quote };
        } else if (flags.relay !== undefined) {
          if (typeof flags.relay !== "string" || !flags.relay) {
            console.error(`--relay wants the id of a message you received that carried the owner's quoted words, such as: --relay msg-123`);
            return 2;
          }
          if (from === USER_SENTINEL || source) {
            console.error(`--relay passes the owner's words on as a session. The owner's own sends and tools do not need it. NOTHING WAS SENT.`);
            return 2;
          }
          let st: { message?: { bodyHidden?: boolean; contextPtr?: ContextPtr | null } };
          try {
            st = await client.status(flags.relay, from, false);
          } catch (e) {
            if (!(e instanceof BrokerError && e.code === "not_found")) throw e;
            st = {};
          }
          if (!st.message) {
            console.error(`--relay: no message ${flags.relay}. NOTHING WAS SENT.`);
            return 2;
          }
          if (st.message.bodyHidden) {
            console.error(`--relay: you are not a party to ${flags.relay}, so you cannot pass its quote on. NOTHING WAS SENT.`);
            return 2;
          }
          const sp = st.message.contextPtr;
          if (!sp?.ownerQuote) {
            console.error(`--relay: ${flags.relay} carries no owner quote. NOTHING WAS SENT.`);
            return 2;
          }
          if ((sp.relayChain?.length ?? 0) + 2 > MAX_RELAY_HOPS) {
            console.error(`--relay: ${flags.relay} has travelled ${sp.relayChain?.length ?? 0} relays already; the owner's words go at most ${MAX_RELAY_HOPS} hops. NOTHING WAS SENT.`);
            return 2;
          }
          const check = verifyOwnerQuote(sp.ownerQuote);
          if (!check.ok) {
            console.error(`--relay: that quote does not verify here (${check.code}: ${check.detail}). NOTHING WAS SENT.`);
            return 2;
          }
          contextPtr = { sessionId: selfSessionId() ?? "", transcriptPath: "", cwd: process.cwd(), relayOf: flags.relay };
        } else if (flags.card !== undefined) {
          if (several) {
            console.error(`--card forwards the owner's signed card to one agent. Send it to each by name. NOTHING WAS SENT.`);
            return 2;
          }
          if (typeof flags.card !== "string" || !flags.card) {
            console.error(`--card wants the id of a message in your mailbox that carries the owner's card, such as: --card msg-123`);
            return 2;
          }
          if (from === USER_SENTINEL) {
            console.error(`--card forwards a card as yourself. The owner's own sends do not need it. NOTHING WAS SENT.`);
            return 2;
          }
          let st: { message?: { fromAlias: string; conversationId?: string | null; bodyHidden?: boolean; contextPtr?: ContextPtr | null } };
          try {
            st = await client.status(flags.card, from, false);
          } catch (e) {
            if (!(e instanceof BrokerError && e.code === "not_found")) throw e;
            st = {};
          }
          if (!st.message) {
            console.error(`--card: no message ${flags.card}. NOTHING WAS SENT.`);
            return 2;
          }
          if (st.message.bodyHidden) {
            console.error(`--card: you are not a party to ${flags.card}, so you cannot forward its card. NOTHING WAS SENT.`);
            return 2;
          }
          const sp = st.message.contextPtr;
          const card = sp?.relayedCard?.card ?? (st.message.fromAlias === USER_SENTINEL ? sp?.card : undefined);
          if (!card?.sig) {
            console.error(`--card: ${flags.card} carries no signed card from the owner. NOTHING WAS SENT.`);
            return 2;
          }
          const check = verifyRelayedCard(card, { conversationId: st.message.conversationId, cardParent: sp?.cardParent, self: to, cwd: process.cwd(), keysDir: config.ownerKeysDir, now: Math.floor(Date.now() / 1000) });
          if (!check.ok) {
            console.error(`--card: that card does not verify here (${check.code}: ${check.detail}). NOTHING WAS SENT.`);
            return 2;
          }
          contextPtr = { sessionId: selfSessionId() ?? "", transcriptPath: "", cwd: process.cwd(), relayedCard: { card, via: flags.card } };
        } else if (from === USER_SENTINEL && !contextPtr) {
          console.error(
            `note: sending as "${USER_SENTINEL}" with no terminal, so the receiver sees no proof it came from the owner.\n` +
              `  A tool: --source <tool-name>. An agent relaying the owner: send as yourself with --quote "<their words>".`,
          );
        }
        const kind = String(flags.kind ?? "inform") as "inform" | "query" | "request";
        // Parse the ttl with the same suffix-aware parser as --reply-by. Number("5m") is
        // NaN, which slipped through as a NaN deadline that never fired — a silent no-op
        // dressed as a working flag. "bad" is a real error, not a silent drop.
        const ttlSeconds = flags.ttl === undefined ? undefined : (parseDuration(String(flags.ttl)) ?? "bad");
        if (ttlSeconds === "bad") {
          console.error(`--ttl wants a duration like 60, 90s, 5m, or 1h. Got: ${String(flags.ttl)}`);
          return 2;
        }
        // --follow-up is --reply-by under the name that fits an expect-reply inform; two
        // answers to one question is a contradiction, not a merge.
        if (flags["follow-up"] !== undefined && flags["reply-by"] !== undefined) {
          console.error(`--follow-up and --reply-by are the same setting. Pass one. NOTHING WAS SENT.`);
          return 2;
        }
        const expectReply = flags["expect-reply"] === true;
        if (expectReply && flags["no-reply-expected"] === true) {
          console.error(`--expect-reply and --no-reply-expected say opposite things. Pass one. NOTHING WAS SENT.`);
          return 2;
        }
        const wake = flags.wake === true;
        if (wake && kind !== "inform") {
          console.error(`--wake is for informs; a ${kind} already wakes an idle session. NOTHING WAS SENT.`);
          return 2;
        }
        if (wake && expectReply) {
          console.error(`--wake and --expect-reply do different jobs: an owed inform already holds the turn open. Pass one. NOTHING WAS SENT.`);
          return 2;
        }
        const replyByFlag = flags["reply-by"] ?? flags["follow-up"];
        const replyBy = parseReplyBy(replyByFlag, flags["no-reply-expected"] === true);
        if (replyBy === "bad") {
          console.error(`--reply-by / --follow-up wants a duration like 5m / 90s, or "none". Got: ${String(replyByFlag)}`);
          return 2;
        }
        const fileBody = bodyFromFile(flags["body-file"]);
        if (fileBody === "bad") {
          console.error(`--body-file: can't read ${String(flags["body-file"])}`);
          return 2;
        }
        // The body is positional; a --body flag is a natural guess that silently
        // sent EMPTY messages (found live: a whole agent lane talking in zero
        // bytes). Same guard reply has had since the --partial incident.
        const sendBody = fileBody ?? positional.join(" ");
        if (!sendBody.trim()) {
          console.error(
            (flags.body
              ? `the message body is positional, not a flag — put it after the flags:\n` +
                  `  claude-ipc send --to ${to} --from ${from} "${String(flags.body)}"`
              : `send needs a body — NOTHING WAS SENT:\n  claude-ipc send --to ${to} --from ${from} "<message>"`) +
              `\n  (a body with backticks, quotes, or $() goes byte-exact via: --body-file <path>)`,
          );
          return 2;
        }
        const conversation = flags.conversation === undefined ? undefined : String(flags.conversation);
        if (conversation !== undefined) {
          try {
            await client.conversation(conversation, from);
          } catch (e) {
            if (!(e instanceof BrokerError && e.code === "not_found")) throw e;
            console.error(`--conversation: no conversation ${conversation}. NOTHING WAS SENT.`);
            return 2;
          }
        }
        let res: unknown;
        try {
          if (source) await client.register(source, { sessionId: `svc:${source}`, cwd: process.cwd(), service: true });
          res = await client.send({
            from,
            to: several ? recipients : to,
            kind,
            body: sendBody,
            ttlS: ttlSeconds, // already number | undefined; "bad" returned above
            ...(conversation ? { conversationId: conversation } : {}),
            replyByS: replyBy,
            contextPtr,
            ...(expectReply ? { expectReply: true } : {}),
            ...(wake ? { wake: true } : {}),
          });
        } catch (e) {
          // The broker accepts a send to any known alias (even offline — the mail
          // waits for it), and refuses only a name nobody ever registered. Turn that
          // bare no_peer into a discovery answer: name who's reachable now and who's
          // known-but-offline, so a typo'd or half-remembered recipient is easy to fix.
          // A broker that predates this meets a list where it expects a name, and says so in its own way.
          if (several && e instanceof BrokerError && e.code === "internal") {
            console.error(`this broker cannot ask several agents yet; restart it with the current build. NOTHING WAS SENT.`);
            return 1;
          }
          if (e instanceof BrokerError && e.code === "no_peer") {
            const to = (e.data as { to?: string } | undefined)?.to ?? recipients[0];
            const all = ((await client.list()).peers ?? []) as {
              alias: string;
              sessionId: string;
              status: string;
              cwd: string;
              lastSeen: number | null;
              succeededSid?: string;
            }[];
            const live = all.filter((p) => p.status !== "offline").map((p) => p.alias);
            const offline = all.filter((p) => p.status === "offline").map((p) => p.alias);
            const lines = [`no peer named "${to}" is registered — NOTHING WAS SENT.`];
            // the near-misses first: a typo'd or half-remembered name usually has one
            const near = rankAliasMatches(to ?? "", all, 3);
            if (near.length) {
              const nowS = Math.floor(Date.now() / 1000);
              lines.push(
                `  closest:  ${near
                  .map((m) => `${m.alias} (${m.status}${m.lastSeen ? `, ${humanAge(m.lastSeen, nowS)}` : ""})`)
                  .join(" · ")}`,
              );
            }
            if (live.length) lines.push(`  reachable now:  ${live.join(", ")}`);
            if (offline.length) {
              const shown = offline.slice(0, 8).join(", ");
              lines.push(`  known but offline (mail still reaches them):  ${shown}${offline.length > 8 ? ", …" : ""}`);
            }
            if (!live.length && !offline.length) lines.push(`  no peers are registered yet.`);
            lines.push(`  addressing a role or repo lane?  --to-project <dir> reaches whoever registers there.`);
            lines.push(`  resolve a name:  claude-ipc who ${to ?? "<query>"}   ·   full roster:  claude-ipc peers`);
            console.error(lines.join("\n"));
            return 2;
          }
          if (e instanceof BrokerError && e.code === "not_registered") {
            // the usual cause is prune eating the SENDER's alias while the session
            // idled — say so, with the one-command fix (papercuts P2/P4)
            console.error(
              `${e.message}\n  your alias may have been pruned while this session idled — re-register: claude-ipc register ${from}`,
            );
            return 2;
          }
          throw e; // any other refusal → the shared catch prints `error: code: …` and exits 1
        }
        out(res);
        if (several && Array.isArray((res as { sent?: unknown }).sent)) {
          const all = res as { conversationId: string; sent: { to: string; recipient?: { status: string; lastSeen: number } }[]; merged: { to: string; sameAs: string }[] };
          console.error(`${kind === "inform" ? "told" : "asked"} ${all.sent.map((s) => s.to).join(", ")}`);
          for (const m of all.merged) console.error(`  ${m.to} is ${m.sameAs} under another name, so it was asked once`);
          for (const s of all.sent) {
            if (s.recipient?.status === "offline") console.error(`  ${s.to} is offline (${offlineSince(s.recipient.lastSeen)}); the message waits`);
          }
          console.error(`read the answers together: claude-ipc show ${all.conversationId}`);
          return 0;
        }
        // An ask now carries a deadline, so say what it bought. A sender that knows
        // when it will be released can plan around silence instead of guessing at it.
        const sent = res as {
          msgId?: string;
          replyByS?: number | null;
          releaseAfterS?: number | null;
          owed?: boolean;
          wake?: boolean;
          recipient?: { status: string; lastSeen: number; device?: string };
        };
        if (wake && sent.msgId && sent.wake !== true) {
          console.error(`WARNING: --wake was NOT recorded, so ${to} will not be woken by ${sent.msgId}. A broker that predates --wake needs a restart.`);
        }
        if (sent.msgId && !sent.recipient?.device && (kind === "query" || kind === "request" || (kind === "inform" && sent.owed === true))) {
          console.error(replyByContract(sent.msgId, to, sent.replyByS ?? null, sent.releaseAfterS ?? null));
        }
        if (kind === "inform" && sent.msgId) {
          if (expectReply && sent.owed !== true) {
            // Never let a dropped flag read as a working one. The usual cause is a broker
            // that predates --expect-reply and needs a restart; a service sender or a
            // broker that was down (degraded send) lands here too.
            console.error(
              `WARNING: --expect-reply was NOT recorded, so ${to} does not owe ${sent.msgId}.\n` +
                `  Send it as --kind query, or restart the broker if it predates the flag.`,
            );
          } else if (!expectReply && sent.owed !== true && to !== "*" && holdsAskPhrase(sendBody)) {
            console.error(
              `warning: this inform reads like an ask, but it is not owed (no question mark).\n` +
                `  To make it owed: --expect-reply [--follow-up 10m], or --kind query.`,
            );
          }
        }
        // send-success means the broker took it, not that they saw it. Point at the
        // delivery view so the sender can check rather than hand-annotate "sent not
        // received" (D1). stderr so it doesn't pollute a JSON-parsed stdout.
        if (sent.msgId) console.error(`track delivery: claude-ipc sent ${sent.msgId}`);
        // Delivered ≠ heard: a send to a dark alias succeeds by design (mail
        // waits), so say what the roster shows rather than letting the sender
        // proceed blind — the two vb lanes lost hold-requests exactly this way.
        const away = sent.recipient?.device;
        if (away) {
          const { lastReached } = await import("./carry.ts");
          const at = lastReached(away);
          console.error(`note: kept for ${away}${at === null ? "" : `, last reached ${humanAge(at, Math.floor(Date.now() / 1000))} ago`}`);
        } else if (sent.recipient?.status === "offline") {
          console.error(
            `note: ${to} is offline on the roster (${offlineSince(sent.recipient.lastSeen)}); mail waits for them.`,
          );
        }
        return 0;
      }
      case "reply": {
        const corrId = positional[0] ?? String(flags.corr ?? "");
        const from = flags.from ? String(flags.from) : resolveSelfAlias();
        if (!corrId || !from) {
          console.error(
            `reply needs a message id and a sender.\n` +
              `  Usage: claude-ipc reply <corr-id> [--from <alias>] "<body>"\n` +
              (!corrId ? `  (missing the <corr-id> — it's the msg-… id you're answering)\n` : "") +
              (!from ? `  (couldn't infer --from: register this session, or pass --from <alias>)` : ""),
          );
          return 2;
        }
        const replyFileBody = bodyFromFile(flags["body-file"]);
        if (replyFileBody === "bad") {
          console.error(`--body-file: can't read ${String(flags["body-file"])}`);
          return 2;
        }
        const replyBody = replyFileBody ?? positional.slice(1).join(" ");
        // The body is positional; a --body flag is a natural guess that silently drops
        // the answer. Catch it here, before the send, with the fix spelled out.
        if (!replyBody.trim() && flags.status !== "error") {
          console.error(
            flags.body
              ? `the reply body is positional, not a flag — put it after --from:\n` +
                  `  claude-ipc reply ${corrId} --from ${from} "${String(flags.body)}"`
              : `reply needs a body:\n  claude-ipc reply ${corrId} --from ${from} "<your answer>"`,
          );
          return 2;
        }
        const replied = (await client.reply({
          from,
          corrId,
          body: replyBody,
          status: flags.status === "error" ? "error" : "ok",
          terminal: !flags.partial, // --partial → interim ack/update; default is the final reply
          ...(flags.cc ? { cc: true } : {}),
        })) as { asker?: { status: string; lastSeen: number }; copiedTo?: string[] };
        out(replied);
        if (flags.cc) {
          console.error(
            replied.copiedTo
              ? `copied to: ${replied.copiedTo.join(", ") || "none"}`
              : "copied to: none, the broker is older than --cc. Restart it to use copies.",
          );
        }
        if (replied.asker?.status === "offline") {
          console.error(
            `note: the asker is offline on the roster (${offlineSince(replied.asker.lastSeen)}); your answer waits for them.`,
          );
        }
        return 0;
      }
      case "inbox": {
        const consume = flags.consume === true || flags.consume === "true";
        // A query's corrId is null by design (corrId belongs to the response), so
        // nothing in the raw JSON says `reply` keys on the MESSAGE id — agents
        // answered with a fresh send and left the contract dangling (boot survey,
        // live-proven). Stamp the exact command on every row expecting an answer.
        const withReplyHints = <T extends { messages?: { id: string; kind: string; replyWith?: string }[] }>(
          box: T,
          readerAlias: string | null | undefined,
        ): T => {
          for (const m of box.messages ?? []) {
            if (m.kind === "query" || m.kind === "request") {
              m.replyWith = `claude-ipc reply ${m.id}${readerAlias ? ` --from ${readerAlias}` : ""}`;
            }
          }
          return box;
        };
        if (flags.project) {
          const dir = await resolveProjectDir(flags.project, client);
          if (typeof dir !== "string") return 2;
          const self = resolveSelfAlias();
          const box = await client.checkProject(dir, consume, self);
          out(withReplyHints(box, self));
          if (box?.more === true) console.error(`note: ${box.remaining} more message(s) did not fit this read; run the same command again for the next page.`);
          railIfPeerMail(box);
          return 0;
        }
        const alias = positional[0] ?? String(flags.alias ?? (config.seatTokenFile !== undefined ? resolveSelfAlias() ?? "" : ""));
        if (!alias) {
          // No alias named: sweep EVERY alias this session holds. Per-alias reads
          // hid sibling-alias mail (13 msgs sat unread while the holder polled
          // another name) — bare `inbox` makes "my inbox" mean the whole session.
          const self = resolveSelfAlias();
          if (!self) {
            console.error("inbox needs an alias or --project [dir] — or register this session so bare inbox can find its aliases");
            return 2;
          }
          const roster = ((await client.list()).peers ?? []) as { alias: string; sessionAliases?: string[] }[];
          const mine = roster.find((p) => p.alias === self)?.sessionAliases ?? [self];
          // Dedupe by id: a broadcast lands in EVERY sibling box, and double-counting
          // it was a live incident class (wake counted one message twice, 2026-07-15).
          const merged = new Map<string, { id: string; kind: string; replyWith?: string }>();
          const oversize = new Map<string, unknown>();
          // Every sibling read covers the whole session, so the last read's count is the current one.
          let remaining = 0;
          for (const a of mine) {
            try {
              const box = (await client.check(a, consume)) as { messages?: { id: string; kind: string; replyWith?: string }[]; more?: boolean; remaining?: number };
              for (const m of withReplyHints({ messages: box.messages ?? [] }, a).messages ?? []) {
                if (!merged.has(m.id)) merged.set(m.id, m);
              }
              remaining = box.more === true ? Number(box.remaining) || 0 : 0;
            } catch (e) {
              if (e instanceof OwnerPromptError) throw e;
              if (e instanceof BrokerError && e.code === "oversize") oversize.set(e.message, e.data);
              // an unreadable sibling box is skipped, not fatal — `owed` names it
            }
          }
          const all = {
            messages: [...merged.values()],
            ...(remaining ? { more: true, remaining } : {}),
            ...(oversize.size ? { oversize: [...oversize.values()] } : {}),
          };
          if (remaining) console.error(`note: ${remaining} more message${remaining > 1 ? "s" : ""} did not fit this read; run the same command again for the next page.`);
          out(all);
          railIfPeerMail(all);
          return 0;
        }
        const box = await client.check(alias, consume);
        out(withReplyHints(box, alias));
        if (box?.more === true) console.error(`note: ${box.remaining} more message(s) did not fit this read; run the same command again for the next page.`);
        railIfPeerMail(box);
        return 0;
      }
      case "board": {
        // The shared board: short notes any session may read, owed to nobody. Reading never uses a post up.
        const [action, ...words] = positional;
        const accepts: Record<string, string[]> = { post: ["topic", "kind", "quote", "ttl", "from"], read: ["topic", "all", "json", "from"], topics: ["json"], drop: ["from"] };
        const allowed = action ? accepts[action] : undefined;
        if (!allowed) {
          console.error("board needs post, read, topics or drop. See: claude-ipc help board");
          return 2;
        }
        const stray = Object.keys(flags).filter((f) => !allowed.includes(f));
        if (stray.length) {
          console.error(`board ${action} does not take ${stray.map((f) => `--${f}`).join(", ")}. See: claude-ipc help board`);
          return 2;
        }
        const nowS = Math.floor(Date.now() / 1000);
        const self = flags.from ? String(flags.from) : resolveSelfAlias();
        if (action === "topics") {
          const { topics } = (await client.boardTopics()) as { topics: { topic: string; live: number; lastTs: number | null }[] };
          if (flags.json !== undefined) {
            out({ topics });
            return 0;
          }
          if (!topics.length) out("no topics yet");
          for (const t of topics) out(`${t.topic}  ${t.live ? `${t.live} live · newest ${humanAge(t.lastTs ?? nowS, nowS)} ago` : "empty"}`);
          return 0;
        }
        if (action === "read") {
          if (flags.topic === true) {
            console.error("--topic wants a name, such as: claude-ipc board read --topic pace");
            return 2;
          }
          const res = (await client.boardRead({
            ...(self ? { alias: self } : {}),
            ...(flags.topic !== undefined ? { topic: String(flags.topic) } : {}),
            ...(flags.all === true ? { all: true } : {}),
          })) as { posts: Parameters<typeof formatBoard>[0]; total: number; topic?: string };
          if (flags.json !== undefined) {
            out(res);
            return 0;
          }
          const scope = self && flags.all !== true ? " from other sessions" : "";
          if (!res.posts.length) out(`${res.topic ? `${res.topic}: ` : ""}no live posts${scope}`);
          else out(formatBoard(res.posts, nowS));
          if (res.total > res.posts.length) console.error(`${res.total - res.posts.length} older posts left out: claude-ipc board read --topic <topic>`);
          return 0;
        }
        if (!self) {
          console.error(`couldn't tell who's using the board: this session has no registered ipc alias.\n  Fix:  claude-ipc register <your-name>    (or pass --from <alias>)`);
          return 2;
        }
        if (action === "drop") {
          if (!words[0] || words.length > 1) {
            console.error("board drop <post-id>   (your own posts only; claude-ipc board read --all shows them)");
            return 2;
          }
          await client.boardDrop(self, words[0]);
          out(`dropped ${words[0]}`);
          return 0;
        }
        if (typeof flags.topic !== "string") {
          console.error(`board post needs --topic <name>. Topics in use: claude-ipc board topics`);
          return 2;
        }
        const postKind = flags.kind === undefined ? "status" : String(flags.kind);
        if (postKind !== "status" && postKind !== "lesson") {
          console.error(`--kind is status or lesson, got: ${postKind}. NOTHING WAS POSTED.`);
          return 2;
        }
        const postTtl = flags.ttl === undefined ? undefined : (parseDuration(String(flags.ttl)) ?? "bad");
        if (postTtl === "bad") {
          console.error(`--ttl wants a duration like 90s, 5m, 1h or 2d. Got: ${String(flags.ttl)}. NOTHING WAS POSTED.`);
          return 2;
        }
        const postText = words.join(" ");
        if (!postText.trim()) {
          console.error(`board post needs text, after the flags:\n  claude-ipc board post --topic ${flags.topic} "<one line>"\n  NOTHING WAS POSTED.`);
          return 2;
        }
        let ownerQuote: OwnerQuote | undefined;
        if (flags.quote !== undefined) {
          const sid = selfSessionId();
          const { peers } = (await client.list()) as { peers: RegistryEntry[] };
          if (typeof flags.quote !== "string" || !sid || peers.find((peer) => peer.alias === self)?.sessionId !== sid) {
            console.error(`--quote wants the owner's exact words, from a poster registered to this session. NOTHING WAS POSTED.`);
            return 2;
          }
          const found = findOwnerQuote(flags.quote, sid);
          if (!found.ok) {
            console.error(`--quote: ${found.detail}. NOTHING WAS POSTED. Quote their words exactly, or leave --quote off.`);
            return 2;
          }
          ownerQuote = found.quote;
        }
        const posted = (await client.boardPost({ from: self, topic: flags.topic, kind: postKind, text: postText, ttlS: postTtl, ownerQuote })) as {
          id: string; topic: string; kind: string; topicExisted: boolean; replaced: string | null; ttlS: number;
        };
        out(`posted ${posted.id} to ${posted.topic} (${posted.topicExisted ? "existing" : "new"}), ${posted.kind}, gone in ${humanDuration(posted.ttlS)}${posted.replaced ? `, replaced ${posted.replaced}` : ""}`);
        return 0;
      }
      case "who": {
        // "Find the alias the user means" without the roster firehose: one round
        // trip from a fuzzy name to an addressable answer (papercuts P1).
        const query = positional[0] ?? "";
        if (!query) {
          console.error("who <query>   (fuzzy over alias + cwd; try: who fable)");
          return 2;
        }
        const roster = ((await client.list()).peers ?? []) as {
          alias: string;
          sessionId: string;
          status: string;
          cwd: string;
          lastSeen: number | null;
          sinceSeenS?: number;
          succeededSid?: string;
        }[];
        const ranked = rankAliasMatches(query, roster, 8);
        // one row per SESSION (best-scoring alias speaks for its siblings)
        const seenSids = new Set<string>();
        const rows = ranked.filter((m) => !seenSids.has(m.sessionId) && seenSids.add(m.sessionId) !== undefined);
        if (flags.json === true) {
          out({ query, matches: rows });
          return 0;
        }
        if (!rows.length) {
          console.error(`nothing matches "${query}" — full roster: claude-ipc peers · lane addressing: send --to-project <dir>`);
          return 2;
        }
        for (const m of rows) {
          const age = m.lastSeen ? humanAge(m.lastSeen, Math.floor(Date.now() / 1000)) : "?";
          // a dead match with a successor is an answer, not a dead end
          const heir = m.status === "offline" ? roster.find((p) => p.succeededSid === m.sessionId) : undefined;
          const succ = heir ? `  → succeeded by ${heir.alias} (${heir.status})` : "";
          out(`${m.alias}  ${m.status} · seen ${age} ago · ${m.cwd || "?"}${succ}`);
        }
        return 0;
      }
      case "peers": {
        const roster = ((await client.list()).peers ?? []) as {
          alias: string;
          sessionId: string;
          sessionAliases?: string[];
          status: string;
          cwd: string;
          lastSeen: number | null;
          sinceSeenS?: number;
          succeededSid?: string;
        }[];
        // --by-session: one row per session with aliases inline. The default is
        // one row per ALIAS, so a 3-alias session reads as three near-identical
        // rows — the per-alias/per-session split, on the roster display. Kept as
        // a flag, not the default, so JSON consumers of the flat list don't break.
        if (flags["by-session"] === true) {
          const bySid = new Map<string, (typeof roster)[number]>();
          for (const e of roster) if (!bySid.has(e.sessionId)) bySid.set(e.sessionId, e);
          out({
            peers: [...bySid.values()].map((e) => ({
              sessionId: e.sessionId,
              aliases: (e.sessionAliases ?? [e.alias]).slice().sort(),
              status: e.status,
              // Liveness is heartbeat recency, never a process check (D3): hand back
              // the age so "live" reads as an inference the caller can weigh.
              sinceSeenS: e.sinceSeenS,
              livenessBasis: "heartbeat",
              // Marked when this session took a name over from a now-dead one — "one
              // lane, a successor" instead of a same-name-two-liveness-states puzzle.
              ...(() => {
                const took = roster.find((r) => r.sessionId === e.sessionId && r.succeededSid)?.succeededSid;
                return took ? { succeededSid: took } : {};
              })(),
              cwd: e.cwd,
              lastSeen: e.lastSeen,
            })),
          });
          return 0;
        }
        out({ peers: roster });
        return 0;
      }
      case "count": {
        const withCursor = flags.cursor === true;
        const unseen = flags.unseen === true;
        // "N seq=M", or the bare count without --cursor. A broker that predates the
        // cursor returns no seq — fail rather than print a fabricated seq=0 a
        // watcher would trust forever (none-not-fabricate).
        const render = (r: { count: number; seq?: number; unseen?: boolean }): number => {
          // Same none-not-fabricate stance: an older broker ignores the arg and would
          // hand back the TOTAL, which a caller would trust as the unseen count.
          if (unseen && r.unseen !== true) {
            console.error("this broker predates --unseen (its count ignored the flag) — redeploy the broker, or count without --unseen");
            return 1;
          }
          if (!withCursor) {
            out(String(r.count));
            return 0;
          }
          if (r.seq === undefined) {
            console.error("this broker predates --cursor (no seq in its count response) — redeploy the broker, or poll without --cursor");
            return 1;
          }
          out(`${r.count} seq=${r.seq}`);
          return 0;
        };
        if (flags.project) {
          const dir = await resolveProjectDir(flags.project, client);
          if (typeof dir !== "string") return 2;
          return render((await client.countProject(dir, unseen)) as { count: number; seq?: number; unseen?: boolean });
        }
        const alias = positional[0] ?? String(flags.alias ?? "");
        if (!alias) {
          console.error("count <alias> [--cursor] [--unseen] (or count --project [dir])");
          return 2;
        }
        return render((await client.count(alias, unseen)) as { count: number; seq?: number; unseen?: boolean });
      }
      case "projects": {
        out(await client.projects());
        return 0;
      }
      case "digest": {
        // The hub-digest contract §5.1 (docs/contracts/hub-digest.md): one
        // project's fabric state, session-keyed. Machine verb — always JSON;
        // --json = compact one-liner for subprocess consumers.
        const dir = flags.project ? await resolveProjectDir(flags.project, client) : process.cwd();
        if (typeof dir !== "string") return 2;
        const r = await client.digest(dir);
        out(flags.json === true ? JSON.stringify(r) : JSON.stringify(r, null, 2));
        return 0;
      }
      case "asks": {
        if (flags.all !== true) {
          console.error(
            "asks --all [--json] — every open ask machine-wide + the orphan roster (hub-digest contract §5.2).\n" +
              "For the asks THIS session owes, use: claude-ipc owed",
          );
          return 2;
        }
        const r = await client.asksAll();
        out(flags.json === true ? JSON.stringify(r) : JSON.stringify(r, null, 2));
        return 0;
      }
      case "orphans": {
        let dir: string | null = null;
        if (flags.project) {
          dir = await resolveProjectDir(flags.project, client);
          if (dir === null) return 2;
        }
        out(await client.orphans(dir ?? undefined, flags.triage === true));
        return 0;
      }
      case "supersede": {
        // "This later message replaces that earlier one." Advisory — a successor
        // triaging inherited mail folds the countermanded arc, but the old message
        // stays in its box and a late reply still lands (D2, folds-never-drops).
        const old = positional[0] ?? "";
        const by = String(flags.by ?? "");
        const from = flags.from ? String(flags.from) : resolveSelfAlias();
        if (!old || !by) {
          console.error(
            "supersede <old-msg-id> --by <new-msg-id> [--from <alias>]\n" +
              "  records that your later message (--by) replaces an earlier one, so successors fold it.",
          );
          return 2;
        }
        if (!from) {
          console.error("supersede can't tell who you are — register this session, or pass --from <alias>");
          return 2;
        }
        try {
          await client.supersede(old, by, from);
          out(`recorded: ${by} supersedes ${old}. Successors triaging inherited mail will fold ${old}.`);
          return 0;
        } catch (e) {
          if (e instanceof BrokerError) {
            console.error(`supersede refused: ${e.message}`);
            return 2;
          }
          throw e;
        }
      }
      case "prune": {
        const window = parseDuration(String(flags["offline-for"] ?? "1d"));
        if (window === null) {
          console.error("prune: --offline-for must look like 30m, 2h, or 1d");
          return 2;
        }
        if (flags["dry-run"] === true) {
          // One request. An older broker reads only offlineForS, which is set to a window nothing can meet,
          // so it deletes nothing and never says dryRun; a current one uses windowS and lists who would go.
          const plan = (await client.prune(window, true)) as { dryRun?: boolean; wouldPrune?: number; aliases?: string[] };
          if (plan.dryRun !== true) {
            console.error("this broker predates --dry-run · restart it: claude-ipc daemon start");
            return 2;
          }
          if (plan.wouldPrune) console.error(`would drop ${plan.wouldPrune}: ${listNames(plan.aliases ?? [])}`);
          out(`would prune ${plan.wouldPrune ?? 0} offline peer(s)`);
          return 0;
        }
        // One request. A broker that names who it dropped gets that list printed; an older one just answers.
        const done = (await client.prune(window)) as { pruned: number; aliases?: string[] };
        if (done.aliases?.length) console.error(`dropped ${done.aliases.length}: ${listNames(done.aliases)}`);
        out(`pruned ${done.pruned} offline peer(s)`);
        return 0;
      }
      case "log": {
        const q: { peer?: string; since?: number } = {};
        if (flags.peer) q.peer = String(flags.peer);
        if (flags.since) q.since = Number(flags.since);
        // --operator (alias --all) is the human asking for the whole machine's bodies;
        // without it you see bodies only for your own project's traffic.
        out(await client.history(q, resolveSelfAlias(), flags.operator === true || flags.all === true));
        return 0;
      }
      case "status": {
        const msgId = positional[0] ?? "";
        if (!msgId) {
          console.error("status <msg-id>");
          return 2;
        }
        out(await client.status(msgId, resolveSelfAlias(), flags.operator === true || flags.all === true));
        return 0;
      }
      case "sent": {
        // What became of a message YOU sent, per recipient. send-success only means
        // the broker took it; this reads the delivery ladder the broker already
        // tracks so a sender can tell "never saw it" from "saw it, hasn't answered"
        // — the difference between waiting and escalating (D1, vb-opus).
        const msgId = positional[0] ?? "";
        if (!msgId) {
          console.error("sent <msg-id>  (delivery state of a message you sent, per recipient)");
          return 2;
        }
        const self = resolveSelfAlias();
        // operator=false: this reads YOUR OWN sent message, and the sender is already
        // a party — so the strip layer shows your body while still hiding non-parties'.
        // operator=true here dumped ANY message's body, defeating stripForCaller.
        const st = (await client.status(msgId, self, false)) as {
          message?: { id: string; fromAlias: string; toAlias: string };
          deliveries?: { toAlias: string; state: string; ts: number }[];
          responses?: { fromAlias: string; terminal: boolean }[];
          awaiting?: { state: string; replyByS: number | null; followUp: string } | null;
        };
        if (!st.message) {
          console.error(`no message ${msgId}`);
          return 2;
        }
        const roster = ((await client.list()).peers ?? []) as {
          alias: string;
          status: string;
          lastSeen: number | null;
          sessionAliases?: string[];
        }[];
        // `sent` is for messages YOU sent — enforce it (the verb's name promises it, and
        // it stops a non-party from reading a stranger's recipient list + delivery ladder).
        const myAliases = new Set(roster.find((r) => r.alias === self)?.sessionAliases ?? (self ? [self] : []));
        if (!myAliases.has(st.message.fromAlias)) {
          console.error(
            `sent shows delivery of messages YOU sent; ${msgId} was sent by ${st.message.fromAlias}. For any message's lifecycle: claude-ipc status ${msgId}`,
          );
          return 2;
        }
        const liveness = (alias: string): string => {
          const p = roster.find((r) => r.alias === alias);
          if (!p) return "not on the roster";
          return p.status === "offline" ? `offline${p.lastSeen ? ", " + offlineSince(p.lastSeen) : ""}` : p.status;
        };
        // Honest labels: the broker knows delivery, never cognition. "surfaced" is the
        // strongest it can assert; "consumed" covers system settles (cancel too), so it
        // never claims "read" for a message the recipient may never have seen.
        const label: Record<string, string> = {
          queued: "queued — not yet claimed by their session",
          delivered: "delivered — claimed by their wake, not yet shown",
          surfaced: "surfaced — placed in their context (NOT confirmed read)",
          consumed: "settled — read, accepted, declined, or cancelled",
          accepted: "accepted",
          declined: "declined",
        };
        if (flags.json === true) {
          out(st);
          return 0;
        }
        // REPLIED is session-aware: a reply from a SIBLING alias of the recipient still
        // counts (the session answered under another of its names).
        const sessionOf = (alias: string): Set<string> =>
          new Set(roster.find((r) => r.alias === alias)?.sessionAliases ?? [alias]);
        const responders = (st.responses ?? []).map((r) => r.fromAlias);
        const deliveries = st.deliveries ?? [];
        out(`sent ${st.message.id} → ${deliveries.length} recipient${deliveries.length === 1 ? "" : "s"}:`);
        for (const d of deliveries) {
          const note = d.state === "queued" ? " · waits for their next wake" : "";
          const theirNames = sessionOf(d.toAlias);
          const replied = responders.some((fromAlias) => theirNames.has(fromAlias)) ? " · REPLIED" : "";
          out(`  ${d.toAlias} (${liveness(d.toAlias)}) — ${label[d.state] ?? d.state}${note}${replied}`);
        }
        if (!deliveries.length) out("  (no delivery records — was it sent to a project mailbox or a broadcast?)");
        if (st.awaiting) {
          const aw = st.awaiting;
          const followUp =
            aw.replyByS === null
              ? "no follow-up, you opted out"
              : aw.followUp === "sent"
              ? "follow-up sent to them"
              : aw.followUp === "final"
                ? "follow-up and last call sent, you may proceed without an answer"
                : "follow-up not due yet";
          out(
            aw.state === "open"
              ? `  reply: still owed, ${followUp}`
              : aw.state === "responded"
                ? `  reply: answered`
                : `  reply: ${aw.state}, ${followUp} (a late reply still reaches you)`,
          );
        }
        return 0;
      }
      case "show": {
        // One message, readable — both field agents asked for this instead of
        // peeking the whole inbox and jq-filtering by id.
        const msgId = positional[0] ?? "";
        if (!msgId) {
          console.error("show <msg-id | conversation-id>");
          return 2;
        }
        const operator = flags.operator === true || flags.all === true;
        let found: unknown;
        try {
          found = await client.status(msgId, resolveSelfAlias(), operator);
        } catch (e) {
          if (!(e instanceof BrokerError && e.code === "not_found")) throw e;
          let talk: Conversation;
          try {
            talk = await client.conversation(msgId, resolveSelfAlias(), operator);
          } catch {
            throw e; // neither a message nor a conversation: say what was said before conversations could be shown
          }
          out(flags.json === true ? talk : describeConversation(talk, Math.floor(Date.now() / 1000)));
          return 0;
        }
        const st = found as {
          message: { id: string; kind: string; fromAlias: string; toAlias: string; body: string; bodyHidden?: boolean; ts: number; corrId: string | null; conversationId: string | null; contextPtr?: ContextPtr | null };
          responses: { id: string; fromAlias: string; terminal: boolean }[];
        };
        // --json for pipelines: `inbox` is JSON but `show` was human-only, so a
        // `show | jq` silently emitted nothing. Same object shape as status.
        if (flags.json === true) {
          out(st);
          return 0;
        }
        const m = st.message;
        const nowS = Math.floor(Date.now() / 1000);
        out(`${m.id} · ${m.kind} · ${m.fromAlias} → ${m.toAlias} · ${humanAge(m.ts, nowS)} ago`);
        if (m.corrId) out(`answers ${m.corrId}`);
        if (m.conversationId) out(`conversation ${m.conversationId}`);
        out("");
        out(m.bodyHidden ? "hidden · --operator" : m.body || "(empty body)");
        const trust = trustOf({ ...m, self: m.toAlias, readerSessionId: selfSessionId() });
        if (trust) {
          out("");
          out(`${trust.tag}. ${trust.detail ?? TIER_RULE[trust.coordinator ? "coordinator" : trust.tier]}`);
        }
        if (st.responses.length) {
          out("");
          out(`${st.responses.length} repl${st.responses.length === 1 ? "y" : "ies"}: ${st.responses.map((r) => `${r.id} (${r.fromAlias}${r.terminal ? "" : ", partial"})`).join(", ")}`);
        }
        return 0;
      }
      case "owed": {
        // Everything this session still owes an answer to, across ALL its
        // aliases and its project mailboxes — the startup-poll gap both field
        // agents hit was exactly "inbox --project was empty while an
        // alias-addressed ask sat owed".
        const self = flags.as ? String(flags.as) : resolveSelfAlias();
        if (!self) {
          console.error("owed can't tell who you are — register this session, or pass --as <alias>");
          return 2;
        }
        const roster = ((await client.list()).peers ?? []) as { alias: string; sessionAliases?: string[] }[];
        const mine = roster.find((p) => p.alias === self)?.sessionAliases ?? [self];
        const nowS = Math.floor(Date.now() / 1000);
        const owedLines: string[] = [];
        for (const alias of mine) {
          try {
            const box = (await client.check(alias, false)) as { messages: OwedMsg[] };
            for (const m of box.messages ?? []) {
              if (!owesReply(m)) continue;
              owedLines.push(
                `${alias} owes ${m.fromAlias} · ${m.kind} ${m.id} · ${humanAge(m.ts, nowS)} old · reply: claude-ipc reply ${m.id} --from ${alias} "<answer>"\n    ${m.body.slice(0, 100).replace(/\n/g, " ")}`,
              );
            }
          } catch (e) {
            if (e instanceof OwnerPromptError) throw e;
            // an alias whose mailbox we can't read is not silently skipped
            owedLines.push(`${alias}: (mailbox unreadable)`);
          }
        }
        try {
          const proj = (await client.checkProject(process.cwd(), false, self)) as { messages: OwedMsg[] };
          for (const m of proj.messages ?? []) {
            if (!owesReply(m)) continue;
            owedLines.push(
              `this project owes ${m.fromAlias} · ${m.kind} ${m.id} · ${humanAge(m.ts, nowS)} old · first to reply settles it`,
            );
          }
        } catch (e) {
          if (e instanceof OwnerPromptError) throw e;
          // not a member here / broker degraded — alias boxes above still answered
        }
        out(owedLines.length ? owedLines.join("\n") : `nothing owed — all asks to ${mine.join(", ")} are settled`);
        return 0;
      }
      case "feedback": {
        // The standing intake: works with no maintainer session running (project
        // mail waits by design) and with the broker down (degraded write). The
        // default address is this machine's claude-ipc repo — set
        // CLAUDE_IPC_FEEDBACK_ADDR when the repo lives elsewhere.
        const ffrom = flags.from ? String(flags.from) : resolveSelfAlias();
        if (!ffrom) {
          console.error("feedback can't tell who's sending — register this session, or pass --from <alias>");
          return 2;
        }
        const fBody = bodyFromFile(flags["body-file"]);
        if (fBody === "bad") {
          console.error(`--body-file: can't read ${String(flags["body-file"])}`);
          return 2;
        }
        const text = fBody ?? positional.join(" ");
        if (!text.trim()) {
          console.error(`feedback needs a body:\n  claude-ipc feedback "<what's broken / what you wish existed>"`);
          return 2;
        }
        const res = await client.send({ from: ffrom, to: config.feedbackAddr, kind: "inform", body: `[feedback] ${text}` });
        out(res);
        console.error("feedback filed — the next maintainer session in the claude-ipc repo sees it at wake-up.");
        return 0;
      }
      case "accept": {
        const msgId = positional[0] ?? "";
        const as = String(flags.as ?? "");
        if (!msgId || !as) {
          console.error("accept <msg-id> --as <alias>");
          return 2;
        }
        out(await client.accept(as, msgId));
        return 0;
      }
      case "decline": {
        const msgId = positional[0] ?? "";
        const as = String(flags.as ?? "");
        if (!msgId || !as) {
          console.error("decline <msg-id> --as <alias> [--reason r]");
          return 2;
        }
        out(await client.decline(as, msgId, flags.reason ? String(flags.reason) : undefined));
        return 0;
      }
      case "snooze": {
        const msgId = positional[0] ?? "";
        const as = String(flags.as ?? "");
        if (!msgId || !as) {
          console.error("snooze <msg-id> --as <alias>");
          return 2;
        }
        out(await client.snooze(as, msgId));
        return 0;
      }
      case "done": {
        // Mark mail handled: it leaves the inbox and stops counting as unread. The consume
        // path, one message at a time, so nothing else in the box is touched.
        const as = flags.as ? String(flags.as) : resolveSelfAlias();
        if (!positional.length || !as) {
          console.error(positional.length ? "couldn't tell who you are. Pass --as <alias>." : "done <msg-id>... [--as <alias>]");
          return 2;
        }
        const res = await client.done(as, positional);
        out(res);
        for (const k of res.kept) console.error(`kept ${k.id}: ${k.why}`);
        return res.ended.length ? 0 : 1;
      }
      case "grant":
      case "revoke": {
        // The owner, from their own shell: make an agent coordinator for one project, or take it back.
        const [role, alias] = positional;
        if (role !== "coordinator" || !alias || (cmd === "grant" && !flags.project)) {
          console.error(`${cmd} coordinator <alias> ${cmd === "grant" ? "--project <dir>" : "[--project <dir>]"}`);
          return 2;
        }
        const dir = flags.project ? await resolveProjectDir(flags.project, client) : undefined;
        if (dir === null) return 2; // resolveProjectDir already explained
        if (cmd === "grant") {
          await client.grant(alias, dir as string);
          out(`${alias}: coordinator for ${dir}`);
        } else {
          const res = (await client.revoke(alias, dir)) as { revoked: number };
          out(`${alias}: coordinator revoked${dir ? ` for ${dir}` : ""} (${res.revoked})`);
        }
        return 0;
      }
      case "grants": {
        const res = (await client.grants()) as { grants: Grant[] };
        if (flags.json === true) {
          out(res);
          return 0;
        }
        out(
          [
            "every registered agent: colleague for in-project work (the default)",
            ...res.grants.map((g) => `${g.alias}: coordinator for ${g.project}`),
          ].join("\n"),
        );
        return 0;
      }
      case "cancel": {
        // Abandon an outstanding ask you sent — a later reply to it is dropped. The client,
        // router, and MCP tool all had this; the CLI simply never exposed the verb, so the
        // human had no way to take back a query they no longer cared about.
        const corrId = positional[0] ?? String(flags.corr ?? "");
        if (!corrId) {
          console.error("cancel <msg-id | conversation-id>   (YOUR open question, or all of yours in a conversation)");
          return 2;
        }
        out(await client.cancel(corrId, resolveSelfAlias()));
        return 0;
      }
      case "serve": {
        // Run the broker in-process so the compiled CLI binary IS the broker.
        // launchd points here, eliminating the source-vs-dist drift where the
        // broker ran from src/ while the CLI shipped from dist/. Blocks forever;
        // main() installs the SIGTERM/SIGINT handlers that exit cleanly.
        const { main } = await import("./broker/server.ts");
        main();
        await new Promise<void>(() => {});
        return 0;
      }
      case "hook": {
        // One program instead of one per hook, for a machine that gets claude-ipc as a single file.
        const hooks: Record<string, () => Promise<{ main: () => Promise<void> }>> = {
          "session-start": () => import("./hooks/sessionStart.ts"),
          "session-end": () => import("./hooks/sessionEnd.ts"),
          prompt: () => import("./hooks/userPromptSubmit.ts"),
          "post-tool": () => import("./hooks/postToolUse.ts"),
          stop: () => import("./hooks/stop.ts"),
        };
        const load = Object.hasOwn(hooks, positional[0] ?? "") ? hooks[positional[0]!] : undefined;
        if (!load) {
          console.error(`hook needs one of: ${Object.keys(hooks).join(", ")}`);
          return 2;
        }
        await (await load()).main();
        return 0;
      }
      case "carry": {
        const device = positional[0];
        const name = /^[a-z0-9][a-z0-9-]{0,23}$/;
        const as = String(flags.as ?? "mac");
        const forS = parseDuration(String(flags.for ?? "0"));
        const everyS = parseDuration(String(flags.every ?? "5s"));
        const host = flags.host === undefined ? device : flags.host;
        if (!device || !name.test(device) || !name.test(as) || as === device || typeof host !== "string" || host.startsWith("-") || forS === null || !everyS) {
          console.error("carry needs the other machine: claude-ipc carry pi --host user@address [--as mac] [--for 55s] [--every 5s]");
          return 2;
        }
        const { carryOver } = await import("./carry.ts");
        await carryOver({ device, host, name: as, forS, everyS, log: out });
        return 0;
      }
      case "daemon": {
        const sub = positional[0] ?? "status";
        if (sub === "status") {
          try {
            await client.list();
            out("broker: up");
            return 0;
          } catch {
            out("broker: DOWN");
            return 1;
          }
        }
        if (sub === "start") {
          try {
            await client.list();
            out("broker already up");
            return 0;
          } catch {
            // down → start it
          }
          const { spawnBroker } = await import("./daemonCtl.ts");
          out(`broker starting (pid ${spawnBroker()})`);
          return 0;
        }
        if (sub === "stop") {
          try {
            const pid = Number(readFileSync(config.pidPath, "utf8").trim());
            process.kill(pid, "SIGTERM");
            out(`stopped broker (pid ${pid})`);
            // A SIGTERM only sticks if nothing is supervising the process. Under
            // launchd/systemd KeepAlive the broker respawns within seconds, so a bare
            // `daemon stop` looks like it worked and doesn't — say so, and name the
            // command that actually keeps it down.
            console.error(
              "note: a service manager (launchd, systemd) restarts the broker; to keep it down: " +
                "launchctl bootout gui/$(id -u)/com.alcatraz.claude-ipc",
            );
            return 0;
          } catch {
            out("broker not running (no pidfile)");
            return 1;
          }
        }
        console.error(`daemon: unknown subcommand "${sub}" (status|start|stop)`);
        return 2;
      }
      case "compose": {
        // The sender is THIS session, not a literal "cli" — hardcoding that made every
        // compose die with not_registered under strict mode, after the whole prompt chain.
        const cfrom = flags.from ? String(flags.from) : resolveSelfAlias();
        if (!cfrom) {
          console.error("no sender · claude-ipc compose --from <alias>");
          return 2;
        }
        const peers = (await client.list()).peers as { alias: string; cwd: string; status: string }[];
        const live = peers.filter((p) => p.status !== "offline");
        if (live.length === 0) {
          out("no live peers to send to");
          return 0;
        }
        // Every prompt and the list go to stderr: stdout stays the send result, so a redirect holds only that.
        const reader = opts.reader ?? stdinReader();
        try {
          console.error("live peers");
          live.forEach((p, i) => console.error(`  [${i + 1}] ${p.alias}  (${p.cwd})`));
          const target = live[Number(await reader.ask("to #: ")) - 1];
          if (!target) {
            console.error("no such peer · nothing sent");
            return 2;
          }
          const kindAnswer = ((await reader.ask("kind inform|query|request [inform]: ")) ?? "").trim() || "inform";
          if (kindAnswer !== "inform" && kindAnswer !== "query" && kindAnswer !== "request") {
            console.error(`kind ${kindAnswer} is not inform, query or request · nothing sent`);
            return 2;
          }
          // The note goes out exactly as typed; only an all-blank one is refused.
          const body = (await reader.ask("note: ")) ?? "";
          if (!body.trim()) {
            console.error("note empty · nothing sent");
            return 2;
          }
          // The input reader echoes; the owner's password prompt must not share the terminal with it.
          reader.close();
          out(await client.send({ from: cfrom, to: target.alias, kind: kindAnswer, body, contextPtr: ownerTerminalStamp(cfrom) }));
          return 0;
        } finally {
          reader.close();
        }
      }
      case "-i":
      case "interactive": {
        if (!process.stdin.isTTY || !process.stdout.isTTY) {
          console.error("interactive mode needs a terminal. For scripts, use the plain verbs (peers, inbox, log).");
          return 2;
        }
        const { runDashboard } = await import("./tui/app.tsx");
        client.onOwnerRequired = undefined; // the dashboard has its own password screen
        await runDashboard(client);
        return 0;
      }
      case "tail": {
        const opts = { operator: flags.operator === true || flags.all === true, asAlias: resolveSelfAlias() };
        // no terminal (a pipe, a redirect, cron) means one frame and out
        const live = process.stdin.isTTY && process.stdout.isTTY;
        if (flags.once === true || flags.once === "true" || !live) {
          out(await monitorSnapshot(client, opts));
          return 0;
        }
        const code = await runTail(client, opts);
        // A quit can leave a broker read pending, and its socket timer would hold
        // the shell prompt. run() only returns; the entry block below ends the process.
        endAfterRun = true;
        return code;
      }
      default:
        console.error(`unknown command: ${cmd}  try: claude-ipc help`);
        return 2;
    }
  } catch (e) {
    if (e instanceof OwnerPromptError) {
      console.error(e.message);
      return 2;
    }
    console.error(failureLine(e, cmd));
    // not_registered gets its own exit code so watchers (ipc-await.sh) can tell
    // "your alias is gone, re-register" from a transient broker outage — an
    // error CLASS travels as a code, never as a string to grep (gate HIGH-2)
    if (e instanceof BrokerError && e.code === "not_registered") return 4;
    return 1;
  }
}

/** The last big stdout write's flush promise — the exit path must outlive it. */
let stdoutDrain: Promise<void> | null = null;

/** Set by `tail`: a quit can leave a socket timer open, so the entry block exits for it. */
let endAfterRun = false;

if (import.meta.main) {
  // exitCode + awaiting the big-write drain; the one process.exit() is a live
  // tail's (it writes only small frames to a terminal). Elsewhere a hard exit
  // truncated piped output past ~64KB, and Bun's console channel can drop a
  // queued tail even at natural exit (nondeterministic — an earlier fix here
  // "verified" on one lucky run and was falsified on the next; see the pipe
  // drain test for the layer that actually proves it).
  run(Bun.argv.slice(2)).then(async (code) => {
    process.exitCode = code;
    if (stdoutDrain) await stdoutDrain;
    if (endAfterRun) process.exit(code);
  });
}
