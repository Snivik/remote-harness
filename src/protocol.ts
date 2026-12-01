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
export interface QueuedMessage {
  id: string;
  /** What the person sees. */
  text: string;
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
  | { id: string; at: string; kind: "preferences"; text: string; addressed: string[] };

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
  z.object({ type: z.literal("session.send"), sessionId: z.string(), text: z.string().min(1), now: z.boolean().optional() }),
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
  }),
  /** The app has these updates; the machine can forget them. */
  z.object({ type: z.literal("updates.ack"), ids: z.array(z.string()) }),
  /** The developer's instructions, and a project's memory when `project` is given. */
  z.object({ type: z.literal("memory.get"), project: z.string().optional() }),
  /** Replace the developer's instructions, or a project's memory. Sessions pick it up when Claude next starts. */
  z.object({
    type: z.literal("memory.set"),
    scope: z.enum(["developer", "project"]),
    project: z.string().optional(),
    text: z.string(),
  }),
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
