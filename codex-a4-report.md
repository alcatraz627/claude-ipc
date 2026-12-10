# Round 4 trust fixes

Five findings from round 3 have individual commits on `trust-phase1`, based on `892e82d`. Both full runs passed 797 tests.

## Dispositions

| Finding and commit | Fix | Regression test | Planted fault | Initial red / planted red / restored green |
|---|---|---|---|---|
| Quote provenance · `82795f1` | The CLI reads the invoking session ID and requires the sending alias to belong to that session before reading a transcript. | [ownerProof, line 385](/Users/alcatraz627/Code/Claude/claude-ipc-trust/tests/ownerProof.test.ts#L385) | Discard the invoking session ID. Valid same-session quotes then fail. | [1 fail](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a4/1-red.log) / [2 fail](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a4/1-fault.log) / [3 pass](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a4/1-restored.log) |
| Permanent session ownership · `3408cb3` | The broker persists the binding separately from the alias roster. A returning shell or SessionStart can present the retained credential after release or prune. | [sessionLiveness, line 34](/Users/alcatraz627/Code/Claude/claude-ipc-trust/tests/sessionLiveness.test.ts#L34) | Make the binding lookup always return no token. The restarted registry loses the original binding. | [1 fail](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a4/2-red.log) / [1 fail](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a4/2-fault.log) / [1 pass](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a4/2-restored.log) |
| Pre-upgrade siblings · `cc35f7a` | Persist the existing sibling tokens as candidates. The first successful registration selects one. SessionStart shows the broker’s refusal reason and skips the drain on refusal. | [hookLifecycle, line 65](/Users/alcatraz627/Code/Claude/claude-ipc-trust/tests/hookLifecycle.test.ts#L65) | Keep only the first legacy token. The sibling with the second token cannot drain its queued message. | [1 fail](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a4/3-red.log) / [1 fail](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a4/3-fault.log) / [1 pass](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a4/3-restored.log) |
| Delivery frame size · `4843f40` | Count the encoded response envelope and each annotated row in UTF-8. Claim the selected rows together. Both personal and project delivery page across calls. | [deliveryState, line 52](/Users/alcatraz627/Code/Claude/claude-ipc-trust/tests/deliveryState.test.ts#L52) | Double the selection budget while keeping the real wire limit. The backlog no longer arrives in valid pages. | [2 fail](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a4/4-red.log) / [4 fail](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a4/4-fault.log) / [4 pass](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a4/4-restored.log) |
| Owner unlock · `aec52a3` | The client checks the resolved acting alias at the shared request boundary. The CLI supplies the owner prompt there. | [cli-verbs, line 139](/Users/alcatraz627/Code/Claude/claude-ipc-trust/tests/cli-verbs.test.ts#L139) | Skip the shared owner prompt. All five owner-operation cases fail. | [3 fail](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a4/5-red.log) / [5 fail](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a4/5-fault.log) / [5 pass](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a4/5-restored.log) |

The permanent-binding check covers release and prune on memory and SQLite. A separate socket test opens a fresh client after release. [Client reconnect run](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a4/2-client.log)

The paging test receives direct and project mail over a Unix socket on each backend. A single message larger than a frame stays queued while smaller mail behind it remains deliverable. The check covers response sizing and claim state. Receipt after a connection drops during transmission has no end-to-end acknowledgement in this check.

The first full run exposed two outdated fixture assumptions. The quote flag test now uses the session registered to its sender. The digest setup now presents its original token after pruning. Twelve digest cases shared that setup. [First suite run](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a4/full.log) · [99 fixture-suite tests passed](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a4/migrated-fixtures.log)

## Final checks

Working directory: `/Users/alcatraz627/Code/Claude/claude-ipc-trust`. Temporary directory: `/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp`. Tests used disposable brokers and had access to their fixture process names.

```text
$ bun test
 797 pass
 0 fail
 2786 expect() calls
Ran 797 tests across 57 files. [44.48s]

$ bunx tsc --noEmit
(exit 0, no output)

$ bun run build
797 pass
 0 fail
 2786 expect() calls
Ran 797 tests across 57 files. [44.94s]
$ bun build src/cli.ts --compile --outfile dist/claude-ipc
  [25ms]  bundle  230 modules
 [103ms] compile  dist/claude-ipc
$ bun build src/hooks/userPromptSubmit.ts --compile --outfile dist/ipc-ups && bun build src/hooks/sessionStart.ts --compile --outfile dist/ipc-session-start && bun build src/hooks/stop.ts --compile --outfile dist/ipc-stop && bun build src/hooks/sessionEnd.ts --compile --outfile dist/ipc-session-end
   [3ms]  bundle  12 modules
  [99ms] compile  dist/ipc-ups
   [3ms]  bundle  13 modules
  [98ms] compile  dist/ipc-session-start
   [4ms]  bundle  12 modules
  [94ms] compile  dist/ipc-stop
   [4ms]  bundle  12 modules
  [86ms] compile  dist/ipc-session-end
dist carries the current frame: claude-ipc, ipc-ups, ipc-session-start
```

[Full suite](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a4/full-final.log) · [Type check](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a4/tsc-final.log) · [Build](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a4/build.log)

## Rebuilt terminal screens

Entry-point proof: `/Users/alcatraz627/Code/Claude/claude-ipc-trust/dist/claude-ipc -i` · private 112 × 26 tmux pane, isolated broker, round 3 fixture with an offline owner service and two live peers · [capture and smoke results](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a4/picker.log).

The dashboard header shows the Peers tab and read-only status. The picker selects the owner first and lists the two peers beneath it. Enter opens an empty password field with controls to check the password or return.

### Identity picker

![Identity picker](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/r4.NI4e/picker.png)

[Terminal text](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/r4.NI4e/picker.txt) · [Raw ANSI](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/r4.NI4e/picker.ansi)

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

### Password screen

![Password screen](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/r4.NI4e/prompt.png)

[Terminal text](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/r4.NI4e/prompt.txt) · [Raw ANSI](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/r4.NI4e/prompt.ansi)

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

## Built command evidence

Entry-point proof: `/Users/alcatraz627/Code/Claude/claude-ipc-trust/dist/claude-ipc inbox user` · bare PTY, isolated home, `CLAUDE_IPC_ALIAS=user`. The prompt appeared before any broker connection. Ctrl-C exited 2 · [terminal capture](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a4-cli-prompts/inbox.txt).

Entry-point proof: `/Users/alcatraz627/Code/Claude/claude-ipc-trust/dist/claude-ipc count user` · bare PTY, isolated home, `CLAUDE_IPC_ALIAS=user`. The prompt appeared before any broker connection. Ctrl-C exited 2 · [terminal capture](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a4-cli-prompts/count.txt).

Entry-point proof: `/Users/alcatraz627/Code/Claude/claude-ipc-trust/dist/claude-ipc reply msg-fixture reviewed` · bare PTY, isolated home, `CLAUDE_IPC_ALIAS=user`. The prompt appeared before any broker connection. Ctrl-C exited 2 · [terminal capture](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a4-cli-prompts/reply.txt).

Entry-point proof: `bash /Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a4/entry.sh` ran `/Users/alcatraz627/Code/Claude/claude-ipc-trust/dist/claude-ipc send` with each quote flag, released the sender, and registered a new alias in the same session. The isolated broker started with an empty database. The invoking session had a synthetic typed turn · [compiled CLI output](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a4/entry.log).

Entry-point proof: `/Users/alcatraz627/Code/Claude/claude-ipc-trust/dist/ipc-session-start` · receiver resume on that isolated broker. Its output contained both quote frames · [compiled hook output](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a4-entry.BJ3k/resume.txt).

## Verification limits

UNCONFIRMED: installed CLI, dashboard and SessionStart against the live broker not run. The brief excludes the live broker, Frontdesk and csync. The screen captures use the round 3 fixture.

UNCONFIRMED: real macOS login-password validation not run. The three PTY probes stopped at the prompt. The regression suite exercised the unlocked operations with a disposable verifier.
