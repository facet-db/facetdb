import type { EngineDeps, EnginePlan, EngineTarget, PlanLock, PlanLocks } from "@facetdb/core";
import { FakeClock } from "@facetdb/core/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nodeSqliteClient, type SqliteClient } from "../connector/index.ts";
import { createSqliteEngine } from "../engine/index.ts";
import { createLibsqlEngine, type LibsqlConfig } from "../libsql/index.ts";
import { type TemporaryDatabase, temporaryDatabase } from "../testing/index.ts";
import { type SqliteQuery, sqliteQuery } from "./catalog.ts";
import { execute, LISTINGS, planned, target, withCategory } from "./listings-world.ts";
import { planLocks } from "./locks.ts";
import { NOTHING } from "./plan.ts";
import { BUSY_TIMEOUT_MS } from "./run.ts";

/**
 * What `facetdb migrate` is told a SQLite or libSQL plan locks: the whole script runs in one `begin
 * immediate`, so the database's writes wait until it commits; reads go on only in WAL mode, read
 * while planning. A file's step waits at most `BUSY_TIMEOUT_MS`; an install that first puts the
 * file in WAL mode may keep that switch when it stops. On a libSQL server, the most round trips the
 * run makes. A prune rewrites its table once per dropped column; its rows are what `analyze` left
 * in `sqlite_stat1`, else at most the span of the rowids (two index reads), else not known; never a
 * count. A plan with nothing to run locks nothing. The file's lines through the SQLite engine, the
 * server's through a recording libSQL client over a node:sqlite file.
 */

const deps: EngineDeps = {
  clock: new FakeClock(Date.parse("2026-11-04T09:00:00.000Z")),
  allowInsecure: false,
  storeShared: false,
};

const TOKEN = "eyJhbGciOiJFZERTQSJ9.c2VjcmV0LXRva2Vu.planted-token";
const HOST = "listings-acme.turso.io";
/** A server's URL with a user and a password in it, which the words must never name. */
const SERVER = `libsql://planted-user:planted-password@${HOST}`;
const ENV = { LISTINGS_URL_AUTH_TOKEN: TOKEN };

