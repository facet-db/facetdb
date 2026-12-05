import { randomUUID } from "node:crypto";
import type { Clock } from "@facetdb/core";

/**
 * One worker polls a polling source at a time, by a lease kept in the store. Two workers that both
 * polled one table would each find every changed record and each pay the model for it; the state
 * hash only stops the second write. CockroachDB has no advisory lock and Oracle's needs a grant, so
 * the lease is a row of the store's `facetdb.cursors`, under `polling-lease:<project>:<source>`
 * (`<project>:<source>` the store's source id): the holder, the worker it belongs to, and the time
 * it runs to. The row is the source's: it goes with the source's uninstall, and it is never an
 * unfinished backfill (`done` is true, and the store's resume rows know the prefix).
 *
 * The holder is one connector, not one process: its worker's id and a random part made with the
 * keeper (`<worker id>/<uuid>`). A config reload opens the source's new connector before it closes
 * the old one, both in one worker: the old one's release deletes only the row it wrote, never one
 * the new connector took after it, and the new one takes the lease from the old like any waiter,
 * at its first ask after the old one's close lets go of it (within `LEASE_WAIT_MS`), saying nothing,
 * since it is its own worker that polls meanwhile.
 *
 * Every comparison of times between workers is the store's: a take writes the end of the lease as
 * the store's own time plus the lease's length, and a lease is free when that end is not after the
 * store's time, so two workers' clocks are never compared, however far apart they are. The
 * worker's own clocks measure only how long ago it sent its last take that landed: the store wrote
 * the end after that moment, so the lease is certainly this connector's for the lease's length from
 * then, and it stops asking `LEASE_MARGIN_MS` before that. It counts that time on two clocks and
 * takes the larger: the wall clock (`Clock.now`), which a step back (an NTP correction) would make
 * read too little, and a monotonic one (`Clock.monotonic`), which no step moves but which stands
 * still while the host is suspended, when the wall clock jumps instead. Either one reaching the
 * end is enough to stop.
 *
 * The holder:
 * - takes the lease before its first poll and before its first claim, and renews it on its own
 *   beat every `LEASE_RENEW_MS` (a pass that waits minutes on the model keeps it, as SQLite's lock
 *   does), and on any poll or claim that finds its last renewal that old;
 * - stops polling and claiming the moment its lease is no longer certainly its own, and the worker
 *   asks the model for none of the records it holds (`holds`, read by core's worker before each
 *   request);
 * - lets go of the lease at `release` (a clean stop: Ctrl+C, SIGTERM, a reload), so a waiting
 *   connector takes it at its next ask, within `LEASE_WAIT_MS`.
 *
 * A waiting worker asks again every `LEASE_WAIT_MS` and says once that another worker polls the
 * table, naming it by its worker id. A holder killed without a close leaves a lease that ends at
 * most `LEASE_MS` after the death, which the waiter takes at most `LEASE_WAIT_MS` later: 90 + 15 =
 * 105 seconds, under the 2 minutes promised, with 15 seconds for the statements' trips.
 */

/** How the run key of a polling source's lease begins. */
export const POLLING_LEASE_PREFIX = "polling-lease:";

/** The run key of a source's lease: `polling-lease:<project>:<source>`. */
export function pollingLeaseRun(project: string, source: string): string {
  return `${POLLING_LEASE_PREFIX}${project}:${source}`;
}

/** How long a take or a renewal holds the lease, by the store's clock. */
export const LEASE_MS = 90_000;

/**
 * How often the holder renews on its own beat: four beats to the lease's length, so three may fail
 * in a row (a slow store, a moment out of reach) before the holder stops.
 */
export const LEASE_RENEW_MS = 20_000;

/** How often a connector that does not hold the lease asks for it again. */
export const LEASE_WAIT_MS = 15_000;

/**
 * How long before the lease could end, by its own clocks, the holder stops polling and asking: the
 * store's end is at least `LEASE_MS` after the take was sent, so the holder stops at least this
 * long before any other connector can take the lease, whatever the clocks of the two machines read.
 */
export const LEASE_MARGIN_MS = 10_000;

/** Who holds a lease, as the store's row says: its worker's id, and its end by the store's clock (ISO). */
export type LeaseHolder = { readonly worker: string; readonly until: string };

