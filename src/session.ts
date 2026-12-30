import {
  query,
  type HookInput,
  type McpSdkServerConfigWithInstance,
  type Query,
  type SDKControlGetUsageResponse,
  type SDKMessage,
  type SDKRateLimitInfo,
  type SDKUserMessage,
  type Settings,
  type SettingSource,
  type SlashCommand,
} from "@anthropic-ai/claude-agent-sdk";
import { createHash } from "node:crypto";
import type {
  Attachment,
  CommandInfo,
  EffortLevel,
  Link,
  LinkColour,
  LinkIcon,
  LinkKind,
  ModelOption,
  Phase,
  PermissionMode,
  PermissionRequest,
  Refusal,
  Sender,
  SessionSummary,
  Ticket,
  WorkerEvent,
} from "./protocol";
import { chatInstructions, fromSender } from "./mcp";
import type { McpHttpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import { EventLog, worthLogging } from "./eventlog";
import { prNumber, prUrlIn, stackSummary } from "./github";
import { RETRO_TOOL_NAMES } from "./retro";
import { HARNESS_TOOL_NAMES, harnessServer, sessionInstructions, type NewLink } from "./tools";
import { currentBranch } from "./git";
import { startClaude } from "./processes";
import { isRepo } from "./scan";
import { toCommands } from "./usage";
import { attachmentBlocks, type ContentBlock } from "./attachments";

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
export const claudePath = (): string | undefined =>
  process.env.HARNESS_CLAUDE_PATH ||
  Bun.which("claude") ||
  [`${process.env.HOME}/.local/bin/claude`, `${process.env.HOME}/.claude/local/claude`].find((p) => Bun.file(p).size > 0) ||
  undefined;

const modelOption = (m: Awaited<ReturnType<Query["supportedModels"]>>[number]): ModelOption => ({
  value: m.value,
  displayName: m.displayName,
  description: m.description,
  efforts: m.supportsEffort ? m.supportedEffortLevels : undefined,
});

/**
 * Start Claude Code without a session to ask it something its handshake knows (models, commands, plan usage),
 * then close it. No prompt is sent.
 */
export async function handshake<T>(cwd: string, settingSources: SettingSource[], ask: (q: Query) => Promise<T>, timeoutMs = 30_000): Promise<T> {
  const input = new InputQueue();
  const claude = claudePath();
  const q = query({
    prompt: input,
    options: {
      cwd,
      settingSources,
      stderr: () => {},
      ...(claude ? { pathToClaudeCodeExecutable: claude } : {}),
    },
  });
  const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timed out")), timeoutMs));
  try {
    return await Promise.race([ask(q), timeout]);
  } finally {
    input.close();
    q.close?.();
  }
}

/** Which models this machine's Claude Code offers (what its /model picker lists). */
export async function listModels(): Promise<ModelOption[]> {
  return (await handshake(process.env.HOME ?? "/", ["user"], (q) => q.supportedModels())).map(modelOption);
}

/** The slash commands Claude Code offers in a project (its own and skills), without a session. */
export async function projectCommands(repoPath: string): Promise<CommandInfo[]> {
  const [commands, skills] = await handshake(repoPath, ["user", "project", "local"], (q) => Promise.all([q.supportedCommands(), q.reloadSkills()]));
  return toCommands(commands, new Set(skills.skills.map((k) => k.name)));
}

/** This machine's Claude plan usage (Claude Code's /usage data), without a session. */
export const machineUsage = () =>
  handshake(process.env.HOME ?? "/", ["user"], (q) => q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }), 20_000);

const TICKET_IN_BRANCH = /(?:^|[/_-])([a-z][a-z0-9]{1,9}-\d+)(?=$|[/_-])/i;
const LINEAR_URL = /https?:\/\/linear\.app\/([\w-]+)\/issue\/([a-z][a-z0-9]{1,9}-\d+)/i;
const TICKET_ID = /\b([A-Z][A-Z0-9]{1,9}-\d+)\b/;
/** Things shaped like ticket ids that aren't. */
const NOT_TICKETS = /^(UTF|ISO|SHA|RFC|CVE|HTTP|TLS|AES|RSA|GPT|ES|PEP|IPV|X)-/;
const CI_COMMAND = /\bgh\s+(pr\s+checks|run\s+(watch|view|list))\b|\bci\b.*\bstatus\b/;
const REVIEW_COMMAND = /\bgh\s+(pr\s+view\b.*--comments|api\b.*\/(comments|reviews))|greptile|coderabbit/i;
const EDIT_TOOLS = new Set(["Edit", "Write", "NotebookEdit", "MultiEdit"]);

type Emit = (event: WorkerEvent) => void;

const firstLine = (text: string | undefined) => text?.split("\n")[0]?.trim().slice(0, 160) ?? "";

/** Refused steps kept for a person to look at. */
const REFUSED_MAX = 5;

/** Whether two calls do the same thing: for a command, what it runs (Claude words its description anew each time). */
export function callKey(tool: string, input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  const what = tool === "Bash" ? { command: i.command, unsandboxed: i.dangerouslyDisableSandbox === true } : i;
  const sorted = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, sorted(x)])) : v;
  return createHash("sha256").update(`${tool}\0${JSON.stringify(sorted(what))}`).digest("hex");
}

