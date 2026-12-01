import { DatabaseSync } from "node:sqlite";
import {
  createWorker,
  type DatabaseEngine,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_WORKER_LIMITS,
  type EnginePlan,
  EngineRefusal,
  type EngineTarget,
  type ModelProvider,
  type OpenConnector,
  type OpenOptions,
  type PlanResult,
  type RecordKey,
  reviewsOf,
  type SpendingGate,
} from "@facetdb/core";
import {
  FakeDecisionLog,
  FakeReviewQueue,
  freshHeldModel,
  SILENT_VOICE,
} from "@facetdb/core/testing";
import { afterEach, describe, expect, it } from "vitest";
import {
  CLAIM_LEASE_MS,
  LIBSQL_POLL_MS,
  LOCK_FRESH_MS,
  LOCK_HEARTBEAT_MS,
  nodeSqliteClient,
  POLL_MS,
  type SqliteClient,
  type SqliteStatements,
} from "../connector/index.ts";
import { createSqliteEngine } from "../engine/index.ts";
import { drain, FakeTime, type TemporaryDatabase, temporaryDatabase } from "../testing/index.ts";
import {
  createLibsqlEngine,
  type LibsqlDriver,
  type LibsqlResult,
  type LibsqlTransaction,
  libsqlClient,
  type OpenLibsql,
} from "./index.ts";

/**
 * An idle worker on a libSQL server: every statement the libSQL engine's connector sends is written
 * down where @libsql/client would send it (a handwritten driver over a node:sqlite file, so the SQL
 * really runs), with the transaction it ran in and the fake clock's time. The first poll takes the
 * lock in `begin immediate`; every later poll, and every claim that finds nothing, is one read
 * outside any transaction; the lock's heartbeat is the only write, once every 30 seconds. Two
 * workers on one table show where the lock is judged once the poll no longer takes it: in the
 * claim's transaction, which is the only place a key is claimed. `libsql.db.test.ts` runs the idle
 * worker on sqld.
 */

const START = Date.parse("2026-11-19T09:00:00.000Z");
const MINUTE = 60_000;
const TURSO = "libsql://tickets-acme.turso.io";
const VARIABLE = "TICKETS_URL";
const ENV = { [`${VARIABLE}_AUTH_TOKEN`]: "a-test-token" };
const WHERE = "the libSQL database at tickets-acme.turso.io";

const iso = (ms: number) => new Date(ms).toISOString();
/** `from + step`, `from + 2 step`, … up to `to`, inclusive. */
const every = (step: number, from: number, to: number) =>
  Array.from({ length: Math.floor((to - from) / step) }, (_, index) => from + (index + 1) * step);

function target(): EngineTarget {
  return {
    project: { id: "proj_tickets", name: "Tickets" },
    source: "tickets",
    table: "tickets",
    storage: "inline",
    onChange: "keep",
    questionSet: {
      questions: [
        { type: "noul", name: "is_scam", instructions: "Is this ticket a scam?", stakes: "low" },
      ],
      read: ["subject"],
      model: "jev-1.14.0",
      thresholds: {},
    },
    urlVariable: VARIABLE,
  };
}

/** The statements told apart, whitespace folded: what the connector sends while it is idle. */
const WAITING =
  /^select record_key from "facetdb_jobs" where table_name = \? and claimed_at is null /;
const BEAT =
  /^update "facetdb_table_owners" set heartbeat_at = \? where table_name = \? and worker_id = \?$/;
const IDLE_CHECK =
  /^select \(select worker_id from "facetdb_table_owners" where table_name = \?\) as holder/;
const WRITE = /^(insert|update|delete|replace)\b/;

/** One call that reached the server: who sent it, when, and whether inside a write transaction. */
type Sent = {
  readonly at: number;
  readonly by: string;
  readonly call: "execute" | "multiple" | "begin" | "commit" | "rollback";
  readonly sql?: string;
  readonly inTransaction: boolean;
};

/** A statement run on a node:sqlite handle as @libsql/client answers it: columns and rows by position. */
function executeOn(db: DatabaseSync, sql: string, args: readonly (string | number | null)[]) {
  const statement = db.prepare(sql);
  const columns = statement.columns().map((column) => column.name);
  if (columns.length === 0) {
    const result = statement.run(...args);
    return { columns: [], rows: [], rowsAffected: Number(result.changes) } satisfies LibsqlResult;
  }
  const rows = statement.all(...args);
  return {
    columns,
    rows: rows.map((row) => columns.map((column) => row[column])),
    rowsAffected: rows.length,
  } satisfies LibsqlResult;
}

