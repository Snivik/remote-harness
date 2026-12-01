// The in-process MCP server every session gets. Claude uses it to tell the sidebar what it's doing.
import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { LinkKind, Phase, type Ticket } from "@harness/protocol";

export interface ReportSink {
  status(phase: Phase, statusLine: string): void;
  ticket(ticket: Ticket): void;
  link(kind: LinkKind, title: string, url: string): void;
  remember(note: string): void;
  rewriteMemory(memory: string): void;
}

export const HARNESS_TOOL_NAMES = [
  "mcp__harness__report_status",
  "mcp__harness__report_ticket",
  "mcp__harness__post_link",
  "mcp__harness__remember",
  "mcp__harness__rewrite_project_memory",
];

const ok = (text: string) => ({ content: [{ type: "text" as const, text }] });

export function harnessServer(sink: ReportSink) {
  return createSdkMcpServer({
    name: "harness",
    version: "0.1.0",
    // Load the tool schemas up front so Claude doesn't need a ToolSearch round trip to find them.
    alwaysLoad: true,
    tools: [
      tool(
        "report_status",
        "Tell the user's dashboard what phase this session is in and a one-line status. Call it whenever the phase changes or the status line would read differently.",
        {
          phase: Phase.describe(
            "planning | writing_code | waiting_ci | babysitting_review (addressing PR review bots/comments) | blocked (needs the user) | idle | needs_cleanup (work merged; worktree/branch can go) | done (finished and cleaned up; nothing left to do) | other",
          ),
          status_line: z.string().max(140).describe("Short present-tense line, e.g. 'Fixing flaky auth test on CI run #2'"),
        },
        async ({ phase, status_line }) => {
          sink.status(phase, status_line);
          return ok("status recorded");
        },
      ),
      tool(
        "report_ticket",
        "Record which issue-tracker ticket (e.g. Linear ENG-123) this session is working on, and its current state. Call it when you learn the ticket and whenever you change its state.",
        {
          id: z.string().describe("Ticket identifier, e.g. ENG-123"),
          title: z.string().optional(),
          state: z.string().optional().describe("Tracker state, e.g. In Progress, In Review, Done"),
          url: z.string().url().optional(),
        },
        async (ticket) => {
          sink.ticket(ticket);
          return ok("ticket recorded");
        },
      ),
      tool(
        "post_link",
        "Pin a link in the user's sidebar for this session: a running dashboard or preview, a plan, a Slack thread, a doc, a PR, a claude.ai artifact. Post each useful link once; re-posting the same URL updates its title.",
        {
          kind: LinkKind,
          title: z.string().max(80),
          url: z.string().url(),
        },
        async ({ kind, title, url }) => {
          sink.link(kind, title, url);
          return ok("link pinned");
        },
      ),
      tool(
        "remember",
        "Save one durable fact about this project for every future session here: tools and commands to use, how auth works, test/build commands, conventions, gotchas and their fixes. Not task progress.",
        { note: z.string().min(3).max(500).describe("One specific fact, e.g. 'Use gh for GitHub (PRs, checks); git push over SSH fails on this machine'") },
        async ({ note }) => {
          sink.remember(note);
          return ok("saved to the project memory");
        },
      ),
      tool(
        "rewrite_project_memory",
        "Replace this project's whole memory with a consolidated version: everything still true, merged and grouped, stale or task-specific items dropped. Use when the memory is long or out of date.",
        { memory: z.string().max(30_000).describe("The full new memory, markdown: short facts grouped under headings") },
        async ({ memory }) => {
          sink.rewriteMemory(memory);
          return ok("project memory replaced (the previous version is kept)");
        },
      ),
    ],
  });
}

export const HARNESS_INSTRUCTIONS = `
# Vovka
This session runs inside Vovka, a harness for agentic development. The user watches a dashboard instead of reading every message, so keep it current with the \`harness\` MCP tools:
- \`report_status\` on every phase change (planning, writing_code, waiting_ci, babysitting_review, blocked, idle, needs_cleanup, done) with a short present-tense status line. Use \`blocked\` whenever you need the user's input or a decision, and \`done\` once the work is finished (merged, cleaned up) and nothing is left to do.
- \`report_ticket\` as soon as you know the issue-tracker ticket (e.g. Linear) you're working on, and again whenever you move it to another state.
- \`post_link\` for anything the user may want to open: a PR you opened, a running dashboard or preview URL, a plan or doc, a Slack thread, a claude.ai artifact.
These calls are cheap; prefer reporting too often over too rarely. You work in your own git worktree on your own branch.
`.trim();
