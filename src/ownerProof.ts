/**
 * A simple proof that the human owner really typed some words.
 *
 * A sender quotes the owner's words and points at the transcript turn; a receiver
 * re-reads that turn and checks. This catches a paraphrased or invented "the owner
 * approved", not a process that edits the transcript. Limits: docs/owner-proof.md
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.ts";

/** What a sender attaches to a message: the words, and which turn they came from. */
export interface OwnerQuote {
  words: string;
  turn?: string; // Full typed source for a selected excerpt. Verification always rereads the transcript.
  sessionId: string;
  entryUuid: string;
}

export type ProofCode =
  | "verified"
  | "no_proof" // the message carries no quote at all
  | "hidden" // the broker withheld the pointer: the reader is not a party to the message
  | "bad_pointer" // the pointer is malformed
  | "transcript_missing" // cannot be checked: the session's transcript is not on this machine
  | "entry_missing" // the transcript has no such turn
  | "not_owner_turn" // the turn exists, but the owner did not type it
  | "words_absent" // the owner typed that turn, but not these words
  | "too_short" // too few words to mean anything as proof
  | "stitched"; // fragments joined with an ellipsis, which can reverse the meaning

export type ProofResult =
  | { ok: true; code: "verified"; words: string; turn: string; at: string | null; cwd: string | null; sessionId: string }
  | { ok: false; code: Exclude<ProofCode, "verified">; detail: string };

/** Minimal shape of one transcript line, as far as this check cares. */
interface Entry {
  type?: string;
  uuid?: string;
  isMeta?: boolean;
  isSidechain?: boolean;
  isCompactSummary?: boolean;
  origin?: { kind?: string } | null;
  promptSource?: string;
  timestamp?: string;
  cwd?: string;
  message?: { content?: unknown };
}

/** Blocks the harness or a tool wraps inside a user turn. None of these are the owner's typing. */
const INJECTED_BLOCKS = [
  "system-reminder",
  "teammate-message",
  "cross-session-message",
  "task-notification",
  "local-command-stdout",
  "local-command-caveat",
  "bash-stdout",
  "bash-stderr",
  "user-prompt-submit-hook",
];

/**
 * Cut pasted blocks out of a turn.
 *
 * A closing tag only counts when it repeats the opening tag's id, so a pasted document
 * holding a fake closer cannot end the block early and pass its tail off as typed. An
 * unclosed block runs to the end of the turn, failing toward "not typed".
 */
function withoutPastes(text: string): string {
  return text
    .replace(/<pasted_content id="([^"]*)">[\s\S]*?(?:<\/pasted_content id="\1">|$)/g, " ")
    .replace(/<pasted_content>[\s\S]*?(?:<\/pasted_content>|$)/g, " ");
}

function withoutInjectedBlocks(text: string): string {
  let t = text;
  for (const tag of INJECTED_BLOCKS) {
    t = t.replace(new RegExp(`<${tag}(?:\\s[^>]*)?>[\\s\\S]*?(?:</${tag}>|$)`, "g"), " ");
  }
  return t;
}

function rawText(e: Entry): string | null {
  const c = e.message?.content;
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return null;
  return c
    .filter((b): b is { type: string; text?: string } => !!b && typeof b === "object" && (b as { type?: string }).type === "text")
    .map((b) => b.text ?? "")
    .join(" ");
}

/**
 * Why a transcript entry is not the owner typing, in words, or null if it is.
 *
 * A positive test on purpose: `origin.kind` must say human. A message from another
 * Claude session has no marker field at all and reads like a plain user turn, so a
 * list of things to exclude would let it through.
 */
export function notOwnerBecause(e: Entry): string | null {
  if (e.type !== "user") return "it is not a user turn";
  const c = e.message?.content;
  if (Array.isArray(c) && c.some((b) => (b as { type?: string })?.type === "tool_result")) return "it is a tool result";
  if (e.isSidechain) return "it belongs to a sub-agent";
  if (e.isCompactSummary) return "it is a compaction summary";
  if (e.isMeta) return "it is hook or harness text";
  const kind = e.origin?.kind;
  if (kind === "task-notification") return "it is a task notification";
  if (kind !== "human") {
    const text = rawText(e) ?? "";
    if (/teammate-message|cross-session-message|^\s*Another Claude session/.test(text)) return "it is a message from another agent";
    if (e.promptSource === "sdk") return "it is a headless prompt";
    return "nothing marks it as typed by a human";
  }
  if (e.promptSource !== undefined && e.promptSource !== "typed" && e.promptSource !== "queued") {
    return `its prompt source is ${e.promptSource}`;
  }
  return null;
}

