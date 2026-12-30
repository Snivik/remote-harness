import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Command, SessionSummary } from "./protocol";

process.env.HARNESS_HOME ??= mkdtempSync(join(tmpdir(), "harness-mcp-"));
const { accessHandler, chatServers, hashKey, isTailnet, serverName, syncAccess } = await import("./access");
const { mcpRespond, Replies } = await import("./mcp");

const machineKey = "m".repeat(64);
const guestKey = "g".repeat(64);
const robinKey = "j".repeat(64);
const fullKey = "f".repeat(64);
// Robin's folder: one project inside it, one repository that isn't a project yet.
const acme = mkdtempSync(join(tmpdir(), "acme-"));
for (const r of ["web", "spare"]) mkdirSync(join(acme, r, ".git"), { recursive: true });
syncAccess({
  machineKey,
  self: { id: "mac", name: "Sam's Mac" },
  peers: [
    { id: "mac", name: "Sam's Mac", address: { port: 47217, addresses: ["100.100.1.1"] } },
    { id: "box", name: "linux box", address: { port: 47217, addresses: ["100.100.2.2", "fd7a:115c:a1e0::2"] }, mcp: "my claude__linux!" },
  ],
  keys: [
    { id: "kim", name: "Kim", hash: hashKey(guestKey), caps: ["see", "ask"] },
    { id: "robin", name: "Robin", hash: hashKey(robinKey), caps: ["see", "ask", "read", "change", "close", "manage"], chats: ["5eed0000-manager"], folders: [acme] },
    { id: "full", name: "JaSON", hash: hashKey(fullKey), caps: ["see", "ask", "read", "start", "change", "close", "any_mode"] },
  ],
  spawnDefaults: { permissionMode: "auto", effort: "high" },
});

const chat = {
  id: "c0ffee00-1111-2222-3333-444455556666",
  title: "Planning",
  project: "app",
  branch: "plan",
  state: "idle",
  phase: "planning",
  links: [{ kind: "doc", title: "Secret plan", url: "https://notion.so/secret", at: "" }],
  ticket: { id: "ENG-7", title: "Refunds", state: "In Progress" },
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
} as SessionSummary;
const manager = { ...chat, id: "5eed0000-manager", title: "Robin manager", project: "web", links: [] } as SessionSummary;
const sessions: SessionSummary[] = [chat, manager];
const projects = [
  { name: "app", repoPath: "/elsewhere/app", base: "main", permissionMode: "default" },
  { name: "web", repoPath: join(acme, "web"), base: "main", permissionMode: "default" },
];
const created: Extract<Command, { type: "session.create" }>[] = [];
const sent: Extract<Command, { type: "session.send" }>[] = [];
const replies = new Replies();
const handle = accessHandler((req, caller) =>
  mcpRespond(req, caller, {
    machineName: () => "Sam's Mac",
    replies,
    handle: async (c) => {
      if (c.type === "sessions.list") return { sessions };
      if (c.type === "projects.list") return { projects };
      if (c.type === "repos.find") return { repos: [join(acme, "web"), join(acme, "spare")] };
      if (c.type === "projects.add") {
        const project = { name: c.name, repoPath: c.repoPath, base: "main", permissionMode: "default" };
        projects.push(project);
        return { project };
      }
      if (c.type === "session.create") {
        created.push(c);
        const s = { ...chat, id: `new-${created.length}-0000-0000`, title: c.prompt, project: c.project, grantedTo: c.grantedTo, links: [] } as SessionSummary;
        sessions.push(s);
        return { session: s };
      }
      if (c.type === "worker.info") return { worker: { name: "mac", platform: "darwin-arm64", projects: [{ name: "app", base: "main" }] } };
      if (c.type === "session.send") {
        sent.push(c);
        return {};
      }
      throw new Error(`unexpected ${c.type}`);
    },
  }),
);

async function connect(headers: Record<string, string>) {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("http://127.0.0.1/mcp"), {
      requestInit: { headers },
      fetch: (url, init) => handle(new Request(url, init)),
    }),
  );
  return client;
}

