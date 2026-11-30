import {
  type AlertStore,
  CLOCK_REFUSE_MS,
  CLOCK_WARN_MS,
  type Clock,
  type DoctorCheck,
  WORKER_BEAT_EVERY_MS,
} from "@facetdb/core";
import { CliError, type StoreClient } from "./program.ts";

/**
 * A worker's clock against the store's. Every engine's claim lease, and SQLite's lock, is judged by
 * the workers' own clocks, so two hosts that drift apart take each other's jobs. No lease moves to
 * a database's clock; instead each worker compares its clock with the store's, the one Postgres
 * every worker of the project beats into: two workers each within 30 seconds of it are within a
 * minute of each other, well inside the 15-minute lease.
 *
 * The measurement. One read of the store's `clock_timestamp()` between two reads of this process's
 * clock: the store stamped its answer at some instant of the round trip, so the true difference lies
 * within half the round trip of the estimate taken at its middle. That half is the reading's bound,
 * exact by causality whatever the network or the store's queue did. A level (5 or 30 seconds) is
 * past when the whole interval is past it, within when the whole interval is inside it, and unsure
 * otherwise. A reading unsure of 30 seconds is read again at once, up to three reads, and the
 * narrowest is kept; the 5-second level alone never asks for another read.
 *
 * What is acted on is a sure reading only: a worker refuses to start, or stops, on a reading wholly
 * past 30 seconds, and warns on one wholly past 5. A slow store makes a reading unsure, never a
 * wrong clock: an unsure reading stops nothing and starts nothing being refused, the last sure
 * reading stands ("as last read"), and the next heartbeat reads again. Said once, after the start's
 * reading or after four unsure heartbeats in a row (a minute), in a note that blames the store's
 * slowness. The cost, bounded by the store's speed: a clock S seconds past 30 off escapes the stop
 * only while every read of the store takes longer than S - 30 seconds there and back (twice that
 * when the store answers mid-trip), so 60 seconds off hides only behind 30-second round trips, on
 * which the worker's own claims and writes are just as slow. A read during which this machine's
 * clock moved backwards (a time sync stepping it) is no reading.
 *
 * Where it runs: `facetdb worker` (and `facetdb studio`, the same process) before any source opens,
 * then beside every heartbeat it saves (every 15 seconds), never in the heartbeat's way: one look at
 * a time, given up by a heartbeat that finds it 30 seconds old; `facetdb dev` too, whose embedded store runs in this process on
 * this clock and so always reads in step. `facetdb doctor` makes the same judgement in its `clock`
 * check (store-door.ts `clockCheck`).
 */

/**
 * The store's own time: `clock_timestamp()`, the instant the statement reads it, never `now()` (its
 * transaction's start, which a long transaction holds still). Milliseconds since the epoch with
 * their fraction: an instant, whatever the session's time zone.
 */
export const STORE_CLOCK_SQL = "select (extract(epoch from clock_timestamp()) * 1000)::text as at";

/** The store's time through one of its clients (`CliDeps.storeClock` in the process). */
export async function readStoreClock(client: Pick<StoreClient, "query">): Promise<number> {
  const rows = await client.query(STORE_CLOCK_SQL);
  const text = rows[0]?.["at"];
  const at = typeof text === "string" ? Number(text) : Number.NaN;
  if (!Number.isFinite(at)) {
    throw new Error(`the store answered ${JSON.stringify(text)} for its clock, not a time`);
  }
  return at;
}

/** The most reads one judgement takes: it stops at the first reading sure of the 30-second level. */
export const CLOCK_READS = 3;

/**
 * A running worker's look is given up when a heartbeat finds it unended and at least this old: it
 * counts as unsure, its answer is dropped whenever it comes, and that heartbeat starts another. An
 * answer that comes before then, however slow, is still heeded. Two heartbeats: a read slower than
 * this can still decide 30 seconds for a clock up to 15 seconds off, and one look never holds the
 * next for long.
 */
export const CLOCK_LOOK_TIMEOUT_MS = 2 * WORKER_BEAT_EVERY_MS;

/**
 * Unsure looks in a row before a running worker says so, one per heartbeat: a minute. A failover
 * or a serverless database waking is usually over within it, and the note is said once then.
 */
export const UNSURE_LOOKS_NOTED = 4;