/**
 * A libSQL server for one test: a node:sqlite file in WAL mode, the application's own handle on it,
 * and a driver per worker, each its own handle, each call written down in `sent`. `failing` says
 * which statements fail right now, as a server away or a busy database fails them.
 */
class Server {
  readonly file: TemporaryDatabase = temporaryDatabase();
  readonly sent: Sent[] = [];
  readonly app: DatabaseSync;
  failing: (by: string, sql: string) => Error | undefined = () => undefined;
  readonly #time: FakeTime;

  constructor(time: FakeTime) {
    this.#time = time;
    this.app = this.file.open();
    this.app.exec("pragma journal_mode = wal");
    this.app.exec("create table tickets (id text primary key, subject text)");
  }

  #send(by: string, call: Sent["call"], inTransaction: boolean, sql?: string): void {
    const folded = sql?.replace(/\s+/g, " ").trim();
    this.sent.push({
      at: this.#time.now(),
      by,
      call,
      ...(folded === undefined ? {} : { sql: folded }),
      inTransaction,
    });
    const failure = folded === undefined ? undefined : this.failing(by, folded);
    if (failure !== undefined) {
      throw failure;
    }
  }

  driver(by: string): LibsqlDriver {
    const db = this.file.open();
    const executes = (inTransaction: boolean) => ({
      execute: (statement: { sql: string; args: (string | number | null)[] }) => {
        try {
          this.#send(by, "execute", inTransaction, statement.sql);
          return Promise.resolve(executeOn(db, statement.sql, statement.args));
        } catch (error) {
          return Promise.reject(error);
        }
      },
      executeMultiple: (sql: string) => {
        try {
          this.#send(by, "multiple", inTransaction, sql);
          db.exec(sql);
          return Promise.resolve();
        } catch (error) {
          return Promise.reject(error);
        }
      },
    });
    return {
      ...executes(false),
      transaction: () => {
        // What @libsql/client's transaction("write"), the only mode the client asks for, opens with.
        this.#send(by, "begin", true, "begin immediate");
        db.exec("begin immediate");
        const tx: LibsqlTransaction = {
          ...executes(true),
          commit: () => {
            this.#send(by, "commit", true);
            db.exec("commit");
            return Promise.resolve();
          },
          rollback: () => {
            this.#send(by, "rollback", true);
            if (db.isTransaction) {
              db.exec("rollback");
            }
            return Promise.resolve();
          },
          close: () => undefined,
        };
        return Promise.resolve(tx);
      },
      close: () => {
        db.close();
      },
    };
  }

  open(by: string): OpenLibsql {
    return (config) => libsqlClient(this.driver(by), config);
  }

  /** What one worker sent after `from`, in order. */
  sentBy(by: string, from = 0): readonly Sent[] {
    return this.sent.slice(from).filter((one) => one.by === by);
  }

  lock(): Record<string, unknown> | undefined {
    return this.app
      .prepare("select worker_id, heartbeat_at from facetdb_table_owners where table_name = ?")
      .get("tickets");
  }

  jobs(): readonly Record<string, unknown>[] {
    return this.app
      .prepare("select record_key, claimed_by from facetdb_jobs order by record_key")
      .all();
  }

  /** The application's write: the trigger queues the ticket's key. */
  edit(id: string, subject: string): void {
    this.app
      .prepare(
        "insert into tickets (id, subject) values (?, ?) on conflict (id) do update set subject = excluded.subject",
      )
      .run(id, subject);
  }

  remove(): void {
    this.file.remove();
  }
}

const servers: Server[] = [];
const connectors: OpenConnector[] = [];
afterEach(async () => {
  for (const connector of connectors.splice(0)) {
    await connector.close();
  }
  for (const server of servers.splice(0)) {
    server.remove();
  }
});

function serverAt(time: FakeTime): Server {
  const server = new Server(time);
  servers.push(server);
  return server;
}

function deps(time: FakeTime): OpenOptions {
  return { clock: time, allowInsecure: false, storeShared: false, ...SILENT_VOICE };
}

function planned(result: PlanResult): EnginePlan {
  if (!result.ok) {
    throw new Error(`refused (${result.refusal.code}): ${result.refusal.message}`);
  }
  return result.plan;
}

/** One worker process: an engine of its own over the server, beating on the test's clock. */
function workerEngine(server: Server, time: FakeTime, by: string): DatabaseEngine {
  return createLibsqlEngine({ env: ENV, open: server.open(by), repeat: time.repeat });
}

