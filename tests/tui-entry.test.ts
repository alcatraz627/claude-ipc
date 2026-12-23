/**
 * The owner's door: the COMPILED binary started in a real terminal (tmux), not
 * the source under a harness. `-i` and `tail` are launched against a throwaway
 * broker and home, with no session id and no alias set, and the screen is read
 * back as text. This guards the entry path (launch, tabs, wording, the exit
 * keys). It does not stand in for a run against the live broker: the state is
 * seeded, so a claim about the owner's own screen still needs the owner's state.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Registry } from "../src/broker/registry.ts";
import { Router } from "../src/broker/router.ts";
import { startBroker, type BrokerHandle } from "../src/broker/server.ts";
import { Client } from "../src/client.ts";
import { MemoryBackend } from "../src/storage/memoryBackend.ts";

// spawnSync throws (ENOENT) when the binary is not on PATH; a machine without tmux skips
const haveTmux = ((): boolean => {
  try {
    return Bun.spawnSync(["tmux", "-V"]).exitCode === 0;
  } catch {
    return false;
  }
})();
const repoRoot = join(import.meta.dir, "..");

const dir = mkdtempSync(join(tmpdir(), "ipc-entry-"));
const bin = join(dir, "claude-ipc-entry");
const sock = join(dir, "b.sock");
const statusFile = join(dir, "exit-status");
const tmuxSock = `ipc-entry-${process.pid}`;
let broker: BrokerHandle;

// The owner's own tmux settings must not reach these sessions. A home whose config keeps
// every finished pane (remain-on-exit) stands in for the worst of them; `-f /dev/null`
// is what keeps it out, and the tests below only pass while it does.
const tmuxHome = join(dir, "tmux-home");
mkdirSync(tmuxHome, { recursive: true });
writeFileSync(join(tmuxHome, ".tmux.conf"), "set -g remain-on-exit on\n");

const tmux = (...args: string[]) =>
  Bun.spawnSync(["tmux", "-f", "/dev/null", "-L", tmuxSock, ...args], { env: { ...process.env, HOME: tmuxHome } });
const screen = (): string => new TextDecoder().decode(tmux("capture-pane", "-p", "-t", "e").stdout);
const alive = (): boolean => tmux("has-session", "-t", "e").exitCode === 0;

async function waitFor(re: RegExp, what: string, ms = 15_000): Promise<string> {
  const end = Date.now() + ms;
  let last = "";
  while (Date.now() < end) {
    last = screen();
    if (re.test(last)) return last;
    await Bun.sleep(150);
  }
  throw new Error(`never saw ${what}; the screen read:\n${last}`);
}

function launch(args: string): void {
  tmux("kill-session", "-t", "e");
  rmSync(statusFile, { force: true });
  const env = `env -u CLAUDE_CODE_SESSION_ID -u CLAUDE_IPC_ALIAS CLAUDE_IPC_HOME=${process.env.CLAUDE_IPC_HOME} CLAUDE_IPC_SOCKET=${sock}`;
  // the binary's exit status goes to a file: the pane disappearing says it ended, not how
  const r = tmux("new-session", "-d", "-s", "e", "-x", "150", "-y", "44", `${env} ${bin} ${args}; echo $? > ${statusFile}`);
  expect(r.exitCode).toBe(0);
}

/** Wait for the launched command to end, then return its exit status. */
async function exitStatus(): Promise<string> {
  for (let i = 0; i < 40 && alive(); i++) await Bun.sleep(100);
  expect(alive()).toBe(false);
  return readFileSync(statusFile, "utf8").trim();
}

describe.skipIf(!haveTmux)("the built binary, in a terminal", () => {
  beforeAll(async () => {
    const build = Bun.spawnSync(["bun", "build", "src/cli.ts", "--compile", "--outfile", bin], { cwd: repoRoot });
    expect(build.exitCode).toBe(0);
    const backend = new MemoryBackend();
    const registry = new Registry(backend, () => Math.floor(Date.now() / 1000), { idleS: 300, offlineS: 1800 });
    const router = new Router(backend, registry, () => Math.floor(Date.now() / 1000), () => `m-${Math.random()}`, null);
    broker = startBroker({ router, socketPath: sock });
    await new Client(sock).register("front-entry", { sessionId: "sid-entry", cwd: "/tmp/entry" });
  }, 180_000);

  afterAll(() => {
    tmux("kill-server");
    broker?.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  test("-i from a bare shell: picker, then a read-only roster that does not invent an inbox count", async () => {
    launch("-i");
    await waitFor(/front-entry/, "the identity picker listing the registered alias");
    tmux("send-keys", "-t", "e", "Escape");
    // The finished frame: on a busy machine the first capture can hold half the picker and half the tab.
    const peers = await waitFor(/^(?![\s\S]*act as which identity)[\s\S]*front-entry[\s\S]*inbox · no identity/, "the PEERS tab with its inbox title");
    expect(peers).toContain("front-entry");
    expect(peers).toContain("inbox · no identity");
    expect(peers).not.toContain("0 pending");
    tmux("send-keys", "-t", "e", "4");
    await waitFor(/clean fabric/, "the ORPHANS tab's empty state");
    // q leaves at once: nothing is typed and unsent, so there is nothing to confirm
    tmux("send-keys", "-t", "e", "q");
    expect(await exitStatus()).toBe("0");
  }, 60_000);

  test("bare claude-ipc, help and -V: one short page, exit 0, a version", () => {
    for (const args of [[], ["-h"], ["--help"], ["help"], ["help", "send"]]) {
      const r = Bun.spawnSync([bin, ...args], { env: { ...process.env, NO_COLOR: "1" } });
      expect(r.exitCode).toBe(0);
      const text = new TextDecoder().decode(r.stdout);
      expect(text.split("\n").length).toBeLessThanOrEqual(args[1] ? 60 : 41); // the page and its trailing newline
      expect(text).not.toContain("\x1b");
    }
    const v = Bun.spawnSync([bin, "-V"]);
    expect(v.exitCode).toBe(0);
    expect(new TextDecoder().decode(v.stdout)).toMatch(/^claude-ipc \d+\.\d+\.\d+\n$/);
  });

  test("tail: draws the roster, and q ends it", async () => {
    launch("tail");
    const frame = await waitFor(/peers \(1 active/, "the tail roster");
    expect(frame).toContain("q quit");
    tmux("send-keys", "-t", "e", "q");
    expect(await exitStatus()).toBe("0");
  }, 60_000);
});
