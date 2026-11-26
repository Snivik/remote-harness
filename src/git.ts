import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ProjectInfo } from "@harness/protocol";
import { paths } from "./config";

async function git(cwd: string, ...args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed: ${err.trim() || out.trim()}`);
  return out.trim();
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
 * Create `branch` in a fresh worktree under ~/.agent-harness/worktrees/<project>/.
 * The base is fetched from origin first when the repo has one, so new work starts from the latest.
 */
export async function createWorktree(project: ProjectInfo, branch: string, base?: string) {
  const baseRef = base ?? project.base;
  let startPoint = baseRef;
  try {
    await git(project.repoPath, "fetch", "--quiet", "origin", baseRef);
    startPoint = `origin/${baseRef}`;
  } catch {
    // No origin, or offline: branch from the local ref.
  }
  const dir = join(paths.worktrees, project.name, slugify(branch, 60));
  if (existsSync(dir)) throw new Error(`worktree already exists: ${dir}`);
  await git(project.repoPath, "worktree", "add", "-b", branch, dir, startPoint);
  return dir;
}

export async function removeWorktree(project: ProjectInfo, worktreePath: string, branch: string, deleteBranch: boolean) {
  if (existsSync(worktreePath)) await git(project.repoPath, "worktree", "remove", "--force", worktreePath);
  await git(project.repoPath, "worktree", "prune");
  if (deleteBranch) await git(project.repoPath, "branch", "-D", branch).catch(() => undefined);
}

/** origin's default branch, else the checked-out branch, else "main". */
export async function defaultBranch(repoPath: string): Promise<string> {
  const head = await git(repoPath, "symbolic-ref", "--short", "refs/remotes/origin/HEAD").catch(() => "");
  if (head) return head.replace(/^origin\//, "");
  return (await git(repoPath, "branch", "--show-current").catch(() => "")) || "main";
}