/** `facetdb migrate` through the engine, then what it sent forgotten. */
async function install(server: Server, time: FakeTime, source = target()): Promise<void> {
  const engine = workerEngine(server, time, "migrate");
  const result = await engine.run(
    source,
    planned(await engine.planInstall(source, TURSO, deps(time))),
    TURSO,
    deps(time),
  );
  expect(result.stopped).toBeUndefined();
  server.sent.splice(0);
}

async function openOn(
  engine: DatabaseEngine,
  time: FakeTime,
  workerId: string,
  url = TURSO,
): Promise<OpenConnector> {
  const connector = await engine.open(target(), url, { ...deps(time), workerId });
  connectors.push(connector);
  return connector;
}

/** `facetdb worker`'s use of `watch`: every announcement written down, with its time. */
class Watching {
  readonly announced: { readonly at: number; readonly keys: readonly RecordKey[] }[] = [];
  error: unknown;
  ended = false;

  constructor(connector: OpenConnector, time: FakeTime) {
    void (async () => {
      try {
        for await (const keys of connector.watch()) {
          this.announced.push({ at: time.now(), keys });
        }
      } catch (error) {
        this.error = error;
      } finally {
        this.ended = true;
      }
    })();
  }
}

/** Starts watching and lets the first pass run. */
async function watching(connector: OpenConnector, time: FakeTime): Promise<Watching> {
  const watch = new Watching(connector, time);
  await drain();
  return watch;
}

async function refusalOf(work: Promise<unknown>): Promise<EngineRefusal> {
  const error = await work.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  if (!(error instanceof EngineRefusal)) {
    throw new Error(`expected a refusal, got ${String(error)}`);
  }
  return error;
}

/** The first pass's refusal of a second worker, in the words every earlier pass used. */
function oneWorkerWords(holder: string, renewed: number): string {
  return `SQLite allows one worker, and worker ${holder} holds the lock on tickets in ${WHERE}: it last renewed it at ${iso(renewed)}, and the lock frees at ${iso(renewed + LOCK_FRESH_MS)} unless it is renewed before then (a running worker renews it every 30 seconds)`;
}

