# Phase 1 trust review, round 3

All 12 review findings have a disposition on `trust-phase1`. The verified code range is `141aa8b..ddc693a`. The standalone suite and the build gate each passed 786 tests. Frontdesk B5 is a deployment dependency.

## Findings and mutation results

Each red link opens the isolated test run with the indicated fault. Each green link opens its run after restoring the source. The 14 pairs cover the 12 findings, with separate checks for the quote size limit and both CLI verbs.

| Finding | Fix or deployment decision | Commit | Regression test | Planted fault | Red → green |
| --- | --- | --- | --- | --- | --- |
| High · Session ownership | The existing token authorizes sibling names, including offline registrations. Quotes require the token bound to the sender’s registered session. | 458a90e | [Original token, live and offline](/Users/alcatraz627/Code/Claude/claude-ipc-trust/tests/sessionLiveness.test.ts) | Refused a valid new sibling even with the original token. | [1 failed](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a3-session-mutant.log) → [1 passed](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a3-session-restored.log) |
| High · Slash-command text | Strip paste and harness blocks before decoding command wrappers. Retain surrounding typed text and arguments. | d3f3527, ddc693a | [Slash-command normalization](/Users/alcatraz627/Code/Claude/claude-ipc-trust/tests/ownerProof.test.ts) | Left wrapper markers among the typed arguments. | [1 failed](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a3-slash-mutant.log) → [1 passed](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a3-slash-restored.log) |
| High · Long-turn context | Both flags carry the full typed source. A selection shorter than the turn, or a turn over 4,000 Unicode code points, carries colleague authority. The frame displays the full checked turn, including for coordinators. | d3f3527, ddc693a | [Full source, excerpt label, size boundary and coordinator frame](/Users/alcatraz627/Code/Claude/claude-ipc-trust/tests/ownerProof.test.ts) | Replaced excerpt context with a placeholder. Separately demoted a turn of exactly 4,000 characters. | [1 failed](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a3-context-mutant.log) → [1 passed](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a3-context-restored.log)<br>[1 failed](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a3-size-mutant.log) → [1 passed](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a3-size-restored.log) |
| High · Response encoding | The socket uses a bounded error response on serialization failure and can answer the next request. | c11f458, ddc693a | [Oversize result and subsequent socket response](/Users/alcatraz627/Code/Claude/claude-ipc-trust/tests/protocol.test.ts) | Returned the wrong structured error code. | [1 failed](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a3-response-mutant.log) → [1 passed](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a3-response-restored.log) |
| High · Frontdesk compatibility | Deploy Phase 1 with B5. Kept the existing owner-session requirement and pinned the legacy and B5 call results. | 9382b7c | [Frontdesk bootstrap](/Users/alcatraz627/Code/Claude/claude-ipc-trust/tests/userSentinel.test.ts) | Refused even an unlocked owner's count. | [1 failed](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a3-frontdesk-mutant.log) → [1 passed](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a3-frontdesk-restored.log) |
| Medium · Duplicate parents | Compare distinct conversation IDs across matching parent records. Accept one conversation and refuse conflicting conversations. | 51297dd | [Repeated request on memory and SQLite](/Users/alcatraz627/Code/Claude/claude-ipc-trust/tests/ownerCard.test.ts) | Required exactly one parent row. | [2 failed](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a3-duplicate-mutant.log) → [2 passed](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a3-duplicate-restored.log) |
| Medium · Standalone note | A signed follow-up inherits the original note’s message ID when that note has no conversation. | 51297dd | [Follow-up to inform on memory and SQLite](/Users/alcatraz627/Code/Claude/claude-ipc-trust/tests/ownerCard.test.ts) | Removed the message ID fallback. | [2 failed](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a3-note-mutant.log) → [2 passed](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a3-note-restored.log) |
| Medium · Pre-upgrade mail | Persist sender authentication outside caller context. Missing authentication keeps queued peer mail unverified on broker and fallback reads. | cfd906d | [Legacy row under a current coordinator grant](/Users/alcatraz627/Code/Claude/claude-ipc-trust/tests/identity.test.ts) | Made an unstamped row unreadable instead of delivering it as unverified. | [1 failed](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a3-legacy-mutant.log) → [1 passed](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a3-legacy-restored.log) |
| Medium · Owner CLI unlock | Resolve the positional alias for release and the current alias for cancel before prompting. | dab56b7 | [Owner release and cancel](/Users/alcatraz627/Code/Claude/claude-ipc-trust/tests/cli-verbs.test.ts) | Omitted each acting alias from unlock dispatch in separate runs. | [1 failed](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a3-release-mutant.log) → [1 passed](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a3-release-restored.log)<br>[1 failed](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a3-cancel-cli-mutant.log) → [1 passed](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a3-cancel-cli-restored.log) |
| Medium · Dashboard relock | Drop the old in-memory credential and selected owner identity when a new check starts. A refusal leaves the dashboard read-only. | 634aef4 | [Unlocked client, failed recheck, denied peek](/Users/alcatraz627/Code/Claude/claude-ipc-trust/tests/userSentinel.test.ts) | Stored an empty credential that still counted as an active local session. | [1 failed](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a3-dashboard-mutant.log) → [2 passed](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a3-dashboard-restored.log) |
| Medium · Withdrawals | Annotate deadline reminders only. Existing reminders are recognized by their broker prefix. Cancellation text and the actor stamp reach the hook. | 0cf803b | [Grace cancellation through delivery and formatting](/Users/alcatraz627/Code/Claude/claude-ipc-trust/tests/identity.test.ts) | Classified the cancellation as a settled reminder. | [1 failed](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a3-withdrawal-mutant.log) → [1 passed](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a3-withdrawal-restored.log) |
| Low · Wrapped sentences | A line break inside a turn does not give the following line owner authority. Its verified partial match gets the excerpt label. | d3f3527 | [Wrapped turn and partial-match label](/Users/alcatraz627/Code/Claude/claude-ipc-trust/tests/ownerProof.test.ts) | Gave wrapped excerpts a different mark. | [1 failed](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a3-wrapped-mutant.log) → [1 passed](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a3-wrapped-restored.log) |

