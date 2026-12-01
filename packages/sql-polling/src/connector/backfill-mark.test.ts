import {
  type EngineTarget,
  type OpenConnector,
  type OpenOptions,
  type QuestionSet,
  type RecordDecision,
  type RecordKey,
  stateHash,
} from "@facetdb/core";
import { FakeClock, SILENT_VOICE } from "@facetdb/core/testing";
import { describe, expect, it } from "vitest";
import type { PollingRow } from "../dialect/index.ts";
import { pollingEngine, StoreMarkError } from "../engine/index.ts";
import {
  type MemoryCursors,
  memoryCursors,
  PLAIN_COLUMNS,
  PLAIN_KEY,
  PLAIN_LOGIN,
  PLAIN_MARKS,
  plainDialect,
  type RecordingClient,
  recordingClient,
  recordingConnect,
} from "../testing/index.ts";
import {
  createPollingConnector,
  FULL_SCAN_INTERVAL_MS,
  MARK_PASS_REST_FACTOR,
  MARK_PASS_REST_MAX_MS,
  newQueuedMark,
  POLL_INTERVAL_MS,
  type PollingConnector,
  type PollingTarget,
  queuedMarkRun,
} from "./index.ts";

/**
 * A worker already running on a polling source answers, within one poll, the records another
 * process's `enqueue` queued (a terminal's `facetdb backfill`), found by the mark that `enqueue`
 * leaves in the store's cursors after its updates commit. `enqueue` writes the stored hash in
 * capitals and moves no last-changed value, so the running worker's poll by its cursor never reads
 * those rows; a mark it has not seen makes the poll read the table whole once. On the plain dialect
 * and the recording client, answering from a table of its own with a last-changed column, an
 * in-memory cursor store shared by the connectors, and fake clocks that park each worker's watch
 * between polls, so a test runs the polls it asks for and no more.
 */

const questionSet: QuestionSet = {
  questions: [
    { type: "noul", name: "not_priority", instructions: "Is this not a priority?", stakes: "low" },
  ],
  read: ["title", "body"],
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

const RUN = queuedMarkRun(PROJECT.id, "tickets");
const START = Date.parse("2026-11-19T09:00:00.000Z");

const TABLE = `"main"."tickets"`;
const CLEAR = `update ${TABLE} set "facetdb_state_hash" = upper("facetdb_state_hash") where "id" in `;
const MARK = `update ${TABLE} set "facetdb_status" = 'pending' where "id" in `;
const WRITE = `update ${TABLE} set "not_priority" = `;

type Row = {
  title: string;
  body: string;
  hash: string | null;
  status: string | null;
  /** The last-changed column as text, in an order text sorts by. */
  changed: string;
};

const hashOf = (title: string): string => stateHash(questionSet.read, { title, body: "body" });

/** The keys of a statement's `in` list: its first binds. */
function listed(text: string, params: readonly unknown[]): string[] {
  const count = /\bin \(([^)]*)\)/.exec(text)?.[1]?.split(",").length ?? 0;
  return params.slice(0, count).map(String);
}

/**
 * A table the recording client answers from, as the plain dialect's SQL would leave it: the polls'
 * selects (whole, from a cursor, and keyset pages), `read`, `scan`, `write`'s row lock and update,
 * `enqueue`'s capitals (failing where `failClear` says) and the poll's status update. `onWhole`
 * runs once a whole read of the table has taken its rows, before they are returned: whatever lands
 * while a pass runs, after it read past a row.
 */
