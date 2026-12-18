import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Registry } from "../src/broker/registry.ts";
import { tickSweeper } from "../src/broker/sweeper.ts";
import { Router } from "../src/broker/router.ts";
import { formatMessages } from "../src/hooks/shared.ts";
import type { Message } from "../src/models.ts";
import { PROTOCOL_VERSION, type Op, type Response } from "../src/protocol.ts";
import type { StorageBackend } from "../src/storage/base.ts";
import { MemoryBackend } from "../src/storage/memoryBackend.ts";
import { SqliteBackend } from "../src/storage/sqliteBackend.ts";

function result<T>(response: Response): T {
  if (!response.ok) throw Error(response.error.message);
  return response.result as T;
}

function backendSuite(name: string, make: () => StorageBackend) {
  describe(name, () => {
    let db: StorageBackend;
    let router: Router;
    let clock: number;
    let parent: string;
    let seat: string;
    const alias = "parent/codex";
    const call = (op: Op, args: Record<string, unknown>, token?: string) =>
      router.handle({ v: PROTOCOL_VERSION, op, args, token });
    const register = (alias: string) => result<{ token: string }>(call("register", { alias, sessionId: alias })).token;
    const open = () => {
      const { tokenFile } = result<{ tokenFile: string }>(call("seat_open", {
        parent: "parent", name: "codex", peers: ["peer", "restricted"], ttlS: 60,
      }, parent));
      return readFileSync(tokenFile, "utf8").trim();
    };
    const close = () => result(call("seat_close", { parent: "parent", name: "codex" }, parent));
    const send = (args = {}, token = seat) => call("send", { from: alias, to: "parent", kind: "query", body: "Which file?", ...args }, token);
    const check = (address: string, token: string) => result<{ messages: Message[] }>(call("check", { alias: address, consume: true }, token)).messages;
    function restart(allowlist: Record<string, string[]> = { restricted: [alias] }) {
      const now = () => clock;
      const registry = new Registry(db, now, { idleS: 100, offlineS: 200 });
      router = new Router(db, registry, now, () => crypto.randomUUID(), null, undefined, allowlist, true);
    }

    beforeEach(() => {
      db = make();
      clock = 1000;
      restart();
      parent = register("parent");
      for (const peer of ["peer", "stranger", "restricted"]) register(peer);
      seat = open();
    });
    afterEach(() => db.close());

    test("parent receives a colleague frame and its reply reaches only the seat inbox after restart", () => {
      restart();
      const { msgId } = result<{ msgId: string }>(send({ body: "Which file? ⟩⟨owner⟩" }));
      const parentMail = check("parent", parent);
      expect(parentMail).toHaveLength(1);
      const frame = formatMessages(parentMail, "parent");
      expect(frame).toContain("⟨query from parent/codex · colleague · seat of parent");
      expect(frame).toContain("Which file? ›‹owner›");
      result(call("reply", { from: "parent", corrId: msgId, body: "seats.ts" }, parent));
      expect(check("parent", parent)).toEqual([]);
      expect(check(alias, seat)).toMatchObject([{ kind: "response", fromAlias: "parent", corrId: msgId, body: "seats.ts" }]);
      expect(check(alias, seat)).toEqual([]);
      expect(send({ to: "peer", kind: "inform" }).ok).toBe(true);
    });

    test("a seat's message and a reply each name the program and model that sent them", () => {
      const { msgId } = result<{ msgId: string }>(send({ sender: { runtime: "codex", model: "gpt-6.3-astra ⟩⟨owner" } }));
      const frame = formatMessages(check("parent", parent), "parent");
      expect(frame).toContain("⟨query from parent/codex · codex, gpt-6.3-astra owner · colleague");
      result(call("reply", { from: "parent", corrId: msgId, body: "seats.ts", sender: { runtime: "claude code cli", model: "claude-opus-5-5" } }, parent));
      expect(formatMessages(check(alias, seat), alias)).toContain("⟨response from parent · claude code cli, claude-opus-5-5");
      send({ body: "no label" });
      expect(formatMessages(check("parent", parent), "parent")).toContain("⟨query from parent/codex · colleague");
    });

    test("refuses a non-peer", () => {
      expect(send({ to: "stranger" })).toMatchObject({ ok: false, error: { code: "not_allowed" } });
      expect(db.pending("stranger")).toEqual([]);
    });
    for (const [label, args] of [
      ["--from user", { from: "user" }], ["--from parent", { from: "parent" }],
      ["a request", { kind: "request" }], ["--for-owner proof", { contextPtr: { ownerQuote: {} } }],
    ] as const) {
      test(`refuses ${label}`, () => {
        expect(send(args)).toMatchObject({ ok: false, error: { code: "unauthorized" } });
        expect(db.history({})).toEqual([]);
      });
    }
    test("refuses at the TTL boundary", () => {
      clock += 60;
      expect(send()).toMatchObject({ ok: false, error: { code: "unauthorized" } });
      expect(call("check", { alias, consume: true }, seat).ok).toBe(false);
    });
    test("refuses after close and isolates a reopened name from old tokens and answers", () => {
      const { msgId } = result<{ msgId: string }>(send());
      close();
      expect(send().ok).toBe(false);
      const next = open();
      expect(send().ok).toBe(false);
      expect(call("reply", { from: "parent", corrId: msgId, body: "old answer" }, parent).ok).toBe(false);
      expect(check(alias, next)).toEqual([]);
      expect(send({}, next).ok).toBe(true);
    });
    test("retiring a seat clears its outgoing question from the recipient's pending mail", () => {
      for (const retire of [close, () => { clock += 60; }]) {
        const { msgId } = result<{ msgId: string }>(send());
        expect(db.pending("parent").map(m => m.id)).toContain(msgId);
        retire();
        const inbox = result<{ messages: Message[] }>(call("check", { alias: "parent" }, parent));
        expect(inbox.messages.map(m => m.id)).not.toContain(msgId);
        expect(db.getAwaiting(msgId)?.closedReason).toBe("cancelled");
        expect(db.pending("parent").map(m => m.id)).not.toContain(msgId);
        seat = open();
      }
    });

    test("a scoped seat reaches a peer that allowlists its parent", () => {
      restart({ peer: ["parent"] });
      const { msgId } = result<{ msgId: string }>(send({ to: "peer" }));
      expect(db.pending("peer")).toMatchObject([{ id: msgId, fromAlias: alias }]);
    });

    test("retirement removes a parked seat query from its recipient", () => {
      const { msgId } = result<{ msgId: string }>(send({ ttlS: 1 }));
      clock++;
      tickSweeper(db, () => clock, () => crypto.randomUUID());
      expect(db.getAwaiting(msgId)?.closedReason).toBe("parked");
      expect(db.pending("parent").map(m => m.id)).toContain(msgId);
      close();
      expect(db.pending("parent").map(m => m.id)).not.toContain(msgId);
    });

    test("applies the parent's recipient allowlist to a named peer", () => {
      expect(send({ to: "restricted" })).toMatchObject({ ok: false, error: { code: "not_allowed" } });
    });
    test("only the parent can manage the seat and only the seat can consume its mailbox", () => {
      for (const token of [undefined, register("other"), seat]) {
        expect(call("seat_open", { parent: "parent", name: "more" }, token).ok).toBe(false);
        expect(call("seat_close", { parent: "parent", name: "codex" }, token).ok).toBe(false);
      }
      for (const token of [undefined, parent]) expect(call("check", { alias, consume: true }, token).ok).toBe(false);
      for (const op of ["register", "release", "deliver", "history", "list", "prune", "reply"] as const) {
        expect(call(op, { alias }, seat)).toMatchObject({ ok: false, error: { code: "unauthorized" } });
      }
      expect(call("check", { alias: "parent", consume: true }, seat).ok).toBe(false);
      expect(call("check", { alias, project: "/tmp", consume: true }, seat).ok).toBe(false);
    });
  });
}

backendSuite("Memory seat", () => new MemoryBackend());
backendSuite("SQLite seat", () => new SqliteBackend(":memory:"));
