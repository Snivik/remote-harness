// A public address for this machine's MCP, through Tailscale Funnel: for agents that aren't on the tailnet. The
// tunnel lives in Tailscale (`funnel --bg`), so it outlives the worker and a reboot; what Tailscale says is the
// truth, a tunnel started by hand included, and nothing is kept here.
import type { Tunnel } from "@harness/protocol";
import { existsSync } from "node:fs";
import { MCP_PORT } from "./access";

/** The ports Tailscale lets Funnel use. */
const FUNNEL_PORTS = [443, 8443, 10000];

interface ServeConfig {
  TCP?: Record<string, unknown> | null;
  /** By `host:port`, then by mount path. */
  Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> | null }> | null;
  AllowFunnel?: Record<string, boolean> | null;
  /** Tunnels running in someone's terminal, by session. */
  Foreground?: Record<string, ServeConfig> | null;
}

export interface FoundTunnel {
  url: string;
  port: number;
  mount: string;
  /** Someone runs it in a terminal: only they can stop it. */
  foreground: boolean;
}

/** The public tunnels in Tailscale's config that lead to the MCP on `mcpPort`. */
export function tunnelsTo(config: ServeConfig, mcpPort: number, foreground = false): FoundTunnel[] {
  const target = new RegExp(`^(?:http://)?(?:127\\.0\\.0\\.1|localhost|\\[::1\\]):${mcpPort}(/.*)?$`);
  const found: FoundTunnel[] = [];
  for (const [hostPort, web] of Object.entries(config.Web ?? {})) {
    if (!config.AllowFunnel?.[hostPort]) continue;
    const at = hostPort.lastIndexOf(":");
    const port = Number(hostPort.slice(at + 1));
    const origin = `https://${hostPort.slice(0, at)}${port === 443 ? "" : `:${port}`}`;
    for (const [mount, handler] of Object.entries(web.Handlers ?? {})) {
      const hit = handler.Proxy?.match(target);
      if (!hit) continue;
      const base = mount.replace(/\/+$/, "");
      const path = (hit[1] ?? "").replace(/\/+$/, "");
      if (path && path !== "/mcp") continue;
      found.push({ url: `${origin}${base}${path ? "" : "/mcp"}`, port, mount, foreground });
    }
  }
  for (const session of Object.values(config.Foreground ?? {})) found.push(...tunnelsTo(session, mcpPort, true));
  return found;
}

/**
 * A port to open the tunnel on: one nothing is served on, or one that's already public. Never one served only to
 * the tailnet: Funnel is per port, so that would put whatever is there on the internet.
 */
export function tunnelPort(config: ServeConfig): number | undefined {
  const all = [config, ...Object.values(config.Foreground ?? {})];
  return FUNNEL_PORTS.find((port) => {
    const used = all.filter((c) => c.TCP?.[port] || Object.keys(c.Web ?? {}).some((h) => h.endsWith(`:${port}`)));
    if (!used.length) return true;
    if (used.length > 1 || used[0] !== config) return false;
    const webs = Object.entries(config.Web ?? {}).filter(([h]) => h.endsWith(`:${port}`));
    return webs.length > 0 && webs.every(([h, w]) => config.AllowFunnel?.[h] && !w.Handlers?.["/mcp"]);
  });
}

/** Tailscale's command: on the PATH, or inside the Mac app. */
function tailscale(): string | undefined {
  const app = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
  return process.env.HARNESS_TAILSCALE ?? Bun.which("tailscale") ?? (existsSync(app) ? app : undefined);
}

/** Where Tailscale sends you to allow Funnel for the tailnet; it prints this and waits, so we stop there. */
const ENABLE_LINK = /https:\/\/login\.tailscale\.com\/\S+/;

