// Keeps the manager chat alive, without Claude: every half minute it checks that the manager's Claude Code runs and
// answers, and that a turn in progress still shows signs of life. One that has stopped is started again; one that has
// been silent for longer than the deadline is restarted.

/** The chat being watched, as it is right now. */
export interface Watched {
  /** Its Claude Code runs. */
  running: boolean;
  /** It has a turn in progress. */
  busy: boolean;
  /** It waits for a person (a question, a permission) or is lent to a terminal: its silence says nothing. */
  waiting: boolean;
  /** When anything last came from it (or went in), in ms. */
  heard: number;
  /** Ask its Claude Code something that takes no model: resolves once it answers. */
  check(): Promise<unknown>;
}

interface Options {
  target(): Watched | undefined;
  /** Start it again; `failures`: how many starts in a row haven't led to an answer. */
  restart(why: string, failures: number): Promise<void> | void;
  deadline(): number;
  now?(): number;
}

export const EVERY = 30_000;

export class Watcher {
  /** When its Claude Code last answered a check (or was given a fresh start). */
  private answered: number;
  /** When it last got a fresh start: what was silent before then doesn't count. */
  private fresh: number;
  private asking?: object;
  private failures = 0;
  private notBefore = 0;
  private last: number;
  private now: () => number;

  constructor(private o: Options) {
    this.now = o.now ?? Date.now;
    this.answered = this.fresh = this.last = this.now();
  }

  /** Give it the full deadline from here: it was just started, or its settings changed. */
  reset() {
    this.answered = this.fresh = this.now();
    this.asking = undefined;
  }

  async tick() {
    const now = this.now();
    // The machine slept, or was too busy to run even this: nobody could have answered in that time.
    if (now - this.last > EVERY * 4) this.reset();
    this.last = now;
    const t = this.o.target();
    if (!t) return;
    if (!t.running) {
      if (t.waiting || now < this.notBefore) return;
      return this.again("it had stopped", now);
    }
    if (!this.asking) {
      const asking = (this.asking = {});
      t.check().then(
        () => {
          if (this.asking !== asking) return;
          this.asking = undefined;
          this.answered = this.now();
          this.failures = 0;
        },
        // It ended meanwhile: the next look finds it stopped.
        () => {
          if (this.asking === asking) this.asking = undefined;
        },
      );
    }
    const deadline = this.o.deadline();
    const n = Math.round(deadline / 60_000);
    const minutes = `${n} minute${n === 1 ? "" : "s"}`;
    if (now - this.answered >= deadline) return this.again(`it didn't answer for ${minutes}`, now);
    // Answering, but its turn is stuck: a command that hangs, or a reply that never comes.
    if (t.busy && !t.waiting && now - Math.max(t.heard, this.fresh) >= deadline) return this.again(`nothing came of its turn for ${minutes}`, now);
  }

  private async again(why: string, now: number) {
    // Right away the first time, then less and less often: one that can't start shouldn't keep the machine busy.
    this.notBefore = now + Math.min(60_000 * 2 ** this.failures, Math.max(this.o.deadline(), 60_000));
    this.failures++;
    this.reset();
    await this.o.restart(why, this.failures);
    this.reset();
  }
}
