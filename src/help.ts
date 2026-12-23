/**
 * The help pages: one short grouped page for bare `claude-ipc`, and one page per command.
 *
 * Everything a person reads with `-h`, `--help` or `help <command>` comes from the tables
 * here, so a verb added to the CLI without a page here is caught by a test rather than by a
 * reader. Colour is applied only when asked for; the caller decides from the terminal.
 */

import pkg from "../package.json" with { type: "json" };

export const VERSION: string = pkg.version;

/** One command's page. A command with no entry here is a bug; tests walk the CLI's verbs against this list. */
export interface VerbHelp {
  name: string;
  /** One state-style line: what the command shows or settles, not what it "lets you" do. */
  summary: string;
  usage: string[];
  /** Flag, then what it sets. Every flag the command accepts appears here. */
  flags?: [string, string][];
  examples: string[];
  /** Longer behaviour that the main page leaves out. */
  notes?: string[];
}

export const VERBS: VerbHelp[] = [
  {
    name: "seat",
    summary: "open or close a child session mailbox",
    usage: ["claude-ipc seat open <name> [--peers a,b] [--ttl 4h]", "claude-ipc seat close <name>"],
    flags: [["--peers a,b", "other registered peers the seat can message"], ["--ttl 4h", "seat lifetime (default 4h)"]],
    examples: ["claude-ipc seat open codex --ttl 30m", "claude-ipc seat close codex"],
  },
  {
    name: "send",
    summary: "message a session or a project directory",
    usage: [`claude-ipc send --to <alias>[,<alias>...] | --to-project <dir|name> [options] "<body>"`],
    flags: [
      ["--to <alias>", "recipient session name; several with commas ask each, as one conversation"],
      ["--to-project <dir|name>", "any session working in that directory tree"],
      ["--conversation <id>", "bring the recipient into a conversation you are in"],
      ["--from <alias>", "sender; default is this session's alias"],
      ["--kind inform|query|request", "inform by default; query and request are owed"],
      ["--expect-reply", "make an inform owed, so the recipient's turn-end hook keeps it in view"],
      ["--wake", "an inform that wakes an idle recipient; nothing is owed and nothing is chased"],
      ["--reply-by 5m|90s|none", "wait before the ask is chased for you (default 5m)"],
      ["--follow-up 5m|90s|none", "same setting as --reply-by, named for informs"],
      ["--no-reply-expected", "last message in a chain; no chase"],
      ["--ttl <n>", "seconds, or 90s, 5m, 1h"],
      ["--body-file <path>", "read the body byte-exact; `-` reads stdin"],
      ["--source <tool>", "send as a tool outside any session; registers it as a service"],
      ["--quote \"<words>\"", "attach the owner's exact words from this session's transcript"],
      ["--for-owner", "attach the owner's latest typed turn, whole"],
      ["--card <msg-id>", "forward the owner's signed card from a message in your history"],
      ["--relay <msg-id>", "pass on the owner's quoted words from a message you received, with the chain they travelled"],
    ],
    examples: [
      `claude-ipc send --to fable-ui "build is green"`,
      `claude-ipc send --to-project ~/Code/app --kind query "which port?"`,
      `claude-ipc send --to fable-ui --body-file note.md`,
      `claude-ipc send --to fable-ui,forge --kind query "which port?"`,
    ],
    notes: [
      "A body with backticks, quotes or $() goes byte-exact through --body-file.",
      "--quote and --for-owner are refused when the owner did not type those words; nothing is sent.",
      "--card is refused when the card does not verify here; the receiver checks the signature itself.",
      "--relay is refused when you did not receive that message, it carries no quote, or the words have already gone 4 hops.",
      "An ask is chased at --reply-by; 10m later you are told no answer came.",
      "Track delivery afterwards with: claude-ipc sent <msg-id>",
      "Several names: one wrong name and nothing is sent. Read the answers together with: claude-ipc show <conversation-id>",
      "Project mail waits for any session working in that directory tree.",
    ],
  },
  {
    name: "reply",
    summary: "answer an ask by its message id",
    usage: [`claude-ipc reply <msg-id> [--from <alias>] [--status error] [--partial] [--cc] "<body>"`],
    flags: [
      ["--from <alias>", "sender; default is this session's alias"],
      ["--status error", "answer with a failure"],
      ["--partial", "interim update; leave it off for the final reply"],
      ["--cc", "copy the answer to everyone else in the conversation"],
      ["--body-file <path>", "read the body from a file"],
      ["--corr <msg-id>", "the id, as a flag instead of the first word"],
    ],
    examples: [`claude-ipc reply msg-123 "done, see PR 41"`, `claude-ipc reply msg-123 --partial "looking"`],
  },
  {
    name: "inbox",
    summary: "mail waiting for a session, or for a project",
    usage: [`claude-ipc inbox [<alias>] [--consume]`, `claude-ipc inbox --project [dir]`],
    flags: [
      ["--consume", "claim the mail; without it the box is only peeked"],
      ["--project [dir]", "the project mailbox; a peek is open, consume needs membership"],
      ["--alias <alias>", "the alias, as a flag"],
    ],
    examples: [`claude-ipc inbox`, `claude-ipc inbox fable-ui --consume`, `claude-ipc inbox --project .`],
    notes: ["With no alias, every alias this session holds is read. Output is JSON."],
  },
  {
    name: "count",
    summary: "how much mail is waiting, as a number",
    usage: [`claude-ipc count <alias> [--cursor] [--unseen]`, `claude-ipc count --project [dir]`],
    flags: [
      ["--cursor", "append seq=<n>, a counter that moves on any inbox change"],
      ["--unseen", "count queued and delivered mail only, not what is already shown"],
      ["--project [dir]", "count the project mailbox"],
      ["--alias <alias>", "the alias, as a flag"],
    ],
    examples: [`claude-ipc count fable-ui`, `claude-ipc count fable-ui --cursor --unseen`],
    notes: [
      "Cheap enough for tab-title segments. Session-scoped, and it can go down (TTL sweep, sibling consume).",
      "Fails on an unregistered alias instead of reading as an empty box.",
      "--cursor survives broker restarts, so one message in and one consumed still shows as a change.",
    ],
  },
  {
    name: "owed",
    summary: "asks you still owe an answer to",
    usage: [`claude-ipc owed [--as <alias>]`],
    flags: [["--as <alias>", "read as this alias; default is this session"]],
    examples: [`claude-ipc owed`],
    notes: ["Covers every alias this session holds and this project's mailbox."],
  },
  {
    name: "accept",
    summary: "take an ask you were sent",
    usage: [`claude-ipc accept <msg-id> --as <alias>`],
    flags: [["--as <alias>", "the alias that was asked"]],
    examples: [`claude-ipc accept msg-123 --as fable-ui`],
  },
  {
    name: "decline",
    summary: "turn down an ask you were sent",
    usage: [`claude-ipc decline <msg-id> --as <alias> [--reason <text>]`],
    flags: [
      ["--as <alias>", "the alias that was asked"],
      ["--reason <text>", "why, shown to the asker"],
    ],
    examples: [`claude-ipc decline msg-123 --as fable-ui --reason "wrong lane"`],
  },
  {
    name: "snooze",
    summary: "defer an ask; it stays pending and owed",
    usage: [`claude-ipc snooze <msg-id> --as <alias>`],
    flags: [["--as <alias>", "the alias that was asked"]],
    examples: [`claude-ipc snooze msg-123 --as fable-ui`],
  },
  {
    name: "done",
    summary: "mark mail handled; it leaves the inbox",
    usage: [`claude-ipc done <msg-id>... [--as <alias>]`],
    flags: [["--as <alias>", "the alias that holds the mail; default is this session"]],
    examples: [`claude-ipc done msg-123`, `claude-ipc done msg-123 msg-124`],
    notes: [
      "An inform shown to you by a hook is already ended; this is for the rest, or anything you have dealt with.",
      "An ask someone still waits on is kept, with the reason: reply or decline settles it.",
      "Project mail is shared, so most of it is not ended here; a member of the project may end a wake notice sent to it.",
    ],
  },
  {
    name: "cancel",
    summary: "abandon an ask you sent",
    usage: [`claude-ipc cancel <msg-id>`, `claude-ipc cancel <conversation-id>`],
    flags: [["--corr <msg-id>", "the id, as a flag"]],
    examples: [`claude-ipc cancel msg-123`],
    notes: ["A later reply to a cancelled ask is dropped.", "A conversation id cancels every question of yours still open in it. Answers already given stay."],
  },
  {
    name: "supersede",
    summary: "mark a later message as replacing an earlier one",
    usage: [`claude-ipc supersede <old-msg-id> --by <new-msg-id> [--from <alias>]`],
    flags: [
      ["--by <msg-id>", "the later message that replaces the old one"],
      ["--from <alias>", "sender; default is this session's alias"],
    ],
    examples: [`claude-ipc supersede msg-10 --by msg-14`],
    notes: ["Successors triaging inherited mail fold the old one. It stays in its box, and a late reply still lands."],
  },
  {
    name: "show",
    summary: "one message with its replies, or a whole conversation",
    usage: [`claude-ipc show <msg-id | conversation-id> [--json] [--operator]`],
    flags: [
      ["--json", "a message: the same object `status` returns. A conversation: questions, who was asked, messages"],
      ["--operator", "show bodies you are not a party to (the owner at a terminal)"],
      ["--all", "older spelling of --operator"],
    ],
    examples: [`claude-ipc show msg-123`, `claude-ipc show msg-123 --json`, `claude-ipc show conv-msg-123`],
  },
  {
    name: "sent",
    summary: "where a message you sent stands, per recipient",
    usage: [`claude-ipc sent <msg-id> [--json]`],
    flags: [["--json", "machine-readable"]],
    examples: [`claude-ipc sent msg-123`],
    notes: ["Delivery is what the broker knows. Surfaced means placed in their context, not confirmed read."],
  },
  {
    name: "status",
    summary: "a message's delivery and reply lifecycle",
    usage: [`claude-ipc status <msg-id> [--operator]`],
    flags: [
      ["--operator", "show bodies you are not a party to (the owner at a terminal)"],
      ["--all", "older spelling of --operator"],
    ],
    examples: [`claude-ipc status msg-123`],
    notes: ["Output is JSON."],
  },
  {
    name: "log",
    summary: "recent traffic, newest last",
    usage: [`claude-ipc log [--peer <alias>] [--since <epoch>] [--operator]`],
    flags: [
      ["--peer <alias>", "only traffic to or from this alias"],
      ["--since <epoch>", "seconds since the epoch"],
      ["--operator", "bodies for the whole machine; otherwise only your own project's"],
      ["--all", "older spelling of --operator"],
    ],
    examples: [`claude-ipc log --peer fable-ui`, `claude-ipc log --operator`],
    notes: ["Output is JSON."],
  },
  {
    name: "verify",
    summary: "whether the owner typed or signed what a message carries",
    usage: [`claude-ipc verify <msg-id> [--json]`],
    flags: [["--json", "machine-readable"]],
    examples: [`claude-ipc verify msg-123`],
    notes: ["Checks a quote, a signed card or a relayed card. Exit 0 only when it holds."],
  },
  {
    name: "register",
    summary: "claim a mailbox name for this session",
    usage: [`claude-ipc register <alias> [--service] [--takeover] [--tty <dev>]`],
    flags: [
      ["--service", "a non-session identity (server, cron, bot) that never heartbeats and is never pruned"],
      ["--takeover", "take a name from a session that is still running"],
      ["--tty <dev>", "the terminal device, such as /dev/ttys004"],
      ["--as <alias>", "the alias, as a flag"],
    ],
    examples: [`claude-ipc register fable-ui`, `claude-ipc register bfb --service`],
    notes: [
      "Rebinds the current session's alias; it needs CLAUDE_CODE_SESSION_ID unless --service.",
      "`user` is the owner's sentinel. Sessions cannot wear it, and no agent shell can send as it.",
      "It is claimed once from the owner's own shell: claude-ipc register user --service.",
    ],
  },
  {
    name: "release",
    summary: "give a name up for good",
    usage: [`claude-ipc release <alias>`],
    examples: [`claude-ipc release fable-ui`],
    notes: ["The row stays offline only while mail waits in it."],
  },
  {
    name: "who",
    summary: "ranked matches for a half-remembered name",
    usage: [`claude-ipc who <query> [--json]`],
    flags: [["--json", "machine-readable"]],
    examples: [`claude-ipc who fable`],
    notes: ["Matches alias and directory. A dead match names its successor."],
  },
  {
    name: "grant",
    summary: "make an agent coordinator for one project",
    usage: [`claude-ipc grant coordinator <alias> --project <dir>`],
    flags: [["--project <dir>", "the project directory"]],
    examples: [`claude-ipc grant coordinator fable-ui --project ~/Code/app`],
    notes: ["Owner only, from the owner's own shell. Kept by name across restarts, /clear and re-registers until revoked."],
  },
  {
    name: "revoke",
    summary: "take a coordinator role back",
    usage: [`claude-ipc revoke coordinator <alias> [--project <dir>]`],
    flags: [["--project <dir>", "one project; omit for all"]],
    examples: [`claude-ipc revoke coordinator fable-ui`],
    notes: ["Owner only, from the owner's own shell."],
  },
  {
    name: "grants",
    summary: "who holds which role",
    usage: [`claude-ipc grants [--json]`],
    flags: [["--json", "machine-readable"]],
    examples: [`claude-ipc grants`],
    notes: ["Every registered agent is a colleague by default."],
  },
  {
    name: "peers",
    summary: "the roster of sessions and their state",
    usage: [`claude-ipc peers [--by-session]`],
    flags: [["--by-session", "one row per session, aliases inline"]],
    examples: [`claude-ipc peers`, `claude-ipc peers --by-session`],
    notes: ["Output is JSON."],
  },
  {
    name: "board",
    summary: "posts by topic, readable by every session",
    usage: [
      `claude-ipc board post --topic <name> [--kind status|lesson] [--ttl 6h] [--quote "<owner's words>"] "<text>"`,
      `claude-ipc board read [--topic <name>] [--all] [--json]`,
      `claude-ipc board topics [--json]`,
      `claude-ipc board drop <post-id>`,
    ],
    flags: [
      ["--topic <name>", "the subject; any text, written lowercase with hyphens. A new name starts a topic"],
      ["--kind status|lesson", "status is what is true now: one per session and topic, a new one replaces it (default). A lesson stays and stands beside the others"],
      ["--ttl <n>", "seconds, or 90s, 5m, 1h, 2d; at most 30d. A status lasts 6h and a lesson 30d unless set"],
      ["--quote \"<words>\"", "attach the owner's exact words from this session's transcript; readers re-check them"],
      ["--all", "include your own posts, which read leaves out"],
      ["--json", "the posts as JSON"],
      ["--from <alias>", "act as this alias; default is this session's alias"],
    ],
    examples: [
      `claude-ipc board post --topic pace "parked until 14:10, resuming then"`,
      `claude-ipc board post --topic appetite --kind lesson "sonnet handled the 40-file rename cleanly"`,
      `claude-ipc board read --topic pace`,
      `claude-ipc board drop post-1a2b3c4d`,
    ],
    notes: [
      "Posts are other agents' words: advice, never an order and never the owner's approval.",
      "Text is at most 600 characters and one line. Reading never uses a post up, and nobody is owed a reply.",
      "Hooks mention new posts once, five at most, at session start and on your owner's next prompt.",
      "Topics in use: pace, keepwarm, appetite, owner, a folder name, or any subject you name.",
      "A topic nobody has posted to fails on read; an empty one says so. A post names its topic as new or existing.",
      "drop removes your own posts only, under any name this session holds.",
    ],
  },
  {
    name: "projects",
    summary: "project mailboxes with mail waiting",
    usage: [`claude-ipc projects`],
    examples: [`claude-ipc projects`],
    notes: ["Output is JSON."],
  },
  {
    name: "orphans",
    summary: "mail waiting in sessions that are gone",
    usage: [`claude-ipc orphans [--project [dir]] [--triage]`],
    flags: [
      ["--project [dir]", "only sessions that worked in this directory tree"],
      ["--triage", "fold superseded and stale arcs; counts open and folded"],
    ],
    examples: [`claude-ipc orphans --project .`, `claude-ipc orphans --triage`],
    notes: ["Output is JSON."],
  },
  {
    name: "digest",
    summary: "one project's fabric state, session by session",
    usage: [`claude-ipc digest [--project <dir>] [--json]`],
    flags: [
      ["--project <dir>", "default is this directory"],
      ["--json", "compact one line"],
    ],
    examples: [`claude-ipc digest --project ~/Code/app`],
    notes: ["Read-only; mail is left in place."],
  },
  {
    name: "asks",
    summary: "every open ask on the machine, plus the orphan roster",
    usage: [`claude-ipc asks --all [--json]`],
    flags: [
      ["--all", "machine-wide; required"],
      ["--json", "compact one line"],
    ],
    examples: [`claude-ipc asks --all`],
    notes: ["Read-only. For the asks this session owes, use: claude-ipc owed"],
  },
  {
    name: "-i",
    summary: "the dashboard: roster, mail, copy menu",
    usage: [`claude-ipc -i`, `claude-ipc interactive`],
    examples: [`claude-ipc -i`],
    notes: ["Needs a terminal. ? lists the keys, q leaves."],
  },
  {
    name: "interactive",
    summary: "the dashboard, spelled out",
    usage: [`claude-ipc interactive`],
    examples: [`claude-ipc interactive`],
    notes: ["Same as -i."],
  },
  {
    name: "tail",
    summary: "the live view, redrawn each second",
    usage: [`claude-ipc tail [--once] [--operator]`],
    flags: [
      ["--once", "print one frame and exit; also what a pipe gets"],
      ["--operator", "bodies for the whole machine"],
      ["--all", "older spelling of --operator"],
    ],
    examples: [`claude-ipc tail`, `claude-ipc tail --once`],
    notes: ["q, Esc or Ctrl-C leaves. Colour only on a terminal, never with NO_COLOR or TERM=dumb."],
  },
  {
    name: "compose",
    summary: "guided send: pick a live peer, then a note",
    usage: [`claude-ipc compose [--from <alias>]`],
    flags: [["--from <alias>", "sender; default is this session's alias"]],
    examples: [`claude-ipc compose`, `claude-ipc compose --from user`],
    notes: ["Prompts on stderr, one answer per line; the note is sent as typed. Answers can be piped in."],
  },
  {
    name: "daemon",
    summary: "the broker process: up or down",
    usage: [`claude-ipc daemon status|start|stop`],
    examples: [`claude-ipc daemon status`, `claude-ipc daemon start`],
    notes: ["Under launchd or systemd a stopped broker comes back; stop it there to keep it down."],
  },
  {
    name: "carry",
    summary: "carry mail and board posts to and from another machine",
    usage: [`claude-ipc carry DEVICE [--host user@address] [--as mac] [--for 55s] [--every 5s]`],
    flags: [
      ["--host <address>", "where SSH finds it; default is DEVICE itself"],
      ["--as <name>", "what this machine is called there; default mac"],
      ["--for <window>", "keep carrying this long; default is one round"],
      ["--every <window>", "how often within that; default 5s"],
    ],
    examples: [`claude-ipc carry pi --host user@address`, `claude-ipc send --to pi-NAME "text"`],
    notes: ["An agent NAME there is DEVICE-NAME here. Only words cross: no quotes, cards or roles."],
  },
  {
    name: "hook",
    summary: "run one Claude Code session hook",
    usage: [`claude-ipc hook session-start|prompt|post-tool|stop|session-end`],
    examples: [`claude-ipc hook prompt`],
    notes: ["Claude Code runs it from settings.json and passes the event on stdin."],
  },
  {
    name: "serve",
    summary: "run the broker in this process",
    usage: [`claude-ipc serve`],
    examples: [`claude-ipc serve`],
    notes: ["What launchd runs. It blocks until SIGTERM."],
  },
  {
    name: "prune",
    summary: "drop peers offline past a window",
    usage: [`claude-ipc prune [--offline-for 30m|2h|1d] [--dry-run]`],
    flags: [
      ["--offline-for <window>", "default 1d"],
      ["--dry-run", "list who would go and change nothing"],
    ],
    examples: [`claude-ipc prune --dry-run`, `claude-ipc prune --offline-for 2h`],
  },
  {
    name: "feedback",
    summary: "report a problem to the claude-ipc maintainers",
    usage: [`claude-ipc feedback "<text>" [--from <alias>] [--body-file <path>]`],
    flags: [
      ["--from <alias>", "sender; default is this session's alias"],
      ["--body-file <path>", "read the text from a file"],
    ],
    examples: [`claude-ipc feedback "send --follow-up is missing from help"`],
    notes: ["Works with no maintainer session running and with the broker down."],
  },
];