/** Its commands and agents once its Claude Code is gone: none of them runs any more. */
export const endedSubagents = (list: SessionSummary["subagents"]) => list.map((s) => (s.status === "running" ? { ...s, status: "stopped" as const } : s));

/** An input as the app gets it with every change of the chat: very long texts (a file being written) are cut, and say so. */
const brief = (v: unknown): unknown =>
  typeof v === "string" ? (v.length > 8000 ? `${v.slice(0, 8000)}… (${v.length - 8000} more characters)` : v) : Array.isArray(v) ? v.slice(0, 50).map(brief) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, brief(x)])) : v;

export interface SessionHooks {
  emit: Emit;
  /** The summary changed: save it. */
  changed: () => void;
  /** Claude Code said which models it offers. */
  models?: (models: ModelOption[]) => void;
  /** The developer's instructions and the project's memory, for the system prompt (read at each start). */
  memoryPrompt?: () => string;
  remember?: (note: string, everywhere: boolean) => void;
  rewriteMemory?: (memory: string) => void;
  /** For a retro chat: its instructions and its tools, instead of the usual ones. */
  retro?: { brief(): string; server(): McpSdkServerConfigWithInstance };
  /** The project's Linear workspace, so bare ticket ids can link; `learn` records one seen in a link. */
  linear?: { workspace(): string | undefined; learn(workspace: string): void };
  /** Claude Code said how full a plan rate-limit window is (the login's, shared by every session). */
  rateLimit?: (info: SDKRateLimitInfo) => void;
  /** The MCP servers this chat reaches the other chats through, one per machine. */
  mcp?: (chat: { id: string; title: string; project: string }) => { servers: Record<string, McpHttpServerConfig>; machines: { server: string; name: string; here: boolean }[] };
  /** Answer message `id` from a key (the `reply` tool); an error when it wasn't to this chat. */
  reply?: (chat: string, id: string, message: string) => string | undefined;
  /** The turn that key message `replyId` started is over: Claude's last words, or what went wrong. */
  turnEnded?: (replyId: string, end: { text: string; failed: boolean }) => void;
  /** For the machine's manager: what it's told on top of the usual, its own tools, and what it may do unasked. */
  manager?: { brief(): string; server(): McpSdkServerConfigWithInstance; allowed: string[]; settings(): Settings };
  /** Whether running chats are in the Claude app too; `failed` hears why one couldn't be, or that it could. */
  phone?: { on(): boolean; failed(why: string | undefined): void };
}

export class Session {
  readonly log: EventLog;
  private input?: InputQueue;
  private q?: Query;
  /** A turn is in progress: from a message going in until its result comes back. Messages sent meanwhile queue. */
  private busy = false;
  /** The message from a key that started the current turn. */
  private answering?: string;
  /** Who wrote the message that started the current turn, and whether it's one that goes on after a restart. */
  private turn?: { from?: Sender; revived: boolean };
  /** When anything last came from Claude, or went to it. */
  private heard = Date.now();
  /** Its Claude Code's process, while it runs. */
  pid?: number;
  /** Not to be started or written to right now: a Claude Code in someone's terminal has the conversation (`lend`), or it's being restarted. Messages wait. */
  private away?: "terminal" | "restarting";
  /** Refused steps by what they do, and the ones a person has allowed since: each once. */
  private refusals = new Map<string, string>();
  private allowed = new Set<string>();
  /** Refused steps a person has written since: tried again, they're asked about rather than refused once more. */
  private askAgain = new Set<string>();
  /** What went to Claude and hasn't come up as a prompt yet: any other prompt was written elsewhere. */
  private sent: string[] = [];
  /** The phase before the current turn, to tell a turn that wrapped up finished work (merged, cleanup) from any other. */
  private phaseBeforeTurn?: Phase;
  private permissions = new Map<string, { request: PermissionRequest; resolve: (allow: boolean, message?: string, answers?: Record<string, string>) => void }>();
  private emit: Emit;
  private changed: () => void;
  /** The slash commands Claude Code offers here, as it last said (at start, and when skills change). */
  private commands?: SlashCommand[];
  /** Which of them are skills, and which only work in a terminal: from Claude's init message. */
  private skillNames = new Set<string>();
  private terminalOnly = new Set<string>();

  /** `summary.permissionMode` must be set: the project's mode, or the one chosen for this session. */
  constructor(
    public summary: SessionSummary,
    private hooks: SessionHooks,
  ) {
    this.emit = hooks.emit;
    this.changed = hooks.changed;
    this.log = new EventLog(summary.id);
    for (const r of summary.refused ?? []) this.refusals.set(callKey(r.toolName, r.input), r.id);
    if (!summary.ticket) {
      const m = summary.branch.match(TICKET_IN_BRANCH);
      if (m?.[1]) summary.ticket = { id: m[1].toUpperCase() };
    }
    const ws = hooks.linear?.workspace();
    if (summary.ticket && !summary.ticket.url && ws) summary.ticket.url = `https://linear.app/${ws}/issue/${summary.ticket.id}`;
  }

