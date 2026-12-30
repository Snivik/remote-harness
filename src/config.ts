import { chmodSync, mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import type { ManagerSettings, PermissionMode, ProjectInfo } from "./protocol";

export const HOME = process.env.HARNESS_HOME ?? join(homedir(), ".agent-harness");
export const paths = {
  config: join(HOME, "config.json"),
  sessions: join(HOME, "sessions.json"),
  events: join(HOME, "events"),
  worktrees: join(HOME, "worktrees"),
  socket: join(HOME, "worker.sock"),
  /** The models Claude Code offered the last time a session ran, for the app's model picker. */
  models: join(HOME, "models.json"),
  /** Standing instructions for every chat, written by hand, on a machine no app looks after (see memory.ts). */
  instructions: join(HOME, "instructions.md"),
  /** One memory file per project (`<project>.md`), on a machine no app looks after. */
  memory: join(HOME, "memory"),
  /** Retro notes and preference changes waiting for the app to take them (see retro.ts). */
  updates: join(HOME, "app-updates.json"),
  /** What an app said: who may use this machine's MCP and where the other machines are (see access.ts). */
  access: join(HOME, "access.json"),
  /** The keys issued on this machine itself (`remote-harness key`), and its defaults for new chats. */
  keys: join(HOME, "keys.json"),
  /** NAME=value lines the service starts with, such as an API key for Claude; only this user can read it. */
  env: join(HOME, "env"),
  /** What the worker kept before the MCP; removed once the app sends `access.sync`. */
  legacyPeers: join(HOME, "peers.json"),
  /** A scratch folder per retro chat. */
  retros: join(HOME, "retros"),
};

export interface WorkerConfig {
  workerId: string;
  name: string;
  projects: ProjectInfo[];
  /** The chat that looks after the machine itself (see caretaker.ts); absent: it was never set up. */
  manager?: ManagerSettings;
  /** Every running chat is also in the Claude app and on claude.ai/code (Claude Code's Remote Control). */
  phone?: boolean;
}

/** What the manager runs with unless said otherwise. */
export const MANAGER_DEFAULTS: ManagerSettings = { on: false, model: "claude-opus-5-6", effort: "xhigh", folder: homedir(), deadlineMinutes: 10 };

export function ensureDirs() {
  for (const d of [HOME, paths.events, paths.worktrees]) mkdirSync(d, { recursive: true });
}

export function readJson<T>(file: string, fallback: T): T {
  if (!existsSync(file)) return fallback;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

/** Write via a temp file + rename so a crash never leaves half a file; `secret` files are for this user only. */
export function writeText(file: string, text: string, secret = false) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, secret ? { mode: 0o600 } : {});
  if (secret) chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

export const writeJson = (file: string, value: unknown, secret = false) => writeText(file, JSON.stringify(value, null, 2), secret);

/** The service's own variables (`env`), as NAME=value lines. */
export function readEnv(): Record<string, string> {
  if (!existsSync(paths.env)) return {};
  const lines = readFileSync(paths.env, "utf8").split("\n").map((l) => l.match(/^\s*([A-Za-z_]\w*)=(.*)$/));
  return Object.fromEntries(lines.flatMap((m) => (m ? [[m[1]!, m[2]!.trim()]] : [])));
}

/** Set one of them; undefined removes it. */
export function setEnv(name: string, value: string | undefined) {
  const next = { ...readEnv() };
  if (value === undefined) delete next[name];
  else next[name] = value;
  writeText(paths.env, Object.entries(next).map(([k, v]) => `${k}=${v}\n`).join(""), true);
}

export function loadConfig(): WorkerConfig {
  ensureDirs();
  const cfg = readJson<Partial<WorkerConfig>>(paths.config, {});
  const full: WorkerConfig = {
    workerId: cfg.workerId ?? crypto.randomUUID(),
    name: cfg.name ?? hostname().replace(/\.local$/, ""),
    projects: cfg.projects ?? [],
    ...(cfg.manager ? { manager: { ...MANAGER_DEFAULTS, ...cfg.manager } } : {}),
  };
  if (!cfg.workerId) writeJson(paths.config, full);
  return full;
}

export function saveConfig(cfg: WorkerConfig) {
  writeJson(paths.config, cfg);
}

export function addProject(
  cfg: WorkerConfig,
  name: string,
  repoPath: string,
  base: string,
  permissionMode: PermissionMode,
): ProjectInfo {
  const project: ProjectInfo = { name, repoPath, base, permissionMode };
  cfg.projects = [...cfg.projects.filter((p) => p.name !== name), project];
  saveConfig(cfg);
  return project;
}
