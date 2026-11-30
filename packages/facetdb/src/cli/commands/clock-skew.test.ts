import { CLOCK_REFUSE_MS, CLOCK_WARN_MS } from "@facetdb/core";
import { describe, expect, it } from "vitest";
import {
  CLOCK_FIX,
  type ClockVerdict,
  createStoreClockWatch,
  judgeStoreClock,
  lookingAfterBeats,
  readStoreClock,
  STOPPING_LINE,
  STORE_CLOCK_SQL,
  type StoreClockWatch,
} from "../clock-skew.ts";
import { CliError } from "../program.ts";
import type { SqlClient } from "../testing.ts";

/**
 * A worker whose clock is more than 30 seconds off the store's refuses to start or stops as on a
 * stop signal, past 5 seconds it warns, and doctor checks the clock. Here the judgement, on
 * scripted reads and a hand-moved clock: what one read of the store's `clock_timestamp()` tells
 * within half its round trip, on both sides of each level, ahead and behind, through a fast and a
 * slow round trip; and the watch's lines. `facetdb worker` against the store's clock is
 * clock-skew-worker.test.ts, doctor's `clock` line clock-skew-doctor.test.ts.
 */

const SECOND = 1_000;
const START = 1_700_000_000_000;

/** A clock the test moves by hand, backwards too (a time sync stepping it). */
class HandClock {
  time: number;
  constructor(time: number) {
    this.time = time;
  }
  now(): number {
    return this.time;
  }
}

/**
 * A store `offset` ms from `clock` (positive: the store ahead), whose round trip takes `out` ms to
 * reach it and `back` ms to come back: the store stamps its answer in between.
 */
function storeAt(
  clock: HandClock,
  offset: number,
  out: number,
  back: number,
): () => Promise<number> {
  return () => {
    clock.time += out;
    const at = clock.time + offset;
    clock.time += back;
    return Promise.resolve(at);
  };
}

/** Reads in a row, one script each (the last repeats), with how many were taken. */
function reads(...scripts: (() => Promise<number>)[]): {
  readonly read: () => Promise<number>;
  readonly taken: () => number;
} {
  let taken = 0;
  return {
    read: () => {
      const script = scripts[Math.min(taken, scripts.length - 1)];
      taken += 1;
      return script === undefined ? Promise.reject(new Error("no read scripted")) : script();
    },
    taken: () => taken,
  };
}

type SqlQuery = SqlClient["query"];

/** A round trip of 20 ms, the stamp at its middle. */
const FAST = [10, 10] as const;
/** The far store: a 4-second round trip, the stamp at its middle. */
const SLOW = [2_000, 2_000] as const;

/** A watch over `read`, its printed lines and reported errors kept. */
function watchOver(read: () => Promise<number>, clock: HandClock) {
  const lines: string[] = [];
  const reported: unknown[] = [];
  const watch = createStoreClockWatch({
    read,
    clock,
    print: (text) => lines.push(text),
    report: (error) => reported.push(error),
  });
  return { watch, lines, reported };
}

