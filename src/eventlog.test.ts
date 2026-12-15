import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The log's folder comes from HARNESS_HOME, read when config first loads (another test file may have loaded it
// already, with its own), so set it before importing and then use whatever folder config settled on.
process.env.HARNESS_HOME ??= mkdtempSync(join(tmpdir(), "harness-eventlog-"));
const { EventLog, worthLogging } = await import("./eventlog");
const { paths } = await import("./config");
mkdirSync(paths.events, { recursive: true });

const commands = { type: "system", subtype: "commands_changed", commands: [{ name: "x", description: "y".repeat(1000) }] };

test("command lists aren't worth logging; everything else is", () => {
  expect(worthLogging(commands)).toBe(false);
  expect(worthLogging({ type: "system", subtype: "init" })).toBe(true);
  expect(worthLogging({ type: "assistant", message: {} })).toBe(true);
  expect(worthLogging(null)).toBe(true);
});

test("replays skip command lists an older worker logged", () => {
  const lines = [
    { seq: 1, at: "t", message: { type: "user", message: { role: "user", content: "hi" } } },
    { seq: 2, at: "t", message: commands },
    { seq: 3, at: "t", message: { type: "assistant", message: { content: [] } } },
  ];
  writeFileSync(join(paths.events, "s1.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  const log = new EventLog("s1");
  expect(log.seq).toBe(3);
  expect(log.since(0).map((e) => e.seq)).toEqual([1, 3]);
  expect(log.since(1).map((e) => e.seq)).toEqual([3]);
});
