/**
 * Turns a wire request into an effect on storage + registry, and a response.
 *
 * The broker's whole decision surface: registration, liveness, routing,
 * correlation, consent, inbox pulls. Synchronous end to end — storage is
 * synchronous — so it is trivially testable with an injected clock + id source.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sanitizeAlias } from "../aliasStore.ts";
import { BOARD_DEFAULT_TTL_S, BOARD_MAX_TEXT, BOARD_MAX_TTL_S, BOARD_READ_CAP, normalizeTopic, oneLine } from "../board.ts";
import { ttyForPid } from "../badge.ts";
import { config } from "../config.ts";
import { awayOf, cleanSenderLabel, deliveryContext, deviceOf, makeMessage, MAX_RELAY_HOPS, withoutRole, type ContextPtr, type OwnerCard, type RelayHop, type DeliveredVia, type DeliveryState, type ErrorCode, type Kind, type Message, type Status } from "../models.ts";
import {
  isProjectAddress,
  normalizeProjectPath,
  projectAddress,
  projectPath,
  sameLineage,
  withinProject,
} from "../projectAddress.ts";
import { fitsDelivery, PAGE_ENVELOPE_BYTES, HUB_CONTRACT_VERSION, MAX_FRAME_BYTES, PROTOCOL_VERSION, type Request, type Response } from "../protocol.ts";
import { checkLoginPassword } from "../loginCheck.ts";
import { owesReply } from "../owed.ts";
import { sameSignedCard, verifyOwnerCard } from "../ownerCard.ts";
import type { OwnerQuote } from "../ownerProof.ts";
import { isPendingDelivery, type StorageBackend } from "../storage/base.ts";
import { groupNow } from "./group.ts";
import type { Registry } from "./registry.ts";

const ok = (result: unknown): Response => ({ ok: true, result });
const fail = (code: string, message: string, data?: unknown): Response => ({
  ok: false,
  error: data === undefined ? { code, message } : { code, message, data },
});

const SENDABLE: readonly Kind[] = ["inform", "query", "request"];

/**
 * Put the sender's runtime and model on a message, as its client reported them.
 *
 * It rides beside the context pointer, never inside it, because a claude-ipc seat may send
 * no context pointer at all. A label the client left out stays out.
 */
function withSenderLabel(ptr: ContextPtr | null, given: unknown, sender?: { sessionId?: string; cwd?: string } | null): ContextPtr | null {
  const label = cleanSenderLabel(given);
  if (!label) return ptr;
  return { transcriptPath: "", cwd: sender?.cwd ?? "", ...ptr, sessionId: ptr?.sessionId ?? sender?.sessionId ?? "", sender: label };
}

/**
 * How hard the broker holds senders to their identity token.
 *
 * `tokensRequired` makes the token mandatory: an alias with no token on record cannot
 * send, reply, decline or cancel. `tokenGraceUntil` (epoch seconds) is a short migration
 * window in which such an act still goes through, stamped as unverified identity so the
 * receiver knows nobody proved who sent it. The owner's `user` identity never gets grace.
 */
export interface TrustOptions {
  tokensRequired?: boolean;
  tokenGraceUntil?: number | null;
  /** How the broker checks the owner's login password. The real dscl check unless a test swaps it. */
  checkPassword?: (password: string) => Promise<boolean>;
}

/** How long an owner session from the dashboard or the CLI lasts. Frontdesk's kept session has no end. */
const OWNER_SESSION_TTL_S = 12 * 3600;
/** How much one other machine may put in front of agents here in an hour: messages, answers and board posts together. */
const DEVICE_HOURLY_CAP = 60;

const OWNER_LABEL = /^[a-z0-9][a-z0-9.-]{0,31}$/;

/** How an act passed the identity check: proven by token, or let through by the grace window. */
type ActorCheck = { denied: Response } | { unverified: boolean };

/** A checked message, ready to go: `store` writes it, `tell` wakes whoever should see it. */
interface Prepared {
  store: () => Record<string, unknown>;
  tell: () => void;
}

export class Router {
  constructor(
    private backend: StorageBackend,
    private registry: Registry,
    private now: () => number,
    private newId: () => string,
    private defaultTtlS: number | null = null, // null = queries don't auto-time-out
    private notify: (alias: string) => void = () => {}, // fired when a peer's inbox changes
    private allowlist: Record<string, string[]> = {}, // {target: [allowed senders]}; empty = open
    private strict = false, // require a send's `from` to be registered (closes the forge-before-register window)
    private defaultReplyByS: number | null = null, // how long a sender waits before the ask gets chased; null = never
    private finalGraceS = 600, // ...and how much longer before the sender is released to act
    private trust: TrustOptions = {},
  ) {}

  handle(req: Request): Response {
    // Reject a frame from an incompatible client loudly rather than mis-parsing
    // it silently — a stale compiled CLI talking to a newer broker (or vice
    // versa) gets a clear error instead of confusing behavior.
    if (req.v !== PROTOCOL_VERSION) {
      return fail("bad_version", `broker speaks protocol ${PROTOCOL_VERSION}, client sent ${req.v}`);
    }
    try {
      if (req.token?.startsWith("seat-")) {
        const denied = this.checkSeatScope(req);
        if (denied) return denied;
      }
      // Expiry can fall between sweeps. Retire the seat before anyone reads its asks.
      if (req.op !== "prune") this.registry.retireInactiveSeats();
      switch (req.op) {
        case "seat_open":
        case "seat_close":
          return this.manageSeat(req);
        case "register":
          return this.register(req);
        case "heartbeat":
          return this.heartbeat(req);
        case "leave":
          return this.leave(req);
        case "release":
          return this.release(req);
        case "send":
          return this.send(req);
        case "check":
          return this.check(req);
        case "deliver":
          return this.deliver(req);
        case "reply":
          return this.reply(req);
        case "accept":
          return this.accept(req);
        case "decline":
          return this.decline(req);
        case "snooze":
          return this.snooze(req);
        case "done":
          return this.done(req);
        case "cancel":
          return this.cancel(req);
        case "await":
          return this.awaitReply(req);
        case "history":
          return this.history(req);
        case "conversation":
          return this.conversation(req);
        case "status":
          return this.status(req);
        case "count":
          return this.count(req);
        case "prune":
          return this.prune(req);
        case "list":
          return ok({ peers: this.registry.list() });
        case "projects": {
          const boxes = this.backend.projectAddresses().map((addr) => ({
            address: addr,
            path: projectPath(addr),
            pending: this.backend.pending(addr).length,
          }));
          return ok({ projects: boxes });
        }
        case "orphans":
          return this.orphans(req);
        case "supersede":
          return this.supersede(req);
        case "digest":
          return this.digest(req);
        case "asks":
          return this.asks(req);
        case "grant":
          return this.grant(req);
        case "revoke":
          return this.revoke(req);
        case "grants":
          return ok({ grants: this.registry.grants() });
        case "board_post":
          return this.boardPost(req);
        case "board_read":
          return this.boardRead(req);
        case "board_topics":
          return ok({ topics: this.backend.boardTopics(this.now()) });
        case "board_drop":
          return this.boardDrop(req);
        case "unlock":
          return fail("bad_op", "unlock checks a password and is answered only over the broker socket");
        default:
          return fail("bad_op", `unsupported op: ${req.op}`);
      }
    } catch (e) {
      return fail("internal", e instanceof Error ? e.message : String(e));
    }
  }

  /**
   * Names no session may take.
   *
   * The broker signs its own notices "ipc" — the nudges, the parked notices, the "no
   * reply yet, you may act without them". A peer holding that name could mint any of
   * those, and a recipient has no way to tell the difference. "*" is the broadcast
   * address and belongs to nobody either.
   */
  private static readonly RESERVED = new Set(["ipc", "*"]);

  private manageSeat(req: Request): Response {
    const { parent, name, peers = [], ttlS = 4 * 3600 } = req.args;
    if (typeof parent !== "string" || typeof name !== "string" || !name || sanitizeAlias(name) !== name) {
      return fail("bad_args", "seat needs a parent and a lowercase seat name");
    }
    const entry = this.registry.get(parent);
    if (!entry || entry.seat || entry.service || !req.token || this.registry.tokenOf(parent) !== req.token) {
      return fail("unauthorized", "only the registered parent session can manage its seats");
    }
    const alias = `${parent}/${name}`;
    if (req.op === "seat_close") {
      if (!this.registry.has(alias)) return fail("no_peer", `no active seat named ${alias}`);
      this.registry.closeSeat(alias);
      return ok({ closed: alias });
    }
    if (this.registry.has(alias)) return fail("alias_taken", `${alias} is already open`);
    if (typeof ttlS !== "number" || !Number.isSafeInteger(ttlS + this.now()) || ttlS <= 0 ||
        !Array.isArray(peers) || !peers.every(p => typeof p === "string" && !!p && this.registry.has(p))) {
      return fail("bad_args", "seat open needs a positive TTL and registered peer names");
    }
    return ok(this.registry.openSeat(entry, name, peers, ttlS));
  }

  private checkSeatScope(req: Request): Response | null {
    const a = req.args;
    const alias = req.op === "send" ? a.from : a.alias;
    const entry = typeof alias === "string" ? this.registry.get(alias) : null;
    if (!entry?.seat || this.registry.tokenOf(entry.alias) !== req.token) {
      return fail("unauthorized", "the seat token does not authorize this identity");
    }
    if (req.op === "check" && !a.project && a.consume === true) return null;
    if (req.op !== "send" || (a.kind !== "inform" && a.kind !== "query") || a.contextPtr != null) {
      return fail("unauthorized", "a seat can send an inform or query as itself and consume its own inbox");
    }
    const { parent, peers, parentSessionId } = entry.seat;
    if (a.to !== parent && !peers.includes(a.to as string)) return fail("not_allowed", "recipient is outside this seat's peers");
    if (a.to !== parent && this.registry.get(a.to as string)?.sessionId === parentSessionId) {
      return fail("self_send", "this peer is another name for the parent session");
    }
    return null;
  }

  private register(req: Request): Response {
    const a = req.args as {
      alias?: string;
      sessionId?: string;
      cwd?: string;
      caps?: string[];
      pid?: number;
      tty?: string;
      service?: boolean;
      takeover?: boolean;
      predecessorProof?: string;
    };
    if (!a.alias || !a.sessionId) return fail("bad_args", "register needs alias + sessionId");
    if (Router.RESERVED.has(a.alias)) {
      return fail("bad_args", `"${a.alias}" is reserved — the broker speaks under that name. Pick another.`);
    }
    // "user" is the human owner's sentinel: a message from it means a PERSON typed
    // it, so no session may wear it as its own name. It is claimable only as a
    // service identity, and only by a caller holding an owner session, which the
    // login password opens. The row itself carries no token: being first to
    // register the name gives nothing that speaks for the owner.
    if (a.alias === "user") {
      if (a.service !== true) {
        return fail(
          "bad_args",
          `"user" is the human owner's sentinel — a session can't register it as its alias. ` +
            `The owner claims it once, deliberately: claude-ipc register user --service`,
        );
      }
      if (!this.isOwnerToken(req)) {
        return fail("unauthorized", `"user" is the owner's name; registering it takes an owner session, opened with the login password`);
      }
      this.registry.registerOwnerRow({ cwd: a.cwd ?? "", caps: a.caps });
      return ok({ alias: "user", registered: true, replaced: false });
    }
    if (a.sessionId.startsWith("seat:")) return fail("bad_args", "seat session IDs are broker-issued");
    if (a.sessionId === "svc:user") return fail("bad_args", "the owner service has a dedicated session");
    // An alias is interpolated raw into every rendered ⟨…⟩ frame; neutralization
    // covers brackets but not control chars — a newline would forge a whole extra
    // line in a peer's context. Reject anything the slug wouldn't preserve, at this
    // boundary (every entry point — CLI, MCP, hooks — passes through here).
    if (sanitizeAlias(a.alias) !== a.alias) {
      const safe = sanitizeAlias(a.alias);
      return fail(
        "bad_args",
        `"${a.alias.replace(/[\n\r\t]/g, "·")}" isn't a safe alias — use lowercase letters, digits, dots, and dashes` +
          (safe ? ` (e.g. "${safe}")` : "") + ".",
      );
    }
    const tty = a.tty ?? (a.pid ? ttyForPid(a.pid) : null);
    const result = this.registry.register(
      a.alias,
      {
        sessionId: a.sessionId,
        cwd: a.cwd ?? "",
        caps: a.caps,
        pid: a.pid ?? null,
        tty,
        service: a.service === true,
        takeover: a.takeover === true,
      },
      req.token,
      typeof a.predecessorProof === "string" ? a.predecessorProof : undefined,
    );
    if (!result.ok) {
      if (result.sessionTokenRequired) return fail("unauthorized", "registering this session requires its original session token");
      return fail(
        "alias_taken",
        result.heldLive
          ? `${a.alias} belongs to another session that is still running. Pick another name, or take it on purpose: claude-ipc register ${a.alias} --takeover`
          : `${a.alias} is live and owned by another session`,
      );
    }
    // The token goes back ONLY here, to the owner who just registered.
    return ok({
      alias: a.alias,
      registered: true,
      replaced: result.replaced,
      token: result.token,
      ...(result.previousSessionId ? { previousSessionId: result.previousSessionId } : {}),
    });
  }

  /**
   * Gate an op that acts as `alias`: the caller must present its capability token.
   * Returns a fail Response to short-circuit, or null when the op may proceed.
   * An alias with no registered token (never registered, or a legacy pre-token
   * entry) is unprotected — you can't impersonate an identity nobody claimed.
   */
  private requireOwner(req: Request, alias: string): Response | null {
    if (alias === "user") return this.isOwnerToken(req) ? null : fail("unauthorized", "only an owner session can act as user");
    const tok = this.registry.tokenOf(alias);
    if (alias.includes("/") && !isProjectAddress(alias) && (!tok || tok !== req.token)) return fail("unauthorized", "a seat needs its active token");
    if (tok && req.token !== tok) return fail("unauthorized", `not authorized to act as ${alias}`);
    return null;
  }

