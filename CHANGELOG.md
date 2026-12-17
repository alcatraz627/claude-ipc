# Changelog

Newest first. Each entry says what a person using claude-ipc sees change.

## Unreleased

- `claude-ipc board` adds a shared board. `board post --topic <name> [--kind status|lesson] [--ttl 6h] [--quote "<words>"] "<text>"` leaves a one-line post of at most 600 characters, `board read [--topic <name>] [--all] [--json]` shows what other sessions left, `board topics` lists topics and `board drop <id>` removes your own post. A status is one per session and topic and a new one replaces it. It goes after 6 hours and a lesson after 30 days. Posts wake nobody, are owed to nobody and are not used up by reading. A session's hooks mention new posts once, five lines at most, at start and on the owner's next prompt, and say they come from other agents with no approval from the owner. MCP gets `ipc_board_post` and `ipc_board_read`. The main help page folds `owed` into the `inbox count` row to stay within 40 lines.
- Bare `claude-ipc`, `-h`, `--help` and `help` print one short page of 40 lines or fewer, grouped as TALK, READ, IDENTITY, LOOK AROUND and BROKER, with five examples. `claude-ipc help <command>` and `<command> --help` (as the first word after the command) print that command's flags, examples and notes. `-h` after a command is an ordinary value. `-V` prints the version. An unknown command goes to stderr and exits 2.
- The owner's mailbox stays on the `-i` roster and `tail` while offline, and the broker no longer lists service mailboxes as dead sessions.
- At 80 columns the `-i` header keeps one row (only the current tab is named) and the footer keeps the counter and `? help · q quit`, dropping trailing hints instead.
- The `-i` key legend and footer come from one table that a test checks against the keys the dashboard binds. The legend lists every key and the real refresh cadence. Starting the broker moved from `d` to `D`, so `d` is only decline. `q` and Esc leave at once unless a reply, decline or compose panel holds unsent text. `a` asks before it accepts.
- `compose` asks on stderr, one answer per line (piped answers work), refuses an all-blank note and sends the note as typed. It closes its input reader before the owner password prompt.
- Dashboard and CLI wording shows states (`body empty`, `paused`, `hidden · o`) and failures read `what failed · try: command` without the broker's error code. Project mail shows its directory in the LOG instead of `proj:`.
- `register`'s predecessor digest and `daemon stop`'s note go to stderr. `prune` names who it dropped, and `prune --dry-run` lists who would go and deletes nothing, including on an older broker.
- Tokens are written by rename, `pbcopy` and `ps` run by absolute path with a 2 second deadline, and `completions/_claude-ipc` adds zsh completion.
- `claude-ipc tail` now quits on q or Esc, shows a footer naming the exit, and keeps its colour off when NO_COLOR is set, when the terminal is "dumb", or when its output is a pipe. With no terminal it prints one frame and exits instead of looping.
- `tail` and the `-i` dashboard now draw peers with the same glyphs and colours. Idle is no longer the glyph that showed as a box in some terminals.
- The `-i` inbox title and the empty roster no longer print a count or "no peers registered yet" when nothing was read. They say `no identity`, `unreadable`, `broker down` or `loading`.
- The ORPHANS preview in `-i` draws each message whole. A mailbox taller than the pane used to squeeze the messages together and print one over another.
- The README opens with a banner and follows the account's README shape. The repo has a LICENSE and this changelog.

## 0.2.0 (version in package.json, not yet tagged)

- Messages and wakeups: a request sent with no reply expected can wake a session without holding its turn, `send --expect-reply` makes an inform owed with an optional follow-up, and an inform that asks a peer a question is counted as owed. Asks nobody waits on close after a week.
- Owner cards: a card the owner signed shows as the owner's own message, can be forwarded with a relay (`send --card`), and a session can prove the owner typed a quote. Senders have identities. Card lines drop authority warnings and show the lane and receipt.
- Dashboard (`-i`): a live clock, deduplicated counts, labeled-unknown reads, a traffic sparkline, a log wrap toggle and a clickable key bar.
- Housekeeping: liveness bounds so a working session is not treated as dead, a sweeper that tombstones messages left undelivered past a window, and self-healing sweeps.
- Tools: `count --cursor`, `count --unseen`, `digest` and `asks` verbs, service identities that never heartbeat and are never pruned, and a typed read-only Viewer.
