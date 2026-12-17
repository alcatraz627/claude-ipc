/**
 * In-memory storage backend.
 *
 * Used by tests for speed, and — equally important — as the SECOND implementation
 * that exercises the StorageBackend contract from day one, so the abstraction is
 * proven by two backends long before the honker variant exists.
 */

import type { Awaiting, BoardPost, Delivery, Grant, Message, OwnerSession, RegistryEntry } from "../models.ts";
import { isPendingDelivery as isPending, type StorageBackend } from "./base.ts";

const delKey = (msgId: string, alias: string): string => `${msgId}\0${alias}`;

export class MemoryBackend implements StorageBackend {
  private messages = new Map<string, Message>();
  private replyNonces = new Set<string>();
  private deliveries = new Map<string, Delivery>();
  private awaiting = new Map<string, Awaiting>();
  private registry: RegistryEntry[] = [];
  private grants: Grant[] = [];
  private ownerSessions: OwnerSession[] = [];
  // P3b cursor state. The floor makes a restarted (= rebuilt) backend mint seqs
  // above anything the old life handed out, so a watcher's cursor never rewinds.
  private seqCounter: number;
  private addrSeq = new Map<string, number>();

  constructor(seqFloor = Math.floor(Date.now() / 1000)) {
    this.seqCounter = seqFloor;
  }

  private bumpSeq(addr: string): void {
    this.addrSeq.set(addr, ++this.seqCounter);
  }

  lastEventSeq(addresses: string[]): number {
    return addresses.reduce((max, a) => Math.max(max, this.addrSeq.get(a) ?? 0), 0);
  }

  append(m: Message): void {
    if (!this.messages.has(m.id)) this.messages.set(m.id, { ...m });
  }

  claimReplyNonce(nonce: string): boolean {
    if (this.replyNonces.has(nonce)) return false;
    this.replyNonces.add(nonce);
    return true;
  }

  get(id: string): Message | null {
    const m = this.messages.get(id);
    return m ? { ...m } : null;
  }

  enqueue(msgId: string, alias: string): void {
    const k = delKey(msgId, alias);
    if (this.deliveries.has(k)) return;
    const ts = this.messages.get(msgId)?.ts ?? 0;
    this.deliveries.set(k, { msgId, toAlias: alias, via: null, state: "queued", ts });
    this.bumpSeq(alias);
  }

  pending(alias: string, opts?: { consume?: boolean }): Message[] {
    const out: Message[] = [];
    let consumed = false;
    for (const d of this.deliveries.values()) {
      if (d.toAlias !== alias || !isPending(d.state)) continue;
      const m = this.messages.get(d.msgId);
      if (m) out.push({ ...m });
      if (opts?.consume) {
        d.state = "consumed";
        consumed = true;
      }
    }
    if (consumed) this.bumpSeq(alias);
    return out.sort((a, b) => a.ts - b.ts);
  }

  deliveryStates(alias: string): Map<string, Delivery["state"]> {
    const out = new Map<string, Delivery["state"]>();
    for (const d of this.deliveries.values()) {
      if (d.toAlias === alias && isPending(d.state)) out.set(d.msgId, d.state);
    }
    return out;
  }

  markDelivered(msgId: string, alias: string, via: Delivery["via"]): void {
    const d = this.deliveries.get(delKey(msgId, alias));
    if (d && d.state === "queued") {
      d.state = "delivered";
      d.via = via;
    }
  }

  markConsumed(msgId: string, alias: string): void {
    const d = this.deliveries.get(delKey(msgId, alias));
    if (!d) return;
    if (isPending(d.state)) this.bumpSeq(alias); // only leaving the pending set is an event
    d.state = "consumed";
  }

  markSurfaced(msgId: string, alias: string): void {
    const d = this.deliveries.get(delKey(msgId, alias));
    if (d && (d.state === "queued" || d.state === "delivered")) d.state = "surfaced";
  }

  queued(alias: string): Message[] {
    const messages: Message[] = [];
    for (const d of this.deliveries.values()) {
      if (d.toAlias === alias && d.state === "queued") {
        const message = this.get(d.msgId);
        if (message) messages.push(message);
      }
    }
    return messages.sort((a, b) => a.ts - b.ts);
  }

  withDeliveryTransaction<T>(selectAndClaim: () => T): T {
    return selectAndClaim();
  }

  claimForDelivery(alias: string, via: Delivery["via"]): Message[] {
    const out: Message[] = [];
    for (const d of this.deliveries.values()) {
      if (d.toAlias !== alias || d.state !== "queued") continue;
      d.state = "delivered";
      d.via = via;
      const m = this.messages.get(d.msgId);
      if (m) out.push({ ...m });
    }
    return out.sort((a, b) => a.ts - b.ts);
  }

