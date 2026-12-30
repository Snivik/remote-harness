import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { LoggedMessage } from "./protocol";
import { paths } from "./config";

/**
 * Append-only per-session log of everything a client needs to redraw a transcript.
 * Each entry has a monotonically increasing `seq`, so clients catch up with "everything after N".
 */
export class EventLog {
  private file: string;
  seq: number;

  constructor(sessionId: string) {
    this.file = join(paths.events, `${sessionId}.jsonl`);
    this.seq = 0;
    if (existsSync(this.file)) {
      const lines = readFileSync(this.file, "utf8").trimEnd().split("\n");
      const last = lines.at(-1);
      if (last) this.seq = (JSON.parse(last) as LoggedMessage).seq;
    }
  }

  static exists(sessionId: string): boolean {
    return /^[\w-]+$/.test(sessionId) && existsSync(join(paths.events, `${sessionId}.jsonl`));
  }

  append(message: unknown): LoggedMessage {
    const entry: LoggedMessage = { seq: ++this.seq, at: new Date().toISOString(), message };
    appendFileSync(this.file, JSON.stringify(entry) + "\n");
    return entry;
  }

  since(sinceSeq: number, limit = 2000): LoggedMessage[] {
    if (!existsSync(this.file)) return [];
    const out: LoggedMessage[] = [];
    for (const line of readFileSync(this.file, "utf8").split("\n")) {
      if (!line) continue;
      const entry = JSON.parse(line) as LoggedMessage;
      if (entry.seq > sinceSeq && worthLogging(entry.message)) out.push(entry);
    }
    return out.slice(-limit);
  }
}

/**
 * Whether a message belongs in the log. Claude Code re-sends its whole list of slash commands and skills
 * (tens of KB) whenever it changes, and nothing draws it: one chat's log was 25 MB of these, which made its
 * replay too slow to arrive. Older logs still have them, so replays skip them too.
 */
export function worthLogging(message: unknown): boolean {
  const m = message as { type?: unknown; subtype?: unknown } | null;
  return !(m?.type === "system" && (m.subtype === "commands_changed" || m.subtype === "bridge_state"));
}
