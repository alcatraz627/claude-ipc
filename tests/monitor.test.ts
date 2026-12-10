/**
 * `tail`, the live monitor: one glyph table shared with `-i`, a colour gate
 * that honours NO_COLOR, a way out that is not Ctrl-C, and no escape codes
 * written into a pipe. It draws on the primary screen, every row of a frame.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Registry } from "../src/broker/registry.ts";
import { Router } from "../src/broker/router.ts";
import { startBroker, type BrokerHandle } from "../src/broker/server.ts";
import { run } from "../src/cli.ts";
import { colorEnabled, monitorSnapshot, runTail, type TailIO } from "../src/monitor.ts";
import { MemoryBackend } from "../src/storage/memoryBackend.ts";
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

  test("a hidden body reads as a state with the flag that shows it, not the broker's marker", async () => {
    const frame = await monitorSnapshot(
      viewer([{ alias: "p-live", status: "live" }], [
        { fromAlias: "a", toAlias: "b", kind: "inform", corrId: null, status: null, errorCode: null, body: "[hidden: you are not a party to this message]", bodyHidden: true, ts: 1000 },
      ]),
      { color: false },
    );
    expect(frame).toContain("hidden · --operator");
    expect(frame).not.toContain("not a party");
  });

  test("the owner's mailbox is listed while offline, and the count of offline rows leaves it out", async () => {
    const frame = await monitorSnapshot(
      viewer([
        { alias: "user", status: "offline" },
        { alias: "p-live", status: "live" },
        { alias: "p-off", status: "offline" },
      ]),
      { color: false },
    );
    expect(frame).toContain(`${STATUS_GLYPH.offline} user`);
    expect(frame).toContain("+1 offline");
    expect(frame).not.toContain("p-off");
  });
});

describe("colour gate", () => {
  test("on only for a terminal with NO_COLOR unset", () => {
    expect(colorEnabled(true, {})).toBe(true);
    expect(colorEnabled(true, { NO_COLOR: "1" })).toBe(false);
    expect(colorEnabled(false, {})).toBe(false);
    expect(colorEnabled(true, { TERM: "dumb" })).toBe(false);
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
    const io = { stdin, stdout: { write: (s: string) => void written.push(s) } } as unknown as TailIO;
    return { io, stdin, written };
  }

  test("q leaves, restoring the terminal mode; the screen is the primary one throughout", async () => {
    const { io, stdin, written } = fakeIO();
    const done = runTail(viewer([{ alias: "p", status: "live" }]), { color: false }, io);
    await Bun.sleep(30);
    stdin.emit("data", Buffer.from("q"));
    expect(await done).toBe(0);
    const all = written.join("");
    expect(all).toContain("q quit"); // the header names the exit
    // no alternate screen: a signal that skips cleanup then has no screen to strand
    expect(all).not.toContain("\x1b[?1049");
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
    const { io, stdin } = fakeIO();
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
    await Bun.sleep(350); // the read now fails; that must not surface as an unhandled rejection
  });

  test("a read that fails while tail is live ends it with that error, raw mode restored", async () => {
    const { io, stdin } = fakeIO();
    const broken = { list: async () => ({ peers: [] }), history: async () => Promise.reject(new Error("history refused")) };
    await expect(runTail(broken, { color: false }, io)).rejects.toThrow("history refused");
    expect(stdin.raw).toEqual([true, false]);
  });

  test("a frame taller than the terminal is drawn whole, not cut to a row budget", async () => {
    const peers = Array.from({ length: 21 }, (_, i) => ({ alias: `p${i}`, status: "live" }));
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
    const draw = written.find((w) => w.startsWith("\x1b[2J\x1b[H"))!;
    // 84e5030 wrote every row and let the terminal scroll; the messages must not be dropped
    for (let i = 0; i < 10; i++) expect(draw).toContain(`m${i}`);
    expect(draw).toContain("recent (10/10)");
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

describe("run(['tail']) is a function, not an exit", () => {
  const dir = mkdtempSync(join(tmpdir(), "ipc-tail-"));
  const socketPath = join(dir, "b.sock");
  let broker: BrokerHandle | undefined;
  afterAll(() => {
    broker?.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  test("q returns to the caller, whose finally still runs", async () => {
    const backend = new MemoryBackend();
    const registry = new Registry(backend, () => Math.floor(Date.now() / 1000), { idleS: 300, offlineS: 1800 });
    const router = new Router(backend, registry, () => Math.floor(Date.now() / 1000), () => `m-${Math.random()}`, null);
    broker = startBroker({ router, socketPath });

    // stand-ins for a terminal: both ends report a TTY, and what tail draws is captured
    const realExit = process.exit;
    const realWrite = process.stdout.write;
    const flags = ["stdin", "stdout"] as const;
    const savedTTY = flags.map((k) => Object.getOwnPropertyDescriptor(process[k], "isTTY"));
    let exited: number | undefined;
    let drew = false;
    let ranFinally = false;
    let code: number | undefined;
    process.exit = ((c?: number) => {
      exited = c ?? 0;
      throw new Error("run() ended the process");
    }) as typeof process.exit;
    process.stdout.write = ((s: string) => {
      if (String(s).includes("claude-ipc")) drew = true;
      return true;
    }) as typeof process.stdout.write;
    for (const k of flags) Object.defineProperty(process[k], "isTTY", { value: true, configurable: true });
    try {
      const pending = run(["tail"], { socketPath });
      for (let i = 0; i < 100 && !drew; i++) await Bun.sleep(30);
      process.stdin.emit("data", Buffer.from("q"));
      try {
        code = await pending;
      } finally {
        ranFinally = true;
      }
    } catch {
      // exited is the assertion below; a throw here is the planted fault or a real one
    } finally {
      process.exit = realExit;
      process.stdout.write = realWrite;
      flags.forEach((k, i) => {
        if (savedTTY[i]) Object.defineProperty(process[k], "isTTY", savedTTY[i]!);
        else delete (process[k] as { isTTY?: boolean }).isTTY;
      });
    }
    expect(exited).toBeUndefined();
    expect(ranFinally).toBe(true);
    expect(code).toBe(0);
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
