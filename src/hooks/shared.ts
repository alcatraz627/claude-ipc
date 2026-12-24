/**
 * Shared plumbing for the Claude Code hooks that deliver IPC messages.
 *
 * The hooks are how a recipient becomes aware of messages without being told to
 * check: at a turn boundary (UserPromptSubmit) or on resume (SessionStart). This
 * module reads the host's hook JSON, resolves which alias this session is, claims
 * its freshly-queued messages, and renders them for context injection.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { deriveAlias, readAliasForSession, sanitizeAlias } from "../aliasStore.ts";
import { TIER_RULE, TIER_WORD, TIERS, trustOf, USER_SENTINEL, type Tier, type Trust } from "../authority.ts";
import { BrokerError, type Client } from "../client.ts";
import { config } from "../config.ts";
import { owesReply } from "../owed.ts";
import { cleanSenderLabel, humanAge, type BoardPost, type ContextPtr } from "../models.ts";
import { verifyOwnerQuote } from "../ownerProof.ts";

/**
 * The once-per-session claim on "this session has already been shown its
 * project's orphaned mail". SessionStart writes it when it surfaces the note at
 * boot; the per-turn UPS hook reads it so a session that got the note at start
 * isn't told again, and only surfaces the note itself when SessionStart never
 * ran (a resume). Keyed by session id in its own subdir so it can't collide
 * with the alias-keyed transcript pointers in metaDir.
 */
const orphanMarker = (sessionId: string): string => join(config.metaDir, "orphan-shown", encodeURIComponent(sessionId));

export function orphanAlreadyShown(sessionId: string): boolean {
  return existsSync(orphanMarker(sessionId));
}

export function markOrphanShown(sessionId: string): void {
  try {
    mkdirSync(join(config.metaDir, "orphan-shown"), { recursive: true });
    // Exclusive create: two concurrent same-session hooks racing this claim would
    // both pass an existsSync check and both briefs. "wx" makes the winner unique;
    // the loser's EEXIST is swallowed as "already claimed".
    writeFileSync(orphanMarker(sessionId), String(Date.now()), { flag: "wx" });
  } catch {
    // already claimed (EEXIST) or unwritable — at worst the note repeats once, never drops
  }
}

export interface HookInput {
  session_id?: string;
  cwd?: string;
  transcript_path?: string;
  hook_event_name?: string;
  source?: string;
  session_title?: string; // present on SessionStart only (set via --name / /rename)
  /** Set when a helper agent's own step ran the hook. It shares its parent's session id, so mail shown there never reaches the session it was sent to. */
  agent_id?: string;
}

export async function readHookInput(): Promise<HookInput> {
  try {
    const text = await Bun.stdin.text();
    return text ? (JSON.parse(text) as HookInput) : {};
  } catch {
    return {};
  }
}

/**
 * This session's alias — the one identity all three hooks resolve to.
 *
 * Precedence: an explicit CLAUDE_IPC_ALIAS override wins; then the session title
 * (SessionStart only) so naming your session auto-registers it; then the alias
 * SessionStart recorded for this session id (how the per-turn hooks, which never
 * see the title, reach the same mailbox); then a readable name derived from the
 * cwd and session id, so an unnamed session is still addressable by something a
 * human would type instead of a raw UUID (zero config, deterministic per hook).
 */
export function aliasFor(input: HookInput): string {
  if (process.env.CLAUDE_IPC_ALIAS) return process.env.CLAUDE_IPC_ALIAS;
  const fromTitle = sanitizeAlias(input.session_title);
  if (fromTitle) return fromTitle;
  const stored = readAliasForSession(input.session_id);
  if (stored) return stored;
  return deriveAlias(input.cwd, input.session_id);
}

export async function emitContext(hookEventName: string, additionalContext: string, delivery?: HookDelivery | null): Promise<void> {
  const json = JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext } });
  await new Promise<void>((resolve, reject) => {
    process.stdout.write(json, error => error ? reject(error) : resolve());
  });
  await delivery?.endShown();
}

