import { randomBytes } from "node:crypto";
import { connectPostgres, type SqlClient } from "@facetdb/postgres";
import { createScratchDatabase, type ScratchDatabase } from "@facetdb/postgres/testing";

/**
 * The Postgres databases an example run (example-run.ts) stands on, on the server `DATABASE_URL`
 * names (a superuser's, as a local test server's and CI's are), each a scratch database of its own
 * with its own logins, so the run shares the server with every other db suite and leaves nothing on
 * it: `drop` removes the database and every login made here, and is the caller's `afterAll`, pass
 * or fail.
 *
 * - `postgresSource`: the listings table's database. Its admin is the server's own login on it. The
 *   worker login is made here, a plain login with the scratch database's suffix: migrate creates a
 *   worker login only under the name `facetdb_worker` (commands/migrate.ts `passwordOf`), which a
 *   server shared with other suites must never hold, so the suite's suffixed one is made
 *   beforehand, as a second project on a server finds it, and migrate keeps it ("Found the worker
 *   login").
 * - `postgresStore`: the FacetDB store in a database of its own, set up the safe way: the
 *   database owned by a plain login (the store's admin, `--store-admin-url`), and `DATABASE_URL` a
 *   second plain login with no right of its own, which migrate grants exactly what the worker uses.
 *   The server's superuser as `DATABASE_URL` would pass every step but doctor, which warns that it
 *   is "a superuser, far more than the worker needs".
 * - `postgresCatalogLeftovers`: the objects of FacetDB a database still holds, from its catalog;
 *   `postgresStoreLeftovers`: the store's tables that still hold rows, and its functions. What
 *   uninstall keeps on purpose and what it keeps by a known defect are two named lists.
 * - `dropEach`: a cleanup whose every step is tried, the first error thrown at the end.
 */

const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`;
const quoteLiteral = (text: string) => `'${text.replaceAll("'", "''")}'`;

/** A password with characters a connection string must encode, so an unencoded leak shows. */
function password(): string {
  return `pw-${randomBytes(9).toString("hex")}%@`;
}

/**
 * The scratch database as `user`, the password percent-encoded whole: the URL's own setter leaves a
 * `%` as it is, which no reader then decodes.
 */
function urlAs(scratch: ScratchDatabase, user: string, secret: string): string {
  return scratch.as(encodeURIComponent(user), encodeURIComponent(secret));
}

export type PostgresSource = {
  readonly scratch: ScratchDatabase;
  /** The server's own login on the scratch database: what may create the table, columns and trigger. */
  readonly adminUrl: string;
  /** The suffixed worker login's string (`scratch.workerRole`). */
  readonly workerUrl: string;
  /** Every password made here. */
  readonly secrets: readonly string[];
};

export async function postgresSource(): Promise<PostgresSource> {
  const scratch = await createScratchDatabase();
  const secret = password();
  try {
    await scratch.admin(
      `create role ${quoteIdent(scratch.workerRole)} login password ${quoteLiteral(secret)}`,
    );
  } catch (error) {
    await scratch.drop();
    throw error;
  }
  return {
    scratch,
    adminUrl: scratch.url,
    workerUrl: urlAs(scratch, scratch.workerRole, secret),
    secrets: [secret],
  };
}

export type PostgresStore = {
  readonly scratch: ScratchDatabase;
  /** `DATABASE_URL`: a plain login with no right of its own until migrate grants the worker's. */
  readonly url: string;
  /** The store's admin: a plain login that owns the database (`--store-admin-url`). */
  readonly adminUrl: string;
  /** The two logins, for a caller's catalog reads. */
  readonly owner: string;
  readonly login: string;
  readonly secrets: readonly string[];
  /** The database, then its two logins. */
  readonly drop: () => Promise<void>;
};

