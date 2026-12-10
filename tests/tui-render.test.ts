/**
 * Rendered-screen checks for the dashboard's list panes: the text a person
 * reads is the text that was stored, cell for cell. Each case paints a
 * component into a real screen buffer (no terminal) and reads the cells back.
 */

import { describe, expect, test } from "bun:test";
import React from "react";
import { Box } from "ink-terminal";
import { cellAtIndex } from "ink-terminal/core";
// not in the package's public exports; this is the renderer's own off-screen paint
import { renderToScreen } from "../node_modules/ink-terminal/src/react/render-to-screen.ts";
import type { Message } from "../src/models.ts";
import { MailPeek } from "../src/tui/views/browse.tsx";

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
