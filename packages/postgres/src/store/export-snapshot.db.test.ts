import { randomBytes } from "node:crypto";
import type { AnswerEntry } from "@facetdb/core";
import { FakeClock } from "@facetdb/core/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  connectPostgres,
  lockTimeoutStatement,
  type SqlClient,
  type SqlQuery,
} from "../sql/index.ts";
import { createScratchDatabase, type ScratchDatabase } from "../testing/index.ts";
import { createDecisionLog } from "./decision-log.ts";
import { type LogSnapshot, LogSnapshotClosedError, readLogSnapshot } from "./log-snapshot.ts";
import { migrateStore, StoreBusyError } from "./schema.ts";
import { createStore, type Store } from "./store.ts";

/**
 * `facetdb export`'s snapshot of the log on a real Postgres: PGlite is one session, so what a
 * second connection commits beside an export, and what the server does with the export's
 * transaction, are proven here, with the export on a connection of its own (`max: 1`, named by
 * `application_name` so `pg_stat_activity` tells it from the test's other connections):
 *  - a row committed after the first page, by a transaction opened before the export (a lower id
 *    than rows already exported) or after it (a higher one), is not in this export and is in the
 *    next; every row committed before it is there, in id order;
 *  - the snapshot is taken when it opens, before its work runs: Postgres takes none at `begin`;
 *  - one session for the whole read, the same on every page, holding back vacuum (`backend_xmin`);
 *  - the transaction ends after the last page, an error, an early stop and a dropped connection
 *    (between pages and during one), with no session of this file left in a transaction; no idle
 *    limit ends it, so a writer blocked between two pages still finishes, and its session's TCP
 *    keepalives are set for the transaction alone;
 *  - a worker's append does not wait for it; an `alter table` of the log (a migrate) does, for its
 *    lock timeout, and appends sent meanwhile wait behind the alter until it gives up; the store's
 *    migration as a store opens stops at its lock timeout the same way, and runs once it ends;
 *  - 50,000 rows in pages of 500, one statement a page beside the transaction's own.
 */

const SECRET = "a-long-random-secret-for-tests-only";
/** This run's connection names, so `pg_stat_activity` tells them from another run's. */
const RUN = randomBytes(3).toString("hex");

let scratch: ScratchDatabase;
let store: Store;
/** The worker's connection: appends, and transactions held open across the export. */
let worker: SqlClient;
/** Reads `pg_stat_activity`, ends sessions, takes locks. */
let observer: SqlClient;
const clients: SqlClient[] = [];

function named(url: string, app: string): string {
  const withApp = new URL(url);
  withApp.searchParams.set("application_name", app);
  return withApp.toString();
}

/** An export's connection: one, of its own, under a name of its own. */
function exporter(): { readonly client: SqlClient; readonly app: string } {
  const app = `facetdb_export_${RUN}_${clients.length}`;
  const client = connectPostgres(named(scratch.url, app), { max: 1 });
  clients.push(client);
  return { client, app };
}

beforeAll(async () => {
  scratch = await createScratchDatabase();
  store = await createStore({
    url: scratch.url,
    pgHost: undefined,
    secret: SECRET,
    clock: new FakeClock(0),
  });
  worker = connectPostgres(named(scratch.url, "facetdb_worker_test"));
  observer = connectPostgres(named(scratch.url, "facetdb_observer_test"));
  clients.push(worker, observer);
});

afterAll(async () => {
  await store.close();
  for (const client of clients.splice(0)) {
    await client.close();
  }
  // Nothing of this file is left connected before the database goes (its drop would end it).
  const check = connectPostgres(scratch.url);
  try {
    // A closed connection's server session ends a moment after its socket does.
    const left = await until(
      () =>
        check.query(
          "select application_name from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid()",
        ),
      (sessions) => sessions.length === 0,
      5000,
    );
    expect(left).toEqual([]);
  } finally {
    await check.close();
    await scratch.drop();
  }
});

type Deferred = { readonly promise: Promise<void>; resolve(): void };