/** One read of the store's clock, in milliseconds since the epoch. */
export type ClockReading = {
  /** This machine's time at the middle of the round trip. */
  readonly here: number;
  /** The store's time it answered. */
  readonly store: number;
  /** `store - here`: positive when the store is ahead, so this machine is behind. */
  readonly offset: number;
  /** Half the round trip: the true difference lies within `offset ± bound`. */
  readonly bound: number;
};

export type ClockVerdict =
  /** Surely within 30 seconds, and not surely past 5. */
  | { readonly kind: "in-step"; readonly reading: ClockReading }
  /** Surely past 5 seconds, and surely within 30. */
  | { readonly kind: "warn"; readonly reading: ClockReading }
  /** Surely past 30 seconds. */
  | { readonly kind: "refuse"; readonly reading: ClockReading }
  /** Not sure of 30 seconds (the store slow to answer); no reading when this machine's clock moved back each time. */
  | { readonly kind: "unsure"; readonly reading: ClockReading | undefined };

type Side = "within" | "past" | "unsure";

/** Where a reading lies against a level: wholly within it, wholly past it, or across it. */
function side(reading: ClockReading, level: number): Side {
  const far = Math.abs(reading.offset);
  if (far - reading.bound > level) {
    return "past";
  }
  return far + reading.bound <= level ? "within" : "unsure";
}

/** What one reading (or none) says, by the rules above. */
export function verdictOf(reading: ClockReading | undefined): ClockVerdict {
  if (reading === undefined) {
    return { kind: "unsure", reading };
  }
  const refuse = side(reading, CLOCK_REFUSE_MS);
  if (refuse === "past") {
    return { kind: "refuse", reading };
  }
  if (refuse === "unsure") {
    return { kind: "unsure", reading };
  }
  return side(reading, CLOCK_WARN_MS) === "past"
    ? { kind: "warn", reading }
    : { kind: "in-step", reading };
}

/**
 * The store's clock against `clock`, by up to three reads (above). `heard` is told the best reading
 * after each read the store answered. A read that fails rejects: a failed read is no reading.
 */
export async function judgeStoreClock(
  read: () => Promise<number>,
  clock: Pick<Clock, "now">,
  heard?: (best: ClockReading) => void,
): Promise<ClockVerdict> {
  let best: ClockReading | undefined;
  for (let attempt = 0; attempt < CLOCK_READS; attempt += 1) {
    const sent = clock.now();
    const store = await read();
    const received = clock.now();
    if (received < sent) {
      continue;
    }
    const here = (sent + received) / 2;
    const reading = { here, store, offset: store - here, bound: (received - sent) / 2 };
    if (best === undefined || reading.bound < best.bound) {
      best = reading;
    }
    heard?.(best);
    if (side(best, CLOCK_REFUSE_MS) !== "unsure") {
      break;
    }
  }
  return verdictOf(best);
}

/** An instant as every clock line writes it: `YYYY-MM-DD HH:MM:SS UTC`. */
export function utcWords(ms: number): string {
  return `${new Date(Math.round(ms)).toISOString().slice(0, 19).replace("T", " ")} UTC`;
}

const seconds = (ms: number) => `${(Math.abs(ms) / 1000).toFixed(1)} seconds`;
const REFUSE_WORDS = seconds(CLOCK_REFUSE_MS).replace(".0", "");

/** Which way this machine's clock is from the store's: behind it when the store's reads later. */
const wayOf = (reading: ClockReading) => (reading.offset > 0 ? "behind" : "ahead of");

/** `31.0 seconds behind the store's (this machine …, the store …)`, after "this machine's clock is". */
function apart(reading: ClockReading): string {
  return `${seconds(reading.offset)} ${wayOf(reading)} the store's (this machine ${utcWords(reading.here)}, the store ${utcWords(reading.store)})`;
}

/** What to do about a clock that is off. */
export const CLOCK_FIX =
  "turn on time sync on this machine (timedatectl set-ntp true, or the host's own setting)";

/** What to do about a store too slow to compare clocks with. */
export const SLOW_STORE_FIX = "check the store: its load, a failover, a paused serverless database";

/** Why a clock past 30 seconds stops a worker: the words of the refusal, the stop and doctor's failure. */
export function refusalWords(reading: ClockReading): string {
  return `this machine's clock is ${apart(reading)}; a worker more than ${REFUSE_WORDS} off could take jobs another worker still holds`;
}

/** The worker's refusal to start, and the error a stop for the clock exits with: one code, one page. */
export function clockRefusal(reading: ClockReading): CliError {
  return new CliError("clock", refusalWords(reading), CLOCK_FIX);
}

