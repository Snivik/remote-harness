import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import type { PermissionMode, ProjectInfo } from "@harness/protocol";

export const HOME = process.env.HARNESS_HOME ?? join(homedir(), ".agent-harness");
export const paths = {
  config: join(HOME, "config.json"),
  sessions: join(HOME, "sessions.json"),
  events: join(HOME, "events"),
  worktrees: join(HOME, "worktrees"),
  socket: join(HOME, "worker.sock"),
  /** The models Claude Code offered the last time a session ran, for the app's model picker. */
  models: join(HOME, "models.json"),
  /** The developer's instructions, pushed by the app; part of every session's system prompt. */
  developer: join(HOME, "developer.md"),
  /** One memory file per project (`<project>.md`), also part of every session's system prompt. */
  memory: join(HOME, "memory"),
  /** Retro notes and preference changes waiting for the app to take them (see retro.ts). */
  updates: join(HOME, "app-updates.json"),
  /** Who may use this machine's MCP and where the other machines are (see access.ts); only this user can read it. */
  access: join(HOME, "access.json"),
  /** What the worker kept before the MCP; removed once the app sends `access.sync`. */
  legacyPeers: join(HOME, "peers.json"),
  /** A scratch folder per retro chat. */
  retros: join(HOME, "retros"),
};

export interface WorkerConfig {
  workerId: string;
  name: string;
  projects: ProjectInfo[];
}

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

/** Write via a temp file + rename so a crash never leaves half a file. */
export function writeJson(file: string, value: unknown) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2));
  renameSync(tmp, file);
}

export function loadConfig(): WorkerConfig {
  ensureDirs();
  const cfg = readJson<Partial<WorkerConfig>>(paths.config, {});
  const full: WorkerConfig = {
    workerId: cfg.workerId ?? crypto.randomUUID(),
    name: cfg.name ?? hostname().replace(/\.local$/, ""),
    projects: cfg.projects ?? [],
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