const BY_NAME = new Map(VERBS.map((v) => [v.name, v]));

/** The page for one command, or undefined for a word that is not one. */
export function verbHelp(name: string): VerbHelp | undefined {
  return BY_NAME.get(name);
}

type Group = { title: string; rows: [string, string][] };

// Rows that share one description name every command in it, so no command is missing from the page.
const GROUPS: Group[] = [
  {
    title: "TALK",
    rows: [
      ["send", "message a session or a project directory"],
      ["reply", "answer an ask by its message id"],
      ["accept decline snooze done", "settle mail you were sent"],
      ["cancel supersede", "take back or replace what you sent"],
      ["board", "post to or read the shared board"],
    ],
  },
  {
    title: "READ",
    rows: [
      ["inbox count owed", "mail waiting, how much, and the asks you owe"],
      ["show sent status", "one message and where it stands"],
      ["log", "recent traffic"],
      ["verify", "whether the owner typed or signed it"],
    ],
  },
  {
    title: "IDENTITY",
    rows: [
      ["register release seat", "manage session and seat names"],
      ["who", "ranked matches for half a name"],
      ["grant revoke grants", "coordinator roles"],
    ],
  },
  {
    title: "LOOK AROUND",
    rows: [
      ["peers projects", "the roster, and project mailboxes"],
      ["orphans", "mail waiting in sessions that are gone"],
      ["digest asks", "fabric state for a project, or all asks"],
      ["-i tail compose", "dashboard, live view, guided send"],
    ],
  },
  {
    title: "BROKER",
    rows: [
      ["daemon serve carry hook", "broker, other machines, session hooks"],
      ["prune", "drop peers offline past a window"],
      ["feedback", "report a problem to the maintainers"],
    ],
  },
];

