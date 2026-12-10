# Changelog

Newest first. Each entry says what a person using claude-ipc sees change.

## Unreleased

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
