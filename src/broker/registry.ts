/**
 * The live roster of registered peers.
 *
 * Tracks who is reachable under which alias, ages them from live → idle →
 * offline by how recently they were heard from, and snapshots to durable storage
 * on every change so a known alias survives a broker restart (the offline queue
 * still routes to it). Aliases are the addressing unit; a queue is alias-keyed,
 * so re-binding an alias to a new session does not strand its pending messages.
 */

import { createHash, randomBytes } from "node:crypto";
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { config } from "../config.ts";
import { deviceOf, type Grant, type OwnerSession, type RegistryEntry } from "../models.ts";
import { withinProject } from "../projectAddress.ts";
import { isPendingDelivery, type StorageBackend } from "../storage/base.ts";

export interface Liveness {
  idleS: number;
  offlineS: number;
}

export class Registry {
  private entries = new Map<string, RegistryEntry>();
  // Kept apart from the entries on purpose: a row can be pruned, released or re-registered
  // under a new token, and the owner's grant to that name must outlive all three.
  private grantList: Grant[] = [];
  // The owner's sessions, opened only by the login password. Never tied to the `user` row,
  // so registering that name hands out nothing that speaks for the owner.
  private ownerSessions: OwnerSession[] = [];

  constructor(
    private backend: StorageBackend,
    private now: () => number,
    private liveness: Liveness,
  ) {
    this.grantList = backend.loadGrants();
    this.ownerSessions = backend.loadOwnerSessions();
    // Warm-start from the snapshot and let each peer's status fall out of when we
    // last heard from it. Booting everyone as "offline" looks cautious and is the
    // opposite: only a *turn* clears that flag, so every session sitting idle at
    // its prompt — alive, watched, wakeable — stayed permanently dead to us, its
    // senders were told it "went offline", and a broadcast skipped it entirely.
    // We don't know less after a restart than the snapshot says; assert exactly
    // that much and no more.
    let migrated = false;
    for (const e of backend.loadRegistry()) {
      if (e.alias === "user" && e.token) {
        this.entries.set(e.alias, { ...e, token: null });
        migrated = true;
      } else {
        this.entries.set(e.alias, { ...e });
      }
    }
    const bindings = new Map<string, string[]>();
    for (const e of this.entries.values()) {
      if (!e.seat && e.token && !backend.sessionTokens(e.sessionId).length) {
        const candidates = bindings.get(e.sessionId) ?? [];
        if (!candidates.includes(e.token)) candidates.push(e.token);
        bindings.set(e.sessionId, candidates);
      }
    }
    if (migrated || bindings.size) this.snapshot(bindings);
  }

