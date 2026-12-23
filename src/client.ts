/**
 * The thin client every caller (MCP server, CLI, hooks) uses to reach the broker.
 *
 * It holds no state: each call opens a short-lived Unix-socket connection, writes
 * one request frame, reads one response frame, and closes. The broker is the
 * single source of truth.
 */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clearAliasEverywhere, clearAliasForSession, selfSessionId, senderLabel } from "./aliasStore.ts";
import { config } from "./config.ts";
import { deliveryContext, deviceOf, makeMessage, sessionToken, withoutRole, type BoardKind, type Message, type ContextPtr } from "./models.ts";
import type { OwnerQuote } from "./ownerProof.ts";
import { isProjectAddress, projectPath, withinProject } from "./projectAddress.ts";
import { fitsDelivery, encodeFrame, FrameDecoder, PROTOCOL_VERSION, type Op, type Request, type Response } from "./protocol.ts";
import { SqliteBackend } from "./storage/sqliteBackend.ts";

/**
 * The capability token for an alias is kept in an owner-only file. Holding the
 * file is what proves ownership: the broker issues the token at register time
 * and checks it on every op that acts as the alias. 0600 so another UNIX user
 * can't read it (the local same-user trust boundary is intentional).
 *
 * The owner's `user` name is the exception. Its token comes only from the login
 * password (`unlockOwner`), lives in the memory of the client that asked, and is
 * never written to or read from this folder, which every agent can read.
 */
const tokenFile = (dir: string, alias: string): string => join(dir, encodeURIComponent(alias));

function readToken(dir: string, alias: string): string | undefined {
  try {
    return readFileSync(tokenFile(dir, alias), "utf8").trim() || undefined;
  } catch {
    return undefined; // no token yet — the op goes out unauthenticated
  }
}

/**
 * Save a token so a reader never sees half of one: write a private temp file beside it, then rename
 * it over the old name. A crash between the two leaves the old token whole.
 */
export function writeToken(dir: string, alias: string, token: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = tokenFile(dir, alias);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, token, { mode: 0o600 });
  renameSync(tmp, file);
}

/**
 * Send one request and resolve with the broker's one response.
 *
 * Bounded by a deadline: if the broker accepts the connection but never replies
 * (a hung handler, a half-sent frame), the call rejects instead of hanging
 * forever — which lets the caller fall back to degraded mode rather than wedge.
 */
export function request(socketPath: string, req: Request, timeoutMs: number = config.requestTimeoutMs): Promise<Response> {
  return new Promise((resolve, reject) => {
    const dec = new FrameDecoder();
    let settled = false;
    let sock: { end(): void } | null = null;
    let timer: ReturnType<typeof setTimeout>;
    const settle = (fn: () => void): void => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        fn();
      }
    };
    timer = setTimeout(() => {
      settle(() => reject(new Error(`broker did not reply within ${timeoutMs}ms`)));
      sock?.end();
    }, timeoutMs);
    // A socket write only accepts up to the send-buffer watermark (~8 KB); a
    // large request (a fat message body, a long contextPtr) overflows it and is
    // written in pieces. Keep the unsent tail and resume on `drain`, or the
    // broker never receives a complete frame and this call hangs forever.
    let outbound = encodeFrame(req);
    const pump = (socket: { write(d: Uint8Array): number }): void => {
      if (outbound.byteLength === 0) return;
      const n = socket.write(outbound);
      if (n < 0) {
        settle(() => reject(new Error("connection write failed")));
        return;
      }
      outbound = outbound.subarray(n); // fully written → zero-length; partial → remainder
    };
    Bun.connect({
      unix: socketPath,
      socket: {
        open(socket) {
          if (settled) {
            socket.end(); // the deadline already fired before we connected — don't leak it
            return;
          }
          sock = socket;
          pump(socket);
        },
        drain(socket) {
          pump(socket);
        },
        data(socket, data) {
          const first = dec.push(new Uint8Array(data))[0];
          if (first !== undefined) {
            settle(() => resolve(first as Response));
            socket.end();
          }
        },
        error(_socket, err) {
          settle(() => reject(err));
        },
        close() {
          settle(() => reject(new Error("connection closed before a response")));
        },
      },
    }).catch((err: unknown) => settle(() => reject(err)));
  });
}

/**
 * A refusal from the broker, as a typed error.
 *
 * `code` is the stable branch key (per rules/error-classification: callers switch on
 * codes, never on message text); `data` is optional structured context (e.g. no_peer
 * carries the live roster). The message keeps its `code: message` shape because
 * existing callers (sessionStart's register-rejection guard) match on that prefix.
 */
