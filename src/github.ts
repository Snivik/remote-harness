// PR status for PR links, via the machine's own `gh` login.
import type { PrStatus, PrSummary, StackSummary } from "@harness/protocol";

const PR_URL = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d+)/;

export function prUrlIn(text: string): string | undefined {
  return text.match(PR_URL)?.[0];
}

/** A stack's state from its PRs' (undefined: not checked yet). See StackSummary. */
export function stackSummary(prs: (PrStatus | undefined)[]): StackSummary {
  if (!prs.length) return "open";
  const known = prs.filter((p): p is PrStatus => !!p);
  if (known.length === prs.length && known.every((p) => p.state === "merged")) return "merged";
  const open = known.filter((p) => p.state === "open" || p.state === "draft");
  if (open.some((p) => p.mergeable === "conflicting")) return "conflicting";
  if (open.some((p) => p.summary === "blocked")) return "blocked";
  if (open.some((p) => p.state === "draft")) return "draft";
  if (known.length < prs.length || open.some((p) => p.summary === "pending")) return "pending";
  if (!open.length) return known.every((p) => p.state === "closed") ? "closed" : "merged";
  return open.every((p) => p.summary === "ready") ? "ready" : "open";
}

export function prNumber(url: string): number | undefined {
  const n = url.match(PR_URL)?.[1];
  return n ? Number(n) : undefined;
}

interface GhCheck {
  status?: string; // CheckRun: QUEUED | IN_PROGRESS | COMPLETED
  conclusion?: string; // CheckRun: SUCCESS | FAILURE | NEUTRAL | SKIPPED | CANCELLED | TIMED_OUT | ACTION_REQUIRED
  state?: string; // StatusContext: SUCCESS | FAILURE | ERROR | PENDING | EXPECTED
}

interface GhPr {
  number: number;
  title: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  mergeStateStatus: string; // CLEAN | BLOCKED | BEHIND | DIRTY | UNSTABLE | HAS_HOOKS | DRAFT | UNKNOWN
  reviewDecision: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | "" | null;
  statusCheckRollup: GhCheck[] | null;
}

const FAILED = new Set(["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"]);

function checksOf(rollup: GhCheck[] | null): PrStatus["checks"] {
  if (!rollup?.length) return "none";
  let pending = false;
  for (const c of rollup) {
    const outcome = c.conclusion || c.state || "";
    if (FAILED.has(outcome)) return "failing";
    if ((c.status && c.status !== "COMPLETED") || outcome === "PENDING" || outcome === "EXPECTED") pending = true;
  }
  return pending ? "pending" : "passing";
}

export function summarise(pr: GhPr): PrStatus {
  const state: PrStatus["state"] =
    pr.state === "MERGED" ? "merged" : pr.state === "CLOSED" ? "closed" : pr.isDraft ? "draft" : "open";
  const checks = checksOf(pr.statusCheckRollup);
  const mergeable = pr.mergeable === "MERGEABLE" ? "mergeable" : pr.mergeable === "CONFLICTING" ? "conflicting" : "unknown";
  const review =
    pr.reviewDecision === "APPROVED"
      ? "approved"
      : pr.reviewDecision === "CHANGES_REQUESTED"
        ? "changes_requested"
        : pr.reviewDecision === "REVIEW_REQUIRED"
          ? "review_required"
          : undefined;

  let summary: PrSummary = state;
  if (state === "open") {
    if (checks === "failing" || mergeable === "conflicting" || review === "changes_requested" || pr.mergeStateStatus === "DIRTY") {
      summary = "blocked";
    } else if (checks === "pending") {
      summary = "pending";
    } else if (pr.mergeStateStatus === "CLEAN" || (mergeable === "mergeable" && review !== "review_required")) {
      summary = "ready";
    } else {
      summary = "open";
    }
  }
  return { number: pr.number, title: pr.title, state, checks, mergeable, review, summary, checkedAt: new Date().toISOString() };
}

/** Undefined when gh is missing, not logged in, or can't see the repo. */
export async function fetchPr(url: string): Promise<PrStatus | undefined> {
  try {
    const proc = Bun.spawn(
      ["gh", "pr", "view", url, "--json", "number,title,state,isDraft,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup"],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    if (code !== 0) return undefined;
    return summarise(JSON.parse(out) as GhPr);
  } catch {
    return undefined;
  }
}
