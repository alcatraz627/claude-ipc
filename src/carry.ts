/**
 * Carries agent messages and board posts between this machine and another one of the owner's.
 *
 * Each machine keeps its own broker. This machine opens an SSH tunnel to the other broker's
 * socket and speaks to both, so the other machine holds no key and can start nothing here.
 * An agent `media` on the machine `pi` has a mailbox `pi-media` here, and an agent `desk` here
 * has a mailbox `mac-desk` there. Only words cross: no quotes, cards, roles or file paths.
 */

import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { BrokerError, Client, type SendArgs } from "./client.ts";
import { config } from "./config.ts";
import type { BoardPost, Message, RegistryEntry } from "./models.ts";

/** One machine as the job sees it: its short name, and a client on its broker. */
export interface Side {
  name: string;
  client: Client;
  /** Mailboxes standing on this side are marked as another machine's, so what they send is answered in words only. */
  guarded: boolean;
}

export interface CarryCount {
  mail: number;
  posts: number;
  failed: number;
}

/** The most agents of one machine that get a mailbox on the other. A machine that claims more is not believed. */
const MAX_MAILBOXES = 40;

/** A refusal that a later try can get past, so the message stays where it is. */
const PASSING = new Set(["rate_limited", "internal"]);

/** What has already crossed, by the id it had where it was written. An id goes in before the original is cleared. */
export class Ledger {
  private db: Database;
  constructor(file: string) {
    if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    this.db = new Database(file);
    this.db.exec("CREATE TABLE IF NOT EXISTS carried (source TEXT, id TEXT, copy TEXT, at INTEGER, PRIMARY KEY (source, id))");
    this.db.exec("CREATE INDEX IF NOT EXISTS by_copy ON carried (copy)");
  }
  has(source: string, id: string): boolean {
    return this.db.query("SELECT 1 FROM carried WHERE source = ? AND id = ?").get(source, id) !== null;
  }
  add(source: string, id: string, copy: string | null): void {
    this.db.query("INSERT OR REPLACE INTO carried VALUES (?, ?, ?, unixepoch())").run(source, id, copy);
  }
  /** The id a message had on `source`, given the id its copy got on the other side. */
  original(source: string, copy: string): string | null {
    return (this.db.query("SELECT id FROM carried WHERE source = ? AND copy = ?").get(source, copy) as { id: string } | null)?.id ?? null;
  }
  /** Forget what both brokers have long since purged. */
  trim(days = 45): void {
    this.db.query("DELETE FROM carried WHERE at < unixepoch() - ?").run(days * 86400);
  }
  close(): void {
    this.db.close();
  }
}

/** A mailbox this job made, on the machine that is not `name`, for one of the agents of `name`. */
const standsFor = (name: string) => (e: RegistryEntry): boolean => e.service === true && e.alias.startsWith(`${name}-`);
/** A name that can have a mailbox on the other machine: not a seat, and never the owner or the broker. */
const isAgent = (e: RegistryEntry): boolean => !e.seat && !e.alias.includes("/") && e.alias !== "user" && e.alias !== "ipc";

const peersOf = async (side: Side): Promise<RegistryEntry[]> => {
  const res = await side.client.list();
  return Array.isArray(res) ? res : (res?.peers ?? []);
};

