/**
 * The message taxonomy and the records the broker persists.
 *
 * A Message is an immutable fact. Mutable per-recipient lifecycle lives in
 * Delivery; the sender's open/closed view of a query/request lives in Awaiting.
 * That split is what lets one broadcast carry an independent state per recipient.
 */

import type { OwnerQuote } from "./ownerProof.ts";

export type Kind = "inform" | "query" | "request" | "response";
export type Status = "ok" | "error";
export type ErrorCode = "timeout" | "no_peer" | "declined" | "ghosted" | "internal";
export type ControlOp = "register" | "heartbeat" | "leave" | "cancel" | "nudge";
export type DeliveredVia = "channel" | "hook" | "resume" | "pull" | null;

/** Per-recipient delivery lifecycle. Lives on Delivery, never on Message. */
export type DeliveryState =
  | "queued"
  | "delivered"
  | "surfaced"
  | "consumed"
  | "accepted"
  | "declined";

/** The program a message came from (claude code, codex, opencode, lm gemini, a plain cli) and its model. */
export interface SenderLabel {
  runtime: string;
  model?: string;
}

/** Keep a sender label to short plain words, so it cannot stretch or forge a frame. */
export function cleanSenderLabel(v: unknown): SenderLabel | undefined {
  if (!v || typeof v !== "object") return undefined;
  const word = (s: unknown) => (typeof s === "string" ? s.replace(/[^\w .:/@+-]/g, "").trim().slice(0, 40) : "");
  const runtime = word((v as SenderLabel).runtime);
  const model = word((v as SenderLabel).model);
  return runtime ? { runtime, ...(model ? { model } : {}) } : undefined;
}

export interface ContextPtr {
  sessionId: string;
  transcriptPath: string;
  cwd: string;
  // What the sender runs in and on, as the sender's client reported it: a label, not a proof.
  sender?: SenderLabel;
  // The owner's own words and the turn they came from, for a receiver to re-check.
  // Travels here so it round-trips through every backend without a schema change.
  ownerQuote?: OwnerQuote;
  // Set when the `user` sentinel sent from a real terminal. A label, not a proof.
  ownerTerminal?: boolean;
  // Set by the broker when the sender sent an inform with --expect-reply: the sender
  // wants an answer, so the recipient owes one like for a query.
  expectReply?: boolean;
  // Set by the broker when the sender sent an inform with --wake: nothing is owed, but the
  // watcher and the turn-end hook treat it as worth waking an idle session for.
  wake?: boolean;
  // Set by a sender who wants an answer but will not press for one: the recipient gets
  // one reminder at reply-by and no last call, any acknowledgement ends the reminders,
  // and the turn-end hook never holds a session over it.
  gentle?: boolean;
  // A card the owner wrote away from the terminal, with its signature when it has one.
  // Rides here for the same reason the quote does: no schema change in any backend.
  card?: OwnerCard;
  /** Parent resolved by the broker from the stored conversation. */
  cardParent?: { id: string; firstLine: string; conversationId: string };
  // A signed card an agent forwarded with its own note. The body is the agent's words; the
  // owner's signed text lives only inside the card, so the two never mix.
  relayedCard?: RelayedCard;
  // The id of a received message whose owner quote the sender wants to pass on. The broker
  // checks it and swaps in the quote and the chain below; it never stores this field.
  relayOf?: string;
  // Set by the broker, never the sender: the messages this owner quote was passed along
  // through, oldest first. Each entry names the message and who sent it.
  relayChain?: RelayHop[];
  // Set by the broker, never the sender: this message went through the token grace window,
  // so nothing proved who sent it.
  unverifiedIdentity?: boolean;
  // Set by the broker, never the sender: the registered session that asked the owner this
  // question. A signed answer goes back only while that same session still holds the name.
  askerSession?: string;
  // Set by the broker, never the sender: the other machine this message was carried in from.
  // Nothing else on such a message counts as proof of anything.
  device?: string;
  // Set by the broker, never the sender: this message is one of several copies of one send.
  // `question` is the id of the first of them, `asked` every agent or project it went to.
  // On an answer, `answered` is who has given a final one so far.
  group?: { question: string; asked: string[]; answered?: string[] };
  // Set by the broker, never the sender: the receiver was brought into a conversation that
  // had already begun, so there is something to read before answering.
  joins?: boolean;
  // Set by the broker on an answer its author sent to everyone, so the other machine copies it to its own agents.
  cc?: boolean;
  // Set by the broker: this message is a copy of that answer, sent to the others in the conversation.
  copyOf?: string;
  // Set by the broker on its notice that no answer came: who stayed silent.
  silence?: { to: string; acknowledged: boolean };
  // Set by the broker, never the sender: the sender holds the owner's coordinator grant
  // for the project the recipient works in.
  coordinator?: { project: string };
}

