/**
 * Pure view-model functions for the dashboard: broker JSON in, display rows out.
 *
 * Nothing here touches the terminal, React, or the Client — every function is a
 * pure transform, which is what makes the dashboard's logic testable without a
 * tty (the rendered components stay thin). Peer bodies and aliases are untrusted
 * text: everything that ends up on screen passes through `sanitizeInline`.
 */

import { USER_SENTINEL } from "../authority.ts";
import type { Message, RegistryEntry } from "../models.ts";
import { humanAge } from "../models.ts";

/**
 * Neutralize a peer-controlled string for one-line terminal display.
 *
 * A message body can carry ANSI escapes (would restyle or forge parts of the
 * frame), control bytes (would break the renderer), or newlines (would forge
 * extra rows). Escapes and control bytes are dropped, newlines become a visible
 * ␤ so multi-line content is evident without being enacted.
 */
export function sanitizeInline(s: string): string {
  return s
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, "") // OSC (title/hyperlink) sequences
    .replace(/\x1b\[[0-9;:?]*[ -/]*[@-~]?/g, "") // CSI sequences
    .replace(/\x1b./g, "") // bare ESC + one (charset shifts etc.)
    .replace(/\r?\n/g, "␤")
    .replace(/\t/g, "  ")
    .replace(/[\x00-\x1f\x7f]/g, "");
}

/** Truncate for a fixed-width cell, ellipsized, after sanitizing. */
export function inlineHead(s: string, max: number): string {
  const clean = sanitizeInline(s);
  return clean.length <= max ? clean : `${clean.slice(0, Math.max(0, max - 1))}…`;
}

/** One roster row = one session, however many aliases it holds. */
export interface RosterRow {
  key: string; // stable session key (sorted aliases joined)
  alias: string; // head alias — the name to address / display
  also: string[]; // sibling aliases of the same session
  sessionId: string;
  cwd: string;
  status: "live" | "idle" | "offline";
  lastSeen: number;
  sinceSeenS?: number; // seconds since the last sign of life (D3) — freshest across the session's aliases
  succeededSid?: string; // the dead session this one took an alias over from
  you: boolean; // this row is the session driving the dashboard
}

const STATUS_RANK: Record<string, number> = { live: 0, idle: 1, offline: 2 };

/**
 * Collapse the alias-keyed registry into one row per session, you first.
 *
 * Same grouping as `formatRoster` (hooks/shared.ts): a session's several aliases
 * are one actor, shown as "head (also: …)" — listed separately, agents probed a
 * teammate's second name as a stranger. Unlike the hook's roster this KEEPS your
 * own row (marked "you"): copying your own sid/alias is a use of this screen.
 */
export function groupRoster(peers: RegistryEntry[], selfAlias?: string): RosterRow[] {
  const groups = new Map<string, RegistryEntry[]>();
  for (const p of peers) {
    const key = (p.sessionAliases && p.sessionAliases.length ? p.sessionAliases : [p.alias]).join(" ");
    groups.set(key, [...(groups.get(key) ?? []), p]);
  }
  const rows = [...groups.values()].map((group) => {
    group.sort(
      (a, b) => (STATUS_RANK[a.status] ?? 3) - (STATUS_RANK[b.status] ?? 3) || a.alias.localeCompare(b.alias),
    );
    const head = group[0]!;
    const aliases = group.map((g) => g.alias);
    const sinceSeen = group.map((g) => g.sinceSeenS).filter((s): s is number => typeof s === "number");
    return {
      key: [...aliases].sort().join(" "),
      alias: sanitizeInline(head.alias),
      also: group.slice(1).map((g) => sanitizeInline(g.alias)),
      // cwd and sessionId are registrant-supplied too — an ANSI-bearing cwd
      // would restyle the pane from the roster (review #8)
      sessionId: sanitizeInline(head.sessionId),
      cwd: sanitizeInline(head.cwd),
      status: head.status,
      lastSeen: Math.max(...group.map((g) => g.lastSeen)),
      // freshest sign of life across the session's aliases, matching the max lastSeen
      sinceSeenS: sinceSeen.length ? Math.min(...sinceSeen) : undefined,
      succeededSid: group.find((g) => g.succeededSid)?.succeededSid,
      you: selfAlias !== undefined && aliases.includes(selfAlias),
    };
  });
  rows.sort(
    (a, b) =>
      Number(b.you) - Number(a.you) ||
      (STATUS_RANK[a.status] ?? 3) - (STATUS_RANK[b.status] ?? 3) ||
      b.lastSeen - a.lastSeen ||
      a.alias.localeCompare(b.alias),
  );
  return rows;
}