/** One direction: everything waiting on `from` for the agents of `to`. */
async function carryOne(from: Side, to: Side, ledger: Ledger, count: CarryCount): Promise<void> {
  const here = await peersOf(from);
  const there = new Map((await peersOf(to)).map((e) => [e.alias, e]));
  const boxOf = (alias: string): string => `${from.name}-${alias}`;
  let boxes = [...there.values()].filter(standsFor(from.name)).length;
  const isBox = standsFor(to.name);

  // The mailbox on `to` that stands for one of `from`'s agents, made the first time it is needed.
  const open = async (alias: string): Promise<string | null> => {
    const box = boxOf(alias);
    if (there.get(box)?.service) return box;
    if (there.has(box) || boxes >= MAX_MAILBOXES) return null;
    try {
      await to.client.register(box, { sessionId: `svc:${box}`, cwd: "", service: true, caps: [`${to.guarded ? "device" : "carried"}:${from.name}`] });
    } catch (e) {
      if (e instanceof BrokerError) return null;
      throw e;
    }
    boxes++;
    there.set(box, { alias: box, service: true } as RegistryEntry);
    return box;
  };
  // An agent without the session hooks registers as a service, and the other machine's agents do that, so its services
  // are listed here too. This machine's own services (a dashboard, a bridge) get a mailbox there only once they write.
  for (const e of here) if (isAgent(e) && !isBox(e) && (e.service ? to.guarded : e.status !== "offline")) await open(e.alias);

  const clear = (box: string, id: string): Promise<unknown> => from.client.done(box, [id]).catch((e) => { if (!(e instanceof BrokerError)) throw e; });
  for (const box of here.filter(isBox).map((e) => e.alias)) {
    let waiting: Message[];
    try {
      waiting = (await from.client.check(box)).messages;
    } catch (e) {
      // A mailbox of that shape which this job did not make is somebody else's.
      if (e instanceof BrokerError) continue;
      throw e;
    }
    for (const m of waiting) {
      if (ledger.has(from.name, m.id)) { await clear(box, m.id); continue; }
      // The broker's own notices and posts to everyone are about this machine only.
      if (m.fromAlias === "ipc" || m.toAlias !== box) { await clear(box, m.id); continue; }
      const sender = await open(m.fromAlias);
      const target = box.slice(to.name.length + 1);
      // Each machine knows the others who were asked by the names it uses for them.
      const others = (m.kind === "response" ? [] : m.contextPtr?.group?.asked ?? []).filter((name) => name !== box);
      const named = others.map((name) => (name.startsWith(`${to.name}-`) ? name.slice(to.name.length + 1) : `${from.name}-${name}`));
      const body = `${m.body}\n[${from.name} ${m.id}${named.length ? ` · also asked: ${named.join(", ")}` : ""}]`;
      try {
        if (!sender) throw new BrokerError("no_mailbox", `${m.fromAlias} has no mailbox on ${to.name}`);
        const asked = m.kind === "response" && m.corrId ? ledger.original(to.name, m.corrId) : null;
        const res = asked
          ? await to.client.reply({ from: sender, corrId: asked, body, terminal: m.terminal !== false, status: m.status === "error" ? "error" : "ok", ...(m.errorCode ? { errorCode: m.errorCode } : {}), ...(m.contextPtr?.cc ? { cc: true } : {}), ...unlabelled })
          : await to.client.send({ from: sender, to: target, kind: m.kind === "query" || m.kind === "request" ? m.kind : "inform", body, ...(m.conversationId ? { conversationId: m.conversationId } : {}), ...(m.contextPtr?.expectReply ? { expectReply: true } : m.contextPtr?.wake ? { wake: true } : {}), ...unlabelled } as SendArgs);
        ledger.add(from.name, m.id, res.msgId);
        count.mail++;
      } catch (e) {
        if (!(e instanceof BrokerError) || PASSING.has(e.code)) throw e;
        // It can never arrive, so whoever wrote it hears why instead of waiting.
        ledger.add(from.name, m.id, null);
        count.failed++;
        await from.client.send({ from: box, to: m.fromAlias, kind: "inform", body: `Not delivered on ${to.name}: ${m.id}. ${e.detail}`, ...unlabelled } as SendArgs).catch((x) => { if (!(x instanceof BrokerError)) throw x; });
      }
      await clear(box, m.id);
    }
  }

  // A post outlives its author's mailbox, so the name alone tells a copy; only an agent still listed here may own such a name.
  const own = new Set(here.filter((e) => !isBox(e)).map((e) => e.alias));
  const isCopy = (author: string): boolean => author.startsWith(`${to.name}-`) && !own.has(author);
  const posts: BoardPost[] = (await from.client.boardRead({})).posts ?? [];
  const now = Math.floor(Date.now() / 1000);
  // Oldest first, so the newest status on a topic is the one that stands.
  for (const p of [...posts].reverse()) {
    if (isCopy(p.fromAlias) || p.expiresAt - now < 60 || ledger.has(from.name, p.id)) continue;
    const author = await open(p.fromAlias);
    if (!author) continue;
    try {
      const res = await to.client.boardPost({ from: author, topic: p.topic, kind: p.kind, text: p.text, ttlS: p.expiresAt - now });
      ledger.add(from.name, p.id, res.id);
      count.posts++;
    } catch (e) {
      if (!(e instanceof BrokerError) || PASSING.has(e.code)) throw e;
      ledger.add(from.name, p.id, null);
      count.failed++;
    }
  }

  // An agent that has left the roster gives its mailbox back; the broker keeps one that still holds mail.
  const known = new Set(here.map((e) => e.alias));
  for (const [alias, e] of there) {
    if (standsFor(from.name)(e) && !known.has(alias.slice(from.name.length + 1))) {
      await to.client.release(alias).catch((x) => { if (!(x instanceof BrokerError)) throw x; });
    }
  }
}

