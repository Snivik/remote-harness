import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { LoggedMessage } from "@harness/protocol";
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
      if (entry.seq > sinceSeq) out.push(entry);
    }
    return out.slice(-limit);
  }
}
