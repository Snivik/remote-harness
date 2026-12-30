import { existsSync, mkdirSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import type { ProjectInfo } from "./protocol";
import { paths } from "./config";

/** No prompts: nobody can answer them. Keys that need approval (e.g. 1Password's agent) fail or time out. */
const NO_PROMPTS = {
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes -o ConnectTimeout=10",
};

async function git(cwd: string, ...args: string[]): Promise<string> {
  return gitWithin(0, cwd, ...args);
}

/** Run git; with `timeoutMs` > 0 it's killed when time runs out. */
async function gitWithin(timeoutMs: number, cwd: string, ...args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe", env: NO_PROMPTS });
  const timer = timeoutMs > 0 ? setTimeout(() => proc.kill("SIGKILL"), timeoutMs) : undefined;
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  if (proc.signalCode === "SIGKILL") throw new Error(`git ${args.join(" ")} took longer than ${timeoutMs / 1000} s`);
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed: ${err.trim() || out.trim()}`);
  return out.trim();
}

/** A new, empty repository at `path` (made if missing), on `main` with one empty commit, so chats can branch from it. */
export async function initRepo(path: string) {
  mkdirSync(path, { recursive: true });
  await git(path, "init", "-b", "main");
  // A fresh machine has no name and email set, and git won't commit without them.
  const known = await git(path, "config", "user.email").then(Boolean, () => false);
  const identity = known ? [] : ["-c", "user.name=remote-harness", "-c", `user.email=remote-harness@${hostname()}`];
  await git(path, ...identity, "commit", "--allow-empty", "-m", "Start");
}

export async function assertRepo(repoPath: string) {
  await git(repoPath, "rev-parse", "--git-dir");
}

export function slugify(text: string, max = 40): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/g, "");
  return slug || "session";
}

/**
 * A new worktree on a new branch from the freshest base we can get: origin's, fetched with a time limit (a
 * fetch can wait forever on a key that needs approval on the machine's screen), else the last fetched
 * origin/<base>, else the local branch. `note` says what happened when it isn't the fresh one. A repository
 * without an origin has only its local branch.
 */
export async function createWorktree(project: ProjectInfo, branch: string, base?: string): Promise<{ dir: string; note?: string }> {
  const baseRef = base ?? project.base;
  let startPoint = baseRef;
  let note: string | undefined;
  const remote = await git(project.repoPath, "remote", "get-url", "origin").then(() => true, () => false);
  if (remote) try {
    await gitWithin(20_000, project.repoPath, "fetch", "--quiet", "origin", baseRef);
    startPoint = `origin/${baseRef}`;
  } catch (e) {
    const known = await git(project.repoPath, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${baseRef}`).then(() => true, () => false);
    startPoint = known ? `origin/${baseRef}` : baseRef;
    note = `Couldn't fetch ${baseRef} from origin (${String((e as Error).message).split("\n")[0]}), so this branched from the last known ${startPoint}.`;
  }
  const dir = join(paths.worktrees, project.name, slugify(branch, 60));
  if (existsSync(dir)) throw new Error(`worktree already exists: ${dir}`);
  await git(project.repoPath, "worktree", "add", "-b", branch, dir, startPoint);
  return { dir, note };
}

export async function removeWorktree(project: ProjectInfo, worktreePath: string, branch: string, deleteBranch: boolean) {
  if (existsSync(worktreePath)) await git(project.repoPath, "worktree", "remove", "--force", worktreePath);
  await git(project.repoPath, "worktree", "prune");
  if (deleteBranch) await git(project.repoPath, "branch", "-D", branch).catch(() => undefined);
}

/** What's checked out in `dir`: the branch, else the short commit (detached). */
export async function currentBranch(dir: string): Promise<string> {
  const branch = await git(dir, "branch", "--show-current").catch(() => "");
  if (branch) return branch;
  return (await git(dir, "rev-parse", "--short", "HEAD").catch(() => "")) || "";
}

/** origin's default branch, else the checked-out branch, else "main". */
export async function defaultBranch(repoPath: string): Promise<string> {
  const head = await git(repoPath, "symbolic-ref", "--short", "refs/remotes/origin/HEAD").catch(() => "");
  if (head) return head.replace(/^origin\//, "");
  return (await git(repoPath, "branch", "--show-current").catch(() => "")) || "main";
}
