/**
 * The compile gate: prove `bun build --compile` still produces a runnable
 * standalone binary now that the dashboard (React + ink-terminal) is bundled
 * in. A future bun upgrade that breaks embedding fails HERE, loudly — not at a
 * user's terminal. Builds to a throwaway dir, NEVER dist/ (launchd runs the
 * live broker from dist/claude-ipc; a test must not stage code into it).
 */

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { distMissing, FRAME_MARKERS } from "../scripts/dist-check.ts";

const repoRoot = join(import.meta.dir, "..");

test("deploy checks the installed CLI and separately configured hook targets", () => {
  const home = mkdtempSync(join(tmpdir(), "ipc-installed-"));
  const bin = join(home, ".local/bin");
  const settings = join(home, ".claude");
  const hooks = join(home, "other/hooks");
  for (const dir of [bin, settings, hooks, join(home, "other/dist")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, "cli"), FRAME_MARKERS.join("\n"));
  symlinkSync("../../cli", join(bin, "claude-ipc"));
  const hook = (name: string) => [{ hooks: [{ type: "command", command: join(hooks, name) }] }];
  writeFileSync(join(settings, "settings.json"), JSON.stringify({ hooks: { UserPromptSubmit: hook("ups.sh"), SessionStart: hook("session-start.sh") } }));
  writeFileSync(join(hooks, "ups.sh"), 'BIN="$DIR/../dist/ipc-ups"');
  writeFileSync(join(hooks, "session-start.sh"), 'BIN="$DIR/../dist/ipc-session-start"');
  const target = (name: string) => join(home, "other/dist", name);
  for (const name of ["ipc-ups", "ipc-session-start"]) writeFileSync(target(name), FRAME_MARKERS.join("\n"));
  const check = () => Bun.spawnSync(["bun", "scripts/dist-check.ts", "--deploy"], { env: { ...process.env, HOME: home } });
  expect(check().exitCode).toBe(0);
  writeFileSync(target("ipc-ups"), "old");
  expect(check().exitCode).toBe(1);
  expect(check().stderr.toString()).toContain(target("ipc-ups"));
});

test(
  "bun build --compile yields a standalone binary that runs",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "ipc-compile-gate-"));
    const out = join(dir, "claude-ipc-gate");
    try {
      const build = Bun.spawnSync(["bun", "build", "src/cli.ts", "--compile", "--outfile", out], {
        cwd: repoRoot,
      });
      expect(build.exitCode).toBe(0);
      // Run from the temp dir so a working binary proves it needs no node_modules.
      const run = Bun.spawnSync([out, "help"], { cwd: dir });
      expect(run.exitCode).toBe(0);
      expect(new TextDecoder().decode(run.stdout)).toContain("messages between Claude sessions");
      // the compiled binary carries the current message frame, and a stale one is caught
      expect(distMissing(dir, ["claude-ipc-gate"])).toEqual([]);
      writeFileSync(join(dir, "stale"), "an old build with ⟨request from a · owner quote verified⟩ only");
      expect(distMissing(dir, ["stale"])[0]?.missing).toEqual(FRAME_MARKERS);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  { timeout: 120_000 },
);