/** Rows shown before "show offline": live and idle sessions, your own row, and the owner's mailbox. */
export function defaultRoster(rows: RosterRow[]): RosterRow[] {
  return rows.filter((r) => r.status !== "offline" || r.you || r.alias === USER_SENTINEL);
}

/**
 * Case-insensitive substring match over alias, sibling aliases, and cwd.
 * A leading `!` switches to a regex (btop's convention); while the regex is
 * still invalid mid-typing, nothing matches — the empty state says so.
 */
/** Traffic over the window as bar glyphs, oldest bucket first; a flat baseline
 *  means "counted, zero" — an unreadable history never reaches this. */
export function trafficSparkline(history: Message[], nowS: number, buckets = 12, spanS = 24 * 3600): string {
  const counts = new Array<number>(buckets).fill(0);
  const bucketS = spanS / buckets;
  for (const m of history) {
    const age = nowS - m.ts;
    if (age < 0 || age >= spanS) continue;
    const idx = buckets - 1 - Math.floor(age / bucketS);
    counts[idx] = (counts[idx] ?? 0) + 1;
  }
  const glyphs = "▁▂▃▄▅▆▇█";
  const max = Math.max(...counts);
  if (max === 0) return "▁".repeat(buckets);
  return counts.map((c) => glyphs[c === 0 ? 0 : Math.max(1, Math.round((c / max) * 7))]).join("");
}

/** How many picker rows are visible at once — one source for both pickers (review #18);
 *  a real machine has 100+ registered aliases and an unwindowed list overflows the frame. */
export const PICKER_WINDOW = 9;

/** True when a `!`-prefixed roster filter carries an unparseable regex — the
 *  empty roster must say "bad pattern", not "no matches" (review #17). */
export function rosterFilterInvalid(query: string): boolean {
  const raw = query.trim();
  if (!raw.startsWith("!") || raw.length === 1) return false;
  try {
    new RegExp(raw.slice(1), "i");
    return false;
  } catch {
    return true;
  }
}

export function filterRoster(rows: RosterRow[], query: string): RosterRow[] {
  const raw = query.trim();
  if (!raw) return rows;
  if (raw.startsWith("!")) {
    const pat = raw.slice(1);
    if (!pat) return rows;
    let re: RegExp;
    try {
      re = new RegExp(pat, "i");
    } catch {
      return [];
    }
    return rows.filter((r) => re.test(r.alias) || r.also.some((a) => re.test(a)) || re.test(r.cwd));
  }
  const q = raw.toLowerCase();
  return rows.filter(
    (r) =>
      r.alias.toLowerCase().includes(q) ||
      r.also.some((a) => a.toLowerCase().includes(q)) ||
      r.cwd.toLowerCase().includes(q),
  );
}

/**
 * Filter flow messages by content or route — same `!`-regex convention as the
 * roster filter. Matches the sanitized body and both aliases.
 */
export function filterMessages(messages: Message[], query: string): Message[] {
  const raw = query.trim();
  if (!raw) return messages;
  if (raw.startsWith("!")) {
    const pat = raw.slice(1);
    if (!pat) return messages;
    let re: RegExp;
    try {
      re = new RegExp(pat, "i");
    } catch {
      return [];
    }
    return messages.filter((m) => re.test(m.body) || re.test(m.fromAlias) || re.test(m.toAlias));
  }
  const q = raw.toLowerCase();
  return messages.filter(
    (m) =>
      m.body.toLowerCase().includes(q) ||
      m.fromAlias.toLowerCase().includes(q) ||
      m.toAlias.toLowerCase().includes(q),
  );
}

