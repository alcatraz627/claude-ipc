/**
 * The help pages are the front door: bare `claude-ipc`, `-h`, `--help` and `help` print one short
 * grouped page and exit 0, every command has its own page, and nothing on either page is colour
 * unless a terminal asked for it.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { COMMAND_FLAGS, run } from "../src/cli.ts";
import { mainHelp, VERBS, verbPage, VERSION, wrapWords } from "../src/help.ts";
import pkg from "../package.json" with { type: "json" };

describe("help pages", () => {
  const origLog = console.log;
  const origErr = console.error;
  let out: string[] = [];
  let err: string[] = [];
  beforeEach(() => {
    out = [];
    err = [];
    console.log = (...a: unknown[]) => void out.push(a.map(String).join(" "));
    console.error = (...a: unknown[]) => void err.push(a.map(String).join(" "));
  });
  afterEach(() => {
    console.log = origLog;
    console.error = origErr;
  });
  const page = (): string => out.join("\n");

  const MAIN_SPELLINGS: string[][] = [[], ["-h"], ["--help"], ["help"]];
  for (const argv of MAIN_SPELLINGS) {
    test(`claude-ipc ${argv.join(" ") || "(bare)"} prints one page of 40 lines or fewer and exits 0`, async () => {
      expect(await run(argv)).toBe(0);
      const text = page();
      expect(text.split("\n").length).toBeLessThanOrEqual(40);
      expect(text.split("\n")[0]).toBe("claude-ipc: messages between Claude sessions");
      for (const heading of ["EXAMPLES", "TALK", "READ", "IDENTITY", "LOOK AROUND", "BROKER"]) expect(text).toContain(heading);
      expect(text).toContain("claude-ipc help <command>");
      expect(text).not.toContain("\x1b"); // not a terminal here, so no colour
    });
  }

  test("every command the CLI accepts is named on the main page", () => {
    const text = mainHelp(false);
    const words = new Set(text.split(/\s+/));
    // `interactive` is the long spelling of -i; its page says so
    for (const verb of Object.keys(COMMAND_FLAGS).filter((v) => v !== "interactive")) expect(words.has(verb)).toBe(true);
    expect(words.has("daemon") && words.has("serve")).toBe(true);
  });

  test("the main page paints only when asked, and says the same thing either way", () => {
    const plain = mainHelp(false);
    const painted = mainHelp(true);
    expect(painted).toContain("\x1b[");
    expect(painted.replace(/\x1b\[[0-9;]*m/g, "")).toBe(plain);
  });

  test("-V and --version print the package version and exit 0", async () => {
    for (const flag of ["-V", "--version"]) {
      out = [];
      expect(await run([flag])).toBe(0);
      expect(page()).toBe(`claude-ipc ${pkg.version}`);
    }
    expect(VERSION).toBe(pkg.version);
  });

  test("every command has a page, and the page names every flag the command accepts", async () => {
    const pages = new Map(VERBS.map((v) => [v.name, v]));
    for (const [verb, flags] of Object.entries(COMMAND_FLAGS)) {
      expect(pages.has(verb)).toBe(true);
      out = [];
      expect(await run(["help", verb])).toBe(0);
      const text = page();
      expect(text).toContain(`claude-ipc ${verb}`);
      expect(text).toContain("EXAMPLES");
      for (const flag of flags.filter((f) => f !== "body")) expect(text).toContain(`--${flag}`);
    }
    for (const name of ["serve", "daemon"]) expect(pages.has(name)).toBe(true);
  });

  test("option and note lines wrap to the terminal width, whole words only", () => {
    expect(wrapWords("one two three four", 9)).toEqual(["one two", "three", "four"]);
    for (const v of VERBS) {
      let section = "";
      for (const line of verbPage(v, false, 70).split("\n")) {
        if (/^[A-Z]+$/.test(line)) section = line;
        if (section === "OPTIONS" || section === "NOTES") expect(line.length).toBeLessThanOrEqual(70);
      }
    }
  });

  test("<command> --help as the first word prints that command's page; -h after a command is not help", async () => {
    out = [];
    expect(await run(["help", "send"])).toBe(0);
    const viaHelp = page();
    out = [];
    expect(await run(["send", "--help"])).toBe(0);
    expect(page()).toBe(viaHelp);
    out = [];
    expect(await run(["daemon", "--help"])).toBe(0);
    expect(page()).toContain("claude-ipc daemon");
    // -h in that place is not help: this runs `peers` against a socket nobody listens on and fails there
    out = [];
    expect(await run(["peers", "-h"], { socketPath: "/tmp/cipc-help-no-broker.sock" })).toBe(1);
    expect(out).toEqual([]);
  });

  test("an unknown command says so on stderr, points at help and exits 2 with nothing on stdout", async () => {
    expect(await run(["frobnicate"])).toBe(2);
    expect(out).toEqual([]);
    expect(err.join("\n")).toBe("unknown command: frobnicate  try: claude-ipc help");
    err = [];
    expect(await run(["help", "frobnicate"])).toBe(2);
    expect(err.join("\n")).toContain("unknown command: frobnicate");
    expect(out).toEqual([]);
  });
});
