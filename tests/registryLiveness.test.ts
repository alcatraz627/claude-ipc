import { describe, test, expect } from "bun:test";
import { MemoryBackend } from "../src/storage/memoryBackend.ts";
import { Registry } from "../src/broker/registry.ts";

/**
 * Liveness must not call a working session dead.
 *
 * Sessions heartbeat on tool calls, so one long turn stops the signal while the
 * process runs. With offlineS at 1800s, any agent thinking for over half an hour
 * decayed to "offline". On 2026-09-04 a fleet sweep read 2 of 6 sessions as live,
 * concluded the fleet had died, and told the owner so. Five were working.
 *
 * The entry already stored a pid that nothing consulted. It does now.
 */
describe("registry liveness", () => {
  const LIVENESS = { idleS: 300, offlineS: 1800 };
  const setup = (now: number) => {
    const backend = new MemoryBackend();
    return new Registry(backend, () => now, LIVENESS);
  };
  const statusOf = (reg: Registry, alias: string): string | undefined =>
    reg.list().find((p) => p.alias === alias)?.status;

  // process.pid is alive by construction. A pid this high is not in use.
  const ALIVE = process.pid;
  const DEAD = 0x7ffffffe;

  test("a working session with a stale heartbeat is idle, not offline", () => {
    const reg = setup(1000);
    reg.register("busy", { sessionId: "s1", cwd: "/tmp", pid: ALIVE });
    // Heartbeat ages past offlineS while the process keeps running.
    const later = setup(1000 + LIVENESS.offlineS + 60);
    later.register("busy", { sessionId: "s1", cwd: "/tmp", pid: ALIVE });
    (later as unknown as { entries: Map<string, { lastSeen: number }> }).entries.get("busy")!.lastSeen = 1000;
    expect(statusOf(later, "busy")).toBe("idle");
  });

  test("a session gets a service's name only by asking for it outright, and never the owner's", () => {
    const reg = setup(1000);
    const row = (alias: string) => reg.list().find((p) => p.alias === alias)!;
    const token = reg.register("bfb", { sessionId: "svc:bfb", cwd: "/svc", service: true }).token!;
    reg.register("bfb", { sessionId: "s1", cwd: "/tmp", pid: ALIVE }, token);
    expect([row("bfb").sessionId, row("bfb").service]).toEqual(["svc:bfb", true]);
    expect(reg.register("bfb", { sessionId: "s1", cwd: "/tmp", pid: ALIVE, takeover: true }, token, token).ok).toBe(true);
    expect([row("bfb").sessionId, row("bfb").service]).toEqual(["s1", undefined]);
    const owner = reg.register("user", { sessionId: "svc:user", cwd: "/", service: true }).token!;
    reg.register("user", { sessionId: "s1", cwd: "/tmp", pid: ALIVE, takeover: true }, owner, owner);
    expect(row("user").sessionId).toBe("svc:user");
  });

  test("an ancient row is offline even when its pid is alive", () => {
    // A pid outlives its owner by reuse, so the process floor is bounded. One
    // roster pid came back as an Apple system process within a day; past the
    // grace window an alive pid is likelier to be a stranger than the session.
    const veryOld = 1000 + 48 * 3600;
    const reg = setup(veryOld);
    reg.register("ancient", { sessionId: "s7", cwd: "/tmp", pid: ALIVE });
    (reg as unknown as { entries: Map<string, { lastSeen: number }> }).entries.get("ancient")!.lastSeen = 1000;
    expect(statusOf(reg, "ancient")).toBe("offline");
  });

  test("a genuinely dead session with the same stale heartbeat is offline", () => {
    const reg = setup(1000 + LIVENESS.offlineS + 60);
    reg.register("gone", { sessionId: "s2", cwd: "/tmp", pid: DEAD });
    (reg as unknown as { entries: Map<string, { lastSeen: number }> }).entries.get("gone")!.lastSeen = 1000;
    expect(statusOf(reg, "gone")).toBe("offline");
  });


  test("a fresh heartbeat from a running process is live", () => {
    const reg = setup(1000);
    reg.register("working", { sessionId: "s4", cwd: "/tmp", pid: ALIVE });
    expect(statusOf(reg, "working")).toBe("live");
  });

  test("no pid recorded keeps the old heartbeat-only behaviour", () => {
    const reg = setup(1000 + LIVENESS.offlineS + 60);
    reg.register("nopid", { sessionId: "s5", cwd: "/tmp", pid: null });
    (reg as unknown as { entries: Map<string, { lastSeen: number }> }).entries.get("nopid")!.lastSeen = 1000;
    expect(statusOf(reg, "nopid")).toBe("offline");
  });

  test("an explicit leave still sticks regardless of the process", () => {
    const reg = setup(1000);
    reg.register("polite", { sessionId: "s6", cwd: "/tmp", pid: ALIVE });
    reg.leave("polite");
    expect(statusOf(reg, "polite")).toBe("offline");
  });
});