function deferred(): Deferred {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const answer = (key: string): AnswerEntry => ({
  kind: "answer",
  key,
  version: 1,
  model: "jev-1.14.0",
  stateHash: `hash-${key}`,
  answers: { scam: { type: "noul", probability: 0.25 } },
  usage: { inputTokens: 120, outputTokens: 4 },
  at: new Date(Date.UTC(2026, 10, 19, 10, 0)),
});

/** Commits one row on the worker's connection, as the worker appends one. */
function append(source: string, key: string): Promise<void> {
  return createDecisionLog(worker, source).appendAnswer(answer(key));
}

/** Commits `count` rows `r1`… in one statement. */
async function seed(source: string, count: number, prefix = "r"): Promise<void> {
  await worker.query(
    `insert into facetdb.decisions (source_id, record_key, kind, version, state_hash, model, answers, usage, at)
     select $1, $2 || n, 'answer', 1, 'hash-' || n, 'jev-1.14.0',
            '{"scam": {"type": "noul", "probability": 0.25}}'::jsonb,
            '{"inputTokens": 120, "outputTokens": 4}'::jsonb, now()
       from generate_series(1, $3::integer) n`,
    [source, prefix, count],
  );
}

/** Every key of the snapshot in page order; `between` runs after each page but the last. */
async function readAll(
  snapshot: LogSnapshot,
  limit: number,
  between: (page: number) => Promise<void> = () => Promise.resolve(),
): Promise<string[]> {
  const keys: string[] = [];
  let after: number | undefined;
  let page = 0;
  do {
    const read = await snapshot.page(after, limit);
    keys.push(...read.entries.map((entry) => entry.key));
    after = read.next;
    page += 1;
    if (after !== undefined) {
      await between(page);
    }
  } while (after !== undefined);
  return keys;
}

type Session = {
  readonly pid: number;
  readonly state: string | null;
  readonly holds_xmin: boolean;
  readonly waiting: string | null;
};

/** An export's sessions in this database, as the server sees them. */
async function sessionsOf(app: string): Promise<Session[]> {
  const rows = await observer.query(
    `select pid, state, backend_xmin is not null as holds_xmin, wait_event_type as waiting
       from pg_stat_activity where datname = current_database() and application_name = $1`,
    [app],
  );
  return rows as unknown as Session[];
}

/**
 * Every client session of this database inside a transaction, the observer's own statement aside.
 * Client backends only: an autovacuum worker analysing the new scratch tables is in a transaction
 * too, and is no session of ours.
 */
async function inTransaction(): Promise<string[]> {
  const rows = await observer.query(
    `select application_name || ': ' || state as session from pg_stat_activity
      where datname = current_database() and pid <> pg_backend_pid() and xact_start is not null
        and backend_type = 'client backend'`,
  );
  return rows.map((row) => String(row["session"]));
}

/** Polls the server until `holds` is true of what `read` returns, or fails after `ms`. */
async function until<T>(read: () => Promise<T>, holds: (value: T) => boolean, ms = 10_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (holds(value)) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error(`the server never came to the state waited for: ${JSON.stringify(value)}`);
    }
    await new Promise((done) => setTimeout(done, 25));
  }
}

