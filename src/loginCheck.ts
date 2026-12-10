/**
 * Check the macOS login password, so the broker knows the owner is the one asking.
 *
 * The password goes to `/usr/bin/dscl . -authonly <user>` on stdin, never on the command line
 * where any process could read it from the process list. The path is absolute and the
 * environment is empty, so no other program named dscl can receive the password or answer for
 * it. Nothing here stores, logs or returns the password.
 */

import { userInfo } from "node:os";

/** The one dscl that may see the password. */
export const DSCL = "/usr/bin/dscl";

/** Runs one command with the given stdin and resolves with its exit code. Swappable in tests. */
export type Runner = (argv: string[], stdin: string) => Promise<number>;

// Detached into its own session, so it has no terminal: with one, dscl prompts on the terminal
// and reads the keys there instead of reading stdin. Killed after 10s.
export const spawnRunner: Runner = async (argv, stdin) => {
  const p = Bun.spawn(argv, { stdin: "pipe", stdout: "ignore", stderr: "ignore", detached: true, env: {}, cwd: "/" });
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
    return (await run([DSCL, ".", "-authonly", user], password)) === 0;
  } catch {
    return false; // dscl could not start: never a pass
  }
}