/** The words the owner typed in this entry, with everything wrapped around them removed; null if none. */
export function ownerTypedText(e: Entry): string | null {
  if (notOwnerBecause(e) !== null) return null;
  const raw = rawText(e);
  if (raw === null) return null;
  const typed = withoutInjectedBlocks(withoutPastes(raw));
  const body = typed.includes("<command-name>") ? typed
    .replace(/<command-message>[\s\S]*?<\/command-message>/g, "")
    .replace(/<command-name>(\/[^<]+)<\/command-name>\s*/g, "$1 ")
    .replace(/<\/?command-args>/g, "") : typed;
  return body.trim() || null;
}

/** Whitespace-, case- and quote-style-insensitive form, the same one the checkpoint quote check uses. */
export function normalizeWords(s: string): string {
  return s
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

const countWords = (s: string): number => (s.match(/[\p{L}\p{N}_]+/gu) ?? []).length;

/** True when the needle occurs whole in the text, so "approve" never matches inside "disapprove". */
function containsWhole(text: string, needle: string): boolean {
  const isWord = (ch: string | undefined): boolean => !!ch && /[\p{L}\p{N}_]/u.test(ch);
  for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + 1)) {
    if (isWord(needle[0]) && isWord(text[i - 1])) continue;
    if (isWord(needle[needle.length - 1]) && isWord(text[i + needle.length])) continue;
    return true;
  }
  return false;
}

/** Are these words fit to be proof at all? Returns the refusal, or null when they are. */
function wordsUnfit(words: string): Extract<ProofResult, { ok: false }> | null {
  if (/\.\.\.|…/.test(words)) {
    return { ok: false, code: "stitched", detail: "quote one unbroken run of the owner's words; an ellipsis can reverse what they said" };
  }
  if (countWords(words) < 4) return { ok: false, code: "too_short", detail: "quote at least four words, so the words carry a meaning of their own" };
  return null;
}

const SAFE_SESSION = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * Where a session's transcript lives, or null.
 *
 * Always derived from the session id under the Claude projects folder. A path supplied
 * by the sender is never read, or anyone could point the check at a file they wrote.
 */
export function transcriptPathFor(sessionId: string, root: string = config.transcriptRoot): string | null {
  if (!SAFE_SESSION.test(sessionId) || sessionId.includes("..")) return null;
  let dirs: string[];
  try {
    dirs = readdirSync(root);
  } catch {
    return null;
  }
  for (const d of dirs) {
    const p = join(root, d, `${sessionId}.jsonl`);
    if (existsSync(p)) return p;
  }
  return null;
}

/** Every parsed user-role entry of a transcript, oldest first. Non-user lines are skipped unparsed: these files run to tens of MB. */
function userEntries(path: string): Entry[] {
  const out: Entry[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.includes('"type":"user"') && !line.includes('"type": "user"')) continue;
    try {
      out.push(JSON.parse(line) as Entry);
    } catch {
      // a half-written last line is normal while a session runs
    }
  }
  return out;
}

export type FindResult =
  | { ok: true; quote: OwnerQuote; at: string | null }
  | { ok: false; code: ProofCode; detail: string };

/**
 * Find the owner's newest typed turn holding these words, for a sender to attach.
 *
 * When the words exist only in something else (a pasted block, a teammate's message)
 * the refusal names what it found them in, so the sender learns why rather than guessing.
 */
export function findOwnerQuote(words: string, sessionId: string | undefined, root: string = config.transcriptRoot): FindResult {
  const unfit = wordsUnfit(words.replace(/\.\.\.|…/g, " "));
  if (unfit) return unfit;
  if (!sessionId) return { ok: false, code: "bad_pointer", detail: "this process is not inside a Claude Code session, so there is no transcript to quote from" };
  const path = transcriptPathFor(sessionId, root);
  if (!path) return { ok: false, code: "transcript_missing", detail: `no transcript found for session ${sessionId}` };
  const want = normalizeWords(words);
  const entries = userEntries(path);
  let seenElsewhere: string | null = null;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!;
    const typed = ownerTypedText(e);
    if (typed !== null && containsWhole(normalizeWords(typed), want)) {
      if (!e.uuid || (typed !== words && wordsUnfit(words))) continue;
      return { ok: true, quote: { words, ...(words === typed ? {} : { turn: typed }), sessionId, entryUuid: e.uuid }, at: e.timestamp ?? null };
    }
    if (seenElsewhere === null && containsWhole(normalizeWords(rawText(e) ?? ""), want)) {
      seenElsewhere = notOwnerBecause(e) ?? "those words sit inside a pasted block, not the owner's typing";
    }
  }
  return seenElsewhere
    ? { ok: false, code: "not_owner_turn", detail: `the words appear in this session, but ${seenElsewhere}` }
    : { ok: false, code: "words_absent", detail: "the owner did not type those words in this session" };
}

