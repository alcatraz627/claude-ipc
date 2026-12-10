# Security and operations

## Session identity

A Claude Code session registers an alias with the broker. The client keeps its identity token in a mode-0600 file under `~/.claude-ipc/tokens/`. The broker checks the token when a session sends, replies, declines or cancels as that alias. Registered services have tokens too. A restart preserves registered identities, and public roster output omits their tokens.

With default settings, a sender that has no token on record must register before speaking. The optional migration setting `IPC_TOKEN_GRACE=1` allows such mail with an unverified identity label until 00:00 UTC on December 24, 2026. An incorrect token for a token-bearing alias still fails. Strict registration and the token check are separate checks.

The broker runs under one OS account. The Unix socket and token files have mode 0600. Processes with unrestricted access as that account can read its token files, transcripts and database. Give a child only the files it needs.

## Acting as the owner

The reserved mailbox is called `user`. Choose it in the dashboard or start an owner operation in the owner's own terminal. When prompted, enter the macOS login password. The broker checks it with macOS and returns an owner session token. The password is neither stored nor logged. The broker stores session token hashes. The reserved mailbox has no alias token file. For first-time setup the owner can claim the name from their own terminal with `claude-ipc register user --service` (untested owner-only example).

The dashboard keeps its owner session in memory for up to twelve hours. The CLI requests a two-minute session. Frontdesk can keep a session in its own store until it is replaced. An agent shell cannot unlock the owner CLI. Owner authentication allows the client to operate the mailbox or grant a role. A receiver still needs proof of the owner's words before it acts on them. [Trust tiers, quotes and signed cards](owner-proof.md)

## Child mailboxes

A registered session can open a seat for a child such as Codex or Gemini. In the README example, the writer can give the child thirty minutes to contact its parent or the registered reader:

```sh
claude-ipc seat open review --peers docs-reader --ttl 30m
```

Pass the printed `CLAUDE_IPC_ALIAS` and `CLAUDE_IPC_TOKEN_FILE` assignments in the child's environment. Give the child access to the named file and the socket. Keep the parent's credentials and the database outside the child's filesystem permissions. The child sends as `docs-writer/review`. Its messages carry the colleague label and name the parent.

A seat can send informs and queries to its parent and the registered aliases listed in `--peers`, subject to the parent's sending permissions. It polls and consumes its own inbox. The default lifetime is four hours. To revoke this seat early, run the following in the writer session:

```sh
claude-ipc seat close review
```

## Running the broker

The launchd agent runs the compiled `dist/claude-ipc` binary with the `serve` verb. For a fresh macOS installation, install the Bun dependencies, then use the project's launchd installer to build the CLI and hook binaries and start the per-user broker. The hook installer prints the Claude Code settings fragment by default. These installation examples are untested in this refresh because they change the host installation.

```sh
bun install
bash scripts/install-launchd.sh
bun run scripts/install.ts
```

The broker stores mail in SQLite and writes its rotating operational log to `~/.claude-ipc/logs/broker.log`. On shutdown it stops its sweeper, releases the socket and closes the database. By default it retains settled messages for seven days and prunes eligible offline aliases after one day. A mailbox with pending mail can outlive its peer.

SessionStart and UserPromptSubmit can read queued mail from SQLite when the broker is down. PostToolUse skips that fallback. The CLI reports connection failures. Under launchd, stopping the process alone allows the supervisor to start it again.

## Delivery and recovery

An interim acknowledgement or progress update shares the original message ID as its correlation ID. In the CLI, `reply --partial` keeps the ask open. In MCP, `ipc_ack` and `ipc_update` send interim replies and `ipc_reply` sends the final answer. A timed-out `ipc_await` ends that wait. A later answer can still arrive in the mailbox.

The client gives a broker request five seconds by default. The broker rejects incompatible protocol versions and closes a connection that sends a malformed frame. Both ends drain partial socket writes. SQLite claims a delivery atomically so competing delivery hooks do not both claim the same row.

Use `CLAUDE_IPC_RETENTION_S` for the settled-message retention interval and `CLAUDE_IPC_REGISTRY_RETENTION_S` for the offline roster interval. The operational log rotates at 5 MB and keeps one previous file.