const text = (r: unknown) => (r as { content: { text: string }[] }).content[0]!.text;

test("tailnet addresses and server names", () => {
  expect(isTailnet("100.101.7.3")).toBe(true);
  expect(isTailnet("100.63.0.1")).toBe(false);
  expect(isTailnet("192.168.1.4")).toBe(false);
  expect(isTailnet("fd7a:115c:a1e0::1")).toBe(true);
  expect(serverName("Sam's MacBook Pro")).toBe("vovka-sam-s-macbook-pro");
  expect(serverName("a".repeat(40))).toBe(`vovka-${"a".repeat(24)}`);
});

test("only /mcp, only with a key", async () => {
  expect((await handle(new Request("http://x/mcp", { method: "POST" }))).status).toBe(401);
  expect((await handle(new Request("http://x/mcp", { method: "POST", headers: { authorization: `Bearer ${"g".repeat(63)}x` } }))).status).toBe(401);
  expect((await handle(new Request("http://x/v1/command", { method: "POST", headers: { authorization: `Bearer ${guestKey}` } }))).status).toBe(404);
  expect((await handle(new Request("http://x/mcp", { headers: { authorization: `Bearer ${guestKey}` } }))).status).toBe(405);
});

test("through the public tunnel only issued keys work, never the machine key", async () => {
  const get = (key: string, headers = {}) => handle(new Request("http://x/mcp", { headers: { authorization: `Bearer ${key}`, ...headers } })).then((r) => r.status);
  const tunnel = { "tailscale-funnel-request": "?1", "x-forwarded-for": "203.0.113.9" };
  // 405: let in (it only takes POST).
  expect(await get(machineKey)).toBe(405);
  expect(await get(guestKey, tunnel)).toBe(405);
  expect(await get(machineKey, tunnel)).toBe(401);
});

test("a chat gets one server per machine, with the machine key and its own name", () => {
  const { servers, machines } = chatServers({ id: "abc", title: "Тест", project: "app" });
  // The name the developer gave a machine's MCP (made fit for tool names), else vovka-<machine>.
  expect(machines.map((m) => m.server)).toEqual(["vovka-sam-s-mac", "my-claude_linux"]);
  expect(servers["vovka-sam-s-mac"]!.url).toBe("http://127.0.0.1:47217/mcp");
  expect(servers["my-claude_linux"]!.url).toBe("http://100.100.2.2:47217/mcp");
  expect(servers["my-claude_linux"]!.headers!["x-vovka-title"]).toBe(encodeURIComponent("Тест"));
});

test("a guest key sees only its tools, and gets the chat's reply", async () => {
  const kim = await connect({ authorization: `Bearer ${guestKey}` });
  const names = (await kim.listTools()).tools.map((t) => t.name).sort();
  expect(names).toEqual(["describe_chat", "get_reply", "list_chats", "send_message"]);
  expect(text(await kim.callTool({ name: "list_chats", arguments: {} }))).toContain("ticket: ENG-7 “Refunds” (In Progress)");
  expect(text(await kim.callTool({ name: "list_chats", arguments: { project: "other" } }))).toContain("(no chats)");
  // Without `read`, the card leaves out pins other than the ticket and PRs.
  expect(text(await kim.callTool({ name: "describe_chat", arguments: { chat: "c0ffee00" } }))).not.toContain("notion.so");

  // The chat answers while Kim waits.
  const answer = kim.callTool({ name: "send_message", arguments: { chat: "c0ffee00", message: "status?", wait_seconds: 5 } });
  await Bun.sleep(50);
  const from = sent.at(-1)!.from!;
  expect(from.title).toBe("Kim");
  expect(from.chat).toBeUndefined();
  expect(replies.answer("someone-else", from.replyId!, "nope")).toContain("No message");
  expect(replies.answer(chat.id, from.replyId!, "All green")).toBeUndefined();
  expect(text(await answer)).toContain("All green");

  // A later answer waits for get_reply; nothing new answers "no answer yet".
  replies.answer(chat.id, from.replyId!, "Merged");
  expect(text(await kim.callTool({ name: "get_reply", arguments: { id: from.replyId!, wait_seconds: 0 } }))).toContain("Merged");
  expect(text(await kim.callTool({ name: "get_reply", arguments: { id: from.replyId!, wait_seconds: 0 } }))).toContain("No answer yet");

  const refused = await kim.callTool({ name: "start_chat", arguments: { project: "app", message: "x" } });
  expect(refused.isError).toBe(true);
});

