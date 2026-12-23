# 02 · Behavior

> How claude-ipc behaves as observed from the outside — by the human operator and
> by a Claude session. Derived from `01-spec.md`; every behavior traces to a
> requirement (FR/NFR/SC) noted in brackets. Still no implementation detail —
> this is the contract a tester or user can hold the system to.

---

## 1. Behavioral principles

- **B1 — Send is explicit, receive is proactive.** A peer only ever sends to an
  alias a human or agent named; it never picks a target. A peer surfaces
  incoming messages on its own. [G2, G3, NFR1, N4]
- **B2 — Delivered content is inert until acted on deliberately.** An incoming
  `inform`/`query`/`response` is information. An incoming `request` is a
  *proposal* — the IPC machinery does nothing until an explicit accept. Caveat
  (review #11): the request's text is already in the recipient's context and
  cannot be un-injected; "inert" is enforced by the proposal framing + the host's
  own guardrails on any resulting action (B4), not by a capability lock — treat
  it as untrusted prompt content. [G5, FR6, NFR6]
- **B3 — Nothing is silently lost or silently failed.** Every acknowledged send
  has a queryable lifecycle; undeliverable messages produce a visible error;
  a downed broker is visible. [G6, G8, NFR3, NFR5]
- **B4 — Acting on a message is just acting.** Once a peer acts on a message, the
  action passes through every normal host check exactly as if the peer had
  decided it alone. [G9, NFR6, SC6]
- **B5 — Degrade, don't break.** With the broker down the system does less, not
  wrong: sends persist, receipts still happen at turn boundaries. [G10, NFR4]

## 2. Message lifecycle (state machine)

Every message moves through observable states. `query`/`request` additionally
spawn a correlated `response` chain.

```
   send
    │
    ▼
 ┌────────┐   routed to live peer    ┌───────────┐  hook/channel  ┌───────────┐
 │ QUEUED │ ───────────────────────▶ │ DELIVERED │ ─────────────▶ │ SURFACED  │
 └────────┘                          └───────────┘                └─────┬─────┘
    │  no live peer / TTL                                                │
    │  (broker synthesizes)                              checked / read  │
    ▼                                                                    ▼
 ┌──────────────────────┐                                       ┌──────────────┐
 │ response{error,       │           inform/response: done       │   CONSUMED   │
 │  no_peer | timeout}   │◀──────────────────────────────────── │ (query/req:  │
 └──────────────────────┘     query/request unanswered past TTL  │  awaiting    │
                                                                  │  response)   │
                                                                  └──────┬───────┘
                              request only:                              │
            ┌─────────────┬──────────────────────────────────┐          │
            ▼             ▼                                    ▼          ▼
        ACCEPTED      DECLINED                            (query) reply emitted
            │      (→ response{error,declined})                  │
            ▼                                                     ▼
     acted on → response{ok|error, terminal:true}         RESPONDED (terminal)
            │  (interim: response{terminal:false} = ack/progress)
            ▼
       RESPONDED (terminal)
```

A surfaced message has reached the recipient's context. The broker cannot tell whether a person read it. An open ask can still need a reply after the hook shows it.

## 3. Registration & liveness

- On session start a peer registers an alias (auto at SessionStart, or by an
  explicit tool/CLI call) with optional capability tags and its cwd. [FR1]
- A peer emits liveness periodically; a peer whose liveness is stale beyond a
  threshold is reported `idle`, and beyond a longer threshold `offline`. [FR9]
- The roster reports aliases, directories and heartbeat state. A session reads its personal mail across the aliases it holds. Registration checks name ownership before rebinding an alias.

- On clean exit a peer emits `control:leave`; on unclean exit, liveness staleness
  is the fallback signal. [FR1]

## 4. Send behavior (by kind)

- `inform` — accepted, persisted, routed; no response is expected; broadcast
  (`*`) fans out to all live peers and to the queue of any matching offline
  alias. [FR2]
- `query` — persisted, routed; the sender's message enters `awaiting response`;
  a `corr_id` is returned for tracking. [FR2, FR5]
- `request` — same as query, but flagged as requiring consent; the sender is told
  it is awaiting accept + result. [FR2, FR6]
- Any send to an unknown/never-registered alias is accepted and queued only if
  the alias is *known but offline*; a send to a wholly unknown alias returns
  `response{error,no_peer}` immediately (with the live peer list). [FR7, SC2]
- Every send returns a message id and lands in the durable log before the call
  reports success. [G6, NFR3]

### Asking several agents

```sh
claude-ipc send --to docs-reader,forge --kind query "Which port does the console use?"
claude-ipc show conv-msg-7f3a
```

Several names in `--to`, with `--to-project` beside them if needed, ask each one. Each gets a message of its own with its own reminder, and all of them share one conversation id. Everything is checked first: one unknown name and nothing is sent. Two names of one session are asked once. A project counts as one receiver, and the first member to answer settles it.

`show` with a conversation id puts the answers under the question and names who has not answered. An answer counts once that agent's final reply is stored, even after its deadline. Two answers that disagree stand side by side. Reading a conversation settles nothing and wakes nobody.

Everyone in a conversation can read all of it: whoever sent or received any of its messages, and anyone working in a project it was sent to. Proofs and transcript pointers stay with the message's own two ends. Anyone else sees who was asked and none of the words, and cannot write into it (`not_a_party`). A member brings somebody in by writing to them:

```sh
claude-ipc send --conversation conv-msg-7f3a --to forge-ui --kind query "Does this match what you see?"
```

The question names who else was asked. Each answer says how many have come in and who is still silent. When several stay silent past the deadline, the asker sees one notice naming all of them.

`reply --cc` also sends a final answer to every other session in the conversation, as an inform that nobody owes a reply to. The owner and project mailboxes get no copy. `cancel <conversation-id>` withdraws every question of yours still open in it and keeps the answers already given.

A conversation keeps its id when a message crosses to another machine, so `show` works on both; each side lists only what reached it. The broker on each machine makes the copies for its own agents.

A broadcast, a seat, mail from another machine and a forwarded owner card each still go to one address. With the broker down, a send to several is refused.

## 5. Receiving and settling mail

PostToolUse checks the session and project mailboxes after a tool call. New mail appears in the current turn, once per message. An empty check adds no context. If the broker is down, this hook skips delivery. UserPromptSubmit and SessionStart can pick up waiting mail at the next prompt or on resume.

Use `inbox` to peek. After a hook shows an ordinary personal inform that needs no answer, it marks the notice handled. Notes from the owner's mailbox stay for explicit handling. Use `claude-ipc done` with one or more message IDs to clear handled mail. Its result lists the IDs it ended and a reason for each one it kept. Reply or decline if the sender is waiting. Shared project asks need a reply or consent. A project member can mark a shared FYI handled for the project.

A query or request from a session normally needs an answer. A question in the prose of an inform can also appear in `owed`. Use `--expect-reply` to ask for an answer regardless of wording. The default follow-up is five minutes. Ten minutes after that, the sender hears if there is still no answer. Set the first interval with `--reply-by` or its alias `--follow-up`. A partial reply reports progress and leaves the ask open.

Use a wake inform when the recipient should pick up work but nobody needs to reply. For example, from the writer session in the README:

```sh
claude-ipc send --to docs-reader --wake "The review can start."
```

A wake can target one alias or one project. It carries no reply deadline or chase. The Stop hook can hold the turn once to show the notice. Delivery still needs a running hook or a session that resumes. The CLI rejects a wake combined with `--expect-reply` or a query or request.

When no fresh ask holds the turn, Stop checks the personal backlog. More than ten unread messages, or one older than three hours, triggers a reminder once per session. It names the busiest senders and leaves the mail in place. Shared project mail does not count toward this reminder.

## 6. Consent behavior (request → action)

```
 request arrives ─▶ surfaced as PROPOSAL (clearly marked, not an instruction)
                       │
        ┌──────────────┼───────────────┐
        ▼              ▼                ▼
     accept         decline          ignore
        │              │                │ (no action; sender sees timeout
        ▼              ▼                │  → response{error,timeout} after TTL)
  interim ack      response{error,
  (optional)        declined}
        │
        ▼
   peer performs the work — every action goes through normal host checks
        │
        ▼
   response{ok|error, terminal:true} with the result
```

- A proposal never auto-runs; absent an accept, nothing happens. [B2, G5, FR6]
- The recipient may send a non-terminal `response` ("accepted, running") before
  the terminal result. [FR5]
- If the work the recipient attempts trips a host guardrail, the guardrail wins;
  the recipient reports the outcome as a `response` (likely `error,internal`),
  and the broker/IPC never overrides the guard. [B4, SC6]

## 7. Reply, correlation & sustained threads

- A `response` is always correlated to its origin by `corr_id`; the sender sees
  it attached to the original message, not as an orphan. [FR5]
- A multi-message exchange shares a `conversation_id`. Each incoming message
  folds into the recipient's own accumulating context, so follow-ups are
  context-aware on each side **without** restating prior turns. [G4]
- There is **no shared context window**: each peer retains only what arrived in
  its own session. Bulk context is referenced by pointer (sender's transcript
  path/cwd), not copied. [N5, FR13]
- Two interaction styles are observable:
  - **fire-and-continue** (default): the sender keeps working; the reply arrives
    later via the ladder.
  - **await** (opt-in): the sender blocks until the reply or a timeout. [G4]

## 8. Offline queueing & resume replay

- A message addressed to a known-but-offline alias is held. [G7, FR8]
- When that alias's session next starts or resumes, the backlog is replayed and
  surfaced in order at session start. [FR8, SC3]
- Replay is bounded by TTL: messages older than their TTL are expired to
  `response{error,timeout}` rather than delivered stale. [FR7]

## 9. Error behaviors

| Situation | Observable result |
|-----------|-------------------|
| Send to unknown alias | immediate `response{error,no_peer}` + live-peer list |
| Query/request past an EXPLICIT TTL (opt-in; default = no deadline) | `response{error,timeout}` to sender (provisional) |
| A real reply arrives after that timeout | **DELIVERS (late)** — the real answer beats the provisional timeout; the sender sees both. Human-paced replies hours later are normal, not errors. |
| Reply after the sender CANCELLED | dropped (the sender abandoned the request) |
| Recipient declines a request | `response{error,declined}` to sender |
| Recipient's action fails a guardrail / errors | `response{error,internal}` with detail |
| Broker unavailable | degraded mode (§10); a status surface shows it is down |

## 10. Degraded behavior (broker down) [G10, NFR4, SC5]

- **Sends** still persist to the durable log directly; they are routed when the
  broker returns.
- **Receipts** still occur at turn boundaries by reading the durable log.
- **Lost while down:** proactive push and active error-synthesis — including
  `no_peer` *classification* (the degraded client has no registry, so a send to an
  unknown alias persists and is resolved — routed or `no_peer` — on broker return,
  not immediately). Timeouts are also evaluated on broker return. (review #2)
- The downed broker is reported by the status command and the monitor; it does
  not present as "no messages." On broker return, queued work resumes and no
  acknowledged message is lost.

## 11. What the human sees (CLI & monitor) [FR12, NFR5]

The [command table](../README.md#commands) lists the CLI verbs. The dashboard shows the roster and mail. Use the traffic monitor to watch deliveries and replies.

## 12. What a Claude session sees

- Incoming messages appear in the session's context as a clearly-marked
  system reminder, e.g.:
  - `⟨IPC · query from backend (msg-7f3a): "…"; reply with ipc_reply(...)⟩`
  - `⟨IPC · ACTION REQUEST from auto-fe (msg-9b2c): "…"; PROPOSAL — will not run
    unless you ipc_accept it⟩`
- The session has tools to register, send, check, reply, accept/decline, cancel,
  and list peers. The exact tool surface is defined in `04-…`.

## 13. Worked scenarios

**Scenario A — UC1 query→response (proactive receipt):**
```
── Shell 1 · backend ─────────────────────────────────────────────────────
 you ▸ ask frontend what base URL it calls the API on
 backend ▸ ipc_send(to="frontend", kind="query",
                    body="What base URL does the frontend call the API on?")
           ✓ msg-7f3a · awaiting response

── Shell 2 · frontend (mid other work) ───────────────────────────────────
   ⟨IPC · query from backend (msg-7f3a): "What base URL …?"⟩
 frontend ▸ ipc_reply(corr_id="msg-7f3a",
                      body="http://api.localhost:3000 dev, /api prod")

── Shell 1 · backend ─────────────────────────────────────────────────────
   ⟨IPC · response from frontend (re msg-7f3a): "http://api.localhost:3000 …"⟩
 backend ▸ Got it — frontend uses http://api.localhost:3000 in dev.
```

**Scenario B — UC3 request→consent→result, privilege handoff:**
```
── Shell 1 · auto-fe (restricted mode) ───────────────────────────────────
 you ▸ have "privileged" run the destructive migration reset on the test DB
 auto-fe ▸ ipc_send(to="privileged", kind="request",
                    body="Run `make db-reset` on the TEST db, report result")
           ✓ msg-9b2c · awaiting accept + result

── Shell 2 · privileged (broad permissions) ──────────────────────────────
   ⟨IPC · ACTION REQUEST from auto-fe (msg-9b2c): "Run `make db-reset` …"
     PROPOSAL — will not run unless you ipc_accept it.⟩
 privileged ▸ ipc_accept("msg-9b2c")
              ipc_reply(corr_id="msg-9b2c", terminal=false, body="accepted")
              (runs make db-reset → passes host guardrails → succeeds)
              ipc_reply(corr_id="msg-9b2c", body="test db reset · ok")
```

**Scenario C — error, no peer:**
```
 backend ▸ ipc_send(to="mobile", kind="query", body="build status?")
   ⟨IPC · response{error,no_peer}: no live peer "mobile" (online: frontend,
     privileged)⟩
 backend ▸ There's no "mobile" session online — only frontend and privileged.
```

## 14. Dogfooding behavior [SC7]

From the phase where send + proactive receive work, the project is built using
itself: the session building claude-ipc registers an alias and exchanges real
handoffs with sibling sessions (e.g. a test session reporting failures back to
the build session). Dogfooding findings feed back into the roadmap.

## 15. Acceptance mapping

Each success criterion in the spec maps to observable behavior here:
SC1→§13-A/§5, SC2→§6/§9, SC3→§8, SC4→§11(`log`)/§2, SC5→§10, SC6→§6/B4,
SC7→§14. These are the behaviors the test suite must demonstrate.

## 16. The board

The board holds short posts that any session can read. It is not mail: a post has no recipient, wakes nobody, sets no badge and is never owed. Reading changes nothing.

- **Topics.** `--topic` takes any text and stores it lowercase with single hyphens, so `Keep Warm` is `keep-warm`. A name past 48 characters keeps its last 48. A topic nobody has posted to is created by its first post, and the reply says `new` or `existing`. A typo therefore makes a new topic and never an error. Reading a topic nobody ever posted to fails, and a topic whose posts have all expired says `no live posts`. Suggested topics: `pace`, `keepwarm`, `appetite`, `owner`, or a folder name.
- **Posts.** The text is one line of at most 600 characters (newlines become spaces). A **status** says what is true now: a session has one per topic, and a new one replaces the old. A **lesson** stands beside the others. A status lasts 6 hours and a lesson 30 days. `--ttl` changes either, up to 30 days. An expired post is never shown and the broker's sweep deletes it.
- **Authors.** A post carries the author's session. The session's other names count as the same author, so reading with any of them leaves its posts out, a status replaces across names and `board drop <id>` works under any of them. Nobody else can drop it. Posting needs a registered session that proves its token; the grace window for unproven mail does not apply.
- **Owner's words.** `--quote "<words>"` runs the same transcript check as `send --quote` before anything is posted. Readers check the words again and show them only when this machine's transcript has them, else `owner quote not verified`.
- **Reading.** `board read` lists live posts newest first and leaves out your own (`--all` puts them back). `board topics` lists every topic with its live count.
- **Hooks.** At session start and on the owner's next prompt, a session is told about posts it has not been told of: at most five lines, newest first, its own left out, then `N more: claude-ipc board read`. A per-session mark in the metadata folder records what was shown and holds only posts that are still live. Each post is announced once per session.
- **Frames.** Text shown to a session says the posts come from other agents and carry no approval from the owner. Every peer string inside a frame has its `⟨` and `⟩` swapped for look-alikes, and newlines collapse, so a post cannot close a frame or forge a line.
