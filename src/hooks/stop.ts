/**
 * Stop hook: heartbeat this session, and turn it around if it has unanswered asks.
 *
 * Fires at the end of each turn. It always heartbeats so the registry's view of
 * who is alive stays fresh. It then does the turn-end push: if a peer's
 * request/query is still waiting, it blocks the turn once — the session gets one
 * nudge to reply before going idle, then never blocks on that message again.
 * A plain inform never blocks; an inform that asks a question, or was sent with
 * --expect-reply, counts as an ask (see owed.ts). Like the other hooks it is best-effort and never blocks on
 * a downed broker.
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "../client.ts";
import { config } from "../config.ts";
import { isProjectAddress, projectPath, withinProject } from "../projectAddress.ts";
import { owesReply } from "../owed.ts";
import { aliasFor, emitContext, readHookInput } from "./shared.ts";

interface Ask {
  id: string;
  kind: string;
  fromAlias: string;
  body: string;
  ts?: number;
  toAlias?: string;
  deliveryState?: string;
  projectMember?: boolean;
  replyByS?: number | null;
  contextPtr?: { sessionId?: string; wake?: boolean; gentle?: boolean } | null;
}

/** How many unread messages, or how old the oldest, before the turn end says something. */
export const BACKLOG_COUNT = 10;
export const BACKLOG_AGE_S = 3 * 3600;

interface OwedRow {
  corr_id: string;
  reply_by_s: number | null;
}

/**
 * Copy each ask's reply window from the broker's digest onto the pending mail. A broadcast
 * never gets a ledger row, so the digest's null means "no record" there, not "nobody waits",
 * and it stays owed.
 */
export function markReplyWindows(pending: Ask[], digest: unknown): void {
  const sessions = (digest as { sessions?: Record<string, { owed?: OwedRow[] }> })?.sessions ?? {};
  const owed = Object.values(sessions).flatMap((s) => s?.owed ?? []);
  const waitFor = new Map(owed.map((o) => [o.corr_id, o.reply_by_s]));
  for (const m of pending) {
    if (m.toAlias !== "*" && waitFor.has(m.id)) m.replyByS = waitFor.get(m.id);
  }
}

/** What the turn-end push should do with this session's pending mail. */
export type PushDecision =
  | { kind: "block"; reason: string; mark: string[] } // block once; mark these ids as blocked
  | { kind: "remind"; context: string } // already blocked — a quiet additionalContext nudge
  | { kind: "none" }; // nothing waiting worth turning the session around for

/** A per-message marker: a truthy file means this ask already fired its one block. */
const markerPath = (id: string): string => join(config.blockedDir, encodeURIComponent(id));
const alreadyBlocked = (id: string): boolean => existsSync(markerPath(id));

/** Record that this ask has had its one block. False when we could not write it down. */
function markBlocked(id: string): boolean {
  try {
    mkdirSync(config.blockedDir, { recursive: true });
    writeFileSync(markerPath(id), "");
    return true;
  } catch {
    return false;
  }
}

const preview = (body: string): string => (body.length > 140 ? `${body.slice(0, 140)}…` : body);

/** A notice its sender asked to wake the session: nothing is owed, but it should be seen. */
const wantsWake = (m: Ask): boolean => m.kind === "inform" && m.contextPtr?.wake === true && (!m.toAlias?.startsWith("proj:") || !m.deliveryState || m.deliveryState === "queued");