  /**
   * Pick up the ticket without waiting for Claude to report it: from a Linear link (which also teaches the
   * project its workspace) or, with `bareIds`, an id like ENG-7296 in a PR title. Claude's report still wins.
   */
  noticeTicket(text: string, bareIds: boolean) {
    const current = this.summary.ticket;
    const link = text.match(LINEAR_URL);
    if (link) {
      const [, workspace, raw] = link;
      const id = raw!.toUpperCase();
      this.hooks.linear?.learn(workspace!);
      if (!current || current.id === id) {
        this.update({ ticket: { ...current, id, url: current?.url ?? `https://linear.app/${workspace}/issue/${id}` } });
      }
    } else if (bareIds && !current) {
      const id = text.match(TICKET_ID)?.[1];
      if (id && !NOT_TICKETS.test(id)) this.update({ ticket: { id } });
    }
    const t = this.summary.ticket;
    const ws = this.hooks.linear?.workspace();
    if (t && !t.url && ws) this.update({ ticket: { ...t, url: `https://linear.app/${ws}/issue/${t.id}` } });
  }

  get running() {
    return this.q !== undefined;
  }

  /** What the watcher goes by (watcher.ts). */
  vitals() {
    return {
      running: this.running,
      busy: this.busy,
      waiting: this.permissions.size > 0 || this.away !== undefined,
      heard: this.heard,
      check: async () => void (await this.q?.mcpServerStatus()),
    };
  }

  /** Claude is up with nothing to do: no turn, nothing left running or asked. Its memory can go; the chat resumes. */
  idleSince(): number | undefined {
    const free = this.running && !this.busy && !this.away && !this.permissions.size && !this.summary.queued?.length && !this.summary.manager;
    return free && !this.summary.subagents.some((a) => a.status === "running") ? this.heard : undefined;
  }

  /** Say something in the chat that's from the harness. */
  note(text: string) {
    this.record({ type: "harness.note", text });
  }

  pendingPermissions(): PermissionRequest[] {
    return [...this.permissions.values()].map((p) => p.request);
  }

  /**
   * Send a user message. While a turn is in progress it waits in the queue (`now` stops the turn instead and
   * sends it next). Returns the queued message's id, or undefined when it went straight in.
   */
  async send(text: string, now = false, prompt?: string, attachments: Attachment[] = [], from?: Sender): Promise<string | undefined> {
    // Claude gets another chat's (or a key's) message with who sent it and how to answer; the transcript shows the text.
    if (from && !prompt) prompt = fromSender(from, text, !!this.summary.manager);
    if (!this.busy && !this.away) {
      this.dispatch(text, prompt, attachments, from);
      return undefined;
    }
    const message = {
      id: crypto.randomUUID(),
      text,
      prompt,
      ...(from ? { from } : {}),
      at: new Date().toISOString(),
      ...(attachments.length ? { attachments: attachments.map(({ name, mediaType }) => ({ name, mediaType })) } : {}),
    };
    // The files wait here, not in the summary the app gets with every change.
    if (attachments.length) this.queuedFiles.set(message.id, attachments);
    const queued = this.summary.queued ?? [];
    this.update({ queued: now ? [message, ...queued] : [...queued, message] });
    if (now) await this.interrupt();
    return message.id;
  }

  /** Stop the current turn and send this queued message next. */
  async sendNow(messageId: string) {
    const queued = this.summary.queued ?? [];
    const message = queued.find((m) => m.id === messageId);
    if (!message) throw new Error("That message isn't queued any more");
    this.update({ queued: [message, ...queued.filter((m) => m.id !== messageId)] });
    if (this.busy) await this.interrupt();
    else if (!this.away) this.sendNext();
  }

  unqueue(messageId: string) {
    this.queuedFiles.delete(messageId);
    this.update({ queued: (this.summary.queued ?? []).filter((m) => m.id !== messageId) });
  }

  /** Files of queued messages, by message id. */
  private queuedFiles = new Map<string, Attachment[]>();

  /**
   * The message goes in now: (re)start Claude if needed, and flip the status to working. Attachments go in as
   * content blocks before the text; the transcript records images in full and other files by name.
   */
  private dispatch(text: string, prompt = text, attachments: Attachment[] = [], from?: Sender, revived = false) {
    const files = attachments.length ? attachmentBlocks(this.summary.id, attachments) : undefined;
    const shown: string | ContentBlock[] = files ? [...files.shown, { type: "text", text }] : text;
    const sent: string | ContentBlock[] = files ? [...files.sent, { type: "text", text: prompt || "(See the attached files.)" }] : prompt;
    this.record({ type: "user", message: { role: "user", content: shown }, harness: true, ...(from ? { from } : {}) });
    // A ticket another chat mentions is theirs, not this chat's.
    if (!from) this.noticeTicket(text, true);
    if (!from && !revived) this.personSpoke();
    if (!this.q) this.start();
    // From here on there's a conversation on disk to come back to.
    this.summary.startedOnce = true;
    this.heard = Date.now();
    this.turn = { from, revived };
    this.sent.push(typeof sent === "string" ? sent : prompt || "(See the attached files.)");
    this.input!.push({ type: "user", message: { role: "user", content: sent as SDKUserMessage["message"]["content"] }, parent_tool_use_id: null });
    if (this.summary.phase !== "working") this.phaseBeforeTurn = this.summary.phase;
    this.busy = true;
    this.answering = from?.replyId;
    // Whatever Claude last reported (blocked on a question, idle, done) no longer holds once you've answered.
    this.update({ state: "running", phase: "working", phaseSource: "inferred", statusLine: undefined });
  }