describe("an idle worker on a libSQL server", () => {
  it("@timing for ten idle minutes sends one transaction at the start, a read of the queue every 5 seconds outside any, an update of facetdb_table_owners every 30 seconds, and no other write", async () => {
    const time = new FakeTime(START);
    const server = serverAt(time);
    await install(server, time);
    const connector = await openOn(workerEngine(server, time, "w1"), time, "w1");
    server.sent.splice(0);
    const watch = await watching(connector, time);
    await time.advance(10 * MINUTE);

    // The first pass: the lock taken and the queue read in one write transaction, at the start.
    expect(server.sent.filter((one) => one.call === "begin")).toEqual([
      { at: START, by: "w1", call: "begin", sql: "begin immediate", inTransaction: true },
    ]);
    const commit = server.sent.findIndex((one) => one.call === "commit");
    const first = server.sent.slice(0, commit + 1);
    expect(first.every((one) => one.at === START && one.inTransaction)).toBe(true);
    expect(first.filter((one) => one.sql !== undefined && WRITE.test(one.sql))).toHaveLength(1);
    expect(first.at(-2)?.sql).toMatch(WAITING);

    // After it: no queue read inside begin immediate, nor anything else.
    const after = server.sent.slice(commit + 1);
    expect(after.filter((one) => one.inTransaction || one.call !== "execute")).toEqual([]);
    expect(after.filter((one) => WAITING.test(one.sql ?? "")).map((one) => one.at)).toEqual(
      every(LIBSQL_POLL_MS, START, START + 10 * MINUTE),
    );
    expect(after.filter((one) => BEAT.test(one.sql ?? "")).map((one) => one.at)).toEqual(
      every(LOCK_HEARTBEAT_MS, START, START + 10 * MINUTE),
    );
    expect(
      after.filter((one) => !WAITING.test(one.sql ?? "") && !BEAT.test(one.sql ?? "")),
    ).toEqual([]);
    expect(time.sleeps.every((ms) => ms === LIBSQL_POLL_MS)).toBe(true);
    expect(server.lock()).toEqual({ worker_id: "w1", heartbeat_at: iso(START + 10 * MINUTE) });
    expect(watch.announced).toEqual([]);
    expect(watch.error).toBeUndefined();
  });

  it("@timing the worker's own loop, its 2-second claims included, writes nothing but the beat while idle, and a key queued meanwhile is claimed, answered and written in transactions of its own", async () => {
    const time = new FakeTime(START);
    const server = serverAt(time);
    await install(server, time);
    const connector = await openOn(workerEngine(server, time, "w1"), time, "w1");
    const provider: ModelProvider = {
      ask: () =>
        Promise.resolve({
          model: "jev-1.14.0",
          answers: { is_scam: { type: "noul", probability: 0.02 } },
          usage: { inputTokens: 40, outputTokens: 1 },
        }),
    };
    const unlimited: SpendingGate = {
      allowsWork: () => Promise.resolve(true),
      admit: () => Promise.resolve("unlimited"),
      settle: () => Promise.resolve(),
      record: () => Promise.resolve(),
      finish: () => Promise.resolve(),
    };
    const worker = createWorker({
      connector,
      provider,
      log: new FakeDecisionLog(),
      reviews: reviewsOf(new FakeReviewQueue(), "tickets"),
      actions: [],
      clock: time,
      limits: DEFAULT_WORKER_LIMITS,
      questionSet: target().questionSet,
      version: 1,
      heldModel: freshHeldModel(),
      spending: unlimited,
    });
    server.sent.splice(0);
    const stop = new AbortController();
    const running = worker.run(stop.signal);
    try {
      await drain();
      await time.advance(10 * MINUTE);

      // The lock is taken at the start only: by the first poll, and by the first claim, which runs
      // before that poll's transaction has told the connector it holds the lock.
      expect(server.sent.filter((one) => one.call === "begin").map((one) => one.at)).toEqual([
        START,
        START,
      ]);
      const idle = server.sent.filter((one) => one.at > START);
      expect(idle.filter((one) => one.inTransaction || one.call !== "execute")).toEqual([]);
      expect(idle.filter((one) => WRITE.test(one.sql ?? "")).map((one) => one.at)).toEqual(
        every(LOCK_HEARTBEAT_MS, START, START + 10 * MINUTE),
      );
      expect(idle.filter((one) => BEAT.test(one.sql ?? ""))).toHaveLength(20);
      // Reads: the watch's every 5 seconds, the worker's claim every 2 seconds.
      expect(idle.filter((one) => WAITING.test(one.sql ?? "")).map((one) => one.at)).toEqual(
        every(LIBSQL_POLL_MS, START, START + 10 * MINUTE),
      );
      expect(idle.filter((one) => IDLE_CHECK.test(one.sql ?? "")).map((one) => one.at)).toEqual(
        every(DEFAULT_POLL_INTERVAL_MS, START, START + 10 * MINUTE),
      );

      // A ticket arrives: the next claim takes it in a transaction, the decision is written in one.
      const busy = server.sent.length;
      await time.advanceTo(START + 10 * MINUTE + 1);
      server.edit("t1", "Refund my order");
      await time.advance(LIBSQL_POLL_MS);
      expect(server.jobs()).toEqual([]);
      const answeredAt = START + 10 * MINUTE + DEFAULT_POLL_INTERVAL_MS;
      expect(
        server.app
          .prepare(
            "select is_scam, facetdb_status, facetdb_updated_at from tickets where id = 't1'",
          )
          .get(),
      ).toEqual({ is_scam: 0, facetdb_status: "done", facetdb_updated_at: iso(answeredAt) });
      // The claim's and the write's.
      expect(
        server.sent
          .slice(busy)
          .filter((one) => one.call === "begin")
          .map((one) => one.at),
      ).toEqual([answeredAt, answeredAt]);

      // Idle again: ten more minutes, no transaction, the beat the only write.
      const quiet = server.sent.length;
      await time.advance(10 * MINUTE);
      const again = server.sent.slice(quiet);
      expect(again.filter((one) => one.inTransaction || one.call !== "execute")).toEqual([]);
      expect(again.filter((one) => WRITE.test(one.sql ?? "")).map((one) => one.at)).toEqual(
        again.filter((one) => BEAT.test(one.sql ?? "")).map((one) => one.at),
      );
      expect(again.filter((one) => BEAT.test(one.sql ?? ""))).toHaveLength(20);
    } finally {
      stop.abort();
      await running;
    }
  });

  it("@timing a key queued while idle is announced within 5 seconds on a server, within 1 second on a file", async () => {
    const time = new FakeTime(START);
    const server = serverAt(time);
    await install(server, time);
    const connector = await openOn(workerEngine(server, time, "w1"), time, "w1");
    const watch = await watching(connector, time);
    // Queued just after a poll, the worst case: the next poll announces it.
    await time.advanceTo(START + LIBSQL_POLL_MS + 1);
    server.edit("t1", "Refund my order");
    await time.advance(LIBSQL_POLL_MS);
    expect(watch.announced).toEqual([{ at: START + 2 * LIBSQL_POLL_MS, keys: ["t1"] }]);
    expect(START + 2 * LIBSQL_POLL_MS - (START + LIBSQL_POLL_MS + 1)).toBeLessThanOrEqual(5_000);

    // A SQLite file: the same connector at the file's poll.
    const fileTime = new FakeTime(START);
    const file = serverAt(fileTime);
    const fileEngine = createSqliteEngine({
      open: (path) => nodeSqliteClient(new DatabaseSync(path)),
      repeat: fileTime.repeat,
    });
    const fileTarget = { ...target(), urlVariable: "TICKETS_DB" };
    const plan = planned(await fileEngine.planInstall(fileTarget, file.file.path, deps(fileTime)));
    expect((await fileEngine.run(fileTarget, plan, file.file.path, deps(fileTime))).stopped).toBe(
      undefined,
    );
    const onFile = await fileEngine.open(fileTarget, file.file.path, {
      ...deps(fileTime),
      workerId: "w1",
    });
    connectors.push(onFile);
    const fileWatch = await watching(onFile, fileTime);
    await fileTime.advanceTo(START + POLL_MS + 1);
    file.edit("t1", "Refund my order");
    await fileTime.advance(POLL_MS);
    expect(fileWatch.announced).toEqual([{ at: START + 2 * POLL_MS, keys: ["t1"] }]);
    expect(fileTime.sleeps.every((ms) => ms === POLL_MS)).toBe(true);
  });
});