/** The one-time turn-end block: name the sender, the ask, and how to answer it. */
function blockReason(fresh: Ask[], self: string): string {
  const m = (fresh.find((x) => owesReply(x)) ?? fresh[0]) as Ask;
  const more = fresh.length > 1 ? ` (+${fresh.length - 1} more waiting)` : "";
  if (!owesReply(m)) {
    const mailbox = m.toAlias && isProjectAddress(m.toAlias)
      ? `--project '${projectPath(m.toAlias).replaceAll("'", "'\\''")}'` : self;
    return (
      `${m.fromAlias} sent you a notice meant to wake you${more}: "${preview(m.body)}" (${m.id}). ` +
      `Read it with: claude-ipc inbox ${mailbox}; end it with: claude-ipc done ${m.id}. ` +
      `This turn-end reminder fires once for this message.`
    );
  }
  const decline = m.kind === "request" ? ", or ipc_accept / decline it" : "";
  return (
    `${m.fromAlias} sent you ${m.kind === "inform" ? "an" : "a"} ${m.kind} you haven't answered${more}: "${preview(m.body)}" (${m.id}). ` +
    `Reply with: claude-ipc reply ${m.id} --from ${self} "<your answer>"${decline}. ` +
    `This turn-end reminder fires once for this message.`
  );
}

/**
 * Decide the turn-end push from this session's pending mail — the pure core.
 *
 * Only an ask is worth turning a session around for: a request/query, or an inform
 * that holds a question. Never one from a machine sender (a service announcing a
 * result), and never a request sent with --no-reply-expected: it wakes the session
 * to do something, and nobody is waiting on an answer. A waiting ask blocks the
 * turn exactly once (`wasBlocked` reports which ids already fired), then degrades
 * to a quiet reminder so we never fight the platform's consecutive-block cap.
 */
export function decidePush(pending: Ask[], self: string, wasBlocked: (id: string) => boolean): PushDecision {
  // A gentle ask never holds a turn and is never re-listed: it was shown on arrival, and
  // its sender asked for one reminder at most, which the broker sends.
  const asks = pending.filter((m) => m.contextPtr?.gentle !== true && ((owesReply(m) && m.replyByS !== null) || wantsWake(m)));
  if (asks.length === 0) return { kind: "none" };
  const fresh = asks.filter((m) => !wasBlocked(m.id));
  if (fresh.length > 0) return { kind: "block", reason: blockReason(fresh, self), mark: fresh.map((m) => m.id) };
  // A wake notice owes nothing, so once it has had its one block it is not mentioned again.
  const owed = asks.filter((m) => owesReply(m));
  if (owed.length === 0) return { kind: "none" };
  const items = owed.map((m) => `${m.fromAlias}'s ${m.kind} (${m.id})`).join(", ");
  return { kind: "remind", context: `Still awaiting your reply: ${items}. Use claude-ipc reply … or decline.` };
}

/**
 * Turn the decision into an action, and never block on a promise we can't keep.
 *
 * "Blocks once" rests entirely on being able to write the marker down: an ask with no
 * marker reads as fresh, so a write that keeps failing would re-block at EVERY turn end,
 * for good — the human wedged out of their own session by a reminder about someone
 * else's mail. If we cannot record it, we say it quietly instead.
 */
export function applyPush(
  d: PushDecision,
  record: (id: string) => boolean,
): { kind: "block"; reason: string } | { kind: "context"; text: string } | { kind: "none" } {
  if (d.kind === "remind") return { kind: "context", text: d.context };
  if (d.kind !== "block") return { kind: "none" };
  const recorded = d.mark.map(record).every(Boolean);
  return recorded ? { kind: "block", reason: d.reason } : { kind: "context", text: d.reason };
}

const ageWords = (s: number): string => (s >= 3600 ? `${Math.floor(s / 3600)}h` : `${Math.max(1, Math.floor(s / 60))}m`);

/**
 * The one-line backlog reminder, or null while the box is small and young.
 *
 * It counts mail addressed to this session only: project mail is shared, so it is
 * not this session's backlog. The line names who the unread mail is from, so the
 * reader can tell a pile of bot notices from a person waiting.
 */