describe("one snapshot of the log", () => {
  it("leaves out a row committed after its first page, from a transaction opened before it (a lower id) or after (a higher one), and the next export has both", async () => {
    const source = "proj:first";
    await seed(source, 3);
    // A worker's transaction open before the export: its row takes id 4 now and commits later.
    const inserted = deferred();
    const commit = deferred();
    const held = worker.transaction(async (query) => {
      await createDecisionLog({ ...worker, query }, source).appendAnswer(answer("lower-id"));
      inserted.resolve();
      await commit.promise;
    });
    await inserted.promise;
    // Committed before the export: ids above the held row's.
    await seed(source, 3, "s");
    const { client } = exporter();

    let keys: string[];
    try {
      keys = await readLogSnapshot(client, source, (snapshot) =>
        readAll(snapshot, 4, async (page) => {
          if (page === 1) {
            // The first page held ids 1-3 and 5: the held row's id is below its cursor.
            commit.resolve();
            await held;
            await append(source, "higher-id");
          }
        }),
      );
    } finally {
      // Never left open for the tests after this one, whatever the read did.
      commit.resolve();
      await held;
    }

    expect(keys).toEqual(["r1", "r2", "r3", "s1", "s2", "s3"]);
    const next = await readLogSnapshot(client, source, (snapshot) => readAll(snapshot, 4));
    expect(next).toEqual(["r1", "r2", "r3", "lower-id", "s1", "s2", "s3", "higher-id"]);
    expect(await inTransaction()).toEqual([]);
  });

  it("takes the snapshot as it opens, before its work runs: Postgres takes none at begin", async () => {
    const source = "proj:when";
    await seed(source, 2);
    const { client } = exporter();

    // Postgres itself: a row committed after `begin` and `set transaction`, before the first read,
    // is in the snapshot that read takes.
    const seenAfterBegin = await client.transaction(async (query) => {
      await query("set transaction isolation level repeatable read, read only");
      await append(source, "after-begin");
      return query("select record_key from facetdb.decisions where source_id = $1 order by id", [
        source,
      ]);
    });
    expect(seenAfterBegin.map((row) => row["record_key"])).toEqual(["r1", "r2", "after-begin"]);

    // The snapshot is pinned before the work runs, so the work's first page does not take it.
    const keys = await readLogSnapshot(client, source, async (snapshot) => {
      await append(source, "after-open");
      return readAll(snapshot, 10);
    });
    expect(keys).toEqual(["r1", "r2", "after-begin"]);
  });

  it("reads every page and the question sets on one session of its own, the same one throughout, holding back vacuum", async () => {
    const source = "proj:one-session";
    await seed(source, 2000);
    const { client, app } = exporter();
    const seen: Session[][] = [];

    const keys = await readLogSnapshot(client, source, async (snapshot) => {
      const read = await readAll(snapshot, 500, async () => {
        seen.push(await sessionsOf(app));
      });
      await snapshot.questionSets([1]);
      seen.push(await sessionsOf(app));
      return read;
    });

    expect(keys).toHaveLength(2000);
    // Four page boundaries (four full pages, then the empty one) and the question sets: one
    // session each time, the same one, idle in its transaction between statements, its
    // snapshot's xmin holding back vacuum.
    expect(seen).toHaveLength(5);
    const [first] = seen[0] ?? [];
    for (const sessions of seen) {
      expect(sessions).toEqual([
        { pid: first?.pid, state: "idle in transaction", holds_xmin: true, waiting: "Client" },
      ]);
    }
    // Ended with the work: the session stays open, no longer in a transaction.
    expect(await sessionsOf(app)).toEqual([
      { pid: first?.pid, state: "idle", holds_xmin: false, waiting: "Client" },
    ]);
  });

  it("ends its transaction after the last page, an error, an early stop, and refuses a snapshot kept past its work", async () => {
    const source = "proj:ends";
    await seed(source, 30);
    const { client } = exporter();

    await readLogSnapshot(client, source, (snapshot) => readAll(snapshot, 10));
    expect(await inTransaction()).toEqual([]);

    // The writer fails mid-way (a full disk, a row it cannot write): the error is the call's.
    await expect(
      readLogSnapshot(client, source, (snapshot) =>
        readAll(snapshot, 10, () => Promise.reject(new Error("ENOSPC: no space left on device"))),
      ),
    ).rejects.toThrow("ENOSPC");
    expect(await inTransaction()).toEqual([]);

    // The reader stops after one page.
    const one = await readLogSnapshot(client, source, async (snapshot) => {
      return (await snapshot.page(undefined, 10)).entries.length;
    });
    expect(one).toBe(10);
    expect(await inTransaction()).toEqual([]);

    // A snapshot kept past its work reads nothing, outside the transaction or inside another.
    const kept = await readLogSnapshot(client, source, (snapshot) => Promise.resolve(snapshot));
    await expect(kept.page(undefined, 10)).rejects.toBeInstanceOf(LogSnapshotClosedError);
    expect(await inTransaction()).toEqual([]);
  });

  it("ends at once when its connection drops, between pages or during one", async () => {
    const source = "proj:dropped";
    await seed(source, 30);

    const between = exporter();
    await expect(
      readLogSnapshot(between.client, source, (snapshot) =>
        readAll(snapshot, 10, async () => {
          const [session] = await sessionsOf(between.app);
          await observer.query("select pg_terminate_backend($1)", [session?.pid]);
        }),
      ),
    ).rejects.toThrow(/terminat|closed|ended/i);
    expect(
      await until(
        () => sessionsOf(between.app),
        (left) => left.length === 0,
      ),
    ).toEqual([]);
    expect(await inTransaction()).toEqual([]);

    // During a page: the first one waits behind a lock another connection holds when it goes.
    const during = exporter();
    const holder = connectPostgres(named(scratch.url, `facetdb_holder_${RUN}`));
    clients.push(holder);
    const release = deferred();
    const locked = deferred();
    const held = holder.transaction(async (query) => {
      await query("lock table facetdb.decisions in access exclusive mode");
      locked.resolve();
      await release.promise;
    });
    await locked.promise;
    const reading = readLogSnapshot(during.client, source, (snapshot) => readAll(snapshot, 10));
    const [waiting] = await until(
      () => sessionsOf(during.app),
      (sessions) => sessions[0]?.waiting === "Lock",
    );
    await observer.query("select pg_terminate_backend($1)", [waiting?.pid]);
    await expect(reading).rejects.toThrow(/terminat|closed|ended/i);
    release.resolve();
    await held;
    expect(
      await until(
        () => sessionsOf(during.app),
        (left) => left.length === 0,
      ),
    ).toEqual([]);
    expect(await inTransaction()).toEqual([]);
  });

  it("sets no idle limit, so a writer blocked between two pages finishes with every row; its session's TCP keepalives are set for the transaction alone", async () => {
    const source = "proj:slow-reader";
    await seed(source, 30);
    const { client: inner, app } = exporter();
    // The transaction's own statements, to read its settings from inside it.
    const inside: { query?: SqlQuery } = {};
    const client: SqlClient = {
      ...inner,
      transaction: (work) =>
        inner.transaction((query) => {
          inside.query = query;
          return work(query);
        }),
    };
    const settings = `select current_setting('idle_in_transaction_session_timeout') as idle,
      current_setting('tcp_keepalives_idle') as keepalive_idle,
      current_setting('tcp_keepalives_interval') as keepalive_interval,
      current_setting('tcp_keepalives_count') as keepalive_count`;
    let within: readonly unknown[] = [];
    const before = await inner.query(settings);

    const keys = await readLogSnapshot(client, source, async (snapshot) => {
      within = (await inside.query?.(settings)) ?? [];
      return readAll(snapshot, 10, async (page) => {
        if (page === 1) {
          // A reader that takes its time (`| less`): the session sits idle in its transaction.
          const started = Date.now();
          const [waiting] = await sessionsOf(app);
          expect(waiting?.state).toBe("idle in transaction");
          await new Promise((done) => setTimeout(done, 3000));
          expect(Date.now() - started).toBeGreaterThanOrEqual(3000);
        }
      });
    });

    expect(keys).toHaveLength(30);
    // The scratch database is reached over TCP (127.0.0.1), where the keepalives apply.
    expect(within).toEqual([
      { idle: "0", keepalive_idle: "60", keepalive_interval: "10", keepalive_count: "6" },
    ]);
    // Back to the session's own once the transaction ended (the system's, 7200, 75 and 9 on Linux).
    expect(await inner.query(settings)).toEqual(before);
    expect(before).not.toEqual(within);
    expect(await inTransaction()).toEqual([]);
  });

  it("lets a worker's append through at once; a migrate's alter table waits behind it for its lock timeout, and appends sent meanwhile wait behind the alter", async () => {
    const source = "proj:locks";
    await seed(source, 4);
    const { client } = exporter();
    const migrator = connectPostgres(named(scratch.url, "facetdb_migrate_test"));
    const appender = connectPostgres(named(scratch.url, "facetdb_append_test"));
    clients.push(migrator, appender);
    /** An append that fails rather than wait past `limit` for a lock. */
    const boundedAppend = (key: string, limit: string): Promise<void> =>
      appender.transaction(async (query: SqlQuery) => {
        await query(lockTimeoutStatement(limit));
        await createDecisionLog({ ...appender, query }, source).appendAnswer(answer(key));
      });
    const waitingOn = async (app: string) =>
      until(
        () =>
          observer.query(
            "select wait_event_type as waiting from pg_stat_activity where datname = current_database() and application_name = $1",
            [app],
          ),
        (rows) => rows[0]?.["waiting"] === "Lock",
      );

    const keys = await readLogSnapshot(client, source, async (snapshot) => {
      // The first page takes the export's access share lock on the log, held to its end.
      await snapshot.page(undefined, 2);
      // Row exclusive beside its access share: the append commits while the export is open.
      await boundedAppend("while-open", "2s");

      // What `facetdb migrate`'s store step runs: its lock timeout, then an alter of the log.
      const started = Date.now();
      const migrate = migrator.transaction(async (query) => {
        await query(lockTimeoutStatement("1s"));
        await query("alter table facetdb.decisions add column probe_288 text");
      });
      const refused = expect(migrate).rejects.toMatchObject({ code: "55P03" });
      await waitingOn("facetdb_migrate_test");
      // An append sent now queues behind the alter's request, not behind the export.
      const queued = boundedAppend("behind-the-alter", "5s");
      await waitingOn("facetdb_append_test");
      await refused;
      await queued;
      const waited = Date.now() - started;
      expect(waited).toBeGreaterThanOrEqual(900);
      expect(waited).toBeLessThan(5000);

      return readAll(snapshot, 2);
    });

    expect(keys).toEqual(["r1", "r2", "r3", "r4"]);
    const columns = await observer.query(
      "select 1 from information_schema.columns where table_schema = 'facetdb' and table_name = 'decisions' and column_name = 'probe_288'",
    );
    expect(columns).toEqual([]);
    expect(await inTransaction()).toEqual([]);
  });

  it("bounds a store migration at open behind it: it stops at its lock timeout, rolled back, and runs once the export ends", async () => {
    const source = "proj:behind";
    await seed(source, 4);
    // The store as a FacetDB before migration 12 left it, opened by this one with an admin login.
    await observer.query("delete from facetdb.store_migrations where version = 12");
    await observer.query(
      "alter table facetdb.question_set_versions drop column held_by, drop column probe_at",
    );
    const { client } = exporter();
    const opener = connectPostgres(named(scratch.url, `facetdb_open_${RUN}`));
    clients.push(opener);
    const columns = () =>
      observer.query(
        "select column_name from information_schema.columns where table_schema = 'facetdb' and table_name = 'question_set_versions' and column_name in ('held_by', 'probe_at') order by 1",
      );

    await readLogSnapshot(client, source, async (snapshot) => {
      await snapshot.page(undefined, 2);
      // The export's access share lock on the versions, held to its end.
      await snapshot.questionSets([1]);
      const started = Date.now();
      const refused = await migrateStore(opener, "1s").catch((error: unknown) => error);
      const waited = Date.now() - started;
      expect(refused).toBeInstanceOf(StoreBusyError);
      expect((refused as StoreBusyError).table).toBe("facetdb.question_set_versions");
      expect(waited).toBeGreaterThanOrEqual(900);
      expect(waited).toBeLessThan(5000);
    });

    expect(await columns()).toEqual([]);
    expect(await migrateStore(opener, "1s")).toEqual([]);
    expect(await columns()).toEqual([{ column_name: "held_by" }, { column_name: "probe_at" }]);
    expect(await inTransaction()).toEqual([]);
  });

  it("reads 50,000 rows in pages of 500, one statement a page beside the transaction's own", async () => {
    const source = "proj:large";
    await seed(source, 50_000);
    const { client: inner } = exporter();
    let statements = 0;
    const client: SqlClient = {
      ...inner,
      transaction: (work) =>
        inner.transaction((query) =>
          work((text, params) => {
            statements += 1;
            return query(text, params);
          }),
        ),
    };

    // Only a count, the last id and the largest page are kept: a page is let go once read.
    const read = await readLogSnapshot(client, source, async (snapshot) => {
      let rows = 0;
      let pages = 0;
      let largest = 0;
      let after: number | undefined;
      do {
        const page = await snapshot.page(after, 500);
        rows += page.entries.length;
        pages += 1;
        largest = Math.max(largest, page.entries.length);
        expect(page.next === undefined || after === undefined || page.next > after).toBe(true);
        after = page.next;
        if (pages === 1) {
          await snapshot.questionSets([1]);
        }
      } while (after !== undefined);
      return { rows, pages, largest };
    });

    // 100 full pages and the empty one that says the log is spent.
    expect(read).toEqual({ rows: 50_000, pages: 101, largest: 500 });
    // The transaction's own seven (`set transaction`, the keepalives' savepoint, three settings and
    // its release, the statement that takes the snapshot), one a page, one for the sets; `begin`
    // and `commit` are the driver's.
    expect(statements).toBe(7 + 101 + 1);
    expect(await inTransaction()).toEqual([]);
  });
});