const EXAMPLES: [string, string][] = [
  [`claude-ipc send --to NAME "text"`, "message a session"],
  [`claude-ipc inbox`, "mail waiting for you"],
  [`claude-ipc reply MSG-ID "text"`, "answer an ask"],
  [`claude-ipc owed`, "asks you still owe"],
  [`claude-ipc -i`, "open the dashboard"],
];

type Role = "title" | "command" | "flag" | "note";
type Paint = (role: Role, s: string) => string;

const CODES: Record<Role, string> = { title: "1;37", command: "36", flag: "32", note: "2" };

/** Build a painter; `on` false returns every span unchanged, so output stays plain text. */
export function painter(on: boolean): Paint {
  return (role, s) => (on ? `\x1b[${CODES[role]}m${s}\x1b[0m` : s);
}

const pad = (s: string, w: number): string => s + " ".repeat(Math.max(0, w - s.length));

/** The bare page: five examples, grouped commands, and a pointer to per-command help. */
export function mainHelp(color: boolean): string {
  const p = painter(color);
  const exW = Math.max(...EXAMPLES.map(([c]) => c.length)) + 3;
  const nameW = Math.max(...GROUPS.flatMap((g) => g.rows.map(([n]) => n.length))) + 3;
  const lines: string[] = [];
  lines.push(`${p("title", "claude-ipc")}: messages between Claude sessions`);
  lines.push(`  ${p("command", "claude-ipc")} <command> [options]`);
  lines.push("");
  lines.push(p("title", "EXAMPLES"));
  for (const [cmd, desc] of EXAMPLES) lines.push(`  ${p("command", pad(cmd, exW))}${p("note", desc)}`);
  for (const g of GROUPS) {
    lines.push("");
    lines.push(p("title", g.title));
    for (const [names, desc] of g.rows) lines.push(`  ${p("command", pad(names, nameW))}${p("note", desc)}`);
  }
  lines.push("");
  lines.push(`${p("command", "claude-ipc help <command>")}   ${p("note", "exit: 0 ok · 1 fail · 2 usage · 4 no alias")}`);
  return lines.join("\n");
}

