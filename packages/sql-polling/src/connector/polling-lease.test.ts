import {
  type Clock,
  createWorker,
  DEFAULT_WORKER_LIMITS,
  type ModelProvider,
  type ProviderRequest,
  type QuestionSet,
  type RecordKey,
  type SourceReviews,
  type SpendingGate,
  stateHash,
} from "@facetdb/core";
import { FakeDecisionLog, freshHeldModel } from "@facetdb/core/testing";
import { describe, expect, it } from "vitest";
import type { PollingRow } from "../dialect/index.ts";
import { labelOf, tableOf } from "../install/index.ts";
import {
  type MemoryCursors,
  type MemoryLeases,
  memoryCursors,
  memoryLeases,
  plainDialect,
  type RecordingClient,
  recordingClient,
} from "../testing/index.ts";
import {
  createPollingConnector,
  LEASE_MARGIN_MS,
  LEASE_MS,
  LEASE_RENEW_MS,
  LEASE_WAIT_MS,
  type PollingTarget,
  pollingLeaseRun,
  queuedMarkRun,
  type Repeat,
} from "./index.ts";

/**
 * One worker polls a polling source at a time, by a lease in the store's cursors. On the plain
 * dialect and a recording client answering from one table shared by every worker, the store's
 * leases in memory (`memoryLeases`) over the store's own clock, and worker clocks that move only
 * with the world's time (each may be skewed against the store's) and park each watch in its sleeps,
 * so a test runs the steps it asks for and no more. The renewal beat is beaten by hand.
 */

const questionSet: QuestionSet = {
  questions: [{ type: "noul", name: "is_spam", instructions: "Is this spam?", stakes: "low" }],
  read: ["title"],
  model: "jev-1.14.0",
  thresholds: {},
};

const PROJECT = { id: "proj_tickets", name: "Tickets" };

const target: PollingTarget = {
  project: PROJECT,
  table: "tickets",
  key: "id",
  onChange: "reset",
  questionSet,
};

const RUN = pollingLeaseRun(PROJECT.id, "tickets");
const MARK_RUN = queuedMarkRun(PROJECT.id, "tickets");
const LABEL = labelOf(tableOf(plainDialect, target));
const TABLE = `"main"."tickets"`;
const START = Date.parse("2026-11-20T09:00:00.000Z");

const waitingLine = (holder: string) =>
  `${LABEL} is polled by another worker (${holder}); one worker polls a table at a time, so this one asks none of its records. A worker left running takes over within 2 minutes of the other stopping.`;
const tookOverLine = `this worker took over polling ${LABEL}`;
const lostLine = (holder: string) =>
  `${LABEL} is now polled by another worker (${holder}): this worker went 90 seconds without renewing its lease (a pause, or the store out of reach), so it asks none of its records. No record is lost: the other worker asks them.`;

/** The world's time: the store's clock reads it as it is, each worker's with its own skew. */
type World = { time: number };

/**
 * A worker's clock: the world's time plus its skew. A sleep moves no time; it parks until the test
 * steps the worker, so a watch polls only when asked.
 */
class StepClock implements Clock {
  readonly sleeps: number[] = [];
  readonly #world: World;
  #skew: number;
  // How far the monotonic clock lags the world's time: it stands still while the host sleeps.
  #lag = 0;
  #wake: (() => void)[] = [];
  #onPark: (() => void)[] = [];

  constructor(world: World, skew: number) {
    this.#world = world;
    this.#skew = skew;
  }

  now(): number {
    return this.#world.time + this.#skew;
  }

  monotonic(): number {
    return this.#world.time - this.#lag;
  }

  /** A wall-clock step (an NTP correction, `date -s`): the wall clock alone moves, by `ms`. */
  stepWall(ms: number): void {
    this.#skew += ms;
  }

  /** The host suspended for `ms`: the world's time and the wall clock go on, the monotonic does not. */
  suspend(ms: number): void {
    this.#world.time += ms;
    this.#lag += ms;
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    this.sleeps.push(ms);
    if (signal?.aborted === true) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.#wake.push(resolve);
      for (const parked of this.#onPark.splice(0)) {
        parked();
      }
    });
  }

  /** Ends the parked sleep (none before the first step); resolves when the next one parks. */
  step(): Promise<void> {
    const parked = new Promise<void>((resolve) => {
      this.#onPark.push(resolve);
    });
    for (const wake of this.#wake.splice(0)) {
      wake();
    }
    return parked;
  }

  /** Ends every parked sleep for good: the watch's last turn after a close. */
  release(): void {
    for (const wake of this.#wake.splice(0)) {
      wake();
    }
  }
}