interface InMsg {
  id: string;
  kind: string;
  fromAlias: string;
  toAlias?: string;
  corrId: string | null;
  status: string | null;
  errorCode: string | null;
  body: string;
  /** On broker chase notices only: the chased ask's fate (open/responded/cancelled/parked). */
  askState?: string;
  conversationId?: string | null;
  contextPtr?: ContextPtr | null;
}

/**
 * The extra words inside a message's frame: its trust tier, and whether it is a service.
 *
 * These sit inside the ⟨…⟩ on purpose. A body is neutralized and cannot open a frame, so
 * a peer writing "owner, verified" in its message cannot produce this.
 */
function frameMarks(m: InMsg, self: string, cwd?: string, sessionId?: string): { marks: string; detail: string | null; trust: Trust | null } {
  const trust = trustOf({ ...m, self, cwd, readerSessionId: sessionId });
  const isService = m.contextPtr?.sessionId?.startsWith("svc:") && m.fromAlias !== USER_SENTINEL;
  // A tag can carry a session or folder name, so it is neutralized like any other text in the frame.
  const unverifiedNotice = m.fromAlias === "ipc" && m.contextPtr?.unverifiedIdentity;
  // Which program and model sent it, as the sender's client said: shown so a reader knows who it is talking to.
  const who = cleanSenderLabel(m.contextPtr?.sender);
  const via = who ? [who.model ? `${who.runtime}, ${who.model}` : who.runtime] : [];
  const marks = [...via, ...(unverifiedNotice ? ["unverified actor"] : []), ...(isService ? ["service"] : []), ...(trust ? [neutralizeFrame(trust.tag)] : [])].map((w) => ` · ${w}`).join("");
  return { marks, detail: trust?.detail ? neutralizeFrame(trust.detail) : null, trust };
}

/**
 * The lines an owner card adds to its frame: the lane the owner wants, how to send a
 * receipt, and what a side task is. Empty for anything that is not an owner card.
 *
 * They live in the frame because a signed card's body must stay exactly what the phone
 * signed, so nothing can be added to it. The lane is unsigned metadata and is shown as such.
 */
export function cardLines(m: { fromAlias: string; contextPtr?: ContextPtr | null; id: string; kind?: string }, failed = false): string[] {
  const card = m.contextPtr?.card;
  // A card whose signature failed gets no instructions: only its failed mark is shown.
  if (m.fromAlias !== USER_SENTINEL || !card || failed) return [];
  // The side-task line belongs to the card itself; a follow-up on it is a question, not a new task to hand off.
  const original = m.kind === undefined || m.kind === "request";
  return [
    ...(typeof card.lane === "string" && card.lane ? [`   lane: ${neutralizeFrame(card.lane)}`] : []),
    // A note asks for nothing back, so it gets no receipt line.
    ...(m.kind === "inform" ? [] : [`   Send a receipt like 'on it' with claude-ipc reply ${m.id} --partial; send the result as the final reply.`]),
    ...(card.verb === "side" && original ? ["   Side task: hand it to a helper sub-agent and keep your own work going; the helper replies on this card."] : []),
  ];
}

/** What to do about this message, spelled out as commands the recipient can run as-is. */
function actions(m: InMsg, self: string, tier: Tier | undefined): string[] {
  // Unverified mail gets no work commands, only the way to say why nothing was done.
  if (tier === "unverified") return m.kind === "response" ? [] : [`   say so:  claude-ipc reply ${m.id} --from ${self} "<why you did not act>"`];
  // Another machine is owed words and no work, so accepting is not offered.
  if (tier === "device") return m.kind === "response" ? [] : [`   answer:  claude-ipc reply ${m.id} --from ${self} "<your answer>"`];
  if (m.kind === "request") {
    return [
      `   accept:  claude-ipc accept ${m.id} --as ${self}      (then do the work, then reply)`,
      `   decline: claude-ipc decline ${m.id} --from ${self} "<why>"`,
    ];
  }
  if (m.kind === "query") {
    return [
      `   answer:  claude-ipc reply ${m.id} --from ${self} "<your answer>"`,
      `   defer:   claude-ipc snooze ${m.id} --as ${self}   (keeps it owed, stops the nudging)`,
      `   If you don't answer, they are told at their deadline and may act without you.`,
    ];
  }
  return [];
}