export class BrokerError extends Error {
  constructor(
    public readonly code: string,
    /** The broker's words without the code in front, for a screen that shows them. */
    public readonly detail: string,
    public readonly data?: unknown,
  ) {
    super(`${code}: ${detail}`);
    this.name = "BrokerError";
  }
}

export interface RegisterInfo {
  sessionId: string;
  cwd: string;
  caps?: string[];
  pid?: number;
  tty?: string;
  service?: boolean; // a non-session identity: never heartbeats, never auto-pruned (E2)
  takeover?: boolean; // deliberately take this name from a session that is still running
}

export interface SendArgs {
  from: string;
  to: string | string[]; // several names ask each of them, as one conversation
  kind: "inform" | "query" | "request";
  body?: string;
  conversationId?: string;
  ttlS?: number;
  replyByS?: number | null; // how long before the ask gets chased; null = never, undefined = broker default
  contextPtr?: ContextPtr;
  expectReply?: boolean; // an inform the sender wants answered: the recipient owes a reply, like for a query
  wake?: boolean; // an inform that should wake an idle recipient although no answer is owed
}

/** The owner's name. Its token is never kept in the tokens folder. */
const OWNER = "user";

export class Client {
  // An owner session's token, held only in this object's memory (see unlockOwner).
  private readonly registeredTokens = new Map<string, string>();
  private ownerToken: string | undefined;
  /** Interactive callers can open an owner session before the first operation that needs one. */
  onOwnerRequired?: () => Promise<void>;

  /**
   * @param fallback if set, broker-unreachable sends/checks persist and read
   *   straight from the SQLite DB instead of throwing (degraded mode).
   */
  constructor(
    private socketPath: string,
    private fallback?: { dbPath: string },
    private tokensDir: string = config.tokensDir,
  ) {}

  /** The token this client presents when acting as `alias`: the owner session's for `user`, else the alias's file. */
  private tokenFor(alias: string): string | undefined {
    return alias === OWNER ? this.ownerToken : readToken(this.tokensDir, alias);
  }

  /**
   * Open an owner session: the broker checks the macOS login password and hands back a token.
   *
   * The token is kept in this client's memory and returned so a service that must keep it
   * (frontdesk, once at setup, with `keep`) can store it in its own place. It is never
   * written to the shared tokens folder. A wrong password throws `unauthorized`.
   */
  async unlockOwner(password: string, opts: { label?: string; keep?: boolean; ttlS?: number } = {}): Promise<string> {
    if (config.seatTokenFile !== undefined) throw new BrokerError("unauthorized", "a seat cannot unlock an owner session");
    this.forgetOwnerToken();
    const args = { password, label: opts.label, keep: opts.keep === true, ...(opts.ttlS ? { ttlS: opts.ttlS } : {}) };
    const res = await request(this.socketPath, { v: PROTOCOL_VERSION, op: "unlock", args }, 15_000);
    if (!res.ok) throw new BrokerError(res.error.code, res.error.message, res.error.data);
    const token = (res.result as { token?: unknown }).token;
    if (typeof token !== "string") throw new BrokerError("internal", "the broker opened no owner session");
    this.ownerToken = token;
    return token;
  }

  /** Act as the owner with a token frontdesk kept from its one-time unlock. Held in memory only. */
  useOwnerToken(token: string): void {
    this.ownerToken = token;
  }

  forgetOwnerToken(): void {
    this.ownerToken = undefined;
  }

  /** Does this client hold an owner session? */
  get isOwner(): boolean {
    return this.ownerToken !== undefined;
  }

  // Results are intentionally loosely typed at this boundary; callers assert shape.
  // `actingAlias` names the identity this op acts as; its capability token (if we
  // hold one) is attached so the broker can authorize ownership-bearing ops.
  private async call(op: Op, args: Record<string, unknown>, actingAlias?: string, registrationToken?: string): Promise<any> {
    const seatFile = config.seatTokenFile;
    if (seatFile !== undefined && op !== "send" && op !== "check") {
      throw new BrokerError("unauthorized", "a seat can only send or read its inbox");
    }
    if (seatFile === undefined && actingAlias === OWNER && !this.ownerToken) await this.onOwnerRequired?.();
    let res: Response;
    const token = seatFile !== undefined
      ? readFileSync(seatFile, "utf8").trim()
      : registrationToken ?? (actingAlias ? this.tokenFor(actingAlias) : undefined);
    if (seatFile !== undefined && !token?.startsWith("seat-")) throw new BrokerError("unauthorized", "invalid seat token file");
    try {
      res = await request(this.socketPath, { v: PROTOCOL_VERSION, op, args, token });
    } catch (e) {
      if (this.fallback && seatFile === undefined && !actingAlias?.includes("/") && actingAlias !== OWNER) return this.degraded(op, args);
      throw e;
    }
    if (!res.ok) throw new BrokerError(res.error.code, res.error.message, res.error.data);
    return res.result;
  }