/** The renewal beat, beaten by hand: `beat` runs each beat running now, as one timer tick. */
function manualRepeat() {
  const beats = new Set<() => Promise<void>>();
  const repeat: Repeat = (_ms, beat) => {
    beats.add(beat);
    return () => {
      beats.delete(beat);
    };
  };
  return {
    repeat,
    running: () => beats.size,
    async beat(): Promise<void> {
      for (const beat of [...beats]) {
        await beat();
      }
    },
  };
}

type Row = { title: string; hash: string | null; status: string | null; changed: string };

/** The keys of a statement's `in` list: its first binds. */
function listed(text: string, params: readonly unknown[]): string[] {
  const count = /\bin \(([^)]*)\)/.exec(text)?.[1]?.split(",").length ?? 0;
  return params.slice(0, count).map(String);
}

/**
 * The application's table, as the plain dialect's SQL leaves it: the whole-table poll, the poll by
 * the last-changed column `updated_at` from a cursor (with its keyset page), `read`'s `in` list,
 * `write`'s row lock and update, the poll's pending mark and `enqueue`'s capitals. FacetDB's own
 * writes never move `updated_at`; the application's edits do. Each worker reaches it through a
 * client of its own, so a test counts each worker's polls.
 */
function table() {
  const rows = new Map<string, Row>();
  let edits = 0;
  const shown = (key: string, row: Row): PollingRow => ({
    k: key,
    s0: row.title,
    h: row.hash,
    x: false,
    t: row.status,
    c: row.changed,
  });
  const client = (): RecordingClient =>
    recordingClient((text, params) => {
      if (text.startsWith("select ")) {
        if (text.endsWith(" for update")) {
          const key = String(params[0]);
          const row = rows.get(key);
          return row === undefined ? [] : [shown(key, row)];
        }
        let all = [...rows].sort(([a, one], [b, two]) =>
          one.changed === two.changed ? a.localeCompare(b) : one.changed.localeCompare(two.changed),
        );
        if (text.includes(`where "id" in (`)) {
          const wanted = new Set(listed(text, params));
          return all.filter(([key]) => wanted.has(key)).map(([key, row]) => shown(key, row));
        }
        const [first, second] = params.map(String);
        if (text.includes(`where "updated_at" >= :1`)) {
          all = all.filter(([, row]) => first !== undefined && row.changed >= first);
        } else if (text.includes(`where ("updated_at" > :1 or`)) {
          all = all.filter(
            ([key, row]) =>
              first !== undefined &&
              second !== undefined &&
              (row.changed > first || (row.changed === first && key > second)),
          );
        } else if (text.includes(" where ")) {
          return [];
        }
        return all.map(([key, row]) => shown(key, row));
      }
      if (text.startsWith(`update ${TABLE} set "facetdb_state_hash" = upper(`)) {
        for (const key of listed(text, params)) {
          const row = rows.get(key);
          if (row?.hash !== undefined && row.hash !== null) {
            row.hash = row.hash.toUpperCase();
          }
        }
        return [];
      }
      if (text.startsWith(`update ${TABLE} set "facetdb_status" = 'pending'`)) {
        for (const key of listed(text, params)) {
          const row = rows.get(key);
          if (row !== undefined) {
            row.status = "pending";
          }
        }
        return [];
      }
      if (text.startsWith(`update ${TABLE} set `)) {
        const row = rows.get(String(params[0]));
        const bound = (column: string) => {
          const at = new RegExp(`"${column}" = :(\\d+)`).exec(text)?.[1];
          return params[Number(at) - 1];
        };
        if (row !== undefined) {
          row.status = String(bound("facetdb_status"));
          row.hash = String(bound("facetdb_state_hash"));
        }
        return [];
      }
      return [];
    });
  return {
    rows,
    client,
    /** A record the application inserted or changed: never answered at this state. */
    edit(key: string, title: string): void {
      const row = rows.get(key);
      edits += 1;
      rows.set(key, {
        title,
        hash: row?.hash ?? null,
        status: row?.status ?? null,
        changed: String(edits).padStart(6, "0"),
      });
    },
    /** A record answered at its state long ago, as the loop's write leaves it. */
    answered(key: string, title: string): void {
      rows.set(key, {
        title,
        hash: stateHash(questionSet.read, { title }),
        status: "done",
        changed: "000000",
      });
    },
  };
}

type Table = ReturnType<typeof table>;

/** The whole-table selects a client sent: the polls. */
const pollsOf = (client: RecordingClient): number =>
  client.statements.filter(
    (statement) => statement.text.startsWith("select ") && !statement.text.includes(" where "),
  ).length;