/** Carried mail names no program or model: the client would otherwise put this job's own on it. */
const unlabelled = { sender: undefined };

/** Carry everything waiting, both ways. A direction that has to stop leaves its mail where it is for the next run. */
export async function carry(here: Side, there: Side, ledger: Ledger): Promise<CarryCount> {
  const count: CarryCount = { mail: 0, posts: 0, failed: 0 };
  let stopped: unknown;
  for (const [from, to] of [[here, there], [there, here]] as const) {
    try {
      await carryOne(from, to, ledger, count);
    } catch (e) {
      if (!(e instanceof BrokerError)) throw e;
      stopped = e;
    }
  }
  if (stopped) throw stopped;
  return count;
}

const deviceDir = (device: string): string => join(config.home, "devices", device);

/** When another machine was last reached, in epoch seconds, or null when it never was. */
export function lastReached(device: string): number | null {
  try {
    const at = JSON.parse(readFileSync(join(deviceDir(device), "reached.json"), "utf8")).at;
    return typeof at === "number" ? at : null;
  } catch {
    return null;
  }
}

function markReached(device: string): void {
  const file = join(deviceDir(device), "reached.json");
  writeFileSync(`${file}.new`, JSON.stringify({ at: Math.floor(Date.now() / 1000) }));
  renameSync(`${file}.new`, file);
}

const SSH = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-o", "ServerAliveInterval=10", "-o", "ServerAliveCountMax=2"];

/**
 * Reach the other machine and carry until `forS` seconds have passed, a round every `everyS`.
 *
 * The tunnel is this process's child and ends with it. Throws when the machine cannot be reached.
 */
export async function carryOver(opts: { device: string; host: string; name: string; forS: number; everyS: number; log: (line: string) => void }): Promise<void> {
  const dir = deviceDir(opts.device);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const asked = Bun.spawnSync(["ssh", ...SSH, opts.host, "printf %s \"$HOME\""], { timeout: 15_000 });
  const home = asked.stdout.toString().trim();
  if (asked.exitCode !== 0 || !home.startsWith("/")) throw new Error(`${opts.device} is out of reach`);
  const sock = join(dir, "far.sock");
  rmSync(sock, { force: true });
  const tunnel = Bun.spawn(["ssh", "-N", ...SSH, "-o", "ExitOnForwardFailure=yes", "-L", `${sock}:${home}/.claude-ipc/run/ipc.sock`, opts.host], { stdio: ["ignore", "ignore", "ignore"] });
  const ledger = new Ledger(join(dir, "carried.sqlite"));
  try {
    for (let i = 0; i < 100 && !existsSync(sock) && tunnel.exitCode === null; i++) await Bun.sleep(100);
    if (!existsSync(sock)) throw new Error(`${opts.device} is out of reach`);
    const here: Side = { name: opts.name, client: new Client(config.socketPath), guarded: true };
    const there: Side = { name: opts.device, client: new Client(sock, undefined, join(dir, "tokens")), guarded: false };
    ledger.trim();
    const until = Date.now() + opts.forS * 1000;
    do {
      const { mail, posts, failed } = await carry(here, there, ledger);
      markReached(opts.device);
      if (mail + posts + failed) opts.log(`${opts.device}: ${mail} messages, ${posts} board, ${failed} not delivered`);
      else if (!opts.forS) opts.log(`${opts.device}: nothing waiting`);
      if (Date.now() + opts.everyS * 1000 > until) break;
      await Bun.sleep(opts.everyS * 1000);
    } while (tunnel.exitCode === null);
  } finally {
    ledger.close();
    tunnel.kill();
    rmSync(sock, { force: true });
  }
}