export function decideBacklog(pending: Ask[], self: string, nowS: number): string | null {
  const mine = pending.filter((m) => !m.toAlias?.startsWith("proj:"));
  if (mine.length === 0) return null;
  const oldest = Math.min(...mine.map((m) => m.ts ?? nowS));
  const age = Math.max(0, nowS - oldest);
  if (mine.length <= BACKLOG_COUNT && age <= BACKLOG_AGE_S) return null;
  const bySender = new Map<string, number>();
  for (const m of mine) bySender.set(m.fromAlias, (bySender.get(m.fromAlias) ?? 0) + 1);
  const ranked = [...bySender].sort((a, b) => b[1] - a[1]);
  const shown = ranked.slice(0, 4).map(([from, n]) => `${from} ${n}`);
  const rest = ranked.length > 4 ? `, +${ranked.length - 4} more senders` : "";
  return (
    `claude-ipc: ${mine.length} unread for ${self}, the oldest ${ageWords(age)} old (${shown.join(", ")}${rest}). ` +
    `Clear them now: read with claude-ipc inbox ${self}, end each handled one with claude-ipc done <id>, ` +
    `or end the lot with claude-ipc inbox ${self} --consume. This reminder fires once for this session.`
  );
}

/** Claim the one backlog reminder this session gets. Distinguishes "already sent" from "cannot record it". */
function claimBacklogNudge(sessionKey: string): "claimed" | "already" | "unwritable" {
  const dir = join(config.metaDir, "backlog-nudged");
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, encodeURIComponent(sessionKey)), String(Date.now()), { flag: "wx" });
    return "claimed";
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EEXIST" ? "already" : "unwritable";
  }
}

export async function main(): Promise<void> {
  const input = await readHookInput();
  const alias = aliasFor(input);
  const client = new Client(config.socketPath);

  // Heartbeat first — best-effort, independent of the push below.
  try {
    await client.heartbeat(alias);
  } catch {
    // broker unreachable — heartbeat is best-effort
  }
  if (input.agent_id) return; // a helper's turn ended, not this session's

  // Turn-end push. A broker-down check throws → we fall through and never block:
  // a dead broker must not wedge a session at its turn boundary.
  try {
    const pending = ((await client.check(alias)).messages ?? []) as Ask[];
    // Project asks nag every member session the same way — whoever replies
    // first consumes the ask for the whole project. Peek is non-consuming.
    try {
      const cwd = input.cwd ?? process.cwd();
      const projectMail = ((await client.checkProject(cwd, false, alias)).messages ?? []) as Ask[];
      pending.push(...projectMail.filter(m => !m.contextPtr?.wake || (m.projectMember ?? (!!m.toAlias && withinProject(cwd, projectPath(m.toAlias))))));
    } catch {
      // project peek is best-effort; session mail already covered above
    }
    // Whether anyone waits on an ask lives on the broker's ledger, not on the message.
    // Should this look-up fail, every ask stays owed, as it would with no flag at all.
    if (pending.some((m) => owesReply(m))) {
      try {
        markReplyWindows(pending, await client.digest(input.cwd ?? process.cwd()));
      } catch {
        // owed by default, see above
      }
    }
    const out = applyPush(decidePush(pending, alias, alreadyBlocked), markBlocked);
    if (out.kind === "block") {
      process.stdout.write(JSON.stringify({ decision: "block", reason: out.reason }));
    } else {
      // No fresh ask holds the turn, so it may end, unless the unread pile has grown large or old.
      // An ask already reminded about does not hide the pile: a long-open one is how piles form.
      const backlog = decideBacklog(pending, alias, Math.floor(Date.now() / 1000));
      const claim = backlog ? claimBacklogNudge(input.session_id ?? alias) : "already";
      if (backlog && claim === "claimed") process.stdout.write(JSON.stringify({ decision: "block", reason: backlog }));
      else if (backlog && claim === "unwritable") await emitContext("Stop", backlog);
      else if (out.kind === "context") await emitContext("Stop", out.text);
    }
  } catch {
    // broker down or check failed — never block the turn
  }
}

if (import.meta.main) void main();
