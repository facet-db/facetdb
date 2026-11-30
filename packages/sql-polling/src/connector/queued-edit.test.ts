import { type QuestionSet, type RecordDecision, type RecordKey, stateHash } from "@facetdb/core";
import { FakeClock } from "@facetdb/core/testing";
import { describe, expect, it } from "vitest";
import type { PollingClient, PollingQuery, PollingRow } from "../dialect/index.ts";
import { plainDialect, type RecordingClient, recordingClient } from "../testing/index.ts";
import {
  createPollingConnector,
  FULL_SCAN_INTERVAL_MS,
  type PollingConnector,
  type PollingTarget,
} from "./index.ts";

/**
 * On a polling source, a record the application edits while it is queued or claimed is pending at
 * the next poll under `reset`, as the trigger engines' trigger makes it at once; no status update
 * of the poll overwrites a decision written after the poll read the row; and a key an `enqueue` is
 * marking is never claimed, answered and queued again behind it. On the plain dialect and the
 * recording client, answering from a table of its own (as durable-queue.test.ts does), with a clock
 * that parks the watch between polls so each test runs one poll at a time.
 */

const questionSet: QuestionSet = {
  questions: [
    { type: "noul", name: "not_priority", instructions: "Is this not a priority?", stakes: "low" },
  ],
  read: ["title", "body"],
  model: "jev-1.14.0",
  thresholds: {},
};

const target: PollingTarget = {
  project: { id: "proj_tickets", name: "Tickets" },
  table: "tickets",
  key: "id",
  onChange: "reset",
  questionSet,
};

type Row = { title: string; body: string; hash: string | null; status: string | null };

const hashOf = (title: string): string => stateHash(questionSet.read, { title, body: "body" });

const CLEAR = `update "main"."tickets" set "facetdb_state_hash" = upper("facetdb_state_hash") where "id" in `;
const MARK = `update "main"."tickets" set "facetdb_status" = 'pending' where "id" in `;
const WRITE = `update "main"."tickets" set "not_priority" = `;
const RESET = `("facetdb_status" is null or "facetdb_status" <> 'pending')`;
const GUARD =
  /\("id" = :(\d+) and (?:(upper\()?"facetdb_state_hash"\)? = :(\d+)|"facetdb_state_hash" is null)\)/g;

/** The keys of a statement's `in` list: its first binds. */
function listed(text: string, params: readonly unknown[]): string[] {
  const count = /\bin \(([^)]*)\)/.exec(text)?.[1]?.split(",").length ?? 0;
  return params.slice(0, count).map(String);
}

/**
 * A table the recording client answers from, as the plain dialect's SQL would leave it: the
 * poll's select (status included), `read`, `write`'s row lock and update, `enqueue`'s capitals and
 * the poll's guarded update. `beforeMark` runs once, just before the next guarded update applies:
 * whatever lands between the poll's read and its update.
 */
