// Wire protocol between the worker and the desktop client (mirrored in Rust in apps/client/src/protocol.rs).
// Frames are newline-delimited JSON on the worker socket. See docs/SPEC.md.
import { z } from "zod";

// ---------------------------------------------------------------- sidebar model

export const Phase = z.enum([
  /** Set by the worker the moment a message goes in; Claude's reports and its tool calls refine it. */
  "working",
  "planning",
  "writing_code",
  "waiting_ci",
  "babysitting_review",
  "blocked",
  "idle",
  "needs_cleanup",
  /** The work is finished (merged, cleaned up): the chat is ready for a retro and to be closed. */
  "done",
  "other",
]);
export type Phase = z.infer<typeof Phase>;

export const LinkKind = z.enum(["dashboard", "plan", "slack", "doc", "pr", "artifact", "other"]);
export type LinkKind = z.infer<typeof LinkKind>;

export type SessionState = "idle" | "running" | "requires_action" | "stopped";

export interface Ticket {
  id: string;
  title?: string;
  state?: string;
  url?: string;
}

/**
 * What a PR link shows, worked out from `gh pr view`:
 * ready = open, checks pass, no conflicts, approved or no review required · open = open, waiting on review
 * pending = checks still running · blocked = checks failed, conflicts or changes requested
 * draft · merged · closed
 */
export type PrSummary = "ready" | "open" | "pending" | "blocked" | "draft" | "merged" | "closed";

export interface PrStatus {
  number: number;
  title?: string;
  state: "open" | "draft" | "merged" | "closed";
  checks: "passing" | "failing" | "pending" | "none";
  mergeable: "mergeable" | "conflicting" | "unknown";
  review?: "approved" | "changes_requested" | "review_required";
  summary: PrSummary;
  checkedAt: string;
}

export interface Link {
  kind: LinkKind;
  title: string;
  url: string;
  at: string;
  /** Present on GitHub PR links once the worker has checked them. */
  pr?: PrStatus;
}

export interface Subagent {
  taskId: string;
  /** One line: a subagent's task, or a background command's first line. */
  description: string;
  /** A subagent, or a command Claude left running in the background. */
  kind?: "agent" | "command" | "other";
  /** Latest short present-tense line, e.g. "Reading the auth middleware". */
  summary?: string;
  status: "running" | "completed" | "failed" | "stopped";
}

/** A message waiting for Claude's current turn to end. */
/** A file sent with a message: an image Claude sees, a PDF it reads, a text file inline, anything else saved for it. */
export const Attachment = z.object({ name: z.string().min(1).max(255), mediaType: z.string(), data: z.string().describe("base64") });
export type Attachment = z.infer<typeof Attachment>;

export interface QueuedMessage {
  id: string;
  /** What the person sees. */
  text: string;
  /** Files going with it (names only; the files wait on the machine). */
  attachments?: { name: string; mediaType: string }[];
  /** What goes to Claude, when it differs from `text` (a retro's full brief). */
  prompt?: string;
  at: string;
}

export const EffortLevel = z.enum(["low", "medium", "high", "xhigh", "max"]);
export type EffortLevel = z.infer<typeof EffortLevel>;

/** How full the session's context window is, in tokens. */
export interface ContextUsage {
  used: number;
  max: number;
}

/** A model the machine's Claude Code offers. */
export interface ModelOption {
  /** What to ask for (an alias such as "opus", or a full id). */
  value: string;
  displayName: string;
  description?: string;
  /** Effort levels it supports; absent or empty when it has none. */
  efforts?: EffortLevel[];
}

/**
 * A slash command Claude Code offers in a session: one of its own (`claude`, e.g. /compact) or a skill or custom
 * command from the developer, the project, a plugin or an MCP server (`skill`). Both run by sending "/name args"
 * as a message. The app's own commands (/retro, /stop, …) are not here: the app runs those itself.
 */
export interface CommandInfo {
  name: string;
  description: string;
  argumentHint?: string;
  aliases?: string[];
  kind: "claude" | "skill";
}

/** One plan rate-limit window: how much of it is used (0–100) and when it resets. */
export interface UsageWindow {
  /** five_hour, seven_day, seven_day_opus, …, or model:<name> for a per-model weekly window. */
  key: string;
  label: string;
  used: number | null;
  resetsAt: string | null;
}

