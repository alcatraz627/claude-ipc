/**
 * Who is waiting on an answer from this session.
 *
 * A session owes a reply to a peer that asked it something, not to a program announcing
 * a result (the decision-page server saying "page X answered"). It also owes one when a
 * peer phrased a real question as an inform. The turn-end gate, the `owed` verb and the
 * boot digest all ask here. Machines carry the `svc:` session id of `register --service`.
 */

import { USER_SENTINEL } from "./authority.ts";

/** The slice of a message the owed rules read. */
export interface OwedCandidate {
  kind: string;
  fromAlias: string;
  body: string;
  contextPtr?: { sessionId?: string; expectReply?: boolean; wake?: boolean } | null;
}

// Senders that announce state rather than ask for work, for the case where a message
// arrives without a context pointer. "ipc" is the broker's own nudges and notices.
const MACHINE_ALIASES = new Set(["ipc", "dp-server"]);

/** True when the sender is a service or the broker, never a session someone is waiting on. */
export function isMachineSender(m: Pick<OwedCandidate, "fromAlias" | "contextPtr">): boolean {
  if (m.fromAlias === USER_SENTINEL) return false;
  if (MACHINE_ALIASES.has(m.fromAlias)) return true;
  return m.contextPtr?.sessionId?.startsWith("svc:") === true;
}

const NO_REPLY_WORDS = /\b(no reply (is )?(needed|expected|required)|no response (is )?(needed|expected|required)|fyi only)\b/i;

/**
 * True when an inform asks something. Code, inline code and links are ignored so a
 * "?" inside a regex, a shell test or a URL query string does not count, and an explicit
 * "no reply needed" wins over a stray question mark.
 */
export function holdsQuestion(body: string): boolean {
  if (NO_REPLY_WORDS.test(body)) return false;
  return /\?(\s|$)/.test(proseOf(body));
}

/** The body with code, inline code and links blanked out, so only the author's own words remain. */
function proseOf(body: string): string {
  return body
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`]*`/g, " ")
    .replace(/https?:\/\/\S+/g, " ");
}

// Phrases that ask the reader for something without a question mark. Deliberately narrow:
// this only drives a warning to the sender, never an obligation, so a miss is cheap and a
// false hit is a nag.
const ASK_PHRASES =
  /\b(please (confirm|let me know|reply|respond|advise|answer|tell me|check|review)|let me know|can you|could you|would you|do you (know|want|have)|any (update|thoughts)|waiting (on|for) (you|your)|your (call|decision|thoughts|go-ahead)|need (you to|your (answer|input|ok|approval|confirmation)))\b/i;

/**
 * True when an inform reads like it wants an answer but holds no question mark, so
 * nothing records it as owed. The sender gets a warning, never a silent conversion.
 * A "?" is not tested here: those informs are already owed (see holdsQuestion).
 */
export function holdsAskPhrase(body: string): boolean {
  if (NO_REPLY_WORDS.test(body)) return false;
  return ASK_PHRASES.test(proseOf(body));
}

/** True when the sender sent an inform with --expect-reply, so an answer is owed whatever the wording. */
export function expectsReply(m: Pick<OwedCandidate, "kind" | "contextPtr">): boolean {
  return m.kind === "inform" && m.contextPtr?.expectReply === true;
}

/**
 * Does this message leave the recipient owing an answer?
 *
 * A query or request does, unless a machine sent it. An inform does when it holds a
 * question, or when its sender asked for a reply with --expect-reply. Responses and the
 * rest never do.
 */
export function owesReply(m: OwedCandidate): boolean {
  if (isMachineSender(m)) return false;
  if (m.kind === "query" || m.kind === "request") return true;
  return m.kind === "inform" && m.contextPtr?.wake !== true && (expectsReply(m) || holdsQuestion(m.body));
}