/** A take's outcome: the lease is this connector's now, or another's (named when the read found it). */
export type LeaseTake =
  | { readonly held: true }
  | { readonly held: false; readonly by: LeaseHolder | undefined };

/**
 * The store's door to the polling leases (`@facetdb/postgres`'s `createPollingLeases`): one atomic
 * statement takes or renews, one lets go. Run keys come from `pollingLeaseRun`.
 */
export type PollingLeases = {
  /**
   * Takes the lease for `holder` (one connector, of the worker `worker`), or renews it, for `ms` by
   * the store's clock: only when it is free, ended, or already `holder`'s. Otherwise it is
   * another's, named when a read finds it.
   */
  take(run: string, holder: string, worker: string, ms: number): Promise<LeaseTake>;
  /** Lets go of the lease when `holder` holds it; changes nothing otherwise. */
  release(run: string, holder: string): Promise<void>;
};

/**
 * Runs `beat` every `ms` until the returned function stops it. A beat never rejects. As SQLite's
 * lock heartbeat: a test passes its own, beaten by hand.
 */
export type Repeat = (ms: number, beat: () => Promise<void>) => () => void;

/**
 * Real timers, for the worker's process. A beat still running when the next is due is not doubled.
 * The timer is unref'd: the lease never keeps a process alive, the worker's own loop does.
 */
export const repeatEvery: Repeat = (ms, beat) => {
  let running = false;
  const done = () => {
    running = false;
  };
  const timer = setInterval(() => {
    if (running) {
      return;
    }
    running = true;
    beat().then(done, done);
  }, ms);
  timer.unref();
  return () => clearInterval(timer);
};

/** What a polling connector is given to keep its source's lease. */
export type PollingLeaseOptions = {
  readonly leases: PollingLeases;
  /** The source's lease key (`pollingLeaseRun`). */
  readonly run: string;
  /** This worker's id, as the other workers' words name it; the holder adds a part of its own. */
  readonly worker: string;
  /** The clock no wall-clock step moves (`Clock.monotonic` of the worker's clock). */
  readonly monotonic: () => number;
  /** The renewal beat; real timers by default (`repeatEvery`). */
  readonly repeat?: Repeat;
};

export type LeaseKeeper = {
  /**
   * For a poll or a claim: whether this connector holds the lease, renewing it when its last
   * renewal is `LEASE_RENEW_MS` old, or asking for it when it is not held and the last ask is
   * `LEASE_WAIT_MS` old. A store that cannot be reached rejects. With `once` (`worker --once`'s one
   * poll), it asks the store at once, and a lease it cannot take is said in the words of a run that
   * ends, never in a running waiter's.
   */
  hold(options?: { readonly once?: boolean }): Promise<boolean>;
  /**
   * Whether the lease is certainly this connector's now, by both of its clocks, with no trip to the
   * store: false from `LEASE_MARGIN_MS` before the store could end it unrenewed.
   */
  holds(): boolean;
  /**
   * How many times this connector has taken the lease when it was not certainly its own: a poll
   * that sees the count move reads the table whole, since another may have polled it meanwhile.
   */
  taken(): number;
  /** Stops the beat and lets go of the lease if this connector holds it. Nothing is taken after. */
  release(): Promise<void>;
};

/** The keeper's own words, each naming the table. */
export type LeaseVoice = {
  readonly label: string;
  readonly warn: (line: string) => void;
};