  /**
   * Gate an act that puts words in front of someone under `alias`: send, reply, decline, cancel.
   *
   * With tokens required, an alias with no token on record is refused, except inside the
   * grace window, where the act goes through marked unverified. The owner's `user` name
   * is refused without its token whatever the settings: nobody speaks as the owner by default.
   */
  private checkActor(req: Request, alias: string, verb: string): ActorCheck {
    if (alias === "user") {
      return this.isOwnerToken(req)
        ? { unverified: false }
        : { denied: fail("unauthorized", `"user" is the owner's identity and needs an owner session, so nothing was ${verb}.`) };
    }
    const tok = this.registry.tokenOf(alias);
    if (alias.includes("/") && (!tok || tok !== req.token)) return { denied: fail("unauthorized", "a seat needs its active token") };
    if (tok) return req.token === tok ? { unverified: false } : { denied: fail("unauthorized", `not authorized to act as ${alias}`) };
    if (!this.trust.tokensRequired) return { unverified: true };
    const grace = this.trust.tokenGraceUntil;
    if (grace != null && this.now() < grace) return { unverified: true };
    return {
      denied: fail(
        "unauthorized",
        `${alias} has no identity token on record, so nothing was ${verb}. A session gets one when it registers: claude-ipc register ${alias}`,
      ),
    };
  }

  /** Does the request carry an owner session's token, one the login password opened? */
  private isOwnerToken(req: Request): boolean {
    return this.registry.isOwnerToken(req.token);
  }

  /**
   * Open an owner session when the macOS login password checks out.
   *
   * The broker runs the check itself, so no client decides for itself that it is the owner.
   * `keep` is for frontdesk's one-time setup: that session has no end and replaces the
   * previous one under its label. Every other session ends after twelve hours, or sooner if
   * the caller asks (the CLI asks for two minutes). The password
   * is never stored or logged, and the token goes back only in this reply.
   */
  async unlockOwner(req: Request): Promise<Response> {
    if (req.v !== PROTOCOL_VERSION) return fail("bad_version", "incompatible protocol version");
    if (req.token?.startsWith("seat-")) return fail("unauthorized", "a seat cannot unlock an owner session");
    const a = (req.args ?? {}) as { password?: unknown; label?: unknown; keep?: unknown; ttlS?: unknown };
    const label = typeof a.label === "string" && a.label ? a.label : "owner";
    if (!OWNER_LABEL.test(label)) return fail("bad_args", "the label is lowercase letters, digits, dots and dashes");
    if (typeof a.password !== "string" || !a.password) return fail("bad_args", "unlock needs the login password");
    const check = this.trust.checkPassword ?? ((p: string) => checkLoginPassword(p));
    let good = false;
    try {
      good = await check(a.password);
    } catch {
      good = false;
    }
    if (!good) return fail("unauthorized", "that is not the login password");
    const keep = a.keep === true;
    const ttl = typeof a.ttlS === "number" && a.ttlS > 0 ? Math.min(a.ttlS, OWNER_SESSION_TTL_S) : OWNER_SESSION_TTL_S;
    const token = this.registry.openOwnerSession(label, keep, ttl);
    return ok({ token, label, kept: keep });
  }

  /** Refuse anyone but the holder of the owner's own token. */
  private requireOwnerToken(req: Request, what: string): Response | null {
    return this.isOwnerToken(req) ? null : fail("unauthorized", `only the owner can ${what}; that takes the owner token`);
  }

  /** The owner makes an agent name coordinator for one project. Kept until revoked. */
  private grant(req: Request): Response {
    const a = req.args as { alias?: string; role?: string; project?: string };
    const denied = this.requireOwnerToken(req, "grant a role");
    if (denied) return denied;
    if (a.role !== "coordinator") return fail("bad_args", `the one role there is to grant is coordinator, got ${String(a.role)}`);
    if (!a.alias || sanitizeAlias(a.alias) !== a.alias || Router.RESERVED.has(a.alias) || a.alias === "user") {
      return fail("bad_args", `grant needs an agent's alias, got ${JSON.stringify(a.alias ?? "")}`);
    }
    if (!a.project || !a.project.startsWith("/")) return fail("bad_args", "grant needs the project as an absolute folder path");
    return ok({ grant: this.registry.grant(a.alias, "coordinator", normalizeProjectPath(a.project)) });
  }

  /** The owner takes a role back, for one project or all of them. */
  private revoke(req: Request): Response {
    const a = req.args as { alias?: string; role?: string; project?: string };
    const denied = this.requireOwnerToken(req, "revoke a role");
    if (denied) return denied;
    if (a.role !== "coordinator" || !a.alias) return fail("bad_args", "revoke needs the role (coordinator) and the alias");
    const removed = this.registry.revoke(a.alias, "coordinator", a.project ? normalizeProjectPath(a.project) : undefined);
    if (!removed) return fail("not_found", `${a.alias} holds no coordinator grant${a.project ? ` for ${a.project}` : ""}`);
    return ok({ revoked: removed });
  }

  /** The mark for mail sent by a mailbox that stands for another machine, or null for one of ours. */
  private deviceStamp(alias: string): ContextPtr | null {
    const row = this.registry.get(alias);
    const device = deviceOf(row?.caps);
    return device ? { sessionId: row!.sessionId, cwd: "", transcriptPath: "", device } : null;
  }

  /** Why another machine may not write to this address, or null when it may. It reaches one named agent at a time, never the owner. */
  private refusedForDevice(to: string, device: string): string | null {
    if (to === "user") return `An agent on ${device} cannot write to the owner here. Ask an agent on this machine, which asks them.`;
    if (to === "*" || isProjectAddress(to)) return `An agent on ${device} can write to one named agent here, not to everyone or to a project.`;
    if (deviceOf(this.registry.get(to)?.caps)) return `${to} is on another device too, and mail is not passed on from here.`;
    return null;
  }

  /** What each other machine has put in front of agents here lately, by machine name. */
  private readonly deviceActs = new Map<string, number[]>();

  /** Count one act from another machine, or refuse it when that machine has used up its hour. */
  private overDeviceCap(alias: string, verb: string, messages = 1): Response | null {
    const device = deviceOf(this.registry.get(alias)?.caps);
    if (!device) return null;
    const recent = (this.deviceActs.get(device) ?? []).filter((t) => t > this.now() - 3600);
    this.deviceActs.set(device, recent);
    if (recent.length + messages > DEVICE_HOURLY_CAP) {
      return fail("rate_limited", `${device} has sent ${DEVICE_HOURLY_CAP} messages in the last hour, the most it may. Nothing was ${verb}.`);
    }
    for (let i = 0; i < messages; i++) recent.push(this.now());
    return null;
  }

  /**
   * Who may act on the board as `from`: a registered session that proved its token.
   *
   * A post speaks to every other session, so the grace window that lets an unproven sender
   * through for mail does not apply. Returns the author's session id, or the refusal.
   */
  private boardActor(req: Request, from: unknown, verb: string): { sessionId: string } | { denied: Response } {
    if (typeof from !== "string" || !from) return { denied: fail("bad_args", `board ${verb} needs from`) };
    if (Router.RESERVED.has(from) || from === "user") return { denied: fail("bad_args", `"${from}" cannot use the board: it is for sessions`) };
    const entry = this.registry.get(from);
    if (!entry) return { denied: fail("not_registered", `${from} must register before using the board: claude-ipc register ${from}`) };
    const actor = this.checkActor(req, from, verb);
    if ("denied" in actor) return actor;
    if (actor.unverified) return { denied: fail("unauthorized", `${from} has no identity token on record, so nothing was ${verb}. claude-ipc register ${from}`) };
    this.registry.touchByAct(from);
    return { sessionId: entry.sessionId };
  }

  /**
   * Put a post on the board. Any topic text is accepted and normalized, so a typo makes a
   * new topic and the reply says whether it existed. A status replaces this session's last
   * one on the topic; a lesson stands beside the others. The text is one line.
   */
  private boardPost(req: Request): Response {
    const a = req.args as { from?: string; topic?: unknown; kind?: unknown; text?: unknown; ttlS?: unknown; ownerQuote?: OwnerQuote };
    const who = this.boardActor(req, a.from, "posted");
    if ("denied" in who) return who.denied;
    const topic = normalizeTopic(a.topic);
    if (!topic) return fail("bad_args", "a post needs a topic with letters or digits in it. Nothing was posted.");
    const kind = a.kind === undefined ? "status" : a.kind;
    if (kind !== "status" && kind !== "lesson") return fail("bad_args", `kind is status or lesson, got ${String(kind)}. Nothing was posted.`);
    const text = typeof a.text === "string" ? oneLine(a.text) : "";
    if (!text) return fail("bad_args", "a post needs text. Nothing was posted.");
    if (text.length > BOARD_MAX_TEXT) return fail("bad_args", `a post is at most ${BOARD_MAX_TEXT} characters, this one is ${text.length}. Nothing was posted.`);
    const ttlS = a.ttlS === undefined || a.ttlS === null ? BOARD_DEFAULT_TTL_S[kind] : a.ttlS;
    if (typeof ttlS !== "number" || !Number.isFinite(ttlS) || ttlS <= 0 || ttlS > BOARD_MAX_TTL_S) {
      return fail("bad_args", `ttl is more than 0 and at most ${BOARD_MAX_TTL_S / 86400}d. Nothing was posted.`);
    }
    let ownerQuote: OwnerQuote | undefined;
    if (a.ownerQuote !== undefined) {
      const q = a.ownerQuote;
      const author = this.registry.get(a.from!)!;
      // The same binding a send's quote gets: the words belong to the session holding this token.
      if (!req.token || this.registry.tokenForSession(author.sessionId) !== req.token || q.sessionId !== author.sessionId) {
        return fail("bad_args", "an owner quote must come from the authenticated sender's registered session");
      }
      if (typeof q.words !== "string" || !q.words || q.words.length > BOARD_MAX_TEXT || typeof q.entryUuid !== "string") {
        return fail("bad_args", "the owner quote is malformed. Nothing was posted.");
      }
      ownerQuote = { words: q.words, sessionId: q.sessionId, entryUuid: q.entryUuid };
    }
    const capped = this.overDeviceCap(a.from!, "posted");
    if (capped) return capped;
    const ts = this.now();
    const id = `post-${this.newId().replace(/^msg-/, "")}`;
    const { replaced, topicExisted } = this.backend.boardPut({
      id, topic, kind, text, fromAlias: a.from!, sessionId: who.sessionId, ts, expiresAt: ts + ttlS,
      ...(ownerQuote ? { ownerQuote } : {}),
    });
    return ok({ id, topic, kind, topicExisted, replaced, expiresAt: ts + ttlS, ttlS });
  }

  /**
   * Live posts, newest first. A pure peek: it changes nothing and does not count as a sign
   * of life. Naming an alias leaves out that SESSION's own posts (every name it holds);
   * `all` puts them back, marked `mine`. An unknown topic fails, an empty one answers empty.
   */
  private boardRead(req: Request): Response {
    const a = req.args as { alias?: string; topic?: unknown; all?: boolean };
    let session: string | null = null;
    if (a.alias) {
      const denied = this.requireOwner(req, a.alias);
      if (denied) return denied;
      session = this.registry.get(a.alias)?.sessionId ?? null;
    }
    let topic: string | undefined;
    if (a.topic !== undefined) {
      const t = normalizeTopic(a.topic);
      if (!t) return fail("bad_args", "the topic needs letters or digits in it");
      if (!this.backend.boardTopicKnown(t)) return fail("not_found", `nothing has been posted to "${t}". Topics in use: claude-ipc board topics`);
      topic = t;
    }
    const live = this.backend.boardRead(this.now(), topic);
    const shown = session && a.all !== true ? live.filter((p) => p.sessionId !== session) : live;
    const posts = shown.slice(0, BOARD_READ_CAP).map((p) => (session && p.sessionId === session ? { ...p, mine: true } : p));
    return ok({ posts, total: shown.length, ...(topic ? { topic } : {}) });
  }

  /** Take one of this session's own posts off the board. Another session's post is not yours to drop. */
  private boardDrop(req: Request): Response {
    const a = req.args as { from?: string; id?: unknown };
    const who = this.boardActor(req, a.from, "dropped");
    if ("denied" in who) return who.denied;
    if (typeof a.id !== "string" || !a.id) return fail("bad_args", "board drop needs a post id");
    const post = this.backend.boardGet(a.id, this.now());
    if (!post) return fail("not_found", `no live post ${a.id}. claude-ipc board read --all shows yours`);
    if (post.sessionId !== who.sessionId) return fail("unauthorized", `${a.id} is another session's post; board drop removes your own only`);
    this.backend.boardDrop(a.id);
    return ok({ dropped: a.id });
  }

  /** The broker's mark on a reply that went through on grace, or null when the token proved the sender. */
  private identityStamp(actor: { unverified: boolean }): ContextPtr | null {
    return actor.unverified ? { sessionId: "", transcriptPath: "", cwd: "", unverifiedIdentity: true } : null;
  }

  private heartbeat(req: Request): Response {
    const a = req.args as { alias?: string };
    if (a.alias) {
      const denied = this.requireOwner(req, a.alias);
      if (denied) return denied;
      this.registry.heartbeat(a.alias);
    }
    return ok({ ok: true });
  }

  private leave(req: Request): Response {
    const a = req.args as { alias?: string };
    if (a.alias) {
      const denied = this.requireOwner(req, a.alias);
      if (denied) return denied;
      this.registry.leave(a.alias);
    }
    return ok({ left: true });
  }

  private release(req: Request): Response {
    const a = req.args as { alias?: string };
    if (!a.alias) return fail("bad_args", "release needs an alias");
    if (!this.registry.has(a.alias)) return fail("no_peer", `no alias named "${a.alias}" is registered — nothing to release`);
    const denied = this.requireOwner(req, a.alias);
    if (denied) return denied;
    return ok({ alias: a.alias, removed: this.registry.release(a.alias) });
  }

  private send(req: Request): Response {
    const { to } = req.args as { to?: unknown };
    if (Array.isArray(to)) return this.sendToSeveral(req, to);
    const ready = this.prepareSend(req);
    if (!("store" in ready)) return ready;
    const sent = ready.store();
    ready.tell();
    return ok(sent);
  }