/** The worker's warning line, past 5 seconds. */
export function warningLine(reading: ClockReading): string {
  return `warning: this machine's clock is ${apart(reading)}; the worker stops past ${REFUSE_WORDS}. Fix: ${CLOCK_FIX}.`;
}

/** Said once when a beat finds the clock past 30 seconds; the refusal's own words end the run. */
export const STOPPING_LINE =
  "Stopping: this machine's clock is too far from the store's; each source finishes the batch in hand first.";

/** Why the clocks could not be compared: a slow store (the best reading, or none in time), or this clock moving back. */
type Unsure =
  | { readonly kind: "slow"; readonly reading: ClockReading }
  | { readonly kind: "late" }
  | { readonly kind: "backwards" };

/** Why the clocks could not be compared, in words that blame the cause. */
function unsureWords(why: Unsure): string {
  switch (why.kind) {
    case "slow":
      return `the store took ${seconds(2 * why.reading.bound)} to answer, too slow to compare its clock with this machine's (this machine's clock reads ${seconds(why.reading.offset)} ${wayOf(why.reading)} the store's, give or take ${seconds(why.reading.bound)})`;
    case "late":
      return `the store did not answer a read of its clock within ${seconds(CLOCK_LOOK_TIMEOUT_MS).replace(".0", "")}, too slow to compare its clock with this machine's`;
    case "backwards":
      return "this machine's clock moved backwards while the store's was read (a time sync setting it), so the two could not be compared";
  }
}

const unsureOf = (verdict: ClockVerdict & { readonly kind: "unsure" }): Unsure =>
  verdict.reading === undefined
    ? { kind: "backwards" }
    : { kind: "slow", reading: verdict.reading };

/** The worker's note for clocks it could not compare: said once, never a stop. */
export function unsureLine(why: Unsure): string {
  const fix = why.kind === "backwards" ? "" : ` If it lasts, ${SLOW_STORE_FIX}.`;
  return `note: ${unsureWords(why)}; the worker goes on and compares them again as it runs.${fix}`;
}

/**
 * doctor's `clock` check from a verdict: ok within 5 seconds, warn past them, fail past 30; a store
 * too slow to compare with is a warning about the store, as a worker here would start.
 */
export function clockDoctorCheck(verdict: ClockVerdict): DoctorCheck {
  switch (verdict.kind) {
    case "refuse":
      return {
        name: "clock",
        status: "fail",
        detail: refusalWords(verdict.reading),
        fix: CLOCK_FIX,
      };
    case "warn":
      return {
        name: "clock",
        status: "warn",
        detail: `this machine's clock is ${apart(verdict.reading)}; a worker here stops past ${REFUSE_WORDS}`,
        fix: CLOCK_FIX,
      };
    case "unsure": {
      const why = unsureOf(verdict);
      return {
        name: "clock",
        status: "warn",
        detail: unsureWords(why),
        fix:
          why.kind === "backwards"
            ? "run facetdb doctor again once this machine's clock has settled"
            : SLOW_STORE_FIX,
      };
    }
    case "in-step": {
      const { reading } = verdict;
      const give =
        reading.bound < 500
          ? ""
          : `, give or take ${seconds(reading.bound)} (the store took ${seconds(2 * reading.bound)} to answer)`;
      return {
        name: "clock",
        status: "ok",
        detail: `this machine's clock and the store's are ${seconds(reading.offset)} apart${give}`,
      };
    }
  }
}

/** The worker's watch on the store's clock: at the start, then beside every saved heartbeat. */
export type StoreClockWatch = {
  /**
   * Before any source opens: a clock surely past 30 seconds throws the refusal; past 5, the
   * warning line; a store too slow to compare with, the note, and the worker starts.
   */
  start(): Promise<void>;
  /**
   * After a saved beat: starts a look and returns at once, never in the beat's way. One look at a
   * time: a beat that finds one unended and `CLOCK_LOOK_TIMEOUT_MS` old gives it up (unsure, its
   * answer dropped) and starts another; one that answers before that is heeded. A look
   * surely past 30 seconds aborts `stop` once. Never throws.
   */
  look(): void;
  /** Aborts when a look finds the clock past 30 seconds: the worker stops as on a stop signal. */
  readonly stop: AbortSignal;
  /** Throws the refusal once a look stopped the worker: what the run exits with, claims settled. */
  refuseIfStopped(): void;
  /** The run is over: a look still on its way is dropped, and no other starts. */
  end(): void;
};

