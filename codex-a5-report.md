# Trust Phase 1, round 5

Branch `trust-phase1` in `/Users/alcatraz627/Code/Claude/claude-ipc-trust`. Round 5 starts at `cbf17f4`. The broker tests used isolated stores and sockets. All credentials used in the regression checks were fixtures.

## Findings

| Finding | Change and commit | Regression check | Initial red | Planted fault and observed red | Restored green |
|---|---|---|---|---|---|
| Consuming an oversized inbox | `0b0b6e0` sizes decorated rows before consuming or delivering them. A row too large for an empty frame stays pending. When only oversized rows remain, the response carries `oversize` and a message ID. | `consume sizes the decorated page` and `a single unframeable row`, memory and SQLite | 4 failed. The consume response needed 16,778,037 bytes, and delivery returned `bad_frame`. | Enabled consume during selection. The second fitting message disappeared on both backends. 2 failed. | 4 passed, 0 failed |
| Personal failure skips project mail | `587c8dd` reads both hook mailboxes independently and surfaces the oversized message ID. | `prompt hook delivers project mail alongside an oversized personal row`, using a hook subprocess and a test socket | 1 failed. Hook output was empty. | Made the project read await a successful personal read. The project message disappeared. 1 failed. | 1 passed, 0 failed. The project message appeared once and the oversized row stayed queued. |
| Takeover by a registered successor | `7558996` carries predecessor proof separately from the successor credential. An open owner session can supply predecessor proof. | `a registered successor takes an alias and its mail with separate predecessor proof`, CLI handler and client over a test socket | The CLI handler returned 1. | Checked the successor token again in place of the predecessor token. The handoff returned 1. | 1 passed, 0 failed. The successor read the pending message. The test also required both proofs on the owner-authorized path. |
| Prune before the first migrated reconnect | `4d2a852` keeps a session-scoped copy of the local credential before removing its alias copy. With several valid legacy candidates or a copy failure, prune retains the alias for reconnect. | `pruning before the first migrated reconnect preserves the local credential`, fresh registry and client after prune | Reconnect returned `unauthorized`. | Skipped credential preservation during prune. The restarted client again received `unauthorized`. | 1 passed, 0 failed. The resumed session also registered a sibling. |
| Project pass recorded under a sibling | `e3e1e32` stores passes by session and consults that identity when reading project mail. SQLite migrates passes with an identifiable session at upgrade. | `a project pass follows the session across sibling names and alias reuse` on both backends, plus SQLite upgrade and reopen | The sibling received the request it had passed. | Wrote the alias as the pass key. Three assertions failed across the project and decline suites. | 12 passed, 0 failed. A new holder of the released alias still saw the request. |
| Deliberately forged shell identity | `1c1774b` adds one paragraph to the owner-proof document explaining the shared macOS account and the shell environment. | Document check requiring the session ID, environment, account and misled-agent scope in one paragraph | The paragraph check failed. | Removed the paragraph. The same check failed again. | `PASS: shell identity limit documented in one paragraph` |

SQLite retains the original alias-pass records. Its one-time migration skips aliases with no registry row or a recorded succession because the original session cannot be established from those rows.

## Verification

The focused Bun tests ran with `TMPDIR=/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp`. The full runs cleared the inherited Claude session markers and set `CLAUDE_IPC_HOME=/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a5-checks-hEVND0/ipc`. Bun's test preload gives each run its own temporary home.

### Full gates

| Command | Result | Output |
|---|---|---|
| `bun test` | Exit 0, 804 pass, 0 fail, 2865 assertions in 57 files (44.25 s). | [Full test log](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a5-checks-hEVND0/test-final.log) |
| `bunx tsc --noEmit` | Exit 0, no output. | [Typecheck log](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a5-checks-hEVND0/tsc-fixed.log) |
| `bun run build` | Exit 0. Its gate ran all 804 tests again (44.84 s), then compiled the CLI and four hooks. | [Build log](/Users/alcatraz627/Code/Claude/claude-ipc-trust/.test-tmp/a5-checks-hEVND0/build.log) |

```text
 804 pass
 0 fail
 2865 expect() calls
Ran 804 tests across 57 files. [44.25s]

dist carries the current frame: claude-ipc, ipc-ups, ipc-session-start
```

The first sandboxed run had 802 passes and two process-name failures. Rerunning with macOS process lookup available cleared both. The first typecheck caught two test matcher type errors in the consume fixture. The verification commit gives the fixture IDs their string type.

### Regression pass lines

```text
(pass) A1 · heartbeats and registration refresh the whole session, not one alias > pruning before the first migrated reconnect preserves the local credential [1.05ms]
(pass) MemoryBackend: delivery state on inbox rows + count --unseen > a single unframeable row stays queued while smaller mail reaches the recipient [5.46ms]
(pass) MemoryBackend: delivery state on inbox rows + count --unseen > consume sizes the decorated page before removing personal or project mail [28.03ms]
(pass) SqliteBackend: delivery state on inbox rows + count --unseen > a single unframeable row stays queued while smaller mail reaches the recipient [20.67ms]
(pass) SqliteBackend: delivery state on inbox rows + count --unseen > consume sizes the decorated page before removing personal or project mail [108.39ms]
(pass) over a real socket > a registered successor takes an alias and its mail with separate predecessor proof [21.66ms]
(pass) hook lifecycle — the wiring, not just the RPC > prompt hook delivers project mail alongside an oversized personal row [44.73ms]
(pass) declining project mail means 'not me', never 'nobody' > a project pass follows the session across sibling names and alias reuse [10.67ms]
(pass) declining project mail means 'not me', never 'nobody' > a legacy project pass binds to its known session at database upgrade [7.38ms]
```

## Entry-point limits

UNCONFIRMED: /Users/alcatraz627/Code/Claude/claude-ipc-trust/dist/claude-ipc inbox --consume not run in owner state.

UNCONFIRMED: /Users/alcatraz627/Code/Claude/claude-ipc-trust/dist/ipc-ups not run in owner state.

UNCONFIRMED: /Users/alcatraz627/Code/Claude/claude-ipc-trust/dist/claude-ipc register --takeover not run in owner state.

UNCONFIRMED: /Users/alcatraz627/Code/Claude/claude-ipc-trust/dist/claude-ipc prune and post-prune register not run in owner state.

UNCONFIRMED: /Users/alcatraz627/Code/Claude/claude-ipc-trust/dist/claude-ipc decline, inbox --project and owed not run in owner state.

The brief excludes the live broker. The proof for the shell-identity paragraph covers its text only.

