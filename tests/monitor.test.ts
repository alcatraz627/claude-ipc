/**
 * `tail`, the live monitor: one glyph table shared with `-i`, a colour gate
 * that honours NO_COLOR, a way out that is not Ctrl-C, and no escape codes
 * written into a pipe.
 */

import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { colorEnabled, monitorSnapshot, runTail, type TailIO } from "../src/monitor.ts";
import { STATUS_GLYPH } from "../src/tui/theme.ts";

const viewer = (peers: Array<{ alias: string; status: string }>, messages: unknown[] = []) => ({
  list: async () => ({ peers: peers.map((p) => ({ cwd: "/x", lastSeen: 0, ...p })) }),
  history: async () => ({ messages }),
});

describe("monitor glyphs are the dashboard's glyphs", () => {
  test("every status draws the same mark in tail as in -i", async () => {
    const frame = await monitorSnapshot(
      viewer([
        { alias: "p-live", status: "live" },
        { alias: "p-idle", status: "idle" },
        { alias: "p-off", status: "offline" },
      ]),
      { color: false },
    );
    expect(frame).toContain(`${STATUS_GLYPH.live} p-live`);
    expect(frame).toContain(`${STATUS_GLYPH.idle} p-idle`);
    expect(frame).not.toContain("◐");
  });
});

describe("colour gate", () => {
  const tty = { stdout: true, stderr: true };
  test("on only for two terminals, no NO_COLOR, no dumb TERM", () => {
    expect(colorEnabled(tty, {})).toBe(true);
    expect(colorEnabled(tty, { NO_COLOR: "1" })).toBe(false);
    expect(colorEnabled(tty, { TERM: "dumb" })).toBe(false);
    expect(colorEnabled({ stdout: true, stderr: false }, {})).toBe(false);
    expect(colorEnabled({ stdout: false, stderr: true }, {})).toBe(false);
  });

  test("a frame carries escapes only when colour is on", async () => {
    const peers = [{ alias: "p-live", status: "live" }];
    expect(await monitorSnapshot(viewer(peers), { color: true })).toContain("\x1b[");
    expect(await monitorSnapshot(viewer(peers), { color: false })).not.toContain("\x1b[");
  });
});

describe("tail keeps a way out", () => {
  function fakeIO() {
    const stdin = Object.assign(new EventEmitter(), {
      raw: [] as boolean[],
      setRawMode(b: boolean) {
        this.raw.push(b);
      },
      resume() {},
      pause() {},
    });
    const written: string[] = [];
    const io = { stdin, stdout: { rows: 24, write: (s: string) => void written.push(s) } } as unknown as TailIO;
    return { io, stdin, written };
  }

  test("q leaves, restoring the screen and the terminal mode", async () => {
    const { io, stdin, written } = fakeIO();
    const done = runTail(viewer([{ alias: "p", status: "live" }]), { color: false }, io);
    await Bun.sleep(30);
    stdin.emit("data", Buffer.from("q"));
    expect(await done).toBe(0);
    const all = written.join("");
    expect(all).toContain("q quit"); // the footer names the exit
    expect(all).toContain("\x1b[?1049h"); // entered the alternate screen
    expect(all.endsWith("\x1b[?1049l")).toBe(true); // and left it last
    expect(stdin.raw).toEqual([true, false]);
  });

  test("two q presses delivered in one chunk still leave", async () => {
    const { io, stdin } = fakeIO();
    const done = runTail(viewer([]), { color: false }, io);
    await Bun.sleep(30);
    stdin.emit("data", Buffer.from("qq"));
    expect(await Promise.race([done, Bun.sleep(500).then(() => "still running")])).toBe(0);
  });

  test("q leaves at once while a broker read is still in flight, and the late failure is swallowed", async () => {
    const { io, stdin, written } = fakeIO();
    const stalled = {
      list: async () => ({ peers: [] }),
      history: () => new Promise<never>((_, reject) => setTimeout(() => reject(new Error("broker did not reply")), 300)),
    };
    const done = runTail(stalled, { color: false }, io);
    await Bun.sleep(30);
    stdin.emit("data", Buffer.from("q"));
    // the read has 270 ms left; leaving must not wait for it
    expect(await Promise.race([done, Bun.sleep(150).then(() => "waited for the read")])).toBe(0);
    expect(stdin.raw).toEqual([true, false]);
    expect(written.join("").endsWith("\x1b[?1049l")).toBe(true);
    await Bun.sleep(350); // the read now fails; that must not surface as an unhandled rejection
  });

  test("a full 80x24 frame keeps its first rows on screen", async () => {
    const peers = Array.from({ length: 10 }, (_, i) => ({ alias: `p${i}`, status: "live" }));
    const msgs = Array.from({ length: 10 }, (_, i) => ({
      fromAlias: "a",
      toAlias: "b",
      kind: "inform",
      corrId: null,
      status: null,
      errorCode: null,
      body: `m${i}`,
      ts: 1000 + i,
    }));
    const { io, stdin, written } = fakeIO();
    const done = runTail(viewer(peers, msgs), { color: false }, io);
    await Bun.sleep(30);
    stdin.emit("data", Buffer.from("q"));
    await done;
    const clear = "\x1b[H\x1b[2J";
    const draw = written.find((w) => w.startsWith(clear))!;
    const lines = draw.slice(clear.length).split("\n");
    // 24 rows: one more line, or a trailing newline, scrolls the top of the roster away
    expect(lines.length).toBeLessThanOrEqual(24);
    expect(lines[1]).toContain("peers (10 active");
    expect(lines.at(-1)).toContain("q quit");
  });

  test("a bare Esc leaves too, an arrow key does not", async () => {
    const { io, stdin } = fakeIO();
    let ended = false;
    const done = runTail(viewer([]), { color: false }, io).then((c) => {
      ended = true;
      return c;
    });
    await Bun.sleep(30);
    stdin.emit("data", Buffer.from("\x1b[A"));
    await Bun.sleep(30);
    expect(ended).toBe(false);
    stdin.emit("data", Buffer.from("\x1b"));
    expect(await done).toBe(0);
  });
});

describe("tail with no terminal", () => {
  test("prints one frame and exits 0, with no clear-screen code in the pipe", async () => {
    const proc = Bun.spawn(["bun", "src/cli.ts", "tail"], {
      cwd: `${import.meta.dir}/..`,
      env: { ...process.env, CLAUDE_IPC_SOCKET: `/tmp/cipc-no-such-${process.pid}.sock` },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const timer = setTimeout(() => proc.kill(), 8000);
    const code = await proc.exited;
    clearTimeout(timer);
    const out = await new Response(proc.stdout).text();
    expect(code).toBe(0);
    expect(out).toContain("broker: DOWN");
    expect(out).not.toContain("\x1b[2J");
  });
});