/**
 * One worker's polling connector on the table, keeping the source's lease in `leases` as worker
 * `worker`, its clock skewed by `skew` against the store's; `step` runs its watch to its next
 * sleep. It reads the table whole each poll, or, given `marks` (the store's cursors, shared), polls
 * by `updated_at` and reads and saves the backfill's queued mark there.
 */
function workerOf(
  worker: string,
  db: Table,
  leases: MemoryLeases,
  world: World,
  options: { readonly skew?: number; readonly marks?: MemoryCursors } = {},
) {
  const clock = new StepClock(world, options.skew ?? 0);
  const beats = manualRepeat();
  const lines: string[] = [];
  const client = db.client();
  const connector = createPollingConnector(plainDialect, client, target, {
    ...(options.marks === undefined
      ? { fullScanChosen: true }
      : {
          lastChangedColumn: "updated_at",
          queuedMark: { cursors: options.marks.cursors, run: MARK_RUN },
        }),
    clock,
    warn: (line) => lines.push(line),
    lease: {
      leases,
      run: RUN,
      worker,
      monotonic: () => clock.monotonic(),
      repeat: beats.repeat,
    },
  });
  const yielded: (readonly RecordKey[])[] = [];
  let loop: Promise<void> | undefined;
  const run = () =>
    (loop ??= (async () => {
      for await (const keys of connector.watch()) {
        yielded.push(keys);
      }
    })());
  return {
    worker,
    connector,
    clock,
    beats,
    lines,
    client,
    polls: () => pollsOf(client),
    yielded: () => yielded.flat(),
    /** Runs the watch to its next sleep: a poll and its wait, or one ask for the lease. */
    async step(): Promise<void> {
      const parked = clock.step();
      const failed = run().then(
        () => new Error("the watch ended"),
        (error: unknown) => error,
      );
      const outcome = await Promise.race([parked.then(() => undefined), failed]);
      if (outcome !== undefined) {
        throw outcome;
      }
    },
    /** A clean stop: the connector closes and its watch ends. */
    async stop(): Promise<void> {
      await connector.close();
      clock.release();
      await loop;
    },
  };
}

/**
 * Core's worker loop over each connector, one provider for all that remembers every request. Each
 * loop its own decision log: no loop finds another's answer, so only the lease keeps a second
 * request off a record.
 */
function asking(workers: readonly ReturnType<typeof workerOf>[]) {
  const requests: ProviderRequest[] = [];
  const provider: ModelProvider = {
    ask(request) {
      requests.push(request);
      return Promise.resolve({
        model: "jev-1.14.0",
        answers: { is_spam: { type: "noul", probability: 0.05 } },
        usage: { inputTokens: 10, outputTokens: 1 },
      });
    },
  };
  const unlimited: SpendingGate = {
    allowsWork: () => Promise.resolve(true),
    admit: () => Promise.resolve("unlimited"),
    settle: () => Promise.resolve(),
    record: () => Promise.resolve(),
    finish: () => Promise.resolve(),
  };
  const reviews: SourceReviews = {
    upsert: () => Promise.resolve(),
    remove: () => Promise.resolve(),
    withdraw: () => Promise.resolve(),
  };
  const loops = workers.map((worker) =>
    createWorker({
      connector: worker.connector,
      provider,
      log: new FakeDecisionLog(),
      reviews,
      actions: [],
      clock: worker.clock,
      limits: DEFAULT_WORKER_LIMITS,
      questionSet,
      version: 1,
      heldModel: freshHeldModel(1),
      spending: unlimited,
    }),
  );
  return {
    requests,
    loops,
    /** The titles asked, in order. */
    asked: () => requests.map((request) => request.state["title"]),
    /** Every loop's pass, twice over. */
    async passes(): Promise<void> {
      for (const pass of [...loops, ...loops]) {
        await pass.runOnce();
      }
    },
  };
}

function setup() {
  const world: World = { time: START };
  const db = table();
  db.edit("a", "first");
  db.edit("b", "second");
  // The store's clock is the world's own.
  const leases = memoryLeases(() => world.time);
  return { world, db, leases };
}