export type RosterSort = "status" | "seen" | "alias" | "owed";
export const ROSTER_SORTS: readonly RosterSort[] = ["status", "seen", "alias", "owed"] as const;

/**
 * Re-order roster rows by a chosen key. "status" keeps groupRoster's order
 * (liveness first); the others re-rank. Your own row stays pinned first in
 * every sort — self-orientation beats strict ordering.
 */
export function sortRoster(rows: RosterRow[], sort: RosterSort, owedFor?: (row: RosterRow) => number): RosterRow[] {
  if (sort === "status") return rows;
  const rest = rows.filter((r) => !r.you);
  const you = rows.filter((r) => r.you);
  if (sort === "seen") rest.sort((a, b) => b.lastSeen - a.lastSeen || a.alias.localeCompare(b.alias));
  else if (sort === "alias") rest.sort((a, b) => a.alias.localeCompare(b.alias));
  else if (sort === "owed")
    rest.sort((a, b) => (owedFor?.(b) ?? 0) - (owedFor?.(a) ?? 0) || b.lastSeen - a.lastSeen);
  return [...you, ...rest];
}

/** Unread = everything still pending; owed = the subset that expects an answer. */
export function pendingStats(messages: Message[]): { unread: number; owed: number } {
  return {
    unread: messages.length,
    owed: messages.filter((m) => m.kind === "query" || m.kind === "request").length,
  };
}

/** A session's box arrives once per sibling alias (check is session-scoped) —
 *  count each message once, or two-alias sessions read double. */
export function dedupeMessages(messages: Message[]): Message[] {
  const seen = new Set<string>();
  return messages.filter((m) => (seen.has(m.id) ? false : (seen.add(m.id), true)));
}

/** The most recent message that touches any of a session's aliases, if any. */
export function lastMessageFor(history: Message[], aliases: string[]): Message | undefined {
  const names = new Set(aliases);
  let latest: Message | undefined;
  for (const m of history) {
    if (!names.has(m.fromAlias) && !names.has(m.toAlias)) continue;
    if (!latest || m.ts > latest.ts) latest = m;
  }
  return latest;
}

/** The newest still-unanswered ask FROM one of `aliases` TO `self` — what `r`/reply targets. */
export function lastOpenAskFrom(myInbox: Message[], aliases: string[]): Message | undefined {
  const names = new Set(aliases);
  let latest: Message | undefined;
  for (const m of myInbox) {
    if (m.kind !== "query" && m.kind !== "request") continue;
    if (!names.has(m.fromAlias)) continue;
    if (!latest || m.ts > latest.ts) latest = m;
  }
  return latest;
}

export interface CopyField {
  label: string;
  value: string;
}

/**
 * The copy-menu contents for a roster selection: every identifier someone keeps
 * needing, plus a ready-to-paste command. When the peer has an open ask to you
 * the command answers it; otherwise it's a send addressed to them.
 */
export function copyFieldsForPeer(
  row: RosterRow,
  selfAlias: string | undefined,
  lastMsg: Message | undefined,
  openAsk: Message | undefined,
): CopyField[] {
  const from = selfAlias ?? "<you>";
  const fields: CopyField[] = [
    { label: "alias", value: row.alias },
    { label: "session-id", value: row.sessionId },
    { label: "cwd", value: row.cwd },
  ];
  if (lastMsg) {
    fields.push({ label: "last-msg-id", value: lastMsg.id }, { label: "last-msg-body", value: lastMsg.body });
  }
  fields.push(
    openAsk
      ? { label: "reply command", value: `claude-ipc reply ${openAsk.id} --from ${from} "<answer>"` }
      : { label: "send command", value: `claude-ipc send --to ${row.alias} --from ${from} "<message>"` },
  );
  return fields;
}

/** "45s" / "12m" / "3h" ago-label for a roster row, from epoch seconds. */
export function ageLabel(ts: number, nowS: number): string {
  return humanAge(ts, nowS);
}

/**
 * Neutralize a peer body for the multi-line preview pane: escapes and control
 * bytes are dropped like sanitizeInline, but real newlines survive — the
 * preview is where a full body is meant to be read as written.
 */