describe("one read of the store's clock, judged within half its round trip", () => {
  const table: readonly (readonly [
    trip: string,
    seconds: number,
    split: readonly [number, number],
    kind: ClockVerdict["kind"],
  ])[] = [
    ["fast", 4.9, FAST, "in-step"],
    ["fast", 5.1, FAST, "warn"],
    ["fast", 29.9, FAST, "warn"],
    ["fast", 30.1, FAST, "refuse"],
    // 4 seconds there and back: each level is judged on the whole interval of ±2 seconds.
    ["slow", 2.9, SLOW, "in-step"],
    ["slow", 7.1, SLOW, "warn"],
    ["slow", 27.9, SLOW, "warn"],
    ["slow", 32.1, SLOW, "refuse"],
  ];
  for (const [trip, seconds, [out, back], kind] of table) {
    for (const [way, sign] of [
      ["behind", 1],
      ["ahead of", -1],
    ] as const) {
      it(`a ${trip} round trip with this machine ${seconds} seconds ${way} the store's reads ${kind}, in one read`, async () => {
        const clock = new HandClock(START);
        const store = reads(storeAt(clock, sign * seconds * SECOND, out, back));

        const verdict = await judgeStoreClock(store.read, clock);

        expect(verdict.kind).toBe(kind);
        expect(verdict.reading?.offset).toBeCloseTo(sign * seconds * SECOND, 6);
        expect(verdict.reading?.bound).toBe((out + back) / 2);
        expect(store.taken()).toBe(1);
      });
    }
  }

  it("a 4-second round trip to a store in step never reads as skew, wherever in it the store stamped", async () => {
    for (const [out, back] of [
      [4_000, 0],
      [0, 4_000],
      [2_000, 2_000],
    ] as const) {
      const clock = new HandClock(START);
      const verdict = await judgeStoreClock(reads(storeAt(clock, 0, out, back)).read, clock);
      expect(verdict.kind).toBe("in-step");
      // The estimate is off by up to the bound, and the bound is half the round trip.
      expect(Math.abs(verdict.reading?.offset ?? Number.NaN)).toBeLessThanOrEqual(2_000);
      expect(verdict.reading?.bound).toBe(2_000);
    }
  });

  it("a slow read the midpoint alone would call 30.5 seconds is read again, and the fast read decides", async () => {
    const clock = new HandClock(START);
    // Truly 28.5 seconds behind; the store stamped at the very end of a 4-second round trip.
    const store = reads(
      storeAt(clock, 28.5 * SECOND, 4_000, 0),
      storeAt(clock, 28.5 * SECOND, ...FAST),
    );

    const verdict = await judgeStoreClock(store.read, clock);

    expect(store.taken()).toBe(2);
    expect(verdict.kind).toBe("warn");
    expect(verdict.reading?.offset).toBeCloseTo(28.5 * SECOND, 6);
  });

  it("a round trip too slow to tell 25 from 35 seconds is read three times and stays unsure: the store's slowness, never a wrong clock", async () => {
    const clock = new HandClock(START);
    // 30 seconds behind through a 10-second round trip: anything from 25 to 35.
    const store = reads(storeAt(clock, 30 * SECOND, 5_000, 5_000));

    const verdict = await judgeStoreClock(store.read, clock);

    expect(store.taken()).toBe(3);
    expect(verdict.kind).toBe("unsure");
    expect(verdict.reading?.bound).toBe(5_000);
  });

  it("a reading unsure of 5 seconds alone is not read again", async () => {
    const clock = new HandClock(START);
    // 4.9 seconds ahead through 4 seconds there and back: 2.9 to 6.9, surely within 30.
    const store = reads(storeAt(clock, -4.9 * SECOND, ...SLOW));

    const verdict = await judgeStoreClock(store.read, clock);

    expect(store.taken()).toBe(1);
    expect(verdict.kind).toBe("in-step");
  });

  it("a read during which this machine's clock moved back is no reading: the next decides, and none at all is unsure", async () => {
    const clock = new HandClock(START);
    const steppedBack = () => {
      clock.time -= 2 * SECOND;
      return Promise.resolve(clock.time);
    };
    const once = reads(steppedBack, storeAt(clock, 0, ...FAST));
    expect((await judgeStoreClock(once.read, clock)).kind).toBe("in-step");
    expect(once.taken()).toBe(2);

    const always = reads(steppedBack);
    const verdict = await judgeStoreClock(always.read, clock);
    expect(always.taken()).toBe(3);
    expect(verdict).toEqual({ kind: "unsure", reading: undefined });
  });

  it("30 seconds exactly is not past 30, and 5 exactly is not past 5", async () => {
    const clock = new HandClock(START);
    const at = (offset: number) => judgeStoreClock(reads(storeAt(clock, offset, 0, 0)).read, clock);
    expect((await at(CLOCK_REFUSE_MS)).kind).toBe("warn");
    expect((await at(-CLOCK_REFUSE_MS)).kind).toBe("warn");
    expect((await at(CLOCK_WARN_MS)).kind).toBe("in-step");
  });

  it("compares instants: the same store time read in any time zone gives the same difference", async () => {
    // The statement's answer is milliseconds since the epoch: an instant, never a wall time.
    expect(STORE_CLOCK_SQL).toBe(
      "select (extract(epoch from clock_timestamp()) * 1000)::text as at",
    );
    const answered: SqlQuery = () => Promise.resolve([{ at: "1700000031000.123" }]);
    expect(await readStoreClock({ query: answered })).toBe(1_700_000_031_000.123);
    const nonsense: SqlQuery = () => Promise.resolve([{ at: "not a time" }]);
    await expect(readStoreClock({ query: nonsense })).rejects.toThrow(
      'the store answered "not a time" for its clock, not a time',
    );
  });
});

