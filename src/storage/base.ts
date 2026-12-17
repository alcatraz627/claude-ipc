/**
 * The durability contract every storage substrate implements. Backend-agnostic:
 * swap backends without touching tool/hook/wire code. Messages are immutable;
 * mutable state lives in the delivery and awaiting records.
 */

import type { Awaiting, BoardPost, Delivery, Grant, Message, OwnerSession, RegistryEntry } from "../models.ts";

export interface StorageBackend {
  // messages — immutable facts
  append(m: Message): void; // idempotent on id
  /** Inside the reply delivery transaction, claim a nonce once across owner answers. */
  claimReplyNonce(nonce: string): boolean;
  get(id: string): Message | null;

  // per-recipient delivery + consent
  enqueue(msgId: string, alias: string): void;
  pending(alias: string, opts?: { consume?: boolean }): Message[];
  /** Delivery state of every still-pending message in this box, by message id (read-only). */
  deliveryStates(alias: string): Map<string, Delivery["state"]>;
  markDelivered(msgId: string, alias: string, via: Delivery["via"]): void;
  markConsumed(msgId: string, alias: string): void;
  /** Defer without losing: seen-and-deferred, still pending. No-op unless queued/delivered. */
  markSurfaced(msgId: string, alias: string): void;
  queued(alias: string): Iterable<Message>;
  withDeliveryTransaction<T>(selectAndClaim: () => T): T;
  /** Atomically take this alias's freshly-queued messages, marking them delivered. */
  claimForDelivery(alias: string, via: Delivery["via"]): Message[];
  setConsent(msgId: string, alias: string, accepted: boolean): void;
  deliveriesFor(msgId: string): Delivery[];
  /** Every `proj:` address that still has pending mail — the live project-mailbox set. */
  projectAddresses(): string[];
  /** Every address (session or project) that still has pending mail. */
  pendingAddresses(): string[];

  /**
   * Newest inbox-event seq across these addresses; 0 = nothing ever happened.
   * Minted from one global counter on pending-set membership changes only, so a
   * net-zero window still moves the cursor; persisted + floored to the boot
   * clock so a restart can only jump it forward, never rewind a watcher.
   */
  lastEventSeq(addresses: string[]): number;

  // sender's outstanding query/request
  openAwaiting(originId: string, expiresAt: number | null, replyByS?: number | null, nudgeFrom?: number): void; // expiresAt null = no deadline
  closeAwaiting(originId: string, reason: Awaiting["closedReason"]): void;
  markNudged(originId: string, stage: 1 | 2): void;
  /** Push the recipient's nudge clock out (they snoozed, or acked with a partial). */
  deferNudge(originId: string, from: number): void;

  // Project mail is addressed to a directory, not a person, so consent cannot live on
  // the single delivery row the way it does for a direct message. These carry the
  // per-member state that row could never hold.

  /** Take exclusive ownership of a project ask. False when somebody already has it. */
  claimProject(msgId: string, alias: string): boolean;
  /** Drop a claim so the ask can be taken again — used when the claimer has gone. */
  releaseClaim(msgId: string): void;
  /** Who owns this project ask, if anyone. */
  projectClaim(msgId: string): string | null;
  /** "Not me" — this member steps back without settling the ask for anyone else. */
  passProject(msgId: string, sessionId: string): void;
  hasPassedProject(msgId: string, sessionId: string): boolean;
  /** Record that a later message supersedes an earlier one (D2 — mail order is not
   *  truth order). Advisory: it changes triage display, never delivery. */
  markSuperseded(supersededId: string, bySupersedingId: string): void;
  /** The message that superseded this one, or null. */
  supersededBy(msgId: string): string | null;
  isAwaitingOpen(originId: string): boolean;
  getAwaiting(originId: string): Awaiting | null;
  awaitingPastTtl(now: number): Awaiting[]; // only records with a deadline that has passed
  openAwaitings(): Awaiting[]; // every still-open ask, for the ghost sweep to inspect its recipient
  originOf(corrId: string): Message | null;

  // registry warm-restart snapshot
  sessionTokens(sessionId: string): string[];
  saveRegistry(entries: RegistryEntry[], bindings?: ReadonlyMap<string, string[]>): void;
  loadRegistry(): RegistryEntry[];

  // The owner's grants, kept apart from the roster so pruning or releasing a row never drops one.
  saveGrants(grants: Grant[]): void;
  loadGrants(): Grant[];

  // The owner sessions opened with the login password, by token hash, so frontdesk's survives a restart.
  saveOwnerSessions(sessions: OwnerSession[]): void;
  loadOwnerSessions(): OwnerSession[];

  // The shared board. Posts are not mail: nobody is addressed, nothing is consumed by reading.

  /**
   * Add a post. A status replaces the same session's earlier status on the same topic, in
   * one step, and says which post it replaced. Also says whether the topic was posted to
   * before, since a topic stays known after its posts are gone.
   */
  boardPut(post: BoardPost): { replaced: string | null; topicExisted: boolean };
  /** Posts that have not expired at `now`, newest first. Read-only. */
  boardRead(now: number, topic?: string): BoardPost[];
  /** One unexpired post, or null. */
  boardGet(id: string, now: number): BoardPost | null;
  boardDrop(id: string): boolean;
  /** Every topic ever posted to, with how many of its posts are still live. */
  boardTopics(now: number): { topic: string; live: number; lastTs: number | null }[];
  boardTopicKnown(topic: string): boolean;
  /** Delete posts that expired at or before `now`. Returns how many went. */
  boardPurge(now: number): number;

  // audit
  history(q: { peer?: string; since?: number; conversationId?: string }): Message[];

  // lifecycle — rebuild the broker's working set after a restart
  replayInflight(): { deliveries: Delivery[]; awaiting: Awaiting[] };

  /**
   * Delete messages older than `olderThanTs` that are fully settled — no
   * actionable delivery left and no open awaiting on them — so the log doesn't
   * grow without bound. Returns how many were removed. A still-pending or
   * still-awaited message is kept regardless of age.
   */
  purge(olderThanTs: number): number;
  /** Mark still-pending deliveries enqueued before `olderThanTs` as consumed, so
   *  the message leaves the inbox and a later purge deletes it. Message-age only;
   *  asserts nothing about the recipient. Returns the delivery count tombstoned. */
  tombstoneStale(olderThanTs: number): number;

  close(): void;
}

/** Delivery states that still count as actionable in a recipient's inbox. */
export const PENDING_STATES = ["queued", "delivered", "surfaced"] as const;

export function isPendingDelivery(state: Delivery["state"]): boolean {
  return (PENDING_STATES as readonly string[]).includes(state);
}
