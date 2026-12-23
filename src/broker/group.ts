/** Where a question sent to several agents stands: who was asked, and who has given a final answer. */

import type { ContextPtr, Message } from "../models.ts";
import type { StorageBackend } from "../storage/base.ts";

/**
 * The standing to write on an answer or a silence notice, or undefined when one agent was asked.
 *
 * `answering` is the agent whose final answer is about to be stored. Answers are counted from
 * the messages, because the reminder ledger still says "parked" after a late one.
 */
export function groupNow(backend: StorageBackend, origin: Message, answering?: string): ContextPtr["group"] {
  const group = origin.contextPtr?.group;
  if (!group || !origin.conversationId) return undefined;
  const thread = backend.history({ conversationId: origin.conversationId });
  const final = new Set(thread.filter((r) => r.kind === "response" && r.terminal && r.fromAlias !== "ipc").map((r) => r.corrId));
  const answered = new Set(
    thread.filter((m) => m.kind !== "response" && m.contextPtr?.group?.question === group.question && final.has(m.id)).map((m) => m.toAlias),
  );
  if (answering) answered.add(answering);
  return { question: group.question, asked: group.asked, answered: group.asked.filter((name) => answered.has(name)) };
}