/** Lets a look the watch started end: its reads here answer within a turn of the event loop. */
function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** One beat's look, ended. */
async function lookOnce(watch: StoreClockWatch): Promise<void> {
  watch.look();
  await settle();
}

describe("the worker's clock lines: the warning said again only as the difference grows", () => {
  /** A store whose offset the test sets, read through a fast round trip. */
  function settable() {
    const clock = new HandClock(START);
    let offset = 0;
    const store = reads(() => storeAt(clock, offset, ...FAST)());
    return {
      clock,
      store,
      set: (seconds: number) => {
        offset = seconds * SECOND;
      },
    };
  }

  it("warns at 5.1 seconds once; 5.0, 5.2 and 9.9 say nothing; 10.2 warns again; back in step and off again warns anew", async () => {
    const { clock, store, set } = settable();
    const { watch, lines } = watchOver(store.read, clock);
    set(5.1);
    await watch.start();
    for (const seconds of [5.0, 5.2, 5.1, 5.0, 9.9]) {
      set(seconds);
      await lookOnce(watch);
    }
    expect(lines).toHaveLength(1);
    set(10.2);
    await lookOnce(watch);
    expect(lines).toHaveLength(2);
    // Within 2.5 seconds again: mended. A later drift past 5 is news again.
    set(1);
    await lookOnce(watch);
    set(6);
    await lookOnce(watch);
    expect(lines).toEqual([
      `warning: this machine's clock is 5.1 seconds behind the store's (this machine 2023-11-14 22:13:20 UTC, the store 2023-11-14 22:13:25 UTC); the worker stops past 30 seconds. Fix: ${CLOCK_FIX}.`,
      expect.stringMatching(/^warning: this machine's clock is 10\.2 seconds behind/),
      expect.stringMatching(/^warning: this machine's clock is 6\.0 seconds behind/),
    ]);
    expect(CLOCK_FIX).toBe(
      "turn on time sync on this machine (timedatectl set-ntp true, or the host's own setting)",
    );
    expect(watch.stop.aborted).toBe(false);
  });

  it("a clock wobbling between 5.0 and 5.2 seconds for an hour of beats is named once", async () => {
    const { clock, store, set } = settable();
    const { watch, lines } = watchOver(store.read, clock);
    set(5.1);
    await watch.start();
    for (let beat = 0; beat < 240; beat += 1) {
      set([5.0, 5.2, 5.1][beat % 3] ?? 5.1);
      await lookOnce(watch);
    }
    expect(lines).toHaveLength(1);
  });

  it("one slow beat whose midpoint reads 30.5 seconds does not stop a worker 28.5 seconds off; the fast read after it decides", async () => {
    const clock = new HandClock(START);
    let slow = false;
    const read = () => {
      const [out, back] = slow ? [4_000, 0] : FAST;
      slow = false;
      return storeAt(clock, 28.5 * SECOND, out, back)();
    };
    const { watch, lines } = watchOver(read, clock);
    await watch.start();
    slow = true;
    await lookOnce(watch);
    expect(watch.stop.aborted).toBe(false);
    expect(lines).toHaveLength(1);
    expect(() => watch.refuseIfStopped()).not.toThrow();
  });

  it("a beat that finds 31 seconds stops once, says so once, and the refusal is the start's words", async () => {
    const { clock, store, set } = settable();
    const { watch, lines } = watchOver(store.read, clock);
    await watch.start();
    set(31);
    await lookOnce(watch);
    const taken = store.taken();
    await lookOnce(watch);

    expect(watch.stop.aborted).toBe(true);
    expect(lines).toEqual([STOPPING_LINE]);
    // Stopped: no later beat reads the clock again.
    expect(store.taken()).toBe(taken);
    let thrown: unknown;
    try {
      watch.refuseIfStopped();
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(CliError);
    expect((thrown as CliError).code).toBe("clock");
    expect((thrown as CliError).message).toBe(
      "this machine's clock is 31.0 seconds behind the store's (this machine 2023-11-14 22:13:20 UTC, the store 2023-11-14 22:13:51 UTC); a worker more than 30 seconds off could take jobs another worker still holds",
    );
    expect((thrown as CliError).fix).toBe(CLOCK_FIX);
  });

  it("a read that fails after a beat is reported and stops nothing; the next beat reads again", async () => {
    const clock = new HandClock(START);
    let failing = false;
    const read = () =>
      failing ? Promise.reject(new Error("the connection was reset")) : Promise.resolve(clock.time);
    const { watch, lines, reported } = watchOver(read, clock);
    await watch.start();
    failing = true;
    await lookOnce(watch);
    failing = false;
    await lookOnce(watch);
    expect(reported).toEqual([new Error("the connection was reset")]);
    expect(lines).toEqual([]);
    expect(watch.stop.aborted).toBe(false);
  });
});

describe("a slow store is never a wrong clock", () => {
  /** A store `offset` ms off whose every read takes `trip` ms there and back, set by the test. */
  function slowable(offset: number) {
    const clock = new HandClock(START);
    let trip = 20;
    const store = reads(() => storeAt(clock, offset, trip / 2, trip / 2)());
    return {
      clock,
      store,
      setTrip: (ms: number) => {
        trip = ms;
      },
    };
  }

  const NOTE = (reads: string, way: string) =>
    `note: the store took 70.0 seconds to answer, too slow to compare its clock with this machine's (this machine's clock reads ${reads} ${way} the store's, give or take 35.0 seconds); the worker goes on and compares them again as it runs. If it lasts, check the store: its load, a failover, a paused serverless database.`;

  it("at the start, a store too slow to compare with lets the worker start, with one note that blames the store", async () => {
    // In step, through 70-second round trips: anything from -35 to 35 seconds, unsure of 30.
    const { clock, store, setTrip } = slowable(0);
    setTrip(70_000);
    const { watch, lines } = watchOver(store.read, clock);

    await watch.start();

    expect(store.taken()).toBe(3);
    expect(lines).toEqual([NOTE("0.0 seconds", "ahead of")]);
    expect(watch.stop.aborted).toBe(false);
  });

  it("names which clock is ahead of which, both ways, in the unsure note and in a sure line", async () => {
    // The store 30 seconds ahead: this machine's clock is the one behind.
    const ahead = slowable(30 * SECOND);
    ahead.setTrip(70_000);
    const storeAhead = watchOver(ahead.store.read, ahead.clock);
    await storeAhead.watch.start();
    expect(storeAhead.lines).toEqual([NOTE("30.0 seconds", "behind")]);
    // The store 30 seconds behind: this machine's clock is the one ahead.
    const behind = slowable(-30 * SECOND);
    behind.setTrip(70_000);
    const storeBehind = watchOver(behind.store.read, behind.clock);
    await storeBehind.watch.start();
    expect(storeBehind.lines).toEqual([NOTE("30.0 seconds", "ahead of")]);

    // The sure refusal, both ways, with the two times that show it.
    const refusal = async (offset: number) => {
      const clock = new HandClock(START);
      const { watch } = watchOver(reads(storeAt(clock, offset, 0, 0)).read, clock);
      return watch.start().then(
        () => "started",
        (error: unknown) => (error instanceof CliError ? error.message : String(error)),
      );
    };
    expect(await refusal(31 * SECOND)).toBe(
      "this machine's clock is 31.0 seconds behind the store's (this machine 2023-11-14 22:13:20 UTC, the store 2023-11-14 22:13:51 UTC); a worker more than 30 seconds off could take jobs another worker still holds",
    );
    expect(await refusal(-31 * SECOND)).toBe(
      "this machine's clock is 31.0 seconds ahead of the store's (this machine 2023-11-14 22:13:20 UTC, the store 2023-11-14 22:12:49 UTC); a worker more than 30 seconds off could take jobs another worker still holds",
    );
  });

  it("while running, unsure looks stop nothing; the first sure reading stops a worker truly 31 seconds off within one beat", async () => {
    const { clock, store, setTrip } = slowable(31 * SECOND);
    const { watch, lines } = watchOver(store.read, clock);
    setTrip(70_000);
    // The start's reading is unsure: the worker starts, with the note.
    await watch.start();
    expect(lines).toEqual([NOTE("31.0 seconds", "behind")]);
    for (let beat = 0; beat < 12; beat += 1) {
      await lookOnce(watch);
    }
    // Three minutes of unsure beats: no stop, and no note but the start's.
    expect(watch.stop.aborted).toBe(false);
    expect(lines).toHaveLength(1);
    expect(() => watch.refuseIfStopped()).not.toThrow();
    // The store answers quickly again: the first sure reading stops the worker.
    setTrip(20);
    await lookOnce(watch);
    expect(watch.stop.aborted).toBe(true);
    expect(lines.at(-1)).toBe(STOPPING_LINE);
  });

  it("the note waits for four unsure looks in a row, is said once, and again only after a sure reading", async () => {
    const { clock, store, setTrip } = slowable(0);
    const { watch, lines } = watchOver(store.read, clock);
    await watch.start();
    setTrip(70_000);
    for (let beat = 1; beat <= 3; beat += 1) {
      await lookOnce(watch);
    }
    expect(lines).toEqual([]);
    await lookOnce(watch);
    expect(lines).toEqual([NOTE("0.0 seconds", "ahead of")]);
    for (let beat = 0; beat < 8; beat += 1) {
      await lookOnce(watch);
    }
    expect(lines).toHaveLength(1);
    // A sure reading between: the next run of four unsure looks is news again.
    setTrip(20);
    await lookOnce(watch);
    setTrip(70_000);
    for (let beat = 1; beat <= 4; beat += 1) {
      await lookOnce(watch);
    }
    expect(lines).toHaveLength(2);
    expect(watch.stop.aborted).toBe(false);
  });

  it("this machine's clock moving back at every read is a note of its own, and the worker starts", async () => {
    const clock = new HandClock(START);
    const back = reads(() => {
      clock.time -= SECOND;
      return Promise.resolve(clock.time);
    });
    const { watch, lines } = watchOver(back.read, clock);
    await watch.start();
    expect(lines).toEqual([
      "note: this machine's clock moved backwards while the store's was read (a time sync setting it), so the two could not be compared; the worker goes on and compares them again as it runs.",
    ]);
  });
});

describe("the look is never in the heartbeat's way", () => {
  /** Reads the test answers by hand, or never. */
  function heldReads() {
    const pending: ((at: number) => void)[] = [];
    return {
      pending,
      read: () =>
        new Promise<number>((answer) => {
          pending.push(answer);
        }),
    };
  }

  it("a beat returns while its look's read hangs; no second look starts until the first is 30 seconds old; its late answer is dropped", async () => {
    const clock = new HandClock(START);
    const held = heldReads();
    const { watch, lines } = watchOver(held.read, clock);
    let saved = 0;
    const store = lookingAfterBeats(
      {
        saveWorkerBeat: () => {
          saved += 1;
          return Promise.resolve(clock.time);
        },
        removeWorkerBeat: () => Promise.resolve(),
        takeDeadWorkers: () => Promise.resolve({ taken: [], beating: 0 }),
      },
      () => watch.look(),
    );

    // Two beats, 15 seconds apart: each returns at once, and the one look stays the only one.
    await store.saveWorkerBeat("project", "worker");
    clock.time += 15 * SECOND;
    await store.saveWorkerBeat("project", "worker");
    expect(saved).toBe(2);
    expect(held.pending).toHaveLength(1);
    // 30 seconds on, the look is given up (unsure: the store did not answer) and another starts.
    clock.time += 15 * SECOND;
    await store.saveWorkerBeat("project", "worker");
    expect(saved).toBe(3);
    expect(held.pending).toHaveLength(2);
    // The first look's answer, a minute behind, comes now: dropped, it stops nothing.
    held.pending[0]?.(clock.time + 60 * SECOND);
    await settle();
    expect(watch.stop.aborted).toBe(false);
    expect(lines).toEqual([]);
  });

  it("four given-up looks in a row say the store did not answer within 30 seconds", () => {
    const clock = new HandClock(START);
    const held = heldReads();
    const { watch, lines } = watchOver(held.read, clock);
    for (let beat = 0; beat <= 4; beat += 1) {
      watch.look();
      clock.time += 30 * SECOND;
    }
    expect(lines).toEqual([
      "note: the store did not answer a read of its clock within 30 seconds, too slow to compare its clock with this machine's; the worker goes on and compares them again as it runs. If it lasts, check the store: its load, a failover, a paused serverless database.",
    ]);
  });

  it("once the run ends, a look still on its way is dropped and no other starts", async () => {
    const clock = new HandClock(START);
    const held = heldReads();
    const { watch, lines, reported } = watchOver(held.read, clock);
    watch.look();
    watch.end();
    held.pending[0]?.(clock.time + 60 * SECOND);
    await settle();
    clock.time += 60 * SECOND;
    watch.look();
    expect(held.pending).toHaveLength(1);
    expect(watch.stop.aborted).toBe(false);
    expect(lines).toEqual([]);
    expect(reported).toEqual([]);
  });
});
