import type { Clock, EngineDeps, EngineTarget, QuestionSet } from "@facetdb/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SWEPT_TABLES } from "../install/index.ts";
import { connectPostgres, type SqlClient } from "../sql/index.ts";
import { createScratchDatabase, type ScratchDatabase } from "../testing/index.ts";
import { createPostgresEngine } from "./engine.ts";

/**
 * On a real Postgres: a lock another session holds on a store table the sweep drops. The drop waits
 * the script's lock timeout (ten seconds), then the whole uninstall stops, rolled back, in words
 * that name the table it could not drop; once the session is done, the same uninstall runs and
 * drops every table it names. PGlite has one connection, so no second session can hold a lock there
 * (uninstall-old-store.test.ts has the rest).
 */

const QUESTIONS: QuestionSet = {
  questions: [{ type: "noul", name: "is_scam", instructions: "Scam?", stakes: "low" }],
  read: ["title"],
  model: "jev-1.14.0",
  thresholds: {},
};

const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};
const deps: EngineDeps = { clock: realClock, allowInsecure: false, storeShared: true };

const target: EngineTarget = {
  project: { id: "proj_old_store", name: "Old store" },
  source: "listings",
  table: "listings",
  storage: "inline",
  onChange: "reset",
  questionSet: QUESTIONS,
};

let scratch: ScratchDatabase | undefined;
const clients: SqlClient[] = [];

function connection(url: string): SqlClient {
  const client = connectPostgres(url, { max: 1 });
  clients.push(client);
  return client;
}

beforeAll(async () => {
  scratch = await createScratchDatabase();
});

afterAll(async () => {
  for (const client of clients) {
    await client.close();
  }
  await scratch?.drop();
});

/** The store's tables there are in the database now, by bare name. */
async function storeTables(admin: SqlClient): Promise<string[]> {
  const rows = await admin.query(
    "select tablename from pg_catalog.pg_tables where schemaname = 'facetdb' order by tablename",
  );
  return rows.map((row) => String(row["tablename"]));
}

describe("a store table another session holds a lock on", () => {
  it("stops the whole uninstall after the lock timeout, naming the table, and changes nothing", async () => {
    const db = scratch;
    if (db === undefined) {
      throw new Error("beforeAll made no scratch database");
    }
    const engine = createPostgresEngine({
      connect: connectPostgres,
      pgHost: undefined,
      roleSuffix: db.roleSuffix,
    });
    const admin = connection(db.url);
    await admin.query("create table public.listings (id text primary key, title text)");
    const install = await engine.planInstall(target, db.url, {
      ...deps,
      workerPassword: "a-long-random-password-for-uninstall-old-store",
    });
    if (!install.ok) {
      throw new Error(install.refusal.message);
    }
    const installed = await engine.run(target, install.plan, db.url, {
      ...deps,
      workerPassword: "a-long-random-password-for-uninstall-old-store",
    });
    expect(installed.stopped).toBeUndefined();

    const planned = await engine.planUninstall(target, db.url, {
      ...deps,
      purge: false,
      alsoUninstalling: [],
    });
    if (!planned.ok) {
      throw new Error(planned.refusal.message);
    }
    expect(planned.plan.removes.map((object) => object.name)).toContain("facetdb.usage");
    const before = await storeTables(admin);

    // Another session reads facetdb.usage inside a transaction it keeps open.
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked: () => void = () => undefined;
    const holding = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const holder = connection(db.url);
    const held = holder.transaction(async (query) => {
      await query("lock table facetdb.usage in access share mode");
      locked();
      await released;
    });
    await holding;
    const stopped = await engine.run(target, planned.plan, db.url, deps);
    release();
    await held;
    expect(stopped).toEqual({
      ran: [],
      stopped: {
        at: expect.any(Number),
        refusal: {
          code: "uninstall-refused",
          message:
            "facetdb.usage was not dropped: another session held a lock on it for more than 10s, so run facetdb uninstall again once that session has finished; nothing was changed",
          fix: "change the table or the config as the message says, then run the command again; nothing was changed",
        },
      },
      removed: [],
      notes: [],
    });
    // Rolled back whole: every table there, the ones the sweep dropped before facetdb.usage too,
    // and the table's own column.
    expect(await storeTables(admin)).toEqual(before);
    expect(
      await admin.query(
        "select column_name from information_schema.columns where table_schema = 'public' and table_name = 'listings' and column_name = 'is_scam'",
      ),
    ).toEqual([{ column_name: "is_scam" }]);

    // The session done, the same uninstall runs and drops every table it names.
    const again = await engine.planUninstall(target, db.url, {
      ...deps,
      purge: false,
      alsoUninstalling: [],
    });
    if (!again.ok) {
      throw new Error(again.refusal.message);
    }
    expect(engine.render(again.plan)).toBe(engine.render(planned.plan));
    const ran = await engine.run(target, again.plan, db.url, deps);
    expect(ran.stopped).toBeUndefined();
    const left = await storeTables(admin);
    for (const name of SWEPT_TABLES) {
      expect(left, name).not.toContain(name);
    }
    expect(left).toEqual(["decisions", "question_set_versions"]);
  });
});
