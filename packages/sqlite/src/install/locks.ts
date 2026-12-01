import type { DatabaseLock, EnginePlan, PlanLock, PlanLocks, PlanResult } from "@facetdb/core";
import { quoteIdent } from "../sql/index.ts";
import { readFacetdbTables, readTable, type SqliteQuery, sameName, textOf } from "./catalog.ts";
import { BUSY_TIMEOUT_MS, sentInTransaction } from "./run.ts";
import { beforeTransaction } from "./sql.ts";

/**
 * What `facetdb migrate` says a SQLite or libSQL plan locks before it runs. The whole script runs
 * in one `begin immediate` (run.ts), which takes the database's one write lock at once and keeps it
 * until it commits: every write to the database waits. Reads go on only in WAL mode, read here
 * while planning: a file in another mode lets reads wait too, unless the plan switches it to WAL
 * first (an install). A file's step waits at most `BUSY_TIMEOUT_MS` for the lock; a libSQL server
 * decides its own wait, and each statement there is an HTTP round trip, counted as the most the run
 * sends. `add column` takes the same time on any table; `drop column` (a prune) rewrites every row,
 * once per column, so each table it rewrites follows with its rows: the row count `analyze` left in
 * `sqlite_stat1` when it has one ("about"), else the span of the table's rowids, two index reads (a
 * ceiling: "at most"), else not known. Never a `count(*)`, which reads every row and which Turso
 * bills by the row. Every read is made while planning, never inside the run's transaction, and one
 * that fails makes its figure the careful one, never a refusal and never an unlisted step.
 */

/** The names a table's rowid answers to; a column of one of these names takes it over. */
const ROWID_NAMES = ["rowid", "_rowid_", "oid"] as const;

/** Above this a JavaScript number is no longer exact. */
const MOST = BigInt(Number.MAX_SAFE_INTEGER);

const STAT_TABLE_QUERY =
  "select 1 from sqlite_master where type = 'table' and name = 'sqlite_stat1'";

/**
 * The table's rows as `analyze` counted them: under no index (a table without one), under the
 * table's own name (a WITHOUT ROWID table's primary key), or under any index that is not partial.
 */
const STAT_QUERY = `select stat from sqlite_stat1 where tbl = ? collate nocase and (idx is null
  or idx = tbl collate nocase or idx in (select name from pragma_index_list(?) where partial = 0))`;

type Rows = { readonly rows: number | "unknown"; readonly ceiling?: true };

const UNKNOWN: Rows = { rows: "unknown" };

/** The rows `analyze` left for the table, when it left any. */
async function statRows(query: SqliteQuery, table: string): Promise<number | undefined> {
  if ((await query(STAT_TABLE_QUERY)).length === 0) {
    return undefined;
  }
  const [stat] = await query(STAT_QUERY, [table, table]);
  // `stat` starts with the rows: `1200 1`.
  const rows = stat === undefined ? undefined : /^\d+/.exec(textOf(stat, "stat"))?.[0];
  return rows === undefined || BigInt(rows) > MOST ? undefined : Number(rows);
}

/** An integer the database returned as text, or undefined when it is none. */
function integer(value: unknown): bigint | undefined {
  return typeof value === "string" && /^-?\d+$/.test(value) ? BigInt(value) : undefined;
}

/** The rows of a table, read without a scan, or `unknown`. */
async function rowsOf(query: SqliteQuery, name: string): Promise<Rows> {
  const table = await readTable(query, name);
  if (table.kind !== "table") {
    return UNKNOWN;
  }
  const counted = await statRows(query, table.name);
  if (counted !== undefined) {
    return { rows: counted };
  }
  if (table.withoutRowid) {
    return UNKNOWN;
  }
  // A column named `rowid` that is not the rowid itself would make `max(rowid)` read every row.
  const rowid = ROWID_NAMES.find(
    (one) =>
      !table.columns.some(
        (column) => sameName(column.name, one) && column.name !== table.rowidAlias,
      ),
  );
  if (rowid === undefined) {
    return UNKNOWN;
  }
  // Each in a subquery of its own, so each is one read at an end of the b-tree; as text, so a
  // rowid past 2^53 reaches here whole whatever the driver does with large integers.
  const quoted = quoteIdent(table.name);
  const [row] = await query(
    `select cast((select min(${rowid}) from ${quoted}) as text) as "low", cast((select max(${rowid}) from ${quoted}) as text) as "high"`,
  );
  if (row === undefined || row["high"] === null) {
    return { rows: 0 };
  }
  const low = integer(row["low"]);
  const high = integer(row["high"]);
  if (low === undefined || high === undefined || low < 0n || high > MOST) {
    return UNKNOWN;
  }
  return { rows: Number(high - low + 1n), ceiling: true };
}

