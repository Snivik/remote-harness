// A machine with no app: keys issued here, memory in files, and callers who are the only ones there to answer.
// In a process of its own (see `bun test` in package.json), as hearing from an app once changes all of this.
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Command, PermissionRequest, SessionSummary } from "./protocol";

const home = mkdtempSync(join(tmpdir(), "harness-alone-"));
process.env.HARNESS_HOME = join(home, "state");
const { accessHandler, hasApp, hashKey, serverName, startAccess, syncAccess } = await import("./access");
const { claudeCommand, issueKey, removeKey, addresses } = await import("./keys");
const { mcpRespond, Replies, fromSender } = await import("./mcp");
const { legacyProjectMemory, memoryPrompt, remember, projectMemory, syncMemory } = await import("./memory");
const { paths, readEnv, setEnv } = await import("./config");
const { sessionInstructions } = await import("./tools");
const { createWorktree, initRepo } = await import("./git");

const sessions: SessionSummary[] = [];
const permissions: PermissionRequest[] = [];
const seen: Command[] = [];
const replies = new Replies();
const projects = [{ name: "workspace", repoPath: join(home, "workspace"), base: "", permissionMode: "default" }];
/** What the stand-in chat does with each message. */
let onSend: (replyId: string, chat: string) => void = () => {};

const handle = accessHandler((req, caller) =>
  mcpRespond(req, caller, {
    machineName: () => "My VPS",
    replies,
    handle: async (c) => {
      seen.push(c);
      if (c.type === "sessions.list") return { sessions, permissions };
      if (c.type === "projects.list") return { projects };
      if (c.type === "repos.find") return { repos: [] };
      if (c.type === "worker.info") return { worker: { name: "vps", platform: "linux-x64", projects } };
      if (c.type === "projects.add") {
        const p = { name: c.name, repoPath: c.repoPath, base: existsSync(join(c.repoPath, ".git")) ? "main" : "", permissionMode: "default" };
        projects.push(p);
        return { project: p };
      }
      if (c.type === "session.create") {
        const s = { id: `${sessions.length}a11ce00-0000`, title: c.prompt, project: c.project, state: "running", phase: "working", links: [], branch: "", inProjectFolder: true, grantedTo: c.grantedTo, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } as unknown as SessionSummary;
        sessions.push(s);
        setTimeout(() => onSend(c.from!.replyId!, s.id), 20);
        return { session: s };
      }
      if (c.type === "session.send") {
        setTimeout(() => onSend(c.from!.replyId!, c.sessionId), 20);
        return {};
      }
      if (c.type === "permission.respond") {
        const [asked] = permissions.splice(0);
        setTimeout(() => replies.answer(asked!.sessionId, replies.waiting(asked!.sessionId, seenKey)!, c.allow ? "Done." : `Not done: ${c.message}`), 20);
        return {};
      }
      throw new Error(`unexpected ${c.type}`);
    },
  }),
);
let seenKey = "";