/** What a message that is part of a conversation adds: who else was asked, how many have answered, where to read it all. */
function conversationLines(m: InMsg): string[] {
  if (!m.conversationId) return [];
  const show = `claude-ipc show ${neutralizeFrame(m.conversationId)}`;
  const names = (list: string[]): string => list.map(neutralizeFrame).join(", ");
  const group = m.contextPtr?.group;
  if (group && m.kind === "response") {
    const waiting = group.asked.filter((name) => !group.answered?.includes(name));
    const count = group.asked.length - waiting.length;
    return [`   ${count} of ${group.asked.length} answered${waiting.length ? `, waiting on ${names(waiting)}` : ""} · read them together: ${show}`];
  }
  if (group) {
    const others = group.asked.filter((name) => name !== m.toAlias);
    return [`   also ${m.kind === "inform" ? "told" : "asked"}: ${names(others)} · all answers: ${show}`];
  }
  return m.contextPtr?.joins ? [`   what was said before: ${show}`] : [];
}

/** The broker writes one notice for each agent that stayed silent. Those about one question become one, naming them all. */
function foldSilence(messages: InMsg[]): InMsg[] {
  const byQuestion = new Map<string, InMsg[]>();
  const questionOf = (m: InMsg): string | undefined => (m.fromAlias === "ipc" && m.contextPtr?.silence ? m.contextPtr.group?.question : undefined);
  for (const m of messages) {
    const question = questionOf(m);
    if (question) byQuestion.set(question, [...(byQuestion.get(question) ?? []), m]);
  }
  return messages.flatMap((m) => {
    const all = byQuestion.get(questionOf(m) ?? "") ?? [];
    if (all.length < 2) return [m];
    if (m !== all.at(-1)) return [];
    const who = all.map(({ contextPtr }) => `${contextPtr!.silence!.to}${contextPtr!.silence!.acknowledged ? " (acknowledged)" : ""}`);
    return [{ ...m, askState: undefined, body: `[claude-ipc] NO REPLY YET: ${who.join(", ")}. You may proceed without them; a late reply will still reach you.` }];
  });
}

/**
 * Neutralize the frame delimiters in text that goes INSIDE a rendered frame.
 *
 * Each message is wrapped in ⟨…⟩; a body or sender-chosen alias holding those same
 * brackets could forge a second header and impersonate a different sender to the
 * reading agent. Swap them for look-alikes (‹ ›) — still readable, can't close the
 * real frame or open a fake one.
 */
export function neutralizeFrame(text: string): string {
  return text.replace(/⟨/g, "‹").replace(/⟩/g, "›");
}

/**
 * Render incoming messages as a context block the recipient can act on directly.
 *
 * Every command is printed ready to run, with the recipient's OWN alias filled in —
 * an agent that has to guess its own name guesses wrong, which is the failure that
 * left this whole subsystem deaf for weeks.
 */
export function formatMessages(messages: InMsg[], self: string, cwd?: string, sessionId?: string): string {
  // A chase for a settled ask is noise wearing a pending badge — fold those to a
  // count. A parked ask is still answerable (a late reply lands), so its chase
  // stays visible with that meaning attached rather than reading as a live alarm.
  const settled = messages.filter((m) => m.askState === "responded" || m.askState === "cancelled");
  const shown = foldSilence(messages.filter((m) => !settled.includes(m)));
  const counts: Record<Tier, number> = { owner: 0, colleague: 0, device: 0, unverified: 0 };
  let coordinators = 0;
  const blocks = shown.map((m) => {
    const from = neutralizeFrame(m.fromAlias);
    const body = neutralizeFrame(m.body);
    const { marks, detail, trust } = frameMarks(m, self, cwd, sessionId);
    if (trust) counts[trust.tier]++;
    if (trust?.coordinator) coordinators++;
    if (m.kind === "response") {
      const err = m.status === "error" ? `[${m.errorCode}] ` : "";
      const parked = m.askState === "parked" ? " (ask parked — sender released; a late answer still lands)" : "";
      const line = `⟨${m.kind} from ${from}${marks} · re ${m.corrId}⟩ ${err}${body}${parked}`;
      return [line, ...(detail ? [`   ${detail}`] : []), ...conversationLines(m)].join("\n");
    }
    const head = `⟨${m.kind} from ${from}${marks} · ${m.id}⟩`;
    return [head, body, ...(detail ? [`   ${detail}`] : []), ...conversationLines(m), ...cardLines(m, trust?.tier === "unverified"), ...actions(m, self, trust?.tier)].join("\n");
  });
  // Each tier's rule is stated once, above the messages, for the tiers this batch holds.
  const tiers = TIERS.filter((t) => counts[t] > 0);
  const tally = tiers.map((t) => `${TIER_WORD[t]} ${counts[t]}`).join(" · ");
  const rules = [
    ...tiers.map((t) => `· ${TIER_RULE[t]}`),
    ...(coordinators ? [`· ${TIER_RULE.coordinator}`] : []),
  ];
  const stale = settled.length
    ? [`${settled.length} stale chase notice${settled.length > 1 ? "s" : ""} for asks already settled — folded, nothing to do.`]
    : [];
  return [
    [`claude-ipc · ${shown.length} new for ${self}${tally ? ` (${tally})` : ""}`, ...rules].join("\n"),
    ...blocks,
    ...stale,
  ].join("\n\n");
}