  /**
   * Broker unreachable: keep working with reduced function. Sends persist (the
   * broker routes/reconciles them on return); checks read the durable log. Lost
   * while down: proactive push, no_peer classification, and timeout synthesis.
   *
   * In strict mode the fallback still refuses to act as an alias this client
   * holds no token for — so a forged `from` can't be persisted while the broker
   * is down. This is not a hard boundary (a process bypassing this client can
   * write the DB directly); the broker is the real authority when it's up.
   */
  private degraded(op: Op, args: Record<string, any>): unknown {
    if (config.strict) {
      const actingAlias = op === "send" ? args.from : args.alias;
      if (actingAlias && !this.tokenFor(actingAlias)) {
        throw new Error(`unauthorized: no token for "${actingAlias}" (broker down, strict mode)`);
      }
    }
    const db = new SqliteBackend(this.fallback!.dbPath);
    try {
      if (op === "send") {
        if (Array.isArray(args.to)) {
          throw new Error("Asking several agents needs the broker, and it is not answering. Nothing was sent.");
        }
        // same fail-loud contract as the broker's empty_send — degraded mode is
        // the one path that bypasses the router, and it must not re-open the
        // zero-byte hole for MCP callers while the broker is down
        if (!String(args.body ?? "").trim()) {
          throw new Error(`empty_send: a message needs a body — nothing was sent (broker down, degraded mode)`);
        }
        const id = `msg-${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`; // 64 bits — see server.mkId
        const ptr = withoutRole(args.contextPtr);
        if (ptr) {
          delete ptr.askerSession;
          delete ptr.wake;
          delete ptr.cardParent;
          delete ptr.relayChain;
          if (ptr.relayOf !== undefined) throw new Error("Relaying an owner quote needs the broker to check the message it came from");
        }
        const card = ptr?.card ?? ptr?.relayedCard?.card;
        if (card?.sig && (card.verb === "answer" || card.verb === "followup")) {
          throw new Error("A signed reply needs the broker to bind its parent conversation");
        }
        const entries = db.loadRegistry();
        const sender = entries.find((row) => row.alias === args.from);
        if (deviceOf(sender?.caps)) throw new Error("Mail from another machine needs the broker to mark it");
        const authenticated = !!sender?.token && sender.token === this.tokenFor(args.from);
        if (ptr?.ownerQuote) {
          const tokens = db.sessionTokens(ptr.ownerQuote.sessionId);
          const bound = tokens.length === 0 ? sessionToken(entries, ptr.ownerQuote.sessionId) : tokens.length === 1 ? tokens[0] : undefined;
          if (!authenticated || bound !== sender.token || sender.sessionId !== ptr.ownerQuote.sessionId) {
            throw new Error("Cannot bind the owner quote to the registered sender while the broker is down");
          }
        }
        if (args.wake && args.expectReply) throw new BrokerError("bad_args", "--wake and --expect-reply cannot be combined");
        const wake = args.kind === "inform" && args.wake === true;
        if (wake && args.to === "*") throw new BrokerError("bad_args", "--wake needs one named recipient or a project lane");
        const contextPtr = wake ? { cwd: "", sessionId: "", transcriptPath: "", ...ptr, wake: true } : ptr;
        const message = makeMessage({
          id,
          kind: args.kind,
          senderAuthenticated: authenticated,
          fromAlias: args.from,
          toAlias: args.to,
          ts: Math.floor(Date.now() / 1000),
          body: args.body ?? "",
          conversationId: args.conversationId ?? null,
          ttlS: args.ttlS ?? null,
          contextPtr: authenticated ? contextPtr : { cwd: "", sessionId: "", transcriptPath: "", ...contextPtr, unverifiedIdentity: true },
        });
        const dir = isProjectAddress(args.to) ? projectPath(args.to) : entries.find(e => e.alias === args.to)?.cwd;
        const grant = authenticated && dir ? db.loadGrants().find(g =>
          g.alias === args.from && g.role === "coordinator" && withinProject(dir, g.project)) : undefined;
        const framed = { ...message, contextPtr: deliveryContext(message, grant?.project) };
        if (!fitsDelivery(framed)) throw new BrokerError("oversize", "This message would be too large to deliver. Nothing was sent.");
        db.append(message);
        if (args.to !== "*") db.enqueue(id, args.to);
        return { msgId: id, recipients: args.to === "*" ? [] : [args.to], daemonDown: true };
      }
      const offlineMessage = (m: Message) => ({ ...m, contextPtr: deliveryContext(m) });
      if (op === "check") {
        return { messages: db.pending(args.alias, { consume: args.consume ?? false }).map(offlineMessage), daemonDown: true };
      }
      if (op === "deliver") {
        return { messages: db.claimForDelivery(args.alias, args.via ?? "hook").map(offlineMessage), daemonDown: true };
      }
      throw new Error(`broker down; "${op}" is unavailable in degraded mode`);
    } finally {
      db.close();
    }
  }

