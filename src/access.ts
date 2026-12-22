// Who may use this machine's MCP, and where it listens. The app sends the keys it issued (hashed) and the key
// the developer's own chats use (`access.sync`); the MCP listens on this machine's tailnet addresses, for the
// other machines and people the developer gave a key, and on loopback, for this machine's own chats and the
// public tunnel (tunnel.ts), when it's open.
import { Capability, type AccessKey, type Peer, type PeerAddress, type SessionSummary, type SpawnDefaults } from "@harness/protocol";
import type { McpHttpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import { chmodSync, existsSync, realpathSync, rmSync } from "node:fs";
import { resolve, sep } from "node:path";
import { networkInterfaces } from "node:os";
import { createHash, timingSafeEqual } from "node:crypto";
import { paths, readJson, writeJson } from "./config";

export const MCP_PORT = Number(process.env.HARNESS_PEER_PORT) || 47217;
export const ALL_CAPS: Capability[] = [...Capability.options];

export interface AccessConfig {
  /** What the developer's own chats use: every capability, and they may say which chat is calling. */
  machineKey: string;
  /** The app's id and name for this machine. */
  self: { id: string; name: string };
  /** Every machine the app knows, this one included. */
  peers: Peer[];
  keys: AccessKey[];
  /** How chats started by other chats or keys are set up, unless the starter says. */
  spawnDefaults?: SpawnDefaults;
}

let config: AccessConfig | undefined = readJson<AccessConfig | undefined>(paths.access, undefined);

export function accessConfig(): AccessConfig | undefined {
  return config;
}

/** Keep what the app sent; on disk (only this user can read it) so it outlives a restart and the app closing. */
export function syncAccess(next: AccessConfig) {
  config = next;
  writeJson(paths.access, next);
  if (existsSync(paths.access)) chmodSync(paths.access, 0o600);
  // What the worker kept before the MCP: the old shared key.
  rmSync(paths.legacyPeers, { force: true });
}

/** The app's name for this machine, once it has said; else the worker's own. */
export function selfName(fallback: string): string {
  return config?.self.name ?? fallback;
}

/** The default MCP server name for a machine: `vovka-` and its name, as tool names allow. */
export function serverName(machine: string): string {
  const slug = machine.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24).replace(/-+$/, "");
  return `vovka-${slug || "machine"}`;
}

/** A name the developer gave a machine's MCP server, as tool names allow (letters, digits, - and _; 32 at most). */
export function cleanServerName(name: string | undefined): string | undefined {
  // Not "__": that splits a tool's name (mcp__<server>__<tool>).
  const clean = name?.trim().replace(/[^A-Za-z0-9_-]+/g, "-").replace(/_{2,}/g, "_").replace(/^[-_]+|[-_]+$/g, "").slice(0, 32);
  return clean || undefined;
}

/** The MCP server name of the machine the app calls `machine`: the one the developer gave it, else the default. */
export function serverFor(machine: string): string {
  const peer = config?.peers.find((p) => p.name === machine);
  return cleanServerName(peer?.mcp) ?? serverName(machine);
}

/** Tailscale's addresses: IPv4 100.64.0.0/10 (CGNAT) and IPv6 fd7a:115c:a1e0::/48. */
export function isTailnet(address: string): boolean {
  const v4 = address.match(/^100\.(\d+)\./);
  if (v4) return Number(v4[1]) >= 64 && Number(v4[1]) <= 127;
  return address.toLowerCase().startsWith("fd7a:115c:a1e0:");
}

export function tailnetAddresses(): string[] {
  const all = Object.values(networkInterfaces()).flatMap((list) => list ?? []);
  return [...new Set(all.filter((a) => !a.internal && isTailnet(a.address)).map((a) => a.address))].sort((a, b) =>
    // IPv4 first: it's what other machines try first.
    a.includes(":") === b.includes(":") ? a.localeCompare(b) : a.includes(":") ? 1 : -1,
  );
}

export const hashKey = (key: string) => createHash("sha256").update(key).digest("hex");

