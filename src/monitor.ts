/**
 * A glanceable view of the IPC fabric: who's alive and what's flowing.
 *
 * `monitorSnapshot` renders one frame (peers + recent messages, each one terse
 * line with a timestamp and colour-coded segments); `runTail` loops it on an
 * alternate screen until the person presses q. This is the human-facing
 * observability surface — a dead broker shows up here rather than as a silent
 * empty inbox. Glyphs and colour names come from `glyphs.ts`, shared with `-i`.
 */

import type { Viewer } from "./client.ts";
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
  ts: number;
}

/**
 * Colour only when both stdout and stderr are terminals, NO_COLOR is unset and
 * the terminal is not "dumb": a pipe or a redirect gets plain text.
 */
export function colorEnabled(
  tty: { stdout: boolean; stderr: boolean } = { stdout: Boolean(process.stdout.isTTY), stderr: Boolean(process.stderr.isTTY) },
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (!tty.stdout || !tty.stderr) return false;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return false;
  return env.TERM !== "dumb";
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
}

export async function monitorSnapshot(
  client: Pick<Viewer, "list" | "history">,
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

  const header = dim(`claude-ipc · ${clock(Math.floor(Date.now() / 1000))}`);
  // Show the real current actors (live/idle) in full; collapse the offline
  // graveyard to a count so dead ephemeral sessions don't bury the roster.
  const active = peers.filter((p) => p.status !== "offline");
  const offline = peers.length - active.length;
  const plines = active.length
    ? active.map((p) => `  ${statusDot(p.status)} ${bold(p.alias)}  ${dim(p.cwd)}`)
    : [dim("  (no active peers)")];
  if (offline) plines.push(dim(`  +${offline} offline  ·  claude-ipc prune to clear`));
  const mlines = recent.length
    ? recent.map((m) => {
        const route = `${bold(m.fromAlias)}${dim("→")}${bold(m.toAlias)}`;
        const corr = m.corrId ? " " + dim(`(re ${m.corrId})`) : "";
        return `  ${dim(clock(m.ts))}  ${route}  ${kindTag(m)}${corr}  ${dim(m.body.slice(0, 56))}`;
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
  stdout: { rows?: number; write: (s: string) => unknown };
}

const ENTER_ALT = "\x1b[?1049h";
const LEAVE_ALT = "\x1b[?1049l";

// Cursor and function-key sequences: an arrow key must not read as a letter typed.
const KEY_SEQUENCE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|O.)/g;

/** True when a chunk of keystrokes holds a quit: q, Ctrl-C, or a lone Esc. */
export function isQuitChunk(chunk: string): boolean {
  if (chunk === "\x1b") return true;
  return /[qQ\x03]/.test(chunk.replace(KEY_SEQUENCE, ""));
}

/**
 * The live loop: redraw once a second on the alternate screen, leave on
 * q, a bare Esc or Ctrl-C. Raw mode and the screen are restored on every
 * way out, including a read that throws.
 */
export async function runTail(
  client: Pick<Viewer, "list" | "history">,
  opts: SnapshotOpts = {},
  io: TailIO = { stdin: process.stdin as unknown as TailIO["stdin"], stdout: process.stdout },
): Promise<number> {
  const on = opts.color ?? colorEnabled();
  const footer = on ? "\x1b[2mq quit · ctrl-c\x1b[0m" : "q quit · ctrl-c";
  let stop: () => void = () => {};
  const stopped = new Promise<void>((resolve) => {
    stop = resolve;
  });
  const onData = (b: Buffer): void => {
    if (isQuitChunk(b.toString())) stop();
  };
  io.stdout.write(ENTER_ALT);
  io.stdin.setRawMode?.(true);
  io.stdin.resume();
  io.stdin.on("data", onData);
  let done = false;
  void stopped.then(() => {
    done = true;
  });
  try {
    while (!done) {
      // A quit must not wait on the broker: race the read against it. A read left
      // behind is allowed to fail later without taking the process down.
      const read = monitorSnapshot(client, { ...opts, color: on });
      read.catch(() => {});
      const frame = await Promise.race([read, stopped.then(() => null)]);
      if (done || frame === null) break;
      // the footer takes the last row, and the frame is cut to what is left, so
      // the top of the roster is never what scrolls away
      const lines = frame.split("\n");
      const room = io.stdout.rows ? Math.max(1, io.stdout.rows - 1) : lines.length;
      io.stdout.write(`\x1b[H\x1b[2J${lines.slice(0, room).join("\n")}\n${footer}`);
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([stopped, new Promise<void>((r) => (timer = setTimeout(r, 1000)))]);
      clearTimeout(timer);
    }
    return 0;
  } finally {
    io.stdin.off("data", onData);
    io.stdin.setRawMode?.(false);
    io.stdin.pause();
    io.stdout.write(LEAVE_ALT);
  }
}