  async register(alias: string, info: RegisterInfo, sibling?: string, invokingSession = selfSessionId()): Promise<any> {
    // Present any token we already hold (proves a reconnect) and persist the one
    // the broker returns, so later ops from this and sibling processes authorize.
    const sessionDir = join(this.tokensDir, "@sessions");
    const sessionKey = "sid-" + info.sessionId;
    const localSession = info.sessionId === invokingSession || (info.service && info.sessionId === `svc:${alias}`);
    const targetToken = this.tokenFor(alias);
    const siblingToken = sibling && sibling !== OWNER ? this.tokenFor(sibling) : undefined;
    const held = alias === OWNER ? undefined : (localSession ? readToken(sessionDir, sessionKey) : undefined)
      ?? this.registeredTokens.get(info.sessionId)
      ?? (info.takeover ? siblingToken ?? targetToken : targetToken ?? siblingToken);
    // A takeover proves itself with the predecessor's own credential first, then the owner's
    // session; either may have gone stale, so a refused proof falls through to the next one.
    const proofs = info.takeover && alias !== OWNER ? [...new Set([targetToken, this.ownerToken].filter((t): t is string => !!t))] : [];
    let res: any;
    for (let i = 0; ; i++) {
      try {
        res = await this.call("register", { alias, ...info, predecessorProof: proofs[i] }, alias, held);
        break;
      } catch (e) {
        if (!(e instanceof BrokerError && e.code === "alias_taken" && i + 1 < proofs.length)) throw e;
      }
    }
    if (alias !== OWNER && typeof res?.token === "string") {
      writeToken(this.tokensDir, alias, res.token);
      if (localSession) writeToken(sessionDir, sessionKey, res.token);
      this.registeredTokens.set(info.sessionId, res.token);
    }
    // The session this name came from must stop polling its mailbox. Its hooks read the
    // binding on every turn, and the shared token file would let them keep taking the mail.
    if (res?.replaced && typeof res.previousSessionId === "string") clearAliasForSession(res.previousSessionId);
    return res;
  }
  openSeat(parent: string, name: string, peers: string[], ttlS: number): Promise<{ alias: string; tokenFile: string }> {
    return this.call("seat_open", { parent, name, peers, ttlS }, parent);
  }

  closeSeat(parent: string, name: string): Promise<{ closed: string }> {
    return this.call("seat_close", { parent, name }, parent);
  }

  /** Give up a name for good: its row and token go, unless mail is still waiting in it. */
  async release(alias: string): Promise<any> {
    const res = await this.call("release", { alias }, alias);
    clearAliasEverywhere(alias);
    if (res?.removed && alias !== OWNER) rmSync(tokenFile(this.tokensDir, alias), { force: true });
    return res;
  }
  heartbeat(alias: string): Promise<any> {
    return this.call("heartbeat", { alias }, alias);
  }
  leave(alias: string): Promise<any> {
    return this.call("leave", { alias }, alias);
  }
  send(args: SendArgs): Promise<any> {
    return this.call("send", { ...(config.senderLabel ? { sender: senderLabel() } : {}), ...args }, args.from);
  }
  private async checkMail(args: { alias?: string; project?: string; consume: boolean }, asAlias?: string): Promise<any> {
    let page = await this.call("check", args, asAlias);
    if (args.consume || !page.more) return page;

    // A peek leaves its first page pending. Resume after its last row, including
    // when another reader removed earlier rows between the two requests.
    let messages: Message[] = [];
    let restarted = false;
    while (page.more) {
      const afterId = page.messages.at(-1)?.id;
      if (!afterId) throw new BrokerError("bad_frame", "inbox page has no continuation");
      for (const row of page.messages) messages.push(row);
      try {
        page = await this.call("check", { ...args, afterId }, asAlias);
      } catch (error) {
        if (!(error instanceof BrokerError) || error.code !== "stale_page" || restarted) throw error;
        restarted = true;
        messages = [];
        page = await this.call("check", args, asAlias);
      }
    }
    return { ...page, messages: messages.concat(page.messages) };
  }

