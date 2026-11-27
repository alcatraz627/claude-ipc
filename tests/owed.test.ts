/**
 * Who a session owes a reply to: real peers' asks count, machine announcements do not,
 * and an inform that asks a question counts.
 */

import { describe, expect, test } from "bun:test";
import { holdsQuestion, isMachineSender, owesReply } from "../src/owed.ts";

const msg = (kind: string, fromAlias: string, body = "do the thing", sessionId?: string) => ({
  kind,
  fromAlias,
  body,
  contextPtr: sessionId ? { sessionId } : null,
});

describe("owesReply · machine senders", () => {
  test("a request from the decision-page server (svc: session) is not owed", () => {
    const m = msg("request", "dp-server", "decision page x answered. Read it", "svc:dp-server");
    expect(isMachineSender(m)).toBe(true);
    expect(owesReply(m)).toBe(false);
  });

  test("any svc: sender is a machine, whatever its alias", () => {
    expect(owesReply(msg("request", "some-bot", "run it", "svc:some-bot"))).toBe(false);
    expect(owesReply(msg("query", "cron-runner", "ready?", "svc:cron-runner"))).toBe(false);
  });

  test("the dp-server alias and the broker's ipc notices are machines even with no context pointer", () => {
    expect(owesReply(msg("request", "dp-server"))).toBe(false);
    expect(owesReply(msg("query", "ipc", "still waiting on you?"))).toBe(false);
  });

  test("a real peer session's request and query are still owed", () => {
    expect(owesReply(msg("request", "backend", "run deploy", "9f3c-real-session"))).toBe(true);
    expect(owesReply(msg("query", "backend", "what broke?"))).toBe(true);
  });

  test("the human at a terminal (the user sentinel, which also carries a svc: id) is never a machine", () => {
    const m = msg("request", "user", "please look at this", "svc:user");
    expect(isMachineSender(m)).toBe(false);
    expect(owesReply(m)).toBe(true);
  });

  test("responses never leave anything owed", () => {
    expect(owesReply(msg("response", "backend", "done?"))).toBe(false);
  });
});

describe("owesReply · an inform that holds a question", () => {
  test("a plain inform is not owed", () => {
    expect(owesReply(msg("inform", "backend", "deploy finished, all green"))).toBe(false);
  });

  test("an inform that asks something is owed", () => {
    expect(owesReply(msg("inform", "backend", "Pushed the fix. Can you check the migration?"))).toBe(true);
  });

  test("an inform from a machine is not owed even if it asks", () => {
    expect(owesReply(msg("inform", "dp-server", "page answered, want to read it?", "svc:dp-server"))).toBe(false);
  });

  test("a question mark inside code, a shell test or a URL is not a question", () => {
    expect(holdsQuestion("ran `rg -n 'a?b'` and it passed")).toBe(false);
    expect(holdsQuestion("see https://example.com/page?x=1 for the log")).toBe(false);
    expect(holdsQuestion("```\nx = a ? b : c\n```\nall done")).toBe(false);
  });

  test("an explicit no-reply-needed wins over a stray question mark", () => {
    expect(holdsQuestion("Why did it fail? Fixed already. No reply needed.")).toBe(false);
    expect(holdsQuestion("FYI only: did you see the log?")).toBe(false);
  });

  test("a question at the end of the body counts", () => {
    expect(holdsQuestion("did you get this?")).toBe(true);
  });
});
