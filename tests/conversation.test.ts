/**
 * One question to several agents stays one conversation: everyone named is asked or nobody is,
 * and the asker reads every answer, and every silence, in one place.
 */

import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Registry } from "../src/broker/registry.ts";
import { Router } from "../src/broker/router.ts";
import { sweepReplyDeadlines } from "../src/broker/sweeper.ts";
import { describeConversation } from "../src/cli.ts";
import { formatMessages } from "../src/hooks/shared.ts";
import type { Message } from "../src/models.ts";
import { holdsQuestion } from "../src/owed.ts";
import type { Request } from "../src/protocol.ts";
import type { StorageBackend } from "../src/storage/base.ts";
import { MemoryBackend } from "../src/storage/memoryBackend.ts";
import { SqliteBackend } from "../src/storage/sqliteBackend.ts";

type View = Parameters<typeof describeConversation>[0];

const stores: [string, () => StorageBackend][] = [
  ["memory", () => new MemoryBackend()],
  ["sqlite", () => new SqliteBackend(join(mkdtempSync(join(tmpdir(), "ipc-conv-")), "t.db"))],
];

describe.each(stores)("one question to several agents (%s)", (_name, open) => {
  let backend: StorageBackend;
  let router: Router;
  let clock = 1000;
  let idn = 0;
  const tokens = new Map<string, string>();

  const call = (op: string, args: Record<string, unknown>, as?: string) =>
    router.handle({ v: 1, op, args, token: as ? tokens.get(as) : undefined } as unknown as Request) as {
      ok: boolean;
      result: Record<string, unknown>;
      error: { code: string; message: string; data?: Record<string, unknown> };
    };
  const reg = (alias: string, sid = `s-${alias}`, cwd = "/w", sibling = alias) => {
    tokens.set(alias, call("register", { alias, sessionId: sid, cwd }, sibling).result.token as string);
  };
  const ask = (to: string[], body = "which port?", more: Record<string, unknown> = {}) =>
    call("send", { from: "desk", to, kind: "query", body, ...more }, "desk");
  const idOf = (r: ReturnType<typeof ask>, to: string) => (r.result.sent as { to: string; msgId: string }[]).find((s) => s.to === to)!.msgId;
  const answer = (from: string, corrId: string, body: string, more: Record<string, unknown> = {}) =>
    expect(call("reply", { from, corrId, body, ...more }, from).ok).toBe(true);
  const view = (id: string, as = "desk") => call("conversation", { id }, as).result as unknown as View;
  const states = (v: View, n = 0) => Object.fromEntries(v.questions[n]!.asked.map((a) => [a.to, a.state]));

  beforeEach(() => {
    clock = 1000;
    idn = 0;
    tokens.clear();
    backend = open();
    router = new Router(backend, new Registry(backend, () => clock, { idleS: 300, offlineS: 1800 }), () => clock, () => `msg-${++idn}`, null);
    for (const alias of ["desk", "a", "b", "c"]) reg(alias);
  });

  test("each is asked once, and the asker reads every answer and every silence together", () => {
    const sent = ask(["a", "b", "c"]);
    const id = sent.result.conversationId as string;
    answer("a", idOf(sent, "a"), "3000");
    answer("c", idOf(sent, "c"), "8080");
    const v = view(id);
    expect(v.questions).toHaveLength(1);
    expect(states(v)).toEqual({ a: "answered", b: "waiting", c: "answered" });
    const text = describeConversation(v, clock);
    expect(text).toContain("desk asked 3 agents");
    expect(text).toContain("2 of 3 answered");
    for (const words of ["which port?", "3000", "8080", "b · no answer yet"]) expect(text).toContain(words);
  });

  test("one wrong name and nobody is asked", () => {
    const sent = ask(["a", "nobody", "b"]);
    expect(sent.error).toMatchObject({ code: "no_peer", data: { to: "nobody" } });
    expect(backend.history({})).toHaveLength(0);
    // The same names as one word, as an older command line sends them, name nobody.
    expect(call("send", { from: "desk", to: "a,b", kind: "query", body: "x" }, "desk").error.code).toBe("no_peer");
  });

  test("a second answer, a late answer and a second question each count as they should", () => {
    const sent = ask(["a", "b"]);
    const id = sent.result.conversationId as string;
    answer("a", idOf(sent, "a"), "still looking", { terminal: false });
    expect(states(view(id)).a).toBe("waiting");
    answer("a", idOf(sent, "a"), "3000");
    backend.closeAwaiting(idOf(sent, "b"), "parked"); // the asker was told no answer came
    answer("b", idOf(sent, "b"), "late, but 8080");
    ask(["a", "b"], "and the host?", { conversationId: id });
    const v = view(id);
    expect(states(v, 0)).toEqual({ a: "answered", b: "answered" });
    expect(states(v, 1)).toEqual({ a: "waiting", b: "waiting" });
  });

  test("two names of one session are asked once, and a project is answered by whoever works there", () => {
    reg("a-too", "s-a", "/w", "a");
    reg("member", "s-member", "/shop");
    const sent = ask(["a", "a-too", "proj:/shop"]);
    expect(sent.result.merged).toEqual([{ to: "a-too", sameAs: "a" }]);
    answer("member", idOf(sent, "proj:/shop"), "8080");
    const shop = view(sent.result.conversationId as string).questions[0]!.asked.find((x) => x.to === "proj:/shop")!;
    expect(shop).toMatchObject({ state: "answered", answeredBy: "member" });
  });

  test("a single name is sent as it always was, and the stamp is the broker's alone", () => {
    const forged = { sessionId: "s-desk", cwd: "/w", transcriptPath: "", group: { question: "msg-x", asked: ["boss"] } };
    const one = call("send", { from: "desk", to: ["a"], kind: "query", body: "x", contextPtr: forged }, "desk").result;
    expect(one).toMatchObject({ msgId: "msg-1", conversationId: "conv-msg-1", recipients: ["a"] });
    expect((backend.get("msg-1") as Message).contextPtr?.group).toBeUndefined();
    const two = ask(["a", "b"], "y", { contextPtr: forged });
    expect(backend.get(idOf(two, "b"))?.contextPtr?.group).toEqual({ question: idOf(two, "a"), asked: ["a", "b"] });
  });

  test("everyone asked reads every answer, but not another's proof", () => {
    const sent = ask(["a", "b"], "which port?", { contextPtr: { sessionId: "s-desk", cwd: "/w", transcriptPath: "/t.jsonl" } });
    answer("b", idOf(sent, "b"), "8080");
    const v = view(sent.result.conversationId as string, "a");
    expect(v.questions[0]!.asked.find((x) => x.to === "b")!.replies[0]!.body).toBe("8080");
    expect(v.messages.find((m) => m.toAlias === "b")!.contextPtr?.transcriptPath).toBe("");
  });

  test("late joiner: full history; outsider: refused", () => {
    const sent = ask(["a", "b"]);
    const conversationId = sent.result.conversationId as string;
    const into = (from: string, to: string) => call("send", { from, to, kind: "query", body: "and you?", conversationId }, from);
    expect(into("c", "a").error.code).toBe("not_a_party");
    expect(JSON.stringify(view(conversationId, "c"))).not.toContain("which port?");
    const joined = into("a", "c").result.msgId as string;
    expect(backend.get(joined)?.contextPtr?.joins).toBe(true);
    expect(view(conversationId, "c").questions[0]!.body).toBe("which port?");
    // Someone already in it is not told there is something to catch up on.
    expect(backend.get(into("c", "b").result.msgId as string)?.contextPtr?.joins).toBeUndefined();
  });

  test("each answer says who has answered so far", () => {
    const sent = ask(["a", "b", "c"]);
    const soFar = () => backend.history({}).filter((m) => m.kind === "response").at(-1)!.contextPtr!.group!.answered;
    clock++;
    answer("b", idOf(sent, "b"), "looking", { terminal: false });
    expect(soFar()).toEqual([]);
    clock++;
    answer("b", idOf(sent, "b"), "8080");
    expect(soFar()).toEqual(["b"]);
    clock++;
    answer("a", idOf(sent, "a"), "3000");
    expect(soFar()).toEqual(["a", "b"]);
  });

  test("--cc: one copy each, nothing owed, one answer in the view", () => {
    const sent = ask(["a", "b", "proj:/elsewhere/"]);
    const conversationId = sent.result.conversationId as string;
    const early = call("reply", { from: "a", corrId: idOf(sent, "a"), body: "soon", terminal: false, cc: true }, "a");
    expect(early.error.code).toBe("bad_args");
    const done = call("reply", { from: "a", corrId: idOf(sent, "a"), body: "3000, or did you mean the UI?", cc: true }, "a");
    expect(done.result.copiedTo).toEqual(["b"]);
    const copies = backend.history({ conversationId }).filter((m) => m.contextPtr?.copyOf);
    expect(copies.map((m) => [m.toAlias, m.kind, m.contextPtr?.copyOf])).toEqual([["b", "inform", done.result.msgId as string]]);
    expect(copies[0]!.body).toContain("3000");
    expect(holdsQuestion(copies[0]!.body)).toBe(false);
    expect(describeConversation(view(conversationId), clock).match(/3000/g)).toHaveLength(1);
  });

  test("cancel by conversation: open questions only, and only the asker's", () => {
    const sent = ask(["a", "b", "c"]);
    const id = sent.result.conversationId as string;
    answer("a", idOf(sent, "a"), "3000");
    expect(call("cancel", { corrId: id }, "b").error.code).toBe("nothing_open");
    expect(call("cancel", { corrId: id }, "desk").result.withdrawnFrom).toEqual(["b", "c"]);
    expect(states(view(id))).toEqual({ a: "answered", b: "cancelled", c: "cancelled" });
  });

  test("several silent agents: one notice naming them", () => {
    const sent = ask(["a", "b", "c"], "which port?", { replyByS: 60 });
    answer("a", idOf(sent, "a"), "3000");
    clock += 5000;
    answer("c", idOf(sent, "c"), "still looking", { terminal: false });
    sweepReplyDeadlines(backend, () => clock, () => `msg-${++idn}`, 600);
    const notices = backend.history({}).filter((m) => m.toAlias === "desk" && m.fromAlias === "ipc");
    expect(notices).toHaveLength(2);
    const text = formatMessages(notices, "desk");
    expect(text.match(/NO REPLY YET/g)).toHaveLength(1);
    expect(text).toContain("NO REPLY YET: b, c (acknowledged)");
    expect(text).toContain("1 of 3 answered, waiting on b, c");
  });

  test("a stranger sees who was asked and none of the words, and reading wakes nobody", () => {
    reg("stranger", "s-x", "/elsewhere");
    const sent = ask(["a", "b"]);
    const v = view(sent.result.conversationId as string, "stranger");
    expect(JSON.stringify(v)).not.toContain("which port?");
    expect(backend.deliveriesFor(idOf(sent, "a"))[0]?.state).toBe("queued");
    expect(call("conversation", { id: "conv-none" }, "desk").error.code).toBe("not_found");
  });

  test("the owner's card and a broadcast do not go to a list", () => {
    expect(ask(["a", "*"]).error.code).toBe("bad_args");
    expect(ask(["a", "b"], "x", { contextPtr: { sessionId: "", cwd: "", transcriptPath: "", card: { id: "c" } } }).error.code).toBe("bad_args");
    expect(backend.history({})).toHaveLength(0);
  });
});
