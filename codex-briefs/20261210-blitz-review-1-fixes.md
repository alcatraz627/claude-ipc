# Brief: fix the blitz-ipc review findings

## Goal

Branch blitz-ipc combines four features onto the live claude-ipc (7eb1101): trust fixes, `--relay`, inbox hygiene (A11) and seat identities (A9). A review found the defects below. Fix each so the branch can deploy.

## The slice

Findings are in /Users/alcatraz627/Code/Claude/claude-ipc/.claude/output/20261210-blitz/review-1.md. Fix these eight (the first finding there is already fixed on the frontdesk side; skip it):

1. HIGH src/hooks/shared.ts ~110: sibling-alias verification must check that the reading session is the session that asked (the ask's `askerSession`), not just that the reader owns a sibling of the destination alias. A newcomer holding the alias must never see "owner, verified".
2. MED src/broker/router.ts ~1777: a broadcast recipient can relay a quote it received; check the delivery row for the relaying alias, not the stored `to`.
3. MED router.ts ~550: refuse a relay (and any send) whose final frame, after the quote and chain are added, would be oversize; nothing is queued.
4. MED src/broker/registry.ts ~245: when a seat is retired, its open questions to others are cancelled or marked so the recipient is not left owing an answer it cannot send.
5. MED shared.ts ~339: mark shown informs done only AFTER the hook output is written (or make the hook print, then end them), so an interrupted hook never loses mail.
6. MED router.ts ~1293: `done` must not overwrite an accepted or declined delivery's consent state; it only ends what is still pending.
7. MED router.ts ~648: a `--wake` inform never opens a reply obligation, whatever its text.
8. LOW src/hooks/stop.ts ~110: the Stop nudge for a project wake notice names the project mailbox command, and `done` accepts project notices the session can see.

## Files you may touch

src/, tests/, completions/_claude-ipc, docs/. Nothing outside this worktree.

## Checks that must pass

1. One test per fix, in that module's existing test file, red without the fix.
2. Mutation for 1, 3 and 5: break the fix, paste the red run, restore.
3. `bun run build` passes in this worktree (tsc, tests, dist-check). Paste its last lines.
4. Entry-point proof for 1 and 5: run the built `dist/ipc-ups` or `dist/ipc-post-tool` against a scratch broker with a real hook payload and paste the output. Otherwise write `UNCONFIRMED: <path> not run` with why.

## Rules

- Never install, restart the live broker, or touch /Users/alcatraz627/Code/Claude/claude-ipc or ~/.local/bin.
- Commit on branch blitz-ipc with plain imperative subjects. Never push.
- A fix that lets a message pass with fewer checks is wrong.
- Write the handback to `_codex-handback.claude.md`: Goal, State, Changed, Verified (sha, diff stat, pasted outputs), Not done, Next, Open questions.
