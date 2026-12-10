# Brief: fix the blitz-ipc second-review findings

## Goal

The second review of blitz-ipc (against live 7eb1101) found four medium defects in the new seat and wake features. Fix them so the branch can deploy.

## The slice

Findings: /Users/alcatraz627/Code/Claude/claude-ipc/.claude/output/20261210-blitz/review-2.md

1. src/broker/router.ts ~532: the recipient allowlist must judge a seat by its parent (a seat may reach a peer its parent may reach and that is in its scope).
2. src/broker/registry.ts ~252: retiring a seat also clears its parked queries from recipients' pending mail.
3. plugin/scripts/watch-inbox.sh ~214: wake only for project notices in mailboxes the session is a member of (the same membership `done` checks), not descendants it cannot end.
4. src/broker/router.ts ~709: the watcher's and Stop hook's inbox peeks page like the consuming read (honour `more`/`remaining`), so pending mail over one frame never yields `bad_frame`.

## Files you may touch

src/, plugin/scripts/, tests/. Nothing outside this worktree.

## Checks that must pass

1. One test per fix in the module's existing test file, red without the fix. Paste the red run once for all four, then green.
2. `bun run build` passes. Paste its last lines.

## Rules

- Never install, restart the live broker, or touch /Users/alcatraz627/Code/Claude/claude-ipc or ~/.local/bin.
- Commit on blitz-ipc, plain imperative subjects. Never push.
- Write the handback to `_codex-handback.claude.md`: Goal, State, Changed, Verified, Not done, Next, Open questions.