export function sanitizeBlock(s: string): string {
  return s
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, "")
    .replace(/\x1b\[[0-9;:?]*[ -/]*[@-~]?/g, "")
    .replace(/\x1b./g, "")
    .replace(/\t/g, "  ")
    .replace(/[\x00-\x09\x0b-\x1f\x7f]/g, "");
}

/** Which consent/answer verbs apply to a message — drives the contextual keybar. */
export function actionsFor(m: Message): { reply: boolean; accept: boolean; decline: boolean; snooze: boolean } {
  const ask = m.kind === "query" || m.kind === "request";
  return { reply: ask, accept: m.kind === "request", decline: m.kind === "request", snooze: ask };
}

/** One inbox line: who wants what, how old it is, what it says. */
export function inboxLine(m: Message, nowS: number): { tag: string; head: string; age: string } {
  const err = m.kind === "response" && m.status === "error" ? `:${m.errorCode ?? "error"}` : "";
  return {
    tag: `${m.kind}${err} from ${sanitizeInline(m.fromAlias)}`,
    head: inlineHead(m.body, 60),
    age: ageLabel(m.ts, nowS),
  };
}

/** Copy-menu fields for a message; the reply command joins only when it expects an answer. */
export function copyFieldsForMessage(m: Message, selfAlias: string | undefined): CopyField[] {
  const fields: CopyField[] = [
    { label: "msg-id", value: m.id },
    { label: "from", value: m.fromAlias },
    { label: "body", value: m.body },
  ];
  if (m.conversationId) fields.push({ label: "conversation", value: m.conversationId });
  if (m.kind === "query" || m.kind === "request") {
    fields.push({
      label: "reply command",
      value: `claude-ipc reply ${m.id} --from ${selfAlias ?? "<you>"} "<answer>"`,
    });
  }
  return fields;
}

/** Preview-pane data for a message: routing header rows + the full body. */
export function messagePreview(
  m: Message,
  nowS: number,
  thread: { question: string | null; replies: number } | null,
): { title: string; rows: PreviewData["rows"]; body: string } {
  const rows: PreviewData["rows"] = [
    { label: "kind", value: m.kind + (m.status === "error" ? ` (${m.errorCode ?? "error"})` : ""), accent: m.kind !== "inform" },
    { label: "from", value: `${sanitizeInline(m.fromAlias)} → ${sanitizeInline(m.toAlias)}` },
    { label: "when", value: `${ageLabel(m.ts, nowS)} ago` },
  ];
  if (m.corrId) rows.push({ label: "answers", value: m.corrId });
  if (thread?.question) rows.push({ label: "asked", value: inlineHead(thread.question, 120) });
  if (thread && thread.replies > 0) rows.push({ label: "thread", value: `${thread.replies} repl${thread.replies === 1 ? "y" : "ies"} so far` });
  return { title: m.id, rows, body: m.bodyHidden ? "hidden · o in LOG" : sanitizeBlock(m.body) };
}

/** A mailbox address as a person reads it: project mail shows its directory name, not the `proj:` prefix. */
export function shownAddress(addr: string): string {
  return addr.startsWith("proj:") ? (addr.slice(5).split("/").filter(Boolean).pop() ?? addr.slice(5)) : addr;
}

/** One LOG line: clock, route, kind, sanitized head — the `tail` line, as data. */
export function logLine(m: Message, nowS: number): { age: string; route: string; kind: string; head: string; err: boolean } {
  // Display-only: the broker substitutes this boilerplate body for non-parties,
  // and repeating it 20 times per screen drowns the route/kind signal. A short
  // the broker's flag, not a body sniff — a peer can type marker-lookalike text (review #15)
  const hidden = m.bodyHidden === true;
  return {
    age: ageLabel(m.ts, nowS),
    route: `${sanitizeInline(m.fromAlias)}→${sanitizeInline(shownAddress(m.toAlias))}`,
    kind: m.kind + (m.status === "error" ? `:${m.errorCode ?? "error"}` : ""),
    head: hidden ? "hidden · o" : inlineHead(m.body, 48),
    err: m.status === "error",
  };
}

