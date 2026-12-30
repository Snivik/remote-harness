// Wire protocol between the worker and whatever attaches to its socket: the command line, or an app such as Vovka
// (which mirrors it in Rust). Frames are newline-delimited JSON. See docs/SPEC.md.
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

export const LinkKind = z.enum(["dashboard", "plan", "slack", "doc", "pr", "stack", "web", "artifact", "other"]);
export type LinkKind = z.infer<typeof LinkKind>;
/** The icons a link of kind `other` can pick (the other kinds have their own). */
export const LinkIcon = z.enum(["link", "globe", "doc", "plan", "chart", "terminal", "bug", "bolt", "star", "flag", "book", "key"]);
export type LinkIcon = z.infer<typeof LinkIcon>;
/** The colours a link of kind `other` can pick (an outline in that colour); without one it's plain. */
export const LinkColour = z.enum(["grey", "blue", "green", "yellow", "orange", "red", "purple", "pink", "teal"]);
export type LinkColour = z.infer<typeof LinkColour>;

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

/**
 * A stack of PRs as one state, the first that applies: merged (all of them) · conflicting (one has conflicts) ·
 * blocked (checks failing or changes requested) · draft (one is a draft) · pending (checks running, or not checked
 * yet) · ready (every open one is ready to merge) · open · closed (all closed, none merged).
 */
export type StackSummary = "merged" | "conflicting" | "blocked" | "draft" | "pending" | "ready" | "open" | "closed";

