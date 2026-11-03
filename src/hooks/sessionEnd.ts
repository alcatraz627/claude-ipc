/**
 * SessionEnd hook: a session that ends lets go of its names.
 *
 * Without this an ended session's aliases read as live for up to half an hour, and a
 * successor could not tell them from a session still at work. Going offline keeps the
 * row, the token and any waiting mail, so a later resume simply takes the name back.
 * Best-effort like the other hooks: it never blocks exit on a downed broker.
 */

import { Client } from "../client.ts";
import { config } from "../config.ts";
import { readHookInput } from "./shared.ts";

/** Mark offline every session alias bound to this session id. Services are never touched. */
export async function releaseSessionAliases(client: Client, sessionId: string | undefined): Promise<string[]> {
  if (!sessionId) return [];
  const peers = ((await client.list()).peers ?? []) as { alias: string; sessionId: string; service?: boolean }[];
  const mine = peers.filter((p) => p.sessionId === sessionId && !p.service).map((p) => p.alias);
  for (const alias of mine) await client.leave(alias);
  return mine;
}

export async function main(): Promise<void> {
  const input = await readHookInput();
  try {
    await releaseSessionAliases(new Client(config.socketPath), input.session_id);
  } catch (e) {
    console.error("[claude-ipc] SessionEnd:", e instanceof Error ? e.message : e);
  }
}

if (import.meta.main) void main();
