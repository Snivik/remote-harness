import { expect, test } from "bun:test";
import type { LoggedMessage } from "@harness/protocol";
import { digest } from "./digest";

let seq = 0;
const at = "2026-12-11T10:00:00.000Z";
const entry = (message: unknown): LoggedMessage => ({ seq: ++seq, at, message });
const user = (text: string, from?: unknown) => entry({ type: "user", harness: true, message: { role: "user", content: text }, ...(from ? { from } : {}) });
const reply = (...content: unknown[]) => entry({ type: "assistant", parent_tool_use_id: null, message: { content } });

test("a digest names who wrote, what Claude said and the tools it used", () => {
  const log = [
    user("old one"),
    reply({ type: "text", text: "old reply" }),
    user("Test the login page in a browser", { chat: "abc", title: "Plan auth", machine: "linux-box" }),
    reply({ type: "tool_use", name: "Bash", input: { command: "bun dev\nmore" } }),
    entry({ type: "assistant", parent_tool_use_id: "t1", message: { content: [{ type: "text", text: "subagent chatter" }] } }),
    reply({ type: "text", text: "It works." }, { type: "tool_use", name: "mcp__harness__send_message", input: { chat: "abc" } }),
  ];
  const text = digest(log, 1);
  expect(text).toContain("from chat “Plan auth” (abc on linux-box)");
  expect(text).toContain("Test the login page");
  expect(text).toContain("Bash: bun dev");
  expect(text).toContain("send_message: abc");
  expect(text).toContain("It works.");
  expect(text).not.toContain("subagent chatter");
  expect(text).not.toContain("old one");
  expect(digest(log, 5)).toContain("from the user");
  expect(digest([])).toBe("(nothing said in this chat yet)");
});
