import type { Clock } from "@facetdb/core";
import type { Repeat } from "../connector/index.ts";

/**
 * One clock for a connector's poll, its lock's heartbeat and a test's own loops: `sleep` and
 * `repeat` wait until the test moves the clock with `advance`, which runs every wait and beat that
 * falls due on the way at its own time, in order, each run on until it waits again before the next
 * one is due. Nothing here waits on a real timer.
 *
 * How it knows a woken loop waits again:
 * - `drain` (unit tests, everything in-process): the loop's work is promise chains only, so it has
 *   run on once the pending promise callbacks are spent (`setImmediate` runs after them; no time is
 *   read or passes).
 * - `park` (a real server, where a statement is a request): the woken loop waits again when it
 *   calls `sleep` next. Only for one loop that sleeps after every pass, such as one `watch`.
 */
type Settle = "drain" | "park";

type Sleeper = { readonly due: number; readonly seq: number; readonly wake: () => void };

type Timer = {
  readonly every: number;
  due: number;
  seq: number;
  readonly run: () => Promise<void>;
  stopped: boolean;
};

/** Lets every promise chain started so far run on until it waits on something else. */
export function drain(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

export class FakeTime implements Clock {
  #now: number;
  #seq = 0;
  readonly #settle: Settle;
  readonly #sleepers = new Set<Sleeper>();
  readonly #timers: Timer[] = [];
  readonly #parked: (() => void)[] = [];
  /** Every sleep asked for, in order: a poll's interval reads here. */
  readonly sleeps: number[] = [];

  constructor(start: number, settle: Settle = "drain") {
    this.#now = start;
    this.#settle = settle;
  }

  now(): number {
    return this.#now;
  }

  /** Ends when `advance` reaches it, or at once when `signal` aborts, leaving nothing waiting. */
  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (!Number.isFinite(ms) || ms < 0) {
      return Promise.reject(new Error(`a sleep needs a finite, non-negative duration, not ${ms}`));
    }
    this.sleeps.push(ms);
    for (const parked of this.#parked.splice(0)) {
      parked();
    }
    if (signal?.aborted === true) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const aborted = () => {
        this.#sleepers.delete(sleeper);
        resolve();
      };
      const sleeper: Sleeper = {
        due: this.#now + ms,
        seq: this.#next(),
        wake: () => {
          signal?.removeEventListener("abort", aborted);
          resolve();
        },
      };
      this.#sleepers.add(sleeper);
      signal?.addEventListener("abort", aborted, { once: true });
    });
  }

  /** The connector's `repeat`: `run` every `ms` from now, until the returned function stops it. */
  readonly repeat: Repeat = (ms, run) => {
    const timer: Timer = { every: ms, due: this.#now + ms, seq: this.#next(), run, stopped: false };
    this.#timers.push(timer);
    return () => {
      timer.stopped = true;
    };
  };

  /** Sleeps still waiting: a stopped loop leaves none. */
  get pending(): number {
    return this.#sleepers.size;
  }

  /** Repeats still running: a closed connector leaves none. */
  get running(): number {
    return this.#timers.filter((timer) => !timer.stopped).length;
  }

  /** Resolves the next time anything calls `sleep`. */
  parked(): Promise<void> {
    return new Promise((resolve) => {
      this.#parked.push(resolve);
    });
  }

  /** Moves the clock by `ms`, running every wait and beat due on the way, each at its time. */
  async advance(ms: number): Promise<void> {
    if (!Number.isFinite(ms) || ms < 0) {
      throw new Error(`a clock only moves forward, not by ${ms}`);
    }
    const end = this.#now + ms;
    for (;;) {
      const next = this.#earliest(end);
      if (next === undefined) {
        break;
      }
      this.#now = Math.max(this.#now, next.due);
      if ("wake" in next) {
        this.#sleepers.delete(next);
        const parked = this.#settle === "park" ? this.parked() : undefined;
        next.wake();
        await (parked ?? drain());
      } else {
        next.due += next.every;
        next.seq = this.#next();
        await next.run();
        if (this.#settle === "drain") {
          await drain();
        }
      }
    }
    this.#now = end;
  }

  /** Moves the clock to `at`. */
  advanceTo(at: number): Promise<void> {
    return this.advance(at - this.#now);
  }

  #next(): number {
    this.#seq += 1;
    return this.#seq;
  }

  /** The wait or beat due first by `end`; at one time, the one scheduled first. */
  #earliest(end: number): Sleeper | Timer | undefined {
    const due = [...this.#sleepers, ...this.#timers.filter((timer) => !timer.stopped)].filter(
      (one) => one.due <= end,
    );
    due.sort((a, b) => (a.due === b.due ? a.seq - b.seq : a.due - b.due));
    return due[0];
  }
}