  /** A tool is about to run. A step that was refused runs once when a person allowed it, and asks them after they wrote. */
  private beforeTool(tool: string, input: unknown) {
    const key = callKey(tool, input);
    const decide = (permissionDecision: "allow" | "ask", permissionDecisionReason: string) => ({ hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision, permissionDecisionReason } });
    if (this.allowed.delete(key)) return decide("allow", "The owner allowed this step");
    const refusal = this.refusals.get(key);
    if (!this.askAgain.delete(key) || !refusal) return {};
    this.dropRefusal(refusal); // the prompt takes its place
    return decide("ask", "Claude's permission check refused this before you wrote");
  }

  /** A person wrote: if it's about a step that was refused, trying it again asks them, instead of being refused again. */
  private personSpoke() {
    for (const key of this.refusals.keys()) this.askAgain.add(key);
  }

  /** A prompt Claude Code is about to take: one that didn't go through here was typed in the Claude app. */
  private promptTaken(prompt: string, source?: string) {
    const i = this.sent.findIndex((s) => s.trim() === prompt.trim() || prompt.includes(s.trim()));
    if (i >= 0) return void this.sent.splice(i, 1);
    // Claude Code's own: a background task reporting back, a timer.
    if (!this.hooks.phone?.on() || (source && source !== "user" && source !== "sdk") || /^\s*<(task|system)-/.test(prompt)) return;
    this.record({ type: "user", message: { role: "user", content: prompt }, harness: true });
    this.noticeTicket(prompt, true);
    this.personSpoke();
    this.heard = Date.now();
    this.summary.startedOnce = true;
    if (!this.busy) this.turn = { revived: false };
    this.busy = true;
    if (this.summary.phase !== "working") this.phaseBeforeTurn = this.summary.phase;
    this.update({ state: "running", phase: "working", phaseSource: "inferred", statusLine: undefined });
  }

  /** Put the running chat in the Claude app and on claude.ai/code, or take it out (Claude Code's Remote Control). */
  async setPhone(on: boolean) {
    const q = this.q as (Query & { enableRemoteControl?(on: boolean, name?: string): Promise<{ session_url?: string } | undefined> }) | undefined;
    if (!q) return;
    try {
      // Not in the SDK's types, but what the editors and the desktop app use.
      if (!q.enableRemoteControl) throw new Error("This version of the harness's Claude library can't do that");
      const answer = await q.enableRemoteControl(on, this.summary.title);
      if (this.q !== q) return;
      this.update({ phoneUrl: on ? answer?.session_url : undefined });
      if (on) this.hooks.phone?.failed(undefined);
    } catch (e) {
      if (this.q === q && on) this.hooks.phone?.failed(String((e as Error).message ?? e));
    }
  }

  /** The work is finished: every PR merged, or the turn started from finished work (needs cleanup, done). */
  private finished(): boolean {
    const prs = this.summary.links.filter((l) => l.pr).map((l) => l.pr!);
    if (prs.length && prs.every((p) => p.state === "merged")) return true;
    return this.phaseBeforeTurn === "needs_cleanup" || this.phaseBeforeTurn === "done";
  }

  /** Tell whoever's message started the turn that it's over. */
  private endTurn(text: string, failed: boolean) {
    const id = this.answering;
    this.answering = undefined;
    if (id) this.hooks.turnEnded?.(id, { text: text.trim(), failed });
  }

  /** The turn ended: send the next queued message, if any. */
  private sendNext() {
    const [next, ...rest] = this.summary.queued ?? [];
    if (!next) return;
    this.update({ queued: rest });
    const files = this.queuedFiles.get(next.id) ?? [];
    this.queuedFiles.delete(next.id);
    this.dispatch(next.text, next.prompt, files, next.from);
  }

  async interrupt() {
    await this.q?.interrupt();
  }

  /** Change the permission mode, model or effort; applies at once to a running Claude, else from its next start. */
  async configure(change: { permissionMode?: PermissionMode; model?: string; effort?: EffortLevel | "" }) {
    const patch: Partial<SessionSummary> = {};
    if (change.permissionMode) {
      const answer = await this.q?.setPermissionMode(change.permissionMode);
      patch.permissionMode = answer?.mode ?? change.permissionMode;
    }
    if (change.model !== undefined) {
      await this.q?.setModel(change.model || undefined);
      patch.model = change.model || undefined;
    }
    if (change.effort !== undefined) {
      await this.q?.applyFlagSettings({ effortLevel: change.effort || null });
      patch.effort = change.effort || undefined;
    }
    this.update(patch);
    if (this.q) void this.refreshContext(this.q); // a different model can have a different window
  }

  /** Start its Claude Code without a message: it's there, and costs nothing, until someone writes. */
  wake() {
    if (this.q || this.away) return;
    this.start();
    this.update({ state: "idle" });
  }

  /**
   * Its Claude Code stopped answering: start another on the same conversation, once `cleared` has ended what's left
   * of this one. What it was in the middle of goes on, once; if that hangs again, whoever asked hears that it failed.
   */
  async revive(note: string, cleared: () => Promise<void>) {
    const turn = this.busy ? this.turn : undefined;
    const again = turn && !turn.revived;
    if (again) this.answering = undefined;
    this.away = "restarting";
    this.stop(note);
    try {
      await cleared();
    } finally {
      this.away = undefined;
    }
    this.record({ type: "harness.note", text: note });
    if (!again) {
      this.wake();
      return this.sendNext();
    }
    const id = turn.from?.replyId;
    this.dispatch(
      "(Restarted: carrying on with what it was doing.)",
      `You stopped responding in the middle of a turn, so this machine's watcher restarted you. This note is from it, not from a person. Look at how things stand before you go on: the last command may have finished, stopped halfway or hung. Then finish what you were asked, in another way if the last step is what hung${id ? `, and answer with the harness \`reply\` tool (id "${id}")` : ""}.`,
      [],
      turn.from,
      true,
    );
  }

  /**
   * Hand the conversation to a Claude Code in someone's terminal, process `pid`: two at once would lose each other's
   * messages. What's sent meanwhile waits; when that process ends the chat is back, and carries on with it.
   */
  lend(pid: number) {
    if (this.away) throw new Error(this.away === "terminal" ? "It's open in a terminal already" : "It's being restarted: try again in a moment");
    if (!this.summary.startedOnce) throw new Error("Nothing has been said in it yet");
    this.stop("The owner opened the chat in a terminal.");
    this.away = "terminal";
    this.update({ statusLine: "Open in a terminal on the machine" });
    const timer = setInterval(() => {
      try {
        process.kill(pid, 0);
        return;
      } catch {
        clearInterval(timer);
      }
      this.away = undefined;
      this.record({ type: "harness.note", text: "This chat was open in a terminal: what was said there isn't shown here, but Claude remembers it." });
      this.update({ statusLine: undefined });
      this.sendNext();
    }, 1000);
  }

  /** A person's answer to a refused step: allow it once, exactly as it was, and tell Claude to do it now. */
  async answerRefusal(id: string, allow: boolean) {
    const refused = this.summary.refused?.find((r) => r.id === id);
    if (!refused) throw new Error("That step isn't waiting any more");
    const key = [...this.refusals].find(([, r]) => r === id)?.[0] ?? callKey(refused.toolName, refused.input);
    this.dropRefusal(id);
    if (!allow) return;
    this.allowed.add(key);
    const command = refused.input.command;
    // Said in the person's own words, naming the very step: the permission check takes that as their approval too.
    const step = refused.toolName === "Bash" && typeof command === "string" ? `run this command:\n\`\`\`\n${command}\n\`\`\`` : `use ${refused.toolName} with:\n\`\`\`\n${JSON.stringify(refused.input, null, 2)}\n\`\`\``;
    await this.send(`I allow the step that was refused. Go ahead and ${step}\nExactly as it was, and this once.`);
  }

  private dropRefusal(id: string) {
    for (const [key, r] of this.refusals) if (r === id) this.refusals.delete(key);
    const refused = (this.summary.refused ?? []).filter((r) => r.id !== id);
    this.update({ refused: refused.length ? refused : undefined });
  }

  /** Auto mode's check refused a step: keep it, for a person to allow. */
  private noteRefusal(tool: string, input: unknown, reason: string | undefined) {
    const key = callKey(tool, input);
    const known = this.refusals.get(key);
    const refusal: Refusal = { id: crypto.randomUUID().slice(0, 8), at: new Date().toISOString(), toolName: tool, input: brief(input ?? {}) as Record<string, unknown>, ...(reason ? { reason: reason.slice(0, 1000) } : {}) };
    this.refusals.set(key, refusal.id);
    const refused = [...(this.summary.refused ?? []).filter((r) => r.id !== known), refusal].slice(-REFUSED_MAX);
    this.update({ refused });
  }

  /** End the chat's Claude Code; `why` is what someone waiting for its answer hears. */
  stop(why = "The chat was stopped.") {
    for (const [id, p] of this.permissions) {
      p.resolve(false, "Session stopped");
      this.permissions.delete(id);
    }
    this.input?.close();
    this.q?.close?.();
    this.q = undefined;
    this.input = undefined;
    this.busy = false;
    this.pid = undefined;
    this.endTurn(why, true);
    this.update({ state: "stopped", pendingPermissions: 0, ...this.ended(), ...(this.summary.phase === "working" ? { phase: "idle" as const } : {}) });
  }

  /** What goes with its Claude Code: the commands and agents it had running, and its place in the Claude app. */
  private ended(): Partial<SessionSummary> {
    this.sent = [];
    return { phoneUrl: undefined, subagents: endedSubagents(this.summary.subagents) };
  }

  respond(requestId: string, allow: boolean, message?: string, answers?: Record<string, string>) {
    const pending = this.permissions.get(requestId);
    if (!pending) throw new Error(`no pending permission request ${requestId}`);
    pending.resolve(allow, message, answers);
  }

  private start() {
    if (this.away === "terminal") throw new Error("It's open in a terminal on the machine");
    const isNew = !this.summary.startedOnce;
    this.input = new InputQueue();
    const sink = {
      // "Idle" once the work is merged means it's finished.
      status: (phase: Phase, statusLine: string) =>
        this.update({ phase: phase === "idle" && this.finished() ? "done" : phase, phaseSource: "reported", statusLine }),
      ticket: (ticket: Ticket) => this.update({ ticket: { ...this.summary.ticket, ...ticket } }),
      link: ({ kind, title, url, ...extra }: NewLink) => this.addLink(prUrlIn(url) && kind !== "stack" ? "pr" : kind, title, url, extra),
      unlink: (url: string) => this.removeLink(url),
      links: () => this.summary.links.map((l) => ({ title: l.title, url: l.url })),
      remember: (note: string, everywhere: boolean) => this.hooks.remember?.(note, everywhere),
      rewriteMemory: (memory: string) => this.hooks.rewriteMemory?.(memory),
      reply: (id: string, message: string) => (this.hooks.reply ? this.hooks.reply(this.summary.id, id, message) : "Replies aren't available here."),
    };
    const retro = this.hooks.retro;
    const memory = this.hooks.memoryPrompt?.() ?? "";
    const mcp = retro ? undefined : this.hooks.mcp?.({ id: this.summary.id, title: this.summary.title, project: this.summary.project });
    const manager = this.hooks.manager;
    const own = [manager ? manager.brief() : "", sessionInstructions(!!this.summary.inProjectFolder, isRepo(this.summary.worktreePath)), mcp ? chatInstructions(mcp.machines, !!manager) : ""]
      .filter(Boolean)
      .join("\n\n");
    const append = retro ? retro.brief() : memory ? `${own}\n\n${memory}` : own;
    // The harness's own tools, and every tool of the machines' MCP servers (by server name).
    const ownTools = retro ? RETRO_TOOL_NAMES : [...HARNESS_TOOL_NAMES, ...Object.keys(mcp?.servers ?? {}).map((s) => `mcp__${s}`)];
    // `mcp__<server>` stands for every tool of that server.
    const isOwn = (name: string) => ownTools.some((t) => name === t || name.startsWith(`${t}__`));
    // Claude Code doesn't say which effort a turn runs at, except to hooks: note it from them.
    const noteEffort = async (input: HookInput) => {
      const level = (input as { effort?: { level?: string } }).effort?.level as EffortLevel | undefined;
      if (level && !(input as { agent_id?: string }).agent_id && level !== this.summary.activeEffort) this.update({ activeEffort: level });
      return {};
    };
    const beforeTool = async (input: HookInput) => (input.hook_event_name === "PreToolUse" ? this.beforeTool(input.tool_name, input.tool_input) : {});
    const promptTaken = async (input: HookInput) => {
      if (input.hook_event_name === "UserPromptSubmit" && !(input as { agent_id?: string }).agent_id) this.promptTaken(input.prompt, input.source);
      return {};
    };
    const refused = async (input: HookInput) => {
      if (input.hook_event_name === "PermissionDenied") this.noteRefusal(input.tool_name, input.tool_input, input.reason);
      return {};
    };
    const claude = claudePath();
    this.heard = Date.now();
    this.q = query({
      prompt: this.input,
      options: {
        cwd: this.summary.worktreePath,
        ...(isNew ? { sessionId: this.summary.id } : { resume: this.summary.id }),
        model: this.summary.model,
        ...(this.summary.effort ? { effort: this.summary.effort } : {}),
        permissionMode: this.summary.permissionMode ?? "default",
        // Pre-approved, so modes that never ask ("don't ask") don't refuse the harness's own tools.
        allowedTools: [...ownTools, ...(manager?.allowed ?? [])],
        ...(manager ? { settings: manager.settings() } : {}),
        settingSources: ["user", "project", "local"],
        systemPrompt: { type: "preset", preset: "claude_code", append },
        mcpServers: retro ? { retro: retro.server() } : { harness: harnessServer(sink), ...(manager ? { machine: manager.server() } : {}), ...mcp?.servers },
        agentProgressSummaries: true,
        hooks: { PreToolUse: [{ hooks: [noteEffort, beforeTool] }], PermissionDenied: [{ hooks: [refused] }], UserPromptSubmit: [{ hooks: [promptTaken] }], Stop: [{ hooks: [noteEffort] }] },
        canUseTool: async (toolName, input, { signal, title, decisionReason }) =>
          // The harness's own tools never need the user's approval.
          isOwn(toolName)
            ? { behavior: "allow", updatedInput: input }
            : this.askPermission(toolName, input, signal, title, decisionReason),
        spawnClaudeCodeProcess: (options) => {
          const child = startClaude(options, this.summary.id, !!manager);
          this.pid = child.pid;
          return child;
        },
        // Use the machine's own Claude Code when it has one (always true on installed workers).
        // 'argv' keeps the SDK compatible with Claude Code versions older than the one it bundles.
        ...(claude ? { pathToClaudeCodeExecutable: claude, mcpServersDelivery: "argv" as const } : {}),
      },
    });
    void this.pump(this.q);
    const q = this.q;
    if (this.hooks.phone?.on()) void this.setPhone(true);
    void q
      .supportedModels()
      .then((models) => this.hooks.models?.(models.map(modelOption)))
      .catch(() => {});
    void q
      .supportedCommands()
      .then((commands) => (this.commands = commands))
      .catch(() => {});
  }

  /**
   * The slash commands Claude Code offers in this session. Without a running Claude, ask one started in the
   * worktree (so the project's own skills count) and keep the answer.
   */
  async commandList(): Promise<CommandInfo[]> {
    if (!this.commands || !this.skillNames.size) {
      if (this.q) {
        this.commands = await this.q.supportedCommands();
      } else {
        // reloadSkills is harmless here: this Claude Code exists only to answer.
        const [commands, skills] = await handshake(this.summary.worktreePath, ["user", "project", "local"], (h) =>
          Promise.all([h.supportedCommands(), h.reloadSkills()]),
        );
        this.commands = commands;
        this.skillNames = new Set(skills.skills.map((k) => k.name));
      }
    }
    return toCommands(this.commands, this.skillNames, this.terminalOnly);
  }

  /** Claude Code's /usage data from this session's running Claude, if there is one. */
  async planUsage(): Promise<SDKControlGetUsageResponse | undefined> {
    return this.q?.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true });
  }

  /** Ask Claude Code how full the context window is (what /context shows). */
  private async refreshContext(q: Query) {
    try {
      const usage = await q.getContextUsage({ detail: "summary" });
      if (usage.maxTokens > 0) this.update({ context: { used: usage.totalTokens, max: usage.maxTokens } });
    } catch {
      // older Claude Code, or the session ended meanwhile
    }
  }

  private async pump(q: Query) {
    let error = "Claude stopped before finishing.";
    try {
      for await (const msg of q) this.onMessage(msg);
    } catch (err) {
      error = String((err as Error).message ?? err);
      this.record({ type: "harness.error", error: String(err) });
    } finally {
      if (this.q === q) {
        this.q = undefined;
        this.input = undefined;
        this.busy = false;
        this.pid = undefined;
        this.endTurn(error, true);
        this.update({ state: "stopped", ...this.ended(), ...(this.summary.phase === "working" ? { phase: "idle" as const } : {}) });
        this.sendNext();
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
        const finish = (allow: boolean, message?: string, answers?: Record<string, string>) => {
          if (!this.permissions.delete(requestId)) return;
          this.emit({ type: "permission.resolved", sessionId: this.summary.id, requestId, allow });
          const patch: Partial<SessionSummary> = { pendingPermissions: this.permissions.size };
          // Nothing left to answer: the turn carries on (or, if it already ended, the chat is idle).
          if (!this.permissions.size && this.summary.state === "requires_action") patch.state = this.busy ? "running" : "idle";
          this.update(patch);
          // AskUserQuestion reads the user's answers from its input.
          const updatedInput = answers ? { ...input, answers } : input;
          resolve(allow ? { behavior: "allow", updatedInput } : { behavior: "deny", message: message ?? "Denied by the user" });
        };
        this.permissions.set(requestId, { request, resolve: finish });
        signal.addEventListener("abort", () => finish(false, "Request aborted"), { once: true });
        this.emit({ type: "permission.request", request });
        this.update({ pendingPermissions: this.permissions.size, state: "requires_action" });
      },
    );
  }

  private onMessage(msg: SDKMessage) {
    this.heard = Date.now();
    // Partial stream events are not requested; everything else the client draws goes into the log.
    if (worthLogging(msg)) this.record(msg);
    if (msg.type === "system") {
      switch (msg.subtype) {
        case "init":
          this.skillNames = new Set(msg.skills);
          this.terminalOnly = new Set(msg.terminal_slash_commands ?? []);
          this.update({
            activeModel: msg.model,
            permissionMode: msg.permissionMode as PermissionMode,
            ...((msg as { effort?: EffortLevel | null }).effort ? { activeEffort: (msg as { effort?: EffortLevel }).effort } : {}),
          });
          if (this.q) void this.refreshContext(this.q);
          return;
        case "status":
          if (msg.permissionMode && msg.permissionMode !== this.summary.permissionMode) {
            this.update({ permissionMode: msg.permissionMode as PermissionMode });
          }
          return;
        case "compact_boundary":
          if (this.q) void this.refreshContext(this.q);
          return;
        case "bridge_state" as never: {
          // It was in the Claude app, and lost it for good.
          const { state, detail } = msg as unknown as { state?: string; detail?: string };
          if (state === "failed" && this.summary.phoneUrl) {
            this.update({ phoneUrl: undefined });
            this.hooks.phone?.failed(detail);
          }
          return;
        }
        case "commands_changed":
          this.commands = msg.commands;
          return;
        case "session_state_changed": {
          const patch: Partial<SessionSummary> = { state: msg.state };
          if (msg.state === "idle" && this.summary.phaseSource === "inferred") patch.phase = "idle";
          this.update(patch);
          return;
        }
        case "task_started": {
          const kind = msg.task_type === "local_bash" ? "command" : msg.task_type === "local_agent" || msg.subagent_type ? "agent" : "other";
          return this.updateSubagent(msg.task_id, { description: firstLine(msg.description), kind, status: "running" });
        }
        case "task_progress":
          return this.updateSubagent(msg.task_id, { description: firstLine(msg.description), summary: msg.summary });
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
    if (msg.type === "rate_limit_event") {
      this.hooks.rateLimit?.(msg.rate_limit_info);
      return;
    }
    if (msg.type === "result") {
      this.busy = false;
      this.sent = [];
      this.endTurn("result" in msg ? msg.result : (msg.errors ?? []).join("\n"), msg.is_error);
      const patch: Partial<SessionSummary> = {};
      // The running total for the chat (a resumed session carries on from what it had).
      if (msg.total_cost_usd > 0) patch.costUsd = msg.total_cost_usd;
      // Claude Code reports session_state_changed only when asked to (CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS),
      // so the turn ending is what clears "running", and any "requires_action" whose requests were answered.
      if (this.summary.state === "running" || (this.summary.state === "requires_action" && !this.permissions.size)) {
        patch.state = "idle";
      }
      // Claude didn't say what it's waiting on: the turn is simply over. After merged work (a cleanup, say)
      // that means the chat is done and ready for a retro.
      if (this.summary.phase === "working") {
        patch.phase = this.finished() ? "done" : "idle";
        if (patch.phase === "done") patch.statusLine = "Ready for a retro";
      }
      this.update(patch);
      if (this.q) void this.refreshContext(this.q);
      // In the project folder Claude may have switched branches: show what's checked out now.
      if (this.summary.inProjectFolder) void this.followBranch();
      this.sendNext();
      return;
    }
    if (msg.type === "assistant" && msg.parent_tool_use_id === null) {
      this.inferPhase(msg);
      this.trackContext(msg);
      for (const block of msg.message.content) {
        if (block.type !== "tool_use") continue;
        const refusal = this.refusals.get(callKey(block.name, block.input));
        if (refusal) this.retries.set(block.id, refusal);
        if (block.name !== "Bash") continue;
        const cmd = String((block.input as { command?: unknown }).command ?? "");
        if (/\bgh\s+pr\s+create\b/.test(cmd)) this.prCreates.add(block.id);
      }
    }
    if (msg.type === "user") {
      this.pinCreatedPrs(msg);
      this.settleRefusals(msg);
    }
  }

  /** Another go at a refused step (its tool call → the refusal): once one works, there's nothing left to allow. */
  private retries = new Map<string, string>();
  private settleRefusals(msg: Extract<SDKMessage, { type: "user" }>) {
    if (!this.retries.size || !Array.isArray(msg.message.content)) return;
    for (const block of msg.message.content) {
      if (block.type !== "tool_result") continue;
      const refusal = this.retries.get(block.tool_use_id);
      if (refusal && this.retries.delete(block.tool_use_id) && !block.is_error) this.dropRefusal(refusal);
    }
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
      // Not when it's already pinned, on its own or in a stack.
      if (url && !this.summary.links.some((l) => l.url === url || l.stack?.prs.some((p) => p.url === url))) {
        this.addLink("pr", `PR #${prNumber(url)}`, url);
      }
    }
  }

  /** Unpin a link; false when no pinned link has that URL. */
  removeLink(url: string): boolean {
    const links = this.summary.links.filter((l) => l.url !== url);
    if (links.length === this.summary.links.length) return false;
    this.update({ links });
    return true;
  }

  addLink(kind: LinkKind, title: string, url: string, extra: { prs?: string[]; icon?: LinkIcon; colour?: LinkColour } = {}) {
    const previous = this.summary.links.find((l) => l.url === url);
    const links = this.summary.links.filter((l) => l.url !== url);
    const link: Link = { kind, title, url, at: new Date().toISOString() };
    if (kind === "pr" && previous?.pr) link.pr = previous.pr;
    if (kind === "stack") {
      // What's known of each PR already (from this pin or another), until the next check.
      const known = (u: string) =>
        this.summary.links.find((l) => l.url === u)?.pr ?? this.summary.links.flatMap((l) => l.stack?.prs ?? []).find((p) => p.url === u)?.pr;
      const prs = (extra.prs?.length ? extra.prs : [url]).map((u) => ({ url: u, pr: known(u) }));
      link.stack = { prs, summary: stackSummary(prs.map((p) => p.pr)) };
    }
    if (kind === "other") {
      if (extra.icon) link.icon = extra.icon;
      if (extra.colour) link.colour = extra.colour;
    }
    links.push(link);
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

  /** Between the exact counts at turn ends, follow the window filling up from each reply's token usage. */
  private trackContext(msg: Extract<SDKMessage, { type: "assistant" }>) {
    const max = this.summary.context?.max;
    const u = msg.message.usage as
      | { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null }
      | undefined;
    if (!max || !u) return;
    const used = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.output_tokens ?? 0);
    if (used > 0) this.update({ context: { used, max } });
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

  private async followBranch() {
    const branch = await currentBranch(this.summary.worktreePath);
    if (branch && branch !== this.summary.branch) this.update({ branch });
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