describe("the poll by what the engine is", () => {
  it("@timing every URL the libSQL engine accepts names a server, polled every 5 seconds; a form it cannot reach is refused before any client opens", async () => {
    const forms = [
      TURSO,
      "https://tickets-acme.turso.io",
      "libsql://127.0.0.1:8080?tls=0",
      "http://127.0.0.1:8080",
      "http://localhost:8080",
      "https://sqld.libsql.example.com:8443",
    ];
    for (const url of forms) {
      const time = new FakeTime(START);
      const server = serverAt(time);
      await install(server, time);
      const connector = await openOn(workerEngine(server, time, "w1"), time, "w1", url);
      await watching(connector, time);
      await time.advance(3 * LIBSQL_POLL_MS);
      expect([url, time.sleeps]).toEqual([
        url,
        [LIBSQL_POLL_MS, LIBSQL_POLL_MS, LIBSQL_POLL_MS, LIBSQL_POLL_MS],
      ]);
      // Reads only after the first pass, on every form.
      expect(server.sent.filter((one) => one.call === "begin")).toHaveLength(1);
      await connector.close();
    }

    // The engine speaks HTTP to a server and nothing else: a WebSocket URL, a local file and an
    // embedded replica's file: URL are refused, never polled at a guessed interval.
    const time = new FakeTime(START);
    const server = serverAt(time);
    let opened = 0;
    const engine = createLibsqlEngine({
      env: ENV,
      open: (config) => {
        opened += 1;
        return server.open("w1")(config);
      },
      repeat: time.repeat,
    });
    for (const url of [
      "ws://127.0.0.1:8080",
      "wss://tickets-acme.turso.io",
      "file:///var/lib/app.db",
      "file:replica.db",
    ]) {
      const refused = await refusalOf(
        engine.open(target(), url, { ...deps(time), workerId: "w1" }),
      );
      expect([url, refused.refusal.code]).toEqual([url, "libsql-url"]);
    }
    expect(opened).toBe(0);
  });

  it("@timing every form the SQLite engine accepts names a file, polled every second, with reads only after the first pass", async () => {
    const time = new FakeTime(START);
    const server = serverAt(time);
    const sent: { readonly at: number; readonly call: string; readonly sql?: string }[] = [];
    /** node:sqlite's client, each call and transaction boundary written down. */
    const recorded = (path: string): SqliteClient => {
      const inner = nodeSqliteClient(new DatabaseSync(path));
      const statements = (on: SqliteStatements, call: string): SqliteStatements => ({
        run: (sql, params) => {
          sent.push({ at: time.now(), call, sql });
          return on.run(sql, params);
        },
        all: (sql, params) => {
          sent.push({ at: time.now(), call, sql });
          return on.all(sql, params);
        },
        exec: (sql) => {
          sent.push({ at: time.now(), call, sql });
          return on.exec(sql);
        },
      });
      return {
        ...statements(inner, "outside"),
        transaction: (work) =>
          inner.transaction(async (tx) => {
            sent.push({ at: time.now(), call: "begin" });
            const result = await work(statements(tx, "inside"));
            sent.push({ at: time.now(), call: "commit" });
            return result;
          }),
        close: () => inner.close(),
      };
    };
    const engine = createSqliteEngine({ open: recorded, repeat: time.repeat });
    const fileTarget = { ...target(), urlVariable: "TICKETS_DB" };
    const path = server.file.path;
    const plan = planned(await engine.planInstall(fileTarget, path, deps(time)));
    expect((await engine.run(fileTarget, plan, path, deps(time))).stopped).toBeUndefined();
    for (const url of [`sqlite://${path}`, `file://${path}`, path]) {
      sent.splice(0);
      time.sleeps.splice(0);
      const connector = await engine.open(fileTarget, url, { ...deps(time), workerId: "w1" });
      connectors.push(connector);
      await watching(connector, time);
      const from = time.now();
      await time.advance(LOCK_HEARTBEAT_MS);
      expect([url, time.sleeps.every((ms) => ms === POLL_MS), time.sleeps.length]).toEqual([
        url,
        true,
        31,
      ]);
      expect(sent.filter((one) => one.call === "begin").map((one) => one.at)).toEqual([from]);
      const after = sent.slice(sent.findIndex((one) => one.call === "commit") + 1);
      expect(after.filter((one) => one.call !== "outside")).toEqual([]);
      expect(after.filter((one) => WAITING.test(one.sql?.replace(/\s+/g, " ") ?? ""))).toHaveLength(
        30,
      );
      expect(after.filter((one) => WRITE.test(one.sql ?? "")).map((one) => one.at)).toEqual([
        from + LOCK_HEARTBEAT_MS,
      ]);
      await connector.close();
    }
  });
});