export interface Link {
  kind: LinkKind;
  title: string;
  url: string;
  at: string;
  /** Present on GitHub PR links once the worker has checked them. */
  pr?: PrStatus;
  /** A stack's PRs, bottom first, each with its status once checked, and the stack's state. */
  stack?: { summary: StackSummary; prs: { url: string; pr?: PrStatus }[] };
  /** Kind `other`: the icon and colour Claude picked. */
  icon?: LinkIcon;
  colour?: LinkColour;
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

/**
 * Who wrote to a chat (or started it) through a machine's MCP, rather than the developer in the app: another
 * chat (`chat` set; `machine` is the app's name for the machine it runs on), or someone holding one of the
 * app's keys (no `chat`; `title` is the key's name). `replyId` marks a message from a key that waits for the
 * chat's `reply`.
 */
export const Sender = z.object({
  chat: z.string().optional(),
  title: z.string(),
  machine: z.string().optional(),
  project: z.string().optional(),
  replyId: z.string().optional(),
  /** A key's message to a chat started for that key: what they ask is the chat's task. */
  owner: z.boolean().optional(),
});
export type Sender = z.infer<typeof Sender>;

/** A file sent with a message: an image Claude sees, a PDF it reads, a text file inline, anything else saved for it. */
export const Attachment = z.object({ name: z.string().min(1).max(255), mediaType: z.string(), data: z.string().describe("base64") });
export type Attachment = z.infer<typeof Attachment>;

/** A message waiting for Claude's current turn to end. */
export interface QueuedMessage {
  id: string;
  /** Another chat, or someone with a key, sent it; absent: the developer did. */
  from?: Sender;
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
  /**
   * Runs in the project's own folder (`worktreePath` is the repo) instead of a worktree on a new branch: for
   * investigations, updating main, tidying the machine. `branch` is whatever is checked out there. Closing it
   * never removes the folder or a branch.
   */
  inProjectFolder?: boolean;
  /** Another chat, or someone with a key, started this one (with `start_chat`). */
  startedBy?: Sender;
  /** Keys (ids) that reach this chat because it was started for them: by the key, or by a chat it manages. */
  grantedTo?: string[];
  /** A retro: a chat that reviews the finished chat `of` (titled `title`). It has no worktree of its own. */
  retro?: { of: string; title: string };
  /** The machine's manager: a chat that's always on, for the machine itself rather than a project. */
  manager?: boolean;
  /** Its page on claude.ai, while it's in the Claude app too. */
  phoneUrl?: string;
  /** Steps Claude's permission check refused, newest last, that a person may still allow (`refusal.answer`). */
  refused?: Refusal[];
  /** What the chat has cost so far at API prices, by Claude Code's estimate. */
  costUsd?: number;
}

/** A step auto mode's check refused: what Claude wanted to do, and why it was refused. */
export interface Refusal {
  id: string;
  at: string;
  toolName: string;
  /** As Claude gave it; long texts are cut. */
  input: Record<string, unknown>;
  reason?: string;
}

export interface ProjectInfo {
  name: string;
  /** Its folder: usually a git repository, whose chats work in worktrees; in a plain folder they work right there. */
  repoPath: string;
  /** The branch new chats start from; "" for a plain folder. */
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
   * machine's); absent means this machine. Claude's `remember` comes back this way too, with `share`: the line it
   * added, for the app to add to the same project's memory on its other machines too.
   */
  | { id: string; at: string; kind: "memory"; remote?: string; project: string; text: string; share?: string };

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

/** How the machine's manager chat runs (see `SessionSummary.manager`). */
export const ManagerSettings = z.object({
  on: z.boolean(),
  model: z.string().min(1),
  effort: EffortLevel,
  /** Where it starts: the user's home unless said otherwise. */
  folder: z.string().min(1),
  /** Silent for this long when it should be answering, it's restarted. */
  deadlineMinutes: z.number().min(1).max(24 * 60),
});
export type ManagerSettings = z.infer<typeof ManagerSettings>;

/** The settings, the manager's chat while it's on, and the last times it had to be restarted, newest last. */
export interface ManagerStatus extends ManagerSettings {
  chat?: string;
  restarts: { at: string; why: string }[];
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
  /** Where this machine's MCP listens on the tailnet (for other machines' chats and keys); absent while it isn't. */
  peer?: PeerAddress;
  /** The machine's manager chat; absent on workers that can't have one. */
  manager?: ManagerStatus;
  /** Whether the chats are also in the Claude app (`phone.set`), and why not when that failed. */
  phone?: PhoneStatus;
  /** The public tunnel to this machine's MCP; empty while there's none, absent on workers that can't open one. */
  tunnel?: Tunnel;
}

/** Claude Code's Remote Control for every running chat: read, write to and approve from the Claude app or claude.ai/code. */
export interface PhoneStatus {
  on: boolean;
  /** What Claude Code said the last time a chat couldn't be put there. */
  problem?: string;
}

/** A machine's MCP on the internet, through Tailscale Funnel: its whole address, /mcp included. */
export interface Tunnel {
  url?: string;
}

/** Where a worker's MCP listens: its tailnet addresses and the port (the path is /mcp). */
export const PeerAddress = z.object({ port: z.number().int(), addresses: z.array(z.string()) });
export type PeerAddress = z.infer<typeof PeerAddress>;

/**
 * One of the developer's machines, as the app knows it: its app id and name, where its MCP listens (when known),
 * and the name its MCP server goes by in chats (`mcp`; default `vovka-<name>`).
 */
export const Peer = z.object({ id: z.string(), name: z.string(), address: PeerAddress.optional(), mcp: z.string().optional() });
export type Peer = z.infer<typeof Peer>;

export const PermissionMode = z.enum(["default", "acceptEdits", "auto", "plan", "dontAsk", "bypassPermissions"]);
export type PermissionMode = z.infer<typeof PermissionMode>;

/**
 * What a key may do through a machine's MCP. see: list chats; ask: write to a chat and get its reply; read: a
 * chat's recent transcript; start: new chats in any project; change: rename, reconfigure, stop a turn; close:
 * close chats; any_mode: any permission mode for chats it starts or changes (else only default, acceptEdits and
 * plan); manage: start chats in projects inside the key's `folders`, and add repositories there as projects
 * (creating new ones). With manage, chats started by a chat the key reaches are the key's too.
 */
export const Capability = z.enum(["see", "ask", "read", "start", "change", "close", "any_mode", "manage"]);
export type Capability = z.infer<typeof Capability>;

/**
 * A key the app issued: its name, the SHA-256 of the key (hex) and what it may do. `chats`: the only chats it
 * reaches (besides those started for it, see `SessionSummary.grantedTo`); absent, it reaches every chat.
 * `folders`: where `manage` may work (`~` is the machine's home).
 */
export const AccessKey = z.object({
  id: z.string(),
  name: z.string().min(1),
  hash: z.string().length(64),
  caps: z.array(Capability),
  chats: z.array(z.string()).optional(),
  folders: z.array(z.string()).optional(),
});
export type AccessKey = z.infer<typeof AccessKey>;

/** How chats that other chats or keys start are set up, unless the starter says otherwise (the developer's pick). */
export const SpawnDefaults = z.object({ permissionMode: PermissionMode.optional(), model: z.string().optional(), effort: EffortLevel.optional() });
export type SpawnDefaults = z.infer<typeof SpawnDefaults>;

// ---------------------------------------------------------------- client → worker commands

export const Command = z.discriminatedUnion("type", [
  z.object({ type: z.literal("sessions.list") }),
  z.object({
    type: z.literal("projects.add"),
    name: z.string().min(1),
    repoPath: z.string().min(1),
    base: z.string().optional(),
    permissionMode: PermissionMode.optional(),
    /** A folder that isn't a git repository is fine too (made if missing). */
    plain: z.boolean().optional(),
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
  /** This machine: its name, platform, projects and Claude login (what other machines' chats see). Answers `{ worker }`. */
  z.object({ type: z.literal("worker.info") }),
  z.object({
    type: z.literal("session.create"),
    project: z.string(),
    /** The first message; may be empty when files go with it. */
    prompt: z.string(),
    branch: z.string().optional(),
    base: z.string().optional(),
    /** Run in the project's own folder, on whatever is checked out, instead of a new worktree and branch. */
    inProjectFolder: z.boolean().optional(),
    model: z.string().optional(),
    effort: EffortLevel.optional(),
    permissionMode: PermissionMode.optional(),
    attachments: z.array(Attachment).max(20).optional(),
    /** Another chat, or a key, is starting it (`start_chat`). */
    from: Sender.optional(),
    /** Keys that reach the new chat (see `SessionSummary.grantedTo`). */
    grantedTo: z.array(z.string()).optional(),
  }),
  /** The slash commands Claude Code offers in a project, before any session there (for a new chat's / menu). */
  z.object({ type: z.literal("project.commands"), project: z.string() }),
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
    /** Another chat, or a key, wrote it (`send_message`), not the developer. */
    from: Sender.optional(),
  }),
  /**
   * The chat's last `last` exchanges as plain text: the person's and other chats' messages, Claude's replies,
   * and the tools it used, briefly. For other chats to read (`read_chat`). Answers `{ text }`.
   */
  z.object({ type: z.literal("session.read"), sessionId: z.string(), last: z.number().int().min(1).max(50).optional() }),
  /**
   * Who may use this machine's MCP, and the other machines its chats reach through theirs. `machineKey` is what
   * the developer's own chats use (every capability, and it may say which chat is calling); `keys` are the ones
   * the app issued, hashed. `self` is the app's id and name for this machine. Sent when the app connects and
   * whenever a key or a machine's address changes; kept on disk, so it all works while the app is closed.
   */
  z.object({
    type: z.literal("access.sync"),
    machineKey: z.string().min(32),
    self: z.object({ id: z.string(), name: z.string() }),
    peers: z.array(Peer),
    keys: z.array(AccessKey),
    spawnDefaults: SpawnDefaults.optional(),
  }),
  /**
   * Open or close a public tunnel (Tailscale Funnel) to this machine's MCP, for keys used outside the tailnet.
   * Tailscale keeps it across restarts. Answers the `Tunnel`; `WorkerInfo.tunnel` follows.
   */
  z.object({ type: z.literal("tunnel.set"), on: z.boolean() }),
  /** Put every running chat in the Claude app too, or take them out. Answers `{ phone }`, the `PhoneStatus`. */
  z.object({ type: z.literal("phone.set"), on: z.boolean() }),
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
    /** What the retro runs with (the app's settings); absent: the finished chat's model, its default effort, Ask first. */
    model: z.string().optional(),
    effort: EffortLevel.optional(),
    permissionMode: PermissionMode.optional(),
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
  /** Unpin a link from the session (the chip in its row and header). */
  z.object({ type: z.literal("session.unlink"), sessionId: z.string(), url: z.string() }),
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
    /** For AskUserQuestion: question text → the chosen label(s), comma-separated, or what the user typed. */
    answers: z.record(z.string(), z.string()).optional(),
  }),
  /**
   * A person's answer to a refused step (`SessionSummary.refused`): allow it, once and exactly as it was (the chat is
   * told to do it now), or leave it refused. Not for agents: the MCP has no way to send it.
   */
  z.object({ type: z.literal("refusal.answer"), sessionId: z.string(), refusalId: z.string(), allow: z.boolean() }),
  /**
   * Hand the chat to a Claude Code in someone's terminal (process `pid`), and take it back when that ends: only one
   * may have a conversation open. Its messages wait meanwhile. Answers `{ session }`.
   */
  z.object({ type: z.literal("session.lend"), sessionId: z.string(), pid: z.number().int().positive() }),
  /** Change the machine's manager; what's left out stays. Answers `{ manager }`, the `ManagerStatus`. */
  z.object({ type: z.literal("manager.set"), ...ManagerSettings.partial().shape }),
  /** Stop the manager's Claude Code, with everything it started, and start it again. Answers `{ manager }`. */
  z.object({ type: z.literal("manager.restart") }),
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
