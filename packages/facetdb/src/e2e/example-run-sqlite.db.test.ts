import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, expect, it } from "vitest";
import { runListingsExample } from "./example-run.ts";
import {
  dropEach,
  LISTINGS_COLUMNS,
  type PostgresStore,
  postgresStore,
  postgresStoreLeftovers,
  STORE_KEPT_BY_DESIGN,
  STORE_KEPT_KNOWN_DEFECT,
} from "./example-run-postgres.ts";

/**
 * The listings example on a SQLite file through the CLI: `--engine sqlite` on a file in a temporary
 * directory, the store in a scratch Postgres database of its own (owned by a plain login, the
 * `--store-admin-url` of migrate and uninstall; `DATABASE_URL` a second plain login). Every step of
 * the shared world (example-run.ts) runs; the seed goes through node:sqlite, the engine's own
 * driver. After `uninstall --purge` the file holds the listings table as the seed made it and
 * nothing else, and the store nothing but what the uninstall keeps. The directory, the store's
 * database and its logins are removed whatever happened.
 */

const stores: PostgresStore[] = [];
const directories: string[] = [];

afterAll(async () => {
  await dropEach([
    ...stores.map((store) => () => store.drop()),
    ...directories.map((directory) => () => rm(directory, { recursive: true, force: true })),
  ]);
});

/** Runs `work` on the file, closed afterwards: one handle at a time, never beside the CLI's. */
function onFile<T>(file: string, work: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(file);
  try {
    return work(db);
  } finally {
    db.close();
  }
}

/** What of FacetDB the file still holds: its objects named `facetdb…` and columns beyond the example's. */
function fileLeftovers(file: string): readonly string[] {
  return onFile(file, (db) => {
    const objects = db
      .prepare(
        "select type || ' ' || name as what from sqlite_master where name like 'facetdb%' or tbl_name like 'facetdb%' or name like '%_with_answers'",
      )
      .all()
      .map((row) => String(row["what"]));
    const columns = db
      .prepare("select name from pragma_table_info('listings')")
      .all()
      .map((row) => String(row["name"]))
      .filter((name) => !LISTINGS_COLUMNS.includes(name))
      .map((name) => `the column listings.${name}`);
    return [...objects, ...columns];
  });
}

it("runs init, the seed, migrate, doctor, backfill, worker --once, doctor, explain and uninstall --purge", async () => {
  const store = await postgresStore();
  stores.push(store);
  const directory = await mkdtemp(join(tmpdir(), "facetdb-example-sqlite-"));
  directories.push(directory);
  const file = join(directory, "listings.db");
  const url = `sqlite://${file}`;
  const result = await runListingsExample({
    engine: "sqlite",
    adminUrl: url,
    sourceUrl: url,
    storeUrl: store.url,
    storeAdminUrl: store.adminUrl,
    records: 100,
    seed: ({ text }) => {
      onFile(file, (db) => db.exec(text));
      return Promise.resolve();
    },
    statuses: () =>
      Promise.resolve(
        onFile(file, (db) =>
          Object.fromEntries(
            db
              .prepare("select facetdb_status as status, count(*) as n from listings group by 1")
              .all()
              .map((row) => [String(row["status"]), Number(row["n"])]),
          ),
        ),
      ),
    leftovers: async () => [
      ...fileLeftovers(file),
      ...(await postgresStoreLeftovers(store.scratch.url)).map((what) => `store: ${what}`),
    ],
    kept: [...STORE_KEPT_BY_DESIGN, ...STORE_KEPT_KNOWN_DEFECT].map((what) => `store: ${what}`),
    secrets: store.secrets,
  });
  const words = (name: string) => result.steps.find((step) => step.name === name)?.run.stdout;
  // The store's step ran as its owner, leaving DATABASE_URL's login the worker's rights.
  expect(words("migrate")).toContain(
    `Migrated the FacetDB store on 127.0.0.1:5432/${store.scratch.name} and left DATABASE_URL's login (${store.login}) only the worker's rights in the store.`,
  );
  // The seed's 100 rows are still there, as the seed made them.
  expect(onFile(file, (db) => db.prepare("select count(*) as n from listings").get())).toEqual({
    n: 100,
  });
});