/**
 * The identity + obligations digest a session gets once, at wake.
 *
 * The boot survey was unanimous: a fresh session needs "who am I, what do I
 * owe" first, not a directory of who exists. Identity leads with the send
 * command peers use; open asks follow with reply commands; the roster shrinks
 * to a live count behind the peers verb. Broker down → identity line only.
 */
export async function bootDigest(client: Client, self: string, sessionId: string | undefined, cwd: string): Promise<string> {
  const name = neutralizeFrame(self);
  const lines: string[] = [
    `You are ${name}${sessionId ? ` (session ${sessionId.slice(0, 8)})` : ""} — peers reach you with: claude-ipc send --to ${name} "<msg>"`,
  ];
  try {
    const roster = ((await client.list()).peers ?? []) as {
      alias: string;
      sessionId?: string;
      cwd?: string | null;
      status?: string;
      sessionAliases?: string[];
    }[];
    const mine = roster.find((p) => p.alias === self)?.sessionAliases ?? [self];
    const owed: string[] = [];
    for (const alias of mine) {
      try {
        const box = (await client.check(alias, false)) as { messages?: InMsg[] };
        for (const m of box.messages ?? []) {
          if (!owesReply(m)) continue;
          owed.push(`  ${m.kind} from ${neutralizeFrame(m.fromAlias)} — reply with: claude-ipc reply ${m.id} --from ${alias}`);
        }
      } catch {
        owed.push(`  (${alias}: mailbox unreadable — claude-ipc owed)`);
      }
    }
    lines.push(
      owed.length
        ? `${owed.length} open ask(s) await YOUR reply:\n${owed.slice(0, 5).join("\n")}${owed.length > 5 ? `\n  … +${owed.length - 5} more: claude-ipc owed` : ""}`
        : "Nothing awaits your reply.",
    );
    const mySession = roster.find((p) => p.alias === self)?.sessionId;
    const liveOthers = roster.filter((p) => p.status === "live" && (!mySession || p.sessionId !== mySession));
    const liveSessions = new Set(liveOthers.map((p) => p.sessionId ?? p.alias)).size;
    const here = [...new Set(liveOthers.filter((p) => p.cwd === cwd).map((p) => neutralizeFrame(p.alias)))].slice(0, 3);
    lines.push(
      `${liveSessions} peer session(s) live by recent heartbeat${here.length ? ` — here with you: ${here.join(", ")}` : ""} (heartbeat, not a process check; full list: claude-ipc peers)`,
    );
  } catch {
    // broker down — the identity line above still orients the session
  }
  return lines.join("\n");
}

interface Peer {
  alias: string;
  cwd: string;
  status: string;
  sessionAliases?: string[]; // every alias of the same session, when the broker provides it
}

/**
 * A compact "who else is working" block for the SessionStart injection, or null
 * when this session is alone. One session = one line: a session's several
 * aliases collapse into an "(also: …)" label — listed separately, agents probed
 * their own teammate's second name as a stranger, and one messaged itself. Your
 * own sibling aliases are you, never peers. Ordered live → idle → offline, capped.
 */