test("the developer's chats get every tool and say who they are", async () => {
  const peer = await connect({
    authorization: `Bearer ${machineKey}`,
    "x-vovka-chat": "other-chat",
    "x-vovka-title": encodeURIComponent("Builder"),
    "x-vovka-machine": encodeURIComponent("linux box"),
  });
  const names = (await peer.listTools()).tools.map((t) => t.name).sort();
  expect(names).toEqual(["close_chat", "describe_chat", "interrupt_chat", "list_chats", "read_chat", "send_message", "start_chat", "update_chat"]);
  const r = await peer.callTool({ name: "send_message", arguments: { chat: chat.id, message: "done" } });
  expect(text(r)).toContain("Delivered");
  expect(sent.at(-1)!.from).toEqual({ chat: "other-chat", title: "Builder", machine: "linux box" });
});

test("a key limited to some chats sees only those, and the ones started for it", async () => {
  const robin = await connect({ authorization: `Bearer ${robinKey}` });
  const names = (await robin.listTools()).tools.map((t) => t.name).sort();
  expect(names).toEqual(["add_project", "close_chat", "describe_chat", "get_reply", "interrupt_chat", "list_chats", "read_chat", "send_message", "start_chat", "update_chat"]);
  const list = text(await robin.callTool({ name: "list_chats", arguments: {} }));
  expect(list).toContain("Robin manager");
  expect(list).not.toContain("Planning");
  // It may add the spare repository, which list_chats offers.
  expect(list).toContain("aren't projects yet (add_project): spare");
  const hidden = await robin.callTool({ name: "describe_chat", arguments: { chat: chat.id } });
  expect(hidden.isError).toBe(true);
});

test("manage starts chats only in its folders, with the developer's defaults, and they're its", async () => {
  const robin = await connect({ authorization: `Bearer ${robinKey}` });
  const outside = await robin.callTool({ name: "start_chat", arguments: { project: "app", message: "x" } });
  expect(outside.isError).toBe(true);
  expect(text(outside)).toContain("isn't in");
  const started = robin.callTool({ name: "start_chat", arguments: { project: "web", message: "Build the login page", wait_seconds: 0 } });
  const r = await started;
  expect(text(r)).toContain("Started chat");
  const c = created.at(-1)!;
  expect(c.permissionMode).toBe("auto");
  expect(c.effort).toBe("high");
  expect(c.grantedTo).toEqual(["robin"]);
  expect(c.from!.owner).toBe(true);
  // It now reaches that chat.
  expect(text(await robin.callTool({ name: "list_chats", arguments: {} }))).toContain("Build the login page");
});

test("a chat started by a chat a managing key reaches is that key's too", async () => {
  const fromManager = await connect({
    authorization: `Bearer ${machineKey}`,
    "x-vovka-chat": manager.id,
    "x-vovka-title": encodeURIComponent(manager.title),
    "x-vovka-machine": encodeURIComponent("Sam's Mac"),
  });
  await fromManager.callTool({ name: "start_chat", arguments: { project: "app", message: "Fix the API" } });
  expect(created.at(-1)!.grantedTo).toEqual(["robin"]);
  // A chat Robin doesn't reach starts one: it isn't Robin's.
  const fromOther = await connect({ authorization: `Bearer ${machineKey}`, "x-vovka-chat": chat.id, "x-vovka-title": "Planning" });
  await fromOther.callTool({ name: "start_chat", arguments: { project: "app", message: "Unrelated" } });
  expect(created.at(-1)!.grantedTo).toBeUndefined();
});