  setConsent(msgId: string, alias: string, accepted: boolean): void {
    const d = this.deliveries.get(delKey(msgId, alias));
    if (!d) return;
    if (isPending(d.state)) this.bumpSeq(alias);
    d.state = accepted ? "accepted" : "declined";
  }

  deliveriesFor(msgId: string): Delivery[] {
    return [...this.deliveries.values()].filter((d) => d.msgId === msgId).map((d) => ({ ...d }));
  }

  projectAddresses(): string[] {
    const out = new Set<string>();
    for (const d of this.deliveries.values()) {
      if (d.toAlias.startsWith("proj:") && isPending(d.state)) out.add(d.toAlias);
    }
    return [...out];
  }

  pendingAddresses(): string[] {
    const out = new Set<string>();
    for (const d of this.deliveries.values()) if (isPending(d.state)) out.add(d.toAlias);
    return [...out];
  }

  openAwaiting(originId: string, expiresAt: number | null, replyByS: number | null = null, nudgeFrom = 0): void {
    this.awaiting.set(originId, {
      originId,
      expiresAt,
      closed: false,
      closedReason: null,
      replyByS,
      nudgedStage: 0,
      nudgeFrom,
    });
  }

  markNudged(originId: string, stage: 1 | 2): void {
    const a = this.awaiting.get(originId);
    if (a && a.nudgedStage < stage) a.nudgedStage = stage; // only ever forward
  }

  deferNudge(originId: string, from: number): void {
    const a = this.awaiting.get(originId);
    if (a) {
      a.nudgeFrom = from;
      a.nudgedStage = 0;
    }
  }

  private claims = new Map<string, string>();
  private passes = new Set<string>();
  private supersededByMap = new Map<string, string>();

  markSuperseded(supersededId: string, bySupersedingId: string): void {
    this.supersededByMap.set(supersededId, bySupersedingId);
  }

  supersededBy(msgId: string): string | null {
    return this.supersededByMap.get(msgId) ?? null;
  }

  claimProject(msgId: string, alias: string): boolean {
    if (this.claims.has(msgId)) return false; // somebody already has it
    this.claims.set(msgId, alias);
    return true;
  }

  releaseClaim(msgId: string): void {
    this.claims.delete(msgId);
  }

  projectClaim(msgId: string): string | null {
    return this.claims.get(msgId) ?? null;
  }

  passProject(msgId: string, sessionId: string): void {
    this.passes.add(`${msgId}\0${sessionId}`);
  }

  hasPassedProject(msgId: string, sessionId: string): boolean {
    return this.passes.has(`${msgId}\0${sessionId}`);
  }

  getAwaiting(originId: string): Awaiting | null {
    const a = this.awaiting.get(originId);
    return a ? { ...a } : null;
  }

  closeAwaiting(originId: string, reason: Awaiting["closedReason"]): void {
    const a = this.awaiting.get(originId);
    if (a && !a.closed) {
      a.closed = true;
      a.closedReason = reason;
    }
  }

  isAwaitingOpen(originId: string): boolean {
    const a = this.awaiting.get(originId);
    return a ? !a.closed : false;
  }

  awaitingPastTtl(now: number): Awaiting[] {
    return [...this.awaiting.values()]
      .filter((a) => !a.closed && a.expiresAt !== null && a.expiresAt <= now)
      .map((a) => ({ ...a }));
  }

  openAwaitings(): Awaiting[] {
    return [...this.awaiting.values()].filter((a) => !a.closed).map((a) => ({ ...a }));
  }

  originOf(corrId: string): Message | null {
    const m = this.get(corrId);
    // A query/request opens a correlation, and so does an inform that asked a peer a
    // question (it was given an awaiting row at send). A response never does.
    if (!m) return null;
    if (m.kind === "query" || m.kind === "request") return m;
    return m.kind === "inform" && this.awaiting.has(corrId) ? m : null;
  }

  private bindings = new Map<string, string[]>();

  sessionTokens(sessionId: string): string[] {
    return [...(this.bindings.get(sessionId) ?? [])];
  }

  saveRegistry(entries: RegistryEntry[], bindings?: ReadonlyMap<string, string[]>): void {
    for (const [sid, tokens] of bindings ?? []) this.bindings.set(sid, [...tokens]);
    this.registry = entries.map((e) => ({ ...e, caps: [...e.caps] }));
  }

  saveGrants(grants: Grant[]): void {
    this.grants = grants.map((g) => ({ ...g }));
  }

  loadGrants(): Grant[] {
    return this.grants.map((g) => ({ ...g }));
  }