/**
 * The machine's Claude login's plan usage (shared by every session on that login) and one chat's cost. What
 * Claude Code's /usage shows.
 */
export interface Usage {
  /** pro, max, team, enterprise; null for an API key. */
  plan: string | null;
  /** False when plan limits don't apply (an API key) or couldn't be read. */
  limitsAvailable: boolean;
  windows: UsageWindow[];
  /** Pay-as-you-go credits past the plan's limits, in dollars (or `currency`). */
  extra?: { enabled: boolean; limit: number | null; used: number | null; currency: string };
  /** The chat asked about: its cost at API prices (an estimate; a subscription doesn't bill it). */
  chat?: { costUsd: number; linesAdded?: number; linesRemoved?: number };
  /** "usage": Claude Code's /usage data; "events": only what rate-limit events during turns said. */
  source: "usage" | "events";
  at: string;
}

export interface SessionSummary {
  id: string;
  workerId: string;
  project: string;
  title: string;
  branch: string;
  worktreePath: string;
  state: SessionState;
  phase: Phase;
  /** Where the phase came from: Claude said so, or the worker inferred it from tool calls. */
  phaseSource: "reported" | "inferred";
  statusLine?: string;
  ticket?: Ticket;
  subagents: Subagent[];
  links: Link[];
  pendingPermissions: number;
  createdAt: string;
  updatedAt: string;
  lastSeq: number;
  /** True once the Claude session exists on disk, so the next start resumes it instead of creating it. */
  startedOnce?: boolean;
  /** The permission mode in effect (Claude can change it too, e.g. leaving plan mode). */
  permissionMode?: PermissionMode;
  /** The model asked for; absent means Claude Code's default. `activeModel` is what is actually running. */
  model?: string;
  activeModel?: string;
  /** Reasoning effort asked for; absent means the model's default. `activeEffort` is what Claude last ran with. */
  effort?: EffortLevel;
  activeEffort?: EffortLevel;
  context?: ContextUsage;
  /** Messages sent while Claude was busy, in the order they'll go in. */
  queued?: QueuedMessage[];
  /** A retro: a chat that reviews the finished chat `of` (titled `title`). It has no worktree of its own. */
  retro?: { of: string; title: string };
  /** What the chat has cost so far at API prices, by Claude Code's estimate. */
  costUsd?: number;
}

export interface ProjectInfo {
  name: string;
  repoPath: string;
  base: string;
  permissionMode: PermissionMode;
  /** The Linear workspace its tickets live in, learned from Linear links; lets bare ids like ENG-12 link. */
  linearWorkspace?: string;
}

/**
 * Something a retro found going wrong in a finished chat. The app keeps these (not the machines) and gives
 * them to every later retro, which turns an issue that keeps coming back into a proposed preference.
 */
export const RetroNote = z.object({
  id: z.string(),
  at: z.string(),
  project: z.string(),
  /** The title of the chat it happened in. */
  chat: z.string(),
  /** Short and general enough that the same problem in another chat matches, e.g. "Used raw git for GitHub work; gh was wanted". */
  issue: z.string(),
  detail: z.string().optional(),
  /** The earlier note this is another occurrence of. */
  repeats: z.string().optional(),
  /** Covered by the preferences now (or dismissed): kept for the record, no longer raised. */
  resolved: z.boolean().optional(),
});
export type RetroNote = z.infer<typeof RetroNote>;

/**
 * A change for the app's own records, made by a retro running on this machine; the machine keeps it until the
 * app confirms it has it (`updates.ack`).
 */
export type ClientUpdate =
  | { id: string; at: string; kind: "note"; note: RetroNote }
  | { id: string; at: string; kind: "preferences"; text: string; addressed: string[] }
  /**
   * A project's memory, rewritten. `remote` is the app's id for the machine it belongs to (a retro can change any
   * machine's); absent means this machine. Claude's `remember` comes back this way too.
   */
  | { id: string; at: string; kind: "memory"; remote?: string; project: string; text: string };

/**
 * A project's memory as the app keeps it: the app is where memory lives (machines can come and go), one per
 * machine and project. `remote` is the app's id for the machine, `remoteName` its name.
 */
export const ProjectMemoryEntry = z.object({ remote: z.string(), remoteName: z.string(), project: z.string(), text: z.string() });
export type ProjectMemoryEntry = z.infer<typeof ProjectMemoryEntry>;