function database() {
  const rows = new Map<string, Row>();
  const state = {
    wholeReads: 0,
    clears: 0,
    onWhole: undefined as (() => void) | undefined,
    failClear: undefined as ((index: number) => Error | undefined) | undefined,
  };
  const shown = (key: string, row: Row): PollingRow => ({
    k: key,
    s0: row.title,
    s1: row.body,
    h: row.hash,
    x: false,
    t: row.status,
    c: row.changed,
  });
  function select(text: string, params: readonly unknown[]): readonly PollingRow[] {
    if (text.endsWith(" for update")) {
      const key = String(params[0]);
      const row = rows.get(key);
      return row === undefined ? [] : [shown(key, row)];
    }
    let found = [...rows];
    if (text.includes(`where "id" in (`)) {
      const wanted = new Set(listed(text, params));
      return found.filter(([key]) => wanted.has(key)).map(([key, row]) => shown(key, row));
    }
    const [first, second] = params.map(String);
    if (text.includes(`where "updated_at" >= :1`)) {
      found = found.filter(([, row]) => first !== undefined && row.changed >= first);
    } else if (text.includes(`where ("updated_at" > :1 or`)) {
      found = found.filter(
        ([key, row]) =>
          first !== undefined &&
          second !== undefined &&
          (row.changed > first || (row.changed === first && key > second)),
      );
    } else if (text.includes(`where "id" < :1`)) {
      found = found.filter(([key]) => first !== undefined && key < first);
    } else if (text.includes(`where "id" > :1`)) {
      found = found.filter(([key]) => first !== undefined && key > first);
    }
    if (text.includes(`order by "updated_at", "id"`)) {
      found.sort(([a, one], [b, two]) =>
        one.changed === two.changed ? a.localeCompare(b) : one.changed.localeCompare(two.changed),
      );
    } else {
      found.sort(([a], [b]) => a.localeCompare(b));
      if (text.includes(`order by "id" desc`)) {
        found.reverse();
      }
    }
    const limit = Number(params.at(-1));
    const page = found.slice(0, limit).map(([key, row]) => shown(key, row));
    if (!text.includes(" where ")) {
      state.wholeReads += 1;
      const landing = state.onWhole;
      state.onWhole = undefined;
      landing?.();
    }
    return page;
  }
  const client: RecordingClient = recordingClient((text, params) => {
    if (text.startsWith("select ")) {
      return select(text, params);
    }
    if (text.startsWith(CLEAR)) {
      const error = state.failClear?.(state.clears);
      state.clears += 1;
      if (error !== undefined) {
        throw error;
      }
      for (const key of listed(text, params)) {
        const row = rows.get(key);
        if (row !== undefined && row.hash !== null) {
          row.hash = row.hash.toUpperCase();
        }
      }
      return [];
    }
    if (text.startsWith(MARK)) {
      for (const key of listed(text, params)) {
        const row = rows.get(key);
        if (row !== undefined) {
          row.status = "pending";
        }
      }
      return [];
    }
    if (text.startsWith(WRITE)) {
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
    return undefined;
  });
  return {
    client,
    rows,
    state,
    /** A row as the loop's write leaves it: answered at its state, its hash stored. */
    answered(key: string, title: string, changed: string): void {
      rows.set(key, { title, body: "body", hash: hashOf(title), status: "done", changed });
    },
    /** What a terminal's `enqueue` leaves on a row: its stored hash in capitals. */
    queued(key: string): void {
      const row = rows.get(key);
      if (row?.hash !== undefined && row.hash !== null) {
        row.hash = row.hash.toUpperCase();
      }
    },
    /** How many statements the client was sent so far: `since(at)` reads the ones after. */
    sent: () => client.statements.length,
    since: (at: number) => client.statements.slice(at).map((statement) => statement.text),
  };
}

type Database = ReturnType<typeof database>;

/**
 * A fake clock that parks a watch in its sleep between polls (a restart's backoff sleeps as
 * FakeClock does), so a test runs the polls it asks for and no more.
 */
class PollClock extends FakeClock {
  #wake: () => void = () => undefined;
  #parked: () => void = () => undefined;

  override async sleep(ms: number, signal?: AbortSignal): Promise<void> {
    await super.sleep(ms, signal);
    if (ms !== POLL_INTERVAL_MS && ms !== FULL_SCAN_INTERVAL_MS) {
      return;
    }
    const woken = new Promise<void>((resolve) => {
      this.#wake = resolve;
    });
    this.#parked();
    await woken;
  }

  /** Lets the parked watch poll once more; resolves when it parks again. */
  turn(): Promise<void> {
    const parked = new Promise<void>((resolve) => {
      this.#parked = resolve;
    });
    this.#wake();
    return parked;
  }

  release(): void {
    this.#wake();
  }
}

type Column = "updated_at" | "none";

/**
 * A worker's connector over `db`, polling by `updated_at` (or reading the table whole without a
 * column), its queued mark in `store` (none without one), one poll at a time.
 */
function worker(db: Database, store: MemoryCursors | undefined, column: Column = "updated_at") {
  const clock = new PollClock(START);
  const connector = createPollingConnector(plainDialect, db.client, target, {
    ...(column === "none" ? { fullScanChosen: true } : { lastChangedColumn: column }),
    ...(store === undefined ? {} : { queuedMark: { cursors: store.cursors, run: RUN } }),
    clock,
    warn: () => undefined,
  });
  const yielded: (readonly RecordKey[])[] = [];
  let loop: Promise<void> | undefined;
  let over = false;
  const run = () =>
    (loop ??= (async () => {
      try {
        for await (const keys of connector.watch()) {
          yielded.push(keys);
        }
      } finally {
        over = true;
      }
    })());
  return {
    connector,
    clock,
    /** Whether the watch is over: it ended, or it failed. */
    ended: () => over,
    /** One poll: the keys it yielded, none when it found nothing new to queue. */
    async poll(): Promise<readonly RecordKey[]> {
      const from = yielded.length;
      const parked = clock.turn();
      const failed = run().then(
        () => new Error("the watch ended"),
        (error: unknown) => error,
      );
      const outcome = await Promise.race([parked.then(() => undefined), failed]);
      if (outcome !== undefined) {
        throw outcome;
      }
      return yielded.slice(from).flat();
    },
    async stop(): Promise<void> {
      await connector.close();
      clock.release();
      await loop?.catch(() => undefined);
    },
  };
}

/** A terminal's connector: the same table and store, its own clock, no watch. */
function terminal(
  db: Database,
  store: MemoryCursors,
  clock: FakeClock = new FakeClock(START),
  column: Column = "updated_at",
): PollingConnector {
  return createPollingConnector(plainDialect, db.client, target, {
    ...(column === "none" ? { fullScanChosen: true } : { lastChangedColumn: column }),
    queuedMark: { cursors: store.cursors, run: RUN },
    clock,
    warn: () => undefined,
  });
}

/** Two answered rows: `a` changed first, `b` last, so a poll by the cursor reads `b` alone. */
function twoAnswered(): Database {
  const db = database();
  db.answered("a", "first", "0001");
  db.answered("b", "second", "0002");
  return db;
}

const decided: RecordDecision = {
  decisions: {
    not_priority: { kind: "decided", value: false, probabilityOrConfidence: 0.9 },
  },
  status: "done",
};

/** What the loop does with every key it can claim: read it, write at the hash read, ack. */
async function answerAll(connector: PollingConnector): Promise<void> {
  for (const key of await connector.claim(100)) {
    const { rows } = await connector.read([key]);
    expect(await connector.write(key, decided, rows[0]?.hash ?? "")).toEqual({ written: true });
    await connector.ack([key]);
  }
}

describe("a running polling worker finds what another connector queued, by the mark in the store", () => {
  it("a key a second connector on the same table queued is yielded by the running connector's next poll, with a last-changed column", async () => {
    const db = twoAnswered();
    const store = memoryCursors();
    const run = worker(db, store);
    expect(await run.poll()).toEqual([]);

    expect(await terminal(db, store).enqueue(["a"])).toEqual(["a"]);
    expect(store.rows.get(RUN)).toMatchObject({ done: true });
    expect(await run.poll()).toEqual(["a"]);
    expect(await run.connector.claim(10)).toEqual(["a"]);
    // Asked for its state as it is: the old hash, still readable under the capitals.
    const { rows } = await run.connector.read(["a"]);
    expect(rows[0]?.hash).toBe(hashOf("first"));
    expect(await run.connector.write("a", decided, hashOf("first"))).toEqual({ written: true });
    await run.connector.ack(["a"]);
    expect(await run.poll()).toEqual([]);
    expect(await run.connector.claim(10)).toEqual([]);
    await run.stop();
  });

  it("no mark means no whole read: each poll costs one store read more than without the mark, and the same statements on the table", async () => {
    const plain = twoAnswered();
    const marked = twoAnswered();
    const store = memoryCursors();
    const today = worker(plain, undefined);
    const run = worker(marked, store);
    for (let poll = 0; poll < 4; poll += 1) {
      expect(await today.poll()).toEqual([]);
      expect(await run.poll()).toEqual([]);
    }
    // The first poll after a start reads the table whole, as before; none after it.
    expect(plain.state.wholeReads).toBe(1);
    expect(marked.state.wholeReads).toBe(1);
    expect(marked.since(0)).toEqual(plain.since(0));
    expect(store.counts).toMatchObject({ loads: 4, saves: 0 });
    await today.stop();
    await run.stop();
  });

  it("one mark gives exactly one whole read, and the polls after it read by the cursor again", async () => {
    const db = twoAnswered();
    const store = memoryCursors();
    const run = worker(db, store);
    expect(await run.poll()).toEqual([]);
    await terminal(db, store).enqueue(["a"]);
    const before = db.state.wholeReads;
    expect(await run.poll()).toEqual(["a"]);
    for (let poll = 0; poll < 3; poll += 1) {
      expect(await run.poll()).toEqual([]);
    }
    expect(db.state.wholeReads - before).toBe(1);
    await run.stop();
  });

  it("the whole read the mark starts rewrites no row and queues no key again that the worker holds, waiting or claimed", async () => {
    const db = twoAnswered();
    db.answered("c", "third", "0000");
    const store = memoryCursors();
    const run = worker(db, store);
    expect(await run.poll()).toEqual([]);
    // The worker's own queue: `b` claimed (the loop asking it), then `a` waiting.
    await run.connector.enqueue(["b"]);
    expect(await run.connector.claim(10)).toEqual(["b"]);
    await run.connector.enqueue(["a"]);

    await terminal(db, store).enqueue(["a", "b", "c"]);
    const at = db.sent();
    expect(await run.poll()).toEqual(["c"]);
    // One store read, one whole select, and no update: every row is queued as it is.
    expect(db.since(at).filter((text) => !text.startsWith("select "))).toEqual([]);
    expect([...db.rows.values()].map((row) => row.status)).toEqual(["done", "done", "done"]);
    // `b`'s answer still lands, and its ack settles it: no edit was seen.
    expect(await run.connector.write("b", decided, hashOf("second"))).toEqual({ written: true });
    await run.connector.ack(["b"]);
    expect(await run.connector.claim(10)).toEqual(["a", "c"]);
    await run.stop();
  });

  it("the connector whose own watch runs saves no mark: its enqueue puts the keys in the queue that watch's loop claims from", async () => {
    const db = twoAnswered();
    const store = memoryCursors();
    const run = worker(db, store);
    expect(await run.poll()).toEqual([]);
    expect(await run.connector.enqueue(["a"])).toEqual(["a"]);
    expect(store.counts.saves).toBe(0);
    expect(await run.connector.claim(10)).toEqual(["a"]);
    await run.stop();
    // Its watch ended: a later call is a connector's like any other's, and saves one.
    await run.connector.enqueue(["b"]).catch(() => undefined);
    expect(store.counts.saves).toBe(1);
  });
});

describe("the interleavings of a terminal's enqueue and a running worker's poll", () => {
  it("(a) a poll between the updates' commit and the mark's save finds nothing; the next one, after the save, yields the key", async () => {
    const db = twoAnswered();
    const store = memoryCursors();
    const run = worker(db, store);
    expect(await run.poll()).toEqual([]);
    let between: readonly RecordKey[] | undefined;
    store.beforeSave(async () => {
      expect(db.rows.get("a")?.hash).toBe(hashOf("first").toUpperCase());
      between = await run.poll();
    });
    await terminal(db, store).enqueue(["a"]);
    expect(between).toEqual([]);
    expect(await run.poll()).toEqual(["a"]);
    await run.stop();
  });

  it("(b) a poll after the mark yields the key, and the one after that reads by the cursor", async () => {
    const db = twoAnswered();
    const store = memoryCursors();
    const run = worker(db, store);
    expect(await run.poll()).toEqual([]);
    await terminal(db, store).enqueue(["a"]);
    expect(await run.poll()).toEqual(["a"]);
    const at = db.sent();
    expect(await run.poll()).toEqual([]);
    expect(db.since(at)).toHaveLength(1);
    expect(db.since(at)[0]).toContain(`where "updated_at" >= :1`);
    await run.stop();
  });

  it("(c) a mark saved while a whole read runs, for rows it had read past, makes the next poll read the table whole again", async () => {
    const db = twoAnswered();
    db.answered("c", "third", "0003");
    const store = memoryCursors();
    const run = worker(db, store);
    expect(await run.poll()).toEqual([]);
    await terminal(db, store).enqueue(["c"]);
    // The pass the mark starts has read its rows when another backfill queues `a` and saves.
    db.state.onWhole = () => {
      db.queued("a");
      store.rows.set(RUN, newQueuedMark(START));
    };
    expect(await run.poll()).toEqual(["c"]);
    expect(await run.poll()).toEqual(["a"]);
    await run.stop();
  });

  it("(d) two backfills' marks in quick succession: one whole read finds both keys; a mark saved after a poll read the first finds the second at the next", async () => {
    const db = twoAnswered();
    db.answered("c", "third", "0003");
    const store = memoryCursors();
    const run = worker(db, store);
    expect(await run.poll()).toEqual([]);
    // Two terminals at the same moment on the same clock: each save writes a value of its own.
    const first = terminal(db, store);
    const second = terminal(db, store);
    await first.enqueue(["a"]);
    const one = store.rows.get(RUN);
    await second.enqueue(["b"]);
    expect(store.rows.get(RUN)).not.toEqual(one);
    const before = db.state.wholeReads;
    expect(await run.poll()).toEqual(["a", "b"]);
    expect(db.state.wholeReads - before).toBe(1);

    await answerAll(run.connector);

    // The first's save is read by a poll; the second's lands while the read it started runs.
    await first.enqueue(["c"]);
    db.state.onWhole = () => {
      db.queued("a");
      store.rows.set(RUN, newQueuedMark(START));
    };
    expect(await run.poll()).toEqual(["c"]);
    await answerAll(run.connector);
    expect(await run.poll()).toEqual(["a"]);
    await run.stop();
  });

  it("(e) a terminal whose clock is an hour behind the worker's, or ahead, is found all the same: no time is compared", async () => {
    const db = twoAnswered();
    db.answered("c", "third", "0003");
    const store = memoryCursors();
    const run = worker(db, store);
    expect(await run.poll()).toEqual([]);
    run.clock.advance(60_000);
    await terminal(db, store, new FakeClock(START + 3_600_000)).enqueue(["a"]);
    expect(await run.poll()).toEqual(["a"]);
    // Saved at a time before the worker's last whole read began, by the worker's clock.
    await terminal(db, store, new FakeClock(START - 3_600_000)).enqueue(["b"]);
    expect(await run.poll()).toEqual(["b"]);
    await run.stop();
  });
});

describe("a mark that cannot be read or saved", () => {
  it("a mark that cannot be read ends the watch with the store's error, as a failed select ends it with the driver's; the worker's next try of the source finds the key", async () => {
    // Today's failed select: the watch's next step rejects, and the watch is over.
    const plain = twoAnswered();
    const today = worker(plain, undefined);
    expect(await today.poll()).toEqual([]);
    plain.client.failNext(new Error("connection lost"));
    await expect(today.poll()).rejects.toThrow("connection lost");
    expect(today.ended()).toBe(true);
    await today.stop();

    const db = twoAnswered();
    const store = memoryCursors();
    const run = worker(db, store);
    expect(await run.poll()).toEqual([]);
    await terminal(db, store).enqueue(["a"]);
    store.failNext("load", new Error("the store is down"));
    const at = db.sent();
    await expect(run.poll()).rejects.toThrow("the store is down");
    // The poll stopped at the store: nothing was read of the table, nothing changed.
    expect(db.since(at)).toEqual([]);
    expect(run.ended()).toBe(true);
    await run.stop();

    // The worker stops the source alone and opens it again later: a new connector.
    const again = worker(db, store);
    expect(await again.poll()).toEqual(["a"]);
    await again.stop();
  });

  it("counts one store write per enqueue call, however many keys and chunks it holds: 2,500 keys, 1 and 1,000 in three calls are three marks", async () => {
    const db = database();
    const keys = Array.from({ length: 2_500 }, (_, index) => `k${String(index).padStart(5, "0")}`);
    for (const key of keys) {
      db.answered(key, key, "0001");
    }
    const store = memoryCursors();
    const queue = terminal(db, store);
    await queue.enqueue(keys);
    await queue.enqueue(["k00000"]);
    await queue.enqueue(keys.slice(0, 1_000));
    // Three chunks of at most 1,000 for the first call, one for each other: five updates.
    expect(db.state.clears).toBe(5);
    expect(store.counts).toMatchObject({ saves: 3, loads: 0 });
  });

  it("a call whose first update fails saves no mark; one that fails after a chunk committed saves one, then fails with the update's error", async () => {
    const db = database();
    const keys = Array.from({ length: 1_500 }, (_, index) => `k${String(index).padStart(5, "0")}`);
    for (const key of keys) {
      db.answered(key, key, "0001");
    }
    const store = memoryCursors();
    const queue = terminal(db, store);

    db.state.failClear = (index) => (index === 0 ? new Error("connection lost") : undefined);
    await expect(queue.enqueue(keys)).rejects.toThrow("connection lost");
    expect(store.counts.saves).toBe(0);
    expect(db.rows.get("k00000")?.hash).toBe(hashOf("k00000"));

    db.state.failClear = (index) => (index === 2 ? new Error("connection lost") : undefined);
    await expect(queue.enqueue(keys)).rejects.toThrow("connection lost");
    expect(store.counts.saves).toBe(1);
    expect(db.rows.get("k00000")?.hash).toBe(hashOf("k00000").toUpperCase());
    expect(db.rows.get("k01499")?.hash).toBe(hashOf("k01499"));
  });

  it("a mark that cannot be saved fails the call after its updates committed, so the backfill reports the chunk; the call made again saves it", async () => {
    const db = twoAnswered();
    const store = memoryCursors();
    const run = worker(db, store);
    expect(await run.poll()).toEqual([]);
    const queue = terminal(db, store);
    store.failNext("save", new Error("the store is down"));
    await expect(queue.enqueue(["a"])).rejects.toThrow("the store is down");
    expect(db.rows.get("a")?.hash).toBe(hashOf("first").toUpperCase());
    expect(store.rows.has(RUN)).toBe(false);
    expect(await run.poll()).toEqual([]);

    // The backfill's next run queues the page again (its place was not saved) and saves the mark.
    expect(await queue.enqueue(["a"])).toEqual(["a"]);
    expect(await run.poll()).toEqual(["a"]);
    await run.stop();
  });
});

describe("a source without a last-changed column behaves as before", () => {
  it("@timing reads the whole table hourly and no mark, and its enqueue saves none: the store is never touched", async () => {
    const plain = twoAnswered();
    const marked = twoAnswered();
    const store = memoryCursors();
    const today = worker(plain, undefined, "none");
    const run = worker(marked, store, "none");
    expect(await today.poll()).toEqual([]);
    expect(await run.poll()).toEqual([]);
    await terminal(marked, store, new FakeClock(START), "none").enqueue(["a"]);
    plain.queued("a");
    // Found by the hourly read, as before: the next poll an hour later.
    expect(await today.poll()).toEqual(["a"]);
    expect(await run.poll()).toEqual(["a"]);
    expect(run.clock.sleeps).toEqual([FULL_SCAN_INTERVAL_MS, FULL_SCAN_INTERVAL_MS]);
    expect(marked.since(0).filter((text) => !text.startsWith("update"))).toEqual(
      plain.since(0).filter((text) => !text.startsWith("update")),
    );
    expect(store.counts).toEqual({ opens: 0, closes: 0, loads: 0, saves: 0 });
    await today.stop();
    await run.stop();
  });
});

describe("the whole reads a mark starts take at most a tenth of the watch's time", () => {
  it("@timing after a whole read of 5 seconds, a new mark waits out nine times that, reading by the cursor meanwhile; a quick read waits for nothing", async () => {
    const db = twoAnswered();
    db.answered("c", "third", "0003");
    const store = memoryCursors();
    const run = worker(db, store);
    expect(await run.poll()).toEqual([]);

    await terminal(db, store).enqueue(["a"]);
    db.state.onWhole = () => run.clock.advance(5_000);
    expect(await run.poll()).toEqual(["a"]);
    const ended = run.clock.now();

    await terminal(db, store).enqueue(["b"]);
    const before = db.state.wholeReads;
    const polls: number[] = [];
    let found: readonly RecordKey[] = [];
    while (found.length === 0) {
      found = await run.poll();
      polls.push(run.clock.now() - ended);
    }
    expect(found).toEqual(["b"]);
    expect(db.state.wholeReads - before).toBe(1);
    // Polls 10 s apart: the rest ends 45 s after the read did; the first poll past it reads whole.
    expect(MARK_PASS_REST_FACTOR * 5_000).toBe(45_000);
    expect(polls).toEqual([10_000, 20_000, 30_000, 40_000, 50_000]);

    // A read that takes no time: the next mark is read whole at the next poll.
    await answerAll(run.connector);
    await terminal(db, store).enqueue(["a"]);
    expect(await run.poll()).toEqual(["a"]);
    await run.stop();
  });

  it("@timing after a whole read of 20 minutes, the next one a mark asks for starts 15 minutes later, not 180: the rest has a ceiling", async () => {
    const db = twoAnswered();
    db.answered("c", "third", "0003");
    const store = memoryCursors();
    const run = worker(db, store);
    expect(await run.poll()).toEqual([]);

    await terminal(db, store).enqueue(["a"]);
    db.state.onWhole = () => run.clock.advance(20 * 60_000);
    expect(await run.poll()).toEqual(["a"]);
    const ended = run.clock.now();

    await terminal(db, store).enqueue(["b"]);
    const before = db.state.wholeReads;
    let polls = 0;
    let found: readonly RecordKey[] = [];
    while (found.length === 0 && polls < 2_000) {
      found = await run.poll();
      polls += 1;
    }
    expect(found).toEqual(["b"]);
    expect(db.state.wholeReads - before).toBe(1);
    // Polls 10 s apart, each by the cursor until the rest ends: 15 minutes after the read did
    // (`MARK_PASS_REST_MAX_MS`), where nine times its length would have been 180 minutes.
    expect(MARK_PASS_REST_MAX_MS).toBe(15 * 60_000);
    expect(polls).toBe(90);
    // `ended` is 10 s past the read's end (the sleep after it), and so is now past the read that
    // found `b`: that read began 15 minutes after the first one ended.
    expect(run.clock.now() - ended).toBe(15 * 60_000);
    await run.stop();
  });
});

/** The engine's view of the table: the reference dialect's catalog reads, installed for the project. */
function catalogAnswer(text: string, column: Column): readonly PollingRow[] | undefined {
  const owned = [
    "not_priority",
    "not_priority_probability",
    "facetdb_status",
    "facetdb_updated_at",
    "facetdb_reviewed",
    "facetdb_state_hash",
  ];
  switch (text) {
    case PLAIN_COLUMNS:
      return [
        { name: "id", type: "varchar", time: false, nullable: false, readable: true },
        { name: "title", type: "varchar", time: false, nullable: true, readable: true },
        { name: "body", type: "varchar", time: false, nullable: true, readable: true },
        ...(column === "none"
          ? []
          : [
              {
                name: "updated_at",
                type: "timestamp",
                time: true,
                nullable: false,
                readable: true,
              },
            ]),
        ...owned.map((name) => ({ name, type: "varchar", time: false, nullable: true })),
      ];
    case PLAIN_KEY:
      return [{ name: "id" }];
    case PLAIN_MARKS:
      return owned.map((name) => ({
        name,
        mark: name === "facetdb_state_hash" ? `facetdb:${PROJECT.id}` : "facetdb",
      }));
    case PLAIN_LOGIN:
      return [{ one: 1 }];
    case plainDialect.login?.whoami:
      return [{ name: "facetdb_worker" }];
    default:
      return undefined;
  }
}

const WORKER_URL = "plain://facetdb_worker:a-long-random-password@localhost/app";

function engineTarget(): EngineTarget {
  return {
    project: PROJECT,
    source: "tickets",
    table: "tickets",
    storage: "inline",
    onChange: "reset",
    questionSet,
    urlVariable: "TICKETS_URL",
  };
}

/** The polling engine over `db` with the store's cursors in `store`, as the composition root makes it. */
function engineOver(db: Database, store: MemoryCursors, column: Column = "updated_at") {
  return pollingEngine(plainDialect, recordingConnect(withCatalog(db, column)), {
    cursors: store.open,
  });
}

/** `db`'s client, answering the catalog's reads first. */
function withCatalog(db: Database, column: Column): RecordingClient {
  return {
    ...db.client,
    query: (text, params) => {
      const read = catalogAnswer(text, column);
      return read === undefined ? db.client.query(text, params) : Promise.resolve(read);
    },
  };
}

/** A clock whose first poll's sleep ends the watch, so a watch that finds nothing never spins. */
class OnePollClock extends FakeClock {
  override sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return ms === POLL_INTERVAL_MS
      ? Promise.reject(new Error("a second poll"))
      : super.sleep(ms, signal);
  }
}

