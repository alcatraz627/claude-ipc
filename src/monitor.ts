/**
 * A glanceable view of the IPC fabric: who's alive and what's flowing.
 *
 * `monitorSnapshot` renders one frame (peers + recent messages, each one terse
 * line with a timestamp and colour-coded segments); `runTail` loops it until the
 * person presses q. This is the human-facing observability surface — a dead broker shows up here rather than as a silent
 * empty inbox. Glyphs and colour names come from `glyphs.ts`, shared with `-i`.
 */

import { USER_SENTINEL } from "./authority.ts";
import type { Client } from "./client.ts";
import { kindColorName, sgr, STATUS_COLOR_NAME, STATUS_GLYPH, type PeerStatus } from "./glyphs.ts";

interface Peer {
  alias: string;
  cwd: string;
  status: string;
  lastSeen: number;
}
interface Msg {
  fromAlias: string;
  toAlias: string;
  kind: string;
  corrId: string | null;
  status: string | null;
  errorCode: string | null;
  body: string;
  bodyHidden?: boolean;
  ts: number;
}

/** Colour only on a terminal that can show it: never when NO_COLOR is set (no-color.org) or TERM is dumb. */
export function colorEnabled(
  isTTY: boolean = Boolean(process.stdout.isTTY),
  env: Record<string, string | undefined> = process.env,
): boolean {
  return isTTY && !env.NO_COLOR && env.TERM !== "dumb";
}

function clock(ts: number): string {
  const d = new Date(ts * 1000);
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

type Paint = (code: string, s: string) => string;

export interface SnapshotOpts {
  operator?: boolean;
  asAlias?: string;
  /** Force colour on or off; the default is `colorEnabled()`. */
  color?: boolean;
  /** Name the quit key in the header line, which costs no extra row. */
  quitHint?: boolean;
}

export async function monitorSnapshot(
  client: Pick<Client, "list" | "history">,
  opts: SnapshotOpts = {},
): Promise<string> {
  const on = opts.color ?? colorEnabled();
  const c: Paint = (code, s) => (on ? `\x1b[${code}m${s}\x1b[0m` : s);
  const dim = (s: string): string => c("2", s);
  const bold = (s: string): string => c("1", s);
  const statusDot = (s: string): string => {
    const st = (s in STATUS_GLYPH ? s : "offline") as PeerStatus;
    const name = STATUS_COLOR_NAME[st];
    return name ? c(sgr(name), STATUS_GLYPH[st]) : dim(STATUS_GLYPH[st]);
  };
  const kindTag = (m: Msg): string => c(sgr(kindColorName(m.kind, m.status)), m.errorCode ? `${m.kind}:${m.errorCode}` : m.kind);

  let peers: Peer[];
  try {
    peers = (await client.list()).peers as Peer[];
  } catch {
    return c("31", "broker: DOWN") + " (run `claude-ipc daemon start`)";
  }
  const all = (await client.history({}, opts.asAlias, opts.operator ?? false)).messages as Msg[];
  const recent = all.slice(-10);

  const header = dim(`claude-ipc · ${clock(Math.floor(Date.now() / 1000))}${opts.quitHint ? " · q quit" : ""}`);
  // Show the real current actors (live/idle) in full, plus the owner's mailbox, which is
  // never "live"; collapse the offline graveyard to a count so dead sessions don't bury it.
  const active = peers.filter((p) => p.status !== "offline" || p.alias === USER_SENTINEL);
  const offline = peers.length - active.length;
  const plines = active.length
    ? active.map((p) => `  ${statusDot(p.status)} ${bold(p.alias)}  ${dim(p.cwd)}`)
    : [dim("  (no active peers)")];
  if (offline) plines.push(dim(`  +${offline} offline  ·  claude-ipc prune to clear`));
  const mlines = recent.length
    ? recent.map((m) => {
        const route = `${bold(m.fromAlias)}${dim("→")}${bold(m.toAlias)}`;
        const corr = m.corrId ? " " + dim(`(re ${m.corrId})`) : "";
        return `  ${dim(clock(m.ts))}  ${route}  ${kindTag(m)}${corr}  ${dim(m.bodyHidden ? "hidden · --operator" : m.body.slice(0, 56))}`;
      })
    : [dim("  (none)")];

  return [
    header,
    bold(`peers (${active.length} active${offline ? `, ${offline} offline` : ""})`),
    ...plines,
    bold(`recent (${recent.length}/${all.length})`),
    ...mlines,
  ].join("\n");
}

/** The slice of process.stdin / process.stdout that `runTail` touches. */
export interface TailIO {
  stdin: {
    setRawMode?: (raw: boolean) => unknown;
    resume: () => unknown;
    pause: () => unknown;
    on: (ev: "data", fn: (b: Buffer) => void) => unknown;
    off: (ev: "data", fn: (b: Buffer) => void) => unknown;
  };
  stdout: { write: (s: string) => unknown };
}

// Cursor and function-key sequences: an arrow key must not read as a letter typed.
const KEY_SEQUENCE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|O.)/g;

/** True when a chunk of keystrokes holds a quit: q, Ctrl-C, or a lone Esc. */
export function isQuitChunk(chunk: string): boolean {
  if (chunk === "\x1b") return true;
  return /[qQ\x03]/.test(chunk.replace(KEY_SEQUENCE, ""));
}

/**
 * The live loop: redraw once a second on the primary screen until q, a bare
 * Esc or Ctrl-C. Raw mode is restored on every way out. Returns the exit code
 * and never ends the process.
 */
export async function runTail(
  client: Pick<Client, "list" | "history">,
  opts: SnapshotOpts = {},
  io: TailIO = { stdin: process.stdin as unknown as TailIO["stdin"], stdout: process.stdout },
): Promise<number> {
  let quit = false;
  let wake: () => void = () => {};
  const onData = (b: Buffer): void => {
    if (!isQuitChunk(b.toString())) return;
    quit = true;
    wake();
  };
  io.stdin.setRawMode?.(true);
  io.stdin.resume();
  io.stdin.on("data", onData);
  try {
    // Waits park on `wake` rather than racing a long-lived promise: every race
    // would leave a handler on it until tail ends, one more per redraw.
    for (;;) {
      // A quit must not wait on a stalled broker read; a read left behind may
      // fail later without taking tail down.
      const read = monitorSnapshot(client, { ...opts, quitHint: true });
      let frame = "";
      let failed: { error: unknown } | undefined;
      await new Promise<void>((resolve) => {
        wake = resolve;
        read.then(
          (f) => {
            frame = f;
            resolve();
          },
          (e) => {
            failed = { error: e };
            resolve();
          },
        );
      });
      if (quit) return 0;
      if (failed) throw failed.error;
      io.stdout.write(`\x1b[2J\x1b[H${frame}\n`);
      let timer: ReturnType<typeof setTimeout> | undefined;
      await new Promise<void>((resolve) => {
        wake = resolve;
        timer = setTimeout(resolve, 1000);
      });
      clearTimeout(timer);
      if (quit) return 0;
    }
  } finally {
    io.stdin.off("data", onData);
    io.stdin.setRawMode?.(false);
    io.stdin.pause();
  }
}