/** A full count reads every row, and Turso bills by the row. */
const COUNT = /count\s*\(/i;

/** The span read: the lowest and the highest rowid, each in a subquery of its own. */
const SPAN = (rowid: string, table: string) =>
  `select cast((select min(${rowid}) from "${table}") as text) as "low", cast((select max(${rowid}) from "${table}") as text) as "high"`;

let file: TemporaryDatabase;

beforeEach(() => {
  file = temporaryDatabase();
});

afterEach(() => {
  file.remove();
});

function locksOf(plan: EnginePlan): PlanLocks {
  if (plan.locks === undefined) {
    throw new Error("the plan lists no locks");
  }
  return plan.locks;
}

/** A list's locks; a list that could not be made fails the test with its words. */
function listedOf(locks: PlanLocks): readonly PlanLock[] {
  if ("unlisted" in locks) {
    throw new Error(`the list could not be made: ${locks.unlisted}`);
  }
  return locks.listed;
}

const listed = (plan: EnginePlan) => listedOf(locksOf(plan));

/** The listings source as `facetdb migrate` hands it, read from its own variable. */
const source = (changes: Partial<EngineTarget> = {}) =>
  target({ urlVariable: "LISTINGS_URL", ...changes });

/** Rows into the application's table, as the application writes them. */
function insert(ids: readonly (number | bigint)[], table = "listings"): void {
  for (const id of ids) {
    execute(file, `insert into ${table} (id) values (${id})`);
  }
}

/** A prune-shaped plan that drops `columns` of `table`. */
function dropping(table: string, columns: readonly string[] = ["x"]): EnginePlan {
  return {
    ...NOTHING,
    statements: columns.map((column) => ({
      database: "source" as const,
      purpose: "columns" as const,
      text: `alter table "${table}" drop column "${column}"`,
    })),
    removes: columns.map((name) => ({ kind: "column" as const, name, of: table, scope: "source" })),
  };
}

/** node:sqlite's reads on the test's file, every statement written down. */
function recording(): { readonly query: SqliteQuery; readonly sent: string[] } {
  const db = file.open();
  const inner = sqliteQuery(db);
  const sent: string[] = [];
  return {
    sent,
    query: (sql, params) => {
      sent.push(sql);
      return inner(sql, params);
    },
  };
}

/** The rewrite entry `planLocks` makes for one dropped column of `table`. */
async function rewriteOf(table: string, query?: SqliteQuery): Promise<PlanLock | undefined> {
  const locks = await planLocks(
    dropping(table),
    "prune",
    "the file app.db",
    query ?? recording().query,
    false,
  );
  return listedOf(locks)[1];
}

describe("a SQLite file", () => {
  const engine = createSqliteEngine();

  it("install on a file not yet in WAL: writes wait, reads go on (the install switches first), 5 s, and a stop may keep the switch", async () => {
    execute(file, LISTINGS);
    const plan = planned(await engine.planInstall(source(), file.path, deps));
    expect(plan.locks).toEqual({
      listed: [
        {
          step: "install",
          table: `the file ${file.path}`,
          mode: "no writes",
          rows: "none",
          database: {
            waitMs: BUSY_TIMEOUT_MS,
            readsGoOn: true,
            stopKeeps: "the file's switch to WAL",
          },
        },
      ],
    });
    expect(BUSY_TIMEOUT_MS).toBe(5_000);
    // Once in WAL mode, a stop keeps nothing.
    await engine.run(source(), plan, file.path, deps);
    const again = planned(await engine.planInstall(source(), file.path, deps));
    expect(listed(again)[0]?.database).toEqual({ waitMs: BUSY_TIMEOUT_MS, readsGoOn: true });
  });

  it("prune: reads go on in WAL mode and may wait too outside it; three dropped columns rewrite the table three times", async () => {
    execute(file, LISTINGS);
    const wide = source({ questionSet: withCategory });
    await engine.run(
      wide,
      planned(await engine.planInstall(wide, file.path, deps)),
      file.path,
      deps,
    );
    // Rows 1 to 3, the second deleted: the span gives at most 3.
    insert([1, 2, 3]);
    execute(file, "delete from listings where id = 2");
    const prune = planned(await engine.planPrune(source(), file.path, deps));
    expect(prune.statements).toHaveLength(3);
    const whole = {
      step: "prune",
      table: `the file ${file.path}`,
      mode: "no writes",
      rows: "none",
      database: { waitMs: BUSY_TIMEOUT_MS, readsGoOn: true },
    };
    expect(prune.locks).toEqual({
      listed: [
        whole,
        {
          step: "prune",
          table: "listings",
          mode: "no writes",
          rows: 3,
          ceiling: true,
          rewrites: 3,
        },
      ],
    });
    // The application put the file back in rollback-journal mode: a prune switches nothing first.
    execute(file, "pragma journal_mode = delete");
    const outside = planned(await engine.planPrune(source(), file.path, deps));
    expect(listed(outside)[0]?.database).toEqual({ waitMs: BUSY_TIMEOUT_MS, readsGoOn: false });
  });

  it("an empty table: no rows, never null", async () => {
    execute(file, "create table plain (id integer primary key, x text)");
    expect(await rewriteOf("plain")).toEqual({
      step: "prune",
      table: "plain",
      mode: "no writes",
      rows: 0,
    });
  });

  it("a WITHOUT ROWID table: its size from sqlite_stat1, else not known", async () => {
    execute(
      file,
      "create table listings (id text primary key, title text, description text) without rowid",
    );
    for (const id of ["a", "b", "c", "d"]) {
      execute(file, `insert into listings (id, title) values ('${id}', 'bike')`);
    }
    // No sqlite_stat1 at all.
    expect(await rewriteOf("listings")).toEqual({
      step: "prune",
      table: "listings",
      mode: "no writes",
      rows: "unknown",
    });
    // sqlite_stat1 there, with no row for this table.
    execute(
      file,
      "create table other (id integer primary key, n text); create index other_n on other (n); insert into other values (1, 'x'); analyze other",
    );
    expect(await rewriteOf("listings")).toMatchObject({ rows: "unknown" });
    // Analyzed: the rows analyze counted, an estimate, not a ceiling.
    execute(file, "analyze listings");
    expect(await rewriteOf("listings")).toEqual({
      step: "prune",
      table: "listings",
      mode: "no writes",
      rows: 4,
    });
  });

  it("a plan with nothing to run lists no lock", async () => {
    execute(file, LISTINGS);
    // Not installed yet: the prune has nothing to do.
    const prune = planned(await engine.planPrune(source(), file.path, deps));
    expect(prune.statements).toEqual([]);
    expect(prune.locks).toEqual({ listed: [] });
    const query = async () => {
      throw new Error("an empty plan reads nothing");
    };
    expect(await planLocks(NOTHING, "install", "the file app.db", query, true)).toEqual({
      listed: [],
    });
  });
});

describe("the reads behind a row figure", () => {
  it("prefers what analyze counted; else at most the span of the rowids, two index reads, never a count", async () => {
    execute(file, "create table plain (id integer primary key, x text)");
    // Ids as a clock gives them: three rows near 1.7e12. The highest id alone would say 1.7 trillion.
    const now = 1_700_000_000_000;
    insert([now, now + 1, now + 2], "plain");
    const { query, sent } = recording();
    expect(await rewriteOf("plain", query)).toMatchObject({ rows: 3, ceiling: true });
    expect(sent).toContain(SPAN("rowid", "plain"));
    execute(file, "create index plain_x on plain (x); analyze plain");
    expect(await rewriteOf("plain", query)).toEqual({
      step: "prune",
      table: "plain",
      mode: "no writes",
      rows: 3,
    });
    expect(sent.filter((sql) => COUNT.test(sql))).toEqual([]);
  });

  it("sparse ids: the span, said as a ceiling", async () => {
    execute(file, "create table plain (id integer primary key, x text)");
    insert([10, 20, 1_000], "plain");
    expect(await rewriteOf("plain")).toMatchObject({ rows: 991, ceiling: true });
  });

  it("negative ids, and a rowid past 2^53: not known, and planning does not throw", async () => {
    execute(file, "create table negative (id integer primary key, x text)");
    insert([-5, 3], "negative");
    execute(file, "create table huge (id integer primary key, x text)");
    insert([1n, 2n ** 62n], "huge");
    // Every read answers: "not known" comes from the figures, not from a read that threw.
    const { query: inner, sent } = recording();
    const failed: unknown[] = [];
    const watched: SqliteQuery = (sql, params) =>
      inner(sql, params).catch((error: unknown) => {
        failed.push(error);
        throw error;
      });
    expect(await rewriteOf("negative", watched)).toMatchObject({ rows: "unknown" });
    expect(await rewriteOf("huge", watched)).toMatchObject({ rows: "unknown" });
    expect(sent).toContain(SPAN("rowid", "huge"));
    expect(failed).toEqual([]);
  });

  it("takes another name of the rowid when a column has its name", async () => {
    execute(file, "create table shadowed (id text primary key, rowid text, x text)");
    execute(file, "insert into shadowed (id, rowid) values ('a', 'z')");
    const { query, sent } = recording();
    expect(await rewriteOf("shadowed", query)).toMatchObject({ rows: 1, ceiling: true });
    expect(sent).toContain(SPAN("_rowid_", "shadowed"));
  });

  it("a table's read that fails makes its size not known; the database's line stays, and nothing is unlisted", async () => {
    execute(file, "create table plain (id integer primary key, x text)");
    execute(file, "insert into plain (id) values (424242)");
    const { query: inner } = recording();
    const failing: SqliteQuery = (sql, params) =>
      sql.includes("min(")
        ? Promise.reject(new Error('SQLite returned {"low":"424242"}, where low should be text'))
        : inner(sql, params);
    const locks = await planLocks(
      dropping("plain", ["x", "y"]),
      "prune",
      "the file app.db",
      failing,
      false,
    );
    expect(locks).toEqual({
      listed: [
        {
          step: "prune",
          table: "the file app.db",
          mode: "no writes",
          rows: "none",
          database: { waitMs: BUSY_TIMEOUT_MS, readsGoOn: false },
        },
        { step: "prune", table: "plain", mode: "no writes", rows: "unknown", rewrites: 2 },
      ],
    });
    expect(JSON.stringify(locks)).not.toContain("424242");
  });
});

/** One call the recording client was asked to make. */
type Call = {
  readonly call: "open" | "sql" | "begin" | "commit" | "rollback";
  readonly sql?: string;
};

/** A recording libSQL opener over the test's file: every open, its config, and every call. */
function recorder() {
  const configs: LibsqlConfig[] = [];
  const calls: Call[] = [];
  const clients: SqliteClient[] = [];
  const open = (config: LibsqlConfig): SqliteClient => {
    configs.push(config);
    calls.push({ call: "open" });
    const inner = nodeSqliteClient(file.open());
    clients.push(inner);
    const recorded = (on: Pick<SqliteClient, "run" | "all" | "exec">) => ({
      run: (sql: string, params?: Parameters<SqliteClient["run"]>[1]) => {
        calls.push({ call: "sql", sql });
        return on.run(sql, params);
      },
      all: (sql: string, params?: Parameters<SqliteClient["all"]>[1]) => {
        calls.push({ call: "sql", sql });
        return on.all(sql, params);
      },
      exec: (sql: string) => {
        calls.push({ call: "sql", sql });
        return on.exec(sql);
      },
    });
    return {
      ...recorded(inner),
      transaction: (work) =>
        inner.transaction(async (tx) => {
          calls.push({ call: "begin" });
          try {
            const result = await work(recorded(tx));
            calls.push({ call: "commit" });
            return result;
          } catch (error) {
            calls.push({ call: "rollback" });
            throw error;
          }
        }),
      close: () => inner.close(),
    };
  };
  /** The statements sent between the transaction's begin and its commit. */
  const inTransaction = (): readonly string[] => {
    const begin = calls.findIndex((one) => one.call === "begin");
    const commit = calls.findIndex((one) => one.call === "commit");
    return calls
      .slice(begin + 1, commit)
      .flatMap((one) => (one.sql === undefined ? [] : [one.sql]));
  };
  const close = async () => {
    for (const client of clients) {
      await client.close();
    }
  };
  return { open, configs, calls, inTransaction, close };
}

describe("a libSQL server", () => {
  it("names the database by its host, no wait of its own, and the round trips the run makes, on a first install and a current one", async () => {
    execute(file, LISTINGS);
    // The server's journal mode: sqld's is WAL.
    execute(file, "pragma journal_mode = wal");
    const made = recorder();
    try {
      const engine = createLibsqlEngine({ env: ENV, open: made.open });
      for (const pass of ["first", "current"]) {
        const plan = planned(await engine.planInstall(source(), SERVER, deps));
        const [whole] = listed(plan);
        expect(whole, pass).toMatchObject({
          step: "install",
          table: `the libSQL database at ${HOST}`,
          mode: "no writes",
          rows: "none",
          database: { readsGoOn: true },
        });
        expect(whole?.database?.waitMs).toBeUndefined();
        expect(whole?.database?.stopKeeps).toBeUndefined();
        made.calls.splice(0);
        expect((await engine.run(source(), plan, SERVER, deps)).stopped).toBeUndefined();
        expect(made.inTransaction().length, pass).toBe(whole?.database?.roundTrips);
      }
    } finally {
      await made.close();
    }
  });

  it("a prune: the round trips it makes, and the rewrite read while planning, never inside the run's transaction", async () => {
    execute(file, LISTINGS);
    execute(file, "pragma journal_mode = wal");
    const made = recorder();
    try {
      const engine = createLibsqlEngine({ env: ENV, open: made.open });
      const wide = source({ questionSet: withCategory });
      await engine.run(wide, planned(await engine.planInstall(wide, SERVER, deps)), SERVER, deps);
      insert([1, 2, 3, 4, 5]);
      made.calls.splice(0);
      const prune = planned(await engine.planPrune(source(), SERVER, deps));
      const planning = made.calls.flatMap((one) => (one.sql === undefined ? [] : [one.sql]));
      expect(planning).toContain(SPAN("rowid", "listings"));
      expect(locksOf(prune)).toEqual({
        listed: [
          {
            step: "prune",
            table: `the libSQL database at ${HOST}`,
            mode: "no writes",
            rows: "none",
            database: { readsGoOn: true, roundTrips: 2 + prune.statements.length },
          },
          {
            step: "prune",
            table: "listings",
            mode: "no writes",
            rows: 5,
            ceiling: true,
            rewrites: 3,
          },
        ],
      });
      made.calls.splice(0);
      expect((await engine.run(source(), prune, SERVER, deps)).stopped).toBeUndefined();
      const sent = made.inTransaction();
      expect(sent).toHaveLength(2 + prune.statements.length);
      expect(sent.filter((sql) => /m(in|ax)\(/i.test(sql))).toEqual([]);
      expect([...planning, ...sent].filter((sql) => COUNT.test(sql))).toEqual([]);
    } finally {
      await made.close();
    }
  });

  it("never names the URL, its user or password, or the auth token", async () => {
    execute(file, LISTINGS);
    const made = recorder();
    try {
      const engine = createLibsqlEngine({ env: ENV, open: made.open });
      const wide = source({ questionSet: withCategory });
      const install = planned(await engine.planInstall(wide, SERVER, deps));
      await engine.run(wide, install, SERVER, deps);
      const prune = planned(await engine.planPrune(source(), SERVER, deps));
      // The token did reach the client: the lines simply never hold it.
      expect(made.configs.every((config) => config.authToken === TOKEN)).toBe(true);
      const words = JSON.stringify([install.locks, prune.locks]);
      for (const secret of [TOKEN, "planted-token", "planted-user", "planted-password", SERVER]) {
        expect(words).not.toContain(secret);
      }
      // A token in the URL is refused before anything is planned: no list to hold it.
      const inUrl = await engine.planInstall(source(), `libsql://${HOST}?authToken=${TOKEN}`, deps);
      expect(inUrl.ok).toBe(false);
      expect(JSON.stringify(inUrl)).not.toContain(TOKEN);
    } finally {
      await made.close();
    }
  });
});
