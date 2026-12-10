import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { Registry } from "../src/broker/registry.ts";
import { makeMessage, type Message } from "../src/models.ts";
import type { StorageBackend } from "../src/storage/base.ts";
import { MemoryBackend } from "../src/storage/memoryBackend.ts";
import { SqliteBackend } from "../src/storage/sqliteBackend.ts";

let seq = 0;
/** Build a Message with sensible defaults; pass `over` to set what a test cares about. */
function m(id: string, over: Partial<Message> = {}): Message {
  return makeMessage({ id, kind: "inform", fromAlias: "a", toAlias: "b", ts: ++seq, ...over });
}

/** The same contract suite, run against every backend — parity from day one. */
function backendSuite(name: string, make: () => StorageBackend): void {
  describe(name, () => {
    let db: StorageBackend;
    beforeEach(() => {
      db = make();
    });
    afterEach(() => {
      db.close();
    });

    test("append is idempotent on id; get returns null for unknown", () => {
      db.append(m("m1", { body: "first" }));
      db.append(m("m1", { body: "second" }));
      expect(db.get("m1")?.body).toBe("first");
      expect(db.get("nope")).toBeNull();
    });

    test("kept owner sessions rotate by label and short sessions expire across restart", () => {
      let now = 1000;
      const restart = () => new Registry(db, () => now, { idleS: 10, offlineS: 20 });
      const first = restart();
      const temporary = first.openOwnerSession("cli", false, 120);
      const previous = first.openOwnerSession("frontdesk", true, 0);
      const current = first.openOwnerSession("frontdesk", true, 0);
      expect(db.loadOwnerSessions().every((s) => /^[0-9a-f]{64}$/.test(s.tokenSha256))).toBe(true);
      expect(restart().isOwnerToken(temporary)).toBe(true);
      now += 120;
      const restarted = restart();
      expect(restarted.isOwnerToken(previous)).toBe(false);
      expect(restarted.isOwnerToken(temporary)).toBe(false);
      expect(restarted.isOwnerToken(current)).toBe(true);
    });

    test("an owner quote survives the round trip", () => {
      const ownerQuote = { words: "go ahead and push it", sessionId: "sid-1", entryUuid: "u-1" };
      const contextPtr = { sessionId: "sid-1", transcriptPath: "", cwd: "/w", ownerQuote };
      db.append(m("q1", { contextPtr }));
      db.enqueue("q1", "bob");
      expect(db.get("q1")?.contextPtr?.ownerQuote).toEqual(ownerQuote);
      expect(db.pending("bob")[0]?.contextPtr?.ownerQuote).toEqual(ownerQuote);
    });

    test("a relayed owner card survives the round trip", () => {
      const card = { id: "c1", verb: "task", project: null, session: "bob", text: "merge it", created: 1, expires: 2, nonce: "n", sig: { key_id: "day", alg: "ES256", value: "AAAA" } };
      const relayedCard = { card, via: "m0" };
      db.append(m("r1", { contextPtr: { sessionId: "sid-1", transcriptPath: "", cwd: "/w", relayedCard } }));
      db.enqueue("r1", "bob");
      expect(db.get("r1")?.contextPtr?.relayedCard).toEqual(relayedCard);
      expect(db.pending("bob")[0]?.contextPtr?.relayedCard).toEqual(relayedCard);
    });

    test("delivery is per-recipient and independent (broadcast fan-out)", () => {
      db.append(m("b1", { ts: 1 }));
      db.enqueue("b1", "bob");
      db.enqueue("b1", "carol");
      expect(db.pending("bob").map((x) => x.id)).toEqual(["b1"]);
      expect(db.pending("carol").map((x) => x.id)).toEqual(["b1"]);
      expect(db.pending("dave")).toEqual([]);
      db.markConsumed("b1", "bob");
      expect(db.pending("bob")).toEqual([]);
      expect(db.pending("carol").map((x) => x.id)).toEqual(["b1"]); // carol unaffected
      expect(db.deliveriesFor("b1").length).toBe(2);
    });

    test("pending with consume removes from subsequent pending", () => {
      db.append(m("c1", { ts: 1 }));
      db.enqueue("c1", "bob");
      expect(db.pending("bob", { consume: true }).map((x) => x.id)).toEqual(["c1"]);
      expect(db.pending("bob")).toEqual([]);
    });

    test("markSurfaced defers without losing: still pending, never resurrects settled", () => {
      db.append(m("s1", { ts: 1 }));
      db.enqueue("s1", "bob");
      db.markDelivered("s1", "bob", "hook");
      db.markSurfaced("s1", "bob");
      expect(db.deliveriesFor("s1")[0]?.state).toBe("surfaced");
      expect(db.pending("bob").map((x) => x.id)).toEqual(["s1"]); // still owed
      expect(db.pending("bob", { consume: true }).map((x) => x.id)).toEqual(["s1"]); // consumable later
      expect(db.pending("bob")).toEqual([]);
      db.markSurfaced("s1", "bob"); // snooze after consume must not resurrect
      expect(db.deliveriesFor("s1")[0]?.state).toBe("consumed");
    });

    test("markDelivered records the rung but stays actionable", () => {
      db.append(m("d1", { ts: 1 }));
      db.enqueue("d1", "bob");
      db.markDelivered("d1", "bob", "hook");
      const d = db.deliveriesFor("d1")[0];
      expect(d?.state).toBe("delivered");
      expect(d?.via).toBe("hook");
      expect(db.pending("bob").map((x) => x.id)).toEqual(["d1"]);
    });

    test("claimForDelivery is atomic: a second claim returns nothing (no double-delivery)", () => {
      db.append(m("k1", { ts: 1 }));
      db.append(m("k2", { ts: 2 }));
      db.enqueue("k1", "bob");
      db.enqueue("k2", "bob");
      const first = db.claimForDelivery("bob", "hook");
      expect(first.map((x) => x.id)).toEqual(["k1", "k2"]); // ts-ordered, both claimed
      expect(db.claimForDelivery("bob", "hook")).toEqual([]); // already claimed → empty
      expect(db.deliveriesFor("k1")[0]?.via).toBe("hook");
    });

    test("purge removes old settled messages but keeps pending and awaited ones", () => {
      db.append(m("old1", { ts: 10 })); // old + consumed → purgeable
      db.enqueue("old1", "bob");
      db.markConsumed("old1", "bob");
      db.append(m("old2", { ts: 10 })); // old + still queued → kept (actionable)
      db.enqueue("old2", "bob");
      db.append(m("old3", { kind: "query", ts: 10 })); // old + open awaiting → kept
      db.openAwaiting("old3", null);
      db.append(m("recent", { ts: 100 })); // settled but too new → kept
      db.enqueue("recent", "bob");
      db.markConsumed("recent", "bob");

      expect(db.purge(50)).toBe(1); // cutoff ts=50 → only old1 qualifies
      expect(db.get("old1")).toBeNull();
      expect(db.get("old2")).not.toBeNull();
      expect(db.get("old3")).not.toBeNull();
      expect(db.get("recent")).not.toBeNull();
    });

    test("tombstoneStale retires messages left undelivered past the window", () => {
      db.append(m("stale", { ts: 10 })); // old + still queued to a gone inbox
      db.enqueue("stale", "ghost");
      db.append(m("fresh", { ts: 100 })); // queued but within the window
      db.enqueue("fresh", "ghost");

      // cutoff ts=50: only "stale" is old enough
      expect(db.tombstoneStale(50)).toBe(1);
      // the stale one left the inbox (no longer pending); the fresh one stayed
      expect(db.pending("ghost").map((x) => x.id).sort()).toEqual(["fresh"]);
      // and having settled, a purge at the same cutoff now deletes it
      expect(db.purge(50)).toBe(1);
      expect(db.get("stale")).toBeNull();
      expect(db.get("fresh")).not.toBeNull();
      // asserts nothing about the recipient: an already-consumed row is untouched
      expect(db.tombstoneStale(50)).toBe(0);
    });

    test("a request stays acceptable after being consumed (consume != consent)", () => {
      db.append(m("req1", { kind: "request", ts: 1 }));
      db.enqueue("req1", "bob");
      db.markConsumed("req1", "bob"); // recipient read it
      db.setConsent("req1", "bob", true); // ...then later accepts
      expect(db.deliveriesFor("req1")[0]?.state).toBe("accepted");
    });

    test("awaiting opens, expires only when past TTL, and closes", () => {
      db.openAwaiting("q1", 100);
      expect(db.isAwaitingOpen("q1")).toBe(true);
      expect(db.awaitingPastTtl(50)).toEqual([]);
      expect(db.awaitingPastTtl(150).map((a) => a.originId)).toEqual(["q1"]);
      db.closeAwaiting("q1", "responded");
      expect(db.isAwaitingOpen("q1")).toBe(false);
      expect(db.awaitingPastTtl(150)).toEqual([]);
    });

    test("a timed-out awaiting is closed, and its reason is readable", () => {
      db.openAwaiting("q2", 100);
      db.closeAwaiting("q2", "timeout");
      expect(db.isAwaitingOpen("q2")).toBe(false);
      expect(db.getAwaiting("q2")?.closedReason).toBe("timeout");
    });

    test("a no-deadline awaiting stays open and is never swept", () => {
      db.openAwaiting("nd1", null);
      expect(db.isAwaitingOpen("nd1")).toBe(true);
      expect(db.awaitingPastTtl(9_999_999_999)).toEqual([]); // null expiry → never returned
      expect(db.getAwaiting("nd1")?.expiresAt).toBeNull();
    });

    test("originOf resolves a query/request correlation id; not an inform or response", () => {
      db.append(m("o1", { kind: "query", ts: 1 }));
      expect(db.originOf("o1")?.id).toBe("o1");
      db.append(m("inf1", { kind: "inform", ts: 2 })); // informs don't open a correlation
      expect(db.originOf("inf1")).toBeNull();
      expect(db.originOf("nope")).toBeNull();
    });

    test("registry snapshot round-trips", () => {
      const e = {
        alias: "frontend",
        sessionId: "s1",
        cwd: "/x",
        caps: ["fe", "next"],
        pid: 123,
        tty: "/dev/ttys003",
        lastSeen: 5,
        status: "live" as const,
        token: "tok-abc",
      };
      db.saveRegistry([e]);
      expect(db.loadRegistry()).toEqual([e]);
    });

    test("grants round-trip apart from the registry snapshot", () => {
      const g = { alias: "coord", role: "coordinator" as const, project: "/p", grantedAt: 7 };
      db.saveGrants([g]);
      db.saveRegistry([]); // a roster wipe leaves the owner's grants alone
      expect(db.loadGrants()).toEqual([g]);
      db.saveGrants([]);
      expect(db.loadGrants()).toEqual([]);
    });

    test("history filters by peer, since, and conversation, ordered by ts", () => {
      db.append(m("h1", { fromAlias: "A", toAlias: "B", ts: 10 }));
      db.append(m("h2", { fromAlias: "C", toAlias: "D", ts: 20 }));
      db.append(m("h3", { fromAlias: "C", toAlias: "E", ts: 30, conversationId: "X" }));
      expect(db.history({ peer: "A" }).map((x) => x.id)).toEqual(["h1"]);
      expect(db.history({ since: 20 }).map((x) => x.id)).toEqual(["h2", "h3"]);
      expect(db.history({ conversationId: "X" }).map((x) => x.id)).toEqual(["h3"]);
    });

    test("replayInflight rebuilds un-consumed deliveries + open awaiting", () => {
      db.append(m("r1", { ts: 1 }));
      db.enqueue("r1", "bob"); // queued → replayed
      db.append(m("r2", { ts: 2 }));
      db.enqueue("r2", "carol");
      db.markConsumed("r2", "carol"); // consumed → excluded
      db.openAwaiting("aw1", 100); // open → replayed
      db.openAwaiting("aw2", 100);
      db.closeAwaiting("aw2", "responded"); // closed → excluded
      const { deliveries, awaiting } = db.replayInflight();
      expect(deliveries.map((d) => d.msgId)).toEqual(["r1"]);
      expect(awaiting.map((a) => a.originId)).toEqual(["aw1"]);
    });

    // D2 — a later message can be recorded as superseding an earlier one, so a
    // successor triaging inherited mail can fold the countermanded arc.
    test("supersession is recorded and read back; unset reads null; survives nothing extra", () => {
      db.append(m("old-1"));
      db.append(m("new-1"));
      expect(db.supersededBy("old-1")).toBeNull();
      db.markSuperseded("old-1", "new-1");
      expect(db.supersededBy("old-1")).toBe("new-1");
      expect(db.supersededBy("new-1")).toBeNull(); // the superseding message is not itself superseded
    });

    // P3b — the event cursor: seqs move on pending-set MEMBERSHIP changes only.
    test("event seq: enqueue and consume bump it; delivered/surfaced shuffles don't", () => {
      expect(db.lastEventSeq(["bob"])).toBe(0); // nothing ever happened — honestly 0
      db.append(m("e1", { ts: 1 }));
      db.enqueue("e1", "bob");
      const s1 = db.lastEventSeq(["bob"]);
      expect(s1).toBeGreaterThan(0);
      db.enqueue("e1", "bob"); // idempotent re-enqueue is not an event
      expect(db.lastEventSeq(["bob"])).toBe(s1);
      db.markDelivered("e1", "bob", "hook"); // still pending — not an event
      db.markSurfaced("e1", "bob"); // still pending — not an event
      expect(db.lastEventSeq(["bob"])).toBe(s1);
      db.markConsumed("e1", "bob"); // leaves the pending set — an event
      const s2 = db.lastEventSeq(["bob"]);
      expect(s2).toBeGreaterThan(s1);
      db.markConsumed("e1", "bob"); // consuming a settled row again is not an event
      expect(db.lastEventSeq(["bob"])).toBe(s2);
    });

    test("event seq: consent (accept/decline) bumps; per-address isolation holds", () => {
      db.append(m("e2", { ts: 1 }));
      db.enqueue("e2", "bob");
      db.enqueue("e2", "carol");
      const bob = db.lastEventSeq(["bob"]);
      db.setConsent("e2", "bob", true);
      expect(db.lastEventSeq(["bob"])).toBeGreaterThan(bob);
      const carol = db.lastEventSeq(["carol"]);
      db.pending("carol", { consume: true }); // bulk consume bumps carol only
      expect(db.lastEventSeq(["carol"])).toBeGreaterThan(carol);
      expect(db.lastEventSeq(["dave"])).toBe(0); // an untouched address stays 0
    });
  });
}

backendSuite("MemoryBackend", () => new MemoryBackend());
backendSuite("SqliteBackend", () => new SqliteBackend(":memory:"));