describe("one worker polls a polling source at a time", () => {
  it("@timing a second connector neither polls nor claims while the first renews, and says so once", async () => {
    const { world, db, leases } = setup();
    const first = workerOf("worker-a", db, leases, world);
    const second = workerOf("worker-b", db, leases, world);

    await first.step();
    expect(first.yielded()).toEqual(["a", "b"]);
    expect(first.polls()).toBe(1);
    await second.step();
    expect(second.lines).toEqual([waitingLine("worker-a")]);
    expect(second.clock.sleeps).toEqual([LEASE_WAIT_MS]);

    // Ten minutes of the first renewing on its beat while the second asks on its own.
    for (let elapsed = 5_000; elapsed <= 600_000; elapsed += 5_000) {
      world.time += 5_000;
      if (elapsed % LEASE_RENEW_MS === 0) {
        await first.beats.beat();
      }
      if (elapsed % LEASE_WAIT_MS === 0) {
        await second.step();
      }
      expect(await second.connector.claim(20)).toEqual([]);
      expect(second.connector.holdsClaims?.()).toBe(false);
    }
    expect(second.polls()).toBe(0);
    expect(second.client.statements).toEqual([]);
    expect(second.lines).toHaveLength(1);
    expect(first.connector.holdsClaims?.()).toBe(true);
    expect(await first.connector.claim(20)).toEqual(["a", "b"]);
    expect(leases.rows.get(RUN)?.worker).toBe("worker-a");

    await first.stop();
    await second.stop();
  });

  it("asks the model once per record with two workers running on one source", async () => {
    const { world, db, leases } = setup();
    const first = workerOf("worker-a", db, leases, world);
    const second = workerOf("worker-b", db, leases, world);
    const { requests, loops } = asking([first, second]);

    await first.step();
    await second.step();
    for (const pass of [...loops, ...loops]) {
      await pass.runOnce();
    }
    expect(requests.map((request) => request.state["title"])).toEqual(["first", "second"]);

    // A change: the holder's next poll finds it, and it alone asks.
    db.edit("a", "first, edited");
    world.time += LEASE_WAIT_MS;
    await first.beats.beat();
    await first.step();
    await second.step();
    for (const pass of [...loops, ...loops]) {
      await pass.runOnce();
    }
    expect(requests.map((request) => request.state["title"])).toEqual([
      "first",
      "second",
      "first, edited",
    ]);
    expect(second.polls()).toBe(0);

    await first.stop();
    await second.stop();
  });

  it("@timing a worker killed without a close leaves the source to the next within 2 minutes, whose first poll reads the table whole", async () => {
    const { world, db, leases } = setup();
    const first = workerOf("worker-a", db, leases, world);
    const second = workerOf("worker-b", db, leases, world);
    await first.step();
    expect(await first.connector.claim(20)).toEqual(["a", "b"]);
    await second.step();

    // Killed: no beat, no close, its claims never settled.
    const killed = world.time;
    let tookOver: number | undefined;
    for (let elapsed = 5_000; elapsed <= 180_000 && tookOver === undefined; elapsed += 5_000) {
      world.time += 5_000;
      if (elapsed % LEASE_WAIT_MS === 0) {
        await second.step();
        if (second.polls() > 0) {
          tookOver = world.time;
        }
      }
    }
    // The lease ends 90 seconds after the last renewal; the waiter asks every 15.
    expect(tookOver).toBe(killed + LEASE_MS);
    expect((tookOver ?? Number.POSITIVE_INFINITY) - killed).toBeLessThanOrEqual(
      LEASE_MS + LEASE_WAIT_MS,
    );
    expect(LEASE_MS + LEASE_WAIT_MS).toBeLessThan(120_000);
    expect(second.lines).toEqual([waitingLine("worker-a"), tookOverLine]);
    // Nothing the dead worker claimed is lost: the stored hash still differs, the whole read finds it.
    expect(second.yielded()).toEqual(["a", "b"]);
    expect(await second.connector.claim(20)).toEqual(["a", "b"]);

    await second.stop();
  });

  it("a closed connector frees the lease at once: the waiting one takes it at its next ask", async () => {
    const { world, db, leases } = setup();
    const first = workerOf("worker-a", db, leases, world);
    const second = workerOf("worker-b", db, leases, world);
    await first.step();
    await second.step();
    expect(first.beats.running()).toBe(1);

    await first.stop();
    expect(leases.rows.has(RUN)).toBe(false);
    expect(first.beats.running()).toBe(0);
    expect(await first.connector.claim(20)).toEqual([]);

    world.time += LEASE_WAIT_MS;
    await second.step();
    expect(second.polls()).toBe(1);
    expect(second.lines).toEqual([waitingLine("worker-a"), tookOverLine]);
    expect(leases.rows.get(RUN)?.worker).toBe("worker-b");

    // A connector that never held the lease lets go of nothing at its close.
    const releases = leases.counts.releases;
    const idle = workerOf("worker-c", db, leases, world);
    await idle.connector.close();
    expect(leases.counts.releases).toBe(releases);
    await second.stop();
    expect(leases.rows.has(RUN)).toBe(false);
  });

  it("@timing a holder that stalls stops asking before the store could give its lease away, and says once that it lost it", async () => {
    const { world, db, leases } = setup();
    const first = workerOf("worker-a", db, leases, world);
    const second = workerOf("worker-b", db, leases, world);
    await first.step();
    expect(await first.connector.claim(20)).toEqual(["a", "b"]);
    await second.step();
    const renewed = world.time;

    // A pause (a laptop asleep, a long GC, the store out of reach): no beat lands.
    world.time = renewed + LEASE_MS - LEASE_MARGIN_MS - 1;
    expect(first.connector.holdsClaims?.()).toBe(true);
    world.time += 1;
    // Ten seconds before the store's end: no request goes for what it holds.
    expect(first.connector.holdsClaims?.()).toBe(false);
    // The store still says the lease is the first's: the second waits on.
    await second.step();
    expect(second.polls()).toBe(0);

    // Its next ask, 15 seconds on, after the store's end.
    world.time += LEASE_WAIT_MS;
    expect(world.time).toBeGreaterThanOrEqual(renewed + LEASE_MS);
    await second.step();
    expect(second.polls()).toBe(1);

    // The first wakes: it claims nothing, says so once, and its watch reads nothing of the table.
    expect(await first.connector.claim(20)).toEqual([]);
    expect(await first.connector.claim(20)).toEqual([]);
    expect(first.lines).toEqual([lostLine("worker-b")]);
    await first.step();
    expect(first.polls()).toBe(1);
    expect(first.beats.running()).toBe(0);

    // The second stops cleanly: the first takes the lease back at its next ask and reads it whole.
    await second.stop();
    world.time += LEASE_WAIT_MS;
    await first.step();
    expect(first.polls()).toBe(2);
    expect(first.lines).toEqual([lostLine("worker-b"), tookOverLine]);
    await first.stop();
  });

  it("@timing compares no worker's clock with another's: an hour ahead or behind, neither takes a renewed lease, and the takeover follows the store's time", async () => {
    const { world, db, leases } = setup();
    const behind = workerOf("worker-a", db, leases, world, { skew: -3_600_000 });
    const ahead = workerOf("worker-b", db, leases, world, { skew: 3_600_000 });
    await behind.step();
    expect(behind.polls()).toBe(1);
    await ahead.step();
    expect(ahead.lines).toEqual([waitingLine("worker-a")]);

    for (let elapsed = 5_000; elapsed <= 300_000; elapsed += 5_000) {
      world.time += 5_000;
      if (elapsed % LEASE_RENEW_MS === 0) {
        await behind.beats.beat();
      }
      if (elapsed % LEASE_WAIT_MS === 0) {
        await ahead.step();
      }
      expect(behind.connector.holdsClaims?.()).toBe(true);
    }
    expect(ahead.polls()).toBe(0);

    // The holder dies right after a renewal: the lease ends 90 seconds later by the store's clock.
    await behind.beats.beat();
    const killed = world.time;
    let tookOver: number | undefined;
    for (let elapsed = 5_000; tookOver === undefined && elapsed <= 180_000; elapsed += 5_000) {
      world.time += 5_000;
      if (elapsed % LEASE_WAIT_MS === 0) {
        await ahead.step();
        if (ahead.polls() > 0) {
          tookOver = world.time;
        }
      }
    }
    expect(tookOver).toBe(killed + LEASE_MS);
    await ahead.stop();
  });

  it("under --once (no watch) claims nothing while another worker holds the lease, says so once, and asks the store no more than every 15 seconds", async () => {
    const { world, db, leases } = setup();
    const running = workerOf("worker-a", db, leases, world);
    await running.step();
    const once = workerOf("worker-c", db, leases, world);
    const takes = leases.counts.takes;
    expect(await once.connector.claim(20)).toEqual([]);
    expect(await once.connector.claim(20)).toEqual([]);
    expect(leases.counts.takes).toBe(takes + 1);
    expect(once.lines).toEqual([waitingLine("worker-a")]);
    expect(once.client.statements).toEqual([]);
    await once.connector.close();
    await running.stop();
  });

  it("@timing a renewal that fails is said once, the holder stops asking at its margin, and a later renewal resumes it", async () => {
    const { world, db, leases } = setup();
    const holder = workerOf("worker-a", db, leases, world);
    await holder.step();
    const renewed = world.time;
    for (const at of [1, 2, 3]) {
      world.time = renewed + at * LEASE_RENEW_MS;
      leases.failNext("take", new Error("the store did not answer"));
      await holder.beats.beat();
    }
    expect(holder.lines).toEqual([
      `the polling lease on ${LABEL} could not be renewed (the store did not answer); this worker tries again every 20 seconds, and asks none of the table's records after 2026-11-20T09:01:20.000Z unless a renewal lands first`,
    ]);
    world.time = renewed + LEASE_MS - LEASE_MARGIN_MS;
    expect(holder.connector.holdsClaims?.()).toBe(false);
    // Still its own in the store (no one else asked): the next renewal lands and it asks again.
    world.time = renewed + LEASE_MS - 1;
    await holder.beats.beat();
    expect(holder.connector.holdsClaims?.()).toBe(true);
    expect(holder.lines).toHaveLength(1);
    await holder.stop();
  });

  it("a store that cannot be reached fails the poll, never reads it as the lease held", async () => {
    const { world, db, leases } = setup();
    const holder = workerOf("worker-a", db, leases, world);
    leases.failNext("take", new Error("the store did not answer"));
    await expect(holder.step()).rejects.toThrow("the store did not answer");
    expect(holder.polls()).toBe(0);
    await expect(holder.connector.claim(20)).resolves.toEqual([]);
    await holder.connector.close();
  });
});