/**
 * Per-recipient delivery lifecycle for a message the viewer SENT (D1's `sent`
 * verb, as display rows). Labels are the CLI's honest vocabulary; an unknown
 * state renders raw rather than being mapped to something friendlier.
 */
export function deliveryLines(deliveries: { toAlias: string; state: string }[]): string[] {
  // The CLI `sent` verb's vocabulary, verbatim — the broker knows delivery, never
  // cognition, so "surfaced" must carry its NOT-confirmed-read gloss.
  const LABEL: Record<string, string> = {
    queued: "queued — not yet claimed by their session · waits for their next wake",
    delivered: "delivered — claimed by their wake, not yet shown",
    surfaced: "surfaced — placed in their context (NOT confirmed read)",
    consumed: "settled — read, accepted, declined, or cancelled",
    accepted: "accepted",
    declined: "declined",
  };
  return deliveries.map((d) => `${sanitizeInline(d.toAlias)}: ${LABEL[d.state] ?? d.state}`);
}

/** Copy-menu fields for a project mailbox. */
export function copyFieldsForProject(p: { address: string; path: string }): CopyField[] {
  return [
    { label: "path", value: p.path },
    { label: "address", value: p.address },
    { label: "peek command", value: `claude-ipc inbox --project ${p.path}` },
    { label: "send command", value: `claude-ipc send --to-project ${p.path} "<message>"` },
  ];
}

/** Copy-menu fields for a dead session still holding mail — the successor's toolkit. */
export function copyFieldsForOrphan(o: { alias: string; cwd: string | null }): CopyField[] {
  return [
    { label: "alias", value: o.alias },
    ...(o.cwd ? [{ label: "cwd", value: o.cwd }] : []),
    { label: "peek command", value: `claude-ipc inbox ${o.alias}` },
    { label: "claim command", value: `claude-ipc inbox ${o.alias} --consume` },
  ];
}

/**
 * Send targets for the compose picker: one entry per peer session (never your
 * own — the broker refuses self-sends), plus this directory's project mailbox
 * and the broadcast address. Same ordering as the roster.
 */
export function recipientOptions(rows: RosterRow[], cwd: string): { label: string; value: string }[] {
  const peers = rows
    .filter((r) => !r.you)
    .map((r) => ({
      label: `${r.alias}${r.also.length ? ` (+${r.also.length})` : ""} · ${r.cwd.split("/").pop() || "?"} · ${r.status}`,
      value: r.alias,
    }));
  return [
    ...peers,
    { label: `project ${cwd.split("/").pop() || cwd} · ${cwd}`, value: `proj:${cwd}` },
    { label: "* broadcast to all live peers", value: "*" },
  ];
}

/**
 * The `v` overview: the whole fabric on one card. Everything derives from the
 * snapshot the views already render — nothing here fetches. The pending line
 * covers only the inboxes the dashboard could peek (live/idle peers whose
 * token it holds), and says so instead of passing a partial count off as the
 * total.
 */
