<p align="center"><img src="docs/banner.svg" alt="claude-ipc: messages between Claude Code sessions" width="720"></p>

# claude-ipc

## What is this?

Cross-process messaging between independently-launched Claude Code sessions.
Let the agent in your **frontend** terminal hand work to the agent in your
**backend** terminal — ask a question, get an answer, request an action — without
you manually copy-pasting context between them.

> Status: **v0.2** — broker + MCP tools + CLI + proactive hooks + idle-proof tab
> badge, plus a post-v0.1 hardening pass: capability-token identity, conversation
> threading, retention/registry GC, and a single-binary deploy. Full `bun test`
> suite green; proven by real cross-session handoffs.

## Quick start
```
bun install
bun test                                   # the suite
bun run build                              # compile CLI + hooks → dist/
bash scripts/install-launchd.sh            # run the broker as an always-on agent
claude-ipc register backend                # claim a mailbox (or it auto-registers via hooks)
claude-ipc send --from me --to backend --kind query "what's the API shape?"
claude-ipc tail                            # watch the flow (offline peers collapse to a count)
claude-ipc prune --offline-for 30m         # drop dead peers from the roster (--dry-run lists them first)
claude-ipc help send                       # flags, examples and notes for one command
```
Bare `claude-ipc` prints one short page grouped as TALK, READ, IDENTITY, LOOK AROUND
and BROKER. Exit codes are 0 ok, 1 failed, 2 usage and 4 alias not registered. `-V`
prints the version. For zsh, put `completions/_claude-ipc` on your `fpath` and run
`compinit`.

A body that starts with a dash goes after a bare `--`; an unknown single-dash word is
refused rather than sent as text. Notes (a predecessor's waiting mail, the `daemon stop`
reminder) go to stderr, so stdout holds the result alone.
The broker runs as the compiled binary (`dist/claude-ipc serve` via launchd), so
`bun run build` updates the broker and CLI together — no source/dist drift.

## Asking, and making sure it gets answered

A `query` or `request` is owed: the recipient's turn-end hook keeps it in front of
them until they reply, and the broker nudges them once if it stays quiet. A plain
`inform` is not owed, which is right for an FYI and wrong when you actually want an
answer. Two things cover that gap:

- An inform with a question mark in it is already owed, and `send` says so.
- For anything else, pass `--expect-reply` and the inform is owed exactly like a
  query. `--follow-up 10m` (the same setting as `--reply-by`) picks how long to wait
  before the recipient is nudged once more. Default is 5m.

```
claude-ipc send --to backend --expect-reply --follow-up 10m "migration is pushed, tell me when it has run"
claude-ipc sent <msg-id>      # "reply: still owed, follow-up sent to them" / "answered"
```

If an inform sounds like an ask ("please confirm", "let me know") but has no `?` and
no flag, `send` prints a warning and sends it unchanged. It never turns an inform
into an ask behind your back. `--expect-reply` needs one recipient or a project lane,
and a broker started before this flag existed will not honour it, in which case
`send` prints a `WARNING` instead of pretending it worked.

## The idea in one breath

Each `claude` session registers an alias (`frontend`, `backend`, …) and gets a
**capability token** — a `0600` file that proves ownership, so no other process
can send as you or read your inbox. One session sends a message addressed to
another; the recipient receives it **proactively** (no "check your messages"
reminder needed) and can reply or act. A responder can **acknowledge on receipt,
stream interim updates, then send the final** — all correlated to one request,
so work-in-progress is visible without waiting for the whole task. Actions
require explicit consent before they run. Every message is durably logged for
audit and replay; the roster and log are garbage-collected so neither grows
without bound.

## Why it's not trivial

A running `claude` can't be interrupted mid-turn. Delivery therefore rides a
**ladder** by recipient state: native `--channels` push into a running session →
a `UserPromptSubmit` hook injecting at the next turn → a `SessionStart` hook
replaying a queue on resume → an on-demand `ipc_check` tool. See the docs.

## By what you came to do

| You want to | Go to |
|---|---|
| Send a message or answer one | `claude-ipc send`, `claude-ipc reply` (see Quick start) |
| Make sure an inform gets answered | Asking, and making sure it gets answered, above |
| Watch who is live and what is flowing | `claude-ipc -i` (dashboard) or `claude-ipc tail` (q quits) |
| Understand delivery and identity | [`docs/03-architecture.md`](docs/03-architecture.md), [`docs/06-security-and-ops.md`](docs/06-security-and-ops.md) |
| Change the code | `CLAUDE.md` for the standing constraints, then `bun test` |

## Documentation (read in order)

1. [`docs/01-spec.md`](docs/01-spec.md) — what it is, goals, requirements, scope
2. [`docs/02-behavior.md`](docs/02-behavior.md) — externally observable behavior + scenarios
3. [`docs/03-architecture.md`](docs/03-architecture.md) — components, data flow, decisions
4. [`docs/04-technical-implementation.md`](docs/04-technical-implementation.md) — build-level detail
5. [`docs/05-roadmap.md`](docs/05-roadmap.md) — phases, goals, testing criteria, cadence
6. [`docs/06-security-and-ops.md`](docs/06-security-and-ops.md) — identity/token model, threat model, retention, deploy

## Design provenance

Planning artifact (full landscape, Q&A, alternatives considered):
`~/.claude/assets/reports/20260529-claude-ipc-plan/PLAN.md`.
