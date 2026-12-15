import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Command, SessionSummary } from "@harness/protocol";

process.env.HARNESS_HOME ??= mkdtempSync(join(tmpdir(), "harness-mcp-"));
const { accessHandler, chatServers, hashKey, isTailnet, serverName, syncAccess } = await import("./access");
const { mcpRespond, Replies } = await import("./mcp");

const machineKey = "m".repeat(64);
const guestKey = "g".repeat(64);
syncAccess({
  machineKey,
  self: { id: "mac", name: "Sam's Mac" },
  peers: [
    { id: "mac", name: "Sam's Mac", address: { port: 47217, addresses: ["100.100.1.1"] } },
    { id: "box", name: "linux box", address: { port: 47217, addresses: ["100.100.2.2", "fd7a:115c:a1e0::2"] }, mcp: "my claude__linux!" },
  ],
  keys: [{ id: "kim", name: "Kim", hash: hashKey(guestKey), caps: ["see", "ask"] }],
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
const sent: Extract<Command, { type: "session.send" }>[] = [];
const replies = new Replies();
const handle = accessHandler((req, caller) =>
  mcpRespond(req, caller, {
    machineName: () => "Sam's Mac",
    replies,
    handle: async (c) => {
      if (c.type === "sessions.list") return { sessions: [chat] };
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