  /**
   * One question to several agents, kept as one conversation.
   *
   * Each agent gets a message of its own, with its own delivery and reminder, and all of them
   * share one conversation id. Everything is checked before anything is stored, so one wrong
   * name means nobody was asked.
   */
  private sendToSeveral(req: Request, to: unknown[]): Response {
    const args = req.args as { from?: string; conversationId?: string; contextPtr?: ContextPtr };
    const written = to.map((t) => String(t).trim()).filter(Boolean);
    const names = [...new Set(written.map((t) => (isProjectAddress(t) ? projectAddress(projectPath(t)) : t)))];
    if (names.length < 2) return this.send({ ...req, args: { ...args, to: names[0] } } as Request);
    if (names.includes("*")) {
      return fail("bad_args", "a broadcast already goes to everyone. Name the agents to ask. Nothing was sent.");
    }
    if (args.contextPtr?.card || args.contextPtr?.relayedCard) {
      return fail("bad_args", "the owner's signed card goes to one agent at a time. Nothing was sent.");
    }
    const sender = args.from ? this.registry.get(args.from) : undefined;
    if (sender?.seat || deviceOf(sender?.caps)) {
      return fail("not_allowed", `${args.from} may write to one agent at a time. Nothing was sent.`);
    }
    // Two names of one session are one agent, and asking it twice helps nobody.
    const merged: { to: string; sameAs: string }[] = [];
    const bySession = new Map<string, string>();
    const asked = names.filter((name) => {
      const sid = isProjectAddress(name) ? undefined : this.registry.get(name)?.sessionId;
      const first = sid && bySession.get(sid);
      if (first) merged.push({ to: name, sameAs: first });
      else if (sid) bySession.set(sid, name);
      return !first;
    });
    const ids = asked.map(() => this.newId());
    const conversationId = args.conversationId ?? `conv-${ids[0]}`;
    const ready: Prepared[] = [];
    for (const [i, name] of asked.entries()) {
      const one = this.prepareSend({ ...req, args: { ...args, to: name, conversationId } } as Request, {
        id: ids[i]!,
        group: { question: ids[0]!, asked },
      });
      if (!("store" in one)) {
        return one.ok ? one : { ...one, error: { ...one.error, data: { ...(one.error.data as object | undefined), to: name } } };
      }
      ready.push(one);
    }
    const sent = this.backend.withDeliveryTransaction(() => ready.map((one, i) => ({ to: asked[i], ...one.store() })));
    for (const one of ready) one.tell();
    return ok({ conversationId, sent, merged });
  }

  /** Check one message to one address. Nothing is stored and nobody is told until the caller says so. */
  private prepareSend(req: Request, several?: { id: string; group: NonNullable<ContextPtr["group"]> }): Response | Prepared {
    const a = req.args as {
      from?: string;
      to?: string;
      kind?: Kind;
      body?: string;
      conversationId?: string;
      ttlS?: number;
      replyByS?: number | null; // null = opted out; undefined = use the default
      contextPtr?: ContextPtr;
      expectReply?: boolean; // an inform the sender wants answered: owed like a query
      wake?: boolean; // an inform that wakes an idle recipient, with nothing owed
      sender?: unknown; // { runtime, model } as the client reported them
    };
    if (!a.from || !a.to) return fail("bad_args", "send needs from + to");
    // "ipc" has no token, so requireOwner can't protect it — but it IS the broker's
    // signature (nudges, park notices). Reject it as a sender unconditionally, not
    // behind the disableable strict flag, or a peer can forge a broker notice.
    if (Router.RESERVED.has(a.from)) return fail("bad_args", `"${a.from}" is reserved — you can't send as the broker.`);
    const actor = this.checkActor(req, a.from, "sent"); // you may only send AS yourself
    if ("denied" in actor) return actor.denied;
    // A token-authenticated send proves the owner is alive right now — refresh
    // liveness before the content guards: a send refused for an empty body or bad
    // kind still came from a live agent, and requireOwner blocked anyone who isn't.
    this.registry.touchByAct(a.from);
    // Strict identity: an unregistered `from` can't send — closes the window
    // where you forge a message from an alias before its owner registers.
    if (this.strict && !this.registry.has(a.from)) {
      return fail("not_registered", `${a.from} must register before sending (strict mode)`);
    }
    const device = deviceOf(this.registry.get(a.from)?.caps);
    if (device) {
      const word = this.refusedForDevice(a.to, device);
      if (word) return fail("not_allowed", `${word} Nothing was sent.`);
    }
    // A message with no words delivers nothing and reads as ghosting on the
    // receiving end — refuse at the broker so EVERY client is covered, not just
    // the CLI's own guard (a whole agent lane once talked in zero bytes).
    if (!(a.body ?? "").trim()) {
      return fail(
        "empty_send",
        `a message needs a body — nothing was sent. (The body is positional: send --to ${a.to} --from ${a.from} "<message>")`,
      );
    }
    if (!a.kind || !SENDABLE.includes(a.kind)) {
      // "response" is the top confusion: it's a real kind, but you don't SEND one —
      // you `reply` to a query, which is what creates it. Name the fix rather than
      // just listing the legal kinds.
      const hint =
        a.kind === "response"
          ? ' — to ANSWER a query/request use "claude-ipc reply <id> --from <you>", not send --kind response'
          : "";
      return fail("bad_args", `kind must be inform|query|request, got ${String(a.kind)}${hint}`);
    }
    // A query or request is already owed, so the flag only means something on an inform.
    const expectReply = a.expectReply === true && a.kind === "inform";
    if (expectReply && a.to === "*") {
      return fail(
        "bad_args",
        "--expect-reply needs one named recipient or a project lane: a broadcast has nobody to chase. Nothing was sent.",
      );
    }
    // Only an inform needs the flag (a query or request already wakes), and a broadcast
    // that woke every live session would cost each of them a turn.
    const wake = a.wake === true && a.kind === "inform";
    if (wake && expectReply) return fail("bad_args", "--wake and --expect-reply cannot be combined. Nothing was sent.");
    if (wake && a.to === "*") {
      return fail("bad_args", "--wake needs one named recipient or a project lane: a broadcast would wake every session. Nothing was sent.");
    }

    // A project address needs no registered peer — the mailbox IS the address,
    // and it may be created before anyone works there. Canonicalize so
    // `proj:/x/` and `proj:/x` are one mailbox.
    if (isProjectAddress(a.to)) a.to = projectAddress(projectPath(a.to));
    else if (a.to !== "*" && !this.registry.has(a.to)) {
      return fail("no_peer", `no peer named "${a.to}" is registered — nothing was sent. See who's reachable: claude-ipc peers`, {
        livePeers: this.registry.liveAliases(),
      });
    }

    // A session may hold several aliases (a launch --name plus the session-id
    // registration is the common way). A send whose recipient resolves to the
    // sender's OWN session would be accepted, delivered, and then chased by the
    // nudge machinery — the broker nagging a session to answer itself. Refuse it
    // while nothing has happened yet.
    const sender = this.registry.get(a.from);
    const senderSid = sender?.sessionId ?? null;
    if (senderSid && a.to !== "*" && !isProjectAddress(a.to) && this.registry.get(a.to)?.sessionId === senderSid) {
      return fail(
        "self_send",
        `"${a.to}" is another name for THIS session — you are "${a.from}", and a message to "${a.to}" would only ` +
          `come back to you. Nothing was sent. Pick a peer: claude-ipc peers`,
      );
    }

    // Allowlist guards who may target a peer (e.g. only certain senders may task a
    // broad-permission session). A guardrail against accidental targeting, not a
    // security boundary under the no-auth model.
    const allowed = this.allowlist[a.to];
    if (a.to !== "*" && allowed && !allowed.includes(sender?.seat?.parent ?? a.from)) {
      return fail("not_allowed", `${a.from} may not target ${a.to} — nothing was sent`);
    }

    // A forwarded owner card must be a copy of one this sender's session was a party to,
    // so a card cannot be conjured from a message the sender never had access to.
    const badRelay = this.checkRelayedCard(a.from, a.contextPtr);
    if (badRelay) return badRelay;
    // An owner quote passed on must come from a message this sender received, and the
    // broker alone writes the quote and the chain that go out with it.
    const relay = this.resolveQuoteRelay(a.from, a.contextPtr, actor.unverified);
    if (relay && "denied" in relay) return relay.denied;

    // A service's own row is the source of its label, so a receiver can tell a tool from
    // a session without trusting anything the sender wrote about itself.
    if (a.contextPtr?.ownerQuote && (!req.token || !sender || this.registry.tokenForSession(sender.sessionId) !== req.token || a.contextPtr.ownerQuote.sessionId !== sender.sessionId)) {
      return fail("bad_args", "an owner quote must come from the authenticated sender's registered session");
    }
    // The identity and role stamps are the broker's word alone, so whatever the sender wrote there is dropped.
    const { unverifiedIdentity: _forged, cardParent: _parent, askerSession: _asker, relayChain: _chain, relayOf: _relayOf, wake: _wake, device: _device, group: _group, joins: _joins, cc: _cc, copyOf: _copy, silence: _silence, ...given } = withoutRole(a.contextPtr) ?? ({} as Partial<ContextPtr>);
    const senderPtr = a.contextPtr ? ({ ...given, ...(relay ? { ownerQuote: relay.quote, relayChain: relay.chain } : {}) } as ContextPtr) : undefined;
    let contextPtr: ContextPtr | null = sender?.service
      ? { transcriptPath: "", cwd: sender.cwd, ...senderPtr, sessionId: sender.sessionId }
      : (senderPtr ?? null);
    if (sender?.seat) contextPtr = { sessionId: sender.sessionId, cwd: sender.cwd, transcriptPath: "" };
    if (actor.unverified) {
      contextPtr = { transcriptPath: "", cwd: "", sessionId: "", ...contextPtr, unverifiedIdentity: true };
    }
    // The flag rides on the message itself, so every reader that asks "is this owed?"
    // (the turn-end hook, the owed verb, the digest) sees it without a second lookup.
    if (expectReply) {
      contextPtr = {
        transcriptPath: "",
        cwd: sender?.cwd ?? "",
        ...contextPtr,
        sessionId: contextPtr?.sessionId ?? sender?.sessionId ?? "",
        expectReply: true,
      };
    }
    // A question to the owner remembers which session asked it, because the name it was
    // asked under can pass to another session before the owner's signed answer arrives.
    if (a.to === "user" && (a.kind === "query" || a.kind === "request") && sender && !actor.unverified) {
      contextPtr = { transcriptPath: "", cwd: sender.cwd, sessionId: "", ...contextPtr, askerSession: sender.sessionId };
    }
    if (wake) {
      contextPtr = {
        transcriptPath: "",
        cwd: sender?.cwd ?? "",
        ...contextPtr,
        sessionId: contextPtr?.sessionId ?? sender?.sessionId ?? "",
        wake: true,
      };
    }

    // Knowing a conversation's id is not enough to write into it: somebody in it has to have
    // written to you, or you to them.
    let earlier = a.conversationId ? this.backend.history({ conversationId: a.conversationId }) : [];
    if (earlier.length && !awayOf(sender?.caps) && !this.isParty(earlier, this.sessionNames(a.from), sender?.cwd)) {
      return fail("not_a_party", `only members can write into ${a.conversationId}, and a member can bring ${a.from} in. Nothing was sent.`);
    }
    // Another machine checks its own members. A limited one is not believed about a conversation
    // it was never in here, so its message starts a new one.
    if (earlier.length && device && !this.isParty(earlier, this.sessionNames(a.from), undefined)) {
      a.conversationId = undefined;
      earlier = [];
    }
    const receiver = isProjectAddress(a.to) ? projectPath(a.to) : this.registry.get(a.to)?.cwd;
    const joins = earlier.length > 0 && a.to !== "*" &&
      !this.isParty(earlier, isProjectAddress(a.to) ? new Set([a.to]) : this.sessionNames(a.to), receiver);
    if (several || joins) {
      contextPtr = {
        transcriptPath: "",
        cwd: sender?.cwd ?? "",
        ...contextPtr,
        sessionId: contextPtr?.sessionId ?? sender?.sessionId ?? "",
        ...(several ? { group: several.group } : {}),
        ...(joins ? { joins: true } : {}),
      };
    }

    const id = several?.id ?? this.newId();
    // A directed query/request opens a thread: stamp it with a conversationId
    // (derived from its own id) so the correlated reply — which inherits the
    // origin's conversationId — and any follow-ups share one thread key that
    // history can filter on. An explicit id from the caller always wins.
    const opensThread = a.to !== "*" && (a.kind === "query" || a.kind === "request");
    let conversationId = a.conversationId ?? (opensThread ? `conv-${id}` : null);
    const card = contextPtr?.card ?? contextPtr?.relayedCard?.card;
    if (card?.sig && (card.verb === "answer" || card.verb === "followup")) {
      if (!card.parent) return fail("bad_args", "a signed reply needs its parent");
      const question = this.backend.get(card.parent);
      const parents = question && question.toAlias === "user" && (question.kind === "query" || question.kind === "request")
        ? [question]
        : this.backend.history({ peer: "user" }).filter((m) => m.fromAlias === "user" && m.contextPtr?.card?.id === card.parent);
      const threads = new Set(parents.map((m) => m.conversationId ??
        (card.verb === "followup" && m.fromAlias === "user" && m.kind === "inform" ? m.id : null)));
      const parent = parents[0];
      const [thread] = threads;
      if (!parent || !thread || threads.size !== 1 || (a.conversationId != null && a.conversationId !== thread)) {
        return fail("bad_args", "the conversation must match the signed reply's stored parent");
      }
      conversationId = thread;
      const parentText = parent.fromAlias === "user" ? parent.contextPtr?.card?.text ?? parent.body : parent.body;
      const firstLine = parentText.trim().split(/\r?\n/, 1)[0] ?? "";
      contextPtr!.cardParent = { id: card.parent, firstLine, conversationId };
      if (a.from === "user" && card.verb === "answer" && parent.toAlias === "user") {
        if (!parent.contextPtr?.askerSession) return fail("asker_unknown", "The parent does not identify the session that asked.");
        contextPtr!.askerSession = parent.contextPtr.askerSession;
      }
    }
    // Mail from another machine keeps its words and loses every other claim it came with.
    if (device) contextPtr = { ...this.deviceStamp(a.from)!, ...(expectReply ? { expectReply: true } : {}), ...(wake ? { wake: true } : {}) };
    contextPtr = withSenderLabel(contextPtr, a.sender, sender);
    const msg = makeMessage({
      id,
      kind: a.kind,
      senderAuthenticated: !actor.unverified,
      fromAlias: a.from,
      toAlias: a.to,
      ts: this.now(),
      body: a.body ?? "",
      conversationId,
      ttlS: a.ttlS ?? null,
      contextPtr,
    });

    // Broadcast excludes the WHOLE sending session, not just the from-alias —
    // its sibling aliases are still the same agent talking to itself.
    const targets =
      a.to === "*"
        ? this.registry.liveAliases(a.from).filter((t) => !senderSid || this.registry.get(t)?.sessionId !== senderSid)
        : [a.to];
    if ((targets.length ? targets : [a.to]).some(target => !fitsDelivery(this.deliveryRole(msg, target)))) {
      return fail("oversize", "This message would be too large to deliver. Nothing was sent.");
    }
    const capped = this.overDeviceCap(a.from, "sent");
    if (capped) return capped;
    const to = a.to;

    // A directed query/request opens an awaiting (no auto-timeout unless a ttl was
    // given). The reply-by deadline resolves HERE, not in the CLI, so an MCP ask or
    // a stale compiled binary still gets chased; `replyByS: null` = the sender
    // opted out, undefined = they didn't say, so they get the default. An inform to
    // one peer that asks a question is chased the same way, and so is any inform sent
    // with --expect-reply. A plain inform to a project stays information for everyone,
    // so it opens nothing.
    const owedInform = a.kind === "inform" && owesReply(msg) && (expectReply || !isProjectAddress(to));
    const opened = to !== "*" && (a.kind === "query" || a.kind === "request" || owedInform);
    // Nothing to or from another machine is chased: its road may be shut for hours.
    const away = !isProjectAddress(to) && awayOf(this.registry.get(to)?.caps);
    const replyBy = !opened || device || away ? null : a.replyByS === undefined ? this.defaultReplyByS : a.replyByS;
    const ttl = a.ttlS ?? this.defaultTtlS;
    // Hand back the deadline the broker will actually honour (a CLI guess is a
    // number nothing enforces) and the roster's view of the recipient — a send to
    // a long-dark alias succeeds by design, but the sender deserves to know.
    const rec = to !== "*" && !isProjectAddress(to) ? this.registry.get(to) : null;
    const result = {
      msgId: msg.id,
      recipients: targets,
      conversationId,
      replyByS: replyBy,
      releaseAfterS: replyBy === null ? null : replyBy + this.finalGraceS,
      // Whether the broker recorded an answer as owed, so a sender can tell a flag the
      // broker honoured from one it dropped (an older broker does not know --expect-reply).
      owed: opened,
      ...(wake ? { wake: true } : {}),
      recipient: rec ? { status: rec.status, lastSeen: rec.lastSeen, ...(awayOf(rec.caps) ? { device: awayOf(rec.caps) } : {}) } : undefined,
    };
    return {
      store: () => {
        this.backend.append(msg);
        for (const t of targets) this.backend.enqueue(msg.id, t);
        if (opened) this.backend.openAwaiting(msg.id, ttl !== null ? this.now() + ttl : null, replyBy, this.now());
        return result;
      },
      tell: () => {
        // Project mail can't notify its own address — nudge the live sessions
        // working in that tree instead, so their channels/badges see it.
        if (isProjectAddress(to)) {
          for (const e of this.registry.list()) {
            if (e.status !== "offline" && withinProject(e.cwd, projectPath(to))) this.notify(e.alias);
          }
        }
        for (const t of targets) this.notify(t);
      },
    };
  }

