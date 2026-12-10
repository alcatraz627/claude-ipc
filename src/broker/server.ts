/**
 * The broker process: a Unix-socket server that frames requests to the router.
 *
 * One long-lived process all sessions connect to (a Unix socket binds no TCP
 * port, dodging the multi-instance port-conflict class). Each connection is
 * short-lived and stateless beyond its frame decoder; all shared state lives in
 * the router's storage + registry. `main()` wires the real config; `startBroker`
 * is the testable core that takes a router and a socket path.
 */

import { chmodSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { config } from "../config.ts";
import { encodeResponse, FrameDecoder, type Request, type Response } from "../protocol.ts";
import type { StorageBackend } from "../storage/base.ts";
import { brokerLog } from "./log.ts";
import { Registry } from "./registry.ts";
import { Router } from "./router.ts";
import { reclaimStaleMarkers, sweepReplyDeadlines, tickSweeper } from "./sweeper.ts";
import { BadgeNotifier, ttyBadgeSink } from "../badge.ts";
import { SqliteBackend } from "../storage/sqliteBackend.ts";

export interface BrokerHandle {
  stop(): void;
  socketPath: string;
}

interface ConnData {
  dec: FrameDecoder;
  // Bytes a response wanted to send but the socket's send buffer couldn't take
  // yet. A socket write only accepts up to the kernel high-water mark (~8 KB);
  // anything past that must wait for the `drain` event, or it's silently lost.
  outbox: Uint8Array[];
  // Answers go back in request order. A password check is the one slow request, so later
  // frames on the same connection wait behind it instead of overtaking it.
  chain: Promise<void>;
}

/** What the socket serves: every request through `handle`, and the password check through `unlockOwner`. */
export type Served = Pick<Router, "handle"> & Partial<Pick<Router, "unlockOwner">>;

/** A minimal view of the bits of a Bun socket the write pump touches. */
type Writable = { write(data: Uint8Array): number; data: ConnData };

/**
 * Send everything queued for this connection, stopping the instant the socket
 * pushes back. A socket `write` returns how many bytes it actually accepted; a
 * large frame (e.g. a full `history` response) overflows the send buffer and is
 * only partially written. We keep the unsent tail at the head of the outbox and
 * resume from the `drain` event — without this, the response arrives truncated
 * and the peer's length-prefix decoder waits forever for bytes that never come.
 */
function pump(socket: Writable): void {
  const q = socket.data.outbox;
  for (let head = q[0]; head !== undefined; head = q[0]) {
    const n = socket.write(head);
    if (n < 0) {
      // Socket is closing; drop anything still queued.
      q.length = 0;
      return;
    }
    if (n >= head.byteLength) {
      q.shift();
    } else {
      q[0] = head.subarray(n); // partial write — keep the remainder, await drain
      return;
    }
  }
}

export function startBroker(opts: {
  router: Served;
  socketPath: string;
  // Called for every refused request — the broker-side record that a drop happened.
  // Without it a refusal exists only in the caller's terminal, which is how a
  // "rejected inform" became unfalsifiable a day later.
  onRefusal?: (req: Request, code: string) => void;
}): BrokerHandle {
  try {
    unlinkSync(opts.socketPath);
  } catch {
    // no stale socket to remove
  }
  const listener = Bun.listen<ConnData>({
    unix: opts.socketPath,
    socket: {
      open(socket) {
        socket.data = { dec: new FrameDecoder(), outbox: [], chain: Promise.resolve() };
      },
      data(socket, data) {
        const answer = (frame: Request, res: Response): void => {
          if (!res.ok) opts.onRefusal?.(frame, res.error.code);
          socket.data.outbox.push(encodeResponse(res));
          pump(socket);
        };
        try {
          for (const raw of socket.data.dec.push(new Uint8Array(data))) {
            const frame = raw as Request;
            const unlock = frame?.op === "unlock" ? opts.router.unlockOwner : undefined;
            socket.data.chain = socket.data.chain.then(async () => {
              let res: Response;
              try {
                res = unlock ? await unlock.call(opts.router, frame) : opts.router.handle(frame);
              } catch (e) {
                res = { ok: false, error: { code: "internal", message: e instanceof Error ? e.message : String(e) } };
              }
              answer(frame, res);
            }).catch(() => { socket.end(); });
          }
        } catch {
          // A malformed or oversized frame throws out of the decoder and desyncs
          // this length-prefixed stream — it can't be resynced. Reply with one
          // error frame (best-effort) and drop the connection. The throw must
          // never escape this callback: that would crash the whole broker.
          socket.data.outbox.push(encodeResponse({ ok: false, error: { code: "bad_frame", message: "unparseable frame" } }));
          pump(socket);
          socket.end();
          return;
        }
        pump(socket);
      },
      drain(socket) {
        pump(socket);
      },
      error(socket) {
        // A connection-level error must never crash the broker; drop its buffer.
        if (socket.data) socket.data.outbox.length = 0;
      },
      close(socket) {
        if (socket.data) socket.data.outbox.length = 0; // release any unsent frames
      },
    },
  });
  // Owner-only: another UNIX user can't even connect to the broker. This is the
  // cross-UID boundary the capability tokens assume — a world-connectable socket
  // would let another user list peers, read history, or flood the broker.
  try {
    chmodSync(opts.socketPath, 0o600);
  } catch {
    // best-effort; the socket dir is also locked down by main()
  }
  return {
    stop: () => listener.stop(true),
    socketPath: opts.socketPath,
  };
}

/** Is a process with this pid alive? (signal 0 probes existence without signalling.) */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const nowS = (): number => Math.floor(Date.now() / 1000);

/**
 * One round of housekeeping, where no single failure can take the bus down.
 *
 * Client requests were already wrapped; this timer was not, so one corrupt row killed the
 * broker and launchd restarted it into the same row, forever. A crash-loop costs every
 * agent on the machine its IPC — far worse than a sweep that misses a beat. Jobs are
 * isolated from each other, and failures are logged rather than swallowed.
 */
/**
 * A message id with room to be unique.
 *
 * 64 bits, not the old 32: at 32 a collision was a coin-flip around 65k messages, and
 * `INSERT OR IGNORE` made it silent — the new message dropped while its delivery row was
 * still written, so the recipient got the OLDER message's content under the new id.
 */
export const newMessageId = (): string => `msg-${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;

/**
 * A dead sweep timer must not silently kill housekeeping: any request past the
 * staleness window runs one sweep inline before routing. `sweep` must stamp its
 * own last-run time, or every request would re-heal.
 */
export function selfHealingSweeps(
  router: Served,
  deps: {
    now: () => number;
    staleAfterS: number;
    lastSweepAt: () => number;
    sweep: () => void;
    onHeal?: (deadS: number) => void;
  },
): Served {
  return {
    unlockOwner: router.unlockOwner?.bind(router),
    handle: (req) => {
      const silentS = deps.now() - deps.lastSweepAt();
      if (silentS > deps.staleAfterS) {
        deps.onHeal?.(silentS);
        deps.sweep();
      }
      return router.handle(req);
    },
  };
}

export function sweepOnce(deps: {
  backend: StorageBackend;
  registry: Registry;
  now: () => number;
  mkId: () => string;
  retentionS?: number;
  tombstoneS?: number;
  finalGraceS?: number;
  registryRetentionS?: number;
  onError?: (what: string, err: string) => void;
}): void {
  const { backend, registry, now, mkId } = deps;
  const retention = deps.retentionS ?? config.retentionS;
  const tombstone = deps.tombstoneS ?? config.tombstoneS;
  const grace = deps.finalGraceS ?? config.reply.finalGraceS;
  const regRetention = deps.registryRetentionS ?? config.registryRetentionS;
  const jobs: [string, () => void][] = [
    ["ttl-park/purge", () => tickSweeper(backend, now, mkId, retention, tombstone)],
    ["reply-deadlines", () => sweepReplyDeadlines(backend, now, mkId, grace)],
    ["prune-peers", () => registry.pruneOffline(now() - regRetention)],
    [
      "reclaim-markers",
      () =>
        reclaimStaleMarkers({
          blockedDir: config.blockedDir,
          aliasDir: config.aliasDir,
          hasMessage: (id) => backend.get(id) !== null,
          liveSessionIds: new Set(registry.list().map((e) => e.sessionId)),
          now: now(),
          aliasStaleS: regRetention,
        }),
    ],
  ];
  for (const [what, run] of jobs) {
    try {
      run();
    } catch (e) {
      deps.onError?.(what, e instanceof Error ? (e.stack ?? e.message) : String(e));
    }
  }
}

export function main(): void {
  // A floor under the whole daemon. Nothing here is supposed to throw, but this process
  // is the only bus every agent on the machine has, and dying costs all of them their
  // IPC — while launchd faithfully restarts us into whatever killed us. Staying up and
  // degraded beats a crash-loop; the log is what makes the degradation visible rather
  // than another silence.
  process.on("uncaughtException", (e: Error) => {
    brokerLog(config.logPath, `uncaught: ${e?.stack ?? e?.message ?? String(e)}`);
  });
  process.on("unhandledRejection", (e: unknown) => {
    brokerLog(config.logPath, `unhandled rejection: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
  });

  // Refuse to start a second broker over a live one — otherwise startBroker would
  // unlink the live socket out from under it, orphaning every connected peer.
  try {
    const existing = Number(readFileSync(config.pidPath, "utf8").trim());
    if (existing && existing !== process.pid && isAlive(existing)) {
      console.error(`[claude-ipc] broker already running (pid ${existing}); not starting a second`);
      return;
    }
  } catch {
    // no pidfile (or unreadable) → this is the first/only broker
  }
  mkdirSync(dirname(config.socketPath), { recursive: true, mode: 0o700 });
  mkdirSync(dirname(config.dbPath), { recursive: true, mode: 0o700 });
  // The pidfile's dir is NOT implied by the two above when the socket path is
  // overridden — without it the broker binds the socket, then dies writing the
  // pidfile: half-up, worse than down.
  mkdirSync(dirname(config.pidPath), { recursive: true, mode: 0o700 });
  // Tighten dirs that may already exist from a pre-0.2 install (mkdir mode is a
  // no-op on an existing dir), so the cross-UID boundary holds after upgrade.
  for (const d of [dirname(config.socketPath), dirname(config.dbPath)]) {
    try {
      chmodSync(d, 0o700);
    } catch {
      // best-effort
    }
  }
  const backend = new SqliteBackend(config.dbPath);
  const registry = new Registry(backend, nowS, config.liveness);
  // 64 bits, not 32. At 32 a collision was a coin-flip around 65k messages, and
  // `INSERT OR IGNORE` made it silent: the new message was dropped while its delivery
  // row was still written, handing the recipient the OLDER message under the new id.
  const mkId = newMessageId;
  const notifier = new BadgeNotifier(backend, registry, ttyBadgeSink, config.badge);
  const router = new Router(
    backend,
    registry,
    nowS,
    mkId,
    config.defaultTtlS,
    (alias) => notifier.update(alias),
    config.allowlist,
    config.strict,
    config.reply.byS,
    config.reply.finalGraceS,
    config.identity,
  );
  // Boot-time counts for the log only — the broker is DB-backed (every op reads
  // SQLite live), so there is no in-memory working set to rebuild: a queued
  // message simply stays queued and is claimed by the next hook. (Caveat: a
  // message claimed by a hook that then crashed before surfacing it is stuck
  // 'delivered' and not retried — at-most-once after claim, inherent to the
  // fire-and-forget injection model, not fixable without an agent-side ack.)
  const inflight = backend.replayInflight();
  // The timer is not trusted to stay alive: one died silently after ~sleep while
  // the socket kept serving, so parks/nudges/prunes/purges stopped for days
  // (2026-07-28 incident). Requests self-heal a visibly-stopped sweeper inline.
  let lastSweepAt = nowS();
  const runSweep = (): void => {
    lastSweepAt = nowS();
    sweepOnce({
      backend,
      registry,
      now: nowS,
      mkId,
      onError: (what, e) => brokerLog(config.logPath, `sweep: ${what} failed: ${e}`),
    });
  };
  const sweeper = setInterval(runSweep, config.sweepIntervalS * 1000);
  const broker = startBroker({
    router: selfHealingSweeps(router, {
      now: nowS,
      staleAfterS: Math.max(3 * config.sweepIntervalS, 30),
      lastSweepAt: () => lastSweepAt,
      sweep: runSweep,
      onHeal: (deadS) => brokerLog(config.logPath, `sweep: timer silent ${deadS}s — self-healed inline`),
    }),
    socketPath: config.socketPath,
    onRefusal: (req, code) => {
      if (req?.op === "unlock") {
        brokerLog(config.logPath, `refused op=unlock code=${code}`);
        return;
      }
      const a = (req?.args ?? {}) as Record<string, unknown>;
      const who = a.from ?? a.alias ?? "?";
      const what = a.to ?? a.corrId ?? a.msgId ?? "";
      brokerLog(config.logPath, `refused op=${req?.op} code=${code} from=${String(who)}${what ? ` re=${String(what)}` : ""}`);
    },
  });
  writeFileSync(config.pidPath, String(process.pid));
  // Shut down cleanly: stop the sweeper, release the socket, and close SQLite so
  // its WAL is checkpointed — otherwise a restart inherits a dirty WAL and a
  // stale listening socket.
  const cleanup = (): void => {
    clearInterval(sweeper);
    broker.stop();
    try {
      backend.close();
    } catch {
      // already closed
    }
    try {
      unlinkSync(config.pidPath);
    } catch {
      // already gone
    }
    brokerLog(config.logPath, "broker shutting down");
    process.exit(0);
  };
  process.on("SIGTERM", cleanup);
  process.on("SIGINT", cleanup);
  const bootLine = `broker up on ${config.socketPath} (replayed ${inflight.deliveries.length} deliveries, ${inflight.awaiting.length} awaiting)`;
  brokerLog(config.logPath, bootLine); // rotated operational record
  console.log(`[claude-ipc] ${bootLine}`); // launchd-visible liveness trace
}

if (import.meta.main) main();