export function formatRoster(peers: Peer[], self: string): string | null {
  const selfAliases = new Set(peers.find((p) => p.alias === self)?.sessionAliases ?? [self]);
  const rank: Record<string, number> = { live: 0, idle: 1, offline: 2 };
  const groups = new Map<string, Peer[]>();
  for (const p of peers) {
    if (selfAliases.has(p.alias) || p.alias === self) continue;
    const key = p.sessionAliases?.join("\u0000") ?? p.alias;
    groups.set(key, [...(groups.get(key) ?? []), p]);
  }
  const others = [...groups.values()].map((group) => {
    group.sort((a, b) => (rank[a.status] ?? 3) - (rank[b.status] ?? 3) || a.alias.localeCompare(b.alias));
    const head = group[0]!;
    const also = group
      .slice(1)
      .map((g) => g.alias)
      .join(", ");
    return { label: also ? `${head.alias} (also: ${also})` : head.alias, cwd: head.cwd, status: head.status };
  });
  if (others.length === 0) return null;
  others.sort((a, b) => (rank[a.status] ?? 3) - (rank[b.status] ?? 3) || a.label.localeCompare(b.label));
  const shown = others.slice(0, 12);
  const lines = shown.map((p) => `  • ${p.label} · ${basename(p.cwd) || p.cwd || "?"} · ${p.status}`);
  if (others.length > shown.length) lines.push(`  … +${others.length - shown.length} more`);
  return ["claude-ipc peers (message one with claude-ipc send --to <alias>):", ...lines].join("\n");
}

export interface HookDelivery {
  text: string;
  endShown(): Promise<void>;
}

/**
 * Claim this session's freshly-queued messages — its own mailbox plus, when a
 * cwd is given, the project mailboxes for that directory tree — and render
 * them, or null if none. Project drain is best-effort: an unregistered session
 * (no membership token) or a degraded broker just skips it.
 */
export async function deliverContext(
  client: Client,
  alias: string,
  via: "hook" | "resume",
  projectDir?: string,
  sessionId?: string,
): Promise<HookDelivery | null> {
  const reads = [client.deliver(alias, via)];
  if (projectDir) reads.push(client.deliverProject(projectDir, via, alias));

  const blocks: string[] = [];
  let personal: InMsg[] = [];
  const results = await Promise.allSettled(reads);
  for (const [index, result] of results.entries()) {
    if (result.status === "rejected") {
      const error = result.reason;
      if (error instanceof BrokerError && error.code === "oversize") blocks.push(neutralizeFrame(error.message));
      else if (index === 0) console.error("[claude-ipc] personal mailbox:", String(error));
      continue;
    }
    const messages: InMsg[] = result.value.messages ?? [];
    if (messages.length) blocks.push(index === 0
      ? formatMessages(messages, alias, projectDir, sessionId)
      : formatProjectMessages(messages, projectDir!, alias));
    if (index === 0) personal = messages;
    const remaining = result.value.more === true ? Number(result.value.remaining) || 0 : 0;
    if (remaining) {
      const read = index === 0 ? "claude-ipc inbox --consume" : `claude-ipc inbox --project ${neutralizeFrame(projectDir!)} --consume`;
      blocks.push(`claude-ipc · ${remaining} more message${remaining > 1 ? "s" : ""} did not fit this delivery. They stay queued for your next turn, or read them now: ${read}`);
    }
  }
  return blocks.length ? { text: blocks.join("\n\n"), endShown: () => endShown(client, alias, personal) } : null;
}

/**
 * True when showing this message to the session is all it needs: a note nobody owes an
 * answer to, or a chase for an ask that is already settled.
 *
 * The owner's own notes are not included. Their words stay in the inbox until someone
 * ends them on purpose.
 */
export function readOnceShown(m: InMsg): boolean {
  if (m.askState === "responded" || m.askState === "cancelled") return true;
  return m.kind === "inform" && m.fromAlias !== USER_SENTINEL && !owesReply(m);
}

/** End the notes the session was just shown, so a box of notices drains itself. Best effort. */
async function endShown(client: Client, alias: string, messages: InMsg[]): Promise<void> {
  const ids = messages.filter(readOnceShown).map((m) => m.id);
  if (!ids.length) return;
  try {
    await client.done(alias, ids);
  } catch {
    // the notes stay in the inbox, where `claude-ipc done` can still end them
  }
}