export function createStoreClockWatch(deps: {
  readonly read: () => Promise<number>;
  readonly clock: Pick<Clock, "now">;
  readonly print: (line: string) => void;
  /** A read that failed after a saved beat: a line, and the next beat reads again. */
  readonly report: (error: unknown) => void;
}): StoreClockWatch {
  const { read, clock, print, report } = deps;
  const stopping = new AbortController();
  let refusal: CliError | undefined;
  let ended = false;
  /**
   * The difference last warned of, in milliseconds. A warning is said again only once the
   * difference has grown by another 5 seconds since, so a clock that wobbles around one figure is
   * named once; it is forgotten once a reading is wholly within 2.5 seconds, so a clock that was
   * mended and drifts again is warned of again.
   */
  let warned: number | undefined;
  /** Unsure looks in a row, and whether the note was said since the last sure reading. */
  let unsureInRow = 0;
  let noted = false;
  /** The look on its way: which one, and when it began. */
  let looking: { readonly id: number; readonly since: number } | undefined;
  let looks = 0;

  function unsure(why: Unsure, now: boolean): void {
    unsureInRow += 1;
    if (!noted && (now || unsureInRow >= UNSURE_LOOKS_NOTED)) {
      noted = true;
      print(unsureLine(why));
    }
  }

  function heed(verdict: ClockVerdict, atStart: boolean): void {
    switch (verdict.kind) {
      case "refuse":
        refusal = clockRefusal(verdict.reading);
        return;
      case "unsure":
        unsure(unsureOf(verdict), atStart);
        return;
      case "warn":
      case "in-step": {
        unsureInRow = 0;
        noted = false;
        const far = Math.abs(verdict.reading.offset);
        if (verdict.kind === "warn") {
          if (warned === undefined || far >= warned + CLOCK_WARN_MS) {
            warned = far;
            print(warningLine(verdict.reading));
          }
        } else if (side(verdict.reading, CLOCK_WARN_MS / 2) === "within") {
          warned = undefined;
        }
      }
    }
  }

  function said(work: () => void): void {
    try {
      work();
    } catch {
      // Nothing more can be said; the next beat reads again.
    }
  }

  return {
    async start() {
      heed(await judgeStoreClock(read, clock), true);
      if (refusal !== undefined) {
        throw refusal;
      }
    },
    look() {
      if (ended || stopping.signal.aborted) {
        return;
      }
      const now = clock.now();
      if (looking !== undefined) {
        if (now - looking.since < CLOCK_LOOK_TIMEOUT_MS) {
          return;
        }
        // Given up: whatever it answers later is dropped.
        said(() => unsure({ kind: "late" }, false));
      }
      looks += 1;
      const id = looks;
      looking = { id, since: now };
      const mine = () => !ended && looking?.id === id;
      judgeStoreClock(read, clock).then(
        (verdict) => {
          if (!mine()) {
            return;
          }
          looking = undefined;
          said(() => heed(verdict, false));
          if (refusal !== undefined && !stopping.signal.aborted) {
            said(() => print(STOPPING_LINE));
            stopping.abort();
          }
        },
        (error: unknown) => {
          if (!mine()) {
            return;
          }
          looking = undefined;
          said(() => report(error));
        },
      );
    },
    stop: stopping.signal,
    refuseIfStopped() {
      if (refusal !== undefined) {
        throw refusal;
      }
    },
    end() {
      ended = true;
    },
  };
}

/**
 * The heartbeat's store with a look at the clock beside each beat it saved, which the beat never
 * waits for; a beat that failed starts none.
 */
export function lookingAfterBeats(
  store: Pick<AlertStore, "saveWorkerBeat" | "removeWorkerBeat" | "takeDeadWorkers">,
  look: () => void,
): Pick<AlertStore, "saveWorkerBeat" | "removeWorkerBeat" | "takeDeadWorkers"> {
  return {
    saveWorkerBeat: async (project, worker) => {
      const at = await store.saveWorkerBeat(project, worker);
      look();
      return at;
    },
    removeWorkerBeat: (project, worker) => store.removeWorkerBeat(project, worker),
    takeDeadWorkers: (project, except, olderThanMs) =>
      store.takeDeadWorkers(project, except, olderThanMs),
  };
}