async function rpc(key: string, method: string, params: object, headers: Record<string, string> = {}) {
  const r = await handle(
    new Request("http://127.0.0.1/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
  );
  return { status: r.status, body: (await r.json()) as any };
}
const call = async (key: string, name: string, args: object) => {
  const { body } = await rpc(key, "tools/call", { name, arguments: args });
  return body.result as { content: { text: string }[]; isError?: boolean };
};
const keyId = (name: string) => (JSON.parse(readFileSync(paths.keys, "utf8")) as { keys: { id: string; name: string }[] }).keys.find((k) => k.name === name)!.id;

startAccess("My VPS");
const full = issueKey({ name: "robin", folders: [join(home, "workspace")] });
seenKey = keyId("robin");

test("keys are issued here, kept as hashes for this user only, and stop working when removed", async () => {
  expect(hasApp()).toBe(false);
  expect(full).toMatch(/^rh_[\w-]{43}$/);
  expect(readFileSync(paths.keys, "utf8")).not.toContain(full);
  expect(statSync(paths.keys).mode & 0o777).toBe(0o600);
  expect(() => issueKey({ name: "robin" })).toThrow("already");
  const other = issueKey({ name: "kim", caps: ["see"] });
  expect((await rpc(other, "tools/list", {})).body.result.tools.map((t: { name: string }) => t.name)).toEqual(["list_chats", "describe_chat"]);
  removeKey("kim");
  expect((await rpc(other, "tools/list", {})).status).toBe(401);
  expect(() => removeKey("kim")).toThrow("There are: robin");
});

test("the machine's own key never works through the public address, an issued one does", async () => {
  const { machineKey } = JSON.parse(readFileSync(paths.keys, "utf8")) as { machineKey: string };
  const funnel = { "tailscale-funnel-request": "?1" };
  expect((await rpc(machineKey, "tools/list", {})).status).toBe(200);
  expect((await rpc(machineKey, "tools/list", {}, funnel)).status).toBe(401);
  expect((await rpc(full, "tools/list", {}, funnel)).status).toBe(200);
});

test("names and commands to connect with say nothing of an app", async () => {
  expect(serverName("My VPS")).toBe("my-vps");
  expect(claudeCommand("My VPS", "https://x/mcp", "rh_k")).toBe('claude mcp add --transport http --scope user my-vps https://x/mcp --header "Authorization: Bearer rh_k"');
  expect(addresses({ tunnel: { url: "https://x/mcp" }, peer: { port: 1, addresses: ["100.64.0.1"] } }).map((a) => a.reach)).toEqual(["internet", "tailnet", "machine"]);
  const { body } = await rpc(full, "tools/list", {});
  const text = JSON.stringify(body) + sessionInstructions(true, false) + fromSender({ title: "robin", replyId: "r1", owner: true }, "hi") + memoryPrompt("workspace");
  expect(text).not.toMatch(/vovka|developer/i);
  expect(text).toContain("answer_request");
});

test("a chat starts in the only project without naming it, and its answer comes back", async () => {
  onSend = (id, chat) => replies.answer(chat, id, "Hello back.");
  const r = await call(full, "start_chat", { message: "Hello" });
  expect(r.content[0]!.text).toContain("Hello back.");
  expect(seen.findLast((c) => c.type === "session.create")).toMatchObject({ project: "workspace", from: { owner: true } });
});

test("a turn that ends without an answer says so at once, with Claude's last words or what went wrong", async () => {
  onSend = (id) => replies.ended(id, { text: "The report is in out.md", failed: false });
  const quiet = await call(full, "send_message", { chat: sessions[0]!.id, message: "Write it" });
  expect(quiet.content[0]!.text).toContain("The report is in out.md");
  onSend = (id) => replies.ended(id, { text: "Not logged in · Please run /login", failed: true });
  const failed = await call(full, "send_message", { chat: sessions[0]!.id, message: "Again" });
  expect(failed.isError).toBe(true);
  expect(failed.content[0]!.text).toContain("Not logged in");
  // A key that may not read chats doesn't get its words.
  const asker = issueKey({ name: "asker", caps: ["see", "ask"] });
  onSend = (id) => replies.ended(id, { text: "private thoughts", failed: false });
  const blind = await call(asker, "send_message", { chat: sessions[0]!.id, message: "Hm?" });
  expect(blind.content[0]!.text).not.toContain("private thoughts");
  expect(blind.content[0]!.text).toContain("without sending an answer");
});

test("a permission prompt reaches the caller, who answers it and then gets the result", async () => {
  onSend = (_, chat) => {
    permissions.push({ sessionId: chat, requestId: "abcd1234-0000", toolName: "Bash", input: { command: "rm -rf build" } } as PermissionRequest);
    replies.nudge(chat);
  };
  const asked = await call(full, "send_message", { chat: sessions[0]!.id, message: "Clean up", wait_seconds: 5 });
  expect(asked.content[0]!.text).toContain("to run: rm -rf build");
  const allowed = await call(full, "answer_request", { chat: sessions[0]!.id, wait_seconds: 5 });
  expect(allowed.content[0]!.text).toContain("Allowed");
  expect(allowed.content[0]!.text).toContain("Done.");
  expect(seen.findLast((c) => c.type === "permission.respond")).toMatchObject({ requestId: "abcd1234-0000", allow: true });
});

test("a question reaches the caller with its options, and needs an answer", async () => {
  onSend = (_, chat) => {
    permissions.push({ sessionId: chat, requestId: "beef5678-0000", toolName: "AskUserQuestion", input: { questions: [{ question: "Which colour?", options: [{ label: "Red" }, { label: "Blue" }] }] } } as unknown as PermissionRequest);
    replies.nudge(chat);
  };
  const asked = await call(full, "send_message", { chat: sessions[0]!.id, message: "Paint it", wait_seconds: 5 });
  expect(asked.content[0]!.text).toContain("Which colour?");
  expect(asked.content[0]!.text).toContain("- Blue");
  expect((await call(full, "answer_request", { chat: sessions[0]!.id })).isError).toBe(true);
  await call(full, "answer_request", { chat: sessions[0]!.id, answers: { "Which colour?": "Blue" }, wait_seconds: 5 });
  expect(seen.findLast((c) => c.type === "permission.respond")).toMatchObject({ answers: { "Which colour?": "Blue" } });
});

test("projects can be plain folders or repositories, made on a machine where git knows nobody", async () => {
  mkdirSync(join(home, "workspace"), { recursive: true });
  const before = { ...process.env };
  Object.assign(process.env, { HOME: home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" });
  try {
    expect((await call(full, "add_project", { name: "notes", create: true, git: false })).content[0]!.text).toContain("plain folder");
    expect(existsSync(join(home, "workspace/notes/.git"))).toBe(false);
    const repo = join(home, "workspace/code");
    await initRepo(repo);
    // No origin: branches from what's there, with nothing to warn about.
    const { dir, note } = await createWorktree({ name: "code", repoPath: repo, base: "main", permissionMode: "default" }, "try/it");
    expect(existsSync(dir)).toBe(true);
    expect(note).toBeUndefined();
  } finally {
    process.env = before;
  }
});

test("memory and instructions live in files", () => {
  remember("workspace", "Use uv for Python");
  expect(projectMemory("workspace")).toContain("Use uv for Python");
  expect(existsSync(paths.updates)).toBe(false);
  writeFileSync(paths.instructions, "Answer in French.");
  expect(memoryPrompt("workspace")).toContain("Answer in French.");
});

test("the service's variables are for this user only", () => {
  setEnv("ANTHROPIC_API_KEY", "sk-ant-x");
  setEnv("OTHER", "a=b");
  setEnv("ANTHROPIC_API_KEY", undefined);
  expect(readEnv()).toEqual({ OTHER: "a=b" });
  expect(statSync(paths.env).mode & 0o777).toBe(0o600);
});

// Last: from here on this process has an app.
test("an app that takes the machine over leaves its keys and instructions working, and gets its memory", async () => {
  const theirs = `vk_${"a".repeat(40)}`;
  const machineKey = "m".repeat(40);
  const old = (JSON.parse(readFileSync(paths.keys, "utf8")) as { machineKey: string }).machineKey;
  syncAccess({ machineKey, self: { id: "m1", name: "VPS" }, peers: [], keys: [{ id: "k1", name: "theirs", hash: hashKey(theirs), caps: ["see"] }] } as never);
  expect(hasApp()).toBe(true);
  for (const key of [full, theirs, machineKey]) expect((await rpc(key, "tools/list", {})).status).toBe(200);
  expect((await rpc(old, "tools/list", {})).status).toBe(401);
  expect(serverName("My VPS")).toBe("vovka-my-vps");
  // Keys made here afterwards work too, and can be removed.
  const later = issueKey({ name: "later" });
  expect((await rpc(later, "tools/list", {})).status).toBe(200);
  removeKey("later");
  expect((await rpc(later, "tools/list", {})).status).toBe(401);

  expect(legacyProjectMemory("workspace")).toContain("Use uv for Python");
  syncMemory({ developer: "Keep it short.", projects: { workspace: "- From the app" } });
  const prompt = memoryPrompt("workspace");
  for (const part of ["Keep it short.", "Answer in French.", "From the app"]) expect(prompt).toContain(part);
});
