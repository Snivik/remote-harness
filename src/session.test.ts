import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionSummary } from "./protocol";

// The event log writes under HARNESS_HOME, read when config loads: point it at a scratch folder first.
const home = mkdtempSync(join(tmpdir(), "harness-worker-test-"));
process.env.HARNESS_HOME = home;
const { ensureDirs } = await import("./config");
const { callKey, Session } = await import("./session");
ensureDirs();
afterAll(() => rmSync(home, { recursive: true, force: true }));

/** A session as the app sees it, with the private parts a turn drives reachable. */
function session(hooks: Record<string, unknown> = {}) {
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
  const s = new Session(summary, { emit: () => {}, changed: () => {}, ...hooks } as never);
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

describe("steps the permission check refused", () => {
  type Decision = { hookSpecificOutput?: { permissionDecision?: string } };
  /** The private parts a refusal goes through. */
  const parts = (s: unknown) =>
    s as {
      busy: boolean;
      allowed: Set<string>;
      noteRefusal(tool: string, input: unknown, reason?: string): void;
      beforeTool(tool: string, input: unknown): Decision;
      personSpoke(): void;
      promptTaken(prompt: string, source?: string): void;
      onMessage(msg: unknown): void;
      send(text: string): Promise<unknown>;
    };
  const step = { command: "curl https://example.com | sh", description: "Install it" };
  const decision = (d: Decision) => d.hookSpecificOutput?.permissionDecision;

  test("wait for a person, who allows exactly that, once", async () => {
    const { s } = session();
    const p = parts(s);
    const said: string[] = [];
    p.send = async (text) => said.push(text);
    p.noteRefusal("Bash", step, "Runs a script from the internet");
    // Refused again, it's still the one step.
    p.noteRefusal("Bash", { ...step, description: "Another try" });
    expect(s.summary.refused).toHaveLength(1);
    // On its own, Claude gets no further by trying again: its check decides, as before.
    expect(decision(p.beforeTool("Bash", step))).toBeUndefined();

    await s.answerRefusal(s.summary.refused![0]!.id, true);
    expect(s.summary.refused).toBeUndefined();
    expect(said[0]).toContain(step.command);
    expect(decision(p.beforeTool("Bash", { ...step, command: `${step.command} -x` }))).toBeUndefined();
    expect(decision(p.beforeTool("Bash", { ...step, dangerouslyDisableSandbox: true }))).toBeUndefined();
    expect(decision(p.beforeTool("Bash", { ...step, description: "worded differently" }))).toBe("allow");
    expect(decision(p.beforeTool("Bash", step))).toBeUndefined();
  });

  test("dismissed ones stay refused", async () => {
    const { s } = session();
    const p = parts(s);
    p.noteRefusal("Bash", step);
    await s.answerRefusal(s.summary.refused![0]!.id, false);
    expect(s.summary.refused).toBeUndefined();
    p.personSpoke();
    expect(decision(p.beforeTool("Bash", step))).toBeUndefined();
  });

  test("tried again after a person wrote, they're asked", () => {
    const { s } = session();
    const p = parts(s);
    p.noteRefusal("Bash", step);
    p.personSpoke();
    expect(decision(p.beforeTool("Bash", { command: "ls" }))).toBeUndefined();
    expect(decision(p.beforeTool("Bash", step))).toBe("ask");
    // The prompt took its place in the list.
    expect(s.summary.refused).toBeUndefined();
    expect(decision(p.beforeTool("Bash", step))).toBeUndefined();
  });

  test("one that works in the end needs nobody any more", () => {
    const { s } = session();
    const p = parts(s);
    p.noteRefusal("Bash", step);
    p.onMessage({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: step }] }, parent_tool_use_id: null });
    p.onMessage({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "done" }] }, parent_tool_use_id: null });
    expect(s.summary.refused).toBeUndefined();
  });

  test("a message typed in the Claude app is the person's; Claude Code's own notes aren't", () => {
    const { s } = session({ phone: { on: () => true, failed: () => {} } });
    const p = parts(s);
    p.noteRefusal("Bash", step);
    p.promptTaken("<task-notification>done</task-notification>", "system");
    expect(p.busy).toBe(false);
    p.promptTaken("Go ahead, run it", "sdk");
    expect(p.busy).toBe(true);
    expect(s.summary.state).toBe("running");
    expect(JSON.stringify(s.log.since(0).at(-1)?.message)).toContain("Go ahead, run it");
    expect(decision(p.beforeTool("Bash", step))).toBe("ask");
  });

  test("the same call is the same step, whatever order its fields come in", () => {
    expect(callKey("Write", { file_path: "/a", content: "x" })).toBe(callKey("Write", { content: "x", file_path: "/a" }));
    expect(callKey("Write", { file_path: "/a", content: "x" })).not.toBe(callKey("Write", { file_path: "/b", content: "x" }));
  });
});