describe("the polling engine hands its connectors the store's cursors", () => {
  const deps = (clock: FakeClock): OpenOptions => ({
    clock,
    allowInsecure: false,
    storeShared: false,
    ...SILENT_VOICE,
  });

  /** One poll of an engine's connector, its watch's first step. */
  async function firstPoll(connector: OpenConnector): Promise<readonly RecordKey[] | "failed"> {
    const iterator = connector.watch()[Symbol.asyncIterator]();
    const step = await iterator.next().catch(() => "failed" as const);
    return step === "failed" ? step : step.done === true ? [] : step.value;
  }

  it("opens them only when a connector's watch or enqueue first needs them, and closes them with it; never for a table without a last-changed column", async () => {
    const db = twoAnswered();
    db.queued("a");
    const store = memoryCursors();
    const engine = engineOver(db, store);
    const clock = new OnePollClock(START);

    const idle = await engine.open(engineTarget(), WORKER_URL, deps(clock));
    expect(store.counts.opens).toBe(0);
    await idle.close();
    expect(store.counts).toMatchObject({ opens: 0, closes: 0 });

    const queue = await engine.open(engineTarget(), WORKER_URL, deps(clock));
    expect(await queue.enqueue(["b"])).toEqual(["b"]);
    await queue.enqueue(["a"]);
    expect(store.counts).toMatchObject({ opens: 1, saves: 2 });
    expect(store.rows.get(RUN)).toMatchObject({ done: true });
    await queue.close();
    expect(store.openNow()).toBe(0);

    const watching = await engine.open(engineTarget(), WORKER_URL, deps(clock));
    expect(await firstPoll(watching)).toEqual(["a", "b"]);
    expect(store.counts).toMatchObject({ opens: 2, loads: 1 });
    await watching.close();
    expect(store.openNow()).toBe(0);

    const none = engineOver(db, store, "none");
    const whole = await none.open(engineTarget(), WORKER_URL, deps(clock));
    await whole.enqueue(["a"]);
    await whole.close();
    expect(store.counts).toMatchObject({ opens: 2, closes: 2, saves: 2, loads: 1 });
  });

  it("a store that cannot be opened fails that poll or that call; the next need opens it again, never keeping the failure", async () => {
    const db = twoAnswered();
    const store = memoryCursors();
    const engine = engineOver(db, store);
    const clock = new OnePollClock(START);

    const queue = await engine.open(engineTarget(), WORKER_URL, deps(clock));
    store.failNext("open", new Error("the store is down"));
    await expect(queue.enqueue(["a"])).rejects.toThrow("the store is down");
    expect(await queue.enqueue(["a"])).toEqual(["a"]);
    expect(store.counts).toMatchObject({ opens: 1, saves: 1 });
    await queue.close();

    const failing = await engine.open(engineTarget(), WORKER_URL, deps(clock));
    store.failNext("open", new Error("the store is down"));
    expect(await firstPoll(failing)).toBe("failed");
    await failing.close();
    const again = await engine.open(engineTarget(), WORKER_URL, deps(clock));
    expect(await firstPoll(again)).toEqual(["a"]);
    await again.close();
    expect(store.openNow()).toBe(0);
  });

  /** What the store's driver throws: postgres.js carries the SQLSTATE as `code`. */
  const storeFailure = (message: string, code: string) =>
    Object.assign(new Error(message), { code });

  it.each([
    ["53300", "sorry, too many clients already"],
    ["42501", 'permission denied for table "cursors"'],
  ])(
    "a store error %s on the mark's read ends the watch with words that name the store and carry no code, never the source's",
    async (code, message) => {
      const db = twoAnswered();
      const store = memoryCursors();
      const engine = engineOver(db, store);
      const running = await engine.open(engineTarget(), WORKER_URL, deps(new OnePollClock(START)));
      store.failNext("load", storeFailure(message, code));
      const failed = await running
        .watch()
        [Symbol.asyncIterator]()
        .next()
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(failed).toBeInstanceOf(StoreMarkError);
      expect(failed).not.toHaveProperty("code");
      expect(failed).not.toHaveProperty("cause");
      expect((failed as Error).message).toBe(
        code === "53300"
          ? "the store did not answer a read of the backfill mark: sorry, too many clients already"
          : "the store did not answer a read of the backfill mark: permission denied for table […]",
      );
      await running.close();
    },
  );

  it("a store error on the mark's save fails the call with words that name the store and carry no code", async () => {
    const db = twoAnswered();
    const store = memoryCursors();
    const engine = engineOver(db, store);
    const queue = await engine.open(engineTarget(), WORKER_URL, deps(new OnePollClock(START)));
    store.failNext("save", storeFailure("sorry, too many clients already", "53300"));
    const failed = await queue.enqueue(["a"]).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failed).toBeInstanceOf(StoreMarkError);
    expect(failed).not.toHaveProperty("code");
    expect((failed as Error).message).toBe(
      "the store did not save the backfill mark: sorry, too many clients already",
    );
    store.failNext("open", storeFailure("connect ECONNREFUSED", "ECONNREFUSED"));
    const reopened = await engine.open(engineTarget(), WORKER_URL, deps(new OnePollClock(START)));
    await expect(reopened.enqueue(["a"])).rejects.toThrow(
      "the store could not be opened to read or save the backfill mark: connect ECONNREFUSED",
    );
    await queue.close();
    await reopened.close();
  });
});
