// What the MCP says about a chat without its transcript: what it's on (status, ticket), what it has raised (PRs,
// stacks) and, for keys that may read, its other pins. Enough for another agent to tell whether the owner is
// already working on something.
import type { Link, PrStatus, SessionSummary, Ticket } from "./protocol";

/** "5m ago", "3h ago", "2d ago". */
export function ago(iso: string, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86_400)}d ago`;
}

export function ticketText(t: Ticket): string {
  return [t.id, t.title && `“${t.title}”`, t.state && `(${t.state})`].filter(Boolean).join(" ");
}

function prState(pr: PrStatus): string {
  const extra = [
    pr.state === "open" || pr.state === "draft" ? (pr.checks !== "none" ? `checks ${pr.checks}` : "") : "",
    pr.mergeable === "conflicting" ? "conflicts" : "",
    pr.review === "approved" ? "approved" : pr.review === "changes_requested" ? "changes requested" : "",
  ].filter(Boolean);
  return [pr.state, ...extra].join(", ");
}

const numberIn = (url: string) => url.match(/\/pull\/(\d+)/)?.[1];
/** Pins are often titled "#123 What it does": the number is said already. */
const untitled = (title: string) => title.replace(/^#\d+[:\s]+/, "");

/** A stack's PRs: each with its state when there are a few, else how many are in each state. */
function stackPrs(prs: { url: string; pr?: PrStatus }[], full: boolean): string {
  if (full || prs.length <= 5) return prs.map((p) => `#${p.pr?.number ?? numberIn(p.url) ?? "?"}${p.pr ? ` ${p.pr.state}` : ""}`).join(", ");
  const counts = new Map<string, number>();
  for (const p of prs) counts.set(p.pr?.state ?? "unchecked", (counts.get(p.pr?.state ?? "unchecked") ?? 0) + 1);
  return `${prs.length} PRs (${[...counts].map(([state, n]) => `${n} ${state}`).join(", ")})`;
}

/** A PR or stack pin in one line (with its link and every PR of a stack when `full`); undefined for other pins. */
export function prText(l: Link, full: boolean): string | undefined {
  const url = full ? ` ${l.url}` : "";
  if (l.kind === "pr") {
    const title = untitled(l.pr?.title ?? l.title);
    return `#${l.pr?.number ?? numberIn(l.url) ?? "?"} “${title}”${l.pr ? ` (${prState(l.pr)})` : ""}${url}`;
  }
  if (l.kind === "stack") {
    const prs = l.stack?.prs ?? [];
    return `stack “${l.title}”${l.stack ? ` (${l.stack.summary})` : ""}${prs.length ? `: ${stackPrs(prs, full)}` : ""}${url}`;
  }
  return undefined;
}

/** A chat in a few lines, for `list_chats`. */
export function chatLine(s: SessionSummary, me = false, now = Date.now()): string {
  const status = [s.state, s.phase, s.statusLine].filter(Boolean).join(" · ");
  const prs = s.links.map((l) => prText(l, false)).filter(Boolean);
  const extra = [
    s.manager ? `this machine's manager, in ${s.worktreePath}` : s.inProjectFolder ? `project folder${s.branch ? ` (${s.branch})` : ""}` : s.branch && `branch ${s.branch}`,
    `active ${ago(s.updatedAt, now)}`,
    s.pendingPermissions ? `${s.pendingPermissions} permission prompt(s) waiting for an answer` : "",
    s.refused?.length ? `${s.refused.length} step(s) refused by Claude's permission check, for a person to allow` : "",
    s.queued?.length ? `${s.queued.length} message(s) queued` : "",
    s.startedBy ? `started by “${s.startedBy.title}”${s.startedBy.chat ? ` (${s.startedBy.chat})` : ""}` : "",
    s.retro ? `retro of “${s.retro.title}”` : "",
  ].filter(Boolean);
  return [
    `- ${s.id} · ${s.project} · “${s.title}”${me ? " ← this chat" : ""}`,
    `  ${status}`,
    s.ticket ? `  ticket: ${ticketText(s.ticket)}` : "",
    prs.length ? `  PRs: ${prs.join(" · ")}` : "",
    `  ${extra.join(" · ")}`,
  ]
    .filter(Boolean)
    .join("\n");
}

/** One chat in full, for `describe_chat`: links to its ticket and PRs, and its other pins when `pins`. */
export function chatCard(s: SessionSummary, pins: boolean, now = Date.now()): string {
  const lines = [
    `# “${s.title}”`,
    `id ${s.id} · project ${s.project}${s.inProjectFolder ? ` · in the project folder${s.branch ? ` (${s.branch})` : ""}` : ` · branch ${s.branch}`}`,
    `state ${s.state} · phase ${s.phase}${s.statusLine ? ` · ${s.statusLine}` : ""}`,
    `started ${ago(s.createdAt, now)} · active ${ago(s.updatedAt, now)}${s.activeModel ?? s.model ? ` · model ${s.activeModel ?? s.model}` : ""}`,
  ];
  if (s.startedBy) lines.push(`started by “${s.startedBy.title}”${s.startedBy.chat ? ` (chat ${s.startedBy.chat} on ${s.startedBy.machine})` : " (with a key)"}`);
  if (s.pendingPermissions) lines.push(`${s.pendingPermissions} permission prompt(s) waiting for an answer`);
  if (s.refused?.length) lines.push(`${s.refused.length} step(s) refused by Claude's permission check, for a person to allow`);
  if (s.queued?.length) lines.push(`${s.queued.length} message(s) queued`);
  if (s.ticket) lines.push("", `## Ticket`, `${ticketText(s.ticket)}${s.ticket.url ? ` ${s.ticket.url}` : ""}`);
  const prs = s.links.map((l) => prText(l, true)).filter(Boolean);
  if (prs.length) lines.push("", "## PRs", ...prs.map((p) => `- ${p}`));
  const others = s.links.filter((l) => l.kind !== "pr" && l.kind !== "stack");
  if (pins && others.length) lines.push("", "## Other pins", ...others.map((l) => `- ${l.kind}: “${l.title}” ${l.url}`));
  if (!s.ticket && !prs.length) lines.push("", "No ticket or PR yet.");
  return lines.join("\n");
}