  /**
   * Bind an alias to a session and return its capability token.
   *
   * First registration mints a fresh token. A re-registration by the rightful
   * holder (the presented token matches) keeps the same token, so a reconnecting
   * session that kept its token file stays authorized. Any token-bearing alias
   * whose token is presented wrong (or not at all) is refused — even when it's
   * shown as offline, because warm-started entries after a broker restart are
   * marked offline yet are still owned; reclaiming them tokenlessly was a hijack
   * window. Only a legacy alias with no token (pre-upgrade) is freely claimable.
   * `ok:false` means the alias is owned and you didn't prove ownership.
   */
  register(
    alias: string,
    info: {
      sessionId: string;
      cwd: string;
      caps?: string[];
      pid?: number | null;
      tty?: string | null;
      service?: boolean;
      takeover?: boolean;
    },
    presentedToken?: string,
    predecessorProof?: string,
  ): { ok: boolean; replaced: boolean; token: string | null; previousSessionId?: string; heldLive?: boolean; sessionTokenRequired?: boolean } {
    const prev = this.entries.get(alias);
    if (prev?.token && prev.sessionId !== info.sessionId && presentedToken !== prev.token) {
      const approved = info.takeover && (predecessorProof === prev.token || this.isOwnerToken(predecessorProof));
      if (!approved) return { ok: false, replaced: false, token: null };
    }
    // Holding the token proves little: every process of this user can read the file.
    // So a different session may not walk off with a name while the session using it is
    // still running. Both would poll one mailbox and bounce each other's mail as self_send.
    // The same process is exempt, because that is /clear handing the name to its successor.
    if (
      prev &&
      !prev.service &&
      !info.takeover &&
      prev.sessionId !== info.sessionId &&
      prev.pid !== (info.pid ?? null) &&
      this.statusOf(prev) !== "offline" &&
      this.processAlive(prev.pid)
    ) {
      return { ok: false, replaced: false, token: null, heldLive: true };
    }
    // a service refresh keeps its synthetic svc: sid and never reads as a
    // takeover — re-registering a service is maintenance, not succession, and
    // coupling it to a human session's sid would drag its liveness along (LOW-2)
    // The exception is a session that asks for the name outright: its row then stands for
    // the session, or the desk would never count the agent behind it as running.
    const claimed = prev?.service === true && info.service !== true && info.takeover === true
      && !info.sessionId.startsWith("svc:") && prev.sessionId !== "svc:user" && !deviceOf(prev.caps);
    const svcRefresh = prev?.service === true && !claimed;
    const replaced = !svcRefresh && prev !== undefined && prev.sessionId !== info.sessionId;
    const sessionId = svcRefresh ? prev!.sessionId : info.sessionId;
    const candidates = this.backend.sessionTokens(sessionId);
    if (candidates.length && (!presentedToken || !candidates.includes(presentedToken))) {
      return { ok: false, replaced: false, token: null, sessionTokenRequired: true };
    }
    const token = candidates.length ? presentedToken! : `tok-${crypto.randomUUID()}`;
    // A mailbox that stands for another machine stays one, so registering it again cannot raise its standing.
    const device = deviceOf(prev?.caps);
    this.entries.set(alias, {
      alias,
      sessionId,
      cwd: info.cwd,
      caps: device ? [`device:${device}`, ...(info.caps ?? []).filter((c) => !c.startsWith("device:"))] : (info.caps ?? []),
      pid: info.pid ?? null,
      tty: info.tty ?? prev?.tty ?? null,
      lastSeen: this.now(),
      status: "live",
      // A takeover of a different session's alias is marked, so "two names, one lane"
      // is legible instead of a same-name-two-liveness-states puzzle (D3). A takeover
      // sets it; the successor's own later re-registers CARRY IT FORWARD (else the
      // marker would evaporate on the next heartbeat-register).
      ...(replaced && prev ? { succeededSid: prev.sessionId } : prev?.succeededSid ? { succeededSid: prev.succeededSid } : {}),
      // service is sticky like succession: once a service identity, always one,
      // until a human deliberately removes the row
      ...(info.service === true || svcRefresh ? { service: true } : {}),
      token,
    });
    this.touchSiblings(info.sessionId, alias); // registering IS a liveness signal for the whole session
    this.snapshot(candidates.length === 1 ? undefined : new Map([[sessionId, [token]]]));
    return { ok: true, replaced, token, ...(replaced && prev ? { previousSessionId: prev.sessionId } : {}) };
  }

  /**
   * Bind the owner's `user` row: a service row with no token of its own.
   *
   * The caller has already shown an owner session token. The row only gives the owner a
   * mailbox and a place on the roster; speaking as `user` always takes an owner session.
   */
  registerOwnerRow(info: { cwd: string; caps?: string[] }): void {
    const prev = this.entries.get("user");
    this.entries.set("user", {
      alias: "user",
      sessionId: "svc:user",
      cwd: info.cwd,
      caps: info.caps ?? [],
      pid: null,
      tty: prev?.tty ?? null,
      lastSeen: this.now(),
      status: "live",
      service: true,
      token: null,
    });
    this.snapshot();
  }

  /**
   * Open an owner session and return its token. Only the hash is stored.
   *
   * A kept session has no end and replaces any earlier one under the same label: that is
   * frontdesk's, set up once. Any other session ends after `ttlS` seconds.
   */
  openOwnerSession(label: string, keep: boolean, ttlS: number): string {
    const now = this.now();
    const token = `own-${randomBytes(32).toString("base64url")}`;
    const name = keep ? label : `${label}-${randomBytes(4).toString("hex")}`;
    const live = this.ownerSessions.filter((o) => o.label !== name && (o.expiresAt === null || o.expiresAt > now));
    const sessions = [...live, { label: name, tokenSha256: sha256(token), createdAt: now, expiresAt: keep ? null : now + ttlS }];
    this.backend.saveOwnerSessions(sessions);
    this.ownerSessions = sessions;
    return token;
  }

  /** Is this an open owner session's token? */
  isOwnerToken(token: string | undefined): boolean {
    if (!token) return false;
    const h = sha256(token);
    const now = this.now();
    return this.ownerSessions.some((o) => o.tokenSha256 === h && (o.expiresAt === null || o.expiresAt > now));
  }

