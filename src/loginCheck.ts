/**
 * Check the macOS login password, so the dashboard knows the owner is the one at the keys.
 *
 * The password goes to `dscl . -authonly <user>` on stdin, never on the command line where
 * any process could read it from the process list. Nothing here stores, logs or returns it.
 */

import { userInfo } from "node:os";

/** Runs one command with the given stdin and resolves with its exit code. Swappable in tests. */
export type Runner = (argv: string[], stdin: string) => Promise<number>;

// Detached into its own session, so it has no terminal: with one, dscl prompts on the terminal
// and reads the keys there, under the dashboard, instead of reading stdin. Killed after 10s.
const spawnRunner: Runner = async (argv, stdin) => {
  const p = Bun.spawn(argv, { stdin: "pipe", stdout: "ignore", stderr: "ignore", detached: true });
  const timer = setTimeout(() => p.kill(), 10_000);
  try {
    p.stdin.write(`${stdin}\n`);
    await p.stdin.end();
    return await p.exited;
  } finally {
    clearTimeout(timer);
  }
};

/** True only when macOS accepts this password for the user running this process. */
export async function checkLoginPassword(password: string, run: Runner = spawnRunner, user: string = userInfo().username): Promise<boolean> {
  if (!password || /[\r\n]/.test(password)) return false;
  try {
    return (await run(["dscl", ".", "-authonly", user], password)) === 0;
  } catch {
    return false; // no dscl, or it could not start: never a pass
  }
}