/** A machine the app knows, for a retro: whether it's connected and its projects as last seen. */
export const RemoteInfo = z.object({ id: z.string(), name: z.string(), connected: z.boolean(), projects: z.array(z.string()) });
export type RemoteInfo = z.infer<typeof RemoteInfo>;

export interface ClaudeStatus {
  installed: boolean;
  loggedIn: boolean;
  version?: string;
  /** e.g. "max", "team", when logged in with a subscription. */
  subscription?: string;
}

export interface WorkerInfo {
  id: string;
  name: string;
  hostname: string;
  projects: ProjectInfo[];
  /** Worker build: a hash of the installed bundle ("dev" when run from source). The app updates it when it differs. */
  version?: string;
  platform?: string;
  claude?: ClaudeStatus;
  /** Running under launchd/systemd (survives the app disconnecting and reboots). */
  service?: boolean;
  /** Models this machine's Claude Code offers, once a session has run here. */
  models?: ModelOption[];
  /** Retro notes and preference changes waiting for the app to take them. */
  updates?: ClientUpdate[];
}

export const PermissionMode = z.enum(["default", "acceptEdits", "auto", "plan", "dontAsk", "bypassPermissions"]);
export type PermissionMode = z.infer<typeof PermissionMode>;

// ---------------------------------------------------------------- client → worker commands

export const Command = z.discriminatedUnion("type", [
  z.object({ type: z.literal("sessions.list") }),
  z.object({
    type: z.literal("projects.add"),
    name: z.string().min(1),
    repoPath: z.string().min(1),
    base: z.string().optional(),
    permissionMode: PermissionMode.optional(),
  }),
  z.object({ type: z.literal("projects.remove"), name: z.string() }),
  /** Find git repositories under `root` (default: home), to offer as projects. */
  z.object({ type: z.literal("repos.find"), root: z.string().optional(), depth: z.number().int().min(1).max(6).optional() }),
  /** List the folders in `path` (default: home), marking git repositories, for picking projects. */
  z.object({ type: z.literal("fs.list"), path: z.string().optional(), hidden: z.boolean().optional() }),
  /** Start `claude auth login` on the machine; answers with the sign-in URL to open. */
  z.object({ type: z.literal("claude.login.start") }),
  /** Finish the login with the code the sign-in page shows. */
  z.object({ type: z.literal("claude.login.finish"), code: z.string().min(1) }),
  z.object({ type: z.literal("projects.list") }),
  z.object({
    type: z.literal("session.create"),
    project: z.string(),
    prompt: z.string().min(1),
    branch: z.string().optional(),
    base: z.string().optional(),
    model: z.string().optional(),
    permissionMode: PermissionMode.optional(),
  }),
  /**
   * Send a message. While Claude is busy it waits in the session's queue for the turn to end; `now` stops the
   * turn instead and sends it straight away. Answers `{ queued: id }` when it was queued.
   */
  z.object({
    type: z.literal("session.send"),
    sessionId: z.string(),
    text: z.string(),
    now: z.boolean().optional(),
    /** Files with the message; the text may be empty then. */
    attachments: z.array(Attachment).max(20).optional(),
  }),
  /** Stop the current turn and send this queued message next. */
  z.object({ type: z.literal("session.sendNow"), sessionId: z.string(), messageId: z.string() }),
  /**
   * Start a retro on a finished chat: a new chat that reads its transcript, records what went wrong and, for
   * problems the earlier `notes` show keep coming back, proposes changes to the `preferences` (the developer's
   * instructions). `cleanup` then removes the finished chat as session.cleanup does. Answers `{ session }`.
   */
  z.object({
    type: z.literal("session.retro"),
    sessionId: z.string(),
    preferences: z.string(),
    notes: z.array(RetroNote),
    cleanup: z.object({ deleteBranch: z.boolean() }).optional(),
    /** Every machine the app knows, and every project memory it keeps: a retro can change any of them. */
    remotes: z.array(RemoteInfo).optional(),
    memories: z.array(ProjectMemoryEntry).optional(),
    /** The app's id for this machine, so the retro knows which entries are its own. */
    remote: z.string().optional(),
  }),
  /** The app has these updates; the machine can forget them. */
  z.object({ type: z.literal("updates.ack"), ids: z.array(z.string()) }),
  /**
   * What this machine's memory files held before the app kept memory (`{ project }`), for the app to take over
   * once. The machine no longer writes them.
   */
  z.object({ type: z.literal("memory.get"), project: z.string().optional() }),
  /**
   * The app's preferences and this machine's project memories, sent when the app connects and whenever they
   * change. The machine keeps them in memory only: sessions start with them, and nothing is written to disk.
   */
  z.object({ type: z.literal("memory.sync"), developer: z.string(), projects: z.record(z.string(), z.string()) }),
  /** Take a message out of the queue. */
  z.object({ type: z.literal("session.unqueue"), sessionId: z.string(), messageId: z.string() }),
  /**
   * Change the permission mode, model or effort, mid-turn included. An empty string goes back to the default
   * (the model Claude Code picks, the model's own effort).
   */
  z.object({
    type: z.literal("session.configure"),
    sessionId: z.string(),
    permissionMode: PermissionMode.optional(),
    model: z.string().optional(),
    effort: z.union([EffortLevel, z.literal("")]).optional(),
  }),
  z.object({ type: z.literal("session.rename"), sessionId: z.string(), title: z.string().min(1).max(200) }),
  /** The slash commands Claude Code offers in this session (its own, then skills). Answers `{ commands }`. */
  z.object({ type: z.literal("session.commands"), sessionId: z.string() }),
  /** The machine's Claude plan usage, with this session's cost when `sessionId` is given. Answers `{ usage }`. */
  z.object({ type: z.literal("usage.get"), sessionId: z.string().optional() }),
  z.object({ type: z.literal("session.interrupt"), sessionId: z.string() }),
  z.object({ type: z.literal("session.stop"), sessionId: z.string() }),
  z.object({ type: z.literal("session.cleanup"), sessionId: z.string(), deleteBranch: z.boolean().optional() }),
  z.object({ type: z.literal("session.replay"), sessionId: z.string(), sinceSeq: z.number().int().min(0) }),
  z.object({
    type: z.literal("permission.respond"),
    sessionId: z.string(),
    requestId: z.string(),
    allow: z.boolean(),
    message: z.string().optional(),
  }),
]);
export type Command = z.infer<typeof Command>;