describe("what a connector without the lease queues reaches the holder", () => {
  it("records a waiting worker queues (a whole-set backfill from its studio) are asked by the holder, every one once, through the queued mark", async () => {
    const { world, db, leases } = setup();
    db.answered("c", "third");
    db.answered("d", "fourth");
    const marks = memoryCursors();
    const holder = workerOf("worker-a", db, leases, world, { marks });
    const standby = workerOf("worker-b", db, leases, world, { marks });
    const model = asking([holder, standby]);

    await holder.step();
    await standby.step();
    await model.passes();
    expect(model.asked()).toEqual(["first", "second"]);

    // The standby's watch runs (it waits for the lease): its enqueue saves the mark all the same,
    // and keeps nothing in its own queue.
    expect(await standby.connector.enqueue(["c", "d"])).toEqual(["c", "d"]);
    expect(marks.rows.has(MARK_RUN)).toBe(true);
    expect(await standby.connector.claim(20)).toEqual([]);

    // The holder polls by updated_at, which the capitals never move: the mark makes it read whole.
    await holder.step();
    expect(holder.yielded()).toEqual(["a", "b", "c", "d"]);
    await model.passes();
    await holder.step();
    await standby.step();
    await model.passes();
    expect(model.asked()).toEqual(["first", "second", "third", "fourth"]);

    await holder.stop();
    await standby.stop();
  });

  it("@timing what a worker queues or lets go of after it lost the lease, once the new holder's takeover read is done, the new holder asks, once", async () => {
    const { world, db, leases } = setup();
    db.answered("c", "third");
    db.answered("d", "fourth");
    const marks = memoryCursors();
    const first = workerOf("worker-a", db, leases, world, { marks });
    const second = workerOf("worker-b", db, leases, world, { marks });
    await first.step();
    await second.step();
    expect(await first.connector.claim(20)).toEqual(["a", "b"]);
    // An added-questions backfill in the first worker holds d while it asks.
    expect(await first.connector.claimKey("d")).toBe(true);

    // The first stalls past its lease; the second takes over and reads the table whole: a and b,
    // never answered; c and d are answered at their states, so not there.
    world.time += LEASE_MS;
    await second.step();
    expect(second.yielded()).toEqual(["a", "b"]);
    expect(await second.connector.claim(20)).toEqual(["a", "b"]);

    // After that read: the first queues c (a backfill page), its backfill lets d go (asked whole by
    // the worker), and its loop lets go of a and b (core's worker asks none once the lease is gone).
    expect(first.connector.holdsClaims?.()).toBe(false);
    expect(await first.connector.enqueue(["c"])).toEqual(["c"]);
    await first.connector.release(["d"]);
    await first.connector.release(["a", "b"]);
    expect(await first.connector.claim(20)).toEqual([]);
    expect(first.lines).toEqual([lostLine("worker-b")]);
    expect(db.rows.get("d")?.hash).toBe(
      stateHash(questionSet.read, { title: "fourth" }).toUpperCase(),
    );

    // The second's next poll reads the mark and the table whole: c and d, each once; a and b it
    // holds already.
    world.time += 10_000;
    await second.step();
    expect(second.yielded()).toEqual(["a", "b", "c", "d"]);
    expect(await second.connector.claim(20)).toEqual(["c", "d"]);
    expect(await first.connector.claim(20)).toEqual([]);

    await first.stop();
    await second.stop();
  });
});