export async function postgresStore(): Promise<PostgresStore> {
  const scratch = await createScratchDatabase();
  const owner = `facetdb_so${scratch.roleSuffix}`;
  const login = `facetdb_sl${scratch.roleSuffix}`;
  const ownerSecret = password();
  const loginSecret = password();
  // The database first: what the two logins own and were granted goes with it. Each step is tried
  // whatever the one before it did.
  const drop = () =>
    dropEach([
      () => scratch.drop(),
      ...[login, owner].map(
        (role) => () => scratch.admin(`drop role if exists ${quoteIdent(role)}`),
      ),
    ]);
  try {
    await scratch.admin(
      `create role ${quoteIdent(owner)} login password ${quoteLiteral(ownerSecret)}`,
    );
    await scratch.admin(`alter database ${quoteIdent(scratch.name)} owner to ${quoteIdent(owner)}`);
    await scratch.admin(
      `create role ${quoteIdent(login)} login password ${quoteLiteral(loginSecret)}`,
    );
  } catch (error) {
    await drop();
    throw error;
  }
  return {
    scratch,
    url: urlAs(scratch, login, loginSecret),
    adminUrl: urlAs(scratch, owner, ownerSecret),
    owner,
    login,
    secrets: [ownerSecret, loginSecret],
    drop,
  };
}

/** Runs `work` on one connection to `url`, closed afterwards. */
export async function onPostgres<T>(
  url: string,
  work: (query: SqlClient["query"]) => Promise<T>,
): Promise<T> {
  const client = connectPostgres(url, { max: 1 });
  try {
    return await work(client.query);
  } finally {
    await client.close();
  }
}

/** The listings example's own columns (seed-quick.sql): anything else on the table is FacetDB's. */
export const LISTINGS_COLUMNS: readonly string[] = [
  "id",
  "title",
  "description",
  "created_at",
  "updated_at",
];

/**
 * What of FacetDB the database at `url` (an admin's string) still holds as objects, read from its
 * catalog, never from row counts: the `facetdb` schema and every table, view and function in it;
 * columns on `public.listings` beyond the example's (every `facetdb_…` column and answer column), its
 * triggers, policies and row level security; any `facetdb…` or `…_with_answers` relation and
 * `facetdb…` function in any other schema. Empty when nothing is left. The logins are the server's,
 * not the database's: uninstall keeps them by design ("every project on the server may share
 * them"), and the scratch database's `drop` removes this run's.
 */
export async function postgresCatalogLeftovers(url: string): Promise<readonly string[]> {
  return onPostgres(url, async (query) => {
    const rows = await query(
      `select 'the schema facetdb' as what where to_regnamespace('facetdb') is not null
       union all
       select case when c.relkind in ('v', 'm') then 'the view ' else 'the table ' end || 'facetdb.' || c.relname
         from pg_catalog.pg_class c
        where c.relnamespace = to_regnamespace('facetdb') and c.relkind in ('r', 'p', 'v', 'm', 'f')
       union all
       select 'the column listings.' || a.attname from pg_catalog.pg_attribute a
        where a.attrelid = to_regclass('public.listings') and a.attnum > 0 and not a.attisdropped
          and a.attname <> all(pg_catalog.string_to_array($1, ','))
       union all
       select 'the trigger ' || t.tgname || ' on listings' from pg_catalog.pg_trigger t
        where t.tgrelid = to_regclass('public.listings') and not t.tgisinternal
       union all
       select 'the policy ' || p.polname || ' on listings' from pg_catalog.pg_policy p
        where p.polrelid = to_regclass('public.listings')
       union all
       select 'row level security on listings' from pg_catalog.pg_class c
        where c.oid = to_regclass('public.listings') and (c.relrowsecurity or c.relforcerowsecurity)
       union all
       select 'the relation ' || n.nspname || '.' || c.relname from pg_catalog.pg_class c
         join pg_catalog.pg_namespace n on n.oid = c.relnamespace
        where n.nspname not in ('pg_catalog', 'information_schema', 'facetdb') and n.nspname not like 'pg_toast%'
          and (c.relname like 'facetdb%' or c.relname like '%\\_with\\_answers')
       union all
       select 'the function ' || n.nspname || '.' || p.proname from pg_catalog.pg_proc p
         join pg_catalog.pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'facetdb'
           or (n.nspname not in ('pg_catalog', 'information_schema') and p.proname like 'facetdb%')`,
      [LISTINGS_COLUMNS.join(",")],
    );
    return rows.map((row) => String(row["what"])).sort();
  });
}