/** One lease for one connector: taken, renewed and let go of by this connector alone. */
export function createLeaseKeeper(
  options: PollingLeaseOptions & LeaseVoice & { readonly clock: Clock },
): LeaseKeeper {
  const { leases, run, worker, monotonic, clock, warn, label, repeat = repeatEvery } = options;
  const holder = `${worker}/${randomUUID()}`;
  /** A moment on both clocks. */
  type Instant = { readonly wall: number; readonly mono: number };
  const instant = (): Instant => ({ wall: clock.now(), mono: monotonic() });
  /** How long ago `then` was, the larger of the two clocks' readings. */
  const since = (then: Instant): number => {
    const now = instant();
    return Math.max(now.wall - then.wall, now.mono - then.mono);
  };
  // Whether the last take that answered gave the lease to this connector.
  let holding = false;
  // When the last take that landed was sent: the lease is certain for `LEASE_MS - LEASE_MARGIN_MS`.
  let renewed: Instant | undefined;
  // When this connector last asked: a waiting one asks again `LEASE_WAIT_MS` after.
  let asked: Instant | undefined;
  let generation = 0;
  let closed = false;
  let inFlight: Promise<boolean> | undefined;
  let stopBeat: (() => void) | undefined;
  // Whether the log has said this worker stands by since it last held the lease: once per change.
  let told = false;
  // Whether the beat's last renewal failed: a run of failures is said once.
  let beatFailing = false;

  const holds = (): boolean =>
    !closed && holding && renewed !== undefined && since(renewed) < LEASE_MS - LEASE_MARGIN_MS;

  async function takeOnce(once: boolean): Promise<boolean> {
    // Read before the take: whether the lease is still certainly this connector's at its send.
    const certain = holds();
    const sent = instant();
    asked = sent;
    const result = await leases.take(run, holder, worker, LEASE_MS);
    if (result.held) {
      // Not certainly this connector's until now: another may have polled the table meanwhile.
      if (!certain) {
        generation += 1;
      }
      if (!holding && told) {
        warn(`this worker took over polling ${label}`);
      }
      told = false;
      holding = true;
      renewed = sent;
      if (!closed) {
        stopBeat ??= repeat(LEASE_RENEW_MS, beat);
      }
      return holds();
    }
    const lost = holding;
    holding = false;
    stopBeat?.();
    stopBeat = undefined;
    if (once) {
      // `worker --once` asks once and ends, so it says so in words of its own, even when the store
      // no longer names the holder (it let go between the take and the read).
      told = true;
      warn(
        result.by === undefined
          ? `the polling lease on ${label} was held by another worker a moment ago, and the store could not say which; one worker polls a table at a time, so this run asked none of its records. Run facetdb worker --once again.`
          : `${label} is polled by another worker (${result.by.worker}); one worker polls a table at a time, so this run asked none of its records. The worker that holds the lease answers them.`,
      );
      return false;
    }
    // Its own worker's other connector (a reload's, about to close) says nothing: the source is
    // polled by this worker meanwhile. A read that finds no holder says nothing either: it let go
    // between the take and the read, and the next ask, `LEASE_WAIT_MS` on, takes the lease.
    if (result.by !== undefined && result.by.worker !== worker && !told) {
      told = true;
      warn(
        lost
          ? `${label} is now polled by another worker (${result.by.worker}): this worker went 90 seconds without renewing its lease (a pause, or the store out of reach), so it asks none of its records. No record is lost: the other worker asks them.`
          : `${label} is polled by another worker (${result.by.worker}); one worker polls a table at a time, so this one asks none of its records. A worker left running takes over within 2 minutes of the other stopping.`,
      );
    }
    return false;
  }

  /** One take at a time: a poll, a claim and the beat that meet share it. */
  function attempt(once = false): Promise<boolean> {
    if (inFlight === undefined) {
      const pending = takeOnce(once).finally(() => {
        inFlight = undefined;
      });
      inFlight = pending;
    }
    return inFlight;
  }

  async function beat(): Promise<void> {
    if (closed || !holding) {
      return;
    }
    try {
      await attempt();
      beatFailing = false;
    } catch (error) {
      if (!beatFailing && renewed !== undefined) {
        beatFailing = true;
        const stops = new Date(renewed.wall + LEASE_MS - LEASE_MARGIN_MS).toISOString();
        warn(
          `the polling lease on ${label} could not be renewed (${error instanceof Error ? error.message : String(error)}); this worker tries again every ${LEASE_RENEW_MS / 1000} seconds, and asks none of the table's records after ${stops} unless a renewal lands first`,
        );
      }
    }
  }

  return {
    async hold(options) {
      if (closed) {
        return false;
      }
      if (options?.once === true) {
        return attempt(true);
      }
      if (holds() && renewed !== undefined && since(renewed) < LEASE_RENEW_MS) {
        return true;
      }
      if (!holding && asked !== undefined && since(asked) < LEASE_WAIT_MS) {
        return false;
      }
      return attempt();
    },
    holds,
    taken: () => generation,
    async release() {
      closed = true;
      stopBeat?.();
      stopBeat = undefined;
      // A take on its way may land: wait for it, so a lease it gave is let go of too.
      await inFlight?.catch(() => false);
      if (!holding) {
        return;
      }
      holding = false;
      await leases.release(run, holder);
    },
  };
}
