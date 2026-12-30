// The in-process MCP server every session gets. Claude uses it to tell the sidebar what it's doing.
import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { LinkColour, LinkIcon, LinkKind, Phase, type Ticket } from "./protocol";
import { hasApp } from "./access";

/** What Claude pins: see `post_link`. */
export interface NewLink {
  kind: LinkKind;
  title: string;
  url: string;
  prs?: string[];
  icon?: LinkIcon;
  colour?: LinkColour;
}

export interface ReportSink {
  status(phase: Phase, statusLine: string): void;
  ticket(ticket: Ticket): void;
  link(link: NewLink): void;
  /** Unpin the link with this URL; false when there's none. */
  unlink(url: string): boolean;
  /** What's pinned now. */
  links(): { title: string; url: string }[];
  remember(note: string, everywhere: boolean): void;
  rewriteMemory(memory: string): void;
  /** Answer a message from a key (`reply-id`); an error when there's no such message to this chat. */
  reply(id: string, message: string): string | undefined;
}

export const HARNESS_TOOL_NAMES = [
  "mcp__harness__report_status",
  "mcp__harness__report_ticket",
  "mcp__harness__post_link",
  "mcp__harness__unpin_link",
  "mcp__harness__remember",
  "mcp__harness__rewrite_project_memory",
  "mcp__harness__reply",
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
        "Pin a link in the user's sidebar for this session. Pick the kind: pr (one GitHub PR: shown in its state's colour, kept up to date), stack (stacked PRs as one pin: list them all in `prs`, bottom first; shown with the stack's state: conflicting, ready to merge, draft, all merged…), slack (a thread), doc, plan, dashboard (a running dashboard or preview), artifact (claude.ai), web (any other web page), other (anything else: pick an `icon` and optionally a `colour`). Pin a stack instead of its PRs one by one, and unpin PR pins it replaces. Post each useful link once; re-posting the same URL updates it.",
        {
          kind: LinkKind,
          title: z.string().max(80),
          url: z.string().url(),
          prs: z.array(z.string().url()).optional().describe("kind stack: the URL of every PR in the stack, bottom first"),
          icon: LinkIcon.optional().describe("kind other: the icon"),
          colour: LinkColour.optional().describe("kind other: an outline colour (none: plain)"),
        },
        async (link) => {
          if (link.kind === "stack" && !link.prs?.length && !/\/pull\/\d+/.test(link.url)) {
            return { ...ok("A stack needs `prs`: the URL of each PR in it, bottom first."), isError: true };
          }
          sink.link(link);
          return ok("link pinned");
        },
      ),
      tool(
        "unpin_link",
        "Remove a link you pinned earlier from the user's sidebar, by its URL: a PR that was closed or folded into another, a preview that's gone, a superseded doc or plan. Keep pins to what's still worth opening.",
        { url: z.string().describe("The pinned link's URL, exactly as pinned") },
        async ({ url }) => {
          if (sink.unlink(url)) return ok("link unpinned");
          const pinned = sink.links();
          const list = pinned.length ? pinned.map((l) => `- ${l.title}: ${l.url}`).join("\n") : "(nothing is pinned)";
          return { ...ok(`No pinned link has that URL. Pinned now:\n${list}`), isError: true };
        },
      ),
      tool(
        "remember",
        "Save one durable fact about this project for every future session, on every machine it's worked on from: tools and commands to use, how auth works, test/build commands, conventions, gotchas and their fixes. Not task progress. Set everywhere: false for a fact true only on this machine (a local path, what's installed or signed in here).",
        {
          note: z.string().min(3).max(500).describe("One specific fact, e.g. 'Use gh for GitHub (PRs, checks); raw git push needs the SSH remote'"),
          everywhere: z.boolean().optional().describe("Default true: the fact goes to this project's memory on the owner's other machines too. false: only this machine."),
        },
        async ({ note, everywhere }) => {
          sink.remember(note, everywhere ?? true);
          return ok(everywhere === false ? "saved to this machine's project memory" : "saved to the project memory, on every machine with this project");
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
      tool(
        "reply",
        "Answer a message from someone with a key to this machine (it arrived as <message from=… reply-id=…>). They see only this answer, nothing else of this chat, so make it complete; you may answer the same message more than once (say, once now and again when the work is done).",
        { id: z.string().describe("The message's reply-id"), message: z.string().min(1) },
        async ({ id, message }) => {
          const error = sink.reply(id, message);
          return error ? { ...ok(error), isError: true } : ok("answer sent");
        },
      ),
    ],
  });
}

/** Where this chat works, and what it shares with others there. */
function place(inFolder: boolean, repo: boolean): string {
  if (!repo) {
    return `
## Where this chat works
In a plain folder, not a git repository: nothing here is versioned, so there's no undo. Other chats may be working in the same folder; leave files you didn't make alone unless they're part of what you were asked to do.`.trim();
  }
  if (!inFolder) return "You work in your own git worktree on your own branch.";
  return `
## This chat runs in the project's own folder
It isn't a worktree of its own: no branch was made for it, and closing the chat leaves the folder and its branches as they are. Other chats work in worktrees that share this repository's \`.git\`; \`~/.agent-harness/sessions.json\` lists them all (\`worktreePath\`, \`branch\`). Never remove, reset or prune those worktrees or delete their branches, and don't run \`git gc --prune=now\` while they're open. If you switch branches here, say so, and don't leave uncommitted changes behind.`.trim();
}

/** With an app, someone watches a dashboard; without one, whoever wrote sees only what's sent back. */
const WATCHED = `
# Vovka
This session runs inside Vovka, a harness for agentic development. The user watches a dashboard instead of reading every message, so keep it current with the \`harness\` MCP tools:
- \`report_status\` on every phase change (planning, writing_code, waiting_ci, babysitting_review, blocked, idle, needs_cleanup, done) with a short present-tense status line. Use \`blocked\` whenever you need the user's input or a decision, and \`done\` once the work is finished (merged, cleaned up) and nothing is left to do.
- \`report_ticket\` as soon as you know the issue-tracker ticket (e.g. Linear) you're working on, and again whenever you move it to another state.
- \`post_link\` for anything the user may want to open: a PR you opened (stacked PRs as one \`stack\` pin), a running dashboard or preview URL, a plan or doc, a Slack thread, a claude.ai artifact.
- \`unpin_link\` when a pinned link stops being useful (a PR closed or replaced by another, a stopped preview, a superseded doc), so the pins show only what's current.
These calls are cheap; prefer reporting too often over too rarely.`.trim();

const UNATTENDED = `
# How this session is used
It runs as a service on a remote machine, with nobody at the screen. Whoever works with it writes over MCP: their messages arrive as \`<message from=… reply-id=…>\`, and they see only what you send back with the \`harness\` MCP server's \`reply\` tool. So:
- Answer every message with \`reply\`, complete in itself: results, where files are, what went wrong. For long work, answer once at the start with your plan and again when it's done.
- When you need a decision or something only they have, ask with \`reply\` and end your turn; their answer is the next message.
- \`report_status\` when what you're doing changes, in one short present-tense line: it's what they see when they list the chats. \`blocked\` when you're waiting on them, \`done\` when nothing is left to do.
- \`post_link\` for pages worth opening (a pull request, a preview, a document), and \`report_ticket\` when the work belongs to one.`.trim();

/** What a session is told about where it runs and how to report. */
export const sessionInstructions = (inFolder: boolean, repo: boolean): string => `${hasApp() ? WATCHED : UNATTENDED}\n\n${place(inFolder, repo)}`;
