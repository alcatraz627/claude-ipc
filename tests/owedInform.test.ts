/**
 * An inform that asks a peer a question is recorded as owed when it is sent, so the
 * broker chases it and a reply settles it, the same as a query.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Registry } from "../src/broker/registry.ts";
import { Router } from "../src/broker/router.ts";
import { startBroker, type BrokerHandle } from "../src/broker/server.ts";
import { sweepReplyDeadlines } from "../src/broker/sweeper.ts";
import { Client } from "../src/client.ts";
import { projectAddress } from "../src/projectAddress.ts";
import { MemoryBackend } from "../src/storage/memoryBackend.ts";
import { SqliteBackend } from "../src/storage/sqliteBackend.ts";
import type { StorageBackend } from "../src/storage/base.ts";

const tmpSock = (): string => `/tmp/cipc-${process.pid}-${Math.random().toString(36).slice(2, 10)}.sock`;

for (const [name, make] of [
  ["MemoryBackend", () => new MemoryBackend()],
  ["SqliteBackend", () => new SqliteBackend(":memory:")],
] as [string, () => StorageBackend][]) {
  describe(`an inform that asks a question is owed at send · ${name}`, () => {
    let broker: BrokerHandle;
    let client: Client;
    let backend: StorageBackend;
    let clock = 1000;
    let idn = 0;

    beforeEach(async () => {
      clock = 1000;
      idn = 0;
      backend = make();
      const registry = new Registry(backend, () => clock, { idleS: 300, offlineS: 1800 });
      const router = new Router(backend, registry, () => clock, () => `msg-${++idn}`, null, () => {}, {}, false, 100);
      broker = startBroker({ router, socketPath: tmpSock() });
      client = new Client(broker.socketPath);
      await client.register("alice", { sessionId: "sA", cwd: "/a" });
      await client.register("bob", { sessionId: "sB", cwd: "/b" });
    });
    afterEach(() => broker.stop());

    test("a question in an inform to a peer opens an awaiting with the default deadline", async () => {
      const s = await client.send({ from: "alice", to: "bob", kind: "inform", body: "Pushed it. Can you check the migration?" });
      expect(backend.isAwaitingOpen(s.msgId)).toBe(true);
      expect(s.replyByS).toBe(100);
    });

    test("a plain inform opens nothing", async () => {
      const s = await client.send({ from: "alice", to: "bob", kind: "inform", body: "deploy finished, all green" });
      expect(backend.getAwaiting(s.msgId)).toBeNull();
      expect(s.replyByS).toBeNull();
    });

    test("a question to a project mailbox opens nothing: it is information for everyone", async () => {
      const s = await client.send({ from: "alice", to: projectAddress("/b"), kind: "inform", body: "anyone seen the log?" });
      expect(backend.getAwaiting(s.msgId)).toBeNull();
    });

    test("a broadcast question opens nothing", async () => {
      const s = await client.send({ from: "alice", to: "*", kind: "inform", body: "who owns the parser?" });
      expect(backend.getAwaiting(s.msgId)).toBeNull();
    });

    test("an explicit no-reply-needed opens nothing", async () => {
      const s = await client.send({ from: "alice", to: "bob", kind: "inform", body: "Why did it fail? Fixed now. No reply needed." });
      expect(backend.getAwaiting(s.msgId)).toBeNull();
    });

    test("bob's reply settles it and reaches alice", async () => {
      const s = await client.send({ from: "alice", to: "bob", kind: "inform", body: "can you check the migration?" });
      const r = await client.reply({ from: "bob", corrId: s.msgId, body: "checked, it is fine" });
      expect(r.terminal).toBe(true);
      expect(backend.getAwaiting(s.msgId)?.closedReason).toBe("responded");
      const inbox = (await client.check("alice")).messages as { corrId?: string; body: string }[];
      expect(inbox.some((m) => m.corrId === s.msgId && m.body === "checked, it is fine")).toBe(true);
    });

    test("unanswered, it is nudged past its deadline like any ask", async () => {
      const s = await client.send({ from: "alice", to: "bob", kind: "inform", body: "can you check the migration?" });
      const fired = sweepReplyDeadlines(backend, () => 1000 + 100, () => `msg-n${++idn}`, 200);
      expect(fired).toBe(1);
      const bobs = (await client.check("bob")).messages as { body: string }[];
      expect(bobs.some((m) => m.body.includes("NUDGE") && m.body.includes(s.msgId))).toBe(true);
    });

    test("it shows in the digest's owed list for bob's session", async () => {
      const s = await client.send({ from: "alice", to: "bob", kind: "inform", body: "can you check the migration?" });
      const d = (await client.digest("/b")) as { sessions: Record<string, { owed: { corr_id: string }[] }> };
      expect(d.sessions.sB?.owed.map((o) => o.corr_id)).toContain(s.msgId);
    });

    test("a plain inform stays repliable without opening anything", async () => {
      const s = await client.send({ from: "alice", to: "bob", kind: "inform", body: "deploy finished" });
      const r = await client.reply({ from: "bob", corrId: s.msgId, body: "thanks" });
      expect(r.terminal).toBe(true);
      expect(backend.getAwaiting(s.msgId)).toBeNull();
    });
  });
}