describe("two workers on one table, the poll outside the lock", () => {
  /** Two worker processes on one server, the first holding the lock, the second refused. */
  async function twoWorkers() {
    const time = new FakeTime(START);
    const server = serverAt(time);
    await install(server, time);
    const a = await openOn(workerEngine(server, time, "A"), time, "A");
    const watchA = await watching(a, time);
    expect(server.lock()).toEqual({ worker_id: "A", heartbeat_at: iso(START) });
    const b = await openOn(workerEngine(server, time, "B"), time, "B");
    // The first pass refuses while another's lock is fresh, in the words it always had.
    const watchB = await watching(b, time);
    expect(watchB.ended).toBe(true);
    expect(watchB.error).toBeInstanceOf(EngineRefusal);
    expect((watchB.error as EngineRefusal).message).toBe(oneWorkerWords("A", START));
    expect((await refusalOf(b.claim(20))).message).toBe(oneWorkerWords("A", START));
    // A stops renewing: its heartbeat's update fails from now on (a file the application holds
    // busy, a write the server does not answer); its reads go on.
    server.failing = (by, sql) =>
      by === "A" && BEAT.test(sql) ? new Error("SQLITE_BUSY: database is locked") : undefined;
    return { time, server, a, b, watchA };
  }

  it("@timing A reads the queue with no lock, B takes the stale lock over, A claims: A is refused, B holds the key alone, and A's watch stops on its next pass", async () => {
    const { time, server, a, b, watchA } = await twoWorkers();
    await time.advanceTo(START + LOCK_FRESH_MS - 1);
    server.edit("t1", "Refund my order");
    // A's poll at 2 minutes reads the queue outside any transaction and announces t1.
    const before = server.sent.length;
    await time.advanceTo(START + LOCK_FRESH_MS);
    expect(watchA.announced).toEqual([{ at: START + LOCK_FRESH_MS, keys: ["t1"] }]);
    const read = server.sentBy("A", before).filter((one) => WAITING.test(one.sql ?? ""));
    expect(read).toEqual([
      expect.objectContaining({ at: START + LOCK_FRESH_MS, inTransaction: false }),
    ]);

    // B: A's lock went 2 minutes without a renewal, so B's claim takes it over, and the key.
    expect(await b.claim(20)).toEqual(["t1"]);
    expect(server.lock()).toEqual({ worker_id: "B", heartbeat_at: iso(START + LOCK_FRESH_MS) });

    // A claims what it announced: its read sees the lock is B's, the transaction refuses.
    const refused = await refusalOf(a.claim(20));
    expect(refused.message).toBe(oneWorkerWords("B", START + LOCK_FRESH_MS));
    expect(server.jobs()).toEqual([{ record_key: "t1", claimed_by: "B" }]);
    expect(
      server.sentBy("A", before).filter((one) => /^update "facetdb_jobs"/.test(one.sql ?? "")),
    ).toEqual([]);

    // A's watch goes through the transaction again on its next poll, is refused, and stops.
    await time.advance(LIBSQL_POLL_MS);
    expect(watchA.ended).toBe(true);
    expect((watchA.error as EngineRefusal).message).toBe(
      oneWorkerWords("B", START + LOCK_FRESH_MS),
    );
    expect(server.jobs()).toEqual([{ record_key: "t1", claimed_by: "B" }]);
  });

  it("@timing A reads the queue with no lock and claims before B starts: A's claim renews its stale lock, and B is refused", async () => {
    const { time, server, a, b, watchA } = await twoWorkers();
    await time.advanceTo(START + LOCK_FRESH_MS - 1);
    server.edit("t1", "Refund my order");
    await time.advanceTo(START + LOCK_FRESH_MS);
    expect(watchA.announced).toEqual([{ at: START + LOCK_FRESH_MS, keys: ["t1"] }]);

    // Whichever claim's transaction runs first holds the lock: here A's, renewing it.
    expect(await a.claim(20)).toEqual(["t1"]);
    expect(server.lock()).toEqual({ worker_id: "A", heartbeat_at: iso(START + LOCK_FRESH_MS) });
    expect((await refusalOf(b.claim(20))).message).toBe(oneWorkerWords("A", START + LOCK_FRESH_MS));
    expect(server.jobs()).toEqual([{ record_key: "t1", claimed_by: "A" }]);
  });

  it("@timing a key A claimed before losing the lock stays A's alone for its lease: B never claims it, A's hash-guarded write lands, and A's next claim is refused", async () => {
    const { time, server, a, b } = await twoWorkers();
    server.edit("t1", "Refund my order");
    server.edit("t2", "Card declined");
    expect(await a.claim(20)).toEqual(["t1", "t2"]);
    const sent = (await a.read(["t1"])).rows[0]?.hash ?? "";
    // A's pass waits on the model; its beats fail; 2 minutes on, B takes the lock over.
    await time.advanceTo(START + LOCK_FRESH_MS);
    server.edit("t3", "Bug on save");
    expect(await b.claim(20)).toEqual(["t3"]);
    expect(server.jobs()).toEqual([
      { record_key: "t1", claimed_by: "A" },
      { record_key: "t2", claimed_by: "A" },
      { record_key: "t3", claimed_by: "B" },
    ]);
    // The lock guards claims; a decision is guarded by its state hash, and the job by its claim.
    const decided = {
      decisions: {
        is_scam: { kind: "decided" as const, value: false, probabilityOrConfidence: 0.98 },
      },
      status: "done" as const,
    };
    expect(await a.write("t1", decided, sent)).toEqual({ written: true });
    await a.ack(["t1"]);
    expect((await refusalOf(a.claim(20))).message).toBe(oneWorkerWords("B", START + LOCK_FRESH_MS));
    // B's acks never touch A's claim, and B claims t2, which A never acked, only once A's
    // 15-minute lease on it has run out.
    await b.ack(["t2", "t3"]);
    expect(server.jobs()).toEqual([{ record_key: "t2", claimed_by: "A" }]);
    await time.advanceTo(START + CLAIM_LEASE_MS);
    expect(await b.claim(20)).toEqual([]);
    await time.advance(1);
    expect(await b.claim(20)).toEqual(["t2"]);
    expect(server.jobs()).toEqual([{ record_key: "t2", claimed_by: "B" }]);
  });

  it("@timing a worker idle on one table is refused at its next claim once another worker holds another table of the database: one worker per database, as before", async () => {
    const { time, server, a } = await twoWorkers();
    server.app.exec("create table offers (id text primary key, subject text)");
    const offers = { ...target(), source: "offers", table: "offers" };
    await install(server, time, offers);
    // A's lock on tickets goes stale; B, started on offers, takes the database's one worker slot.
    await time.advanceTo(START + LOCK_FRESH_MS);
    const onOffers = await workerEngine(server, time, "B").open(offers, TURSO, {
      ...deps(time),
      workerId: "B",
    });
    connectors.push(onOffers);
    expect(await onOffers.claim(20)).toEqual([]);
    // A's beats land again: tickets' row is still A's, so A's lock is fresh once more, and A, idle
    // with nothing waiting, still claims through the transaction, which refuses it.
    server.failing = () => undefined;
    await time.advanceTo(START + 5 * LOCK_HEARTBEAT_MS);
    expect(server.lock()).toEqual({
      worker_id: "A",
      heartbeat_at: iso(START + 5 * LOCK_HEARTBEAT_MS),
    });
    const refused = await refusalOf(a.claim(20));
    expect(refused.message).toContain("worker B holds the lock on offers");
  });

  it("@timing once A's beat lands again and finds the lock B's, the beat stops for good and A's next poll is refused", async () => {
    const { time, server, watchA, b } = await twoWorkers();
    await time.advanceTo(START + LOCK_FRESH_MS);
    expect(await b.claim(20)).toEqual([]);
    // A's writes are answered again; its next beat changes nothing, as the row is B's.
    server.failing = () => undefined;
    const running = time.running;
    await time.advanceTo(START + 5 * LOCK_HEARTBEAT_MS);
    expect(time.running).toBe(running - 1);
    expect(server.lock()?.["worker_id"]).toBe("B");
    await time.advance(LIBSQL_POLL_MS);
    expect(watchA.ended).toBe(true);
    expect((watchA.error as EngineRefusal).refusal.code).toBe("one-worker");
  });
});

