/**
 * Rendered-screen checks for the dashboard's list panes: the text a person
 * reads is the text that was stored, cell for cell. Each case paints a
 * component into a real screen buffer (no terminal) and reads the cells back.
 */

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import React from "react";
import { Box } from "ink-terminal";
import { cellAtIndex } from "ink-terminal/core";
import type { Message } from "../src/models.ts";
import { MailPeek } from "../src/tui/views/browse.tsx";
import { FooterRow, HeaderRow, fitHints } from "../src/tui/chrome.tsx";
import { helpLines } from "../src/tui/keys.ts";
import { Help } from "../src/tui/modals.tsx";

// The renderer's own off-screen paint is not in the package's public exports, so it is
// loaded by file path (a variable path also keeps tsc from type-checking the package source).
const paint = join(import.meta.dir, "../node_modules/ink-terminal/src/react/render-to-screen.ts");
const { renderToScreen } = (await import(paint)) as {
  renderToScreen: (el: React.ReactElement, width: number) => { screen: any; height: number };
};

function rows(el: React.ReactElement, width: number): string[] {
  const { screen, height } = renderToScreen(el, width);
  const out: string[] = [];
  for (let r = 0; r < height; r++) {
    let line = "";
    for (let c = 0; c < screen.width; c++) line += cellAtIndex(screen, r * screen.width + c).char;
    out.push(line);
  }
  return out;
}

const bodyFor = (n: number): string =>
  `repo#${n}: reviewed 259f6bf with 1 finding(s). Read them with python3 ~/.claude/scripts/hooks/pr-review-gate.py summary repo#${n}, act. No reply needed.`;

describe("MailPeek", () => {
  test("a mailbox taller than its pane still draws every visible message whole", () => {
    const msgs = Array.from({ length: 12 }, (_, i) => ({
      id: `msg-${i}`,
      kind: "inform",
      fromAlias: "sender",
      toAlias: "x",
      body: bodyFor(400 + i),
      ts: 1000,
      status: null,
    })) as unknown as Message[];
    const lines = rows(
      React.createElement(
        Box,
        { width: 64, height: 36, flexDirection: "column", borderStyle: "single", paddingX: 1 },
        React.createElement(MailPeek, { messages: msgs, nowS: 2000 }),
      ),
      64,
    ).map((l) => l.replace(/^│ /, "").replace(/ *│$/, ""));
    const text = lines.join(" ").replace(/\s+/g, " ");
    // the first two messages are fully on screen: header then the whole stored body
    expect(text).toContain(`msg-0 ${bodyFor(400)}`);
    expect(text).toContain(`msg-1 ${bodyFor(401)}`);
  });
});

describe("header and footer rows at 80 columns", () => {
  const VIEWS = ["peers", "inbox", "projects", "orphans", "log"];
  const header = (width: number) =>
    rows(
      React.createElement(HeaderRow, {
        width,
        views: VIEWS,
        view: "peers",
        onPickView: () => {},
        paused: false,
        operatorBodies: false,
        identity: "acting as security-fable",
        cadence: "every 5s · 3s",
      }),
      width,
    );
  const PEER_HINTS: [string, string][] = [["↑↓", "move"], ["enter", "compose"], ["y", "copy"], ["/", "filter"], ["<>", "sort"], ["o", "offline"], ["i/→", "inbox"]];
  const footer = (width: number) =>
    rows(React.createElement(FooterRow, { width, counter: "[1/13]", hints: PEER_HINTS, toast: null }), width);

  test("the tab strip stays on one row and keeps every view reachable", () => {
    const lines = header(80);
    expect(lines.length).toBe(1);
    const line = lines[0]!.replace(/\s+/g, " ");
    expect(line).toContain("1:PEERS 2 3 4 5");
    expect(line).toContain("acting as security-fable");
    expect(line).toContain("every 5s · 3s");
    // wide terminals still spell every tab out
    expect(header(130)[0]).toContain("2:INBOX");
  });

  test("the footer keeps the counter and the exits whole and drops hints from the end", () => {
    const lines = footer(80);
    expect(lines.length).toBe(1);
    const line = lines[0]!.replace(/\s+/g, " ");
    expect(line).toContain("[1/13]");
    expect(line).toContain("? help · q quit");
    expect(line).toContain("↑↓ move");
    expect(line).not.toContain("…");
    // a narrower strip loses hints, never the exits
    expect(footer(40)[0]).toContain("? help · q quit");
    expect(fitHints(PEER_HINTS, 23)).toEqual([["↑↓", "move"], ["enter", "compose"]]);
    expect(fitHints(PEER_HINTS, 3)).toEqual([]);
  });

  test("a toast takes the hints' place, so the exits stay on screen while it shows", () => {
    const line = rows(
      React.createElement(FooterRow, { width: 80, counter: "[1/4]", hints: PEER_HINTS, toast: { text: "read-only: @ picks an identity, then compose works", kind: "err" } }),
      80,
    )[0]!.replace(/\s+/g, " ");
    expect(line).toContain("read-only: @ picks an identity");
    expect(line).toContain("? help · q quit");
  });
});

describe("the key legend on a 24-row terminal", () => {
  test("fits between the header and footer, every line whole", () => {
    const lines = rows(React.createElement(Help, { cadenceS: 5 }), 80);
    expect(lines.length).toBeLessThanOrEqual(22); // 24 rows less the header and the footer
    const text = lines.join("\n");
    for (const [label, desc] of helpLines(5)) {
      expect(text).toContain(label);
      expect(text).toContain(desc);
    }
  });
});
