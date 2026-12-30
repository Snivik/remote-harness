import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { byChat, end, machineLoad, processes, tree, type Proc } from "./processes";

const p = (pid: number, parent: number, chat?: string): Proc => ({ pid, parent, memory: 1, cpu: 0, command: `p${pid}`, ...(chat ? { chat } : {}) });
const pids = (list: Proc[] | undefined) => (list ?? []).map((x) => x.pid).sort((a, b) => a - b);

test("each chat has its Claude Code, everything under it, and what it left behind; never the worker", () => {
  const all = [
    p(1, 0),
    // The worker: started from a chat's own shell once, so it carries that chat's mark.
    p(10, 1, "a"),
    p(20, 10, "a"),
    p(21, 20, "a"),
    p(30, 10, "b"),
    p(31, 30, "b"),
    // Their parents are gone: only the mark says whose they are.
    p(40, 1, "a"),
    p(50, 1, "closed"),
    p(60, 1),
  ];
  const chats = byChat(all, new Map([["a", 20], ["b", 30]]), 10);
  expect(pids(chats.get("a"))).toEqual([20, 21, 40]);
  expect(pids(chats.get("b"))).toEqual([30, 31]);
  expect(pids(chats.get("closed"))).toEqual([50]);
  expect([...chats.values()].flat().map((x) => x.pid)).not.toContain(10);
  expect(pids(tree(all, 20))).toEqual([20, 21]);
});

test("a process that won't stop when asked is forced, frozen or not", async () => {
  const deaf = spawn("/bin/sh", ["-c", "trap '' TERM; while :; do sleep 0.2; done"]);
  const frozen = spawn("sleep", ["60"]);
  const gone = Promise.all([deaf, frozen].map((c) => new Promise((r) => c.once("exit", r))));
  await Bun.sleep(200);
  process.kill(frozen.pid!, "SIGSTOP");
  const all = await processes();
  expect(tree(all, process.pid).map((x) => x.pid)).toContain(deaf.pid!);
  expect(await end([deaf.pid!, frozen.pid!], 800)).toBe(1);
  await gone;
});

test("the machine's memory, load and disk are read", async () => {
  const m = await machineLoad(["/", "/", "/not-there"]);
  expect(m.memory.available).toBeGreaterThan(0);
  expect(m.memory.available).toBeLessThanOrEqual(m.memory.total);
  expect(m.disks.length).toBe(1);
  expect(m.disks[0]!.free).toBeGreaterThan(0);
});