  private check(req: Request): Response {
    const a = req.args as { alias?: string; consume?: boolean; project?: string; afterId?: string };
    if (a.project) {
      // Anyone may peek a project mailbox (visibility is deliberately open —
      // no new silos); only a member session may consume.
      if (a.consume) {
        const denied = this.requireProjectMember(req, a.project);
        if (denied) return denied;
      }
      const boxes = this.projectMailboxes(a.project, !a.consume);
      const member = this.aliasOfToken(req);
      if (a.consume) return this.mailPage(boxes, "consume", member);
      const memberBoxes = new Set(boxes.filter(box => !this.requireProjectMember(req, projectPath(box))));
      return this.mailPage(boxes, "peek", member, { afterId: a.afterId, memberBoxes });
    }
    if (!a.alias) return fail("bad_args", "check needs alias");
    const denied = this.requireOwner(req, a.alias);
    if (denied && (a.consume || !this.isOwnerToken(req))) return denied;
    const boxes = this.sessionBoxes(a.alias);
    if (a.consume) {
      const response = this.mailPage(boxes, "consume", null, { recipient: a.alias });
      if (response.ok) for (const box of boxes) this.notify(box);
      return response;
    }
    return this.mailPage(boxes, "peek", null, { recipient: a.alias, afterId: a.afterId });
  }

  /** Delivery state per pending message id across boxes. A broadcast sits in several
   *  boxes; the LEAST-seen state wins, so "unseen" never under-reports. */
  private stateMap(boxes: string[]): Map<string, DeliveryState> {
    const rank: Record<string, number> = { queued: 0, delivered: 1, surfaced: 2 };
    const out = new Map<string, DeliveryState>();
    for (const addr of boxes) {
      for (const [id, st] of this.backend.deliveryStates(addr)) {
        const have = out.get(id);
        if (!have || (rank[st] ?? 9) < (rank[have] ?? 9)) out.set(id, st);
      }
    }
    return out;
  }

  /** Stamp each inbox row with its delivery state. Additive: old clients ignore it. */
  private tagStates<T extends Message>(messages: T[], states: Map<string, DeliveryState>): (T & { deliveryState?: DeliveryState })[] {
    return messages.map((m) => {
      const st = states.get(m.id);
      return st ? { ...m, deliveryState: st } : m;
    });
  }

  private deliveryRole(message: Message, recipient?: string): Message {
    const address = message.toAlias === "*" ? recipient : message.toAlias;
    const dir = address && (isProjectAddress(address) ? projectPath(address) : this.registry.get(address)?.cwd);
    const grant = dir ? this.registry.coordinatorOver(message.fromAlias, dir) : null;
    return { ...message, contextPtr: deliveryContext(message, grant?.project) };
  }

  /**
   * Stamp each recipient-facing chase notice with the fate of the ask it chases.
   *
   * A NUDGE outlives its ask: inherited boxes carried days-old chases for settled
   * asks, indistinguishable from live obligations. askState lets readers fold the
   * settled ones and keep parked ones visible (a parked ask is still answerable).
   * Sender-facing notices (terminal:true) are one-shot info, never annotated.
   */
  private annotateChases(messages: Message[], recipient?: string): (Message & { askState?: string })[] {
    return messages.map((message) => {
      const m = this.deliveryRole(message, recipient);
      if (m.fromAlias !== "ipc" || !m.corrId || m.terminal !== false) return m;
      const legacyNudge = m.op === null && (m.body.startsWith("[claude-ipc] NUDGE —") || m.body.startsWith("[claude-ipc] LAST CALL —"));
      if (m.op !== "nudge" && !legacyNudge) return m;
      const a = this.backend.getAwaiting(m.corrId);
      const askState = !a || !a.closed ? "open" : (a.closedReason ?? "parked");
      return { ...m, askState };
    });
  }

  /**
   * Record that a later message supersedes an earlier one (D2). Advisory: it changes
   * how a successor triages inherited mail, never delivery — the superseded message
   * stays in its box and a late reply still lands. You may retire only YOUR OWN
   * earlier word with YOUR OWN later one: the caller's session must have SENT both,
   * so nobody can fold an obligation they never issued (a peer can't hide the asks it
   * owes from a successor). And it must be later — no superseding a newer message.
   */
  private supersede(req: Request): Response {
    const a = req.args as { old?: string; by?: string; from?: string };
    if (!a.old || !a.by) return fail("bad_args", "supersede needs old + by (message ids)");
    if (a.old === a.by) return fail("bad_args", "a message can't supersede itself");
    const oldMsg = this.backend.get(a.old);
    const byMsg = this.backend.get(a.by);
    if (!oldMsg || !byMsg) return fail("not_found", "both the superseded and superseding messages must exist");
    if (byMsg.ts < oldMsg.ts) {
      return fail("bad_args", "a message cannot supersede one newer than itself — check the argument order");
    }
    // Sender of BOTH: you retire your own earlier instruction with your own later one.
    // Checking only the superseding message let a caller fold mail it merely received
    // — including pre-folding the asks it owes so a successor never chases them.
    const self = this.aliasOfToken(req);
    const mine = new Set(self ? this.sessionBoxes(self) : []);
    if (!(mine.has(oldMsg.fromAlias) && mine.has(byMsg.fromAlias))) {
      return fail("unauthorized", "supersede retires YOUR earlier message with YOUR later one — you must have sent both");
    }
    this.backend.markSuperseded(a.old, a.by);
    return ok({ superseded: a.old, by: a.by });
  }

  /** Hand a hook the alias's freshly-queued messages exactly once (idempotent inject). */
  private deliver(req: Request): Response {
    const a = req.args as { alias?: string; via?: DeliveredVia; project?: string };
    if (!a.project && !a.alias) return fail("bad_args", "deliver needs alias");
    const denied = a.project ? this.requireProjectMember(req, a.project) : this.requireOwner(req, a.alias!);
    if (denied) return denied;
    const boxes = a.project ? this.projectMailboxes(a.project) : this.sessionBoxes(a.alias!);
    const member = a.project ? this.aliasOfToken(req) : null;
    const response = this.mailPage(boxes, "deliver", member, { recipient: a.project ? undefined : a.alias, via: a.via ?? "hook" });
    if (!a.project && response.ok) for (const box of boxes) this.notify(box);
    return response;
  }

  private mailPage(
    boxes: string[], mode: "consume" | "deliver" | "peek", member: string | null,
    { recipient, via = null, afterId, memberBoxes }: { recipient?: string; via?: DeliveredVia; afterId?: string; memberBoxes?: Set<string> } = {},
  ): Response {
    const readPage = () => {
      const page: Message[] = [];
      const states = mode === "deliver" ? null : this.stateMap(boxes);
      // Room for the `more` and `remaining` fields a partial page carries.
      let bytes = PAGE_ENVELOPE_BYTES;
      let oversized: string | undefined;
      let remaining = 0;
      let full = false;
      let pastCursor = !afterId;
      const seen = new Set<string>();
      for (const box of boxes) {
        const rows = mode === "deliver" ? this.backend.queued(box) : this.backend.pending(box);
        for (const message of rows) {
          if (seen.has(message.id)) continue;
          seen.add(message.id);
          if (!pastCursor) {
            pastCursor = message.id === afterId;
            continue;
          }
          if (member && !this.stillOwedBy([message], member).length) continue;
          if (full) {
            remaining++;
            continue;
          }
          const decorated = this.annotateChases([message], recipient);
          const tagged = (states ? this.tagStates(decorated, states) : decorated)[0]!;
          const row = memberBoxes && tagged.contextPtr?.wake ? { ...tagged, projectMember: memberBoxes.has(box) } : tagged;
          const size = Buffer.byteLength(JSON.stringify(row));
          if (PAGE_ENVELOPE_BYTES + size > MAX_FRAME_BYTES) {
            oversized ??= row.id;
            remaining++;
            continue;
          }
          const added = size + (page.length ? 1 : 0);
          if (bytes + added > MAX_FRAME_BYTES) {
            full = true;
            remaining++;
            continue;
          }
          bytes += added;
          page.push(row);
        }
      }
      if (!pastCursor) return fail("stale_page", "The inbox changed between pages. Read it again.");
      if (oversized && (!page.length || mode === "peek")) {
        return fail("oversize", `Message ${oversized} exceeds the frame limit and remains queued.`, { id: oversized });
      }
      const result = ok({ messages: page, ...(remaining ? { more: true, remaining } : {}) });
      if (mode === "peek") return result;
      for (const box of boxes) {
        const pending = mode === "consume" ? this.backend.deliveryStates(box) : null;
        for (const { id } of page) {
          if (mode !== "consume") this.backend.markDelivered(id, box, via);
          else if (pending!.has(id)) this.backend.markConsumed(id, box);
        }
      }
      return result;
    };
    return mode === "peek" ? readPage() : this.backend.withDeliveryTransaction(readPage);
  }

  /**
   * Session mailboxes whose owner is gone but whose mail still waits — what a
   * successor agent should know about when it picks the work back up. Scoped
   * to a directory's lineage when `project` is given; a dead alias whose cwd
   * is unknown (pruned from the registry) only shows in the global listing.
   */
  private orphans(req: Request): Response {
    const a = req.args as { project?: string; triage?: boolean };
    const dir = a.project ? normalizeProjectPath(a.project) : null;
    const entries = new Map(this.registry.list().map((e) => [e.alias, e]));
    const out: {
      alias: string;
      cwd: string | null;
      lastSeen: number | null;
      pending: number;
      chases: number;
      oldestTs: number | null;
      folded?: number;
      open?: number;
    }[] = [];
    for (const addr of this.backend.pendingAddresses()) {
      if (isProjectAddress(addr)) continue; // project mail is not orphaned — it waits by design
      const e = entries.get(addr);
      if (e && e.status !== "offline") continue; // owner can still wake — not an orphan
      if (e?.service && e.lastSeen !== 0) continue; // a service never heartbeats, so it is not a dead session; one that was released (lastSeen 0) is
      if (dir && (!e?.cwd || !withinProject(e.cwd, dir))) continue;
      const msgs = this.backend.pending(addr);
      const row: (typeof out)[number] = {
        alias: addr,
        cwd: e?.cwd ?? null,
        lastSeen: e?.lastSeen ?? null,
        pending: msgs.length,
        // Broker bookkeeping (nudges, last calls, park notices) is not real mail;
        // successors read the split so noise can't masquerade as obligations.
        chases: msgs.filter((m) => m.fromAlias === "ipc").length,
        // The oldest waiting message's age is the staleness signal: mail from several
        // lineages ago is the case most likely to have been superseded, so a successor
        // can weigh it before acting rather than treating a raw unread as fresh.
        oldestTs: msgs.length ? Math.min(...msgs.map((m) => m.ts)) : null,
      };
      if (a.triage) {
        const folded = msgs.filter((m) => this.isSuperseded(m, msgs)).length;
        row.folded = folded;
        row.open = msgs.length - folded;
      }
      out.push(row);
    }
    out.sort((x, y) => y.pending - x.pending);
    return ok({ orphans: out });
  }

