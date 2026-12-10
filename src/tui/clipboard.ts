/**
 * Put text on the system clipboard. macOS-first (pbcopy), matching where the
 * broker runs today; a failure returns false so the caller can toast an honest
 * error instead of claiming a copy that didn't happen.
 */
export async function copyToClipboard(
  text: string,
  opts: { cmd?: string[]; timeoutMs?: number } = {},
): Promise<boolean> {
  try {
    // an absolute path, so a pbcopy earlier on PATH is never the one that runs; a deadline, so a stuck one cannot hold the screen
    const proc = Bun.spawn(opts.cmd ?? ["/usr/bin/pbcopy"], { stdin: "pipe", timeout: opts.timeoutMs ?? 2000 });
    proc.stdin.write(text);
    await proc.stdin.end();
    return (await proc.exited) === 0;
  } catch {
    return false;
  }
}