  check(alias: string, consume = false): Promise<any> {
    return this.checkMail({ alias, consume }, alias);
  }
  /** Look into any session's mailbox with the owner session's token. A peek: nothing is consumed. */
  peekAsOwner(alias: string): Promise<any> {
    return this.checkMail({ alias, consume: false }, OWNER);
  }
  deliver(alias: string, via: "hook" | "resume" | "channel"): Promise<any> {
    return this.call("deliver", { alias, via }, alias);
  }
  // Project-mailbox reads: `asAlias` is the caller's own session alias — its
  // token is what proves project membership for consuming/claiming.
  checkProject(dir: string, consume = false, asAlias?: string): Promise<any> {
    return this.checkMail({ project: dir, consume }, asAlias);
  }
  deliverProject(dir: string, via: "hook" | "resume" | "channel", asAlias: string): Promise<any> {
    return this.call("deliver", { project: dir, via }, asAlias);
  }
  countProject(dir: string, unseen = false): Promise<any> {
    return this.call("count", { project: dir, ...(unseen ? { unseen: true } : {}) });
  }
  projects(): Promise<any> {
    return this.call("projects", {});
  }
  orphans(dir?: string, triage = false): Promise<any> {
    return this.call("orphans", { ...(dir ? { project: dir } : {}), ...(triage ? { triage: true } : {}) });
  }
  supersede(old: string, by: string, from: string): Promise<any> {
    return this.call("supersede", { old, by, from }, from);
  }
  list(): Promise<any> {
    return this.call("list", {});
  }
  // `asAlias` is who is asking. Without it you still see the flow — who talked to whom —
  // but never the bodies, and never another session's transcript pointer.
  // `operator` opts into the full-machine view (every body); default false, so a
  // caller sees bodies only for messages it's a party to (or a project peer of).
  history(q: { peer?: string; since?: number; conversationId?: string } = {}, asAlias?: string, operator = false): Promise<any> {
    return this.call("history", { ...q, operator }, asAlias);
  }
  status(msgId: string, asAlias?: string, operator = false): Promise<any> {
    return this.call("status", { msgId, operator }, asAlias);
  }
  /** One question and every answer to it, or any other thread, by its conversation id. */
  conversation(id: string, asAlias?: string, operator = false): Promise<any> {
    return this.call("conversation", { id, operator }, asAlias);
  }
  count(alias: string, unseen = false): Promise<any> {
    return this.call("count", { alias, ...(unseen ? { unseen: true } : {}) }, alias);
  }
  // hub-digest contract verbs (docs/contracts/hub-digest.md) — pure peeks, ungated
  digest(dir: string): Promise<any> {
    return this.call("digest", { project: dir });
  }
  asksAll(): Promise<any> {
    return this.call("asks", {});
  }
  // The shared board. Reads are peeks; posting and dropping act as `from`.
  boardPost(args: { from: string; topic: string; kind?: BoardKind; text: string; ttlS?: number; ownerQuote?: OwnerQuote }): Promise<any> {
    return this.call("board_post", { ...args }, args.from);
  }
  boardRead(args: { alias?: string; topic?: string; all?: boolean } = {}): Promise<any> {
    return this.call("board_read", { ...args }, args.alias);
  }
  boardTopics(): Promise<any> {
    return this.call("board_topics", {});
  }
  boardDrop(from: string, id: string): Promise<any> {
    return this.call("board_drop", { from, id }, from);
  }
  // Grants change only with an owner session's token (see unlockOwner).
  grant(alias: string, project: string): Promise<any> {
    return this.call("grant", { alias, role: "coordinator", project }, OWNER);
  }
  revoke(alias: string, project?: string): Promise<any> {
    return this.call("revoke", { alias, role: "coordinator", ...(project ? { project } : {}) }, OWNER);
  }
  grants(): Promise<any> {
    return this.call("grants", {});
  }
  /** A dry run sends the real window as windowS and an unmeetable one as offlineForS, so a broker that ignores dryRun deletes nothing. */
  prune(offlineForS?: number, dryRun?: boolean): Promise<any> {
    return this.call("prune", dryRun ? { offlineForS: 1e12, windowS: offlineForS, dryRun: true } : { offlineForS });
  }
  reply(args: {
    from: string;
    corrId: string;
    contextPtr?: Partial<ContextPtr>;
    body?: string;
    terminal?: boolean;
    status?: "ok" | "error";
    errorCode?: string;
    cc?: boolean; // also send it to everyone else in the conversation
  }): Promise<any> {
    return this.call("reply", { ...(config.senderLabel ? { sender: senderLabel() } : {}), ...args }, args.from);
  }
  accept(alias: string, msgId: string): Promise<any> {
    return this.call("accept", { alias, msgId }, alias);
  }
  decline(from: string, msgId: string, reason?: string): Promise<any> {
    return this.call("decline", { from, msgId, reason }, from);
  }
  snooze(alias: string, msgId: string): Promise<any> {
    return this.call("snooze", { alias, msgId }, alias);
  }
  /** End messages in this session's own boxes. Each id comes back ended or kept with the reason. */
  done(alias: string, msgIds: string[]): Promise<{ ended: string[]; kept: { id: string; why: string }[] }> {
    return this.call("done", { alias, msgIds }, alias);
  }
  cancel(corrId: string, as?: string): Promise<any> {
    return this.call("cancel", { corrId }, as);
  }