  /**
   * Is this message a countermanded arc a successor can fold? Two signals, honest
   * about strength: STRONG is an explicit `supersede` marker; WEAK is a later turn in
   * the SAME thread and box from the same sender (a likely-stale earlier turn, never a
   * cross-thread guess). Another agent's answer to the same question replaces nothing.
   * Folding only hides it from the summary count — it stays in the box, answerable.
   */
  private isSuperseded(msg: Message, boxPeers: Message[]): boolean {
    if (this.backend.supersededBy(msg.id) !== null) return true; // strong: explicit, folds anything
    // The weak signal NEVER folds an obligation — an unanswered query/request drops out
    // of `open` only on an explicit marker, or a benign later message in the thread would
    // silently hide live work (the exact hazard the design set out to avoid).
    if (msg.kind === "query" || msg.kind === "request") return false;
    if (!msg.conversationId) return false;
    return boxPeers.some(
      (p) => p.id !== msg.id && p.conversationId === msg.conversationId && p.fromAlias === msg.fromAlias && p.ts > msg.ts,
    ); // weak: a later turn in the same thread, same box — only for non-obligation kinds
  }

  /** Project addresses whose path shares lineage with the given directory. */
  private projectMailboxes(dir: string, peek = false): string[] {
    const d = normalizeProjectPath(dir);
    // Peeking runs BOTH ways on purpose — a repo-root session may read what its
    // subdirectories were sent, and vice versa; visibility of a project mailbox is
    // deliberately open. CONSUMING does not: you may only claim mail addressed to a
    // directory you actually work inside. Otherwise a session opened in the home
    // directory is a "member" of every project on the machine and its per-turn hook
    // quietly drains all of them.
    return this.backend
      .projectAddresses()
      .filter((addr) => (peek ? sameLineage(projectPath(addr), d) : withinProject(d, projectPath(addr))));
  }

  /**
   * Gate a project-consuming op: the caller's token must belong to a
   * registered session whose cwd shares lineage with the project path.
   */
  /** Which session is talking, per the capability token it presented. */
  private aliasOfToken(req: Request): string | null {
    if (!req.token) return null;
    if (this.isOwnerToken(req)) return "user";
    for (const e of this.registry.list()) if (this.registry.tokenOf(e.alias) === req.token) return e.alias;
    return null;
  }

  /**
   * Every alias-addressed mailbox this session owns — the chokepoint that makes a
   * personal mailbox belong to the SESSION, not a single name.
   *
   * Callers pass an anchor that already cleared requireOwner; its siblings share one
   * session by the registry, so returning their boxes hands back only the caller's
   * own mail. check/deliver/count route through here so no surface can be per-alias;
   * the session-scope test enumerates them.
   */
  private sessionBoxes(anchorAlias: string): string[] {
    const entry = this.registry.list().find((e) => e.alias === anchorAlias);
    return entry?.sessionAliases ?? [anchorAlias];
  }

  /** Union of several boxes, deduped by message id — a broadcast lands in every
   *  sibling box, so a naive concat would show or count it once per alias. */
  private dedupeById(messages: Message[]): Message[] {
    const seen = new Set<string>();
    return messages.filter((m) => (seen.has(m.id) ? false : (seen.add(m.id), true)));
  }

  /**
   * Project mail this session is still on the hook for.
   *
   * Work somebody else has claimed, and work this session already passed on, is no
   * longer owed by it — showing it anyway is how a shared mailbox turns into everyone
   * nagging each other about a job that is already being done. An anonymous peek still
   * sees everything: visibility of a project mailbox is deliberately open.
   */
  private stillOwedBy(messages: Message[], self: string | null): Message[] {
    if (!self) return messages;
    const sessionId = this.registry.get(self)?.sessionId;
    return messages.filter((m) => {
      const owner = this.backend.projectClaim(m.id);
      if (owner && (owner === self || (sessionId && this.registry.get(owner)?.sessionId === sessionId))) return true;
      if (sessionId && this.backend.hasPassedProject(m.id, sessionId)) return false;
      // A claim only hides the work while its owner is still around to do it. Derive
      // that from liveness at read time rather than trusting the claim forever: a
      // session that claimed a job and then died would otherwise take it to the grave,
      // invisible to every other member — a silent way to lose work.
      return owner === null || !this.claimStillHeld(owner);
    });
  }

  /** True while the claimer is a session we'd still route to (registered, not offline). */
  private claimStillHeld(owner: string): boolean {
    const e = this.registry.get(owner);
    return Boolean(e && e.status !== "offline");
  }

  private requireProjectMember(req: Request, dir: string): Response | null {
    if (!req.token) return fail("unauthorized", "consuming project mail needs a session token");
    const d = normalizeProjectPath(dir);
    for (const e of this.registry.list()) {
      if (this.registry.tokenOf(e.alias) === req.token && withinProject(e.cwd, d)) return null;
    }
    return fail("unauthorized", `no session you own works under ${d}`);
  }

  /** Answer a query/request. A reply after the origin closed (timeout/cancel) is dropped. */
  private reply(req: Request): Response {
    const a = req.args as {
      from?: string;
      corrId?: string;
      contextPtr?: Partial<ContextPtr>;
      body?: string;
      terminal?: boolean;
      status?: Status;
      errorCode?: ErrorCode;
      cc?: boolean; // also send it to everyone else in the conversation
      sender?: unknown;
    };
    if (!a.from || !a.corrId) return fail("bad_args", "reply needs from + corrId");
    if (Router.RESERVED.has(a.from)) return fail("bad_args", `"${a.from}" is reserved — you can't reply as the broker.`);
    const actor = this.checkActor(req, a.from, "delivered"); // you may only reply AS yourself
    if ("denied" in actor) return actor.denied;
    const stamp = this.identityStamp(actor);
    this.registry.touchByAct(a.from); // an authorized reply is proof of life
    if (a.cc && (a.from === "user" || a.terminal === false)) {
      return fail("bad_args", a.from === "user"
        ? "the owner's answer goes to the agent that asked, because a copy would carry no signature. Nothing was delivered."
        : "only a final answer is copied to the others. Nothing was delivered; send the update without --cc.");
    }
    const origin = this.backend.originOf(a.corrId);
    const original = origin ?? this.backend.get(a.corrId);
    if (original?.fromAlias.includes("/") && original.contextPtr?.sessionId !== this.registry.get(original.fromAlias)?.sessionId) {
      return fail("no_peer", "the seat that sent this message has closed or expired");
    }
    const card = a.contextPtr?.card;
    let contextPtr = this.deviceStamp(a.from) ?? stamp;
    if (card !== undefined) {
      if (a.from !== "user") return fail("wrong_sender", "Only the owner can send a signed answer.");
      if (!card || typeof card !== "object") return fail("incomplete", "The answer card is missing.");
      if (card.verb !== "answer") return fail("wrong_verb", "A signed reply needs an answer card.");
      if (
        !origin?.conversationId || origin.toAlias !== "user" ||
        (origin.kind !== "query" && origin.kind !== "request") || card.parent !== origin.id
      ) {
        return fail("wrong_parent", "The answer must name the query or request addressed to the owner.");
      }
      const cardParent = {
        id: origin.id,
        firstLine: origin.body.trim().split(/\r?\n/, 1)[0] ?? "",
        conversationId: origin.conversationId,
      };
      const check = verifyOwnerCard(card, {
        body: a.body ?? "",
        self: origin.fromAlias,
        cwd: this.registry.get(origin.fromAlias)?.cwd ?? "",
        keysDir: config.ownerKeysDir,
        now: this.now(),
        conversationId: origin.conversationId,
        cardParent,
      });
      if (!check.ok) return fail(check.code, check.detail);
      if (!card.nonce?.trim()) return fail("incomplete", "The answer card needs a nonce.");
      // The card names the asker by alias, and an alias can change hands. The answer goes
      // only to the session that asked, never to whoever holds the name now.
      const askerSession = origin.contextPtr?.askerSession;
      if (!askerSession) {
        return fail("asker_unknown", "This question does not record which session asked it, so a signed answer cannot be sent. Nothing was delivered; ask the agent to send the question again.");
      }
      if (this.registry.get(origin.fromAlias)?.sessionId !== askerSession) {
        return fail("asker_gone", `The session that asked this no longer holds ${origin.fromAlias}. Nothing was delivered and the question stays open.`);
      }
      // Whether the answer settles the question is part of what the owner signed.
      const signedTerminal = card.terminal === true;
      if (a.terminal !== undefined && a.terminal !== signedTerminal) {
        return fail("terminal_mismatch", signedTerminal
          ? "The owner signed this answer as final, so it cannot be sent as an interim reply."
          : "The owner did not sign this answer as final, so it cannot settle the question.");
      }
      a.terminal = signedTerminal;
      contextPtr = { sessionId: "svc:user", cwd: "", transcriptPath: "", card, cardParent, askerSession };
    }
    if (!origin) {
      const msg = original;
      if (msg) {
        // An inform's RECIPIENT may reply — it threads a correlated response back
        // to the author without any of the ask machinery (informs never open an
        // awaiting, so nothing is owed, nudged, or chased). The author continuing
        // their own inform, or a response, still steers to send.
        if (msg.kind === "inform" && msg.fromAlias !== a.from) {
          return this.replyToInform(
            { from: a.from, corrId: a.corrId, body: a.body, status: a.status, errorCode: a.errorCode, terminal: a.terminal, cc: a.cc },
            msg,
            stamp,
          );
        }
        const other = msg.fromAlias === a.from ? msg.toAlias : msg.fromAlias;
        // Suggest only a command that would currently succeed: a broadcast or a
        // project mailbox is never a registered peer alias (they'd hit the pruned
        // branch and get advice that cannot work), and a pruned alias gets lane
        // addressing instead of a dead end (papercuts 4b + gate finding 1).
        const cont =
          other === "*"
            ? `to continue the thread, broadcast again: claude-ipc send --to "*" --from ${a.from} "<your message>"`
            : isProjectAddress(other)
              ? `to continue the thread in that lane: claude-ipc send --to-project ${projectPath(other)} --from ${a.from} "<your message>"`
              : this.registry.list().some((p) => p.alias === other)
                ? `to continue the thread, send: claude-ipc send --to ${other} --from ${a.from} "<your message>"`
                : `"${other}" is no longer registered — reach their lane instead: claude-ipc send --to-project <their repo dir> --from ${a.from} "<your message>"`;
        return fail(
          "not_an_ask",
          `${a.corrId} is ${msg.kind === "inform" ? "an" : "a"} ${msg.kind}${msg.kind === "inform" ? " you sent" : ""}, not a question you can answer — ${cont}`,
        );
      }
      return fail("no_origin", `no message with id ${a.corrId}`);
    }
    const aw = this.backend.getAwaiting(a.corrId);
    // Only an explicit cancel refuses — a real late answer beats a provisional
    // timeout. And refuse LOUDLY with the way out: `ok({dropped:true})` once binned
    // a composed reply while reading as success (a field agent lost its report to
    // that, twice in one day). The dead ask's pending copy is consumed so it stops nagging.
    if (aw?.closed && aw.closedReason === "cancelled") {
      this.backend.markConsumed(a.corrId, a.from);
      if (isProjectAddress(origin.toAlias)) this.backend.markConsumed(a.corrId, origin.toAlias);
      return fail(
        "ask_cancelled",
        `${origin.fromAlias} cancelled ${a.corrId} — your reply was NOT delivered, and no reply is owed. ` +
          `If the answer still matters, send it directly: claude-ipc send --to ${origin.fromAlias} --from ${a.from} "<your answer>"`,
      );
    }
    // An answer with no words is not an answer. Acking an empty reply as `terminal:true`
    // told the sender they'd been answered while delivering zero bytes. Checked AFTER
    // the cancellation above: "the ask is dead" outranks "your body is empty" — the
    // composer should learn there's nothing to answer before they fix the body and
    // retry into the same refusal. An error reply may be body-less (errorCode carries it).
    if (a.status !== "error" && !(a.body ?? "").trim()) {
      return fail("empty_reply", "a reply needs a body — nothing was delivered. (The body is positional: reply <id> --from <you> \"<answer>\")");
    }
    const terminal = a.terminal ?? true;
    const late = aw?.closed === true;
    const group = groupNow(this.backend, origin, terminal ? origin.toAlias : undefined);
    if (group || a.cc) {
      contextPtr = { sessionId: "", cwd: "", transcriptPath: "", ...contextPtr, ...(group ? { group } : {}), ...(a.cc ? { cc: true } : {}) };
    }
    contextPtr = withSenderLabel(contextPtr, a.sender, this.registry.get(a.from));
    const resp = makeMessage({
      id: this.newId(),
      kind: "response",
      fromAlias: a.from,
      toAlias: origin.fromAlias,
      ts: this.now(),
      corrId: a.corrId,
      status: a.status ?? "ok",
      errorCode: a.errorCode ?? null,
      terminal,
      body: a.body ?? "",
      conversationId: origin.conversationId,
      senderAuthenticated: !stamp,
      contextPtr,
    });
    // Settle nothing the asker could never read: the stored response carries the question's
    // first line as well as the answer, so it can outgrow a delivery frame that each half fit.
    const copies = a.cc ? this.copiesOf(resp) : [];
    if ([resp, ...copies].some((m) => !fitsDelivery(this.deliveryRole(m, m.toAlias)))) {
      return fail("oversize", "This reply would be too large to deliver. Nothing was delivered and the question stays open; send a shorter reply.");
    }
    const capped = this.overDeviceCap(a.from, "delivered", 1 + copies.length);
    if (capped) return capped;
    const delivered = this.backend.withDeliveryTransaction(() => {
      if (card?.nonce && !this.backend.claimReplyNonce(card.nonce)) return false;
      this.backend.append(resp);
      this.backend.enqueue(resp.id, origin.fromAlias);
      this.storeCopies(copies);
      if (terminal && (aw === null || !aw.closed)) this.backend.closeAwaiting(origin.id, "responded");
      // A partial ("on it, 20 min") leaves the ask open on purpose. It is still an
      // answer, so the recipient stops being chased — nudging someone who just told you
      // they're working on it is a claim about their state that their own reply refutes.
      if (!terminal) this.settleOrDefer(origin);
      // Answering consumes the replier's own still-queued copy of the ask, or the
      // turn-end push keeps reminding about an answered request (found live 2026-07-10).
      this.backend.markConsumed(origin.id, resp.fromAlias);
      // An ask delivered to a SIBLING alias of the replier (one session) is consumed
      // there too, or the addressed alias keeps showing an answered ask as owed.
      const fromSid = this.registry.get(resp.fromAlias)?.sessionId ?? null;
      if (
        fromSid &&
        origin.toAlias !== resp.fromAlias &&
        !isProjectAddress(origin.toAlias) &&
        this.registry.get(origin.toAlias)?.sessionId === fromSid
      ) {
        this.backend.markConsumed(origin.id, origin.toAlias);
      }
      // A project-addressed ask has its delivery row under the proj: address,
      // not the replier's alias — consume that too, or every other member keeps
      // seeing an already-answered ask as pending.
      if (isProjectAddress(origin.toAlias)) this.backend.markConsumed(origin.id, origin.toAlias);
      return true;
    });
    if (!delivered) return fail("nonce_used", "This answer nonce has already been used.");
    this.notify(origin.fromAlias);
    for (const copy of copies) this.notify(copy.toAlias);
    // Say who the answer is waiting on if the asker has gone dark — a reply into
    // a dead session's mailbox reads as delivered while nobody may ever read it.
    const asker = this.registry.get(origin.fromAlias);
    return ok({
      msgId: resp.id,
      terminal,
      late,
      asker: asker ? { status: asker.status, lastSeen: asker.lastSeen } : undefined,
      ...(a.cc ? { copiedTo: copies.map((copy) => copy.toAlias) } : {}),
    });
  }