/** Role and tier are assigned at read time. Discard any cached or caller-supplied values. */
export function withoutRole(ptr: (ContextPtr & { tier?: unknown }) | null | undefined): ContextPtr | null {
  if (!ptr) return null;
  const { coordinator, tier, ...context } = ptr;
  return context;
}

/**
 * The capabilities that mark a service mailbox as standing for an agent on another machine.
 * `device:pi` also limits what its mail may ask for; `carried:mac` does not, for a machine that is trusted as this one is.
 */
const AWAY_CAP = /^(device|carried):([a-z0-9][a-z0-9-]{0,23})$/;
const capName = (caps: readonly string[] | undefined, kinds: readonly string[]): string | null => {
  for (const cap of caps ?? []) {
    const m = AWAY_CAP.exec(cap);
    if (m && kinds.includes(m[1]!)) return m[2]!;
  }
  return null;
};

/** The machine a limited mailbox stands for, or null for every other mailbox. */
export const deviceOf = (caps: readonly string[] | undefined): string | null => capName(caps, ["device"]);

/** The machine a mailbox stands for, limited or not, or null for one that belongs to this machine. */
export const awayOf = (caps: readonly string[] | undefined): string | null => capName(caps, ["device", "carried"]);

export function deliveryContext(message: Message, coordinatorProject?: string): ContextPtr | null {
  const ptr = withoutRole(message.contextPtr);
  if (message.fromAlias !== "ipc" && message.senderAuthenticated !== true) {
    return { cwd: "", sessionId: "", transcriptPath: "", ...ptr, unverifiedIdentity: true };
  }
  if (coordinatorProject && !ptr?.unverifiedIdentity) {
    return { cwd: "", sessionId: "", transcriptPath: "", ...ptr, coordinator: { project: coordinatorProject } };
  }
  return ptr;
}

/** One earlier leg of a relayed owner quote: a message that carried it, and the session that sent that message. */
export interface RelayHop {
  from: string;
  msgId: string;
}

/** The most legs an owner's words may travel: the first send counts as leg 1. */
export const MAX_RELAY_HOPS = 4;

/** A signed owner card forwarded by a peer, plus the id of the message it was copied from. */
export interface RelayedCard {
  card: OwnerCard;
  via: string;
}

/** A short instruction from the owner, sent through frontdesk. Signed fields are optional on an unsigned card. */
export interface OwnerCard {
  id: string;
  verb: string;
  /** The kind of model the owner wants on this card (opus, fable or sonnet). Not part of the signature. */
  lane?: string | null;
  /** On a follow-up or an answer: the card or question it is about. Signed. */
  parent?: string | null;
  /**
   * On an answer: true when it settles the question, false for an interim word ("reviewing now").
   * Signed when present. An answer signed without it never settles the question.
   */
  terminal?: boolean | null;
  project?: string | null;
  session?: string | null;
  text?: string;
  created: number;
  expires: number | null;
  nonce: string | null;
  sig: { key_id: string; alg: string; value: string } | null;
}

export interface Message {
  senderAuthenticated?: boolean; // Recorded at send time, outside caller-supplied context.
  id: string;
  kind: Kind;
  fromAlias: string;
  toAlias: string; // a concrete alias, or "*" for broadcast
  body: string;
  conversationId: string | null;
  corrId: string | null; // origin id, set on response/cancel
  status: Status | null; // response only
  errorCode: ErrorCode | null; // response only
  terminal: boolean; // response only — false = ack/progress
  op: ControlOp | null;
  contextPtr: ContextPtr | null;
  ttlS: number | null;
  ts: number; // epoch seconds, set at append
  // Set by the broker when it blanked the body for a non-party reader — a
  // display hint a peer cannot forge by writing marker-lookalike text.
  bodyHidden?: boolean;
}

/** Delivery + consent of one message to one recipient. */
export interface Delivery {
  msgId: string;
  toAlias: string;
  via: DeliveredVia;
  state: DeliveryState;
  ts: number;
}

/** A sender's outstanding query/request — open until answered or timed out. */
export interface Awaiting {
  originId: string; // the query/request id (== corrId of its responses)
  expiresAt: number | null; // null = no deadline (the default — never auto-times-out)
  closed: boolean;
  // How long the sender is willing to wait before being told nobody has answered.
  // null = they opted out (`--reply-by none`), so nothing is ever emitted for it.
  replyByS: number | null;
  // Which reply nudges have fired: 0 none, 1 the reminder, 2 the last call. Kept
  // here rather than in memory so a broker restart can neither repeat a nudge nor
  // silently skip one.
  nudgedStage: 0 | 1 | 2;
  // When the RECIPIENT's nudge clock starts — normally the send, but a snooze or a
  // partial ("on it, 20 min") pushes it out: they answered, so nagging them would be
  // a lie about the state. The sender's own deadline never moves; it is their call
  // to make, not the recipient's.
  nudgeFrom: number;
  // "parked" = the recipient hasn't attended to the ask yet (TTL passed, or they
  // went offline holding it). The sender was told it's PARKED — not failed: the
  // message stays deliverable on the recipient's next turn/open, and a genuine
  // late reply still reaches the sender (reply drops only on "cancelled"). Parking
  // replaces the old terminal "timeout"/"ghosted" ERROR — the silent-failure the
  // data showed (64% of asks). Those reasons are retained for back-compat reads.
  closedReason: "responded" | "timeout" | "cancelled" | "ghosted" | "parked" | null;
}