// ---------------------------------------------------------------- worker events

export interface PermissionRequest {
  sessionId: string;
  requestId: string;
  toolName: string;
  input: Record<string, unknown>;
  title?: string;
  reason?: string;
}

export interface LoggedMessage {
  seq: number;
  at: string;
  /** Raw Agent SDK message (SDKMessage), or a harness-local entry such as {type:"harness.user", text}. */
  message: unknown;
}

export type WorkerEvent =
  | { type: "session.upsert"; session: SessionSummary }
  | { type: "session.removed"; sessionId: string }
  | { type: "session.message"; sessionId: string; entry: LoggedMessage }
  | { type: "permission.request"; request: PermissionRequest }
  | { type: "permission.resolved"; sessionId: string; requestId: string; allow: boolean };

// ---------------------------------------------------------------- frames
// Newline-delimited JSON over the worker's Unix socket (~/.agent-harness/worker.sock). Remote clients reach it
// through `ssh <host> harness-worker attach`, which bridges that socket to stdin/stdout. One frame per line.

/** Worker → client. `hello` is sent first on every connection and again whenever WorkerInfo changes. */
export type WorkerFrame =
  | { type: "hello"; worker: WorkerInfo }
  /** Answer to a client's ping. */
  | { type: "pong" }
  | { type: "event"; event: WorkerEvent }
  | { type: "result"; requestId: string; ok: true; data?: unknown }
  | { type: "result"; requestId: string; ok: false; error: string };

/** Client → worker */
export const ClientFrame = z.discriminatedUnion("type", [
  z.object({ type: z.literal("command"), requestId: z.string(), command: Command }),
  z.object({ type: z.literal("ping") }),
]);
export type ClientFrame = z.infer<typeof ClientFrame>;

export function parseJson(text: string | Buffer): unknown {
  try {
    return JSON.parse(typeof text === "string" ? text : text.toString("utf8"));
  } catch {
    return undefined;
  }
}

/** A folder in an `fs.list` answer. `repo`: it has a `.git` of its own, so it can be a project. */
export interface FolderEntry {
  name: string;
  path: string;
  repo: boolean;
  /** The checked-out branch, for repositories. */
  branch?: string;
}

export interface FolderListing {
  path: string;
  parent: string | null;
  home: string;
  entries: FolderEntry[];
}