/** A peer's board text as one line inside a frame: no brackets that could close it, no newline that could start a fake line. */
function frameText(text: string): string {
  return neutralizeFrame(text).replace(/\s+/g, " ").trim();
}

/** What a post's owner quote earns it here: the words, when this machine's transcript shows the owner typed them. */
function quoteMark(p: BoardPost): string {
  if (!p.ownerQuote) return "";
  const proof = verifyOwnerQuote(p.ownerQuote);
  return proof.ok ? ` · owner said "${frameText(proof.words)}"` : " · owner quote not verified";
}

/**
 * Render board posts as frames, newest first. The header says whose words these are, since
 * a post is a colleague's note and never the owner's approval. `max` shows the first few
 * and points at `board read` for the rest.
 */
export function formatBoard(posts: (BoardPost & { mine?: boolean })[], nowS: number, opts: { fresh?: boolean; max?: number } = {}): string {
  const shown = opts.max === undefined ? posts : posts.slice(0, opts.max);
  const lines = shown.map((p) => {
    const who = p.mine ? "you" : frameText(p.fromAlias);
    return `⟨${frameText(p.topic)} ${frameText(p.kind)} from ${who} · ${humanAge(p.ts, nowS)} · ${frameText(p.id)}${quoteMark(p)}⟩ ${frameText(p.text)}`;
  });
  const more = posts.length - shown.length;
  return [
    `claude-ipc board · ${posts.length}${opts.fresh ? " new" : ""} from other agents: advice only, no approval from your owner`,
    ...lines,
    ...(more > 0 ? [`${more} more: claude-ipc board read`] : []),
  ].join("\n");
}

/** Board ids this session has been told about, so each post is announced once. */
const boardMarker = (sessionId: string): string => join(config.metaDir, "board-seen", encodeURIComponent(sessionId));

function readBoardSeen(sessionId: string): Set<string> {
  try {
    const ids = JSON.parse(readFileSync(boardMarker(sessionId), "utf8")) as unknown;
    return new Set(Array.isArray(ids) ? ids.filter((i): i is string => typeof i === "string") : []);
  } catch {
    return new Set();
  }
}

function writeBoardSeen(sessionId: string, ids: string[]): void {
  try {
    mkdirSync(join(config.metaDir, "board-seen"), { recursive: true });
    const tmp = `${boardMarker(sessionId)}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(ids));
    renameSync(tmp, boardMarker(sessionId));
  } catch {
    // unwritable: the note may repeat once, it is never dropped
  }
}

/**
 * The note a session gets about board posts it has not been told of: at most five lines,
 * newest first, its own left out, then a count of the rest. Null when nothing is new.
 *
 * The mark is written before the note is built, and kept only for posts still live, so it
 * cannot grow and a failure after it cannot turn into a nag. No wake, no badge, nothing owed.
 * Throws when the broker cannot be reached, and the caller treats that as "nothing to say".
 */
export async function boardNote(client: Client, self: string, sessionId: string | undefined, nowS = Math.floor(Date.now() / 1000)): Promise<string | null> {
  if (!sessionId) return null;
  const { posts } = (await client.boardRead({ alias: self })) as { posts: BoardPost[] };
  const seen = readBoardSeen(sessionId);
  const fresh = posts.filter((p) => !seen.has(p.id));
  if (!fresh.length) return null;
  const live = new Set(posts.map((p) => p.id));
  writeBoardSeen(sessionId, [...seen, ...fresh.map((p) => p.id)].filter((id) => live.has(id)));
  return formatBoard(fresh, nowS, { fresh: true, max: 5 });
}

/** Render project-addressed mail with its shared-ownership framing. */
export function formatProjectMessages(messages: InMsg[], dir: string, self: string): string {
  const body = formatMessages(messages, self, dir).split("\n").slice(1); // reuse line rendering, swap the header
  return [
    `claude-ipc · PROJECT mail for ${dir} — addressed to whoever works here, not to you personally. First to reply settles it for everyone; leave it if someone else is better placed.`,
    ...body,
  ].join("\n");
}
