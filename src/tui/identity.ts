/**
 * Who the dashboard acts as. Inside a Claude session that's the session's own
 * alias, resolved the same way every hook does it. From a bare shell the human
 * picks an existing registered alias to act as — never free text: an
 * unregistered name can't send under strict mode, so offering one would be a
 * dead end at the last step. Every action then carries that identity.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { readAliasForSession } from "../aliasStore.ts";
import { BrokerError, type Client } from "../client.ts";
import { config } from "../config.ts";
import type { RegistryEntry } from "../models.ts";
import { sanitizeInline } from "./model.ts";

export interface Identity {
  alias: string;
  // "session" = this shell IS a registered session; "acting-as" = a human
  // borrowed an alias (shown in the status bar); "owner" = the owner, past the
  // password check, reading every mailbox; "none" = read-only.
  mode: "session" | "acting-as" | "owner" | "none";
}

/**
 * The owner's identity, once the broker accepts the macOS login password; null when it does not.
 *
 * The broker runs the check and opens an owner session whose token stays in this client's
 * memory. The password is passed through and kept nowhere. A broker that cannot be reached
 * throws, so the caller can tell that apart from a wrong password.
 */
export async function unlockOwner(password: string, client: Pick<Client, "unlockOwner">): Promise<Identity | null> {
  try {
    await client.unlockOwner(password, { label: "tui" });
    return { alias: USER_SENTINEL, mode: "owner" };
  } catch (e) {
    if (e instanceof BrokerError && (e.code === "unauthorized" || e.code === "bad_args")) return null;
    throw e;
  }
}

/** One pickable identity, carrying enough session context to tell lookalikes apart. */
export interface ActingCandidate {
  alias: string;
  sessionId: string;
  status: RegistryEntry["status"];
  cwd: string;
  siblings: string[]; // the session's other aliases — "two names, one lane" made visible
  service: boolean;
  sinceSeenS?: number;
}

export function sessionIdentity(): Identity | null {
  // Mirrors cli.ts resolveSelfAlias (import would cycle): explicit override, then side-file.
  const alias = process.env.CLAUDE_IPC_ALIAS || readAliasForSession(process.env.CLAUDE_CODE_SESSION_ID);
  return alias ? { alias, mode: "session" } : null;
}

/** The human owner's sentinel identity — registered `--service`, never a session's name. */
export const USER_SENTINEL = "user";

/**
 * Identities the dashboard could act as.
 *
 * The owner's `user` row comes first, always, whatever its token or status, and even when
 * the roster has no such row: picking it asks for the login password, so it needs no token
 * file. After it, registered peers whose capability token is readable in the shared tokens
 * dir. Hygiene: the dead-alias graveyard is cut unless asked for (or unless it is ALL there
 * is — an empty picker is a dead end); live before idle.
 */
export function actingCandidates(peers: RegistryEntry[], includeOffline = false): ActingCandidate[] {
  const rank: Record<string, number> = { live: 0, idle: 1, offline: 2 };
  const ownerRow = peers.find((p) => p.alias === USER_SENTINEL);
  const owner: ActingCandidate = {
    alias: USER_SENTINEL,
    sessionId: sanitizeInline(ownerRow?.sessionId ?? "svc:user"),
    status: ownerRow?.status ?? "offline",
    cwd: sanitizeInline(ownerRow?.cwd ?? ""),
    siblings: [],
    service: true,
    sinceSeenS: ownerRow?.sinceSeenS,
  };
  const held = peers.filter((p) => p.alias !== USER_SENTINEL && existsSync(join(config.tokensDir, encodeURIComponent(p.alias))));
  const alive = held.filter((p) => p.status !== "offline");
  const pool = includeOffline || alive.length === 0 ? held : alive;
  const others = pool
    .map((p) => ({
      // registrant-supplied strings render raw in the picker rows (review #8)
      alias: sanitizeInline(p.alias),
      sessionId: sanitizeInline(p.sessionId),
      status: p.status,
      cwd: sanitizeInline(p.cwd),
      siblings: (p.sessionAliases ?? []).filter((a) => a !== p.alias).map(sanitizeInline),
      service: p.service === true,
      sinceSeenS: p.sinceSeenS,
    }))
    .sort(
      (a, b) =>
        (rank[a.status] ?? 3) - (rank[b.status] ?? 3) ||
        (a.sinceSeenS ?? Infinity) - (b.sinceSeenS ?? Infinity) ||
        a.alias.localeCompare(b.alias),
    );
  return [owner, ...others];
}

