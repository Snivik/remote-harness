import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { currentBranch } from "./git";

const sh = (cwd: string, ...cmd: string[]) => {
  const r = Bun.spawnSync(cmd, { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return r.stdout.toString().trim();
};

test("a project-folder chat follows what's checked out", async () => {
  const dir = mkdtempSync(join(tmpdir(), "harness-git-"));
  sh(dir, "git", "init", "-q", "-b", "main");
  sh(dir, "git", "commit", "-q", "--allow-empty", "-m", "one");
  expect(await currentBranch(dir)).toBe("main");
  sh(dir, "git", "checkout", "-q", "-b", "fix/thing");
  expect(await currentBranch(dir)).toBe("fix/thing");
  // Detached: the short commit.
  sh(dir, "git", "checkout", "-q", "--detach");
  expect(await currentBranch(dir)).toBe(sh(dir, "git", "rev-parse", "--short", "HEAD"));
  expect(await currentBranch(join(dir, "nope"))).toBe("");
});