  openSeat(parent: RegistryEntry, name: string, peers: string[], ttlS: number) {
    const alias = `${parent.alias}/${name}`;
    const token = `seat-${randomBytes(32).toString("base64url")}`;
    const sessionId = `seat:${crypto.randomUUID()}`;
    const now = this.now();
    const entry: RegistryEntry = {
      alias, token, sessionId, cwd: parent.cwd, caps: [], pid: null, tty: null,
      status: "live", lastSeen: now,
      seat: { parent: parent.alias, parentSessionId: parent.sessionId, peers, expiresAt: now + ttlS },
    };
    const previous = this.entries.get(alias);
    const file = this.seatFile(entry);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, token, { flag: "wx", mode: 0o600 });
    try {
      this.backend.withDeliveryTransaction(() => {
        if (previous) this.retireSeatMail(alias);
        this.backend.saveRegistry([...this.entries.values()].filter(e => e.alias !== alias).concat(entry));
      });
    } catch (error) {
      rmSync(file, { force: true });
      throw error;
    }
    this.entries.set(alias, entry);
    if (previous?.seat) this.discardSeatFile(previous);
    return { alias, tokenFile: file };
  }

  closeSeat(alias: string): void {
    const entry = this.entries.get(alias);
    if (!entry?.seat) return;
    this.backend.withDeliveryTransaction(() => {
      this.retireSeatMail(alias);
      this.backend.saveRegistry([...this.entries.values()].filter(e => e.alias !== alias));
    });
    this.entries.delete(alias);
    this.discardSeatFile(entry);
  }

  retireInactiveSeats(): void {
    for (const entry of this.entries.values()) {
      if (entry.seat && !this.current(entry)) this.closeSeat(entry.alias);
    }
  }

  private seatFile(entry: RegistryEntry): string {
    return resolve(config.tokensDir, "@seats", entry.seat!.parent, encodeURIComponent(entry.sessionId));
  }

  private discardSeatFile(entry: RegistryEntry): void {
    // Revocation is already durable even if the filesystem has become read-only.
    try { rmSync(this.seatFile(entry), { force: true }); } catch {}
  }

  private retireSeatMail(alias: string): void {
    this.backend.pending(alias, { consume: true });
    for (const origin of this.backend.history({ peer: alias })) {
      const ask = this.backend.getAwaiting(origin.id);
      if (!ask || (ask.closed && ask.closedReason !== "parked")) continue;
      if (!ask.closed) this.backend.closeAwaiting(origin.id, "cancelled");
      if (origin.fromAlias !== alias) continue;
      for (const delivery of this.backend.deliveriesFor(origin.id)) {
        if (isPendingDelivery(delivery.state)) this.backend.markConsumed(origin.id, delivery.toAlias);
      }
    }
  }

  private current(e: RegistryEntry): boolean {
    return !e.seat || (e.seat.expiresAt > this.now() &&
      this.entries.get(e.seat.parent)?.sessionId === e.seat.parentSessionId);
  }

  tokenForSession(sessionId: string): string | undefined {
    const tokens = this.backend.sessionTokens(sessionId);
    return tokens.length === 1 ? tokens[0] : undefined;
  }

  /** The capability token registered for an alias, or null if unknown/legacy. */
  tokenOf(alias: string): string | null {
    const e = this.entries.get(alias);
    return e && this.current(e) ? e.token : null;
  }

  get(alias: string): RegistryEntry | null {
    const e = this.entries.get(alias);
    // token is a secret — never hand it back through a read accessor.
    return e && this.current(e) ? { ...e, caps: [...e.caps], status: this.statusOf(e), token: null } : null;
  }

  heartbeat(alias: string): void {
    const e = this.entries.get(alias);
    if (e) {
      e.lastSeen = this.now();
      e.status = "live";
      this.touchSiblings(e.sessionId, alias);
    }
  }

  /**
   * An acting op (send/reply/consent) is proof of life right now — refresh the
   * whole session. An explicitly-LEFT alias stays retired (same sticky rule as
   * touchSiblings): register is the way back, an act must not resurrect it.
   * Polling ops (check/deliver/count/list/await) must NEVER route here — a
   * detached watcher polls forever and would keep a dead session alive.
   */
  touchByAct(alias: string): void {
    const e = this.entries.get(alias);
    if (!e || e.status === "offline") return;
    e.lastSeen = this.now();
    e.status = "live";
    this.touchSiblings(e.sessionId, alias);
  }

  /**
   * A liveness signal through ANY of a session's aliases speaks for all of them.
   *
   * Sessions often hold several names; when only one heartbeated, a live session
   * read `idle` under its new name and `offline` under its old one, and peers
   * acted on the false half. An explicitly-left alias stays retired — that was a
   * statement of intent, not a missed heartbeat.
   */
  private touchSiblings(sessionId: string, except: string): void {
    for (const s of this.entries.values()) {
      if (s.alias === except || s.sessionId !== sessionId) continue;
      if (s.status === "offline") continue; // an explicit leave sticks
      s.lastSeen = this.now();
      s.status = "live";
    }
  }

  leave(alias: string): void {
    const e = this.entries.get(alias);
    if (e) {
      e.status = "offline";
      e.lastSeen = 0; // backdated so the leave survives a broker restart on its own
      this.snapshot();
    }
  }

  /**
   * Give up a name for good, so it stops lingering on the roster.
   *
   * Mail still waiting keeps the row, offline, for the same reason prune keeps it: a
   * mailbox with unread messages is not garbage. Otherwise the row and token go, and
   * the next session to want the name simply gets it. Reports whether the row went.
   */
  release(alias: string): boolean {
    if (this.backend.pending(alias).length > 0) {
      this.leave(alias);
      return false;
    }
    if (!this.entries.delete(alias)) return false;
    try {
      unlinkSync(join(config.tokensDir, encodeURIComponent(alias)));
    } catch {
      // a legacy row has no token file, so there is nothing to remove
    }
    this.snapshot();
    return true;
  }

  /** Give `alias` a role for one project. Granting the same thing twice keeps one record. */
  grant(alias: string, role: Grant["role"], project: string): Grant {
    const g: Grant = { alias, role, project, grantedAt: this.now() };
    this.grantList = [...this.grantList.filter((x) => !(x.alias === alias && x.role === role && x.project === project)), g];
    this.backend.saveGrants(this.grantList);
    return g;
  }

  /** Take a role back, for one project or, with none named, every project. Returns how many went. */
  revoke(alias: string, role: Grant["role"], project?: string): number {
    const keep = this.grantList.filter((x) => !(x.alias === alias && x.role === role && (project === undefined || x.project === project)));
    const removed = this.grantList.length - keep.length;
    if (removed) {
      this.grantList = keep;
      this.backend.saveGrants(this.grantList);
    }
    return removed;
  }

  grants(): Grant[] {
    return this.grantList.map((g) => ({ ...g }));
  }

  /** The coordinator grant `alias` holds over `dir`, if any: a grant for that folder or one above it. */
  coordinatorOver(alias: string, dir: string): Grant | null {
    if (!dir) return null;
    return this.grantList.find((g) => g.alias === alias && g.role === "coordinator" && withinProject(dir, g.project)) ?? null;
  }

  /** Has this alias ever registered? (Distinguishes "known but offline" from "unknown".) */
  has(alias: string): boolean {
    const e = this.entries.get(alias);
    return !!e && this.current(e);
  }

  list(): RegistryEntry[] {
    // Name each entry's sibling aliases, so a reader can tell "two names, one
    // session" apart from two sessions — the confusion that had agents sending
    // IDENTIFY YOURSELF probes and one session messaging itself.
    const bySid = new Map<string, string[]>();
    for (const e of this.entries.values()) {
      if (e.alias === "user") continue;
      const list = bySid.get(e.sessionId) ?? [];
      list.push(e.alias);
      bySid.set(e.sessionId, list);
    }
    return [...this.entries.values()].filter((e) => this.current(e)).map((e) => ({
      ...e,
      caps: [...e.caps],
      status: this.statusOf(e),
      token: null, // never expose tokens in the public roster
      sessionAliases: e.alias === "user" ? ["user"] : [...(bySid.get(e.sessionId) ?? [e.alias])].sort(),
      // Liveness is heartbeat recency, floored by a process check so a long turn
      // cannot read as death. The age travels with it so the reader can judge.
      sinceSeenS: Math.max(0, this.now() - e.lastSeen),
    }));
  }

  /**
   * Drop offline peers last seen before `beforeTs` that have no pending mail.
   *
   * Without this the roster accumulates every session that ever registered —
   * ephemeral sub-agents and headless runs that die without calling `leave`
   * pile up as dead entries. A peer with queued messages is kept (it's a live
   * mailbox awaiting its owner's return). Returns how many were removed.
   *
   * With `dryRun` nothing is changed: the count and `names` are what a real run would drop.
   */
  pruneOffline(beforeTs: number, opts: { dryRun?: boolean; names?: string[] } = {}): number {
    let removed = 0;
    for (const [alias, e] of this.entries) {
      if (e.seat) {
        if (!this.current(e)) {
          removed++;
          opts.names?.push(alias);
          if (!opts.dryRun) this.closeSeat(alias);
        }
        continue;
      }
      // services never heartbeat — looking dead is their normal state, so
      // liveness decay must not eat them (the prune-ate-decision-pages class).
      // The one exit is DELIBERATE: `leave` backdates lastSeen to 0, and a
      // service that explicitly left is removable like anyone else — without
      // this, a service row would be immortal with no removal path at all.
      if (e.service && e.lastSeen !== 0) continue;
      if (this.statusOf(e) !== "offline" || e.lastSeen >= beforeTs) continue;
      if (this.backend.pending(alias).length > 0) continue; // keep live mailboxes
      const aliasFile = join(config.tokensDir, encodeURIComponent(alias));
      if (e.token && existsSync(aliasFile)) {
        const sessionDir = join(config.tokensDir, "@sessions");
        const sessionFile = join(sessionDir, encodeURIComponent("sid-" + e.sessionId));
        const candidates = this.backend.sessionTokens(e.sessionId);
        try {
          const cached = existsSync(sessionFile) && readFileSync(sessionFile, "utf8").trim();
          if ((!cached || !candidates.includes(cached)) && candidates.includes(readFileSync(aliasFile, "utf8").trim())) {
            // Siblings with different legacy tokens must choose their own on reconnect.
            if (candidates.length !== 1) continue;
            if (!opts.dryRun) {
              mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
              copyFileSync(aliasFile, sessionFile, constants.COPYFILE_EXCL);
            }
          }
        } catch {
          continue; // Keep the alias and its credential if the session copy cannot be secured.
        }
      }
      opts.names?.push(alias);
      removed++;
      if (opts.dryRun) continue;
      this.entries.delete(alias);
      try {
        unlinkSync(aliasFile);
      } catch {
        // no token file (legacy/unregistered) — nothing to remove
      }
    }
    if (removed > 0 && !opts.dryRun) this.snapshot();
    return removed;
  }

  liveAliases(exclude?: string): string[] {
    return this.list()
      .filter((e) => e.status !== "offline" && e.alias !== exclude)
      .map((e) => e.alias);
  }

  // An explicit `leave` sticks immediately, and only a `leave` sets status to offline
  // now that the constructor preserves the snapshotted status instead of force-writing
  // "offline" on every warm-start. That decoupling is what makes the sticky check safe:
  // "you told us you're going" is honoured at once, while "we just haven't heard from
  // you yet" is left to decay by age like any live peer.
  /**
   * Is the process behind this entry still running? Signal 0 tests existence
   * without delivering anything; EPERM is existence under another user.
   *
   * Pid reuse is the known weakness, so an alive pid only ever holds a peer at
   * `idle` and never promotes one to `live`.
   */
  /** How long past offlineS a live pid still counts as its own session (6h). */
  private static readonly PROCESS_FLOOR_MAX_S = 6 * 3600;

  private processAlive(pid: number | null | undefined): boolean {
    if (!pid || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "EPERM";
    }
  }

  private statusOf(e: RegistryEntry): RegistryEntry["status"] {
    if (e.status === "offline") return "offline";
    const age = this.now() - e.lastSeen;
    // A silent heartbeat means QUIET, not death, while the process is still up:
    // sessions heartbeat on tool calls, so one long turn outlives offlineS and a
    // working agent used to read "offline" (fleet sweep, 2026-09-04, 5 of 6 wrong).
    // Bounded, because a pid outlives its owner by reuse. The defect being fixed
    // is a session working one long turn, which is hours at most; past the window
    // an alive pid is likelier to be a stranger that inherited the number. One
    // did within a day: tmp-dbff6cdf's pid came back as an Apple system process.
    if (age > this.liveness.offlineS) {
      const withinGrace = age <= Registry.PROCESS_FLOOR_MAX_S;
      return withinGrace && this.processAlive(e.pid) ? "idle" : "offline";
    }
    // A fresh heartbeat is trusted on its own. Demoting it on a dead pid was
    // tried and reverted: it broke warm-start, where a reloaded registry holds a
    // real session whose recorded pid this broker cannot vouch for.
    if (age > this.liveness.idleS) return "idle";
    return "live";
  }

  private snapshot(bindings?: ReadonlyMap<string, string[]>): void {
    this.backend.saveRegistry([...this.entries.values()], bindings);
  }
}

const sha256 = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");
