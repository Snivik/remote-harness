// Wire protocol shared by relay, worker and (mirrored in Rust) the desktop client.
// JSON text frames over WebSocket. See docs/SPEC.md.
import { z } from "zod";

// ---------------------------------------------------------------- sidebar model

export const Phase = z.enum([
  "planning",
  "writing_code",
  "waiting_ci",
  "babysitting_review",
  "blocked",
  "idle",
  "needs_cleanup",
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
  description: string;
  /** Latest short present-tense line, e.g. "Reading the auth middleware". */
  summary?: string;
  status: "running" | "completed" | "failed" | "stopped";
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
}

export interface ProjectInfo {
  name: string;
  repoPath: string;
  base: string;
  permissionMode: PermissionMode;
}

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
  /** Worker build (git sha) and machine details; absent from workers older than these fields. */
  version?: string;
  platform?: string;
  claude?: ClaudeStatus;
  /** Running under launchd/systemd, so `worker.update` can restart it. */
  service?: boolean;
}

export const PermissionMode = z.enum(["default", "acceptEdits", "auto", "plan", "bypassPermissions"]);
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
  /** Start `claude auth login` on the machine; answers with the sign-in URL to open. */
  z.object({ type: z.literal("claude.login.start") }),
  /** Finish the login with the code the sign-in page shows. */
  z.object({ type: z.literal("claude.login.finish"), code: z.string().min(1) }),
  /** Download the latest worker from the relay and restart. */
  z.object({ type: z.literal("worker.update") }),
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
  z.object({ type: z.literal("session.send"), sessionId: z.string(), text: z.string().min(1) }),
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

/** Worker → relay */
export type WorkerFrame =
  | { type: "hello"; worker: WorkerInfo }
  | { type: "event"; event: WorkerEvent }
  | { type: "command.result"; requestId: string; clientId: string; ok: true; data?: unknown }
  | { type: "command.result"; requestId: string; clientId: string; ok: false; error: string };

/** Relay → worker */
export type RelayToWorkerFrame = { type: "command"; requestId: string; clientId: string; command: Command };

/** Client → relay */
export const ClientFrame = z.discriminatedUnion("type", [
  z.object({ type: z.literal("command"), workerId: z.string(), requestId: z.string(), command: Command }),
  z.object({ type: z.literal("ping") }),
]);
export type ClientFrame = z.infer<typeof ClientFrame>;

/** Relay → client */
export type RelayToClientFrame =
  | { type: "workers"; workers: WorkerInfo[] }
  | { type: "worker.online"; worker: WorkerInfo }
  | { type: "worker.offline"; workerId: string }
  | { type: "event"; workerId: string; event: WorkerEvent }
  | { type: "command.result"; workerId: string; requestId: string; ok: boolean; data?: unknown; error?: string }
  | { type: "pong" };

export function parseJson(text: string | Buffer): unknown {
  try {
    return JSON.parse(typeof text === "string" ? text : text.toString("utf8"));
  } catch {
    return undefined;
  }
}
