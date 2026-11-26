// Machine-level chores the desktop app can ask for over the relay: Claude login, finding repos, self-update.
import type { ClaudeStatus } from "@harness/protocol";
import { readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { CLAUDE_PATH } from "./session";

export const WORKER_VERSION = process.env.HARNESS_WORKER_VERSION ?? "dev";

const claudeBin = () => CLAUDE_PATH ?? "claude";

export function claudeStatus(): ClaudeStatus {
  const version = Bun.spawnSync([claudeBin(), "--version"], { stdout: "pipe", stderr: "pipe" });
  if (version.exitCode !== 0) return { installed: false, loggedIn: false };
  const status = Bun.spawnSync([claudeBin(), "auth", "status"], { stdout: "pipe", stderr: "pipe" });
  let loggedIn = false;
  let subscription: string | undefined;
  try {
    const parsed = JSON.parse(status.stdout.toString()) as { loggedIn?: boolean; subscriptionType?: string };
    loggedIn = parsed.loggedIn === true;
    subscription = parsed.subscriptionType ?? undefined;
  } catch {
    // Older Claude Code without JSON output: trust the exit code.
    loggedIn = status.exitCode === 0;
  }
  return { installed: true, loggedIn, version: version.stdout.toString().trim().split(/\s/)[0], subscription };
}

// ---------------------------------------------------------------- login

/** `claude auth login` prints the sign-in link and reads the code from stdin; no terminal needed. */
function loginCommand(): string[] {
  return [claudeBin(), "auth", "login"];
}

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g;
const LOGIN_URL = /https:\/\/[\w.-]*(?:claude\.ai|anthropic\.com)\/\S*oauth\S*/;

let login: { proc: Bun.Subprocess<"pipe", "pipe", "pipe">; output: string } | undefined;

export async function loginStart(): Promise<{ url: string }> {
  login?.proc.kill();
  const proc = Bun.spawn(loginCommand(), {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    // Wide "terminal" so the URL is printed on one line, and no browser on a headless box.
    env: { ...process.env, COLUMNS: "4000", LINES: "50", BROWSER: "true", TERM: "xterm-256color" },
  });
  const state = { proc, output: "" };
  login = state;
  const pump = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) state.output += decoder.decode(chunk).replace(ANSI, "");
  };
  void pump(proc.stdout);
  void pump(proc.stderr);
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const url = state.output.match(LOGIN_URL)?.[0];
    if (url) return { url };
    if (proc.exitCode !== null) break;
    await Bun.sleep(200);
  }
  proc.kill();
  login = undefined;
  throw new Error(`Couldn't get a sign-in link from \`claude auth login\`:\n${state.output.slice(-800).trim()}`);
}

export async function loginFinish(code: string): Promise<ClaudeStatus> {
  if (!login) throw new Error("No login in progress. Start it again.");
  const { proc } = login;
  proc.stdin.write(`${code.trim()}\n`);
  await proc.stdin.flush();
  const done = await Promise.race([proc.exited, Bun.sleep(45_000).then(() => "timeout" as const)]);
  if (done === "timeout") proc.kill();
  const output = login.output;
  login = undefined;
  const status = claudeStatus();
  if (!status.loggedIn) throw new Error(`Login didn't complete:\n${output.slice(-800).trim()}`);
  return status;
}

// ---------------------------------------------------------------- repos

const SKIP = new Set(["node_modules", "Library", ".cache", ".Trash", "target", "dist", ".agent-harness", ".git"]);

export function findRepos(root = homedir(), depth = 3): string[] {
  const start = resolve(root.replace(/^~(?=$|\/)/, homedir()));
  const found: string[] = [];
  const walk = (dir: string, left: number) => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    if (entries.includes(".git")) {
      found.push(dir);
      return;
    }
    if (left === 0) return;
    for (const name of entries) {
      if (name.startsWith(".") || SKIP.has(name)) continue;
      const path = join(dir, name);
      try {
        if (statSync(path).isDirectory()) walk(path, left - 1);
      } catch {
        // unreadable: skip
      }
      if (found.length >= 300) return;
    }
  };
  walk(start, depth);
  return found.sort();
}

// ---------------------------------------------------------------- self-update

/** Replace this worker's bundle with the relay's latest. Only for installed (bundled) workers. */
export async function updateFromRelay(relayWsUrl: string, token: string): Promise<{ from: string; to: string }> {
  const self = Bun.main;
  if (!self.endsWith("harness-worker.js")) {
    throw new Error("This worker runs from a source checkout; update it with `git pull` and restart it.");
  }
  const http = relayWsUrl.replace(/^ws/, "http").replace(/\/$/, "");
  const res = await fetch(`${http}/worker.js`, { headers: { authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`Couldn't download the worker from the relay (${res.status})`);
  const text = await res.text();
  const to = res.headers.get("x-harness-worker-version") ?? "unknown";
  writeFileSync(`${self}.download`, text);
  renameSync(`${self}.download`, self);
  return { from: WORKER_VERSION, to };
}