  /**
   * An answer again, once for each other agent in its conversation.
   *
   * The asker, the replier, the owner and project mailboxes get none: everyone else is a
   * session that wrote or was written to. The first line says no reply is needed, which is
   * what keeps an answer holding a question from being owed by everybody who gets a copy.
   * An answer to or from another machine crosses by itself, and the broker there copies it to
   * that machine's agents, so they get none from here.
   */
  private copiesOf(resp: Message): Message[] {
    if (!resp.conversationId) return [];
    const { group: _group, cc: _cc, ...ptr } = resp.contextPtr ?? { sessionId: "", cwd: "", transcriptPath: "" };
    const session = (alias: string): string | undefined => this.registry.get(alias)?.sessionId;
    const had = new Set([session(resp.fromAlias), session(resp.toAlias), session("user"), undefined]);
    const machine = (alias: string): string | null => awayOf(this.registry.get(alias)?.caps);
    const crossesTo = new Set([machine(resp.fromAlias), machine(resp.toAlias)].filter((name) => name !== null));
    const copies: Message[] = [];
    for (const name of this.backend.history({ conversationId: resp.conversationId }).flatMap((m) => [m.fromAlias, m.toAlias])) {
      const sid = session(name);
      if (had.has(sid) || crossesTo.has(machine(name) ?? "")) continue;
      had.add(sid);
      copies.push(makeMessage({
        id: this.newId(),
        kind: "inform",
        fromAlias: resp.fromAlias,
        toAlias: name,
        ts: resp.ts,
        body: `Copy of ${resp.fromAlias}'s answer to ${resp.toAlias}. No reply needed.\n\n${resp.body}`,
        conversationId: resp.conversationId,
        senderAuthenticated: resp.senderAuthenticated,
        contextPtr: { ...ptr, copyOf: resp.id },
      }));
    }
    return copies;
  }

  private storeCopies(copies: Message[]): void {
    for (const copy of copies) {
      this.backend.append(copy);
      this.backend.enqueue(copy.id, copy.toAlias);
    }
  }

  /**
   * Thread an answer onto an inform (owner-ruled): the recipient's response is
   * correlated and delivered, but nothing is owed — informs have no awaiting,
   * so no deadline, nudge, or release machinery ever runs for these.
   */
  private replyToInform(
    a: { from: string; corrId: string; body?: string; status?: Status; errorCode?: ErrorCode; terminal?: boolean; cc?: boolean },
    origin: Message,
    stamp: ContextPtr | null,
  ): Response {
    // only someone the inform was actually delivered to (or a project member) has standing
    const bad = this.notActable(a.corrId, a.from);
    if (bad) return bad;
    // Same exemption as the ask path: an error reply may be body-less because
    // its errorCode carries the meaning; a normal answer with no words is not
    // an answer.
    if (a.status !== "error" && !(a.body ?? "").trim()) {
      return fail("empty_reply", "a reply needs a body — nothing was delivered. (The body is positional: reply <id> --from <you> \"<answer>\")");
    }
    const resp = makeMessage({
      id: this.newId(),
      kind: "response",
      fromAlias: a.from,
      toAlias: origin.fromAlias,
      ts: this.now(),
      corrId: a.corrId,
      status: a.status ?? "ok",
      errorCode: a.errorCode ?? null,
      terminal: a.terminal ?? true,
      body: a.body ?? "",
      conversationId: origin.conversationId,
      senderAuthenticated: !stamp,
      contextPtr: a.cc
        ? { sessionId: "", cwd: "", transcriptPath: "", ...(this.deviceStamp(a.from) ?? stamp), cc: true }
        : this.deviceStamp(a.from) ?? stamp,
    });
    const copies = a.cc ? this.copiesOf(resp) : [];
    if (copies.some((m) => !fitsDelivery(this.deliveryRole(m, m.toAlias)))) {
      return fail("oversize", "This reply would be too large to copy to the others. Nothing was delivered; send a shorter reply.");
    }
    this.backend.append(resp);
    this.backend.enqueue(resp.id, origin.fromAlias);
    this.storeCopies(copies);
    // The replier has acted on the inform — their own pending copy (and a sibling
    // alias's) stops counting. Project copies stay: an inform to a directory is
    // information for everyone, and one member answering claims nothing.
    this.backend.markConsumed(a.corrId, a.from);
    const fromSid = this.registry.get(a.from)?.sessionId ?? null;
    if (fromSid && origin.toAlias !== a.from && !isProjectAddress(origin.toAlias)) {
      if (this.registry.get(origin.toAlias)?.sessionId === fromSid) this.backend.markConsumed(a.corrId, origin.toAlias);
    }
    this.notify(origin.fromAlias);
    for (const copy of copies) this.notify(copy.toAlias);
    const asker = this.registry.get(origin.fromAlias);
    return ok({
      msgId: resp.id,
      terminal: resp.terminal,
      late: false,
      asker: asker ? { status: asker.status, lastSeen: asker.lastSeen } : undefined,
      ...(a.cc ? { copiedTo: copies.map((copy) => copy.toAlias) } : {}),
    });
  }

  /** Defer a message without losing it: marked seen-and-deferred, still pending + owed. */
  private snooze(req: Request): Response {
    const a = req.args as { alias?: string; msgId?: string };
    if (!a.alias || !a.msgId) return fail("bad_args", "snooze needs alias + msgId");
    const denied = this.requireOwner(req, a.alias); // only the recipient defers
    if (denied) return denied;
    this.registry.touchByAct(a.alias);
    const bad = this.notActable(a.msgId, a.alias);
    if (bad) return bad;
    this.backend.markSurfaced(a.msgId, a.alias);
    // Deliberately deferring an ask is a kind of answer: stop nudging them about it.
    // The SENDER's deadline is untouched — when to stop waiting is their call, and a
    // recipient must not be able to extend it by snoozing.
    const snoozed = this.backend.originOf(a.msgId);
    if (snoozed) this.settleOrDefer(snoozed);
    else this.backend.deferNudge(a.msgId, this.now());
    return ok({ surfaced: true });
  }

  /**
   * What an acknowledgement does to the reminders for an ask.
   *
   * For an ordinary ask it buys the recipient one more window. For a gentle ask it
   * ends the reminders for good: the sender said one reminder at most, and the
   * recipient has now shown the ask was seen.
   */
  private settleOrDefer(origin: Message): void {
    if (origin.contextPtr?.gentle === true) this.backend.markNudged(origin.id, 1);
    else this.backend.deferNudge(origin.id, this.now());
  }

  /**
   * End messages the session has handled: they leave its boxes and stop counting as unread.
   *
   * Members may also end project notices visible to them. A message
   * someone still waits on is kept, with the reason, because ending it would hide an owed
   * answer: reply or decline settles those.
   */
  private done(req: Request): Response {
    const a = req.args as { alias?: string; msgIds?: unknown };
    if (!a.alias || !Array.isArray(a.msgIds) || !a.msgIds.every((id) => typeof id === "string")) {
      return fail("bad_args", "done needs alias + msgIds");
    }
    const denied = this.requireOwner(req, a.alias);
    if (denied) return denied;
    this.registry.touchByAct(a.alias);
    const boxes = this.sessionBoxes(a.alias);
    const waiting = new Map(this.backend.openAwaitings().map((w) => [w.originId, w.replyByS]));
    // A mailbox that stands for another machine lets go of what has crossed. The question itself stays open for the answer.
    const passedOn = awayOf(this.registry.get(a.alias)?.caps) !== null;
    const ended: string[] = [];
    const kept: { id: string; why: string }[] = [];
    for (const id of a.msgIds as string[]) {
      const msg = this.backend.get(id);
      if (!msg) {
        kept.push({ id, why: "no such message" });
        continue;
      }
      const project = isProjectAddress(msg.toAlias);
      const projectNotice = project && msg.kind === "inform" && !owesReply(msg) &&
        !!req.token && this.registry.tokenOf(a.alias) === req.token &&
        !this.requireProjectMember(req, projectPath(msg.toAlias)) && this.stillOwedBy([msg], a.alias).length > 0;
      const held = this.backend.deliveriesFor(id).filter(d => isPendingDelivery(d.state) &&
        (project ? projectNotice && d.toAlias === msg.toAlias : boxes.includes(d.toAlias)));
      if (!held.length) {
        kept.push({ id, why: "not waiting in your mailbox, or shared work that needs a reply or consent" });
        continue;
      }
      if (!passedOn && waiting.has(id) && (msg.kind === "query" || waiting.get(id) !== null)) {
        kept.push({ id, why: `${msg.fromAlias} waits for an answer: claude-ipc reply ${id}, or decline it` });
        continue;
      }
      for (const d of held) this.backend.markConsumed(id, d.toAlias);
      ended.push(id);
    }
    if (ended.length) for (const box of boxes) this.notify(box);
    return ok({ ended, kept });
  }

  /**
   * A message this alias may accept / decline / snooze — one that was actually delivered
   * to it. Without this, all three verbs ran an UPDATE keyed on (msgId, alias) that matched
   * zero rows for a wrong or mistyped id and still returned success — telling an agent it
   * consented to something that isn't there. A no-op that reports success is the worst kind.
   */
  private notActable(msgId: string, alias: string): Response | null {
    const msg = this.backend.get(msgId);
    if (!msg) return fail("no_message", `no message with id ${msgId}`);
    const deliveries = this.backend.deliveriesFor(msgId);
    const e = this.registry.get(alias);
    // A session registers several aliases, and mail is delivered to exactly one.
    // Matching on that single name refused a session acting on its OWN mail under
    // a sibling name: on 2026-09-04 two agents were sent mail at one alias, replied
    // as themselves under another, and both got not_yours. Ownership is the
    // SESSION, never the name it happened to be addressed by.
    const direct = deliveries.some(
      (d) => d.toAlias === alias || (e?.sessionId && this.registry.get(d.toAlias)?.sessionId === e.sessionId),
    );
    const viaProject = isProjectAddress(msg.toAlias) && Boolean(e?.cwd) && withinProject(e!.cwd, projectPath(msg.toAlias));
    if (!direct && !viaProject) {
      return fail("not_yours", `${msgId} was not delivered to you — you can only act on your own mail`);
    }
    return null;
  }

  /**
   * Consent to act on a request — and for project mail, take exclusive ownership of it.
   *
   * Project mail is addressed to a directory, so accepting it must be a CLAIM: exactly
   * one session can win, and the loser is told who has it rather than both starting the
   * same job. A direct request needs no claim; its recipient is already the only one.
   */
  private accept(req: Request): Response {
    const a = req.args as { alias?: string; msgId?: string };
    if (!a.alias || !a.msgId) return fail("bad_args", "accept needs alias + msgId");
    const denied = this.requireOwner(req, a.alias); // only the recipient consents
    if (denied) return denied;
    this.registry.touchByAct(a.alias);
    const bad = this.notActable(a.msgId, a.alias);
    if (bad) return bad;
    // Taking a gentle ask shows it was seen, which is all its one reminder was for.
    const asked = this.backend.originOf(a.msgId);
    if (asked?.contextPtr?.gentle === true) this.backend.markNudged(asked.id, 1);

    const origin = this.backend.get(a.msgId);
    if (origin && isProjectAddress(origin.toAlias)) {
      // A claim held by a session that has since gone offline is stale — the work went
      // unfinished. Free it so a live member can pick it up, then race for it normally.
      const holder = this.backend.projectClaim(a.msgId);
      if (holder && holder !== a.alias && !this.claimStillHeld(holder)) this.backend.releaseClaim(a.msgId);
      const won = this.backend.claimProject(a.msgId, a.alias);
      const owner = this.backend.projectClaim(a.msgId);
      if (!won) {
        return ok({
          accepted: false,
          claimedBy: owner,
          note: `"${owner}" already took ${a.msgId}. Leave it to them; nothing is owed by you.`,
        });
      }
      return ok({ accepted: true, claimedBy: a.alias, note: "It's yours. Do the work, then reply." });
    }

    this.backend.setConsent(a.msgId, a.alias, true);
    return ok({ accepted: true });
  }