describe("the beat while idle", () => {
  async function idle() {
    const time = new FakeTime(START);
    const server = serverAt(time);
    await install(server, time);
    const connector = await openOn(workerEngine(server, time, "w1"), time, "w1");
    const watch = await watching(connector, time);
    return { time, server, connector, watch };
  }

  it("@timing a beat that fails once (the server away, SQLITE_BUSY) changes nothing: the next beat renews, and the polls read on", async () => {
    const { time, server, watch } = await idle();
    let failures = 1;
    server.failing = (_by, sql) => {
      if (BEAT.test(sql) && failures > 0) {
        failures -= 1;
        return new Error("SQLITE_BUSY: database is locked");
      }
      return undefined;
    };
    await time.advanceTo(START + LOCK_HEARTBEAT_MS);
    expect(server.lock()).toEqual({ worker_id: "w1", heartbeat_at: iso(START) });
    await time.advanceTo(START + 2 * LOCK_HEARTBEAT_MS);
    expect(server.lock()).toEqual({
      worker_id: "w1",
      heartbeat_at: iso(START + 2 * LOCK_HEARTBEAT_MS),
    });
    expect(server.sent.filter((one) => one.call === "begin")).toHaveLength(1);
    expect(watch.error).toBeUndefined();
  });

  it("@timing beats failing past the 2-minute lease with no other worker: the lock is stale but still this worker's, the next beat renews it, and a claim with work goes on", async () => {
    const { time, server, connector, watch } = await idle();
    server.failing = (_by, sql) =>
      BEAT.test(sql) && time.now() <= START + 5 * LOCK_HEARTBEAT_MS
        ? new Error("fetch failed")
        : undefined;
    await time.advanceTo(START + 5 * LOCK_HEARTBEAT_MS);
    expect(server.lock()).toEqual({ worker_id: "w1", heartbeat_at: iso(START) });
    await time.advanceTo(START + 6 * LOCK_HEARTBEAT_MS);
    expect(server.lock()).toEqual({
      worker_id: "w1",
      heartbeat_at: iso(START + 6 * LOCK_HEARTBEAT_MS),
    });
    server.edit("t1", "Refund my order");
    expect(await connector.claim(20)).toEqual(["t1"]);
    expect(watch.error).toBeUndefined();
  });

  it("@timing close stops the beat and the poll: no timer left, nothing sent after the lock is let go", async () => {
    const { time, server, connector, watch } = await idle();
    await time.advance(LOCK_HEARTBEAT_MS);
    expect(time.running).toBe(1);
    expect(time.pending).toBe(1);
    await connector.close();
    await drain();
    expect(time.running).toBe(0);
    expect(time.pending).toBe(0);
    expect(watch.ended).toBe(true);
    expect(server.lock()).toEqual({ worker_id: null, heartbeat_at: null });
    const closed = server.sent.length;
    await time.advance(10 * MINUTE);
    expect(server.sent.length).toBe(closed);
  });
});