async function run(cmd: string[], seconds = 20): Promise<{ ok: boolean; out: string; err: string }> {
  const child = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, TAILSCALE_BE_CLI: "1" } });
  let out = "";
  let err = "";
  let stop!: () => void;
  const stopped = new Promise<"stopped">((done) => (stop = () => done("stopped")));
  const read = async (stream: ReadableStream<Uint8Array>, add: (text: string) => void) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) {
      add(decoder.decode(chunk, { stream: true }));
      if (ENABLE_LINK.test(out + err)) stop();
    }
  };
  const finished = Promise.all([read(child.stdout, (t) => (out += t)), read(child.stderr, (t) => (err += t)), child.exited]);
  const timer = setTimeout(stop, seconds * 1000);
  const how = await Promise.race([finished, stopped]);
  clearTimeout(timer);
  if (how === "stopped") {
    // The link may still be arriving.
    await Bun.sleep(50);
    child.kill();
  }
  return { ok: how !== "stopped" && child.exitCode === 0, out: out.trim(), err: err.trim() };
}

async function readConfig(cli: string): Promise<ServeConfig> {
  const r = await run([cli, "funnel", "status", "--json"]);
  if (!r.ok) throw new Error(`Tailscale didn't answer: ${r.err || r.out || "no output"}`);
  return (JSON.parse(r.out || "{}") as ServeConfig | null) ?? {};
}

/** Change Tailscale's config. On Linux that's root's unless the user is its operator: try sudo if it needs no password. */
async function change(cli: string, args: string[]) {
  let r = await run([cli, "funnel", ...args]);
  const denied = (t: string) => /access denied|permission denied|operator/i.test(t);
  if (!r.ok && process.platform === "linux" && denied(r.out + r.err)) {
    const sudo = await run(["sudo", "-n", cli, "funnel", ...args]).catch(() => undefined);
    if (!sudo || (!sudo.ok && !ENABLE_LINK.test(sudo.out + sudo.err))) {
      throw new Error("Tailscale lets only root open tunnels on this machine. Run this there once, then try again: sudo tailscale set --operator=$USER");
    }
    r = sudo;
  }
  if (r.ok) return;
  const link = `${r.out}\n${r.err}`.match(ENABLE_LINK)?.[0];
  if (link) throw new Error(`Your tailnet doesn't allow this yet. Allow it here, then try again: ${link}`);
  throw new Error(`Tailscale couldn't change the tunnel: ${r.err || r.out || "no answer"}`);
}

let known: Tunnel = {};
let last: Promise<unknown> = Promise.resolve();

/** One look or change at a time. */
function queued<T>(work: () => Promise<T>): Promise<T> {
  const next = last.then(work, work);
  last = next.catch(() => {});
  return next;
}

/** The tunnel as last seen. */
export const tunnel = (): Tunnel => known;

/** Ask Tailscale again; true when the tunnel changed. Without Tailscale there's none. */
export function refreshTunnel(): Promise<boolean> {
  return queued(async () => {
    const cli = tailscale();
    const url = cli ? await readConfig(cli).then((c) => tunnelsTo(c, MCP_PORT)[0]?.url, () => undefined) : undefined;
    const changed = url !== known.url;
    known = url ? { url } : {};
    return changed;
  });
}

/** Open or close the public tunnel to this machine's MCP, only /mcp of it. */
export function setTunnel(on: boolean): Promise<Tunnel> {
  return queued(async () => {
    const cli = tailscale();
    if (!cli) throw new Error("Tailscale isn't installed on this machine");
    const config = await readConfig(cli);
    const now = tunnelsTo(config, MCP_PORT);
    if (on && !now.length) {
      const port = tunnelPort(config);
      if (!port) throw new Error(`Tailscale already serves something else on every port a tunnel can use (${FUNNEL_PORTS.join(", ")}): see \`tailscale serve status\``);
      await change(cli, ["--bg", `--https=${port}`, "--set-path=/mcp", `http://127.0.0.1:${MCP_PORT}/mcp`]);
    } else if (!on) {
      for (const t of now.filter((t) => !t.foreground)) await change(cli, [`--https=${t.port}`, `--set-path=${t.mount}`, "off"]);
    }
    const left = tunnelsTo(await readConfig(cli), MCP_PORT);
    known = left[0] ? { url: left[0].url } : {};
    if (on && !left.length) throw new Error("Tailscale took the tunnel but doesn't list it as public: see `tailscale funnel status` on the machine");
    if (!on && left.length) throw new Error("This tunnel runs in a terminal on the machine (`tailscale funnel`): stop it there");
    return known;
  });
}
