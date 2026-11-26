import { query, type Query, type SDKMessage, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type {
  LinkKind,
  Phase,
  PermissionMode,
  PermissionRequest,
  SessionSummary,
  Ticket,
  WorkerEvent,
} from "@harness/protocol";
import { EventLog } from "./eventlog";
import { prNumber, prUrlIn } from "./github";
import { HARNESS_INSTRUCTIONS, HARNESS_TOOL_NAMES, harnessServer } from "./tools";

/** Minimal async queue used as the session's streaming input. */
class InputQueue implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
  private waiters: ((r: IteratorResult<SDKUserMessage>) => void)[] = [];
  private closed = false;

  push(item: SDKUserMessage) {
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: item, done: false });
    else this.items.push(item);
  }
  close() {
    this.closed = true;
    for (const w of this.waiters.splice(0)) w({ value: undefined, done: true });
  }
  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const item = this.items.shift();
        if (item) return Promise.resolve({ value: item, done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

/** HARNESS_CLAUDE_PATH, else `claude` on PATH or in the native installer's location; else the SDK's bundled copy. */
export const CLAUDE_PATH =
  process.env.HARNESS_CLAUDE_PATH ||
  Bun.which("claude") ||
  [`${process.env.HOME}/.local/bin/claude`, `${process.env.HOME}/.claude/local/claude`].find((p) => Bun.file(p).size > 0) ||
  undefined;

const TICKET_IN_BRANCH = /(?:^|[/_-])([a-z][a-z0-9]{1,9}-\d+)(?=$|[/_-])/i;
const CI_COMMAND = /\bgh\s+(pr\s+checks|run\s+(watch|view|list))\b|\bci\b.*\bstatus\b/;
const REVIEW_COMMAND = /\bgh\s+(pr\s+view\b.*--comments|api\b.*\/(comments|reviews))|greptile|coderabbit/i;
const EDIT_TOOLS = new Set(["Edit", "Write", "NotebookEdit", "MultiEdit"]);

export interface SessionOptions {
  model?: string;
  permissionMode: PermissionMode;
}

type Emit = (event: WorkerEvent) => void;

export class Session {
  readonly log: EventLog;
  private input?: InputQueue;
  private q?: Query;
  private permissions = new Map<string, { request: PermissionRequest; resolve: (allow: boolean, message?: string) => void }>();

  constructor(
    public summary: SessionSummary,
    private opts: SessionOptions,
    private emit: Emit,
    private changed: () => void,
  ) {
    this.log = new EventLog(summary.id);
    if (!summary.ticket) {
      const m = summary.branch.match(TICKET_IN_BRANCH);
      if (m?.[1]) summary.ticket = { id: m[1].toUpperCase() };
    }
  }

  get running() {
    return this.q !== undefined;
  }

  pendingPermissions(): PermissionRequest[] {
    return [...this.permissions.values()].map((p) => p.request);
  }

  /** Send a user message, (re)starting the underlying query if needed. */
  send(text: string) {
    this.record({ type: "user", message: { role: "user", content: text }, harness: true });
    if (!this.q) this.start();
    this.input!.push({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null });
    this.update({ state: "running" });
  }

  async interrupt() {
    await this.q?.interrupt();
  }

  stop() {
    for (const [id, p] of this.permissions) {
      p.resolve(false, "Session stopped");
      this.permissions.delete(id);
    }
    this.input?.close();
    this.q?.close?.();
    this.q = undefined;
    this.input = undefined;
    this.update({ state: "stopped", pendingPermissions: 0 });
  }

  respond(requestId: string, allow: boolean, message?: string) {
    const pending = this.permissions.get(requestId);
    if (!pending) throw new Error(`no pending permission request ${requestId}`);
    pending.resolve(allow, message);
  }

  private start() {
    const isNew = !this.summary.startedOnce;
    this.input = new InputQueue();
    const sink = {
      status: (phase: Phase, statusLine: string) => this.update({ phase, phaseSource: "reported", statusLine }),
      ticket: (ticket: Ticket) => this.update({ ticket: { ...this.summary.ticket, ...ticket } }),
      link: (kind: LinkKind, title: string, url: string) => this.addLink(prUrlIn(url) ? "pr" : kind, title, url),
    };
    this.q = query({
      prompt: this.input,
      options: {
        cwd: this.summary.worktreePath,
        ...(isNew ? { sessionId: this.summary.id } : { resume: this.summary.id }),
        model: this.opts.model,
        permissionMode: this.opts.permissionMode,
        settingSources: ["user", "project", "local"],
        systemPrompt: { type: "preset", preset: "claude_code", append: HARNESS_INSTRUCTIONS },
        mcpServers: { harness: harnessServer(sink) },
        agentProgressSummaries: true,
        canUseTool: async (toolName, input, { signal, title, decisionReason }) =>
          // The harness's own reporting tools never need the user's approval.
          HARNESS_TOOL_NAMES.includes(toolName)
            ? { behavior: "allow", updatedInput: input }
            : this.askPermission(toolName, input, signal, title, decisionReason),
        stderr: (line) => process.stderr.write(`[${this.summary.id.slice(0, 8)}] ${line}`),
        // Use the machine's own Claude Code when it has one (always true on installed workers).
        // 'argv' keeps the SDK compatible with Claude Code versions older than the one it bundles.
        ...(CLAUDE_PATH ? { pathToClaudeCodeExecutable: CLAUDE_PATH, mcpServersDelivery: "argv" as const } : {}),
      },
    });
    this.summary.startedOnce = true;
    void this.pump(this.q);
  }

  private async pump(q: Query) {
    try {
      for await (const msg of q) this.onMessage(msg);
    } catch (err) {
      this.record({ type: "harness.error", error: String(err) });
    } finally {
      if (this.q === q) {
        this.q = undefined;
        this.input = undefined;
        this.update({ state: "stopped" });
      }
    }
  }

  private askPermission(
    toolName: string,
    input: Record<string, unknown>,
    signal: AbortSignal,
    title?: string,
    reason?: string,
  ) {
    const requestId = crypto.randomUUID();
    const request: PermissionRequest = { sessionId: this.summary.id, requestId, toolName, input, title, reason };
    return new Promise<{ behavior: "allow"; updatedInput: Record<string, unknown> } | { behavior: "deny"; message: string }>(
      (resolve) => {
        const finish = (allow: boolean, message?: string) => {
          if (!this.permissions.delete(requestId)) return;
          this.emit({ type: "permission.resolved", sessionId: this.summary.id, requestId, allow });
          this.update({ pendingPermissions: this.permissions.size });
          resolve(allow ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message: message ?? "Denied by the user" });
        };
        this.permissions.set(requestId, { request, resolve: finish });
        signal.addEventListener("abort", () => finish(false, "Request aborted"), { once: true });
        this.emit({ type: "permission.request", request });
        this.update({ pendingPermissions: this.permissions.size, state: "requires_action" });
      },
    );
  }

  private onMessage(msg: SDKMessage) {
    // Partial stream events are not requested; everything else goes into the log for the client.
    this.record(msg);
    if (msg.type === "system") {
      switch (msg.subtype) {
        case "session_state_changed": {
          const patch: Partial<SessionSummary> = { state: msg.state };
          if (msg.state === "idle" && this.summary.phaseSource === "inferred") patch.phase = "idle";
          this.update(patch);
          return;
        }
        case "task_started":
          return this.updateSubagent(msg.task_id, { description: msg.description, status: "running" });
        case "task_progress":
          return this.updateSubagent(msg.task_id, { description: msg.description, summary: msg.summary });
        case "task_updated": {
          const s = msg.patch.status;
          if (!s) return;
          const status = s === "completed" ? "completed" : s === "failed" ? "failed" : s === "killed" ? "stopped" : "running";
          return this.updateSubagent(msg.task_id, { status });
        }
        case "task_notification":
          return this.updateSubagent(msg.task_id, { status: msg.status, summary: msg.summary });
      }
      return;
    }
    if (msg.type === "result") {
      if (this.summary.state === "running") this.update({ state: "idle" });
      return;
    }
    if (msg.type === "assistant" && msg.parent_tool_use_id === null) {
      this.inferPhase(msg);
      for (const block of msg.message.content) {
        if (block.type !== "tool_use" || block.name !== "Bash") continue;
        const cmd = String((block.input as { command?: unknown }).command ?? "");
        if (/\bgh\s+pr\s+create\b/.test(cmd)) this.prCreates.add(block.id);
      }
    }
    if (msg.type === "user") this.pinCreatedPrs(msg);
  }

  /** When Claude opens a PR with `gh pr create`, pin it even if it forgets to call post_link. */
  private prCreates = new Set<string>();
  private pinCreatedPrs(msg: Extract<SDKMessage, { type: "user" }>) {
    const content = msg.message.content;
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (block.type !== "tool_result" || !this.prCreates.delete(block.tool_use_id)) continue;
      const text = typeof block.content === "string" ? block.content : JSON.stringify(block.content ?? "");
      const url = prUrlIn(text);
      if (url && !this.summary.links.some((l) => l.url === url)) {
        this.addLink("pr", `PR #${prNumber(url)}`, url);
      }
    }
  }

  addLink(kind: LinkKind, title: string, url: string) {
    const previous = this.summary.links.find((l) => l.url === url);
    const links = this.summary.links.filter((l) => l.url !== url);
    links.push({ kind, title, url, at: new Date().toISOString(), pr: previous?.pr });
    this.update({ links });
  }

  private inferPhase(msg: Extract<SDKMessage, { type: "assistant" }>) {
    for (const block of msg.message.content) {
      if (block.type !== "tool_use" || block.name.startsWith("mcp__harness__")) continue;
      let phase: Phase | undefined;
      if (EDIT_TOOLS.has(block.name)) phase = "writing_code";
      if (block.name === "Bash") {
        const cmd = String((block.input as { command?: unknown }).command ?? "");
        if (CI_COMMAND.test(cmd)) phase = "waiting_ci";
        else if (REVIEW_COMMAND.test(cmd)) phase = "babysitting_review";
      }
      if (phase && phase !== this.summary.phase) {
        // A reported phase wins for 2 minutes; after that the evidence of what Claude is doing takes over.
        const reportedRecently =
          this.summary.phaseSource === "reported" && Date.now() - Date.parse(this.summary.updatedAt) < 120_000;
        if (!reportedRecently) this.update({ phase, phaseSource: "inferred" });
      }
    }
  }

  private updateSubagent(taskId: string, patch: Partial<SessionSummary["subagents"][number]>) {
    const list = [...this.summary.subagents];
    const i = list.findIndex((s) => s.taskId === taskId);
    const prev = i >= 0 ? list[i]! : { taskId, description: "", status: "running" as const };
    const next = { ...prev, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) };
    if (i >= 0) list[i] = next;
    else list.push(next);
    // Keep running ones plus the last few finished.
    const finished = list.filter((s) => s.status !== "running").slice(-3);
    this.update({ subagents: [...list.filter((s) => s.status === "running"), ...finished] });
  }

  private record(message: unknown) {
    const entry = this.log.append(message);
    this.summary.lastSeq = entry.seq;
    this.emit({ type: "session.message", sessionId: this.summary.id, entry });
  }

  update(patch: Partial<SessionSummary>) {
    this.summary = { ...this.summary, ...patch, updatedAt: new Date().toISOString() };
    this.emit({ type: "session.upsert", session: this.summary });
    this.changed();
  }
}