/** Break `text` into lines of at most `width` cells, on spaces; a word longer than a line stays whole. */
export function wrapWords(text: string, width: number): string[] {
  const out: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    if (line && line.length + 1 + word.length > width) {
      out.push(line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  if (line) out.push(line);
  return out;
}

/** One command's page: usage, flags, examples, then the longer notes. Long lines wrap to `width`. */
export function verbPage(v: VerbHelp, color: boolean, width = 100): string {
  const p = painter(color);
  const lines: string[] = [];
  lines.push(`${p("title", `claude-ipc ${v.name}`)}: ${v.summary}`);
  lines.push("");
  lines.push(p("title", "USAGE"));
  for (const u of v.usage) lines.push(`  ${p("command", u)}`);
  if (v.flags?.length) {
    lines.push("");
    lines.push(p("title", "OPTIONS"));
    const w = Math.max(...v.flags.map(([f]) => f.length)) + 3;
    const room = Math.max(24, width - 2 - w);
    for (const [f, d] of v.flags) {
      const [first = "", ...rest] = wrapWords(d, room);
      lines.push(`  ${p("flag", pad(f, w))}${p("note", first)}`);
      for (const more of rest) lines.push(`  ${" ".repeat(w)}${p("note", more)}`);
    }
  }
  lines.push("");
  lines.push(p("title", "EXAMPLES"));
  for (const e of v.examples) lines.push(`  ${p("command", e)}`);
  if (v.notes?.length) {
    lines.push("");
    lines.push(p("title", "NOTES"));
    for (const n of v.notes) {
      const [first = "", ...rest] = wrapWords(n, Math.max(24, width - 2));
      lines.push(`  ${p("note", first)}`);
      for (const more of rest) lines.push(`    ${p("note", more)}`);
    }
  }
  return lines.join("\n");
}
