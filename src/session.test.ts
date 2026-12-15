import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionSummary } from "@harness/protocol";

// The event log writes under HARNESS_HOME, read when config loads: point it at a scratch folder first.
const home = mkdtempSync(join(tmpdir(), "harness-worker-test-"));
process.env.HARNESS_HOME = home;
const { ensureDirs } = await import("./config");
const { Session } = await import("./session");
ensureDirs();
afterAll(() => rmSync(home, { recursive: true, force: true }));

/** A session as the app sees it, with the private parts a turn drives reachable. */
function session() {
  const now = new Date().toISOString();
  const summary: SessionSummary = {
    id: crypto.randomUUID(),
    workerId: "w",
    project: "p",
    title: "t",
    branch: "b",
    worktreePath: home,
    state: "idle",
    phase: "idle",
    phaseSource: "inferred",
    subagents: [],
    links: [],
    pendingPermissions: 0,
    createdAt: now,
    updatedAt: now,
    lastSeq: 0,
    permissionMode: "acceptEdits",
  };
  const s = new Session(summary, { emit: () => {}, changed: () => {} } as never);
  const inner = s as unknown as {
    busy: boolean;
    askPermission(tool: string, input: Record<string, unknown>, signal: AbortSignal): Promise<{ behavior: string }>;
    onMessage(msg: unknown): void;
  };
  return {
    s,
    /** A turn is under way, as after a message went in. */
    startTurn() {
      inner.busy = true;
      s.update({ state: "running", phase: "working" });
    },
    ask(signal = new AbortController().signal) {
      const answer = inner.askPermission("Bash", { command: "curl -sI https://example.com" }, signal);
      return { answer, requestId: s.pendingPermissions().at(-1)!.requestId };
    },
    endTurn() {
      inner.onMessage({ type: "result", subtype: "success", total_cost_usd: 0 });
    },
  };
}

describe("state after a permission request", () => {
  for (const allow of [true, false]) {
    test(`${allow ? "allowed" : "denied"}: running again, then idle when the turn ends`, async () => {
      const t = session();
      t.startTurn();
      const { answer, requestId } = t.ask();
      expect(t.s.summary).toMatchObject({ state: "requires_action", pendingPermissions: 1 });

      t.s.respond(requestId, allow);
      expect((await answer).behavior).toBe(allow ? "allow" : "deny");
      expect(t.s.summary).toMatchObject({ state: "running", pendingPermissions: 0 });

      t.endTurn();
      expect(t.s.summary).toMatchObject({ state: "idle", pendingPermissions: 0 });
    });
  }

  test("one of two answered: still needs you until the other is", () => {
    const t = session();
    t.startTurn();
    const first = t.ask();
    const second = t.ask();
    t.s.respond(first.requestId, true);
    expect(t.s.summary).toMatchObject({ state: "requires_action", pendingPermissions: 1 });
    t.s.respond(second.requestId, true);
    expect(t.s.summary).toMatchObject({ state: "running", pendingPermissions: 0 });
  });

  test("a request still open when the turn ends keeps it needing you; answering it makes it idle", () => {
    const t = session();
    t.startTurn();
    const { requestId } = t.ask();
    t.endTurn();
    expect(t.s.summary).toMatchObject({ state: "requires_action", pendingPermissions: 1 });
    t.s.respond(requestId, false);
    expect(t.s.summary).toMatchObject({ state: "idle", pendingPermissions: 0 });
  });

  test("an aborted request clears it too", () => {
    const t = session();
    t.startTurn();
    const abort = new AbortController();
    t.ask(abort.signal);
    abort.abort();
    expect(t.s.summary).toMatchObject({ state: "running", pendingPermissions: 0 });
    t.endTurn();
    expect(t.s.summary.state).toBe("idle");
  });
});
