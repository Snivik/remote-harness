// The in-process MCP server every session gets. Claude uses it to tell the sidebar what it's doing.
import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { LinkKind, Phase, type Ticket } from "@harness/protocol";

export interface ReportSink {
  status(phase: Phase, statusLine: string): void;
  ticket(ticket: Ticket): void;
  link(kind: LinkKind, title: string, url: string): void;
}

export const HARNESS_TOOL_NAMES = [
  "mcp__harness__report_status",
  "mcp__harness__report_ticket",
  "mcp__harness__post_link",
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
            "planning | writing_code | waiting_ci | babysitting_review (addressing PR review bots/comments) | blocked (needs the user) | idle | needs_cleanup (work merged; worktree/branch can go) | other",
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
    ],
  });
}

export const HARNESS_INSTRUCTIONS = `
# Agent harness
This session runs inside agent-harness. The user watches a dashboard instead of reading every message, so keep it current with the \`harness\` MCP tools:
- \`report_status\` on every phase change (planning, writing_code, waiting_ci, babysitting_review, blocked, idle, needs_cleanup) with a short present-tense status line. Use \`blocked\` whenever you need the user's input or a decision.
- \`report_ticket\` as soon as you know the issue-tracker ticket (e.g. Linear) you're working on, and again whenever you move it to another state.
- \`post_link\` for anything the user may want to open: a PR you opened, a running dashboard or preview URL, a plan or doc, a Slack thread, a claude.ai artifact.
These calls are cheap; prefer reporting too often over too rarely. You work in your own git worktree on your own branch.
`.trim();
