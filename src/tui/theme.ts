/**
 * The dashboard's visual vocabulary: what "live" looks like, what an error
 * looks like, which glyphs mark message kinds.
 *
 * Semantic ANSI names only (`ansi:*`), never hex — the terminal's own palette
 * resolves them, so both dark and light themes look native. Glyphs and colour
 * names come from `glyphs.ts`, the same table the `tail` monitor draws from.
 */

import type { Color } from "ink-terminal/core";
import { kindColorName, STATUS_COLOR_NAME, STATUS_GLYPH, type PeerStatus } from "../glyphs.ts";

export { STATUS_GLYPH, type PeerStatus };

export const STATUS_COLOR: Record<PeerStatus, Color | undefined> = {
  live: STATUS_COLOR_NAME.live ? `ansi:${STATUS_COLOR_NAME.live}` : undefined,
  idle: STATUS_COLOR_NAME.idle ? `ansi:${STATUS_COLOR_NAME.idle}` : undefined,
  offline: undefined, // rendered dim, not colored — the graveyard shouldn't compete
};

/** Message-kind accent, matching the `tail` monitor's coloring. */
export function kindColor(kind: string, status?: string | null): Color {
  return `ansi:${kindColorName(kind, status)}`;
}

export const theme = {
  accent: "ansi:cyan", // focused borders, selected tab, the active affordance
  ok: "ansi:green",
  warn: "ansi:yellow",
  err: "ansi:red",
  selBg: "ansi:blue", // selected row background; white text on top stays legible on light & dark
} as const;
