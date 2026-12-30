// Machine-level chores: Claude's status and login, asked for by setup or by an app.
import type { ClaudeStatus } from "./protocol";
import { claudePath } from "./session";

export const WORKER_VERSION = process.env.HARNESS_WORKER_VERSION ?? "dev";

const claudeBin = () => claudePath() ?? "claude";

/** Run a command; a missing program counts as a failure instead of throwing. */
function run(cmd: string[]): { exitCode: number; stdout: string } {
  try {
    // Said outright: Bun's default is the environment it started with, without what `serve` added since.
    const r = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe", env: process.env });
    return { exitCode: r.exitCode, stdout: r.stdout.toString() };
  } catch {
    return { exitCode: 127, stdout: "" };
  }
}

export function claudeStatus(): ClaudeStatus {
  const version = run([claudeBin(), "--version"]);
  if (version.exitCode !== 0) return { installed: false, loggedIn: false };
  const status = run([claudeBin(), "auth", "status"]);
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
  if (!status.loggedIn) {
    // After the link and the prompt for the code comes what went wrong.
    const said = output.split(/Paste code here[^>]*>/).at(-1)!.trim();
    throw new Error(done === "timeout" ? "Signing in took too long. Start it again." : said.slice(-800) || "Signing in didn't work. Start it again.");
  }
  return status;
}