describe("worker --once polls once, under the lease", () => {
  /** Core's passes over one connector until a pass claims nothing, as `worker --once` runs them. */
  async function passesUntilEmpty(model: ReturnType<typeof asking>): Promise<number> {
    const [loop] = model.loops;
    let passes = 0;
    for (;;) {
      passes += 1;
      const report = await loop?.runOnce();
      if (report === undefined || report.claimed === 0) {
        return passes;
      }
    }
  }

  it("takes the lease, reads the table whole once without a wait, and the passes ask every record it found once, a backfill's too; the close lets the lease go", async () => {
    const { world, db, leases } = setup();
    db.answered("c", "third");
    const marks = memoryCursors();
    // A terminal's `facetdb backfill` queued c, answered at its state: its hash in capitals.
    const backfill = workerOf("worker-b", db, leases, world, { marks });
    expect(await backfill.connector.enqueue(["c"])).toEqual(["c"]);
    await backfill.connector.close();

    const once = workerOf("worker-c", db, leases, world, { marks });
    const model = asking([once]);
    expect(await once.connector.poll?.()).toBe(true);
    expect(once.polls()).toBe(1);
    expect(once.clock.sleeps).toEqual([]);
    expect(leases.rows.get(RUN)?.worker).toBe("worker-c");
    expect(once.beats.running()).toBe(1);

    expect(await passesUntilEmpty(model)).toBe(2);
    expect([...model.asked()].sort()).toEqual(["first", "second", "third"]);
    expect(once.polls()).toBe(1);
    expect(db.rows.get("c")?.hash).toBe(stateHash(questionSet.read, { title: "third" }));

    await once.connector.close();
    expect(leases.rows.has(RUN)).toBe(false);
    expect(once.beats.running()).toBe(0);
    expect(once.lines).toEqual([]);
  });

  it("asks nothing while another worker holds the lease: false, nothing sent to the table, its own line once, and that worker's lease left", async () => {
    const { world, db, leases } = setup();
    const running = workerOf("worker-a", db, leases, world);
    await running.step();
    const once = workerOf("worker-c", db, leases, world);
    const model = asking([once]);

    expect(await once.connector.poll?.()).toBe(false);
    expect(once.client.statements).toEqual([]);
    expect(once.lines).toEqual([
      `${LABEL} is polled by another worker (worker-a); one worker polls a table at a time, so this run asked none of its records. The worker that holds the lease answers them.`,
    ]);
    expect(once.clock.sleeps).toEqual([]);
    expect(await passesUntilEmpty(model)).toBe(1);
    expect(model.requests).toEqual([]);
    expect(once.beats.running()).toBe(0);

    await once.connector.close();
    expect(leases.rows.get(RUN)?.worker).toBe("worker-a");
    await running.stop();
  });

  it("puts a released record first in the queue, as a jobs table's next claim takes it again", async () => {
    const { world, db, leases } = setup();
    db.edit("c", "third");
    const once = workerOf("worker-c", db, leases, world);
    expect(await once.connector.poll?.()).toBe(true);
    expect(await once.connector.claim(2)).toEqual(["a", "b"]);
    await once.connector.release(["b"]);
    expect(await once.connector.claim(2)).toEqual(["b", "c"]);
    await once.connector.close();
  });

  it("says so when the take is refused and the store names no holder (it let go in between): this run asked nothing, run it again", async () => {
    const { world, db, leases } = setup();
    // The take found the lease another's; the read after it found no row.
    const refused: MemoryLeases = {
      ...leases,
      take: () => Promise.resolve({ held: false, by: undefined }),
    };
    const once = workerOf("worker-c", db, refused, world);
    expect(await once.connector.poll?.()).toBe(false);
    expect(once.client.statements).toEqual([]);
    expect(once.lines).toEqual([
      `the polling lease on ${LABEL} was held by another worker a moment ago, and the store could not say which; one worker polls a table at a time, so this run asked none of its records. Run facetdb worker --once again.`,
    ]);
    expect(await once.connector.claim(20)).toEqual([]);
    await once.connector.close();
  });

  it("@timing a running worker whose take finds no holder says nothing and takes the lease at its next ask, 15 seconds on", async () => {
    const { world, db, leases } = setup();
    let refuse = true;
    const once: MemoryLeases = {
      ...leases,
      take: (...args) =>
        refuse ? Promise.resolve({ held: false, by: undefined }) : leases.take(...args),
    };
    const running = workerOf("worker-a", db, once, world);
    await running.step();
    expect(running.polls()).toBe(0);
    expect(running.lines).toEqual([]);
    expect(running.clock.sleeps).toEqual([LEASE_WAIT_MS]);
    refuse = false;
    world.time += LEASE_WAIT_MS;
    await running.step();
    expect(running.polls()).toBe(1);
    expect(running.lines).toEqual([]);
    await running.stop();
  });

  it("@timing keeps the lease on its beat through a long run, and asks nothing once it is no longer certainly its own", async () => {
    const { world, db, leases } = setup();
    const once = workerOf("worker-c", db, leases, world);
    expect(await once.connector.poll?.()).toBe(true);
    for (let elapsed = 0; elapsed < 3 * LEASE_MS; elapsed += LEASE_RENEW_MS) {
      world.time += LEASE_RENEW_MS;
      await once.beats.beat();
      expect(once.connector.holdsClaims?.()).toBe(true);
    }
    // The beat stops landing (the process paused): the run asks none of what it claimed.
    expect(await once.connector.claim(20)).toEqual(["a", "b"]);
    world.time += LEASE_MS - LEASE_MARGIN_MS;
    expect(once.connector.holdsClaims?.()).toBe(false);
    await once.connector.close();
  });

  it("a store that cannot be reached rejects the poll, and nothing of the table is read", async () => {
    const { world, db, leases } = setup();
    const once = workerOf("worker-c", db, leases, world);
    leases.failNext("take", new Error("the store did not answer"));
    await expect(once.connector.poll?.()).rejects.toThrow("the store did not answer");
    expect(once.client.statements).toEqual([]);
    await once.connector.close();
  });

  it("a closed connector polls nothing", async () => {
    const { world, db, leases } = setup();
    const once = workerOf("worker-c", db, leases, world);
    await once.connector.close();
    expect(await once.connector.poll?.()).toBe(false);
    expect(once.client.statements).toEqual([]);
    expect(leases.rows.has(RUN)).toBe(false);
  });
});