  /**
   * Refuse a request. For a direct ask that is a terminal "no"; for project mail it is
   * only "not me".
   *
   * A project ask was addressed to a directory, so one member stepping back does not
   * speak for the rest: the ask stays open, everyone else still sees it, and the sender
   * is told who passed rather than being told they were refused.
   */
  private decline(req: Request): Response {
    const a = req.args as { from?: string; msgId?: string; reason?: string };
    if (!a.from || !a.msgId) return fail("bad_args", "decline needs from + msgId");
    const actor = this.checkActor(req, a.from, "declined"); // only the recipient declines
    if ("denied" in actor) return actor.denied;
    if (deviceOf(this.registry.get(a.from)?.caps)) return fail("not_allowed", "an agent on another device answers in words: use reply. Nothing was declined.");
    const stamp = this.identityStamp(actor);
    this.registry.touchByAct(a.from);
    const bad = this.notActable(a.msgId, a.from);
    if (bad) return bad;
    const origin = this.backend.originOf(a.msgId);

    if (origin && isProjectAddress(origin.toAlias)) {
      this.backend.passProject(a.msgId, this.registry.get(a.from)!.sessionId);
      if (this.backend.isAwaitingOpen(a.msgId)) {
        const note = makeMessage({
          id: this.newId(),
          kind: "inform", // NOT a terminal decline: nobody has refused this yet
          fromAlias: "ipc",
          toAlias: origin.fromAlias,
          ts: this.now(),
          corrId: a.msgId,
          status: "ok",
          errorCode: null,
          terminal: false,
          body:
            `[claude-ipc] PASSED — "${a.from}" stepped back from ${a.msgId}` +
            (a.reason ? `: ${a.reason}` : "") +
            `. It was addressed to ${projectPath(origin.toAlias)}, not to them, so it stays open for the others.`,
          conversationId: origin.conversationId,
          contextPtr: this.identityStamp(actor),
        });
        this.backend.append(note);
        this.backend.enqueue(note.id, origin.fromAlias);
        this.notify(origin.fromAlias);
      }
      return ok({ passed: true, scope: "you", note: "The ask stays open for other members of this project." });
    }

    this.backend.setConsent(a.msgId, a.from, false);
    if (origin && this.backend.isAwaitingOpen(a.msgId)) {
      const resp = makeMessage({
        id: this.newId(),
        kind: "response",
        fromAlias: a.from,
        toAlias: origin.fromAlias,
        ts: this.now(),
        corrId: a.msgId,
        status: "error",
        errorCode: "declined",
        terminal: true,
        body: a.reason ?? "",
        conversationId: origin.conversationId,
        senderAuthenticated: !stamp,
        contextPtr: stamp,
      });
      this.backend.append(resp);
      this.backend.enqueue(resp.id, origin.fromAlias);
      this.backend.closeAwaiting(a.msgId, "responded");
      this.notify(origin.fromAlias);
    }
    return ok({ declined: true });
  }

  /** Withdraw every question this session still has open in a conversation. Answers already given stay. */
  private cancelConversation(req: Request, id: string, thread: Message[]): Response {
    const me = this.aliasOfToken(req);
    if (!me) return fail("unauthorized", "a session withdraws only its own questions, and this one has no identity token. Nothing was cancelled.");
    const mine = this.sessionNames(me);
    const open = thread.filter((m) => mine.has(m.fromAlias) && this.backend.isAwaitingOpen(m.id));
    if (!open.length) return fail("nothing_open", `${me} has no open question in ${id}. Nothing was cancelled.`);
    for (const m of open) {
      const done = this.cancel({ ...req, args: { corrId: m.id } } as Request);
      if (!done.ok) return done;
    }
    return ok({ cancelled: true, conversationId: id, withdrawnFrom: open.map((m) => m.toAlias) });
  }

  /** The sender abandons an outstanding request; a later reply will be refused. */
  private cancel(req: Request): Response {
    const a = req.args as { corrId?: string };
    if (!a.corrId) return fail("bad_args", "cancel needs corrId");
    const origin = this.backend.originOf(a.corrId); // only the asker cancels their ask
    // No origin = nothing to cancel — saying `cancelled:true` about a message that
    // doesn't exist (or was never an ask) is a claim nothing backs, the same no-op-
    // reports-success class the consent verbs were cured of.
    if (!origin) {
      const msg = this.backend.get(a.corrId);
      if (msg) {
        return fail(
          "not_an_ask",
          `${a.corrId} is ${msg.kind === "inform" ? "an" : "a"} ${msg.kind} — only your own open query/request can be cancelled`,
        );
      }
      const thread = this.backend.history({ conversationId: a.corrId });
      if (thread.length) return this.cancelConversation(req, a.corrId, thread);
      return fail("no_message", `no message with id ${a.corrId} — nothing to cancel`);
    }
    const actor = this.checkActor(req, origin.fromAlias, "cancelled");
    if ("denied" in actor) return actor.denied;
    // A recipient who SAW the ask is told it was withdrawn (kind "response" so the
    // wake path carries it) rather than finding out by composing an answer into a
    // refusal; a copy never seen is consumed silently. A second cancel is a no-op.
    const wasOpen = this.backend.isAwaitingOpen(a.corrId);
    this.backend.closeAwaiting(a.corrId, "cancelled");
    if (origin && wasOpen) {
      for (const d of this.backend.deliveriesFor(a.corrId)) {
        if (d.state !== "queued" && d.state !== "delivered" && d.state !== "surfaced") continue;
        this.backend.markConsumed(a.corrId, d.toAlias);
        if (d.state === "queued") continue; // never seen — nothing to un-tell
        const note = makeMessage({
          id: this.newId(),
          kind: "response",
          fromAlias: "ipc",
          toAlias: d.toAlias,
          ts: this.now(),
          corrId: a.corrId,
          status: "ok",
          errorCode: null,
          terminal: false,
          body:
            `[claude-ipc] CANCELLED — ${origin.fromAlias} withdrew ${origin.kind} ${a.corrId}; no reply is owed. ` +
            `A reply to it now would be refused.`,
          conversationId: origin.conversationId,
          contextPtr: this.identityStamp(actor),
        });
        this.backend.append(note);
        this.backend.enqueue(note.id, d.toAlias);
        // A project mailbox has no tty of its own — badge the live sessions
        // working in that tree instead, the same way send() does.
        if (isProjectAddress(d.toAlias)) {
          for (const e of this.registry.list()) {
            if (e.status !== "offline" && withinProject(e.cwd, projectPath(d.toAlias))) this.notify(e.alias);
          }
        } else {
          this.notify(d.toAlias);
        }
      }
    }
    return ok({ cancelled: true });
  }

  /**
   * Cheap pending-count for an alias — for a tab-title segment that runs every turn.
   * `seq` rides along (P3b): a monotonic inbox-event cursor that moves on any
   * pending-set change, so a watcher can see a net-zero window the count hides.
   */
  private count(req: Request): Response {
    const a = req.args as { alias?: string; project?: string; unseen?: boolean };
    // --unseen: only queued + delivered. The `unseen: true` echo lets a client tell
    // a broker that honoured the arg from an older one that returned the total.
    const unseenOnly = (st: DeliveryState | undefined): boolean => st === "queued" || st === "delivered";
    if (a.project) {
      // Ungated like a peek — a cheap number, and openness is the anti-silo stance.
      const boxes = this.projectMailboxes(a.project);
      if (a.unseen) {
        const states = this.stateMap(boxes);
        const n = [...states.values()].filter(unseenOnly).length;
        return ok({ count: n, seq: this.backend.lastEventSeq(boxes), unseen: true });
      }
      const n = boxes.reduce((s, addr) => s + this.backend.pending(addr).length, 0);
      return ok({ count: n, seq: this.backend.lastEventSeq(boxes) });
    }
    if (!a.alias) return fail("bad_args", "count needs alias");
    // Absence is an error, never a zero: an unregistered alias has NO inbox, and
    // answering 0 is indistinguishable from an empty one — a count-gated watcher
    // whose alias got pruned would poll a void forever with no signal (observed
    // live 2026-07-22). Fail so the caller learns to re-register.
    if (!this.registry.has(a.alias)) {
      return fail("not_registered", `${a.alias} is not registered · find the name: claude-ipc who ${a.alias}`);
    }
    const denied = this.requireOwner(req, a.alias); // your own inbox size only
    if (denied) return denied;
    const boxes = this.sessionBoxes(a.alias);
    if (a.unseen) {
      const n = [...this.stateMap(boxes).values()].filter(unseenOnly).length;
      return ok({ count: n, seq: this.backend.lastEventSeq(boxes), unseen: true });
    }
    const messages = this.dedupeById(boxes.flatMap((addr) => this.backend.pending(addr)));
    return ok({ count: messages.length, seq: this.backend.lastEventSeq(boxes) });
  }

  /** alias → sid from the alias-by-sid side files, for aliases the registry no longer knows. */
  private aliasSidSideMap(): Map<string, string> {
    const out = new Map<string, string>();
    try {
      for (const name of readdirSync(config.aliasDir)) {
        if (name.endsWith(".tmp")) continue; // a rename in flight, not a mapping
        try {
          const alias = readFileSync(join(config.aliasDir, name), "utf8").trim();
          if (alias) out.set(alias, decodeURIComponent(name));
        } catch {
          // unreadable side file — skip, the registry may still resolve it
        }
      }
    } catch {
      // no alias dir yet
    }
    return out;
  }

  /**
   * One project's fabric state, session-keyed — the hub-digest contract §5.1
   * (docs/contracts/hub-digest.md). A pure peek under the Viewer Contract: serving
   * it consumes nothing, notifies nobody, and touches no liveness. Value laws:
   * sessions are the unit (aliases are labels), absence is null never 0, and an
   * obligation whose alias resolves to no session lands under `_unresolved`.
   */
  private digest(req: Request): Response {
    const a = req.args as { project?: string };
    if (!a.project) return fail("bad_args", "digest needs a project dir");
    const dir = normalizeProjectPath(a.project);
    const now = this.now();
    const roster = this.registry.list();
    const side = this.aliasSidSideMap();
    const open = this.backend.openAwaitings();

    const bySid = new Map<string, typeof roster>();
    for (const e of roster) {
      if (!e.cwd || !withinProject(e.cwd, dir)) continue;
      bySid.set(e.sessionId, [...(bySid.get(e.sessionId) ?? []), e]);
    }

    // Dead boxes of this project still holding mail — one project-scoped number,
    // repeated on every session row (the contract's orphaned_in_cwd).
    const entries = new Map(roster.map((e) => [e.alias, e]));
    let orphanedInCwd = 0;
    for (const addr of this.backend.pendingAddresses()) {
      if (isProjectAddress(addr)) continue;
      const e = entries.get(addr);
      if (e && e.status !== "offline") continue;
      if (!e?.cwd || !withinProject(e.cwd, dir)) continue;
      orphanedInCwd += this.backend.pending(addr).length;
    }

    const sessions: Record<string, unknown> = {};
    for (const [sid, members] of bySid) {
      const aliases = [...new Set(members.flatMap((m) => m.sessionAliases ?? [m.alias]))].sort();
      const pendingMsgs = this.dedupeById(aliases.flatMap((addr) => this.backend.pending(addr)));
      const chase = pendingMsgs.filter((m) => m.fromAlias === "ipc").length;
      // Owed = an ask whose origin still sits pending in the session's boxes (the
      // same rule the `owed` verb applies); ask_state carries the ledger's word.
      const owed = pendingMsgs
        .filter((m) => owesReply(m))
        .map((m) => {
          const aw = this.backend.getAwaiting(m.id);
          return {
            corr_id: m.id,
            kind: m.kind,
            age_s: Math.max(0, now - m.ts),
            reply_by_s: aw?.replyByS ?? null,
            ask_state: !aw || !aw.closed ? "open" : (aw.closedReason ?? "parked"),
          };
        });
      const waitingOn = open.filter((w) => {
        const o = this.backend.originOf(w.originId);
        return o !== null && aliases.includes(o.fromAlias);
      }).length;
      const deadlines = owed
        .filter((o) => o.ask_state === "open" && o.reply_by_s !== null)
        .map((o) => (o.reply_by_s as number) - o.age_s);
      const liveness = members.some((m) => m.status === "live")
        ? "live"
        : members.some((m) => m.status === "idle")
          ? "idle"
          : "offline";
      sessions[sid] = {
        aliases,
        role: null, // reserved until role semantics ship
        liveness_claim: liveness,
        unread: pendingMsgs.length - chase,
        owed,
        waiting_on: waitingOn,
        orphaned_in_cwd: orphanedInCwd,
        oldest_deadline_s: deadlines.length ? Math.min(...deadlines) : null,
        chase_noise_folded: chase,
      };
    }

    // Never dropped: obligations whose recipient alias resolves to no session at
    // all (registry AND side files both silent) are bucketed, machine-wide.
    const unresolved = new Set<string>();
    for (const w of open) {
      const o = this.backend.originOf(w.originId);
      if (!o || o.toAlias === "*" || isProjectAddress(o.toAlias)) continue;
      if (this.registry.get(o.toAlias) || side.has(o.toAlias)) continue;
      unresolved.add(o.toAlias);
    }
    sessions["_unresolved"] = {
      aliases: [...unresolved].sort(),
      note: "obligations whose alias has no alias-by-sid entry; bucketed, never dropped",
    };

    return ok({
      protocol_version: PROTOCOL_VERSION,
      contract_version: HUB_CONTRACT_VERSION,
      ts: new Date(now * 1000).toISOString(),
      sessions,
    });
  }