export function fabricOverview(
  snap: {
    brokerUp: boolean;
    at?: number; // epoch seconds of the pass; 0 means none has landed yet
    peers: RegistryEntry[];
    peerInboxes: Map<string, Message[] | null>;
    projects: { pending: number }[];
    orphans: { pending: number }[];
    history: Message[];
    unreadable?: { history: boolean; projects: boolean; orphans: boolean };
  },
  selfAlias: string | undefined,
): PreviewData {
  const sessions = groupRoster(snap.peers, selfAlias);
  const live = sessions.filter((r) => r.status === "live").length;
  const idle = sessions.filter((r) => r.status === "idle").length;
  const offline = sessions.length - live - idle;
  // null = a peek that failed; it is not a peeked inbox and must not count as one
  const peekedAliases = new Set(
    [...snap.peerInboxes.entries()].filter(([, b]) => Array.isArray(b)).map(([a]) => a),
  );
  const boxes = [...snap.peerInboxes.values()].filter((b): b is Message[] => Array.isArray(b));
  const stats = pendingStats(dedupeMessages(boxes.flat()));
  // sibling aliases share one box — the honest denominator is sessions, not aliases
  const peekedSids = new Set(snap.peers.filter((p) => peekedAliases.has(p.alias)).map((p) => p.sessionId));
  const un = snap.unreadable;
  // peeks were tried (one per active peer) and every one failed: no mailbox was counted
  const noneReadable = snap.peerInboxes.size > 0 && peekedSids.size === 0;
  const projPending = snap.projects.reduce((n, p) => n + p.pending, 0);
  const orphHeld = snap.orphans.reduce((n, o) => n + o.pending, 0);
  // With no registry read there is nothing to count: every figure below would be a zero nobody read.
  if (!snap.brokerUp) {
    const loading = snap.at === 0;
    const value = loading ? "loading" : "unknown · broker down";
    return {
      title: "fabric overview",
      rows: [
        { label: "broker", value: loading ? "loading" : "DOWN", accent: !loading },
        ...["sessions", "pending", "projects", "orphans", "traffic"].map((label) => ({ label, value, accent: !loading })),
      ],
    };
  }
  return {
    title: "fabric overview",
    rows: [
      { label: "broker", value: "up", accent: false },
      { label: "sessions", value: `${sessions.length} (${live} live · ${idle} idle · ${offline} offline)` },
      {
        label: "pending",
        value: noneReadable
          ? "unknown · no mailbox could be read"
          : `${stats.unread} unread · ${stats.owed} owed  (across ${peekedSids.size} peeked session${peekedSids.size === 1 ? "" : "s"})`,
        accent: noneReadable || stats.owed > 0,
      },
      {
        label: "projects",
        value: un?.projects
          ? "unknown — the projects read failed this pass"
          : `${snap.projects.length} mailbox${snap.projects.length === 1 ? "" : "es"} · ${projPending} pending`,
        accent: un?.projects,
      },
      {
        label: "orphans",
        value: un?.orphans
          ? "unknown — the orphans read failed this pass"
          : `${snap.orphans.length} dead session${snap.orphans.length === 1 ? "" : "s"} · ${orphHeld} held`,
        accent: un?.orphans,
      },
      {
        label: "traffic",
        value: un?.history
          ? "unknown — the history read failed this pass"
          : `${snap.history.length} message${snap.history.length === 1 ? "" : "s"} in the last 24h`,
        accent: un?.history,
      },
    ],
  };
}

/** Preview-pane lines for a roster selection. Pure data; the component styles them. */
export interface PreviewData {
  title: string;
  rows: { label: string; value: string; accent?: boolean }[];
}

export function peerPreview(
  row: RosterRow,
  nowS: number,
  counts: { unread: number; owed: number } | null | undefined,
  lastMsg: Message | undefined,
  snapAt?: number, // when the snapshot carrying sinceSeenS was taken — freshness must age from THERE
): PreviewData {
  const rows: PreviewData["rows"] = [
    { label: "alias", value: row.alias + (row.you ? "  (you)" : "") },
    ...(row.also.length ? [{ label: "also", value: row.also.join(", ") }] : []),
    { label: "session", value: row.sessionId },
    { label: "cwd", value: row.cwd || "?" },
    {
      label: "status",
      // name the BASIS: "live" is a heartbeat inference, not a process check (D3).
      // sinceSeenS was computed AT SNAPSHOT TIME — anchor it there, or a paused
      // dashboard would keep claiming a freshness the data no longer has.
      value: `${row.status} (heartbeat) · seen ${
        row.sinceSeenS !== undefined ? humanAge((snapAt ?? nowS) - row.sinceSeenS, nowS) : ageLabel(row.lastSeen, nowS)
      } ago`,
    },
    {
      label: "inbox",
      // counts are read with the peer's own token from the shared per-user tokens
      // dir; offline sessions are never peeked, and a live peer can still miss
      // (token pruned, broker refused). Say which — a bare "?" explains nothing.
      value: counts
        ? `${counts.unread} unread · ${counts.owed} owed`
        : row.status === "offline"
          ? "unknown — offline sessions aren't peeked"
          : "unknown — no token to peek with",
      accent: Boolean(counts && counts.owed > 0),
    },
  ];
  if (row.succeededSid) {
    // a takeover is worth a line: this session rebound a name a dead one held
    rows.push({ label: "takeover", value: `succeeded dead session ${sanitizeInline(row.succeededSid).slice(0, 8)}…`, accent: true });
  }
  if (lastMsg) {
    rows.push({
      label: "last msg",
      value: `${lastMsg.kind} ${lastMsg.fromAlias}→${lastMsg.toAlias} · ${ageLabel(lastMsg.ts, nowS)} ago`,
    });
    rows.push({ label: "", value: lastMsg.bodyHidden ? "hidden · o in LOG" : inlineHead(lastMsg.body, 200) });
  }
  return { title: row.alias, rows };
}