/** The tables a plan rewrites, with how many times: once per column it drops. */
function rewritten(plan: EnginePlan): readonly { readonly table: string; times: number }[] {
  const tables: { readonly table: string; times: number }[] = [];
  for (const object of plan.removes) {
    if (object.kind !== "column" || object.of === undefined) {
      continue;
    }
    const of = object.of;
    const known = tables.find((one) => sameName(one.table, of));
    if (known === undefined) {
      tables.push({ table: of, times: 1 });
    } else {
      known.times += 1;
    }
  }
  return tables;
}

/** The database's journal mode now, or undefined when it cannot be read. */
async function journalMode(query: SqliteQuery): Promise<string | undefined> {
  try {
    const [row] = await query("pragma journal_mode");
    return row === undefined ? undefined : textOf(row, "journal_mode").toLowerCase();
  } catch {
    return undefined;
  }
}

/** Whether the owners' table is there; when it cannot be read, as if it were (the most sent). */
async function ownersThere(query: SqliteQuery): Promise<boolean> {
  try {
    return (await readFacetdbTables(query)).owners;
  } catch {
    return true;
  }
}

/**
 * The plan's lock list: none for a plan with nothing to run; else the database's lock, named by
 * `database` (`the file ./app.db`, `the libSQL database at <host>`), then each table the plan
 * rewrites. `overNetwork`: a libSQL server, whose wait is its own and whose statements are round
 * trips.
 */
export async function planLocks(
  plan: EnginePlan,
  step: "install" | "prune",
  database: string,
  query: SqliteQuery,
  overNetwork: boolean,
): Promise<PlanLocks> {
  if (plan.statements.length === 0) {
    return { listed: [] };
  }
  const mode = await journalMode(query);
  // An install on a file puts it in WAL mode before its transaction opens (run.ts).
  const switches = plan.statements.some((statement) => beforeTransaction(statement));
  const held: DatabaseLock = {
    ...(overNetwork ? {} : { waitMs: BUSY_TIMEOUT_MS }),
    readsGoOn: mode === "wal" || switches,
    ...(overNetwork ? { roundTrips: sentInTransaction(plan, await ownersThere(query)) } : {}),
    ...(switches && mode !== "wal" ? { stopKeeps: "the file's switch to WAL" } : {}),
  };
  const whole: PlanLock = {
    step,
    table: database,
    mode: "no writes",
    rows: "none",
    database: held,
  };
  const rewrites: PlanLock[] = [];
  for (const { table, times } of rewritten(plan)) {
    let rows: Rows;
    try {
      rows = await rowsOf(query, table);
    } catch {
      rows = UNKNOWN;
    }
    rewrites.push({
      step,
      table,
      mode: "no writes",
      ...rows,
      ...(times > 1 ? { rewrites: times } : {}),
    });
  }
  return { listed: [whole, ...rewrites] };
}

/** A plan result with its lock list, when it is a plan. */
export async function withLocks(
  result: PlanResult,
  step: "install" | "prune",
  database: string,
  query: SqliteQuery,
  overNetwork: boolean,
): Promise<PlanResult> {
  if (!result.ok) {
    return result;
  }
  const locks = await planLocks(result.plan, step, database, query, overNetwork);
  return { ok: true, plan: { ...result.plan, locks } };
}
