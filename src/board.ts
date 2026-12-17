/**
 * The rules of the shared board that the broker, the CLI and the hooks all agree on:
 * how long a post lives, how long it may be, and how a topic name is written.
 */

import type { BoardKind } from "./models.ts";

export const BOARD_KINDS: readonly BoardKind[] = ["status", "lesson"];

/** A status says what is true now, so it goes stale fast. A lesson stays useful for a month. */
export const BOARD_DEFAULT_TTL_S: Record<BoardKind, number> = { status: 6 * 3600, lesson: 30 * 24 * 3600 };

/** No post outlives a lesson's default life, whatever --ttl says. */
export const BOARD_MAX_TTL_S = 30 * 24 * 3600;

export const BOARD_MAX_TEXT = 600;
export const BOARD_MAX_TOPIC = 48;

/** How many posts one read hands back, newest first. */
export const BOARD_READ_CAP = 200;

/**
 * A topic as stored: lowercase, words joined by single hyphens. Any text is a topic, so a
 * typo makes a new one rather than an error. A name past the limit keeps its tail, which is
 * the part that tells two folders apart. Null when nothing letter-like is left.
 */
export function normalizeTopic(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const slug = raw.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (!slug) return null;
  return slug.length > BOARD_MAX_TOPIC ? slug.slice(-BOARD_MAX_TOPIC).replace(/^-+/, "") : slug;
}

/** A post is one line: every run of whitespace, newlines included, becomes one space. */
export function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}