The initial response-encoding test failed at import because the bounded encoder did not yet exist. Its mutation later failed on the returned error code. The Frontdesk contract was already correct in the broker and its new test passed on first run. Its red result came from the deliberate refusal of an authorized poll. The integration pass also caught a missing excerpt mark in coordinator frames and two hook fixtures that expected registered-peer behavior from an unregistered sender. [Encoder baseline](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a3-response-red.log) · [Frontdesk baseline](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a3-frontdesk-baseline.log) · [Coordinator frame](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a3-role-quote-red.log) · [Hook fixtures](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a3-final-test.log)

## Frontdesk deployment

Deploy Frontdesk B5 together with this broker. The round-two review identifies the bootstrap calls and the dispatch loop that records the failure. [Caller findings](/Users/alcatraz627/Code/Claude/claude-ipc/.claude/output/20261210-ipc-trust-spec/seat-a-review-2.md)

| Frontdesk state | Call and outcome against Phase 1 |
| --- | --- |
| Existing owner mailbox and legacy shared token | `client.count("user")` returns `unauthorized` when the caller has only the old mailbox token. The broker requires an open owner session to count this inbox. |
| Fresh installation | `client.register("user", { sessionId: "svc:user", service: true, … })` returns `unauthorized` before creating the service row. Registering the row itself requires the owner session. |
| B5 setup and polling | `client.unlockOwner(password, { label: "frontdesk", keep: true })` opens the kept owner session. A service process can restore that credential with `client.useOwnerToken(token)`. Authenticated registration and counting succeed in the isolated contract test. |

Without B5, the dispatch loop holds newly captured cards as `broker-down` after bootstrap fails. That outcome is from the caller review. This round exercised the three client/broker contracts in the worktree. [Registration guard](/Users/alcatraz627/Code/Claude/claude-ipc-trust/src/broker/router.ts:190) · [Count guard](/Users/alcatraz627/Code/Claude/claude-ipc-trust/src/broker/router.ts:1300) · [Owner client](/Users/alcatraz627/Code/Claude/claude-ipc-trust/src/client.ts:183)

## Built terminal screens

Entry-point proof: `/Users/alcatraz627/Code/Claude/claude-ipc-trust/dist/claude-ipc -i` · 112 × 26 tmux pane, rebuilt worktree broker, isolated home and socket, offline owner service row, two live peers, no owner token file · [picker](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/r3.Y1vw/picker.txt) and [password prompt after Enter](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/r3.Y1vw/prompt.txt).

The two captures below are the terminal text itself. Raw colors are available in the [picker ANSI](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/r3.Y1vw/picker.ansi) and [password ANSI](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/r3.Y1vw/prompt.ansi) captures.

