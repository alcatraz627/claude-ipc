/**
 * The one table of status glyphs and colour names that the dashboard (`-i`)
 * and the `tail` monitor both draw from, so a peer looks the same in either.
 *
 * Colours are names, not escape codes: the dashboard maps them to its own
 * palette (`ansi:green`), `tail` maps them to SGR codes with `sgr()`.
 */

export type PeerStatus = "live" | "idle" | "offline";
export type ColorName = "green" | "yellow" | "red" | "cyan" | "white";

// Glyphs must render in the common mono fonts (Menlo, SF Mono, JetBrains Mono);
// U+25D0 ◐ was tofu outside the dev terminal, so idle is U+25E6 ◦.
export const STATUS_GLYPH: Record<PeerStatus, string> = {
  live: "●",
  idle: "◦",
  offline: "○",
};

/** Offline has no colour: it is drawn dim so the graveyard does not compete. */
export const STATUS_COLOR_NAME: Record<PeerStatus, ColorName | undefined> = {
  live: "green",
  idle: "yellow",
  offline: undefined,
};

export function kindColorName(kind: string, status?: string | null): ColorName {
  if (kind === "query") return "cyan";
  if (kind === "request") return "yellow";
  if (kind === "response") return status === "error" ? "red" : "green";
  return "white";
}

const SGR: Record<ColorName, string> = { green: "32", yellow: "33", red: "31", cyan: "36", white: "37" };

/** The SGR parameter for a colour name, for surfaces that print raw ANSI. */
export const sgr = (name: ColorName): string => SGR[name];
