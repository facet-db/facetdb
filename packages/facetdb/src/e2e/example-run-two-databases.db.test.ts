import { afterAll, expect, it } from "vitest";
import { runListingsExample } from "./example-run.ts";
import {
  dropEach,
  onPostgres,
  type PostgresSource,
  type PostgresStore,
  postgresCatalogLeftovers,
  postgresSource,
  postgresStatuses,
  postgresStore,
  postgresStoreLeftovers,
  STORE_KEPT_BY_DESIGN,
  STORE_KEPT_KNOWN_DEFECT,
} from "./example-run-postgres.ts";

/**
 * The listings example on Postgres with the store in a second database, through the CLI: `--engine
 * postgres`, the listings table in one scratch database and the FacetDB store in another, owned by
 * a plain login (migrate's and uninstall's `--store-admin-url`), `DATABASE_URL` a second plain
 * login. The copied config reads its source from `DATABASE_URL`, the store's variable, so the world
 * moves that one line to `LISTINGS_URL`. Migrate, the worker, doctor and `uninstall
 * --purge` each reach the right database, read from the catalog of each: the queue and capture in
 * the source's, the store and the decision log in the store's, never one in the other. Both
 * databases and every login are dropped whatever happened.
 */

const sources: PostgresSource[] = [];
const stores: PostgresStore[] = [];

afterAll(async () => {
  await dropEach([
    ...sources.map((source) => () => source.scratch.drop()),
    ...stores.map((store) => () => store.drop()),
  ]);
});

/** Which of `relations` the database at `url` holds, by name. */
function holding(url: string, relations: readonly string[]): Promise<readonly string[]> {
  return onPostgres(url, async (query) => {
    const rows = await query(
      "select name from pg_catalog.unnest(pg_catalog.string_to_array($1, ',')) as name where to_regclass(name) is not null order by name",
      [relations.join(",")],
    );
    return rows.map((row) => String(row["name"]));
  });
}

const SPLIT = ["facetdb.decisions", "facetdb.jobs", "facetdb.store_migrations", "public.listings"];

it("runs every step with the source and the store each in its own database", async () => {
  const source = await postgresSource();
  sources.push(source);
  const store = await postgresStore();
  stores.push(store);
  const sourceAdmin = source.adminUrl;
  const storeSuper = store.scratch.url;
  const result = await runListingsExample({
    engine: "postgres",
    adminUrl: sourceAdmin,
    sourceUrl: source.workerUrl,
    sourceVariable: "LISTINGS_URL",
    storeUrl: store.url,
    storeAdminUrl: store.adminUrl,
    roleSuffix: source.scratch.roleSuffix,
    records: 100,
    seed: ({ text }) =>
      onPostgres(sourceAdmin, async (query) => {
        await query(text);
      }),
    statuses: () => postgresStatuses(sourceAdmin),
    after: {
      migrate: async () => {
        // The table's queue and capture where the table is; the store and its log in the other.
        expect(await holding(sourceAdmin, SPLIT)).toEqual(["facetdb.jobs", "public.listings"]);
        // The store has a jobs table of its own: the queue of API and plugin sources.
        expect(await holding(storeSuper, SPLIT)).toEqual([
          "facetdb.decisions",
          "facetdb.jobs",
          "facetdb.store_migrations",
        ]);
      },
      backfill: async () => {
        // The table's records queued in the table's database, none in the store's queue.
        const count = (url: string) =>
          onPostgres(url, (query) => query("select count(*)::int as n from facetdb.jobs"));
        expect(await count(sourceAdmin)).toEqual([{ n: 100 }]);
        expect(await count(storeSuper)).toEqual([{ n: 0 }]);
      },
      worker: async () => {
        // Every answer logged in the store's database.
        const [logged] = await onPostgres(storeSuper, (query) =>
          query("select count(distinct record_key)::int as n from facetdb.decisions"),
        );
        expect(logged).toEqual({ n: 100 });
      },
    },
    leftovers: async () => [
      ...(await postgresCatalogLeftovers(sourceAdmin)).map((what) => `source: ${what}`),
      ...(await postgresStoreLeftovers(storeSuper)).map((what) => `store: ${what}`),
    ],
    // Nothing in the source's catalog, the facetdb schema included; in the store's, what the
    // uninstall keeps there by design and by the known defect.
    kept: [...STORE_KEPT_BY_DESIGN, ...STORE_KEPT_KNOWN_DEFECT].map((what) => `store: ${what}`),
    secrets: [...source.secrets, ...store.secrets],
  });
  const step = (name: string) => result.steps.find((done) => done.name === name)?.run;
  expect(step("migrate")?.stdout).toContain(
    `Migrated the FacetDB store on 127.0.0.1:5432/${store.scratch.name} and left DATABASE_URL's login (${store.login}) only the worker's rights in the store.`,
  );
  // Doctor read the source in its database and the store in the other.
  for (const doctor of [step("doctor"), step("doctor again")]) {
    expect(doctor?.stderr).toContain(`listings on 127.0.0.1:5432/${source.scratch.name}`);
    expect(doctor?.stderr).toContain(store.scratch.name);
  }
  // The purge ran the store's part in the store's database, as its owner.
  expect(step("uninstall")?.stdout).toContain(`-- store: 127.0.0.1:5432/${store.scratch.name}`);
});