test("add_project takes repositories only inside the key's folders", async () => {
  const robin = await connect({ authorization: `Bearer ${robinKey}` });
  for (const bad of ["../etc", "/tmp/x", "~/x"]) {
    expect((await robin.callTool({ name: "add_project", arguments: { name: bad } })).isError).toBe(true);
  }
  expect(text(await robin.callTool({ name: "add_project", arguments: { name: "web" } }))).toContain("already a project");
  expect(text(await robin.callTool({ name: "add_project", arguments: { name: "spare" } }))).toContain("Added project spare");
  const missing = await robin.callTool({ name: "add_project", arguments: { name: "brand-new" } });
  expect(text(missing)).toContain("Set create");
  expect(existsSync(join(acme, "brand-new"))).toBe(false);
  expect(text(await robin.callTool({ name: "add_project", arguments: { name: "brand-new", create: true } }))).toContain("Added project brand-new");
  expect(existsSync(join(acme, "brand-new", ".git"))).toBe(true);
  // Kim has no manage: no add_project.
  const kim = await connect({ authorization: `Bearer ${guestKey}` });
  expect((await kim.listTools()).tools.map((t) => t.name)).not.toContain("add_project");
});

test("the machine's manager is for the machine's chats and keys that may do everything", async () => {
  const caretaker = { ...chat, id: "ca4e7a4e-0000-0000-0000-000000000000", title: "Manager", project: "manager", links: [], manager: true, refused: [{ id: "r1", at: "", toolName: "Bash", input: { command: "rm -rf /srv/old" } }] } as SessionSummary;
  const off = await connect({ authorization: `Bearer ${fullKey}` });
  expect(off.getInstructions()).not.toContain("manager");
  const none = await off.callTool({ name: "send_message", arguments: { chat: "manager", message: "Install ripgrep" } });
  expect(text(none)).toContain("has no manager");

  sessions.push(caretaker);
  try {
    const full = await connect({ authorization: `Bearer ${fullKey}` });
    expect(full.getInstructions()).toContain('with chat "manager" to have software installed');
    const list = text(await full.callTool({ name: "list_chats", arguments: {} }));
    expect(list).toContain("this machine's manager");
    expect(list).toContain("1 step(s) refused");
    void full.callTool({ name: "send_message", arguments: { chat: "manager", message: "Install ripgrep", wait_seconds: 0 } });
    for (let i = 0; i < 50 && sent.at(-1)?.sessionId !== caretaker.id; i++) await Bun.sleep(5);
    expect(sent.at(-1)!.sessionId).toBe(caretaker.id);
    expect(sent.at(-1)!.text).toContain("Install ripgrep");
    // It can't be closed from outside.
    const closed = await full.callTool({ name: "close_chat", arguments: { chat: "manager" } });
    expect(closed.isError).toBe(true);

    for (const key of [guestKey, robinKey]) {
      const other = await connect({ authorization: `Bearer ${key}` });
      expect(text(await other.callTool({ name: "list_chats", arguments: {} }))).not.toContain("this machine's manager");
      const refused = await other.callTool({ name: "send_message", arguments: { chat: "manager", message: "hi" } });
      expect(refused.isError).toBe(true);
      const byId = await other.callTool({ name: "send_message", arguments: { chat: caretaker.id, message: "hi" } });
      expect(byId.isError).toBe(true);
    }

    const inside = await connect({ authorization: `Bearer ${machineKey}`, "x-vovka-chat": chat.id, "x-vovka-title": "Planning", "x-vovka-machine": "Sam%27s%20Mac", "x-vovka-project": "app" });
    expect(text(await inside.callTool({ name: "list_chats", arguments: {} }))).toContain("this machine's manager");
  } finally {
    sessions.splice(sessions.indexOf(caretaker), 1);
  }
});
