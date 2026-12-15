import { expect, test } from "bun:test";
import type { PrStatus } from "@harness/protocol";
import { stackSummary } from "./github";

const pr = (over: Partial<PrStatus>): PrStatus => ({ number: 1, state: "open", checks: "passing", mergeable: "mergeable", summary: "ready", checkedAt: "", ...over });

test("a stack's state comes from its PRs", () => {
  expect(stackSummary([pr({ state: "merged", summary: "merged" }), pr({ state: "merged", summary: "merged" })])).toBe("merged");
  expect(stackSummary([pr({ state: "merged", summary: "merged" }), pr({ mergeable: "conflicting", summary: "blocked" })])).toBe("conflicting");
  expect(stackSummary([pr({ state: "draft", summary: "draft" }), pr({})])).toBe("draft");
  expect(stackSummary([pr({ state: "merged", summary: "merged" }), pr({}), pr({})])).toBe("ready");
  expect(stackSummary([pr({}), undefined])).toBe("pending");
  expect(stackSummary([pr({ summary: "open" }), pr({})])).toBe("open");
});
