/**
 * The dashboard's key table: what the help overlay lists and what the footer hints name.
 *
 * `chars` are the single-character inputs a row documents. A test reads the dispatcher in
 * app.tsx and fails when it binds a character no row lists, or a row lists one nothing binds,
 * so the legend and the keys cannot drift apart unnoticed.
 */

export interface KeyRow {
  /** What the legend shows in the key column. */
  label: string;
  /** Every single-character input the dispatcher compares for this row. */
  chars: string;
  desc: string;
}

export const KEY_ROWS: KeyRow[] = [
  { label: "tab / 1-5", chars: "\t", desc: "switch view" },
  { label: "↑↓ / jk", chars: "jk", desc: "move selection" },
  { label: "g / G", chars: "gG", desc: "first / last row" },
  { label: "pgup / pgdn", chars: "", desc: "move ten rows" },
  { label: "/", chars: "/", desc: "filter roster / search log (! = regex · esc clears)" },
  { label: "y", chars: "y", desc: "copy menu for the selection" },
  { label: "v", chars: "v", desc: "fabric overview" },
  { label: "u", chars: "u", desc: "pause / resume the auto-refresh" },
  { label: "+ / -", chars: "+=-", desc: "slower / faster auto-refresh" },
  { label: "< / >", chars: "<>", desc: "roster sort: status · seen · alias · owed" },
  { label: "o", chars: "o", desc: "roster / picker: offline · log: operator bodies" },
  { label: "f", chars: "f", desc: "inbox: show only what's owed" },
  { label: "w", chars: "w", desc: "log: wrap rows to full bodies" },
  { label: "m", chars: "m", desc: "inbox: mark seen (local · never consumes)" },
  { label: "c / enter", chars: "c", desc: "compose (enter on a peer prefills them)" },
  { label: "ctrl+d / ctrl+e", chars: "", desc: "compose body: done · open $EDITOR" },
  { label: "i / →", chars: "i", desc: "focus the inbox pane (esc returns)" },
  { label: "r a d s", chars: "rads", desc: "inbox: reply · accept (asks first) · decline · snooze" },
  { label: "R", chars: "R", desc: "refresh now" },
  { label: "@", chars: "@", desc: "act as a different identity" },
  { label: "D", chars: "D", desc: "start the broker (when down)" },
  { label: "?", chars: "?", desc: "this help" },
  { label: "q / esc", chars: "qn", desc: "quit · in a panel, close it" },
];

/** The legend lines, with the refresh cadence the dashboard is actually on. */
export function helpLines(cadenceS: number): [string, string][] {
  return KEY_ROWS.map((r): [string, string] => [r.label, r.label === "R" ? `refresh now (auto every ${cadenceS}s)` : r.desc]);
}

/** Footer hints per view, most important first; the footer drops from the end. */
export const FOOTER_HINTS = {
  inbox: [["↑↓", "move"], ["r", "reply"], ["a", "accept"], ["d", "decline"], ["s", "snooze"], ["f", "owed"], ["m", "seen"], ["y", "copy"], ["esc", "back"]],
  peers: [["↑↓", "move"], ["enter", "compose"], ["y", "copy"], ["/", "filter"], ["<>", "sort"], ["o", "offline"], ["i/→", "inbox"]],
  log: [["↑↓", "move"], ["/", "search"], ["w", "wrap"], ["o", "operator bodies"], ["y", "copy"], ["tab", "views"]],
  other: [["↑↓", "move"], ["y", "copy"], ["tab", "views"], ["R", "refresh"]],
} satisfies Record<string, [string, string][]>;

/** Whether quitting should ask first: only while a panel holds text that was typed and not sent. */
export function quitNeedsConfirm(modal: { t: string; value?: string; body?: { text: string } } | null): boolean {
  if (!modal) return false;
  if (modal.t === "reply" || modal.t === "decline") return Boolean(modal.value?.trim());
  if (modal.t === "compose") return Boolean(modal.body?.text.trim());
  return false;
}
