// Keys issued on this machine, and how an agent connects with one. Only a key's hash is kept: the key itself is
// shown once, when it's made.
import { randomBytes } from "node:crypto";
import type { Capability, WorkerInfo } from "./protocol";
import { ALL_CAPS, changeLocal, cleanServerName, hashKey, localAccess, MCP_PORT, serverName } from "./access";

export interface NewKey {
  name: string;
  caps?: Capability[];
  /** Where a key that may `manage` adds projects. */
  folders?: string[];
}

/** Make a key; answers the key itself, which can't be shown again. */
export function issueKey({ name, caps = ALL_CAPS, folders = [] }: NewKey): string {
  const clean = name.trim();
  if (!clean) throw new Error("Give the key a name: who or what uses it");
  if (localAccess()?.keys.some((k) => k.name === clean)) throw new Error(`There's a key “${clean}” already. Remove it first (\`remote-harness key remove "${clean}"\`), or use another name.`);
  const key = `rh_${randomBytes(32).toString("base64url")}`;
  changeLocal((now) => ({
    ...now,
    keys: [...now.keys, { id: crypto.randomUUID(), name: clean, hash: hashKey(key), caps, ...(folders.length ? { folders } : {}) }],
  }));
  return key;
}

/** Remove a key by name (or the start of its id); it stops working at once. */
export function removeKey(which: string): string {
  const keys = localAccess()?.keys ?? [];
  const byName = keys.filter((k) => k.name === which);
  const hits = byName.length ? byName : keys.filter((k) => which.length >= 6 && k.id.startsWith(which));
  if (hits.length !== 1) throw new Error(`No key “${which}”. There are: ${keys.map((k) => k.name).join(", ") || "none"}.`);
  changeLocal((now) => ({ ...now, keys: now.keys.filter((k) => k.id !== hits[0]!.id) }));
  return hits[0]!.name;
}

export interface Address {
  url: string;
  /** Who can reach it. */
  reach: "internet" | "tailnet" | "machine";
}

/** Where the MCP answers, the widest reach first. */
export function addresses(worker: Pick<WorkerInfo, "peer" | "tunnel">): Address[] {
  const host = (a: string) => (a.includes(":") ? `[${a}]` : a);
  return [
    ...(worker.tunnel?.url ? [{ url: worker.tunnel.url, reach: "internet" as const }] : []),
    ...(worker.peer ? [{ url: `http://${host(worker.peer.addresses[0]!)}:${worker.peer.port}/mcp`, reach: "tailnet" as const }] : []),
    { url: `http://127.0.0.1:${MCP_PORT}/mcp`, reach: "machine" },
  ];
}

export const REACH: Record<Address["reach"], string> = {
  internet: "from anywhere",
  tailnet: "from your Tailscale network",
  machine: "from this machine only",
};

/** What to call the server in an agent's settings. */
export const connectionName = (machine: string) => cleanServerName(serverName(machine)) ?? "remote";

export const claudeCommand = (machine: string, url: string, key: string) =>
  `claude mcp add --transport http --scope user ${connectionName(machine)} ${url} --header "Authorization: Bearer ${key}"`;

/** Ask the MCP for its tools with a key, as an agent would: the names, or what went wrong. */
export async function tryConnection(url: string, key: string, seconds = 10): Promise<string[]> {
  const r = await fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    signal: AbortSignal.timeout(seconds * 1000),
  });
  if (!r.ok) throw new Error(`it answered ${r.status}`);
  const body = (await r.json()) as { result?: { tools: { name: string }[] }; error?: { message: string } };
  if (!body.result) throw new Error(body.error?.message ?? "it didn't list its tools");
  return body.result.tools.map((t) => t.name);
}
