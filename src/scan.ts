// Reading folders for the Projects browser. A folder read can block for a long time: a huge tree, a dead network
// mount, or macOS waiting for someone to allow access to Desktop/Documents/Downloads on the machine's screen. The
// worker must never stall on that (it runs every session), so reads run in a child process with a time limit
// and the child is killed when it's up.
import type { FolderEntry, FolderListing } from "@harness/protocol";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const LIST_TIMEOUT_MS = 10_000;
export const FIND_TIMEOUT_MS = 20_000;
/** Folders a search looks into at most, and repositories it reports at most. */
const MAX_DIRS = 20_000;
const MAX_REPOS = 300;

/** Never worth descending into while looking for repositories. */
const SKIP = new Set([
  "node_modules", ".cache", ".Trash", "target", "dist", "build", ".agent-harness", ".git", "vendor",
  ".npm", ".cargo", ".rustup", ".gradle", ".m2", "go", "venv", ".venv", "__pycache__",
]);

/**
 * Home folders macOS guards with a permission prompt for background programs. A search starting at home skips
 * them (the prompt would appear on the machine's screen, where nobody may be); browsing into one still works.
 */
const MAC_GUARDED = ["Desktop", "Documents", "Downloads", "Library", "Movies", "Music", "Pictures", "Public", "Applications"];

const expandHome = (p: string) => resolve(p.replace(/^~(?=$|\/)/, homedir()));

/** A git repository's own top level: it has a `.git` (a folder, or a file in a linked worktree). */
export function isRepo(dir: string): boolean {
  return existsSync(join(dir, ".git"));
}

function currentBranch(dir: string): string | undefined {
  try {
    const head = readFileSync(join(dir, ".git", "HEAD"), "utf8").trim();
    return head.startsWith("ref: refs/heads/") ? head.slice("ref: refs/heads/".length) : head.slice(0, 10);
  } catch {
    return undefined; // .git is a file (linked worktree) or unreadable
  }
}

// ---------------------------------------------------------------- in the child process

/** The folders in `path`. Runs in the child (`scan list`). */
export function listFolderNow(path: string, hidden: boolean): FolderListing {
  const dir = expandHome(path || "~");
  let names: string[];
  try {
    if (!statSync(dir).isDirectory()) throw new Error(`${dir} isn't a folder`);
    names = readdirSync(dir);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new Error(`There's no folder at ${dir}`);
    if (code === "EACCES" || code === "EPERM") throw new Error(`Not allowed to read ${dir}`);
    throw e;
  }
  const entries: FolderEntry[] = [];
  for (const name of names) {
    if (name === ".git" || (!hidden && name.startsWith("."))) continue;
    const full = join(dir, name);
    try {
      if (!statSync(full).isDirectory()) continue;
    } catch {
      continue; // broken link or unreadable
    }
    const repo = isRepo(full);
    entries.push({ name, path: full, repo, branch: repo ? currentBranch(full) : undefined });
    if (entries.length >= 2000) break;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true }));
  return { path: dir, parent: dir === "/" ? null : dirname(dir), home: homedir(), entries };
}

/**
 * Print repositories under `root` as they're found (`repo <path>` lines), plus `skipped <name>` for guarded
 * folders left out and `limit` if it gave up. Runs in the child (`scan repos`).
 */
export function findReposNow(root: string, depth: number, print: (line: string) => void) {
  const start = expandHome(root || "~");
  const home = homedir();
  let dirs = 0;
  let repos = 0;
  const walk = (dir: string, left: number): boolean => {
    if (++dirs > MAX_DIRS) return false;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return true;
    }
    if (entries.includes(".git")) {
      print(`repo ${dir}`);
      return ++repos < MAX_REPOS;
    }
    if (left === 0) return true;
    for (const name of entries) {
      if (name.startsWith(".") || SKIP.has(name)) continue;
      if (process.platform === "darwin" && dir === home && MAC_GUARDED.includes(name)) {
        print(`skipped ${name}`);
        continue;
      }
      const path = join(dir, name);
      try {
        if (!statSync(path).isDirectory()) continue;
      } catch {
        continue;
      }
      if (!walk(path, left - 1)) return false;
    }
    return true;
  };
  if (!walk(start, Math.min(Math.max(depth, 1), 6))) print("limit");
}

// ---------------------------------------------------------------- in the worker

/** Run `scan <args>` as a child of this same program; collect its stdout lines until it exits or time runs out. */
async function child(args: string[], timeoutMs: number): Promise<{ lines: string[]; error: string; timedOut: boolean }> {
  const proc = Bun.spawn([process.execPath, Bun.main, "scan", ...args], { stdout: "pipe", stderr: "pipe" });
  const lines: string[] = [];
  const read = (async () => {
    const decoder = new TextDecoder();
    let rest = "";
    for await (const chunk of proc.stdout) {
      rest += decoder.decode(chunk, { stream: true });
      const parts = rest.split("\n");
      rest = parts.pop() ?? "";
      lines.push(...parts.filter(Boolean));
    }
    if (rest) lines.push(rest);
  })();
  const timedOut = (await Promise.race([proc.exited.then(() => false), Bun.sleep(timeoutMs).then(() => true)])) as boolean;
  if (timedOut) proc.kill("SIGKILL");
  await Promise.race([read, Bun.sleep(500)]);
  const error = timedOut ? "" : (await new Response(proc.stderr).text()).trim();
  return { lines, error, timedOut };
}

function guardedHint(dir: string): string {
  const home = homedir();
  const inGuarded = process.platform === "darwin" && MAC_GUARDED.some((g) => dir === join(home, g) || dir.startsWith(`${join(home, g)}/`));
  return inGuarded
    ? " macOS may be asking for permission to read it on that Mac's screen; allow it there (System Settings › Privacy & Security › Files and Folders) and try again."
    : "";
}

export async function listFolder(path = "~", hidden = false): Promise<FolderListing> {
  const dir = expandHome(path || "~");
  const r = await child(["list", dir, ...(hidden ? ["--hidden"] : [])], LIST_TIMEOUT_MS);
  if (r.timedOut) throw new Error(`Reading ${dir} took longer than ${LIST_TIMEOUT_MS / 1000} seconds, so it was stopped.${guardedHint(dir)}`);
  const last = r.lines.at(-1);
  if (!last) throw new Error(r.error.split("\n").at(-1) || `Couldn't read ${dir}`);
  const parsed = JSON.parse(last) as FolderListing | { error: string };
  if ("error" in parsed) throw new Error(parsed.error);
  return parsed;
}

export interface FoundRepos {
  repos: string[];
  /** Guarded macOS folders the search didn't look into. */
  skipped: string[];
  /** Why it stopped early, when it did; `repos` holds what it found until then. */
  stopped?: string;
}

export async function findRepos(root = "~", depth = 3): Promise<FoundRepos> {
  const r = await child(["repos", expandHome(root), String(depth)], FIND_TIMEOUT_MS);
  const repos = r.lines.filter((l) => l.startsWith("repo ")).map((l) => l.slice(5)).sort();
  const skipped = r.lines.filter((l) => l.startsWith("skipped ")).map((l) => l.slice(8));
  const stopped = r.timedOut
    ? `Stopped after ${FIND_TIMEOUT_MS / 1000} seconds.`
    : r.lines.includes("limit")
      ? `Stopped after looking through ${MAX_DIRS.toLocaleString("en")} folders or finding ${MAX_REPOS} repositories.`
      : undefined;
  return { repos, skipped, stopped };
}
