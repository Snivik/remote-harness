// Retros: when a chat is finished, a new chat reads its transcript and looks at what went wrong. Each problem
// becomes a note; the app keeps the notes (not the machines) and hands them all to the next retro, so a
// problem seen in two chats becomes a proposal for the developer's preferences, which they accept or not in
// the retro chat. The retro also checks the preferences against what the developer asked for this time.
//
// What a retro produces for the app (notes, new preferences) waits in `paths.updates` until the app
// confirms it has it: the app may be disconnected while a retro runs.
import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import type { ClientUpdate, LoggedMessage, RetroNote, SessionSummary } from "@harness/protocol";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { paths, readJson, writeJson } from "./config";
import { EventLog } from "./eventlog";

// ---------------------------------------------------------------- updates waiting for the app

export const updates = () => readJson<ClientUpdate[]>(paths.updates, []);

type NewUpdate = ClientUpdate extends infer U ? (U extends ClientUpdate ? Omit<U, "id" | "at"> : never) : never;

export function pushUpdate(update: NewUpdate): string {
  const id = crypto.randomUUID();
  writeJson(paths.updates, [...updates(), { ...update, id, at: new Date().toISOString() } as ClientUpdate]);
  return id;
}

export function ackUpdates(ids: string[]) {
  const done = new Set(ids);
  writeJson(paths.updates, updates().filter((u) => !done.has(u.id)));
}

// ---------------------------------------------------------------- the finished chat, as text

const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max)} …[${text.length - max} more characters]`);

function blockText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((b) => (typeof b === "object" && b && "text" in b ? String(b.text) : "")).join("\n");
  return JSON.stringify(content ?? "");
}

/**
 * The chat as the retro reads it: what the developer said, what Claude said, each tool call with its input,
 * and its result: short when it worked, longer when it failed. Subagents' own steps are left out.
 */
export function transcriptText(sessionId: string, maxChars = 150_000): string {
  const entries: LoggedMessage[] = new EventLog(sessionId).since(0, Number.MAX_SAFE_INTEGER);
  const out: string[] = [];
  for (const { message: raw, at } of entries) {
    const m = raw as Record<string, any>;
    if (m.parent_tool_use_id) continue;
    const time = at.slice(11, 16);
    if (m.type === "user" && m.harness) {
      out.push(`\n### Developer (${time})\n${blockText(m.message?.content)}`);
    } else if (m.type === "assistant") {
      for (const b of m.message?.content ?? []) {
        if (b.type === "text" && b.text?.trim()) out.push(`\n### Claude\n${b.text.trim()}`);
        if (b.type === "tool_use") out.push(`→ ${b.name} ${clip(JSON.stringify(b.input), 400)}`);
      }
    } else if (m.type === "user") {
      for (const b of Array.isArray(m.message?.content) ? m.message.content : []) {
        if (b.type !== "tool_result") continue;
        const text = blockText(b.content).trim();
        out.push(b.is_error ? `  ✗ failed: ${clip(text, 1200)}` : `  ← ${clip(text.split("\n").slice(0, 4).join(" ⏎ "), 240)}`);
      }
    } else if (m.type === "result" && m.subtype !== "success") {
      out.push(`(turn ended: ${m.subtype})`);
    } else if (m.type === "harness.error") {
      out.push(`(error: ${clip(String(m.error), 400)})`);
    }
  }
  const text = out.join("\n").trim();
  if (text.length <= maxChars) return text;
  // Keep the start (the ask) and the end (how it finished).
  const head = Math.floor(maxChars * 0.25);
  return `${text.slice(0, head)}\n\n…[${text.length - maxChars} characters from the middle left out]…\n\n${text.slice(-(maxChars - head))}`;
}

// ---------------------------------------------------------------- the retro chat

const retroDir = (id: string) => join(paths.retros, id);