/**
 * What a store at `url` (an admin's string) still holds after an uninstall: every table of its
 * `facetdb` schema that holds rows, and every function there. Empty when there is no store.
 */
export async function postgresStoreLeftovers(url: string): Promise<readonly string[]> {
  return onPostgres(url, async (query) => {
    const rows = await query(
      `select 'rows in facetdb.' || counted.relname as what from (
         select c.relname,
                (pg_catalog.xpath('/row/n/text()', pg_catalog.query_to_xml(
                   pg_catalog.format('select count(*) as n from facetdb.%I', c.relname), false, true, '')))[1]::text::int as n
           from pg_catalog.pg_class c
          where c.relnamespace = to_regnamespace('facetdb') and c.relkind in ('r', 'p')
       ) counted where counted.n > 0
       union all
       select 'the function facetdb.' || p.proname from pg_catalog.pg_proc p
        where p.pronamespace = to_regnamespace('facetdb')`,
    );
    return rows.map((row) => String(row["what"])).sort();
  });
}

/**
 * What `uninstall --purge` of a project's only source keeps in the store BY DESIGN, as
 * `postgresStoreLeftovers` words it, measured on Postgres 17, and named in its plan: "This keeps:
 * the FacetDB store tables and functions, because project <name> still has usage and worker
 * heartbeats": the store's own function and bookkeeping (`reserve_usage`, `store_migrations`,
 * `install`) and the project's rows (`projects`, `usage`, `heartbeats`).
 */
export const STORE_KEPT_BY_DESIGN: readonly string[] = [
  "rows in facetdb.heartbeats",
  "rows in facetdb.install",
  "rows in facetdb.projects",
  "rows in facetdb.store_migrations",
  "rows in facetdb.usage",
  "the function facetdb.reserve_usage",
];

/**
 * A KNOWN DEFECT: what `uninstall --purge` leaves in the store of the PURGED SOURCE's own, which
 * its plan names in neither its removes nor its keeps: its run statistics (`runs`, under
 * `<project>:<source>` and `<project>:<source>/backfill`) and the backfill's alert (`alerts`,
 * `alert_history`: "backfill_finished"). Written out so the run asserts it exactly; a fix to
 * uninstall empties this list.
 */
export const STORE_KEPT_KNOWN_DEFECT: readonly string[] = [
  "rows in facetdb.alert_history",
  "rows in facetdb.alerts",
  "rows in facetdb.runs",
];

/**
 * The store's own objects when it is the source's own database, as `postgresCatalogLeftovers`
 * words them after `uninstall --purge`, by design: the schema, the store's tables (the uninstall
 * plan's "the FacetDB store tables and functions" kept for the project) and `reserve_usage`. Gone,
 * as the plan says: the install's `jobs` and `table_owners`, its `enqueue` functions, and the
 * emptied decision log tables `decisions` and `question_set_versions`.
 */
export const SHARED_STORE_OBJECTS_BY_DESIGN: readonly string[] = [
  "the schema facetdb",
  ...[
    "alert_history",
    "alerts",
    "api_keys",
    "credentials",
    "cursors",
    "heartbeats",
    "install",
    "projects",
    "question_sets_in_force",
    "records",
    "reviews",
    "runs",
    "sources",
    "store_migrations",
    "usage",
    "usage_alerts",
    "usage_reservations",
    "users",
    "webhook_outbox",
    "worker_heartbeats",
  ].map((table) => `the table facetdb.${table}`),
  "the function facetdb.reserve_usage",
];

/**
 * Runs every step, each whatever the ones before it did, then throws the first error: a cleanup on
 * the shared server where one failing drop leaves none of the others undone.
 */
export async function dropEach(steps: readonly (() => Promise<void>)[]): Promise<void> {
  const errors: unknown[] = [];
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length > 0) {
    throw errors[0];
  }
}

/** The listings table's status column, counted by value. */
export async function postgresStatuses(url: string): Promise<Readonly<Record<string, number>>> {
  return onPostgres(url, async (query) => {
    const rows = await query(
      "select facetdb_status::text as status, count(*)::int as n from public.listings group by 1",
    );
    return Object.fromEntries(rows.map((row) => [String(row["status"]), Number(row["n"])]));
  });
}