/** What the dashboard knows about the broker: not asked yet, unreachable, or answering. */
export type FabricState = "loading" | "down" | "up";

export interface InboxState {
  count: number;
  owedOnly: boolean;
  identityKnown: boolean;
  unreadable: boolean; // this pass's peek failed
  fabric: FabricState;
}

/**
 * The inbox pane's title. A count is printed only when it was actually read:
 * no identity, an unreachable broker and a refused peek each say so, because
 * "0 pending" over any of them is a number nobody counted.
 */
export function inboxHeader(s: InboxState): string {
  if (s.fabric === "loading") return "inbox · loading";
  if (s.fabric === "down") return "inbox · broker down";
  if (!s.identityKnown) return "inbox · no identity";
  if (s.unreadable) return "inbox · unreadable";
  return `inbox · ${s.count} ${s.owedOnly ? "owed" : "pending"}`;
}

/**
 * The LOG list's heading line. A failed history read says unknown: a "0 messages"
 * and a flat sparkline over it would be a count nobody read.
 */
export function logHeader(s: { spark: string; count: number; operator: boolean; unreadable: boolean }): string {
  const bodies = `bodies: ${s.operator ? "OPERATOR (all)" : "party-scoped"} (o toggles)`;
  if (s.unreadable) return `last 24h unknown · ${bodies}`;
  return `last 24h ${s.spark} · ${s.count} messages · ${bodies}`;
}

/** The inbox pane's empty-state row, chosen from the state that made it empty. */
export function inboxEmptyText(s: InboxState): string {
  if (s.fabric === "loading") return "loading";
  if (s.fabric === "down") return "broker down";
  if (s.unreadable) return "unreadable · peek refused";
  // no identity means no mailbox was read, so neither "nothing owed" nor "caught up" is known
  if (!s.identityKnown) return "read-only: @ to pick an identity";
  if (s.owedOnly) return "nothing owed. f shows everything";
  return "nothing pending. all caught up";
}

/**
 * The roster's empty-state row; an unreachable broker is not an empty fabric,
 * and offline sessions hidden behind the "+N offline" row are not an empty registry.
 */
export function rosterEmptyText(s: {
  filter: string;
  filterInvalid: boolean;
  fabric: FabricState;
  offlineHidden?: number;
}): string {
  if (s.fabric === "loading") return "loading";
  if (s.fabric === "down") return "broker down";
  if (s.filterInvalid) return "the !regex is invalid, so nothing is shown. fix the pattern (esc clears)";
  if (s.filter) return "nothing matches the filter";
  if (s.offlineHidden) return "no active peers";
  return "no peers registered yet";
}

/** The broker's state as the screens should word it: `at` is 0 until the first pass lands. */
export function fabricState(snap: { brokerUp: boolean; at: number }): FabricState {
  if (snap.brokerUp) return "up";
  return snap.at > 0 ? "down" : "loading";
}

/**
 * The state to word the INBOX by. A snapshot read for another identity (the
 * person just switched, the new pass has not landed) holds that identity's mail
 * and says nothing about this one's, so the inbox reads "loading" until a pass
 * for the current identity arrives.
 */
export function inboxFabricState(
  snap: { brokerUp: boolean; at: number; forAlias?: string },
  alias: string | undefined,
): FabricState {
  if (snap.at > 0 && snap.forAlias !== alias) return "loading";
  return fabricState(snap);
}