describe("one connector, one holder: a reload inside one worker", () => {
  it("the reload's new connector takes the lease at its first ask after the old one's close, and says nothing", async () => {
    const { world, db, leases } = setup();
    const old = workerOf("worker-a", db, leases, world);
    const fresh = workerOf("worker-a", db, leases, world);
    await old.step();
    await fresh.step();
    // Its own worker polls meanwhile: no line, no poll.
    expect(fresh.lines).toEqual([]);
    expect(fresh.polls()).toBe(0);
    expect(await fresh.connector.claim(20)).toEqual([]);

    await old.stop();
    world.time += LEASE_WAIT_MS;
    await fresh.step();
    expect(fresh.polls()).toBe(1);
    expect(fresh.lines).toEqual([]);
    expect(leases.rows.get(RUN)?.worker).toBe("worker-a");
    expect(fresh.connector.holdsClaims?.()).toBe(true);
    await fresh.stop();
  });

  it("@timing the old connector's late release leaves the row the new one took after its lease ended", async () => {
    const { world, db, leases } = setup();
    const old = workerOf("worker-a", db, leases, world);
    const fresh = workerOf("worker-a", db, leases, world);
    await old.step();
    await fresh.step();
    const oldRow = leases.rows.get(RUN);

    // The old one stalls past its lease; the new one takes it.
    world.time += LEASE_MS;
    await fresh.step();
    const freshRow = leases.rows.get(RUN);
    expect(freshRow?.holder).not.toBe(oldRow?.holder);
    expect(freshRow?.worker).toBe("worker-a");

    // The old one's close comes late: its release deletes only what it wrote, so the row stays.
    await old.stop();
    expect(leases.rows.get(RUN)).toEqual(freshRow);
    expect(fresh.connector.holdsClaims?.()).toBe(true);
    // And another worker is still refused.
    const other = workerOf("worker-b", db, leases, world);
    expect(await other.connector.claim(20)).toEqual([]);
    expect(other.lines).toEqual([waitingLine("worker-a")]);
    await other.connector.close();
    await fresh.stop();
  });
});