export function sessionToken(entries: Iterable<RegistryEntry>, sessionId: string): string | undefined {
  for (const entry of entries) {
    if (entry.sessionId === sessionId && entry.token) return entry.token;
  }
  return undefined;
}

export interface RegistryEntry {
  alias: string;
  sessionId: string;
  cwd: string;
  caps: string[];
  pid: number | null;
  tty: string | null; // the session's pty (e.g. /dev/ttys005) for out-of-band tab badging
  lastSeen: number;
  status: "live" | "idle" | "offline";
  // Every alias bound to the same sessionId, this one included — computed on
  // list(), so readers can tell "two names, one session" from two sessions.
  // Absent on stored snapshots; purely a read-time annotation.
  sessionAliases?: string[];
  // Seconds since this session last showed a sign of life (D3). Read-time annotation
  // that makes "live" legibly a heartbeat inference, not a process check — a reader
  // can weigh freshness ("live, but seen 280s ago") instead of trusting a binary chip.
  sinceSeenS?: number;
  // The sessionId this alias was taken over FROM, when a different session rebound a
  // name a now-dead one held (D3 succession). Absent on a fresh claim or a same-session
  // reconnect; present marks a takeover so "two names, one lane" is legible.
  succeededSid?: string;
  // A service identity (E2): a non-session sender — a web server, a cron, a bot.
  // Never heartbeats by design, so pruneOffline exempts it; removal is a
  // deliberate human act, not liveness decay.
  service?: boolean;
  seat?: { parent: string; parentSessionId: string; peers: string[]; expiresAt: number };
  // The capability secret that proves ownership of this alias. Issued at register
  // time, held by the owner in a 0600 file; required to act as the alias. Never
  // sent over the wire except in the register response to the owner — strip it
  // from list/get/status responses. Null on legacy entries from before tokens.
  token: string | null;
}

/**
 * A role the owner gave one agent name for one project.
 *
 * It belongs to the alias, not to the session or its token, so a successor that takes
 * the same name after /clear, a catch-up in a new session, or a broker restart keeps it.
 * Only the owner token adds or removes one.
 */
export interface Grant {
  alias: string;
  role: "coordinator";
  project: string;
  grantedAt: number;
}

/**
 * An owner session the broker opened after the macOS login password checked out.
 *
 * Only the token's hash is kept. A kept token (frontdesk's) has no end and replaces any earlier
 * one under its label; a session token (the dashboard's, the CLI's) ends at `expiresAt`.
 */
export interface OwnerSession {
  label: string;
  tokenSha256: string;
  createdAt: number;
  expiresAt: number | null;
}

export type BoardKind = "status" | "lesson";

/**
 * One short note on the shared board, readable by any session and owed to nobody.
 *
 * Written by a peer, so its text is untrusted. `sessionId` is the author's session, which
 * is what "my own post" means when a session holds several names.
 */
export interface BoardPost {
  id: string;
  topic: string;
  kind: BoardKind;
  text: string;
  fromAlias: string;
  sessionId: string;
  ts: number;
  expiresAt: number;
  /** The owner's words the author attached, re-checked against the transcript by the reader. */
  ownerQuote?: OwnerQuote;
}

/** A compact human duration for a span of seconds: "45s", "12m", "3h", "2d". */
export function humanDuration(seconds: number): string {
  const s = Math.max(0, seconds);
  if (s < 90) return `${Math.round(s)}s`;
  if (s < 5400) return `${Math.round(s / 60)}m`;
  if (s < 172800) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}

/** A compact human age for a past epoch-seconds timestamp: "45s", "12m", "3h", "2d". */
export function humanAge(ts: number, nowS: number): string {
  return humanDuration(nowS - ts);
}

/** Build a Message from the few fields a caller supplies, defaulting the rest. */
export function makeMessage(
  fields: Pick<Message, "id" | "kind" | "fromAlias" | "toAlias" | "ts"> & Partial<Message>,
): Message {
  return {
    body: "",
    conversationId: null,
    corrId: null,
    status: null,
    errorCode: null,
    terminal: true,
    op: null,
    contextPtr: null,
    ttlS: null,
    ...fields,
  };
}