function same(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Who is calling: a key's name and what it may do; `chat` when one of the developer's chats says it's calling. */
export interface Caller {
  name: string;
  keyId: string;
  caps: Set<Capability>;
  chat?: { id: string; title: string; machine: string; project?: string };
  /** The only chats it reaches (and those granted to it); undefined: every chat. */
  chats?: Set<string>;
  /** Where `manage` may work: absolute paths on this machine. */
  folders?: string[];
}

/** Whether `caller` may see and use chat `s`. */
export function reaches(caller: Pick<Caller, "keyId" | "chats">, s: Pick<SessionSummary, "id" | "grantedTo">): boolean {
  return !caller.chats || caller.chats.has(s.id) || !!s.grantedTo?.includes(caller.keyId);
}

/** A path as this machine sees it: `~` expanded, absolute, symlinks resolved where it exists. */
export function realPath(path: string): string {
  const abs = resolve(path.trim().replace(/^~(?=$|\/)/, process.env.HOME ?? "~"));
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

/** Whether `path` is `folder` or inside it. */
export function inside(path: string, folder: string): boolean {
  const p = realPath(path);
  const f = realPath(folder);
  return p === f || p.startsWith(f.endsWith(sep) ? f : f + sep);
}

/** The keys with `manage` that reach chat `s`: a chat `s` starts is theirs too. */
export function managersOf(s: Pick<SessionSummary, "id" | "grantedTo">): string[] {
  return (config?.keys ?? []).filter((k) => k.caps.includes("manage") && reaches({ keyId: k.id, chats: k.chats && new Set(k.chats) }, s)).map((k) => k.id);
}

const header = (req: Request, name: string) => {
  const raw = req.headers.get(name);
  if (raw === null) return undefined;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
};

/** Whether a request came through a proxy such as the public tunnel; Tailscale marks those itself. */
const proxied = (req: Request) => req.headers.has("tailscale-funnel-request") || req.headers.has("x-forwarded-for") || req.headers.has("x-forwarded-host");

/**
 * The caller a request's key stands for; undefined without a key the app issued. The machine key works only from
 * the developer's machines, which come straight here: not through the public tunnel.
 */
export function authenticate(req: Request): Caller | undefined {
  const bearer = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  if (!bearer || !config) return undefined;
  if (same(bearer, config.machineKey)) {
    if (proxied(req)) return undefined;
    const id = header(req, "x-vovka-chat");
    const machine = header(req, "x-vovka-machine") ?? "another machine";
    return {
      name: machine,
      keyId: "machine",
      caps: new Set(ALL_CAPS),
      ...(id ? { chat: { id, title: header(req, "x-vovka-title") ?? id, machine, project: header(req, "x-vovka-project") } } : {}),
    };
  }
  const hash = hashKey(bearer);
  const key = config.keys.find((k) => same(k.hash, hash));
  if (!key) return undefined;
  return {
    name: key.name,
    keyId: key.id,
    caps: new Set(key.caps),
    ...(key.chats ? { chats: new Set(key.chats) } : {}),
    ...(key.folders?.length ? { folders: key.folders.filter((f) => f.trim()).map(realPath) } : {}),
  };
}

const hostOf = (address: string) => (address.includes(":") ? `[${address}]` : address);

/**
 * The MCP entries a chat gets, one per machine: this one over loopback, the others at their tailnet address,
 * all with the machine key and the chat's own name, so the machine it writes to knows who's writing.
 */
export function chatServers(chat: { id: string; title: string; project: string }): { servers: Record<string, McpHttpServerConfig>; machines: { server: string; name: string; here: boolean }[] } {
  if (!config) return { servers: {}, machines: [] };
  const headers = {
    authorization: `Bearer ${config.machineKey}`,
    "x-vovka-chat": chat.id,
    "x-vovka-title": encodeURIComponent(chat.title),
    "x-vovka-machine": encodeURIComponent(config.self.name),
    "x-vovka-project": encodeURIComponent(chat.project),
  };
  const servers: Record<string, McpHttpServerConfig> = {};
  const machines: { server: string; name: string; here: boolean }[] = [];
  const add = (name: string, url: string, here: boolean) => {
    const server = serverFor(name);
    if (servers[server]) return;
    servers[server] = { type: "http", url, headers, timeout: 15 * 60_000 } as McpHttpServerConfig;
    machines.push({ server, name, here });
  };
  add(config.self.name, `http://127.0.0.1:${MCP_PORT}/mcp`, true);
  for (const peer of config.peers) {
    const address = peer.address?.addresses[0];
    if (peer.id === config.self.id || !address) continue;
    add(peer.name, `http://${hostOf(address)}:${peer.address!.port}/mcp`, false);
  }
  return { servers, machines };
}

type Respond = (req: Request, caller: Caller) => Promise<Response>;

/** One request to the MCP: only /mcp, only with a key. */
export function accessHandler(respond: Respond) {
  return async (req: Request, server?: { timeout(req: Request, seconds: number): void }): Promise<Response> => {
    const url = new URL(req.url);
    if (url.pathname !== "/mcp") return new Response("not found", { status: 404 });
    const caller = authenticate(req);
    if (!caller) return Response.json({ error: "not allowed: this needs a key from Vovka" }, { status: 401 });
    // Stateless: no server-to-client stream, no sessions to end.
    if (req.method !== "POST") return new Response("method not allowed", { status: 405, headers: { allow: "POST" } });
    // An `ask` may wait minutes for the chat's reply.
    server?.timeout(req, 0);
    return respond(req, caller);
  };
}

/**
 * Listen on loopback and on each tailnet address (checked again every minute, as Tailscale may come up later).
 * `changed` is called when the tailnet addresses change, for the next hello.
 */
export function startAccessServer(respond: Respond, changed: () => void) {
  const servers = new Map<string, ReturnType<typeof Bun.serve>>();
  let listening: PeerAddress | undefined;
  const fetch = accessHandler(respond);

  const refresh = () => {
    const tailnet = tailnetAddresses();
    const want = new Set(["127.0.0.1", ...tailnet]);
    for (const [address, server] of servers) {
      if (!want.has(address)) {
        server.stop(true);
        servers.delete(address);
      }
    }
    for (const address of want) {
      if (servers.has(address)) continue;
      try {
        servers.set(address, Bun.serve({ hostname: address, port: MCP_PORT, fetch }));
      } catch (err) {
        console.error(`couldn't listen for MCP on ${address}:${MCP_PORT}: ${err}`);
      }
    }
    const reachable = tailnet.filter((a) => servers.has(a));
    const now: PeerAddress | undefined = reachable.length ? { port: MCP_PORT, addresses: reachable } : undefined;
    if (JSON.stringify(now) !== JSON.stringify(listening)) {
      listening = now;
      changed();
    }
  };
  refresh();
  const timer = setInterval(refresh, 60_000);
  return {
    address: () => listening,
    stop() {
      clearInterval(timer);
      for (const s of servers.values()) s.stop(true);
      servers.clear();
    },
  };
}
