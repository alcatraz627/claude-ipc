/**
 * PostToolUse hook: show new mail in the middle of a turn.
 *
 * A session on a long autonomous run never gets a typed prompt, so mail would wait
 * until the run ends. This hook hands over whatever arrived since the last tool call,
 * once per message, and prints nothing when the box is empty. It has no durable-log
 * fallback on purpose: a broker that is down must never slow a tool call.
 */

import { Client } from "../client.ts";
import { config } from "../config.ts";
import { aliasFor, deliverContext, emitContext, readHookInput } from "./shared.ts";

export async function main(): Promise<void> {
  const input = await readHookInput();
  if (input.agent_id) return; // a helper's step: the mail waits for the session itself
  try {
    const client = new Client(config.socketPath);
    const ctx = await deliverContext(client, aliasFor(input), "hook", input.cwd ?? process.cwd(), input.session_id);
    if (ctx) await emitContext("PostToolUse", ctx.text, ctx);
  } catch {
    // never cost a tool call: the next prompt or turn end delivers the mail instead
  }
}

if (import.meta.main) void main();