  /**
   * Wait up to `timeoutMs` for a correlated reply, then resolve (null on timeout).
   * Polls the inbox; it is a bounded wait, not an open-ended block. By default
   * waits for the FINAL (terminal) reply — interim acks/updates still land in the
   * inbox but don't satisfy the wait. Pass untilTerminal=false to return as soon
   * as any correlated reply (incl. an ack) arrives. A reply that arrives after
   * the timeout is not lost — it surfaces in the inbox at the caller's next turn.
   */
  async awaitReply(alias: string, corrId: string, timeoutMs = 30_000, untilTerminal = true, pollMs = 50): Promise<any> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const r = await this.call("await", { alias, corrId, untilTerminal }, alias);
      if (r.response) return r.response;
      if (Date.now() >= deadline) return null;
      await new Promise((res) => setTimeout(res, pollMs));
    }
  }
}

/**
 * The Viewer Contract, typed (extensibility E1). A viewer is a read-only window
 * onto the fabric — dashboards, exporters, digests, watchers. It can look at
 * everything a client can look at and can change NOTHING: no sends, no
 * consumes, no registration, no heartbeat. The type has no mutating members,
 * so a consumer written against Viewer cannot drift into acting by accident —
 * the dashboard's politeness, promoted from discipline to compile-time law.
 */
export interface Viewer {
  list(): Promise<any>;
  peek(alias: string): Promise<any>; // check, consume forced false
  peekProject(dir: string, asAlias?: string): Promise<any>;
  history(q?: { peer?: string; since?: number; conversationId?: string }, asAlias?: string, operator?: boolean): Promise<any>;
  status(msgId: string, asAlias?: string): Promise<any>;
  projects(): Promise<any>;
  orphans(dir?: string, triage?: boolean): Promise<any>;
  count(alias: string): Promise<any>;
  countProject(dir: string): Promise<any>;
  digest(dir: string): Promise<any>;
  asksAll(): Promise<any>;
}

/**
 * Wrap an existing Client as a Viewer. The wrapper is the whole implementation.
 * In the owner's view every mailbox is peeked with the owner token rather than each session's own.
 */
export function viewerOf(c: Client, ownerView = false): Viewer {
  return {
    list: () => c.list(),
    peek: (alias) => (ownerView ? c.peekAsOwner(alias) : c.check(alias, false)),
    peekProject: (dir, asAlias) => c.checkProject(dir, false, asAlias),
    history: (q, asAlias, operator) => c.history(q ?? {}, asAlias, operator ?? false),
    status: (msgId, asAlias) => c.status(msgId, asAlias, false),
    projects: () => c.projects(),
    orphans: (dir, triage) => c.orphans(dir, triage ?? false),
    count: (alias) => c.count(alias),
    countProject: (dir) => c.countProject(dir),
    digest: (dir) => c.digest(dir),
    asksAll: () => c.asksAll(),
  };
}
