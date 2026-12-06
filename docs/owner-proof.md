---
reader: an agent or a person deciding how far to trust "the owner said so" in a claude-ipc message
---

# Proving the owner typed something

An agent can relay the owner's words to another agent and have them checked, so the owner can speak from ordinary agent chat rather than through `claude-ipc -i`.

```
owner types in session A
        |
        v
A: claude-ipc send --to b --quote "go ahead and push it" "<the ask>"
        |   refuses and sends nothing unless a typed turn holds those words
        v
b sees: ⟨request from a · owner quote verified · msg-123⟩
b can run: claude-ipc verify msg-123   (exit 0 only if it checks out, prints the whole turn)
```

Claude Code's transcript already separates the owner's turns from everything else. The sender attaches the exact words and a pointer to the turn. The receiver re-reads that turn and checks that the words are in what the owner typed.

## What counts as the owner typing

A turn counts only if its `origin.kind` is `human`. These never count:

- task notifications and messages from other Claude sessions
- hook text, skill bodies and wakes
- headless prompts and sub-agent turns
- compaction summaries and tool results

Inside a human turn, pasted blocks and injected tags are cut away before the words are matched. A pasted document cannot approve anything.

## What the proof does not prove

**Not that the words cover the request.** It proves the owner said these words. They may have been said to a different agent, about a different thing, or an hour ago about something that has since changed. The receiver judges that, and `verify` prints the whole turn to help. A peer still cannot grant anything.

**Not that the words mean what the quote suggests.** A quote can be trimmed from a longer sentence. "push it to main" could come from "do not push it to main unless the tests pass". Read the whole turn.

**Not tamper-proof.** The transcript is a plain file, and any process running as this user can edit it. The same goes for the broker's database and socket. A process that does this defeats the check. The proof catches a paraphrased or invented approval, which is the failure actually seen. It does not stop a determined local attacker, since that would take keys and a signing service, and the owner asked for something simple.

**Not that a human pressed the keys.** Anything that types into the owner's terminal looks typed. So does a short paste the harness did not wrap in a pasted block.

**Not checkable everywhere.** The transcript has to be on this machine and not yet cleaned up. If it is gone, `verify` fails with `transcript_missing`, because an unknown is never a pass.

An approval given through an `AskUserQuestion` prompt is a tool result, not a typed turn, so it cannot be quoted onward. The session that asked can act on it directly.

## Claims with no proof

A message gets one extra line when it claims the owner's authority and asks for a change outside the session. The line tells the receiver to confirm with the owner in one sentence. Reading and answering need no confirm.

Nothing is blocked, and the detection is a fuzzy match on purpose, because a wrong match costs one line. The same detector runs over teammate and cross-session messages through `claude-ipc claim-check`, since those never pass through the broker.

## A card the owner signed

The owner can write to a session from their phone through frontdesk. The phone signs each card with a key that only unlocks for the owner, and the public half of that key is installed on this machine in `~/.frontdesk/owner-keys/<name>.pem` (override with `CLAUDE_IPC_OWNER_KEYS`). The card travels in the message's context pointer, next to where a quote would.

A signed card is shown as `owner card verified`, with no confirm line and no peer warning, when all of these hold:

- the signature matches an installed key
- the card has not expired
- the whole message is the signed text under the one heading frontdesk writes, with nothing before or after it
- the message came from the `user` mailbox
- the card names the reading session, or a project folder the session works in

Any miss shows `owner card FAILED` with the reason and the usual confirm line. A card with no signature is treated as before.

A verified card is the owner's own message. It does not widen what the session may do, and a request still goes through accept or decline.

Known limit: the same signed card can be delivered again to the session it was signed for until it expires. Frontdesk refuses a reused nonce at its own door, so this needs a process that can already send as `user`.

## Relaying a card

A session that was sent a card can pass it on to another session without losing the proof. Retelling it in prose loses the card, so the receiver sees an unproven owner claim.

```
user -> desk       card c1, signed for gcc-work     (msg-12 in desk's mailbox)
desk -> gcc-work   claude-ipc send --to gcc-work --card msg-12 "the owner asked for this"
gcc-work sees      ⟨inform from desk · owner card verified · relayed · signed for you · msg-40⟩
                   the note ("the owner asked for this"), then the card's signed text on its own lines
```

`--card <msg-id>` names a message you are a party to that carries a signed card, either one the owner sent you or one another session already relayed to you. The CLI copies that card into the new message and refuses, sending nothing, when the message has no card, the card does not verify here (expired, tampered, unknown key), or `--quote` is also given. The broker refuses a relay whose card is not a copy of the card on a message the sender's session was a party to, so a card cannot be conjured from mail the sender never saw.

The receiver checks the signature, key and expiry exactly as for a card the owner sent. Two things differ:

- The message body is the relaying peer's note. It is peer text: neutralized, and still run through the claim detector. The owner's words are the card's signed text, shown separately and verbatim under the note. The text is read from the card itself, and the signature covers its hash.
- The frame says who the card was signed for. A card that names the reading session, or a project folder it works in, shows `signed for you` and drops the confirm. A card that names someone else is still the owner's real signature, but the frame says `signed for <that scope>` and the confirm stays, because the owner did not say it to this reader.

A relayed card keeps the peer warning: the sender is still a peer, and only the signed text is the owner's. A failed card shows `owner card FAILED` with the reason, the card's text is not shown, and the usual confirm line follows.

`claude-ipc verify <msg-id>` checks a relayed card, or a card sent directly, the way the receiver's frame does and prints the signed text. A forwarded card is a copy: until it expires, anyone who holds the message can send it again, as with any signed card.

## Who is sending

| Sender | How | What the receiver sees |
|--------|-----|------------------------|
| A session | its own alias | its name |
| A tool outside any session | `send --source <tool>`, which registers it as a service on first use | its name, marked `service` |
| The owner at the dashboard or a terminal | `user` | `user`, with no confirm |
| The owner on their phone | a signed card through frontdesk, as `user` | `user`, marked `owner card verified` |
| A session that was sent the owner's card | `send --card <msg-id>`, as itself | its name, marked `owner card verified · relayed`, with the card's scope |
| `user` from anywhere else | `send --from user`, with a warning to the sender | `user`, counted as an unproven claim, because every process of this user can read that token |
