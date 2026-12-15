import { expect, test } from "bun:test";
import type { SessionSummary } from "@harness/protocol";
import { ago, chatCard, chatLine } from "./overview";

const now = Date.parse("2026-12-11T12:00:00Z");
const chat = {
  id: "abc",
  title: "Refunds API",
  project: "acme",
  branch: "eng-412-refunds",
  state: "running",
  phase: "writing_code",
  statusLine: "Adding the refund endpoint",
  createdAt: "2026-12-11T09:00:00Z",
  updatedAt: "2026-12-11T11:55:00Z",
  ticket: { id: "ENG-412", title: "Refunds", state: "In Progress", url: "https://linear.app/x/issue/ENG-412" },
  links: [
    { kind: "pr", title: "Refunds API", url: "https://github.com/o/r/pull/12", at: "", pr: { number: 12, title: "Refunds API", state: "open", checks: "failing", mergeable: "conflicting", summary: "blocked", checkedAt: "" } },
    { kind: "stack", title: "Billing stack", url: "https://github.com/o/r/pull/13", at: "", stack: { summary: "draft", prs: [{ url: "https://github.com/o/r/pull/13" }, { url: "https://github.com/o/r/pull/14", pr: { number: 14, state: "draft", checks: "none", mergeable: "unknown", summary: "draft", checkedAt: "" } }] } },
    { kind: "plan", title: "Refunds plan", url: "https://notion.so/plan", at: "" },
  ],
} as unknown as SessionSummary;

test("a big stack is counted, and titles don't repeat the number", async () => {
  const { prText } = await import("./overview");
  const prs = Array.from({ length: 8 }, (_, i) => ({ url: `https://github.com/o/r/pull/${i}`, pr: { number: i, state: i < 6 ? "merged" : "open" } }));
  const stack = { kind: "stack", title: "Big", url: "u", at: "", stack: { summary: "open", prs } } as never;
  expect(prText(stack, false)).toBe("stack “Big” (open): 8 PRs (6 merged, 2 open)");
  expect(prText(stack, true)).toContain("#7 open");
  expect(prText({ kind: "pr", title: "#12156 Close a ticket", url: "https://github.com/o/r/pull/12156", at: "" } as never, false)).toBe("#12156 “Close a ticket”");
});

test("ago", () => {
  expect(ago("2026-12-11T11:59:30Z", now)).toBe("just now");
  expect(ago("2026-12-11T11:55:00Z", now)).toBe("5m ago");
  expect(ago("2026-12-09T12:00:00Z", now)).toBe("2d ago");
});

test("a chat's line says its ticket and PRs, without links", () => {
  const line = chatLine(chat, false, now);
  expect(line).toContain("ticket: ENG-412 “Refunds” (In Progress)");
  expect(line).toContain("PRs: #12 “Refunds API” (open, checks failing, conflicts) · stack “Billing stack” (draft): #13, #14 draft");
  expect(line).toContain("branch eng-412-refunds · active 5m ago");
  expect(line).not.toContain("https://");
});

test("a chat's card links its ticket and PRs, and other pins only when allowed", () => {
  const card = chatCard(chat, false, now);
  expect(card).toContain("https://linear.app/x/issue/ENG-412");
  expect(card).toContain("- #12 “Refunds API” (open, checks failing, conflicts) https://github.com/o/r/pull/12");
  expect(card).not.toContain("notion.so");
  expect(chatCard(chat, true, now)).toContain("- plan: “Refunds plan” https://notion.so/plan");
});
