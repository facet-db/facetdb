import { afterAll, expect, it } from "vitest";
import { runListingsExample } from "./example-run.ts";
import {
  dropEach,
  onPostgres,
  type PostgresSource,
  postgresCatalogLeftovers,
  postgresSource,
  postgresStatuses,
  postgresStoreLeftovers,
  SHARED_STORE_OBJECTS_BY_DESIGN,
  STORE_KEPT_BY_DESIGN,
  STORE_KEPT_KNOWN_DEFECT,
} from "./example-run-postgres.ts";

/**
 * The listings example on Postgres through the CLI: `--engine postgres` with the store in the
 * source's own database, as the example's config has it (`DATABASE_URL` is the worker login's
 * string), on a scratch database of the real server. Every step of the shared world
 * (example-run.ts) runs. After `uninstall --purge` the database's catalog holds nothing of the
 * install (no FacetDB column, trigger, function, view or policy on or for the listings table; no
 * `jobs`, `table_owners` or `enqueue`), only the store's own objects the uninstall keeps by design
 * (`SHARED_STORE_OBJECTS_BY_DESIGN`); and the store's rows are exactly what it keeps by design plus
 * the known defect. The database and its logins are dropped whatever happened.
 */

const made: PostgresSource[] = [];

afterAll(async () => {
  await dropEach(made.map((source) => () => source.scratch.drop()));
});

it("runs init, the seed, migrate, doctor, backfill, worker --once, doctor, explain and uninstall --purge", async () => {
  const source = await postgresSource();
  made.push(source);
  const result = await runListingsExample({
    engine: "postgres",
    adminUrl: source.adminUrl,
    sourceUrl: source.workerUrl,
    storeUrl: source.workerUrl,
    roleSuffix: source.scratch.roleSuffix,
    records: 100,
    seed: ({ text }) =>
      onPostgres(source.adminUrl, async (query) => {
        await query(text);
      }),
    statuses: () => postgresStatuses(source.adminUrl),
    leftovers: async () => [
      ...(await postgresCatalogLeftovers(source.adminUrl)).map((what) => `catalog: ${what}`),
      ...(await postgresStoreLeftovers(source.adminUrl)).map((what) => `store: ${what}`),
    ],
    kept: [
      ...SHARED_STORE_OBJECTS_BY_DESIGN.map((what) => `catalog: ${what}`),
      ...[...STORE_KEPT_BY_DESIGN, ...STORE_KEPT_KNOWN_DEFECT].map((what) => `store: ${what}`),
    ],
    secrets: source.secrets,
  });
  const words = (name: string) => result.steps.find((step) => step.name === name)?.run.stdout;
  // One database: migrate ran the store's step there, and the uninstall kept the store for the
  // project's usage, saying so.
  expect(words("migrate")).toContain(
    `Migrated the FacetDB store on 127.0.0.1:5432/${source.scratch.name}.`,
  );
  expect(words("uninstall")).toContain(
    `the FacetDB store tables and functions, because project ${result.project} still has usage and worker heartbeats`,
  );
});