  /**
   * Every open ask on the broker plus the orphan roster — the hub-digest
   * contract §5.2. Same Viewer-Contract law as digest: a pure peek.
   */
  private asks(req: Request): Response {
    void req; // ungated, no args beyond the op itself
    const now = this.now();
    const side = this.aliasSidSideMap();
    const sidOf = (alias: string): string | null => this.registry.get(alias)?.sessionId ?? side.get(alias) ?? null;
    const NUDGE = ["none", "nudge", "last-call"] as const;

    const asks = this.backend.openAwaitings().flatMap((w) => {
      const o = this.backend.originOf(w.originId);
      if (!o) return [];
      const direct = o.toAlias !== "*" && !isProjectAddress(o.toAlias);
      const rec = direct ? this.registry.get(o.toAlias) : null;
      return [
        {
          corr_id: w.originId,
          from_alias: o.fromAlias,
          to_alias: o.toAlias,
          to_sid: direct ? sidOf(o.toAlias) : null,
          kind: o.kind,
          age_s: Math.max(0, now - o.ts),
          reply_by_s: w.replyByS,
          nudge_stage: NUDGE[w.nudgedStage],
          ask_state: "open",
          project_cwd: isProjectAddress(o.toAlias) ? projectPath(o.toAlias) : (rec?.cwd || null),
        },
      ];
    });

    const orphans: Record<string, unknown>[] = [];
    for (const addr of this.backend.pendingAddresses()) {
      if (isProjectAddress(addr)) continue;
      const e = this.registry.get(addr);
      if (e && e.status !== "offline") continue;
      if (e?.service && e.lastSeen !== 0) continue; // same as the orphans verb
      const msgs = this.backend.pending(addr);
      const chase = msgs.filter((m) => m.fromAlias === "ipc").length;
      orphans.push({
        alias: addr,
        sid: sidOf(addr),
        cwd: e?.cwd ?? null,
        real_mail: msgs.length - chase,
        chase_noise: chase,
        oldest_ts: msgs.length ? new Date(Math.min(...msgs.map((m) => m.ts)) * 1000).toISOString() : null,
      });
    }

    return ok({
      protocol_version: PROTOCOL_VERSION,
      contract_version: HUB_CONTRACT_VERSION,
      ts: new Date(now * 1000).toISOString(),
      asks,
      orphans,
    });
  }

  /** Drop offline peers idle past a window — clears the dead-session graveyard. */
  private prune(req: Request): Response {
    const a = req.args as { offlineForS?: number; windowS?: number; dryRun?: boolean };
    const window = (a.dryRun === true ? a.windowS : undefined) ?? a.offlineForS ?? 24 * 3600;
    const aliases: string[] = [];
    const n = this.registry.pruneOffline(this.now() - window, { dryRun: a.dryRun === true, names: aliases });
    return ok(a.dryRun === true ? { pruned: 0, wouldPrune: n, aliases, dryRun: true } : { pruned: n, aliases });
  }

  /**
   * Refuse a forwarded owner card the sender could not have got from the message it names.
   *
   * The receiver checks the signature itself; this closes the other gap, a peer attaching a
   * genuine card it only found by reading mail it was never part of. Null means fine.
   */
  private checkRelayedCard(from: string, ptr: ContextPtr | undefined): Response | null {
    if (!ptr || ptr.relayedCard === undefined) return null;
    const rc = ptr.relayedCard as { card?: OwnerCard; via?: unknown } | null;
    if (!rc || typeof rc !== "object" || typeof rc.via !== "string" || !rc.card || typeof rc.card !== "object") {
      return fail("bad_args", "a relayed card needs the card and the id of the message it was copied from. Nothing was sent.");
    }
    const source = this.backend.get(rc.via);
    if (!source) return fail("bad_args", `no message ${rc.via} to relay a card from. Nothing was sent.`);
    const entry = this.registry.list().find((e) => e.alias === from);
    const mine = new Set(entry?.sessionAliases ?? [from]);
    if (!this.involves(source, mine, entry?.cwd)) {
      return fail("bad_args", `you are not a party to ${rc.via}, so you cannot relay its card. Nothing was sent.`);
    }
    const original = source.contextPtr?.relayedCard?.card ?? (source.fromAlias === "user" ? source.contextPtr?.card : undefined);
    if (!original || !sameSignedCard(original, rc.card)) {
      return fail("bad_args", `${rc.via} carries no such owner card from the owner. Nothing was sent.`);
    }
    return null;
  }

  /**
   * Work out the owner quote and chain a relayed send carries, or refuse it.
   *
   * The sender names a message it was sent that carried a verified owner quote. The quote
   * is copied from that stored message and still points at the session the owner typed in.
   * The chain is rebuilt from the stored message too, so nothing the sender wrote for
   * either one is read. Null means the send is not a relay.
   */
  private resolveQuoteRelay(from: string, ptr: ContextPtr | undefined, unverified: boolean): { quote: OwnerQuote; chain: RelayHop[] } | { denied: Response } | null {
    if (!ptr || ptr.relayOf === undefined) return null;
    const refuse = (why: string): { denied: Response } => ({ denied: fail("bad_args", `${why} Nothing was sent.`) });
    if (typeof ptr.relayOf !== "string" || !ptr.relayOf) return refuse("a relay needs the id of the message to pass on.");
    if (ptr.ownerQuote || ptr.card || ptr.relayedCard) return refuse("a relay is its own proof and cannot ride with a quote or a card.");
    if (unverified) return refuse("a relay needs an authenticated sender.");
    const source = this.backend.get(ptr.relayOf);
    if (!source) return refuse(`no message ${ptr.relayOf} to relay.`);
    const entry = this.registry.list().find((e) => e.alias === from);
    const mine = new Set(entry?.sessionAliases ?? [from]);
    const projectMember = isProjectAddress(source.toAlias) && !!entry?.cwd && withinProject(entry.cwd, projectPath(source.toAlias));
    const received = this.backend.deliveriesFor(source.id).some(d =>
      mine.has(d.toAlias) || (projectMember && d.toAlias === source.toAlias));
    if (!received) return refuse(`you did not receive ${ptr.relayOf}, so you cannot relay its owner quote.`);
    const quote = source.contextPtr?.ownerQuote;
    if (!quote || source.contextPtr?.unverifiedIdentity || source.senderAuthenticated === false) {
      return refuse(`${ptr.relayOf} carries no owner quote to relay.`);
    }
    const earlier = Array.isArray(source.contextPtr?.relayChain) ? source.contextPtr!.relayChain! : [];
    const chain = [...earlier, { from: source.fromAlias, msgId: source.id }];
    if (chain.length + 1 > MAX_RELAY_HOPS) {
      return refuse(`${ptr.relayOf} has already been passed on ${earlier.length} time${earlier.length === 1 ? "" : "s"}; the owner's words travel at most ${MAX_RELAY_HOPS} hops.`);
    }
    return { quote, chain };
  }

  /** A message's full lifecycle: the message, its per-recipient deliveries, and any responses. */
  private status(req: Request): Response {
    const a = req.args as { msgId?: string; operator?: boolean };
    if (!a.msgId) return fail("bad_args", "status needs msgId");
    const message = this.backend.get(a.msgId);
    if (!message) return fail("not_found", `no message ${a.msgId}`);
    const strip = this.stripForCaller(req, a.operator === true);
    const aw = this.backend.getAwaiting(a.msgId);
    return ok({
      message: strip(message),
      // The sender's view of an answer still owed: open, answered or parked, and whether
      // the follow-up has gone out. Null when nothing was ever owed on this message.
      awaiting: aw
        ? {
            state: !aw.closed ? "open" : (aw.closedReason ?? "parked"),
            replyByS: aw.replyByS,
            followUp: (["none", "sent", "final"] as const)[aw.nudgedStage],
          }
        : null,
      deliveries: this.backend.deliveriesFor(a.msgId),
      responses: this.backend
        .history({})
        .filter((m) => m.corrId === a.msgId)
        .map(strip),
    });
  }

  /**
   * The flow, visible to any local caller — the operator's own `log`/`tail` is first-class.
   *
   * Reaching this same-uid 0700 socket already proves you own the machine, so bodies and
   * routing are yours to read; blanking them blinded the monitoring the tool exists for.
   * The transcript POINTER is the one thing not sprayed cross-session (see stripForCaller).
   */
  private history(req: Request): Response {
    const a = req.args as { peer?: string; since?: number; conversationId?: string; operator?: boolean };
    const strip = this.stripForCaller(req, a.operator === true);
    return ok({ messages: this.backend.history(a).map(strip) });
  }

  /**
   * A whole conversation: each question, who was asked, and where each of them stands.
   *
   * A read and nothing more. An answer counts when a final reply from that agent is stored,
   * because the reminder ledger still says "parked" after a late one.
   */
  private conversation(req: Request): Response {
    const a = req.args as { id?: string; operator?: boolean };
    if (!a.id) return fail("bad_args", "conversation needs an id");
    const all = this.backend.history({ conversationId: a.id }).filter((m) => !m.contextPtr?.copyOf);
    if (!all.length) return fail("not_found", `no conversation ${a.id}`);
    const strip = this.stripForCaller(req, a.operator === true);
    const here = new Set(all.map((m) => m.id));
    const asks = new Map<string, Message[]>();
    for (const m of all) {
      const opened = m.kind === "query" || m.kind === "request" || this.backend.getAwaiting(m.id) !== null;
      if (m.kind === "response" || m.fromAlias === "ipc" || (!opened && !m.contextPtr?.group)) continue;
      const key = m.contextPtr?.group?.question ?? m.id;
      asks.set(key, [...(asks.get(key) ?? []), m]);
    }
    const questions = [...asks.values()].map((copies) => ({
      from: copies[0]!.fromAlias,
      kind: copies[0]!.kind,
      ts: copies[0]!.ts,
      // Every copy holds the same words, so one the caller may read stands for all of them.
      body: (copies.map(strip).find((m) => !(m as { bodyHidden?: boolean }).bodyHidden) ?? strip(copies[0]!)).body,
      asked: copies.map((m) => {
        const replies = all.filter((r) => r.kind === "response" && r.corrId === m.id && r.fromAlias !== "ipc");
        const aw = this.backend.getAwaiting(m.id);
        const answer = replies.find((r) => r.terminal);
        const state = answer ? "answered" : aw?.closedReason === "cancelled" ? "cancelled" : aw || m.kind !== "inform" ? "waiting" : "told";
        return {
          to: m.toAlias,
          msgId: m.id,
          state,
          answeredBy: answer?.fromAlias ?? null,
          reminded: state === "waiting" && (aw?.nudgedStage ?? 0) > 0,
          replies: replies.map(strip),
        };
      }),
    }));
    return ok({
      conversationId: a.id,
      questions,
      messages: all.map(strip),
      // Settled mail is deleted after a week, so an answer can outlive its question.
      incomplete: all.some((m) => m.corrId !== null && m.corrId !== undefined && !here.has(m.corrId)),
    });
  }

  /**
   * What a caller may see of a message it isn't a party to.
   *
   * A party (sender/recipient, or a session in the message's project tree) sees
   * everything. Somebody else in the same conversation sees the words, without the
   * transcript pointer or any proof attached to them. Everyone else gets routing
   * metadata but not the body or transcript pointer — the content that turns
   * "monitor the fabric" into "read private traffic". The operator opts into the full firehose explicitly (`--operator`);
   * a confused agent's reflexive history() never carries that flag.
   */
  private static readonly HIDDEN_BODY = "[hidden: you are not a party to this message]";
  private stripForCaller(req: Request, operator: boolean): (m: Message) => Message {
    const self = this.aliasOfToken(req);
    // Resolve the caller's whole session — all its aliases + its cwd — ONCE, not
    // per message: history/status strip every row through this closure, and a
    // registry scan per row is O(rows × peers) on a long log.
    const selfEntry = self ? this.registry.list().find((e) => e.alias === self) : undefined;
    const mine = new Set(selfEntry?.sessionAliases ?? (self ? [self] : []));
    const cwd = selfEntry?.cwd;
    const threads = new Map<string, boolean>();
    const inThread = (id: string): boolean => {
      const known = threads.get(id);
      if (known !== undefined) return known;
      const party = this.isParty(this.backend.history({ conversationId: id }), mine, cwd);
      threads.set(id, party);
      return party;
    };
    return (message) => {
      const m = this.deliveryRole(message);
      if (operator) return m;
      if (self && this.involves(m, mine, cwd)) return m;
      if (self && m.conversationId && inThread(m.conversationId)) {
        const group = m.contextPtr?.group;
        return { ...m, contextPtr: group ? { sessionId: "", cwd: "", transcriptPath: "", group } : null };
      }
      // bodyHidden is the unforgeable form of the marker text (review #15)
      return { ...m, body: Router.HIDDEN_BODY, contextPtr: null, bodyHidden: true };
    };
  }

  /**
   * Was the caller's SESSION either end of the message — or a member of the
   * project it went to? Checked against every alias the session holds, not just
   * the one whose token was presented: a session addressed under one name and
   * reading under a sibling (i-dream / catch-audit-7f) is the same agent, and
   * blanking its own mail's body as "not a party" was the sibling-blindness the
   * obligation and liveness fixes already cured elsewhere.
   */
  private involves(m: Message, mine: Set<string>, cwd: string | undefined): boolean {
    if (mine.has(m.fromAlias) || mine.has(m.toAlias)) return true;
    if (m.toAlias === "*") return true;
    if (!isProjectAddress(m.toAlias)) return false;
    return Boolean(cwd && withinProject(cwd, projectPath(m.toAlias)));
  }

  /** Every name the session behind this alias answers to. */
  private sessionNames(alias: string): Set<string> {
    const sid = this.registry.get(alias)?.sessionId;
    return new Set([alias, ...(sid ? this.registry.list().filter((e) => e.sessionId === sid).map((e) => e.alias) : [])]);
  }

  /**
   * Is this session in the conversation: did it send or receive any of it, or does it work in
   * a project it was sent to? The broker's own notices and broadcasts bring nobody in.
   */
  private isParty(thread: Message[], names: Set<string>, cwd: string | undefined): boolean {
    return thread.some((m) => m.fromAlias !== "ipc" && m.toAlias !== "*" && this.involves(m, names, cwd));
  }

  /** Non-blocking peek: has a correlated reply landed in this alias's inbox yet? */
  private awaitReply(req: Request): Response {
    const a = req.args as { alias?: string; corrId?: string; untilTerminal?: boolean };
    if (!a.alias || !a.corrId) return fail("bad_args", "await needs alias + corrId");
    const denied = this.requireOwner(req, a.alias); // only the asker polls its inbox
    if (denied) return denied;
    const matches = this.backend.pending(a.alias).filter((m) => m.kind === "response" && m.corrId === a.corrId);
    // Default: wait for the FINAL (terminal) reply, skipping acks/interim updates
    // — those still surface in the inbox at the asker's turns, they just don't
    // satisfy a blocking await. untilTerminal=false returns the latest reply.
    const found = (a.untilTerminal ?? true) ? matches.find((m) => m.terminal) : matches.at(-1);
    return ok(found ? { response: this.deliveryRole(found, a.alias) } : { pending: true, updates: matches.length });
  }
}
