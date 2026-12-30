// Tailscale on this machine: whether it's there and signed in, and getting it so. The tunnel is in tunnel.ts.
import { existsSync, openSync, readFileSync, rmSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { HOME } from "./config";
import { user } from "./service";

/** Tailscale's command: on the PATH, or inside the Mac app. */
export function tailscale(): string | undefined {
  const app = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
  return process.env.HARNESS_TAILSCALE ?? Bun.which("tailscale") ?? (existsSync(app) ? app : undefined);
}

export interface TailscaleStatus {
  installed: boolean;
  /** Signed in and connected. */
  up: boolean;
  /** Tailscale's own word for its state: Running, NeedsLogin, Stopped, NeedsMachineAuth… */
  state: string;
}

export function tailscaleStatus(): TailscaleStatus {
  const cli = tailscale();
  if (!cli) return { installed: false, up: false, state: "not installed" };
  try {
    const r = Bun.spawnSync([cli, "status", "--json"], { stdout: "pipe", stderr: "pipe", env: { ...process.env, TAILSCALE_BE_CLI: "1" } });
    const state = (JSON.parse(r.stdout.toString()) as { BackendState?: string }).BackendState ?? "unknown";
    return { installed: true, up: state === "Running", state };
  } catch {
    return { installed: true, up: false, state: "not running" };
  }
}

const root = () => process.getuid?.() === 0;

/** The words before a command that needs root; undefined when there's no way to become root without a password. */
export function asRoot(interactive: boolean): string[] | undefined {
  if (root()) return [];
  if (!Bun.which("sudo")) return undefined;
  if (interactive) return ["sudo"];
  return Bun.spawnSync(["sudo", "-n", "true"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0 ? ["sudo", "-n"] : undefined;
}

/** Start Tailscale's own service where it's installed but stopped; its installer normally has. */
export async function startDaemon() {
  if (process.platform !== "linux" || !tailscale() || tailscaleStatus().state !== "not running") return;
  const sudo = asRoot(false);
  if (sudo && Bun.which("systemctl")) Bun.spawnSync([...sudo, "systemctl", "enable", "--now", "tailscaled"], { stdout: "ignore", stderr: "ignore" });
  for (let i = 0; i < 20 && tailscaleStatus().state === "not running"; i++) await Bun.sleep(250);
}

/** `tailscale up`, letting this user (and so the service) open tunnels without root. */
function upCommand(cli: string, sudo: string[]): string[] {
  if (process.platform !== "linux") return [cli, "up"];
  return [...sudo, cli, "up", ...(root() ? [] : [`--operator=${user()}`])];
}

/** Sign in with someone at the terminal: Tailscale prints its link there and waits. */
export async function signInHere(): Promise<boolean> {
  const cli = tailscale();
  if (!cli) return false;
  const child = Bun.spawn(upCommand(cli, asRoot(true) ?? []), { stdin: "inherit", stdout: "inherit", stderr: "inherit", env: { ...process.env, TAILSCALE_BE_CLI: "1" } });
  return (await child.exited) === 0 && tailscaleStatus().up;
}

const LOG = join(HOME, "tailscale-up.log");
const LINK = /https:\/\/login\.tailscale\.com\/\S+/;

/**
 * Sign in with nobody at the terminal: start it, answer the link to open, and leave it waiting in the background
 * until someone has. Undefined when it was signed in after all.
 */
export async function signInLink(seconds = 30): Promise<string | undefined> {
  const cli = tailscale();
  const sudo = asRoot(false);
  if (!cli) throw new Error("Tailscale isn't installed");
  if (!sudo && process.platform === "linux") throw new Error(`Signing in to Tailscale needs root here. Run: sudo tailscale up --operator=${user()}`);
  rmSync(LOG, { force: true });
  const log = openSync(LOG, "a", 0o600);
  const [bin, ...args] = upCommand(cli, sudo ?? []);
  const child = spawn(bin!, args, { detached: true, stdio: ["ignore", log, log], env: { ...process.env, TAILSCALE_BE_CLI: "1" } });
  child.unref();
  let over = false;
  child.on("exit", () => (over = true));
  child.on("error", () => (over = true));
  for (let i = 0; i < seconds * 4; i++) {
    const said = readFileSync(LOG, "utf8");
    const link = said.match(LINK)?.[0];
    if (link) return link;
    if (over) {
      if (tailscaleStatus().up) return undefined;
      throw new Error(`Tailscale didn't start: ${said.trim() || "no reason given"}`);
    }
    await Bun.sleep(250);
  }
  if (tailscaleStatus().up) return undefined;
  throw new Error("Tailscale didn't give a sign-in link in time. Try `tailscale up` yourself.");
}
