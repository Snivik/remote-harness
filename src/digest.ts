// A chat's transcript as plain text, for another chat to read (`read_chat`): who said what, Claude's replies,
// and the tools it used, by name. Thinking, tool output and bookkeeping are left out.
import type { LoggedMessage, Sender } from "@harness/protocol";

type Block = { type?: string; text?: string; name?: string; input?: Record<string, unknown> };

interface Exchange {
  at: string;
  from: string;
  message: string;
  replies: string[];
  tools: string[];
}

const LIMIT = 24_000;

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return (content as Block[])
    .map((b) => (b.type === "text" ? (b.text ?? "") : b.type === "image" ? "[image]" : ""))
    .filter(Boolean)
    .join("\n");
}

/** A tool call in a few words: its name and what it was pointed at. */
function toolLine(b: Block): string {
  // MCP tools by their own name (Vovka MCP servers are named after machines, so any server).
  const name = (b.name ?? "tool").replace(/^mcp__.+?__/, "");
  const i = b.input ?? {};
  const hint = i.command ?? i.file_path ?? i.pattern ?? i.url ?? i.description ?? i.chat ?? "";
  const short = String(hint).split("\n")[0]!.slice(0, 100);
  return short ? `${name}: ${short}` : name;
}

export function digest(entries: LoggedMessage[], last = 5): string {
  const exchanges: Exchange[] = [];
  for (const entry of entries) {
    const m = entry.message as { type?: string; harness?: boolean; from?: Sender; message?: { content?: unknown } };
    if (m.type === "user" && m.harness) {
      const from = !m.from ? "the user" : m.from.chat ? `chat “${m.from.title}” (${m.from.chat} on ${m.from.machine})` : `${m.from.title} (with a key)`;
      exchanges.push({ at: entry.at, from, message: textOf(m.message?.content), replies: [], tools: [] });
      continue;
    }
    const current = exchanges.at(-1);
    if (!current || m.type !== "assistant") continue;
    // Subagents' own messages carry a parent tool id; only the chat's own replies count.
    if ((entry.message as { parent_tool_use_id?: string | null }).parent_tool_use_id) continue;
    for (const b of (m.message?.content as Block[] | undefined) ?? []) {
      if (b.type === "text" && b.text?.trim()) current.replies.push(b.text.trim());
      if (b.type === "tool_use") current.tools.push(toolLine(b));
    }
  }
  const parts = exchanges.slice(-last).map((e) => {
    const lines = [`## ${e.at.slice(0, 16).replace("T", " ")} UTC, from ${e.from}`, e.message.trim() || "(files only)"];
    if (e.tools.length) lines.push("", `Tools used (${e.tools.length}): ${e.tools.slice(-12).join(" · ")}${e.tools.length > 12 ? " …" : ""}`);
    if (e.replies.length) lines.push("", "### Claude", e.replies.join("\n\n"));
    else lines.push("", "(no reply yet)");
    return lines.join("\n");
  });
  // Keep the newest when it's long: drop whole exchanges from the front, then cut the oldest one left.
  while (parts.length > 1 && parts.join("\n\n").length > LIMIT) parts.shift();
  let text = parts.join("\n\n");
  if (text.length > LIMIT) text = `…${text.slice(-LIMIT)}`;
  return text || "(nothing said in this chat yet)";
}
