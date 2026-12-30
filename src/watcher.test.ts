import { expect, test } from "bun:test";
import { EVERY, Watcher, type Watched } from "./watcher";

const MIN = 60_000;

/** A watcher on a clock of its own, over a chat that answers checks unless told not to. */
function setup() {
  let now = 1_000_000_000;
  let answers = true;
  const chat = { running: true, busy: false, waiting: false, heard: now };
  const restarts: { why: string; failures: number }[] = [];
  let revives = true;
  const watcher = new Watcher({
    now: () => now,
    deadline: () => 10 * MIN,
    target: (): Watched => ({ ...chat, check: () => (answers ? Promise.resolve() : new Promise(() => {})) }),
    restart: (why, failures) => {
      restarts.push({ why, failures });
      if (revives) Object.assign(chat, { running: true, busy: false, heard: now });
    },
  });
  return {
    chat,
    restarts,
    silent: () => (answers = false),
    answering: () => (answers = true),
    broken: () => (revives = false),
    sleep: (ms: number) => (now += ms),
    async pass(ms: number, each?: () => void) {
      for (let t = 0; t < ms; t += EVERY) {
        now += EVERY;
        each?.();
        await watcher.tick();
        await Bun.sleep(0);
      }
    },
    hear: () => (chat.heard = now),
  };
}

test("a manager that answers is left alone, however quiet", async () => {
  const w = setup();
  await w.pass(24 * 60 * MIN);
  expect(w.restarts).toEqual([]);
});

test("one that stopped is started at once, then less and less often while it can't start", async () => {
  const w = setup();
  w.broken();
  w.chat.running = false;
  await w.pass(EVERY);
  expect(w.restarts).toEqual([{ why: "it had stopped", failures: 1 }]);
  await w.pass(60 * MIN);
  // 1, 2, 4, 8, then every 10 minutes: not 120 times.
  expect(w.restarts.length).toBeGreaterThan(5);
  expect(w.restarts.length).toBeLessThan(11);
  expect(w.restarts.at(-1)!.failures).toBe(w.restarts.length);
});

test("one that stops answering is restarted after the deadline, not before", async () => {
  const w = setup();
  await w.pass(5 * MIN);
  w.silent();
  await w.pass(9.5 * MIN);
  expect(w.restarts).toEqual([]);
  await w.pass(1 * MIN);
  expect(w.restarts).toEqual([{ why: "it didn't answer for 10 minutes", failures: 1 }]);
  // It gets the whole deadline again.
  await w.pass(9 * MIN);
  expect(w.restarts.length).toBe(1);
});

test("a turn that shows no sign of life is restarted; a long one that does, or one waiting for a person, isn't", async () => {
  const w = setup();
  w.chat.busy = true;
  await w.pass(60 * MIN, w.hear);
  expect(w.restarts).toEqual([]);
  w.chat.waiting = true;
  await w.pass(60 * MIN);
  expect(w.restarts).toEqual([]);
  w.chat.waiting = false;
  w.hear();
  await w.pass(11 * MIN);
  expect(w.restarts.map((r) => r.why)).toEqual(["nothing came of its turn for 10 minutes"]);
});

test("a machine that slept doesn't count as silence", async () => {
  const w = setup();
  w.chat.busy = true;
  await w.pass(MIN, w.hear);
  w.sleep(8 * 60 * MIN);
  await w.pass(5 * MIN);
  expect(w.restarts).toEqual([]);
});