/** A retro chat runs in a scratch folder of its own, not in the project. */
export function makeRetroDir(id: string): string {
  const dir = retroDir(id);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function removeRetroDir(id: string) {
  rmSync(retroDir(id), { recursive: true, force: true });
}

/** The retro's instructions are kept with it, so the chat can resume after a worker restart. */
export function saveBrief(id: string, brief: string) {
  writeFileSync(join(retroDir(id), "brief.md"), brief);
}
export function loadBrief(id: string): string {
  const file = join(retroDir(id), "brief.md");
  return existsSync(file) ? readFileSync(file, "utf8") : RETRO_INSTRUCTIONS;
}

const RETRO_INSTRUCTIONS = `# Vovka retro
You are running a retrospective on a chat the developer just finished, inside Vovka (their app for running Claude Code sessions). Its transcript is in the first message. You don't change code, run commands or touch the project: you read, think, and talk to the developer.

The goal is that their next chats go smoother. A problem seen once might be a fluke, so it only becomes a note; a problem that keeps coming back deserves a standing fix in their preferences (instructions every session on every machine starts with).

1. Read the transcript. Find what went wrong or wasted time: corrections from the developer, failed commands, the wrong tool (e.g. raw git where they wanted gh), auth or environment problems (e.g. gcloud only works inside nix develop), retries, wrong assumptions, permission friction, misunderstood asks.
2. For each problem, call \`record_issue\` once. Word the issue generally, so the same problem in another chat or project matches it ("Ran gcloud outside nix develop; it only works inside"), not as a story of this chat. If an earlier note below is the same problem, pass its id as \`repeats\`.
3. Compare their preferences (below) with this chat: any that the developer contradicted or asked differently this time, that didn't work, that are obsolete, or that conflict with each other.
4. Reply to the developer, briefly:
   - What went wrong this time, one line each (say which are new and which happened before, and in which chats).
   - For each problem seen in two or more chats (this one and earlier notes), a proposal, as a question: "Based on two chats (…, …), \`gh\` should be used instead of git. Record this in your preferences?" Give the exact wording you'd add.
   - Each preference that looks obsolete or conflicting, with the change you propose.
   - If nothing went wrong, say so in a line.
   Problems seen only once get no proposal: they're notes until they come back.
   Refer to earlier chats by their titles, never by note ids (the developer doesn't see those).
5. Wait for their answer. Change the preferences only with their yes, with \`update_preferences\`: the full new text, their own wording kept for everything else, short bullets grouped by topic, anything specific to one project under a "## <project>" heading. Pass the ids of the notes the change addresses so they stop coming up.
6. Something only this project needs (a command, a path, how auth works here) can go in the project memory instead, again with their yes: \`rewrite_project_memory\` with the full new memory.`;

/** The retro's instructions with what it compares against: the preferences, earlier notes, project memory. */
export function retroBrief(opts: { project: string; preferences: string; notes: RetroNote[]; projectMemory: string }): string {
  const notes = opts.notes
    .filter((n) => !n.resolved)
    .slice(-150)
    .map((n) => `- [${n.id}] ${n.at.slice(0, 10)} · ${n.project} · "${n.chat}": ${n.issue}${n.repeats ? ` (repeats ${n.repeats})` : ""}${n.detail ? `\n  ${n.detail.replace(/\n+/g, " ")}` : ""}`)
    .join("\n");
  return [
    RETRO_INSTRUCTIONS,
    `## The developer's preferences now\n${opts.preferences.trim() || "None yet."}`,
    `## Notes from earlier retros (open issues, oldest first)\n${notes || "None yet: this is the first retro, so nothing can be a repeat."}`,
    `## The "${opts.project}" project's memory\n${opts.projectMemory.trim() || "Empty."}`,
  ].join("\n\n");
}

/** The first message: the finished chat's transcript. */
export function retroPrompt(finished: SessionSummary): string {
  return `Run a retro on the chat "${finished.title}" (project ${finished.project}, branch ${finished.branch}, started ${finished.createdAt.slice(0, 10)}).

<transcript>
${transcriptText(finished.id)}
</transcript>`;
}

export interface RetroSink {
  note(issue: string, detail?: string, repeats?: string): string;
  preferences(text: string, addressed: string[]): void;
  projectMemory(text: string): void;
}

export const RETRO_TOOL_NAMES = ["mcp__retro__record_issue", "mcp__retro__update_preferences", "mcp__retro__rewrite_project_memory"];

const ok = (text: string) => ({ content: [{ type: "text" as const, text }] });

export function retroServer(sink: RetroSink) {
  return createSdkMcpServer({
    name: "retro",
    version: "0.1.0",
    alwaysLoad: true,
    tools: [
      tool(
        "record_issue",
        "Record one problem from the finished chat as a note the next retros see. Call it once per problem.",
        {
          issue: z.string().min(3).max(300).describe("General enough to match the same problem elsewhere, e.g. 'Used raw git for GitHub work; the developer wanted gh'"),
          detail: z.string().max(600).optional().describe("What happened in this chat"),
          repeats: z.string().optional().describe("The id of an earlier note that is the same problem"),
        },
        async ({ issue, detail, repeats }) => ok(`recorded as note ${sink.note(issue, detail, repeats)}`),
      ),
      tool(
        "update_preferences",
        "Replace the developer's preferences (instructions every session on every machine starts with). Only after the developer said yes to the change in this chat.",
        {
          preferences: z.string().max(30_000).describe("The full new preferences, markdown"),
          addressed: z.array(z.string()).describe("Ids of the notes this change addresses"),
        },
        async ({ preferences, addressed }) => {
          sink.preferences(preferences, addressed);
          return ok("saved; the app sends it to every machine");
        },
      ),
      tool(
        "rewrite_project_memory",
        "Replace this project's memory (facts every session in this project starts with). Only after the developer said yes.",
        { memory: z.string().max(30_000).describe("The full new memory, markdown") },
        async ({ memory }) => {
          sink.projectMemory(memory);
          return ok("project memory replaced (the previous version is kept)");
        },
      ),
    ],
  });
}