describe("the lease is held only while both clocks say so", () => {
  it("@timing a wall-clock step back of 60 seconds does not keep the lease past its margin: the monotonic clock ends it", async () => {
    const { world, db, leases } = setup();
    const holder = workerOf("worker-a", db, leases, world);
    await holder.step();
    world.time += 70_000;
    holder.clock.stepWall(-60_000);
    expect(holder.connector.holdsClaims?.()).toBe(true);
    // 80 seconds by the monotonic clock, 20 by the wall clock: no longer certain.
    world.time += 10_000;
    expect(holder.connector.holdsClaims?.()).toBe(false);
    await holder.connector.close();
  });

  it("@timing a suspend only the wall clock sees ends the lease's certainty at once", async () => {
    const { world, db, leases } = setup();
    const holder = workerOf("worker-a", db, leases, world);
    const other = workerOf("worker-b", db, leases, world);
    await holder.step();
    await other.step();
    // The host sleeps 100 seconds: the monotonic clock stands still, the store's lease ended.
    holder.clock.suspend(100_000);
    expect(holder.connector.holdsClaims?.()).toBe(false);
    await other.step();
    expect(other.polls()).toBe(1);
    expect(await holder.connector.claim(20)).toEqual([]);
    expect(holder.lines).toEqual([lostLine("worker-b")]);
    await holder.connector.close();
    await other.stop();
  });
});