```text
 claude-ipc  1:PEERS 2:INBOX 3:PROJECTS 4:ORPHANS 5:LOG                                read-only  every 5s · 0s






                 ╭─────────────────────────────────────────────────────────────────────────────╮
                 │                                                                             │
                 │  act as which identity?                                                     │
                 │                                                                             │
                 │  This shell isn't a Claude session — pick a registered identity to act as.  │
                 │  › ◆ user                   the human owner · service                       │
                 │    ● agent-alpha            agent-alpha · sid-agen · seen 0s ago            │
                 │    ● agent-beta             agent-beta · sid-agen · seen 0s ago             │
                 │                                                                             │
                 │  1/3 · ↑↓ move · enter pick · esc = read-only                               │
                 │                                                                             │
                 ╰─────────────────────────────────────────────────────────────────────────────╯






                                                                                                ? help · q quit
```

```text
 claude-ipc  1:PEERS 2:INBOX 3:PROJECTS 4:ORPHANS 5:LOG                                read-only  every 5s · 0s







                               ╭────────────────────────────────────────────────╮
                               │                                                │
                               │  owner view                                    │
                               │                                                │
                               │  macOS login password · not stored             │
                               │                                                │
                               │  >                                             │
                               │                                                │
                               │  enter check · esc back                        │
                               │                                                │
                               ╰────────────────────────────────────────────────╯






                                                                                                ? help · q quit
```

Entry-point proof: `/Users/alcatraz627/Code/Claude/claude-ipc-trust/dist/claude-ipc -i` · separate empty registry with a fixture verifier that accepted the first check and refused the second · [owner view](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/lock.xjcp/owner.txt) and [read-only status and refusal](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/lock.xjcp/refused.txt). The test at the client boundary also checked that a subsequent owner peek was denied.

Entry-point proof: `/Users/alcatraz627/Code/Claude/claude-ipc-trust/dist/claude-ipc release user` and `CLAUDE_IPC_ALIAS=user /Users/alcatraz627/Code/Claude/claude-ipc-trust/dist/claude-ipc cancel msg-fixture` · isolated bare-shell PTYs, cancelled at the password prompt · [release prompt](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a3-cli-prompts/release.txt) and [cancel prompt](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a3-cli-prompts/cancel.txt). The CLI regression tests separately exercised both operations to completion using a fixture verifier.

## Final checks

Ran these from `/Users/alcatraz627/Code/Claude/claude-ipc-trust` with `TMPDIR=/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp`. The full suite and build had process-name access for the session-PID tests.

```text
$ bun test
 786 pass
 0 fail
 2682 expect() calls
Ran 786 tests across 57 files. [43.60s]

$ bunx tsc --noEmit
(exit 0, no output)

$ bun run build

 786 pass
 0 fail
 2682 expect() calls
Ran 786 tests across 57 files. [43.53s]
$ bun build src/cli.ts --compile --outfile dist/claude-ipc
  [18ms]  bundle  230 modules
  [90ms] compile  dist/claude-ipc
$ bun build src/hooks/userPromptSubmit.ts --compile --outfile dist/ipc-ups && bun build src/hooks/sessionStart.ts --compile --outfile dist/ipc-session-start && bun build src/hooks/stop.ts --compile --outfile dist/ipc-stop && bun build src/hooks/sessionEnd.ts --compile --outfile dist/ipc-session-end
   [3ms]  bundle  12 modules
  [93ms] compile  dist/ipc-ups
   [3ms]  bundle  13 modules
  [90ms] compile  dist/ipc-session-start
   [3ms]  bundle  12 modules
  [88ms] compile  dist/ipc-stop
   [3ms]  bundle  12 modules
 [105ms] compile  dist/ipc-session-end
dist carries the current frame: claude-ipc, ipc-ups, ipc-session-start
```

The independent picker and password smoke checks both exited 0. [Picker smoke](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/r3.Y1vw/smoke-picker.txt) · [Password smoke](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/r3.Y1vw/smoke-prompt.txt) · [Full suite log](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a3-suite.log) · [Build log](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a3-build.log)

## Verification limits

UNCONFIRMED: the installed dashboard, production broker, real macOS password authentication and Frontdesk B5 deployment were outside this run. Both displayed terminal screens came from the rebuilt worktree binary. The reauthentication transition used a disposable verifier. The external Frontdesk dispatch loop was not run.
