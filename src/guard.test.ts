import { expect, test } from "bun:test";
import { Guard } from "./guard";
import type { Memory, Proc } from "./processes";

const GB = 1024 ** 3;
const proc = (pid: number, gb: number): Proc => ({ pid, parent: 1, memory: gb * GB, cpu: 0, command: `p${pid}` });

function setup(chats: Record<string, Proc[]>, idle: string[]) {
  let now = 0;
  const memory: Memory = { total: 16 * GB, available: 8 * GB };
  const did: string[] = [];
  const guard = new Guard({
    now: () => now,
    memory: () => memory,
    idle: () => idle.filter((c) => !did.includes(`release ${c}`)),
    release: (c) => did.push(`release ${c}`),
    chats: async () => new Map(Object.entries(chats)),
    kill: (c, p) => did.push(`kill ${c} ${p.pid}`),
  });
  return { memory, did, look: () => ((now += 3000), guard.tick()), again: () => guard.tick() };
}

test("with memory to spare nothing happens", async () => {
  const g = setup({ a: [proc(1, 6)] }, ["b"]);
  await g.look();
  expect(g.did).toEqual([]);
});

test("getting low, idle chats let go one at a time, longest quiet first; working ones stay", async () => {
  const g = setup({ a: [proc(1, 6)], b: [proc(2, 0.3)], c: [proc(3, 0.3)] }, ["b", "c"]);
  g.memory.available = 1.4 * GB;
  await g.look();
  // The memory takes a moment to come back.
  await g.again();
  expect(g.did).toEqual(["release b"]);
  await g.look();
  await g.look();
  expect(g.did).toEqual(["release b", "release c"]);
});

test("about to run out, the one process that takes the most is ended, whatever is idle", async () => {
  const g = setup({ a: [proc(1, 0.4), proc(4, 9)], b: [proc(2, 0.3)] }, ["b"]);
  g.memory.available = 0.5 * GB;
  await g.look();
  expect(g.did).toEqual(["kill a 4"]);
});

test("about to run out from many small ones, all idle chats go before any that works", async () => {
  const g = setup({ a: [proc(1, 0.6)], b: [proc(2, 0.3)], c: [proc(3, 0.3)] }, ["b", "c"]);
  g.memory.available = 0.5 * GB;
  await g.look();
  expect(g.did).toEqual(["release b", "release c"]);
  await g.look();
  expect(g.did.at(-1)).toBe("kill a 1");
});

test("while there's swap left, nothing that works is ended", async () => {
  const g = setup({ a: [proc(1, 9)] }, []);
  g.memory.available = 0.5 * GB;
  g.memory.swap = { total: 8 * GB, free: 5 * GB };
  await g.look();
  expect(g.did).toEqual([]);
  g.memory.swap.free = 0.2 * GB;
  await g.look();
  expect(g.did).toEqual(["kill a 1"]);
});
