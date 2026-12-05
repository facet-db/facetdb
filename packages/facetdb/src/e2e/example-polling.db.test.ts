import { afterAll, describe, expect, it } from "vitest";
import { runListingsExample } from "./example-run.ts";
import { exampleRunGate } from "./example-run-gate.ts";
import { cockroachSource, oracleSource, type PollingSource } from "./example-run-polling.ts";
import {
  dropEach,
  type PostgresStore,
  postgresStore,
  postgresStoreLeftovers,
  STORE_KEPT_BY_DESIGN,
  STORE_KEPT_KNOWN_DEFECT,
} from "./example-run-postgres.ts";

/**
 * The listings example on the two engines FacetDB polls by default, through the CLI, on the shared
 * world (example-run.ts): `init --example listings --engine cockroachdb` (and `oracle`), the
 * example's quick seed as the table's owner, `migrate --yes`, doctor, `backfill --yes`, `worker
 * --once` (the scripted fake provider answering every seeded record: the worker's one poll finds
 * what the backfill queued), doctor again, explain and `uninstall --purge`. The store is a scratch
 * Postgres database of its own on DATABASE_URL's server, owned by a plain login.
 *
 * Each engine runs when its variable is set (COCKROACH_URL, ORACLE_URL) and says one SKIPPED line
 * otherwise; under FACETDB_EVERY_ENGINE=1 an unset one fails the file (`exampleRunGate`). Each
 * run's own database or schema, logins and store database are dropped whatever happened, and the
 * file fails if any of them is still on its server afterwards (example-run-polling.ts says what
 * each engine makes).
 */

const cockroach = exampleRunGate("cockroachdb", "COCKROACH_URL", process.env, console.log);
const oracle = exampleRunGate("oracle", "ORACLE_URL", process.env, console.log);

/** Oracle Free opens its first sessions slowly, and each command opens its own pools. */
const SLOW = 600_000;

const sources: PollingSource[] = [];
const stores: PostgresStore[] = [];

afterAll(async () => {
  await dropEach([
    ...sources.map((source) => () => source.drop()),
    ...stores.map((store) => () => store.drop()),
  ]);
  // The acceptance: no table, user or database of the run is left on either server.
  const left = (await Promise.all(sources.map((source) => source.remaining()))).flat();
  expect(left).toEqual([]);
}, SLOW);

/** The store, kept as the uninstall keeps it: by design and by the known defect. */
const STORE_KEPT = [...STORE_KEPT_BY_DESIGN, ...STORE_KEPT_KNOWN_DEFECT].map(
  (what) => `store: ${what}`,
);

/** The run on `source`, with the store in a scratch database of its own. */
async function run(
  engine: string,
  source: PollingSource,
  extra: Pick<Parameters<typeof runListingsExample>[0], "roleSuffix" | "configLines" | "after">,
  /** What of the source the uninstall keeps by design, in `source.leftovers`' words. */
  sourceKept: readonly string[] = [],
) {
  const store = await postgresStore();
  stores.push(store);
  return runListingsExample({
    engine,
    adminUrl: source.adminUrl,
    sourceUrl: source.workerUrl,
    storeUrl: store.url,
    storeAdminUrl: store.adminUrl,
    ...extra,
    records: 100,
    explainKey: () => source.firstKey(),
    seed: ({ text }) => source.seed(text),
    statuses: () => source.statuses(),
    leftovers: async () => [
      ...(await source.leftovers()).map((what) => `source: ${what}`),
      ...(await postgresStoreLeftovers(store.scratch.url)).map((what) => `store: ${what}`),
    ],
    kept: [...sourceKept.map((what) => `source: ${what}`), ...STORE_KEPT],
    secrets: [...source.secrets, ...store.secrets],
  });
}

describe.skipIf(!cockroach.run)("the listings example on CockroachDB", () => {
  it(
    "runs every step: one poll of worker --once answers all 100 seeded records, and nothing of FacetDB is left",
    async () => {
      const source = await cockroachSource(cockroach.run ? cockroach.url : "");
      sources.push(source);
      const login = `facetdb_worker${source.roleSuffix}`;
      const result = await run(
        "cockroachdb",
        source,
        { roleSuffix: source.roleSuffix },
        // Its plan says so: "This keeps: the rights of the login … on public, because another
        // FacetDB table in the schema may still need it". The scratch database's drop takes it.
        ["the worker login's grant on schema public: USAGE"],
      );
      const words = (name: string) => result.steps.find((step) => step.name === name)?.run;
      // The login made by hand is the one the install found and granted, never the bare name.
      expect(words("migrate")?.stdout).toContain(
        `grant select on table "public"."listings" to "${login}"`,
      );
      expect(words("migrate")?.stdout).not.toMatch(/"facetdb_worker"/);
      expect(words("uninstall")?.stdout).toContain(
        `This keeps: the rights of the login ${login} on public, because another FacetDB table in the schema may still need it;`,
      );
    },
    SLOW,
  );
});

describe.skipIf(!oracle.run)("the listings example on Oracle", () => {
  it(
    "runs every step: one poll of worker --once answers all 100 seeded records, and nothing of FacetDB is left",
    async () => {
      const source = await oracleSource(oracle.run ? oracle.url : "");
      sources.push(source);
      await run("oracle", source, {
        configLines: [{ from: 'table: "APP.LISTINGS",', to: `table: "${source.owner}.LISTINGS",` }],
        // The worker login is dropped after only if this run's migrate made it.
        after: { migrate: () => source.afterMigrate() },
      });
    },
    SLOW,
  );
});
