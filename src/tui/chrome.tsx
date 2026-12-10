/**
 * The dashboard's top and bottom rows, sized to the terminal.
 *
 * Both rows are one line tall at any width: the tab strip shortens before it wraps, and the
 * footer drops its least important hints before it cuts the exits (`? help · q quit`).
 */

import { Box, Spacer, Text } from "ink-terminal";
import { useEffect, useState } from "react";
import { theme } from "./theme.ts";

/** Below this many columns the tab strip names only the current view. */
export const NARROW_COLS = 100;

/** The terminal's width in columns, following resizes. */
export function useTermWidth(): number {
  const [cols, setCols] = useState(process.stdout.columns || 120);
  useEffect(() => {
    const onResize = (): void => setCols(process.stdout.columns || 120);
    process.stdout.on("resize", onResize);
    return () => void process.stdout.off("resize", onResize);
  }, []);
  return cols;
}

/** Cells one `key label` hint takes, without its separator. */
const hintWidth = ([k, label]: [string, string]): number => k.length + 1 + label.length;

/** The leading hints that fit in `budget` cells with their ` · ` separators; the rest are dropped. */
export function fitHints(pairs: [string, string][], budget: number): [string, string][] {
  const kept: [string, string][] = [];
  let used = 0;
  for (const p of pairs) {
    const next = used + (kept.length ? 3 : 0) + hintWidth(p);
    if (next > budget) break;
    kept.push(p);
    used = next;
  }
  return kept;
}

/** The footer keybar: accented key, dim label. Hints are click targets: a click dispatches the single-char key. */
export function KeyHints({ pairs, onKey }: { pairs: [string, string][]; onKey?: (k: string) => void }) {
  return (
    <Box flexShrink={0}>
      {pairs.map(([k, label], i) => (
        <Box key={k} onClick={onKey && k.length === 1 ? () => onKey(k) : undefined} flexShrink={0}>
          <Text dim wrap="truncate-end">
            {i > 0 ? " · " : ""}
            <Text bold color={theme.accent}>
              {k}
            </Text>
            {` ${label}`}
          </Text>
        </Box>
      ))}
    </Box>
  );
}

const EXITS: [string, string][] = [["?", "help"], ["q", "quit"]];
const PANEL_EXITS: [string, string][] = [["esc", "close"]];
const exitsWidth = (pairs: [string, string][]): number => pairs.reduce((n, p, i) => n + (i ? 3 : 0) + hintWidth(p), 0);

export interface FooterProps {
  width: number;
  /** `[3/13]`: where the cursor sits in the focused list. */
  counter: string | null;
  /** The view's hints, most important first; null while a modal owns the keys. */
  hints: [string, string][] | null;
  toast: { text: string; kind: "ok" | "err" } | null;
  /** A panel is open: the exits name what closes it, since `q` closes the panel and not the dashboard. */
  modalOpen?: boolean;
  onKey?: (k: string) => void;
}

/** The bottom row: counter, then the toast or as many hints as fit, with the exits always pinned right. */
export function FooterRow({ width, counter, hints, toast, modalOpen, onKey }: FooterProps) {
  const exits = modalOpen ? PANEL_EXITS : EXITS;
  // paddingX 1 on each side, a gap of 1 between children
  const reserved = 2 + (counter ? counter.length + 1 : 0) + exitsWidth(exits) + 2;
  const room = Math.max(0, width - reserved);
  const shown = hints ? fitHints(hints, room) : [];
  return (
    <Box paddingX={1} gap={1}>
      {counter && (
        <Box flexShrink={0}>
          <Text dim wrap="truncate-end">
            {counter}
          </Text>
        </Box>
      )}
      {toast ? (
        <Text bold color={toast.kind === "ok" ? theme.ok : theme.err} wrap="truncate-end">
          {toast.text.length > room ? `${toast.text.slice(0, Math.max(0, room - 1))}…` : toast.text}
        </Text>
      ) : hints ? (
        <KeyHints pairs={shown} onKey={onKey} />
      ) : (
        <Text dim> </Text>
      )}
      <Spacer />
      <KeyHints pairs={exits} onKey={onKey} />
    </Box>
  );
}

export interface HeaderProps {
  width: number;
  views: readonly string[];
  view: string;
  onPickView: (v: string) => void;
  paused: boolean;
  operatorBodies: boolean;
  /** Who the dashboard acts as: `owner view`, `acting as x`, an alias or `read-only`. */
  identity: string;
  /** Refresh cadence and age, or `paused`. */
  cadence: string;
}

/** The top row: name, tabs, mode tokens, identity and refresh state, on one line. */
export function HeaderRow({ width, views, view, onPickView, paused, operatorBodies, identity, cadence }: HeaderProps) {
  const narrow = width < NARROW_COLS;
  return (
    <Box paddingX={1} gap={2}>
      <Box flexShrink={0}>
        <Text bold>claude-ipc</Text>
      </Box>
      <Box gap={1} flexShrink={0}>
        {views.map((v, i) => (
          <Box key={v} onClick={() => onPickView(v)} flexShrink={0}>
            {v === view ? (
              <Text bold color={theme.accent} wrap="truncate-end">{`${i + 1}:${v.toUpperCase()}`}</Text>
            ) : (
              <Text dim wrap="truncate-end">{narrow ? String(i + 1) : `${i + 1}:${v.toUpperCase()}`}</Text>
            )}
          </Box>
        ))}
      </Box>
      {/* mode tokens: the two states that are otherwise invisible from the frame */}
      {paused && (
        <Box flexShrink={0}>
          <Text bold color={theme.warn}>
            paused
          </Text>
        </Box>
      )}
      {operatorBodies && (
        <Box flexShrink={0}>
          <Text bold color={theme.err}>
            operator-bodies
          </Text>
        </Box>
      )}
      <Spacer />
      <Text dim wrap="truncate-end">
        {identity}
      </Text>
      <Box flexShrink={0}>
        <Text dim wrap="truncate-end">
          {cadence}
        </Text>
      </Box>
    </Box>
  );
}