  saveOwnerSessions(sessions: OwnerSession[]): void {
    this.ownerSessions = sessions.map((o) => ({ ...o }));
  }

  loadOwnerSessions(): OwnerSession[] {
    return this.ownerSessions.map((o) => ({ ...o }));
  }

  loadRegistry(): RegistryEntry[] {
    return this.registry.map((e) => ({ ...e, caps: [...e.caps] }));
  }

  private boardPosts: BoardPost[] = []; // oldest first, so a tie in `ts` reads newest-last
  private boardTopicSet = new Set<string>();

  boardPut(post: BoardPost): { replaced: string | null; topicExisted: boolean } {
    const topicExisted = this.boardTopicSet.has(post.topic);
    let replaced: string | null = null;
    if (post.kind === "status") {
      const at = this.boardPosts.findIndex((p) => p.kind === "status" && p.sessionId === post.sessionId && p.topic === post.topic);
      if (at >= 0) replaced = this.boardPosts.splice(at, 1)[0]!.id;
    }
    this.boardPosts.push({ ...post });
    this.boardTopicSet.add(post.topic);
    return { replaced, topicExisted };
  }

  boardRead(now: number, topic?: string): BoardPost[] {
    return this.boardPosts
      .filter((p) => p.expiresAt > now && (topic === undefined || p.topic === topic))
      .reverse()
      .sort((a, b) => b.ts - a.ts)
      .map((p) => ({ ...p }));
  }

  boardGet(id: string, now: number): BoardPost | null {
    const p = this.boardPosts.find((x) => x.id === id && x.expiresAt > now);
    return p ? { ...p } : null;
  }

  boardDrop(id: string): boolean {
    const at = this.boardPosts.findIndex((p) => p.id === id);
    if (at < 0) return false;
    this.boardPosts.splice(at, 1);
    return true;
  }

  boardTopics(now: number): { topic: string; live: number; lastTs: number | null }[] {
    return [...this.boardTopicSet].sort().map((topic) => {
      const live = this.boardPosts.filter((p) => p.topic === topic && p.expiresAt > now);
      return { topic, live: live.length, lastTs: live.reduce<number | null>((m, p) => (m === null || p.ts > m ? p.ts : m), null) };
    });
  }

  boardTopicKnown(topic: string): boolean {
    return this.boardTopicSet.has(topic);
  }

  boardPurge(now: number): number {
    const before = this.boardPosts.length;
    this.boardPosts = this.boardPosts.filter((p) => p.expiresAt > now);
    return before - this.boardPosts.length;
  }

  history(q: { peer?: string; since?: number; conversationId?: string }): Message[] {
    let ms = [...this.messages.values()];
    if (q.peer !== undefined) ms = ms.filter((m) => m.fromAlias === q.peer || m.toAlias === q.peer);
    if (q.since !== undefined) ms = ms.filter((m) => m.ts >= (q.since as number));
    if (q.conversationId !== undefined) ms = ms.filter((m) => m.conversationId === q.conversationId);
    return ms.sort((a, b) => a.ts - b.ts).map((m) => ({ ...m }));
  }

  replayInflight(): { deliveries: Delivery[]; awaiting: Awaiting[] } {
    return {
      deliveries: [...this.deliveries.values()].filter((d) => isPending(d.state)).map((d) => ({ ...d })),
      awaiting: [...this.awaiting.values()].filter((a) => !a.closed).map((a) => ({ ...a })),
    };
  }

  purge(olderThanTs: number): number {
    const purgeable: string[] = [];
    for (const m of this.messages.values()) {
      if (m.ts >= olderThanTs) continue;
      const stillPending = [...this.deliveries.values()].some((d) => d.msgId === m.id && isPending(d.state));
      if (stillPending) continue;
      const aw = this.awaiting.get(m.id);
      if (aw && !aw.closed) continue;
      purgeable.push(m.id);
    }
    for (const id of purgeable) {
      this.messages.delete(id);
      this.awaiting.delete(id);
      for (const [k, d] of this.deliveries) if (d.msgId === id) this.deliveries.delete(k);
    }
    return purgeable.length;
  }

  tombstoneStale(olderThanTs: number): number {
    // Message-age only; says nothing about the recipient. Retire a message still
    // pending past the window so it leaves the inbox and the next purge deletes it.
    let n = 0;
    const bumped = new Set<string>();
    for (const d of this.deliveries.values()) {
      if (isPending(d.state) && d.ts < olderThanTs) {
        d.state = "consumed";
        bumped.add(d.toAlias);
        n++;
      }
    }
    for (const a of bumped) this.bumpSeq(a);
    return n;
  }

  close(): void {
    // nothing to release
  }
}