/**
 * The owner's newest typed turn in this session, whole, as a quote a sender can attach.
 *
 * This is what `send --for-owner` carries: the turn the owner just typed, so an agent passing
 * their ask on never has to pick or retype the words. A turn too short to mean anything on its
 * own is refused rather than swapped for an older one, which might be about something else.
 */
export function latestOwnerTurn(sessionId: string | undefined, root: string = config.transcriptRoot): FindResult {
  if (!sessionId) return { ok: false, code: "bad_pointer", detail: "this process is not inside a Claude Code session, so there is no transcript to quote from" };
  const path = transcriptPathFor(sessionId, root);
  if (!path) return { ok: false, code: "transcript_missing", detail: `no transcript found for session ${sessionId}` };
  const entries = userEntries(path);
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!;
    const typed = ownerTypedText(e);
    if (typed === null || !e.uuid) continue;
    if (countWords(typed) < 4) {
      return { ok: false, code: "too_short", detail: `your user's latest turn ("${typed}") is too short to carry a meaning of its own; quote the words that do with --quote` };
    }
    return { ok: true, quote: { words: typed, sessionId, entryUuid: e.uuid }, at: e.timestamp ?? null };
  }
  return { ok: false, code: "words_absent", detail: "your user has not typed anything in this session yet" };
}

/**
 * Re-check a quote against the transcript: did the owner type these words in that turn?
 *
 * A pass proves the words, nothing more. Whether they cover what is being asked is the
 * receiver's judgment, which is why the whole turn comes back with the verdict.
 */
export function verifyOwnerQuote(quote: OwnerQuote | null | undefined, root: string = config.transcriptRoot): ProofResult {
  if (!quote) return { ok: false, code: "no_proof", detail: "this message carries no owner quote" };
  if (typeof quote.words !== "string" || typeof quote.sessionId !== "string" || typeof quote.entryUuid !== "string") {
    return { ok: false, code: "bad_pointer", detail: "the quote is malformed" };
  }
  // An ellipsis is only a stitch when the quote is part of a turn. The whole turn, which is
  // what --for-owner attaches, holds the owner's own ellipses, so that check waits for the turn.
  const unfit = wordsUnfit(quote.words.replace(/\.\.\.|…/g, " "));
  if (unfit) return unfit;
  if (!SAFE_SESSION.test(quote.sessionId) || quote.sessionId.includes("..")) {
    return { ok: false, code: "bad_pointer", detail: "the quote names an impossible session id" };
  }
  const path = transcriptPathFor(quote.sessionId, root);
  if (!path) return { ok: false, code: "transcript_missing", detail: `no transcript on this machine for session ${quote.sessionId}, so this cannot be checked` };
  const entry = userEntries(path).find((e) => e.uuid === quote.entryUuid);
  if (!entry) return { ok: false, code: "entry_missing", detail: `session ${quote.sessionId} has no user turn ${quote.entryUuid}` };
  const because = notOwnerBecause(entry);
  if (because) return { ok: false, code: "not_owner_turn", detail: `the owner did not type that turn: ${because}` };
  const typed = ownerTypedText(entry);
  if (typed === null || normalizeWords(typed) !== normalizeWords(quote.words)) {
    const stitched = wordsUnfit(quote.words);
    if (stitched) return stitched;
  }
  if (typed === null || !containsWhole(normalizeWords(typed), normalizeWords(quote.words))) {
    return { ok: false, code: "words_absent", detail: "the owner typed that turn, but those words are not in what they typed" };
  }
  return { ok: true, code: "verified", words: quote.words, turn: typed, at: entry.timestamp ?? null, cwd: entry.cwd ?? null, sessionId: quote.sessionId };
}