function database() {
  const rows = new Map<string, Row>();
  const state = { beforeMark: undefined as (() => void) | undefined };
  const shown = (key: string, row: Row): PollingRow => ({
    k: key,
    s0: row.title,
    s1: row.body,
    h: row.hash,
    x: false,
    t: row.status,
  });
  const client: RecordingClient = recordingClient((text, params) => {
    if (text.startsWith("select ")) {
      if (text.endsWith(" for update")) {
        const key = String(params[0]);
        const row = rows.get(key);
        return row === undefined ? [] : [shown(key, row)];
      }
      const keys = text.includes(`where "id" in (`) ? new Set(listed(text, params)) : undefined;
      return [...rows]
        .filter(([key]) => keys === undefined || keys.has(key))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, row]) => shown(key, row));
    }
    if (text.startsWith(CLEAR)) {
      for (const key of listed(text, params)) {
        const row = rows.get(key);
        if (row !== undefined && row.hash !== null) {
          row.hash = row.hash.toUpperCase();
        }
      }
      return [];
    }
    if (text.startsWith(MARK)) {
      const landed = state.beforeMark;
      state.beforeMark = undefined;
      landed?.();
      const reset = text.includes(RESET);
      // Each key's stored hash as the poll read it: NULL, or the bind its guard names, compared
      // whatever its case under `upper(…)`, exactly otherwise.
      const asRead = new Map<string, { hash: string; anyCase: boolean } | null>();
      if (text.endsWith(`and "facetdb_state_hash" is null`)) {
        for (const key of listed(text, params)) {
          asRead.set(key, null);
        }
      }
      for (const [, keyAt, upper, hashAt] of text.matchAll(GUARD)) {
        asRead.set(
          String(params[Number(keyAt) - 1]),
          hashAt === undefined
            ? null
            : { hash: String(params[Number(hashAt) - 1]), anyCase: upper !== undefined },
        );
      }
      for (const key of listed(text, params)) {
        const row = rows.get(key);
        // A key with no guard (an update without one) is updated by its status alone.
        const expected = asRead.get(key);
        const stored = expected?.anyCase === true ? row?.hash?.toUpperCase() : row?.hash;
        const guarded =
          expected === undefined ||
          (expected === null ? row?.hash === null : stored === expected.hash);
        const moves = row?.status === null || (reset && row?.status !== "pending");
        if (row !== undefined && guarded && moves) {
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
    answered(key: string, title: string, status = "done"): void {
      rows.set(key, { title, body: "body", hash: hashOf(title), status });
    },
    /** The application's update of a state field: FacetDB's columns stay as they were. */
    edit(key: string, title: string): void {
      const row = rows.get(key);
      if (row === undefined) {
        throw new Error(`no row ${key} to edit`);
      }
      row.title = title;
    },
  };
}

/** The guarded updates the poll sent. */
function marks(client: RecordingClient) {
  return client.statements.filter((statement) => statement.text.startsWith(MARK));
}

/**
 * A fake clock that parks the watch in its sleep between polls (only there: a restart's backoff
 * sleeps as FakeClock does), so a test runs the polls it asks for and no more.
 */
class PollClock extends FakeClock {
  #wake: () => void = () => undefined;
  #parked: () => void = () => undefined;

  override async sleep(ms: number, signal?: AbortSignal): Promise<void> {
    await super.sleep(ms, signal);
    if (ms !== FULL_SCAN_INTERVAL_MS) {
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

  /** Wakes the watch without waiting for it: after `close`, it ends. */
  release(): void {
    this.#wake();
  }
}

/** A worker's connector over `client`, reading the whole table each poll, one poll at a time. */
function worker(client: PollingClient, onChange: PollingTarget["onChange"] = target.onChange) {
  const clock = new PollClock();
  const connector = createPollingConnector(
    plainDialect,
    client,
    { ...target, onChange },
    { fullScanChosen: true, clock, warn: () => undefined },
  );
  const yielded: (readonly RecordKey[])[] = [];
  let loop: Promise<void> | undefined;
  return {
    connector,
    clock,
    /** One poll: the keys it yielded, none when it found nothing new to queue. */
    async poll(): Promise<readonly RecordKey[]> {
      const from = yielded.length;
      const parked = clock.turn();
      loop ??= (async () => {
        for await (const keys of connector.watch()) {
          yielded.push(keys);
        }
      })();
      await parked;
      return yielded.slice(from).flat();
    },
    async stop(): Promise<void> {
      await connector.close();
      clock.release();
      await loop;
    },
  };
}

const decided: RecordDecision = {
  decisions: {
    not_priority: { kind: "decided", value: false, probabilityOrConfidence: 0.9 },
  },
  status: "done",
};

/** The hash the loop reads a claimed key at, and so sends to the model and writes back with. */
async function readHash(connector: PollingConnector, key: RecordKey): Promise<string> {
  const { rows } = await connector.read([key]);
  const [row] = rows;
  if (row === undefined) {
    throw new Error(`no row ${key} to read`);
  }
  return row.hash;
}

/** A claim, a read, the write at the hash read and the ack: one record asked by the loop. */
async function askOne(connector: PollingConnector, key: RecordKey): Promise<string> {
  expect(await connector.claim(10)).toEqual([key]);
  const hash = await readHash(connector, key);
  expect(await connector.write(key, decided, hash)).toEqual({ written: true });
  await connector.ack([key]);
  return hash;
}

describe("a polling source's record edited while it is queued or claimed", () => {
  it.each(["reset", "keep"] as const)(
    "a waiting key the application edits is pending at the next poll under reset and keeps its status under keep, and is asked once for its new state (onChange %s)",
    async (onChange) => {
      const db = database();
      db.answered("7", "before");
      const run = worker(db.client, onChange);
      // A backfill queues the decided record: waiting, its hash in capitals, its status kept.
      await run.connector.enqueue(["7"]);
      db.edit("7", "after");

      // Already waiting, so nothing new to yield; the status moves all the same.
      expect(await run.poll()).toEqual([]);
      expect(db.rows.get("7")?.status).toBe(onChange === "reset" ? "pending" : "done");

      // Asked for the state the application left, once: `keep` showed the old decision until now.
      expect(await askOne(run.connector, "7")).toBe(hashOf("after"));
      expect(db.rows.get("7")).toMatchObject({ hash: hashOf("after"), status: "done" });
      expect(await run.poll()).toEqual([]);
      expect(await run.connector.claim(10)).toEqual([]);
      await run.stop();
    },
  );

  it.each(["reset", "keep"] as const)(
    "a claimed key the application edits is pending likewise; the answer for its old state is refused and it is asked again for the new one (onChange %s)",
    async (onChange) => {
      const db = database();
      db.answered("7", "before");
      const run = worker(db.client, onChange);
      await run.connector.enqueue(["7"]);
      expect(await run.connector.claim(10)).toEqual(["7"]);
      const asked = await readHash(run.connector, "7");
      expect(asked).toBe(hashOf("before"));
      // The application edits the record while the model is asked about the old state.
      db.edit("7", "after");

      expect(await run.poll()).toEqual([]);
      expect(db.rows.get("7")?.status).toBe(onChange === "reset" ? "pending" : "done");

      // The hash guard refuses the stale answer; the loop releases the key.
      expect(await run.connector.write("7", decided, asked)).toEqual({ written: false });
      await run.connector.release(["7"]);
      expect(await askOne(run.connector, "7")).toBe(hashOf("after"));
      expect(db.rows.get("7")).toMatchObject({ hash: hashOf("after"), status: "done" });
      expect(await run.poll()).toEqual([]);
      expect(await run.connector.claim(10)).toEqual([]);
      await run.stop();
    },
  );

  it.each(["reset", "keep"] as const)(
    "a claimed key edited after its answer landed and before its ack is asked again for its new state, never left behind (onChange %s)",
    async (onChange) => {
      const db = database();
      db.answered("7", "before");
      const run = worker(db.client, onChange);
      await run.connector.enqueue(["7"]);
      expect(await run.connector.claim(10)).toEqual(["7"]);
      const asked = await readHash(run.connector, "7");
      expect(await run.connector.write("7", decided, asked)).toEqual({ written: true });
      // The application edits it while the loop runs the record's actions, before its ack.
      db.edit("7", "after");
      expect(await run.poll()).toEqual([]);
      expect(db.rows.get("7")?.status).toBe(onChange === "reset" ? "pending" : "done");
      await run.connector.ack(["7"]);

      // Back in the queue: asked for the state it holds now, then settled.
      expect(await askOne(run.connector, "7")).toBe(hashOf("after"));
      expect(db.rows.get("7")).toMatchObject({ hash: hashOf("after"), status: "done" });
      expect(await run.connector.claim(10)).toEqual([]);
      await run.stop();
    },
  );

  it("a claimed key whose answer for the very state the poll saw lands is acked away, not asked twice", async () => {
    const db = database();
    db.answered("7", "before");
    const run = worker(db.client);
    db.edit("7", "after");
    // The poll queues the change; the loop claims and reads it, and the poll sees it again
    // (a row at the cursor, the hourly scan) before the answer lands.
    expect(await run.poll()).toEqual(["7"]);
    expect(await run.connector.claim(10)).toEqual(["7"]);
    const asked = await readHash(run.connector, "7");
    expect(await run.poll()).toEqual([]);
    expect(await run.connector.write("7", decided, asked)).toEqual({ written: true });
    await run.connector.ack(["7"]);
    expect(await run.connector.claim(10)).toEqual([]);
    await run.stop();
  });

  it("a decision written between the poll's read and its update keeps its status: the update's guard is the stored hash the poll read", async () => {
    const db = database();
    db.answered("7", "before");
    db.rows.set("8", { title: "new", body: "body", hash: null, status: null });
    db.edit("7", "after");
    const run = worker(db.client);
    // A decision for the state the poll read lands first: the loop's, or a person's at review.
    db.state.beforeMark = () => {
      db.answered("7", "after");
      db.answered("8", "new", "needs_review");
    };

    expect(await run.poll()).toEqual(["7", "8"]);
    expect(marks(db.client)).toHaveLength(2);
    expect(db.rows.get("7")).toMatchObject({ hash: hashOf("after"), status: "done" });
    expect(db.rows.get("8")).toMatchObject({ hash: hashOf("new"), status: "needs_review" });

    // Answered at its state: no poll after this one moves it.
    expect(await run.poll()).toEqual([]);
    expect(marks(db.client)).toHaveLength(2);
    await run.stop();
  });

  it("a backfill's capitals landing between the poll's read and its update are no decision: the edited record is still pending", async () => {
    const db = database();
    db.answered("7", "before");
    db.edit("7", "after");
    const run = worker(db.client);
    db.state.beforeMark = () => {
      const row = db.rows.get("7");
      if (row?.hash !== undefined && row.hash !== null) {
        row.hash = row.hash.toUpperCase();
      }
    };
    expect(await run.poll()).toEqual(["7"]);
    expect(db.rows.get("7")?.status).toBe("pending");
    await run.stop();
  });

  it("@timing a guarded update the server restarts (SQLSTATE 40001) runs again whole, the guard checked anew against a decision landed meanwhile", async () => {
    const db = database();
    db.answered("7", "before");
    db.edit("7", "after");
    const run = worker(db.client);
    // The server restarts the first attempt; the decision commits before the second runs.
    let attempts = 0;
    db.state.beforeMark = () => {
      attempts += 1;
      db.state.beforeMark = () => {
        attempts += 1;
        db.answered("7", "after");
      };
      throw Object.assign(new Error("restart transaction"), { code: "40001" });
    };
    expect(await run.poll()).toEqual(["7"]);
    expect(attempts).toBe(2);
    expect(marks(db.client)).toHaveLength(2);
    expect(db.client.transactions).toEqual({ committed: 1, rolledBack: 1 });
    expect(run.clock.sleeps.filter((ms) => ms !== FULL_SCAN_INTERVAL_MS)).toEqual([25]);
    expect(db.rows.get("7")).toMatchObject({ hash: hashOf("after"), status: "done" });
    await run.stop();
  });

  it("@timing a poll costs no statement for a record already pending for its state: three waiting records edited, five polls, one update", async () => {
    const db = database();
    for (const key of ["1", "2", "3"]) {
      db.answered(key, "before");
    }
    db.rows.set("4", { title: "new", body: "body", hash: null, status: null });
    const run = worker(db.client);
    await run.connector.enqueue(["1", "2", "3"]);
    for (const key of ["1", "2", "3"]) {
      db.edit(key, "after");
    }

    expect(await run.poll()).toEqual(["4"]);
    for (let poll = 0; poll < 4; poll += 1) {
      expect(await run.poll()).toEqual([]);
    }
    // The first poll: one update for the edits, one for the record never answered; then none.
    expect(marks(db.client).map((statement) => listed(statement.text, statement.params))).toEqual([
      ["1", "2", "3"],
      ["4"],
    ]);
    expect([...db.rows.values()].map((row) => row.status)).toEqual([
      "pending",
      "pending",
      "pending",
      "pending",
    ]);
    // Every poll's statements: its one select, and the first poll's two updates.
    expect(db.client.statements.filter((s) => s.text.startsWith("select "))).toHaveLength(5);
    await run.stop();
  });

  it("@timing under keep a decided record edited while waiting is never updated, poll after poll", async () => {
    const db = database();
    db.answered("1", "before");
    const run = worker(db.client, "keep");
    await run.connector.enqueue(["1"]);
    db.edit("1", "after");
    for (let poll = 0; poll < 3; poll += 1) {
      expect(await run.poll()).toEqual([]);
    }
    expect(marks(db.client)).toEqual([]);
    expect(db.rows.get("1")?.status).toBe("done");
    await run.stop();
  });
});

/**
 * A recording client whose next `enqueue` update is held before it reaches the database until
 * the test lets it go: what the loop does meanwhile runs while the update is in flight.
 */
function gated(inner: RecordingClient) {
  let next: { reached: () => void; opened: Promise<void> } | undefined;
  const wrap =
    (query: PollingQuery): PollingQuery =>
    async (text, params) => {
      const held = next;
      if (held !== undefined && text.startsWith(CLEAR)) {
        next = undefined;
        held.reached();
        await held.opened;
      }
      return query(text, params);
    };
  const client: PollingClient = {
    query: wrap(inner.query),
    transaction: (work) => inner.transaction((query) => work(wrap(query))),
    close: () => inner.close(),
  };
  return {
    client,
    /** Holds the next enqueue update; `reached` resolves once it is held, `open` lets it go. */
    hold() {
      let open: () => void = () => undefined;
      const opened = new Promise<void>((resolve) => {
        open = resolve;
      });
      const reached = new Promise<void>((resolve) => {
        next = { reached: resolve, opened };
      });
      return { reached, open };
    },
  };
}

describe("an enqueue racing the loop on a polling source", () => {
  it("a key of a chunk whose update is in flight is not claimed, written and acked meanwhile, and is asked once after it, its fresh hash never put in capitals", async () => {
    const db = database();
    db.answered("7", "same");
    db.answered("8", "same");
    const gate = gated(db.client);
    const run = worker(gate.client);
    // A first backfill run queued 7; a second queues 7 and 8 while the loop runs.
    await run.connector.enqueue(["7"]);
    const held = gate.hold();
    const enqueued = run.connector.enqueue(["7", "8"]);
    await held.reached;

    // The loop's pass, and an added-question run's claim, while the update is in flight.
    expect(await run.connector.claim(10)).toEqual([]);
    expect(await run.connector.claimKey("8")).toBe(false);

    held.open();
    expect(await enqueued).toEqual(["7", "8"]);
    expect(db.rows.get("7")?.hash).toBe(hashOf("same").toUpperCase());
    // Both asked once, after the update: each write stores the hash in lowercase, last.
    expect(await run.connector.claim(10)).toEqual(["7", "8"]);
    for (const key of ["7", "8"]) {
      expect(await run.connector.write(key, decided, await readHash(run.connector, key))).toEqual({
        written: true,
      });
    }
    await run.connector.ack(["7", "8"]);
    expect(await run.connector.claim(10)).toEqual([]);
    expect(db.rows.get("7")).toMatchObject({ hash: hashOf("same"), status: "done" });
    await run.stop();

    // Nothing durable either: the next worker's first poll finds nothing to ask.
    const next = worker(db.client);
    expect(await next.poll()).toEqual([]);
    expect(await next.connector.claim(10)).toEqual([]);
    await next.stop();
  });

  it("a key claimed before the call and still claimed after is neither marked nor added to `waiting`; one outside the call is claimed meanwhile", async () => {
    const db = database();
    db.answered("7", "same");
    db.answered("9", "same");
    db.answered("5", "same");
    const gate = gated(db.client);
    const run = worker(gate.client);
    expect(await run.connector.claimKey("9")).toBe(true);
    const held = gate.hold();
    const enqueued = run.connector.enqueue(["7", "9"]);
    await held.reached;
    // Only the call's own keys are held: another key is claimed as ever.
    expect(await run.connector.claimKey("5")).toBe(true);
    held.open();
    await enqueued;
    expect(
      db.client.statements
        .filter((statement) => statement.text.startsWith(CLEAR))
        .map((statement) => statement.params),
    ).toEqual([["7"]]);
    expect(await run.connector.claim(10)).toEqual(["7"]);
    await run.stop();
  });

  it("lets go of each chunk's keys as its update returns, and of every key when one fails: nothing stays held", async () => {
    const db = database();
    const keys = Array.from({ length: plainDialect.maxInList + 1 }, (_, index) => `k${index}`);
    const gate = gated(db.client);
    const run = worker(gate.client);
    const last = `k${plainDialect.maxInList}`;
    const first = gate.hold();
    const call = run.connector.enqueue(keys);
    await first.reached;
    // The first chunk's update in flight: every key of the call is held, none claimed.
    expect(await run.connector.claim(keys.length)).toEqual([]);
    const second = gate.hold();
    first.open();
    await second.reached;
    // The second's in flight: the first chunk's keys are waiting and claimed, its own are not.
    expect(await run.connector.claim(keys.length)).toHaveLength(plainDialect.maxInList);
    expect(await run.connector.claimKey(last)).toBe(false);
    second.open();
    expect(await call).toEqual(keys);
    expect(await run.connector.claim(10)).toEqual([last]);

    db.client.failNext(new Error("permission denied for table tickets"));
    await expect(run.connector.enqueue(["x", "y"])).rejects.toThrow("permission denied");
    expect(await run.connector.claimKey("x")).toBe(true);
    expect(await run.connector.claimKey("y")).toBe(true);
    await run.stop();
  });
});
