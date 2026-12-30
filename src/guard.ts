// Keeps chats from using up a Linux machine's memory. When it runs out, Linux doesn't stop anything for minutes: it
// drops running programs' code from memory and reads it back from disk over and over, and nothing answers any more,
// this worker included. So act just before that. Chats with nothing to do give their memory back first (they carry on
// with their next message); if that isn't enough, the one process that takes the most is ended.
import type { Memory, Proc } from "./processes";
import { size } from "./processes";

/** How often to look, in ms: something greedy takes a gigabyte in a second or two. */
export const GUARD_EVERY = 500;
/** After acting, time for the memory to come back before looking again. */
const SETTLE = 2500;

const MB = 1024 ** 2;
/** Below this, idle chats let go of theirs. */
export const low = (total: number) => Math.min(total * 0.1, 2048 * MB);
/** Below this there are seconds left. */
export const nearlyOut = (total: number) => Math.max(Math.min(total * 0.05, 1024 * MB), 150 * MB);

export interface GuardOptions {
  memory(): Memory;
  /** Chats that have Claude running with nothing to do, longest quiet first. */
  idle(): string[];
  /** Stop an idle chat's Claude Code. */
  release(chat: string): void;
  /** What each chat has running. */
  chats(): Promise<Map<string, Proc[]>>;
  /** End this process of the chat's now, for `why`. */
  kill(chat: string, process: Proc, why: string): void;
  now?: () => number;
}

export class Guard {
  private quietUntil = 0;
  private looking = false;
  constructor(private o: GuardOptions) {}

  async tick() {
    const now = (this.o.now ?? Date.now)();
    if (this.looking || now < this.quietUntil) return;
    const { total, available, swap } = this.o.memory();
    if (available >= low(total)) return;
    this.looking = true;
    try {
      const idle = this.o.idle();
      // With room left in swap Linux can still move things out of the way.
      const urgent = available < nearlyOut(total) && (!swap || swap.free < swap.total * 0.1);
      if (!urgent) {
        if (!idle.length) return;
        this.o.release(idle[0]!);
      } else {
        const all = [...(await this.o.chats())].flatMap(([chat, list]) => list.map((process) => ({ chat, process })));
        const worst = all.sort((a, b) => b.process.memory - a.process.memory)[0];
        // Many chats that take a little each: the idle ones go. One thing that takes a lot: that one, at once.
        if (idle.length && !(worst && worst.process.memory > total * 0.2)) for (const chat of idle) this.o.release(chat);
        else if (worst) this.o.kill(worst.chat, worst.process, `the machine was about to run out of memory, and this took the most (${size(worst.process.memory)})`);
        else return;
      }
      this.quietUntil = now + SETTLE;
    } finally {
      this.looking = false;
    }
  }
}
