import { FakeClock, FakeDatabase, FakeEngine } from "@facetdb/core/testing";
import { createFakeProvider } from "@facetdb/model";
import { connectPostgres, type SqlClient } from "@facetdb/postgres";
import { createScratchDatabase, type ScratchDatabase } from "@facetdb/postgres/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { facetdb, noul } from "../config/index.ts";
import { COMMANDS } from "./commands/index.ts";
import { lazyEngine } from "./engines.ts";
import { sharePools } from "./pools.ts";
import { runInProcess } from "./program.ts";
import { openStore } from "./store-door.ts";
import { createStore, TEST_SECRET } from "./testing.ts";

/**
 * A store behind this FacetDB, opened by a command other than `facetdb migrate`: its migration as
 * it opens (`migrateStore`) waits at most its lock timeout behind a transaction holding a store
 * table (an export reading the question-set versions), then the command stops with `store-busy` in
 * words true of it, nothing migrated, through the one door every command's store passes
 * (`openStore`, main.ts's `deps.store`), never as an unexpected error. A wait on the store's
 * migration lock under a database's own lock timeout says another FacetDB is migrating, not a table
 * held. The lock timeout is one second here (`migrateLockTimeout`), ten in the product.
 */

const PROJECT_DIR = "/work/acme-app";

const CONFIG = facetdb({
  model: "jev-1.14.0",
  sources: [
    {
      name: "listings",
      database: "mysql://facetdb_worker:worker-password@localhost:3306/app",
      table: "listings",
      read: ["body"],
      questions: { scam: noul("Is this listing likely a scam?") },
    },
  ],
});

let scratch: ScratchDatabase;
let admin: SqlClient;
const clock = new FakeClock(Date.parse("2026-11-19T10:00:00Z"));
const database = new FakeDatabase({ fields: ["body"], clock });
const engine = new FakeEngine({ name: "mysql", schemes: ["mysql", "mariadb"], database });

beforeAll(async () => {
  scratch = await createScratchDatabase();
  admin = connectPostgres(scratch.url);
  await (
    await createStore({ url: scratch.url, pgHost: undefined, secret: TEST_SECRET, clock })
  ).close();
  database.install();
});

afterAll(async () => {
  await admin.close();
  await scratch.drop();
});

beforeEach(async () => {
  // The store as a FacetDB before migration 12 left it.
  await admin.query("delete from facetdb.store_migrations where version = 12");
  await admin.query(
    "alter table facetdb.question_set_versions drop column if exists held_by, drop column if exists probe_at",
  );
});

/** One command, its store opened as main.ts opens it, with a lock timeout of one second. */
function run(argv: readonly string[]) {
  const connect = sharePools(connectPostgres);
  return runInProcess(
    argv,
    {
      projectDir: PROJECT_DIR,
      env: {
        DATABASE_URL: scratch.url,
        FACETDB_SECRET: TEST_SECRET,
        TYPESAFE_API_KEY: "ts-test-key",
      },
      loadConfig: () => Promise.resolve(CONFIG),
      engines: [lazyEngine("mysql", () => Promise.resolve(engine))],
      connect,
      store: (options) =>
        openStore(
          () =>
            createStore({
              url: scratch.url,
              pgHost: undefined,
              secret: TEST_SECRET,
              clock,
              connect: options?.connect ?? connect,
              migrateLockTimeout: "1s",
            }),
          "the store",
        ),
      provider: () => createFakeProvider({ defaults: { noul: 0.6 } }),
      clock,
      random: () => 0.5,
      osUser: () => "alex",
      webhookFetch: () => Promise.reject(new Error("no webhook is queued in this test")),
      stopSignal: () => new AbortController().signal,
    },
    COMMANDS,
  );
}

/** Runs `use` while another session holds `statement`'s lock in an open transaction. */
async function whileHeld<T>(statement: string, use: () => Promise<T>): Promise<T> {
  const holder = connectPostgres(scratch.url);
  let release: () => void = () => undefined;
  const released = new Promise<void>((done) => {
    release = done;
  });
  let locked: () => void = () => undefined;
  const isLocked = new Promise<void>((done) => {
    locked = done;
  });
  const holding = holder.transaction(async (query) => {
    await query(statement);
    locked();
    await released;
  });
  try {
    await isLocked;
    return await use();
  } finally {
    release();
    await holding;
    await holder.close();
  }
}

async function migrated(): Promise<unknown> {
  return {
    applied: await admin.query("select 1 from facetdb.store_migrations where version = 12"),
    columns: await admin.query(
      "select column_name from information_schema.columns where table_schema = 'facetdb' and table_name = 'question_set_versions' and column_name in ('held_by', 'probe_at') order by column_name",
    ),
  };
}

describe("a store behind this FacetDB, opened while another transaction holds a store table", () => {
  for (const argv of [
    ["worker", "--once", "--no-http"],
    ["users", "list"],
  ]) {
    it(`facetdb ${argv.join(" ")} stops with store-busy after the lock timeout, nothing migrated`, async () => {
      const started = Date.now();
      const result = await whileHeld(
        "lock table facetdb.question_set_versions in access share mode",
        () => run(argv),
      );
      const waited = Date.now() - started;

      expect(result.code, result.stderr).toBe(1);
      expect(result.stderr).toContain(
        "error: the FacetDB store needs bringing up to date, and another transaction (an export or a backup, for example) holds facetdb.question_set_versions, so this command stopped waiting for it; nothing was changed",
      );
      expect(result.stderr).toContain(
        "fix: run the command again once that transaction has ended (pg_stat_activity names it)",
      );
      expect(result.stderr).toContain("https://docs.facetdb.dev/fix/store-busy");
      expect(waited).toBeGreaterThanOrEqual(900);
      expect(waited).toBeLessThan(10_000);
      expect(await migrated()).toEqual({ applied: [], columns: [] });
    });
  }

  it("says another FacetDB is migrating when a database's own lock timeout stops the wait on the store's migration lock", async () => {
    await admin.query(`alter database "${scratch.name}" set lock_timeout = '500ms'`);
    try {
      const result = await whileHeld(
        "select pg_advisory_xact_lock(hashtext('facetdb.store_migrations'))",
        () => run(["users", "list"]),
      );

      expect(result.code, result.stderr).toBe(1);
      expect(result.stderr).toContain(
        "error: another FacetDB is bringing the FacetDB store up to date, so this command stopped waiting for it; nothing was changed",
      );
      expect(result.stderr).toContain("fix: run the command again once that one has finished");
      expect(await migrated()).toEqual({ applied: [], columns: [] });
    } finally {
      await admin.query(`alter database "${scratch.name}" reset lock_timeout`);
    }
  });

  it("opens once nothing holds the table, migrating the store", async () => {
    const result = await run(["users", "list"]);

    expect(result.code, result.stderr).toBe(0);
    expect(await migrated()).toEqual({
      applied: [{ "?column?": 1 }],
      columns: [{ column_name: "held_by" }, { column_name: "probe_at" }],
    });
  });
});
