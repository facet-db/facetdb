import { OWNED_MARK, PROJECT_MARK_PREFIX, STATE_HASH_COLUMN, STATUS_COLUMN } from "@facetdb/core";
import {
  readSideTable,
  SIDE_MARK,
  SIDE_MARK_REGEX,
  SIDE_TABLE_SCHEMA,
  sideMarkNames,
  sideMarkProblem,
  sideMarkSql,
  sideReadsSql,
  sideTieGuardSql,
  sideViewName,
} from "../scan/index.ts";
import {
  connectPostgres,
  JOBS_TABLE,
  LOCK_TIMEOUT,
  quoteIdent,
  quoteLiteral,
  quoteTable,
  type SqlClient,
  type SqlConnect,
  type SqlQuery,
  type SqlRow,
} from "../sql/index.ts";
import {
  deleteCursorsSql,
  NOT_A_RESUME_ROW,
  readResumeRows,
  resumeRowsStatements,
  STORE_FUNCTIONS,
  STORE_TABLES,
  STORE_VERSION_TABLE,
  sourceIdOf,
} from "../store/index.ts";
import { type InstalledTable, readInstalled, SCRIPT_HEADER, settingsStatement } from "./catalog.ts";
import {
  type InstallStatement,
  type ProjectRef,
  plain,
  QUEUE_FUNCTIONS,
  queueKeyPrefix,
  type RoleSuffix,
  renderSql,
  SCHEMA_SETTING,
  TABLE_SETTING,
  TRIGGER_FUNCTIONS,
  triggerName,
  workerRole,
} from "./sql.ts";

/**
 * `facetdb uninstall`: prints its SQL, asks for the project name back, and removes what install
 * added to one table: the trigger, the queue entries, the answer and status columns (or the side
 * table and its view), the policies and the worker's rights on the table, and the project marker.
 * What other tables of the database still use stays: the trigger functions while a trigger calls
 * them, the queue while it holds anything else, the marker tables while another table is installed,
 * and every object of a FacetDB store living in the same database. The decision log is the
 * customer's: dropped only with `purge`, and the schema only then and only when nothing is left in
 * it. The worker and enqueue roles are shared by every project on the server and are left in place
 * (removing them is a documented manual step).
 *
 * Every statement is parameter-free (values written as literals outside any `do` body, read inside
 * one through `current_setting`), so the printed script and the statements run are one string.
 */

/** Transaction-local settings that carry the project and source to the `do` blocks. */
const PROJECT_SETTING = "facetdb.uninstall_project";
const SOURCE_SETTING = "facetdb.uninstall_source";

/**
 * SQLSTATE `object_in_use`: the log-only purge's in-transaction re-check raises it when the source
 * became live after the checks before the confirmation (an install committed meanwhile).
 */
const SOURCE_LIVE_STATE = "55006";

/** @deprecated as an export: `EngineTarget` (core) with `postgresEngine.planUninstall`. */
export type UninstallSource = {
  readonly table: string;
  /** Defaults to `public`. */
  readonly schema?: string;
  /**
   * The source's name as the caller's config knows it. It is never compared with the table's name:
   * the log is found through the store's `sources` row `sourceIdOf(project, name)`, the one the
   * worker registers for the source and writes the log under (see `resolveTableLog`).
   */
  readonly name: string;
  /**
   * The caller's project. A table's purge keys the log by the project of the table's owner row; a
   * log-only purge (the owner row is gone) by this one.
   */
  readonly projectId: string;
};

/**
 * What uninstall removes, as the catalog showed it, and which source's log rows `purge` deletes:
 * `sourceId` is the id already resolved against the store, or undefined when no source was found
 * (the script then has no `delete` of the log at all). `resumeOf` is the source's store id
 * (`sourceIdOf` of the table's project and the source's name), whose resume rows in
 * `facetdb.cursors` go with or without a purge.
 */
export type UninstallTarget = Pick<
  InstalledTable,
  "schema" | "table" | "project" | "marked" | "sideColumns" | "viewMarked" | "sideTriggers"
> & { readonly sourceId: string | undefined; readonly resumeOf: string };

/**
 * The source's decision log as resolved against the store: `found` names the id its rows are
 * written under and how many rows it holds; `not-found` lists the names the store holds instead
 * (the table's project's sources, or for a log-only purge every source of that kind).
 *
 * @deprecated as an export: the `log` objects among the engine plan's removes and keeps.
 */
export type SourceLog =
  | {
      readonly status: "found";
      /** The name the caller gave. */
      readonly given: string;
      readonly sourceId: string;
      readonly decisions: number;
      readonly versions: number;
    }
  | {
      readonly status: "not-found";
      readonly given: string;
      readonly found: readonly string[];
      /** Decisions the log holds under the given name with no registration (0: never logged). */
      readonly logged: number;
    };

/** Another source of the project whose log a purge leaves (an earlier name of this table's?). */
export type OtherSourceLog = { readonly source: string; readonly decisions: number };

/** Why the project's marker row stays after this script; any one keeps it. */
export type ProjectKeptBy =
  /** Another table of the project is still installed in this database. */
  | "another-table"
  /** The store holds a source, a credential or an API key (of any project). */
  | "store-in-use"
  /** The project's spending: its usage, reservations or alert marks. */
  | "usage"
  | "heartbeats"
  /** An unfinished backfill cursor that names no source (from an earlier version), so it keeps every project. */
  | "cursors"
  /** Records of one of the project's store sources. */
  | "records"
  /** Webhooks and plugin actions of the project neither delivered nor given up (retried for 24 hours). */
  | "pending-deliveries";

/** The command that deletes a log left behind by a plain uninstall, once nothing uses its source. */
export type LogOnlyPurge = { readonly source: string; readonly command: string };

/** A plugin's action still to be delivered from the outbox (a row that names a plugin and no endpoint), counted. */
export type PendingAction = {
  readonly plugin: string;
  readonly action: string;
  readonly count: number;
};

/** A table of the `facetdb` schema found in the database, by its bare name, and its rows. */
export type TableRows = { readonly name: string; readonly rows: number };

/** An installed table other than the one uninstalled, as `schema.table`, with its project. */
export type OtherTable = {
  readonly name: string;
  readonly schema: string;
  readonly projectId: string;
};

/**
 * A table by schema and name, as a run of several uninstalls names its other tables.
 *
 * @deprecated as an export: core's `UninstallOptions.alsoUninstalling` takes `EngineTarget`s.
 */
export type TableName = { readonly schema: string; readonly table: string };

/** What the script removes from the table itself, each only when the catalog shows it there. */
export type TableRemoval = {
  /** FacetDB's marked columns on the table (inline mode). */
  readonly columns: readonly string[];
  /** The side table, as `schema.table`, in side-table mode. */
  readonly sideTable: string | undefined;
  /** FacetDB's marked view beside the table, as `schema.view`. */
  readonly view: string | undefined;
  /**
   * FacetDB's triggers on the table, as the catalog shows them: the change capture's, and in
   * side-table mode the three that take a deleted, truncated or re-keyed record's answers.
   */
  readonly triggers: readonly string[];
  /** FacetDB's row-level policies on the table. */
  readonly policies: readonly string[];
  /** Whether the worker login exists, so its rights on the table are revoked. */
  readonly workerGrants: boolean;
  /** Whether the worker loses its usage on the table's schema (no other installed table in it). */
  readonly schemaUsage: boolean;
};

/**
 * What the script does beyond the printed SQL, as read from the database before it runs (the script
 * decides again at run time; these are for the words the CLI prints).
 *
 * @deprecated as an export: the removes, keeps, notes and `confirm` of the `EnginePlan` that
 * `postgresEngine.planUninstall` returns; the engine module's header maps every field.
 */
export type UninstallPlan = {
  /** `table` uninstalls an installed table; `log-only` only purges a log its earlier uninstall left. */
  readonly mode: "table" | "log-only";
  readonly schema: string;
  readonly table: string;
  /** The project whose marker the script may remove: the table's, or the purged source's. */
  readonly projectId: string;
  /**
   * The name the confirmation must have typed back: the project's name for a table, the source's
   * for a log-only purge.
   */
  readonly confirmName: string;
  /** What the script removes from the table; undefined for a log-only purge (nothing is left on it). */
  readonly tableRemoval: TableRemoval | undefined;
  /** Whether `--purge` was asked. The log's rows are deleted only when it was and `log` is found. */
  readonly purge: boolean;
  readonly log: SourceLog;
  /**
   * Whether the decision log's tables (`facetdb.decisions`, `facetdb.question_set_versions`) are
   * dropped: only by a purge, once no row of any source is left in them and no store uses them.
   */
  readonly logTablesDropped: boolean;
  /** Empty: the project's marker row goes. Otherwise every reason it stays. */
  readonly projectKeptBy: readonly ProjectKeptBy[];
  /**
   * Whether the store's shared tables (usage, alerts and their history, heartbeats, cursors,
   * records, the webhook outbox, the projects) are dropped: only when no project, no installed
   * table, no store use and no pending delivery is left.
   */
  readonly sharedTablesDropped: boolean;
  /**
   * The sweep's tables (`SWEPT_TABLES`) in this database now, by bare name, in the order the sweep
   * drops them: with `sharedTablesDropped` each one goes, whatever the store. No row count: the
   * script deletes from some of them before the sweep (the purged registration, the project's
   * heartbeats, a source's resume rows), so a count read now would not be the one dropped.
   */
  readonly storeTables: readonly string[];
  /** The sweep's functions (`SWEPT_FUNCTIONS`) in this database now, by signature. */
  readonly storeFunctions: readonly string[];
  /** Whether `facetdb.projects` is in this database now: the plan names its drop only then. */
  readonly projectsTableHere: boolean;
  /**
   * The decision log's tables in this database now, with their rows. With the store elsewhere they
   * are a store's that DATABASE_URL does not name, and no statement of the plan drops them.
   */
  readonly logTablesHere: readonly TableRows[];
  /** Whether `facetdb.table_owners` is there and dropped: no installed table and no store use is left. */
  readonly markerTablesDropped: boolean;
  /**
   * Whether `facetdb.jobs` is there and dropped: as the marker table, and only while it holds no
   * other table's entry and no trigger anywhere calls a function that writes to it.
   */
  readonly jobsTableDropped: boolean;
  /** Whether any enqueue trigger function goes (`queueFunctionsGoing` is not empty). */
  readonly queueFunctionsDropped: boolean;
  /**
   * The enqueue trigger functions that go, by name: each one no trigger outside this run calls,
   * as the script's cleanup drops them one by one.
   */
  readonly queueFunctionsGoing: readonly string[];
  /** Queued jobs of tables outside this run; any keeps `facetdb.jobs`. */
  readonly queuedElsewhere: number;
  /**
   * Tables outside this run (`schema.table`) with a trigger calling the enqueue functions, owner
   * row or not: each keeps those functions, `facetdb.jobs` and so the schema.
   */
  readonly queueTriggers: readonly string[];
  /** Whether the `facetdb` schema goes too: a purge that leaves nothing in it. */
  readonly schemaDropped: boolean;
  /**
   * The schemas whose usage the worker login loses by the end of the run: each table's of the run,
   * once no installed table outside the run is in it (`tableRemoval.schemaUsage` is this script's).
   */
  readonly schemaUsageRevoked: readonly string[];
  /**
   * The installed tables other than this one (and the other tables of this run), of any project;
   * any keeps the shared tables.
   */
  readonly otherTables: readonly OtherTable[];
  /** The other projects of the store; any keeps the shared tables. */
  readonly otherProjects: readonly string[];
  /**
   * Deliveries of the project still pending, webhooks and plugin actions; they and their project
   * row stay.
   */
  readonly pendingDeliveries: number;
  /** The plugin actions among `pendingDeliveries`, by plugin and action (none before store migration 9). */
  readonly pendingActions: readonly PendingAction[];
  /** Webhook deliveries of other projects still pending; any keeps the shared tables. */
  readonly pendingElsewhere: number;
  /** After a plain uninstall that leaves a log nothing else uses, the command that deletes it. */
  readonly logOnlyPurge: LogOnlyPurge | undefined;
  /**
   * The run keys of unfinished backfill cursors that name no source (written by an earlier version;
   * they keep every project and the shared tables).
   */
  readonly unfinishedCursors: readonly string[];
  /**
   * The run keys of the source's resume rows in `facetdb.cursors`, which the script deletes with or
   * without a purge; empty with the store elsewhere, where the CLI's store door reads them.
   */
  readonly resumeRows: readonly string[];
  /** With `--purge`: the project's other sources whose logs stay (none deleted but `log`'s). */
  readonly otherSourceLogs: readonly OtherSourceLog[];
  /** FacetDB objects the script leaves in place on purpose (an orphan side table), as `schema.table`. */
  readonly leftInPlace: readonly string[];
};

/**
 * Install now creates the store's tables in every database it touches, so their presence says
 * nothing; a store is in use when a plugin or API source, a stored credential or an API key lives in
 * it. The `do` blocks that care declare `in_use` with this prelude (the tables are read through
 * `execute`, since an install from before the store was part of the script has none of them).
 */
const IN_USE_TABLES = ["sources", "credentials", "api_keys"] as const;

const IN_USE_DECLARE = `declare
  in_use boolean := false;
  t text;
begin
  foreach t in array array[${IN_USE_TABLES.map(quoteLiteral).join(", ")}] loop
    if to_regclass(format('facetdb.%I', t)) is not null then
      execute format('select exists (select 1 from facetdb.%I)', t) into in_use;
      exit when in_use;
    end if;
  end loop;`;

const STORE_ABSENT = "not in_use";

/** The decision log's two tables: never the sweep's; only a purge that leaves them empty drops them. */
export const LOG_TABLES: readonly string[] = ["decisions", "question_set_versions"];

/**
 * The store's tables the sweep drops (`sharedTablesStatement`), in the order it drops them
 * (`STORE_TABLES`' order, referencing before referenced): every store table but the decision log's
 * two, which are the customer's, and the queue and the project register, which the source's
 * database keeps and their own statements drop; then the version table. The sweep's drop loops over
 * this list and the forecast reads the same list from the catalog (`presentTables`), so the plan
 * names exactly the tables the statement drops, a table a later migration adds to `STORE_TABLES`
 * included, whatever the store.
 */
export const SWEPT_TABLES: readonly string[] = [
  ...STORE_TABLES.filter(
    (name) => !LOG_TABLES.includes(name) && name !== "jobs" && name !== "projects",
  ),
  STORE_VERSION_TABLE,
];

/** The store's functions the sweep drops after its tables, by signature, as the forecast reads them. */
export const SWEPT_FUNCTIONS: readonly string[] = STORE_FUNCTIONS;

/**
 * What a drop of the run-wide cleanup says when an object depends on what it drops (a customer's
 * view on a store table, a foreign key to it): the `%`s are the object and Postgres's own detail,
 * which names the dependent object.
 */
const DEPENDENT_REASON =
  "% was not dropped, because another object depends on it (%): drop or change that object, then run facetdb uninstall again; nothing was changed";

/**
 * What such a drop says when it waited past the script's `lock_timeout`: the `%` is the object.
 * Both end in "; nothing was changed", which is this script's own truth and which the CLI takes off
 * when an earlier table of the run was already removed (`withoutNothingDone`).
 */
const LOCKED_REASON = `% was not dropped: another session held a lock on it for more than ${LOCK_TIMEOUT}, so run facetdb uninstall again once that session has finished; nothing was changed`;

/**
 * One drop of the run-wide cleanup, inside a `do` block that declares `v_blocked text`: an object
 * that depends on what it drops, or a lock held past the script's `lock_timeout`, stops the whole
 * script with `object_in_use` and words naming the object and what blocked it; the transaction
 * rolls back whole, so nothing is left half-dropped. `statement` and `object` (an SQL text
 * expression naming what is dropped) are this module's constants.
 */
function dropOrStop(statement: string, object: string): string {
  return `begin
      ${statement};
    exception
      when dependent_objects_still_exist then
        get stacked diagnostics v_blocked = pg_exception_detail;
        raise exception ${quoteLiteral(DEPENDENT_REASON)}, ${object}, replace(v_blocked, E'\\n', '; ')
          using errcode = 'object_in_use';
      when lock_not_available then
        raise exception ${quoteLiteral(LOCKED_REASON)}, ${object} using errcode = 'object_in_use';
    end`;
}

/** The project's own state in the store, by table and the column naming the project. */
const PROJECT_STATE: readonly (readonly [table: string, column: string, kept: ProjectKeptBy])[] = [
  ["usage", "project_id", "usage"],
  ["usage_reservations", "project_id", "usage"],
  ["usage_alerts", "project_id", "usage"],
  ["heartbeats", "project", "heartbeats"],
];

/**
 * A webhook or a plugin's action still to be delivered: neither delivered nor given up. An action
 * row closed untried (superseded by a later one, or closed by its runner) carries `gave_up_at` too,
 * so it is not pending, and this reads the same on a store from before migration 9.
 */
const PENDING_DELIVERY = "delivered_at is null and gave_up_at is null";

/**
 * A backfill cursor that names no source and that a run would resume from (a finished one restarts
 * from the top anyway): one written by an earlier version, which keeps every project. A source's
 * resume rows (its backfills', its change stream's token, its Change Tracking version) are not:
 * they go with the source's own uninstall (`resumeRowsStatements`).
 */
const UNFINISHED_CURSOR = `not done and ${NOT_A_RESUME_ROW}`;

/**
 * The tables a polling install marked: no owner row names them, and their worker reads them through
 * the same login and the same schema usage, so a schema that holds one keeps the worker's usage.
 * All its text is constant, so the script's `do` block can hold it.
 */
const POLLED_TABLES = `select n.nspname::text as schema, c.relname::text as name
  from pg_catalog.pg_attribute a
  join pg_catalog.pg_class c on c.oid = a.attrelid
  join pg_catalog.pg_namespace n on n.oid = c.relnamespace
 where a.attname = ${quoteLiteral(STATE_HASH_COLUMN)} and a.attnum > 0 and not a.attisdropped
   and c.relkind in ('r', 'p')
   and (pg_catalog.col_description(a.attrelid, a.attnum) = ${quoteLiteral(OWNED_MARK)}
        or starts_with(pg_catalog.col_description(a.attrelid, a.attnum), ${quoteLiteral(PROJECT_MARK_PREFIX)}))`;

/** The schemas holding a polled table other than `except` (`schema.table`), as the forecasts read them. */
async function polledSchemas(query: SqlQuery, except?: string): Promise<ReadonlySet<string>> {
  return new Set(
    (await query(POLLED_TABLES))
      .filter((row) => `${String(row["schema"])}.${String(row["name"])}` !== except)
      .map((row) => String(row["schema"])),
  );
}

/** The uninstall script for one table, in the order it runs. */
export function uninstallSql(
  source: UninstallTarget,
  options: { readonly purge: boolean; readonly roleSuffix?: RoleSuffix },
): readonly InstallStatement[] {
  const table = quoteTable({ schema: source.schema, name: source.table });
  const sourceSchema = `current_setting('${SCHEMA_SETTING}')`;
  const sourceTable = `current_setting('${TABLE_SETTING}')`;
  const worker = quoteLiteral(workerRole(options.roleSuffix));
  const workerExists = `exists (select 1 from pg_catalog.pg_roles where rolname = ${worker})`;
  const purged = options.purge ? source.sourceId : undefined;
  return [
    ...SCRIPT_HEADER,
    settingsStatement([
      [SCHEMA_SETTING, source.schema],
      [TABLE_SETTING, source.table],
      [PROJECT_SETTING, source.project.id],
      ...(purged === undefined ? [] : [[SOURCE_SETTING, purged] as const]),
    ]),
    // Before anything changes: a log another installed table may share is never purged.
    ...(purged === undefined ? [] : [sharedLogGuardStatement()]),
    // Change capture first, so nothing is queued while the rest goes; then the side-table mode
    // triggers the catalog shows, before the side table and their functions go.
    plain("capture", `drop trigger if exists ${quoteIdent(triggerName(source))} on ${table}`),
    ...source.sideTriggers.map((name) =>
      plain("capture", `drop trigger if exists ${quoteIdent(name)} on ${table}`),
    ),
    plain("grants", `drop policy if exists ${quoteIdent("facetdb_reads")} on ${table}`),
    plain("grants", `drop policy if exists ${quoteIdent("facetdb_writes")} on ${table}`),
    plain(
      "grants",
      `do $$
begin
  if ${workerExists} then
    execute format('revoke all on %I.%I from %I', ${sourceSchema}, ${sourceTable}, ${worker});
  end if;
end $$`,
    ),
    // FacetDB's marked columns only, never with cascade: a view of the customer's on one of them
    // fails the drop and rolls the whole uninstall back, naming the view.
    ...(source.marked.length === 0
      ? []
      : [
          plain(
            "columns",
            `alter table ${table}\n${source.marked
              .map((name) => `  drop column ${quoteIdent(name)}`)
              .join(",\n")}`,
          ),
        ]),
    ...(source.viewMarked
      ? [
          plain(
            "columns",
            `drop view ${quoteTable({ schema: source.schema, name: sideViewName(source.table) })}`,
          ),
        ]
      : []),
    // The side table goes only while it is still this table's as the plan read it: its mark, and
    // its read policy reading this very table by oid; a rename since stops the script.
    ...(source.sideColumns === undefined
      ? []
      : [
          plain("columns", sideTieGuardSql(SIDE_TABLE_SCHEMA, sourceSchema, sourceTable)),
          plain(
            "columns",
            `drop table ${quoteTable({ schema: SIDE_TABLE_SCHEMA, name: `${source.table}_answers` })}`,
          ),
        ]),
    // The table's queue entries (the shared queue keys every table under its own prefix).
    plain(
      "data",
      `delete from ${JOBS_TABLE} where starts_with(record_key, ${quoteLiteral(queueKeyPrefix(source))})`,
    ),
    plain(
      "marker",
      `delete from facetdb.table_owners where table_schema = ${quoteLiteral(source.schema)} and table_name = ${quoteLiteral(source.table)}`,
    ),
    // The worker's usage on the table's schema, when no other installed table is in it: none with
    // an owner row, and none a polling install marked, whose worker reads it too.
    plain(
      "grants",
      `do $$
begin
  if ${workerExists} and ${sourceSchema} <> 'facetdb'
     and not exists (select 1 from facetdb.table_owners where table_schema = ${sourceSchema})
     and not exists (select 1 from (${POLLED_TABLES}) polled where polled.schema = ${sourceSchema}) then
    execute format('revoke usage on schema %I from %I', ${sourceSchema}, ${worker});
  end if;
end $$`,
    ),
    // The log before the marker and the shared tables: the purged source's registration is what
    // kept the store "in use", and with it gone the sweep below can see that nothing is.
    ...(options.purge ? purgeStatements(purged) : []),
    ...resumeRowsDelete(source.resumeOf),
    projectMarkerStatement(),
    // The trigger functions are shared by every table of the database: each goes once no trigger calls it.
    plain(
      "cleanup",
      `do $$
declare
  name text;
  f regprocedure;
  v_blocked text;
begin
  foreach name in array array[${TRIGGER_FUNCTIONS.map(quoteLiteral).join(", ")}] loop
    f := to_regprocedure(format('%I.%I()', 'facetdb', name));
    if f is not null and not exists (select 1 from pg_catalog.pg_trigger t where t.tgfoid = f) then
      ${dropOrStop("execute format('drop function %s', f)", "f::text")};
    end if;
  end loop;
end $$`,
    ),
    sharedTablesStatement(),
    projectsTableStatement(),
    ...(options.purge ? [dropSchemaStatement()] : []),
  ];
}

/**
 * The project marker, when the project has no other table here and no state of its own in the
 * store. A polling-mode source has no table owner but keeps usage and heartbeats under the project,
 * a webhook not yet delivered is retried under it for 24 hours, its store sources' records are
 * the sources' state, and an unfinished backfill cursor names no project at all (so any keeps
 * every project): any of them keeps the row, so the shared tables below still see a project that
 * remains. Every table is looked up first (`to_regclass`):
 * a log-only purge may run after the marker tables are gone.
 */
function projectMarkerStatement(): InstallStatement {
  const project = `current_setting('${PROJECT_SETTING}')`;
  const owned = PROJECT_STATE.map(([table, column]) => quoteLiteral(`${table}:${column}`)).join(
    ", ",
  );
  return plain(
    "marker",
    `do $$
${IN_USE_DECLARE}
  declare
    has_state boolean := false;
  begin
    -- The project's workers' own heartbeat rows: bookkeeping, not state that keeps a
    -- project, so they are deleted whatever else stays. A worker still running puts its row back
    -- at its next beat, and a row of a worker that died would only be taken for an alert.
    if to_regclass('facetdb.worker_heartbeats') is not null then
      delete from facetdb.worker_heartbeats where project = ${project};
    end if;
    foreach t in array array[${owned}] loop
      if to_regclass(format('facetdb.%I', split_part(t, ':', 1))) is not null then
        execute format('select exists (select 1 from facetdb.%I where %I = $1)', split_part(t, ':', 1), split_part(t, ':', 2))
          into has_state using ${project};
        exit when has_state;
      end if;
    end loop;
    if not has_state and to_regclass('facetdb.webhook_outbox') is not null then
      select exists (select 1 from facetdb.webhook_outbox
                      where project_id = ${project} and ${PENDING_DELIVERY})
        into has_state;
    end if;
    if not has_state and to_regclass('facetdb.cursors') is not null then
      select exists (select 1 from facetdb.cursors c where ${UNFINISHED_CURSOR}) into has_state;
    end if;
    if not has_state and to_regclass('facetdb.records') is not null
       and to_regclass('facetdb.sources') is not null then
      select exists (select 1 from facetdb.records r join facetdb.sources s on s.id = r.source_id
                      where s.project_id = ${project}) into has_state;
    end if;
    if not has_state and to_regclass('facetdb.table_owners') is not null then
      select exists (select 1 from facetdb.table_owners o where o.project_id = ${project}) into has_state;
    end if;
    if ${STORE_ABSENT} and not has_state and to_regclass('facetdb.projects') is not null then
      delete from facetdb.projects where id = ${project};
    end if;
  end;
end $$`,
  );
}

/**
 * The queue and the marker tables, once no installed table and no store is left to use them; the
 * store's other tables (`SWEPT_TABLES`) and functions (`SWEPT_FUNCTIONS`) once no project remains
 * and no webhook is still to be delivered. It serves the source's database (the queue and the marks
 * are there whatever the store), so with the store elsewhere it still drops the tables a store that
 * lived in this database left here (moved, or from before the store had its own door): the forecast
 * reads which of them are here, and the plan names each one. Every drop is one of `dropOrStop`'s:
 * what blocks one stops the whole script, in words that name it.
 */
function sharedTablesStatement(): InstallStatement {
  return plain(
    "cleanup",
    `do $$
${IN_USE_DECLARE}
  declare
    owned boolean := false;
    remaining boolean := false;
    pending boolean := false;
    v_blocked text;
  begin
    if to_regclass('facetdb.table_owners') is not null then
      select exists (select 1 from facetdb.table_owners) into owned;
    end if;
    if ${STORE_ABSENT} and not owned then
      -- The queue stays while a trigger anywhere in the database still calls a function that writes
      -- to it (a table whose owner row is gone, or one installed by hand), and while it holds an entry.
      if to_regclass('${JOBS_TABLE}') is not null then
        if not exists (select 1 from ${JOBS_TABLE})
           and not exists (
             select 1 from pg_catalog.pg_trigger t
               join pg_catalog.pg_proc p on p.oid = t.tgfoid
              where p.pronamespace = to_regnamespace('facetdb')
                and p.proname in (${QUEUE_FUNCTIONS.map(quoteLiteral).join(", ")})
                and not t.tgisinternal) then
          ${dropOrStop(`drop table ${JOBS_TABLE}`, "'facetdb.jobs'")};
        end if;
      end if;
      ${dropOrStop("drop table if exists facetdb.table_owners", "'facetdb.table_owners'")};
      -- The store's other tables are shared by every project: they go only when no project remains
      -- (a polling-mode project has no table owner but keeps its usage, cursors and heartbeats), and
      -- never while a webhook is still to be delivered, whoever's it is.
      if to_regclass('facetdb.projects') is not null then
        select exists (select 1 from facetdb.projects) into remaining;
      end if;
      if to_regclass('facetdb.webhook_outbox') is not null then
        select exists (select 1 from facetdb.webhook_outbox where ${PENDING_DELIVERY}) into pending;
      end if;
      if not remaining and not pending then
        foreach t in array array[${SWEPT_TABLES.map(quoteLiteral).join(", ")}] loop
          ${dropOrStop("execute format('drop table if exists facetdb.%I', t)", "format('facetdb.%I', t)")};
        end loop;
        foreach t in array array[${SWEPT_FUNCTIONS.map(quoteLiteral).join(", ")}] loop
          ${dropOrStop("execute format('drop function if exists %s', t)", "t")};
        end loop;
      end if;
    end if;
  end;
end $$`,
  );
}

/**
 * The decision log: the resolved source's rows, its question-set versions (they only explain the
 * log's version numbers) and the set its worker last ran (store migration 8; a reinstalled source's
 * review must not judge by it), its review cards (made from that log: a reinstalled source's record
 * written done at its old hash must find no card left), and its registration in `sources` (the
 * worker's, under the project, as a plugin-kind source; with its log gone it holds nothing; an API
 * or plugin source's registration, `api` or `plugin-source`, is never deleted here). An unresolved
 * source gets no `delete` at all. Then each table, once no row of anyone's is left and no store
 * uses it. Both serve the store: with the store elsewhere, the CLI's store door purges and the
 * engine plans neither.
 */
function purgeStatements(sourceId: string | undefined): readonly InstallStatement[] {
  const source = `current_setting('${SOURCE_SETTING}')`;
  const project = `current_setting('${PROJECT_SETTING}')`;
  const deletes =
    sourceId === undefined
      ? []
      : [
          plain(
            "data",
            `do $$
begin
  if to_regclass('facetdb.decisions') is not null then
    delete from facetdb.decisions where source_id = ${source};
  end if;
  if to_regclass('facetdb.question_set_versions') is not null then
    delete from facetdb.question_set_versions where source_id = ${source};
  end if;
  if to_regclass('facetdb.question_sets_in_force') is not null then
    delete from facetdb.question_sets_in_force where source_id = ${source};
  end if;
  if to_regclass('facetdb.reviews') is not null then
    delete from facetdb.reviews where source_id = ${source};
  end if;
  if to_regclass('facetdb.sources') is not null then
    delete from facetdb.sources where id = ${source} and project_id = ${project} and kind = 'plugin';
  end if;
end $$`,
            "store",
          ),
        ];
  return [
    ...deletes,
    plain(
      "cleanup",
      `do $$
${IN_USE_DECLARE}
  declare
    v_blocked text;
  begin
    if to_regclass('facetdb.decisions') is not null then
      if ${STORE_ABSENT} and not exists (select 1 from facetdb.decisions) then
        ${dropOrStop("drop table facetdb.decisions", "'facetdb.decisions'")};
      end if;
    end if;
    if to_regclass('facetdb.question_set_versions') is not null then
      if ${STORE_ABSENT} and not exists (select 1 from facetdb.question_set_versions) then
        ${dropOrStop("drop table facetdb.question_set_versions", "'facetdb.question_set_versions'")};
      end if;
    end if;
  end;
end $$`,
      "store",
    ),
  ];
}

/**
 * The source's resume rows in `facetdb.cursors` (its backfills' places; a MongoDB or Change
 * Tracking source keeps its token or version there too), with or without a purge: a reinstalled
 * source must start from the top, never from a place its earlier install left. They serve the
 * store: with the store elsewhere, the CLI's store door deletes them.
 */
function resumeRowsDelete(sourceId: string): readonly InstallStatement[] {
  const [setting, remove] = resumeRowsStatements(sourceId);
  return [plain("settings", setting, "store"), plain("data", remove, "store")];
}

/**
 * `facetdb.projects` goes last among the store's tables, after the purge block: once no project
 * remains and nothing that references it is left (the sweep dropped those with it empty).
 */
function projectsTableStatement(): InstallStatement {
  return plain(
    "cleanup",
    `do $$
declare
  v_blocked text;
begin
  -- Two ifs: a condition is planned whole, so a read of facetdb.projects beside its own
  -- to_regclass fails when the table is gone (a log-only purge after an earlier sweep).
  if to_regclass('facetdb.projects') is not null then
    if not exists (select 1 from facetdb.projects)
       and to_regclass('facetdb.table_owners') is null
       and to_regclass('facetdb.sources') is null
       and to_regclass('facetdb.credentials') is null
       and to_regclass('facetdb.api_keys') is null then
      ${dropOrStop("drop table facetdb.projects", "'facetdb.projects'")};
    end if;
  end if;
end $$`,
  );
}

/** The schema, only when empty: a plain drop refuses while anything is in it. */
function dropSchemaStatement(): InstallStatement {
  return plain(
    "cleanup",
    `do $$
begin
  drop schema if exists facetdb;
exception when dependent_objects_still_exist then
  null;
end $$`,
  );
}

/**
 * FacetDB's marks on a table, in any install mode: a marked column (inline or polling), a trigger
 * calling a function of the `facetdb` schema, or its side table, `facetdb.<table>_answers` whose
 * mark names it and whose read policy reads it by oid. `relation` is an SQL expression for the
 * table's `regclass` (a constant of this module, never a user value); shared by the check before
 * the confirmation and the re-check in the transaction.
 */
const installMarks = (relation: string) => `exists (
      select 1 from pg_catalog.pg_attribute a
       where a.attrelid = ${relation} and a.attnum > 0 and not a.attisdropped
         and col_description(a.attrelid, a.attnum) = ${quoteLiteral(OWNED_MARK)})
   or exists (
      select 1 from pg_catalog.pg_trigger t join pg_catalog.pg_proc p on p.oid = t.tgfoid
       where t.tgrelid = ${relation} and not t.tgisinternal
         and p.pronamespace = to_regnamespace('facetdb'))
   or exists (
      select 1 from pg_catalog.pg_class r
        join pg_catalog.pg_namespace rn on rn.oid = r.relnamespace
        join pg_catalog.pg_class s on s.relnamespace = to_regnamespace(${quoteLiteral(SIDE_TABLE_SCHEMA)})
                                  and s.relname = (r.relname || '_answers')::name
       where r.oid = ${relation} and s.relkind in ('r', 'p')
         and obj_description(s.oid, 'pg_class') = ${sideMarkSql("rn.nspname", "r.relname")}
         and exists (${sideReadsSql("s.oid")} and d.refobjid = r.oid))`;

/**
 * The words of a log-only purge refused because another table of the source's project is
 * installed: the store keys a log by project and name (`sourceIdOf`) but does not record which
 * table a source reads, so with its own table's owner row gone, any installed table of the project
 * may be the one the source now reads. Another project's tables never share it. Shared by the
 * check before the confirmation and the guard below.
 */
const sharedLogReason = (source: string, table: string, project: string) =>
  `the decision log of source "${source}" may be shared with ${table} (project ${project}), which is still installed; uninstall that table first, or keep the log. Nothing was changed.`;

/** The words of a purge refused because a live store source (one holding records) writes the log. */
const liveStoreSourceReason = (source: string, project: string) =>
  `the decision log of source "${source}" is shared with the store source "${source}" of project ${project}, which holds records and is live; nothing was changed.`;

/**
 * Every purge's guard, first inside its transaction when it deletes a log: the owner rows are
 * locked (`share` waits for an install in flight and keeps a new one out until the purge commits).
 * Then another live source of the same project that resolves to this log raises `object_in_use`
 * naming it: a store source holding records under the log's id, or, for a log-only purge (this
 * table has no owner row), an installed table of the project, which the source may read now.
 * Another project's tables and sources never resolve to it (their ids carry their project). Its
 * checks are on the source's side (the owner rows), so it runs there whatever the store; a store
 * elsewhere has no `facetdb.records` here, and the store door checks its own.
 */
function sharedLogGuardStatement(): InstallStatement {
  return plain(
    "marker",
    `do $$
declare
  v_schema text := current_setting('${SCHEMA_SETTING}');
  v_table text := current_setting('${TABLE_SETTING}');
  v_project text := current_setting('${PROJECT_SETTING}');
  v_source text := current_setting('${SOURCE_SETTING}');
  v_name text;
  v_owner text;
begin
  if to_regclass('facetdb.sources') is not null then
    select s.name into v_name from facetdb.sources s where s.id = v_source;
  end if;
  v_name := coalesce(v_name, v_source);
  if to_regclass('facetdb.table_owners') is not null then
    lock table facetdb.table_owners in share mode;
    if not exists (select 1 from facetdb.table_owners o
                    where o.table_schema = v_schema and o.table_name = v_table) then
      select format('%I.%I', o.table_schema, o.table_name) into v_owner
        from facetdb.table_owners o
       where o.project_id = v_project
       order by 1
       limit 1;
      if v_owner is not null then
        raise exception '${sharedLogReason("%", "%", "%")}', v_name, v_owner, v_project
          using errcode = 'object_in_use';
      end if;
    end if;
  end if;
  if to_regclass('facetdb.records') is not null then
    if exists (select 1 from facetdb.records r where r.source_id = v_source) then
      raise exception '${liveStoreSourceReason("%", "%")}', v_name, v_name, v_project
        using errcode = 'object_in_use';
    end if;
  end if;
end $$`,
  );
}

/**
 * The log-only purge's checks, again inside its transaction, after every check before the
 * confirmation: the owner rows are locked first (`share` waits for an install in flight, which
 * inserts its owner row, and keeps a new one out until the purge commits), then any sign that the
 * source is live raises `object_in_use` and the whole script rolls back. On the source's side, as
 * the guard above.
 */
function liveRecheckStatement(): InstallStatement {
  return plain(
    "marker",
    `do $$
declare
  v_schema text := current_setting('${SCHEMA_SETTING}');
  v_table text := current_setting('${TABLE_SETTING}');
  v_project text := current_setting('${PROJECT_SETTING}');
  v_source text := current_setting('${SOURCE_SETTING}');
  v_relation regclass := to_regclass(format('%I.%I', v_schema, v_table));
begin
  if to_regclass('facetdb.table_owners') is not null then
    lock table facetdb.table_owners in share mode;
    if exists (select 1 from facetdb.table_owners o
                where o.table_schema = v_schema and o.table_name = v_table) then
      raise exception 'the decision log of source "%" is live again: %.% is now installed for its project; nothing was changed', v_source, v_schema, v_table
        using errcode = 'object_in_use';
    end if;
  end if;
  if v_relation is not null and (${installMarks("v_relation")}) then
    raise exception 'the decision log of source "%" is live again: %.% has FacetDB columns or a trigger; nothing was changed', v_source, v_schema, v_table
      using errcode = 'object_in_use';
  end if;
  if to_regclass('facetdb.records') is not null then
    if exists (select 1 from facetdb.records r where r.source_id = v_source) then
      raise exception 'the decision log of source "%" is live again: the store holds records for it; nothing was changed', v_source
        using errcode = 'object_in_use';
    end if;
  end if;
end $$`,
  );
}

/**
 * The script of a log-only purge: the table was uninstalled earlier (its owner row is gone), so
 * after the re-check only the source's log (its rows, versions and registration) is deleted, and
 * what that leaves unused goes as after an uninstall: the project marker, the shared tables, the
 * schema.
 */
function logOnlyPurgeSql(target: {
  readonly schema: string;
  readonly table: string;
  readonly projectId: string;
  readonly sourceId: string;
}): readonly InstallStatement[] {
  return [
    ...SCRIPT_HEADER,
    settingsStatement([
      [SCHEMA_SETTING, target.schema],
      [TABLE_SETTING, target.table],
      [PROJECT_SETTING, target.projectId],
      [SOURCE_SETTING, target.sourceId],
    ]),
    liveRecheckStatement(),
    sharedLogGuardStatement(),
    ...purgeStatements(target.sourceId),
    // An uninstall from an earlier version left them: they go with the log the purge deletes.
    ...resumeRowsDelete(target.sourceId),
    projectMarkerStatement(),
    sharedTablesStatement(),
    projectsTableStatement(),
    dropSchemaStatement(),
  ];
}

/**
 * @deprecated as an export: `EngineTarget` and core's `UninstallOptions` with
 * `postgresEngine.planUninstall`.
 */
export type UninstallOptions = {
  /** The admin connection string; used for this call and not retained. */
  readonly adminUrl: string;
  readonly source: UninstallSource;
  /** Also delete the source's decision log, and the schema when nothing is left in it. */
  readonly purge?: boolean;
  /** Receives the complete script before anything is asked or run. */
  readonly print: (sql: string) => void;
  /**
   * Asks for the project's name back, after the script is printed, and returns what was typed;
   * anything else runs nothing. The CLI wires it to the terminal.
   */
  readonly confirm: (request: { readonly project: ProjectRef }) => Promise<string>;
  /** Print and stop: nothing is asked and nothing runs. */
  readonly dryRun?: boolean;
  /**
   * The other tables a caller uninstalls in the same run (before or after this one): the plan
   * counts them as gone, so it says what the whole run leaves. The script is not changed by it; it
   * decides again at run time from what is installed then.
   */
  readonly alsoUninstalling?: readonly TableName[];
  readonly connect?: SqlConnect;
  /** The install's own role names (`RoleSuffix`); tests only. */
  readonly roleSuffix?: RoleSuffix;
};

/**
 * @deprecated as an export: the `PlanResult` of `postgresEngine.planUninstall` and the `RunResult`
 * of `run`.
 */
export type UninstallResult =
  | {
      readonly ok: true;
      readonly statements: readonly InstallStatement[];
      readonly sql: string;
      /** False on a dry run. */
      readonly applied: boolean;
      readonly plan: UninstallPlan;
      /**
       * What the caller must be told besides the script: which source's log the purge deletes (or
       * why it deletes none), the log a plain uninstall leaves, pending webhook deliveries, and
       * objects left in place on purpose.
       */
      readonly notes: readonly string[];
    }
  | {
      /** Nothing was changed. The reason says why and what to do. */
      readonly ok: false;
      readonly reason: string;
    };

const flag = (rows: readonly SqlRow[]) => rows[0]?.["present"] === true;

const relationPresent = async (query: SqlQuery, name: string) =>
  flag(await query(`select to_regclass($1) is not null as present`, [name]));

/**
 * How many rows of a store table match a condition, 0 while the store has no such table. The
 * table and the condition are this module's constants; values travel as parameters.
 */
async function storeRows(
  query: SqlQuery,
  table: string,
  condition: string,
  params: readonly unknown[] = [],
): Promise<number> {
  if (!(await relationPresent(query, `facetdb.${table}`))) {
    return 0;
  }
  const rows = await query(
    `select count(*)::int as n from facetdb.${quoteIdent(table)} where ${condition}`,
    params,
  );
  return Number(rows[0]?.["n"]);
}

/**
 * The project's pending plugin actions, named by their plugin and action where a webhook is counted
 * by its endpoint: a row that names a plugin and no endpoint is an action, as the outbox reads it
 * (the built-in webhook's rows name their plugin and an endpoint: webhooks). None while the outbox
 * has no `plugin` column (a store from before migration 9).
 */
async function pendingActionsOf(query: SqlQuery, project: string): Promise<PendingAction[]> {
  const hasPlugin = flag(
    await query(
      `select exists (select 1 from pg_catalog.pg_attribute
                       where attrelid = to_regclass('facetdb.webhook_outbox') and attname = 'plugin'
                         and attnum > 0 and not attisdropped) as present`,
    ),
  );
  if (!hasPlugin) {
    return [];
  }
  const rows = await query(
    `select plugin, action, count(*)::int as n from facetdb.webhook_outbox
      where project_id = $1 and ${PENDING_DELIVERY} and plugin is not null and endpoint is null
      group by plugin, action
      order by plugin, action`,
    [project],
  );
  return rows.map((row) => ({
    plugin: String(row["plugin"]),
    action: String(row["action"]),
    count: Number(row["n"]),
  }));
}

/** Whether `facetdb.table_owners` has a row for the table: the mark that install claimed it. */
async function hasOwnerRow(query: SqlQuery, schema: string, table: string): Promise<boolean> {
  return (
    (await storeRows(query, "table_owners", "table_schema = $1 and table_name = $2", [
      schema,
      table,
    ])) > 0
  );
}

const INSTALL_MARKS = `select ${installMarks("c.relation")} as present
  from (select to_regclass(format('%I.%I', $1::text, $2::text)) as relation) c
 where c.relation is not null`;

/** Whether the table carries anything of a FacetDB install, in any mode, owner row or not. */
async function hasInstallMarks(query: SqlQuery, schema: string, table: string): Promise<boolean> {
  return flag(await query(INSTALL_MARKS, [schema, table]));
}

/** A source of the store as uninstall sees it. */
type StoreSource = {
  readonly id: string;
  readonly name: string;
  readonly projectId: string;
  /** A store-backed source (plugin or API) keeps records; a database table's source never does. */
  readonly hasRecords: boolean;
};

/**
 * The store's plugin-kind sources matching `condition` (on `s`): a database table's source is
 * registered as one by the worker and backfill, its log written under its id. API sources are never
 * a table's and are not listed, and neither are plugin sources (`plugin-source`; store migration
 * 9): their records, log and cursor are the store's, never a table to uninstall, and no table's
 * purge resolves to them, as none resolves to an API source's.
 */
async function pluginSources(
  query: SqlQuery,
  condition: string,
  params: readonly unknown[],
): Promise<readonly StoreSource[]> {
  if (!(await relationPresent(query, "facetdb.sources"))) {
    return [];
  }
  const records = (await relationPresent(query, "facetdb.records"))
    ? "exists (select 1 from facetdb.records r where r.source_id = s.id)"
    : "false";
  const rows = await query(
    `select s.id, s.name, s.project_id, ${records} as has_records
       from facetdb.sources s where s.kind = 'plugin' and ${condition} order by s.name, s.id`,
    params,
  );
  return rows.map((row) => ({
    id: String(row["id"]),
    name: String(row["name"]),
    projectId: String(row["project_id"]),
    hasRecords: row["has_records"] === true,
  }));
}

type LogCounts = { readonly decisions: number; readonly versions: number };

/** How many rows of a source's decision log, and of its question-set versions, a purge deletes. */
async function logCounts(query: SqlQuery, sourceId: string): Promise<LogCounts> {
  return {
    decisions: await storeRows(query, "decisions", "source_id = $1", [sourceId]),
    versions: await storeRows(query, "question_set_versions", "source_id = $1", [sourceId]),
  };
}

/**
 * The log of an installed table's source: the store's `sources` row `sourceIdOf(project, name)` of
 * the table's project and the name given, as the worker registered it, and not a store-backed
 * source (no records). Never a name compared with the table's: `facetdb init` may name a source
 * `t_listings` or lowercase it, and a source may be renamed.
 */
async function resolveTableLog(
  query: SqlQuery,
  installed: InstalledTable,
  given: string,
): Promise<SourceLog> {
  const id = sourceIdOf(installed.project.id, given);
  const candidates = await pluginSources(query, "s.project_id = $1", [installed.project.id]);
  const match = candidates.find((source) => source.id === id && !source.hasRecords);
  if (match === undefined) {
    return {
      status: "not-found",
      given,
      found: candidates.map((source) => source.name),
      logged: await storeRows(query, "decisions", "source_id = $1", [id]),
    };
  }
  return { status: "found", given, sourceId: match.id, ...(await logCounts(query, match.id)) };
}

/**
 * The project's other plugin-kind sources (no records) whose logs hold decisions: a purge leaves
 * them, and one may be this table's source under an earlier name (a rename registers a new row).
 */
async function otherSourceLogs(
  query: SqlQuery,
  projectId: string,
  sourceId: string,
): Promise<readonly OtherSourceLog[]> {
  const others = (
    await pluginSources(query, "s.project_id = $1 and s.id <> $2", [projectId, sourceId])
  ).filter((source) => !source.hasRecords);
  const logs: OtherSourceLog[] = [];
  for (const source of others) {
    const decisions = await storeRows(query, "decisions", "source_id = $1", [source.id]);
    if (decisions > 0) {
      logs.push({ source: source.name, decisions });
    }
  }
  return logs;
}

/**
 * An installed table of the source's project other than this one, in any schema: while one
 * exists, a log-only purge's source may be live on it (`sharedLogReason`) and the purge waits.
 */
async function otherInstalledTable(
  query: SqlQuery,
  target: { readonly schema: string; readonly table: string; readonly projectId: string },
): Promise<string | undefined> {
  if (!(await relationPresent(query, "facetdb.table_owners"))) {
    return undefined;
  }
  const rows = await query(
    `select format('%I.%I', table_schema, table_name) as name from facetdb.table_owners
      where project_id = $3 and not (table_schema = $1 and table_name = $2)
      order by 1 limit 1`,
    [target.schema, target.table, target.projectId],
  );
  const row = rows[0];
  return row === undefined ? undefined : String(row["name"]);
}

/** What a log-only purge acts on, or why it cannot. */
type LogOnlyTarget =
  | { readonly ok: true; readonly projectId: string; readonly log: SourceLog & { status: "found" } }
  | { readonly ok: false; readonly reason: string };

const listed = (names: readonly string[]) => (names.length === 0 ? "none" : names.join(", "));

/**
 * The source of a log-only purge, when the table's owner row is gone: the plugin-kind source
 * `sourceIdOf(project, name)` of the caller's project. It is refused while anything may still
 * write its log: a store source's records, or another installed table of the project (the store
 * does not record which table a source reads). The log must hold something. The transaction
 * checks the same again (`liveRecheckStatement`, `sharedLogGuardStatement`).
 */
async function resolveLogOnlyTarget(
  query: SqlQuery,
  source: UninstallSource,
  schema: string,
  label: string,
): Promise<LogOnlyTarget> {
  const given = source.name;
  const notInstalled = `FacetDB is not installed on ${label} (facetdb.table_owners has no row for it)`;
  const [match] = await pluginSources(query, "s.id = $1", [sourceIdOf(source.projectId, given)]);
  if (match === undefined) {
    const found = (await pluginSources(query, "s.project_id = $1", [source.projectId])).map(
      (s) => s.name,
    );
    return {
      ok: false,
      reason: `${notInstalled}, and the FacetDB store registers no source named "${given}" of project ${source.projectId} whose decision log could be purged (sources found: ${listed(found)}). Check the source's name, table and schema.`,
    };
  }
  if (match.hasRecords) {
    return {
      ok: false,
      reason: `${notInstalled}, and the source "${given}" is a live store source (it holds records); its decision log is not purged through a table.`,
    };
  }
  const other = await otherInstalledTable(query, {
    schema,
    table: source.table,
    projectId: match.projectId,
  });
  if (other !== undefined) {
    return { ok: false, reason: sharedLogReason(given, other, match.projectId) };
  }
  const counts = await logCounts(query, match.id);
  if (counts.decisions + counts.versions === 0) {
    return {
      ok: false,
      reason: `${notInstalled}, and the decision log holds nothing for source "${given}"; there is nothing to purge.`,
    };
  }
  return {
    ok: true,
    projectId: match.projectId,
    log: { status: "found", given, sourceId: match.id, ...counts },
  };
}

/**
 * A log-only purge's checks when the FacetDB store is another database: only the source's side is
 * here, so only another installed table of the caller's project refuses it, in the same words. The
 * log is the one the worker writes under `sourceIdOf(project, name)`; the CLI's store door finds
 * and counts it in the store and deletes it after this run, so its counts are not read here.
 */
async function sourceSideLogOnlyTarget(
  query: SqlQuery,
  source: UninstallSource,
  schema: string,
): Promise<LogOnlyTarget> {
  const other = await otherInstalledTable(query, {
    schema,
    table: source.table,
    projectId: source.projectId,
  });
  if (other !== undefined) {
    return { ok: false, reason: sharedLogReason(source.name, other, source.projectId) };
  }
  return {
    ok: true,
    projectId: source.projectId,
    log: {
      status: "found",
      given: source.name,
      sourceId: sourceIdOf(source.projectId, source.name),
      decisions: 0,
      versions: 0,
    },
  };
}

/** The store as the script will find it, read before it runs. */
type StoreForecast = Pick<
  UninstallPlan,
  | "projectKeptBy"
  | "sharedTablesDropped"
  | "logTablesDropped"
  | "otherTables"
  | "otherProjects"
  | "pendingDeliveries"
  | "pendingActions"
  | "pendingElsewhere"
  | "unfinishedCursors"
  | "markerTablesDropped"
  | "jobsTableDropped"
  | "queueFunctionsDropped"
  | "queueFunctionsGoing"
  | "queuedElsewhere"
  | "queueTriggers"
  | "schemaDropped"
  | "storeTables"
  | "storeFunctions"
  | "projectsTableHere"
  | "logTablesHere"
>;

/**
 * Which of the `facetdb` schema's tables named are in the database, in the order given. The names
 * are this module's constants.
 */
async function presentTables(
  query: SqlQuery,
  names: readonly string[],
): Promise<readonly string[]> {
  const here: string[] = [];
  for (const name of names) {
    if (await relationPresent(query, `facetdb.${quoteIdent(name)}`)) {
      here.push(name);
    }
  }
  return here;
}

/** Which of the functions named by signature are in the database, in the order given. */
async function presentFunctions(
  query: SqlQuery,
  signatures: readonly string[],
): Promise<readonly string[]> {
  const here: string[] = [];
  for (const signature of signatures) {
    const rows = await query("select to_regprocedure($1) is not null as present", [signature]);
    if (flag(rows)) {
      here.push(signature);
    }
  }
  return here;
}

/** The tables, owner row or not, with a trigger calling a function that writes to the queue. */
const QUEUE_TRIGGERS = `select distinct n.nspname as schema, c.relname as name
  from pg_catalog.pg_trigger t
  join pg_catalog.pg_proc p on p.oid = t.tgfoid
  join pg_catalog.pg_class c on c.oid = t.tgrelid
  join pg_catalog.pg_namespace n on n.oid = c.relnamespace
 where p.pronamespace = to_regnamespace('facetdb')
   and p.proname in (${QUEUE_FUNCTIONS.map(quoteLiteral).join(", ")})
   and not t.tgisinternal
 order by 1, 2`;

/**
 * Each enqueue function there is, with each table whose trigger calls it (none: one row with a
 * null schema and table), as the cleanup's own test reads it (`pg_trigger.tgfoid`).
 */
const QUEUE_FUNCTION_CALLERS = `select p.proname::text as name, n.nspname::text as schema, c.relname::text as table
  from pg_catalog.pg_proc p
  left join pg_catalog.pg_trigger t on t.tgfoid = p.oid
  left join pg_catalog.pg_class c on c.oid = t.tgrelid
  left join pg_catalog.pg_namespace n on n.oid = c.relnamespace
 where p.pronamespace = to_regnamespace('facetdb')
   and p.proname in (${TRIGGER_FUNCTIONS.map(quoteLiteral).join(", ")})
 order by 1, 2, 3`;

const inRun = (run: readonly TableName[], schema: string, table: string) =>
  run.some((item) => item.schema === schema && item.table === table);

/**
 * The rows of a store table matching `condition`, ordered by the first column selected; none while
 * the store has no such table. The table, selection and condition are this module's constants.
 */
async function storeNames(
  query: SqlQuery,
  table: string,
  select: string,
  condition: string,
  params: readonly unknown[],
): Promise<readonly SqlRow[]> {
  if (!(await relationPresent(query, `facetdb.${table}`))) {
    return [];
  }
  return query(
    `select ${select} from facetdb.${quoteIdent(table)} where ${condition} order by 1`,
    params,
  );
}

/**
 * What the marker, purge and sweep blocks will decide, read before the script runs: the same
 * conditions on the same tables, with the purged source's registration and log rows (which the
 * script deletes first) already discounted. `schema`/`table` is the table whose owner row the
 * script deletes; `alsoUninstalling` are the other tables of the caller's run, counted as gone,
 * so the forecast is the run's.
 */
async function forecastStore(
  query: SqlQuery,
  target: {
    readonly schema: string;
    readonly table: string;
    readonly projectId: string;
    readonly purge: boolean;
    readonly purgedSourceId: string | undefined;
    readonly alsoUninstalling: readonly TableName[];
    /**
     * Whether the store is this database (`UninstallDraftOptions.store`): otherwise the plan holds
     * no purge statement, so the log's tables found here stay, and keep the schema.
     */
    readonly store: boolean;
  },
): Promise<StoreForecast> {
  const project = target.projectId;
  const run: readonly TableName[] = [
    { schema: target.schema, table: target.table },
    ...target.alsoUninstalling,
  ];
  const otherTables = (
    await storeNames(
      query,
      "table_owners",
      "table_schema || '.' || table_name as name, project_id, table_schema, table_name",
      "true",
      [],
    )
  )
    .filter((row) => !inRun(run, String(row["table_schema"]), String(row["table_name"])))
    .map((row) => ({
      name: String(row["name"]),
      schema: String(row["table_schema"]),
      projectId: String(row["project_id"]),
    }));
  const queueTriggers = (await query(QUEUE_TRIGGERS))
    .filter((row) => !inRun(run, String(row["schema"]), String(row["name"])))
    .map((row) => `${String(row["schema"])}.${String(row["name"])}`);
  // The queue's entries of every table of the run go with their tables.
  const runEntries = run
    .map((item) => `starts_with(record_key, ${quoteLiteral(queueKeyPrefix(item))})`)
    .join(" or ");
  const queuedElsewhere = (await relationPresent(query, JOBS_TABLE))
    ? Number(
        (
          await query(`select count(*)::int as n from ${JOBS_TABLE} where not (${runEntries})`)
        )[0]?.["n"],
      )
    : 0;
  const sources =
    (await storeRows(query, "sources", "true")) - (target.purgedSourceId === undefined ? 0 : 1);
  const inUse =
    sources > 0 ||
    (await storeRows(query, "credentials", "true")) > 0 ||
    (await storeRows(query, "api_keys", "true")) > 0;
  const pendingDeliveries = await storeRows(
    query,
    "webhook_outbox",
    `project_id = $1 and ${PENDING_DELIVERY}`,
    [project],
  );
  const pendingActions = pendingDeliveries === 0 ? [] : await pendingActionsOf(query, project);
  const keptBy: ProjectKeptBy[] = [];
  const keep = (reason: ProjectKeptBy, present: boolean) => {
    if (present && !keptBy.includes(reason)) {
      keptBy.push(reason);
    }
  };
  keep(
    "another-table",
    otherTables.some((other) => other.projectId === project),
  );
  keep("store-in-use", inUse);
  for (const [table, column, reason] of PROJECT_STATE) {
    keep(reason, (await storeRows(query, table, `${quoteIdent(column)} = $1`, [project])) > 0);
  }
  const unfinishedCursors = (await relationPresent(query, "facetdb.cursors"))
    ? (await query(`select run from facetdb.cursors where ${UNFINISHED_CURSOR} order by run`)).map(
        (row) => String(row["run"]),
      )
    : [];
  keep("cursors", unfinishedCursors.length > 0);
  const projectRecords = (await relationPresent(query, "facetdb.sources"))
    ? await storeRows(
        query,
        "records",
        "source_id in (select s.id from facetdb.sources s where s.project_id = $1)",
        [project],
      )
    : 0;
  keep("records", projectRecords > 0);
  keep("pending-deliveries", pendingDeliveries > 0);
  const otherProjects = (await storeNames(query, "projects", "id", "id <> $1", [project])).map(
    (row) => String(row["id"]),
  );
  const pendingElsewhere = await storeRows(
    query,
    "webhook_outbox",
    `project_id <> $1 and ${PENDING_DELIVERY}`,
    [project],
  );
  // The purge block drops each log table once no row of anyone's is left in it and no store uses it.
  const others = target.purgedSourceId === undefined ? "true" : "source_id <> $1";
  const othersParams = target.purgedSourceId === undefined ? [] : [target.purgedSourceId];
  // With the store elsewhere the purge block is the store door's, never in this plan.
  const logTablesDropped =
    target.store &&
    target.purge &&
    !inUse &&
    (await storeRows(query, "decisions", others, othersParams)) === 0 &&
    (await storeRows(query, "question_set_versions", others, othersParams)) === 0;
  // Their rows as they are now: no statement before the sweep deletes from them but a purge's.
  const logTablesHere: TableRows[] = [];
  for (const name of await presentTables(query, LOG_TABLES)) {
    logTablesHere.push({ name, rows: await storeRows(query, name, "true") });
  }
  const sharedTablesDropped =
    !inUse &&
    otherTables.length === 0 &&
    keptBy.length === 0 &&
    otherProjects.length === 0 &&
    pendingDeliveries + pendingElsewhere === 0;
  // The sweep's first branch: no store use and no owned table left (`sharedTablesStatement`).
  const sweeps = !inUse && otherTables.length === 0;
  const markerTablesDropped = sweeps && (await relationPresent(query, "facetdb.table_owners"));
  const jobsTableDropped =
    sweeps &&
    queuedElsewhere === 0 &&
    queueTriggers.length === 0 &&
    (await relationPresent(query, JOBS_TABLE));
  // Each enqueue function goes once no trigger outside the run calls it, as the script's cleanup
  // decides function by function: one that no trigger called at all goes even while another table's
  // trigger keeps its siblings (none goes unnamed).
  const callers = await query(QUEUE_FUNCTION_CALLERS);
  const queueFunctionsGoing = [...new Set(callers.map((row) => String(row["name"])))].filter(
    (name) =>
      !callers.some(
        (row) =>
          String(row["name"]) === name &&
          row["schema"] !== null &&
          !inRun(run, String(row["schema"]), String(row["table"])),
      ),
  );
  return {
    projectKeptBy: keptBy,
    sharedTablesDropped,
    queueFunctionsGoing,
    storeTables: await presentTables(query, SWEPT_TABLES),
    storeFunctions: await presentFunctions(query, SWEPT_FUNCTIONS),
    projectsTableHere: await relationPresent(query, "facetdb.projects"),
    logTablesHere,
    logTablesDropped,
    markerTablesDropped,
    jobsTableDropped,
    queueFunctionsDropped: queueFunctionsGoing.length > 0,
    queuedElsewhere,
    queueTriggers,
    // The schema goes only empty: everything above gone, the trigger functions included, and the
    // log's tables (with the store elsewhere, only when there are none here: no statement drops them).
    schemaDropped:
      target.purge &&
      (target.store ? logTablesDropped : logTablesHere.length === 0) &&
      sharedTablesDropped &&
      queueTriggers.length === 0 &&
      queuedElsewhere === 0,
    otherTables,
    otherProjects,
    pendingDeliveries,
    pendingActions,
    pendingElsewhere,
    unfinishedCursors,
  };
}

/** What the script removes from the table itself, read from the catalog before it runs. */
async function tableRemoval(
  query: SqlQuery,
  installed: InstalledTable,
  workerName: string,
): Promise<TableRemoval> {
  // This script's own revoke decides on the tables installed now, whatever else the run removes.
  const neighbours = await storeRows(
    query,
    "table_owners",
    "table_schema = $1 and table_name <> $2",
    [installed.schema, installed.table],
  );
  const facts = await query(
    `select exists (select 1 from pg_catalog.pg_trigger t
                     where t.tgrelid = format('%I.%I', $1::text, $2::text)::regclass
                       and t.tgname = $3 and not t.tgisinternal) as trigger,
            exists (select 1 from pg_catalog.pg_roles where rolname = $4) as worker,
            array(select p.policyname::text from pg_catalog.pg_policies p
                   where p.schemaname = $1 and p.tablename = $2
                     and p.policyname in ('facetdb_reads', 'facetdb_writes') order by 1) as policies`,
    [installed.schema, installed.table, triggerName(installed), workerName],
  );
  const row = facts[0];
  const worker = row?.["worker"] === true;
  const policies = row?.["policies"];
  const polled = await polledSchemas(query, `${installed.schema}.${installed.table}`);
  return {
    columns: installed.marked,
    sideTable:
      installed.sideColumns === undefined
        ? undefined
        : `${SIDE_TABLE_SCHEMA}.${installed.table}_answers`,
    view: installed.viewMarked ? `${installed.schema}.${sideViewName(installed.table)}` : undefined,
    triggers: [
      ...(row?.["trigger"] === true ? [triggerName(installed)] : []),
      ...installed.sideTriggers,
    ],
    policies: Array.isArray(policies) ? policies.map(String) : [],
    workerGrants: worker,
    // As the script's revoke: never on the `facetdb` schema, and not while another table is in it,
    // a polled one included.
    schemaUsage:
      worker && installed.schema !== "facetdb" && neighbours === 0 && !polled.has(installed.schema),
  };
}

/** How the two notes that change with the run read before it, and after it (`ranNote`). */
const PURGE_PLANNED = "purge: will delete ";
const PURGE_RAN = "purge: deleted ";
const LOG_ONLY_PLANNED = "; only the decision log is purged.";
const LOG_ONLY_RAN = "; only the decision log was purged.";

function purgeNote(log: SourceLog): string {
  if (log.status === "not-found" && log.logged === 0) {
    return `purge: no decisions were ever logged for source "${log.given}", nothing to purge.`;
  }
  if (log.status === "not-found") {
    return `purge: no source named "${log.given}" belongs to this table or its project, so no decision was deleted (the script has no delete of the log). The project's sources in the FacetDB store: ${listed(log.found)}.`;
  }
  return `${PURGE_PLANNED}${log.decisions} decision(s) and ${log.versions} question-set version(s) of source "${log.given}".`;
}

/**
 * A note of the plan as the finished run says it: what the purge `will delete` it `deleted`, and
 * the log that `is purged` `was purged`; every other note reads the same. `uninstall` and the
 * engine's `run` both say their run's notes through this, so the two never differ.
 */
export function ranNote(note: string): string {
  if (note.startsWith(PURGE_PLANNED)) {
    return `${PURGE_RAN}${note.slice(PURGE_PLANNED.length)}`;
  }
  if (note.endsWith(LOG_ONLY_PLANNED)) {
    return `${note.slice(0, -LOG_ONLY_PLANNED.length)}${LOG_ONLY_RAN}`;
  }
  return note;
}

/** The note for a log a plain uninstall leaves behind, and how it can be deleted later. */
function keptLogNote(log: SourceLog, later: LogOnlyPurge | undefined): string | undefined {
  if (log.status === "not-found" || log.decisions + log.versions === 0) {
    return undefined;
  }
  const kept = `the decision log of source "${log.given}" stays (${log.decisions} decision(s), ${log.versions} question-set version(s))`;
  return later === undefined
    ? `${kept}; it can be purged once no other table of its project is installed in this database (facetdb uninstall --purge --source ${log.given}).`
    : `${kept}; to delete it later: ${later.command}`;
}

/** The logs a purge leaves: the project's other sources, perhaps this table's under an older name. */
function otherLogsNotes(logs: readonly OtherSourceLog[]): readonly string[] {
  return logs.map(
    ({ source, decisions }) =>
      `left in place: the decision log of source "${source}" (${decisions} decision(s)), another source of this project in the FacetDB store; if it was this table's source under an earlier name, delete it with: facetdb uninstall --purge --source ${source}`,
  );
}

/** When an unfinished backfill cursor that names no source alone keeps the project and the shared tables. */
function cursorNote(forecast: StoreForecast, projectId: string): string | undefined {
  if (forecast.projectKeptBy.length !== 1 || forecast.projectKeptBy[0] !== "cursors") {
    return undefined;
  }
  const runs = forecast.unfinishedCursors;
  // Such a key names no source: it was written by an earlier version, and no backfill resumes it
  // now.
  return `the project ${projectId} and the store's shared tables stay because of an unfinished backfill cursor that names no source (run ${runs.join(", ")}); it was written before a backfill kept its place per source, no backfill resumes it any more, and it keeps the shared tables until it is deleted: ${deleteCursorsSql(runs)}`;
}

function pendingNote(
  plan: Pick<UninstallPlan, "pendingDeliveries" | "pendingActions">,
  projectId: string,
): string | undefined {
  const n = plan.pendingDeliveries;
  if (n === 0) {
    return undefined;
  }
  const stay =
    "the project and the webhook outbox stay until each is delivered or given up (retried for 24 hours).";
  if (plan.pendingActions.length === 0) {
    return `${n} webhook deliver${n === 1 ? "y" : "ies"} of project ${projectId} still pending: ${stay}`;
  }
  // An action row has no endpoint to name it: it is named by its plugin and action.
  const actions = plan.pendingActions.reduce((sum, pending) => sum + pending.count, 0);
  const webhooks = n - actions;
  const named = plan.pendingActions
    .map(
      (pending) =>
        `${pending.action} of ${pending.plugin}${pending.count === 1 ? "" : ` (${pending.count})`}`,
    )
    .join(", ");
  return `${n} deliver${n === 1 ? "y" : "ies"} of project ${projectId} still pending: ${
    webhooks === 0 ? "" : `${webhooks} webhook${webhooks === 1 ? "" : "s"} and `
  }${actions} plugin action${actions === 1 ? "" : "s"} (${named}); ${stay}`;
}

/**
 * A side table of FacetDB's at this table's side-table name that is not tied to this table
 * (`readInstalled` found none whose mark names it, of a side table's shape, whose read policy
 * reads this very table): the script leaves it in place, and this names it (`schema.table`, for
 * the plan) and says how to remove it (the note), when its mark names a table that is not
 * installed (an install lost by hand), or names this table without the rest of the tie. When the
 * table its mark names is installed, it is that table's, and it is not named at all; a relation
 * that carries no side mark is not FacetDB's side table (the plan names it among what FacetDB did
 * not make). One whose read policy reads another table never gets here: `readInstalled` refuses.
 */
async function orphanSideTable(
  query: SqlQuery,
  installed: InstalledTable,
): Promise<{ readonly name: string; readonly note: string } | undefined> {
  if (installed.sideColumns !== undefined) {
    return undefined;
  }
  const name = `${installed.table}_answers`;
  const facts = await readSideTable(query, SIDE_TABLE_SCHEMA, installed, STATUS_COLUMN);
  const mark = facts?.mark;
  const named = sideMarkNames(mark);
  if (facts === undefined || named === undefined) {
    return undefined;
  }
  const self = named.schema === installed.schema && named.table === installed.table;
  if (!self && (await hasOwnerRow(query, named.schema, named.table))) {
    return undefined;
  }
  const side = quoteTable({ schema: SIDE_TABLE_SCHEMA, name });
  const why = !self
    ? sideMarkProblem(mark, installed, side)
    : !facts.shaped
      ? `${side} carries this table's mark but not a side table's key and status columns`
      : `${side} carries this table's mark, but its read policy is gone, so nothing ties it to this table`;
  return {
    name: `${SIDE_TABLE_SCHEMA}.${name}`,
    note: `left in place: ${why}. Drop it yourself when sure: drop table ${side};`,
  };
}

/** Every table FacetDB makes in its schema by name, the side tables aside (their mark says so). */
const FACETDB_TABLES: readonly string[] = [
  ...SWEPT_TABLES,
  ...LOG_TABLES,
  "jobs",
  "projects",
  "table_owners",
];

/** Every function FacetDB makes in its schema, by signature as `oidvectortypes` writes it. */
const FACETDB_FUNCTIONS: readonly string[] = [
  ...SWEPT_FUNCTIONS,
  ...TRIGGER_FUNCTIONS.map((name) => `facetdb.${name}()`),
];

/**
 * What is in the `facetdb` schema that FacetDB does not make (a customer's own, or a newer
 * FacetDB's): tables, views, sequences and types that go with no table, and functions. No statement
 * drops them, so they keep the schema, and the plan names them. An index, an owned sequence or a
 * table's row type goes with its table and is not listed. A side table is told by its mark: a whole
 * side mark (`SIDE_MARK_REGEX`), or the bare one from an earlier version.
 */
const FOREIGN_OBJECTS = `select n.nspname || '.' || c.relname as name
  from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
 where n.nspname = 'facetdb' and c.relkind in ('r', 'p', 'v', 'm', 'f', 'c', 'S')
   and not exists (select 1 from pg_catalog.pg_depend d
                    where d.classid = 'pg_catalog.pg_class'::regclass and d.objid = c.oid
                      and d.deptype in ('a', 'i'))
   and not (c.relname = any ($1::text[]))
   and coalesce(pg_catalog.obj_description(c.oid, 'pg_class'), '') <> $3
   and coalesce(pg_catalog.obj_description(c.oid, 'pg_class'), '') !~ $4
union all
select format('%s.%s(%s)', n.nspname, p.proname, pg_catalog.oidvectortypes(p.proargtypes))
  from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'facetdb'
   and not (format('%s.%s(%s)', n.nspname, p.proname, pg_catalog.oidvectortypes(p.proargtypes)) = any ($2::text[]))
union all
select n.nspname || '.' || t.typname
  from pg_catalog.pg_type t join pg_catalog.pg_namespace n on n.oid = t.typnamespace
 where n.nspname = 'facetdb' and t.typtype in ('e', 'd', 'r', 'm')
   and not exists (select 1 from pg_catalog.pg_depend d
                    where d.classid = 'pg_catalog.pg_type'::regclass and d.objid = t.oid
                      and d.deptype = 'i')
 order by 1`;

/** The objects of `FOREIGN_OBJECTS`, by name, and the note that says they stay, or none. */
async function foreignObjects(
  query: SqlQuery,
): Promise<{ readonly names: readonly string[]; readonly note: string | undefined }> {
  const names = (
    await query(FOREIGN_OBJECTS, [FACETDB_TABLES, FACETDB_FUNCTIONS, SIDE_MARK, SIDE_MARK_REGEX])
  ).map((row) => String(row["name"]));
  return {
    names,
    note:
      names.length === 0
        ? undefined
        : `left in place: ${names.join(", ")}, in the facetdb schema but not made by this FacetDB (yours, or a newer FacetDB's); uninstall drops only what it made, so the facetdb schema stays with ${names.length === 1 ? "it" : "them"}.`,
  };
}

/**
 * SQLSTATEs of a script that lost to a concurrent command: `deadlock_detected` (40P01) and
 * `lock_not_available` (55P03, the script's `lock_timeout`). The transaction rolled back whole.
 */
const CONCURRENT_STATES: readonly string[] = ["40P01", "55P03"];

const CONCURRENT_REASON =
  "another FacetDB command was running on this database at the same time; nothing was changed. Run it again.";

/**
 * The driver's error (a boundary), as the reason nothing was changed: a re-check's `object_in_use`
 * with its own message, or a lost race with a concurrent command. The engine's `run` reads an
 * uninstall's errors through it too.
 */
export function uninstallRefusal(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }
  if (error.code === SOURCE_LIVE_STATE && error instanceof Error) {
    return error.message;
  }
  return typeof error.code === "string" && CONCURRENT_STATES.includes(error.code)
    ? CONCURRENT_REASON
    : undefined;
}

/**
 * Runs the script's statements in one transaction: all of it happens or none of it. A re-check
 * that found the source live again, or a lost race, comes back as the reason nothing was changed.
 */
async function runScript(
  client: SqlClient,
  statements: readonly InstallStatement[],
): Promise<string | undefined> {
  try {
    await client.transaction(async (query) => {
      for (const statement of statements) {
        await query(statement.text, statement.params);
      }
    });
    return undefined;
  } catch (error) {
    const refused = uninstallRefusal(error);
    if (refused === undefined) {
      throw error;
    }
    return refused;
  }
}

/**
 * An uninstall as planned, before anything is printed, asked or run: the script, what it removes
 * and keeps as read now, and its words. `uninstall` prints and runs it; the engine's
 * `planUninstall` makes its plan of it.
 */
export type UninstallDraft =
  | {
      readonly ok: true;
      readonly statements: readonly InstallStatement[];
      readonly plan: UninstallPlan;
      /** What the operator must be told besides the script, as before the run (`ranNote` after it). */
      readonly notes: readonly string[];
      /** Whose name is typed back: the table's project, or the source for a log-only purge. */
      readonly confirm: ProjectRef;
      /** Why nothing ran when the name typed was not `confirm.name`. */
      readonly mismatch: string;
      /** The enqueue trigger functions in the database now (`enqueue`, `enqueue_keep`, `enqueue_side`). */
      readonly queueFunctions: readonly string[];
    }
  | { readonly ok: false; readonly reason: string };

export type UninstallDraftOptions = {
  readonly source: UninstallSource;
  readonly purge: boolean;
  /** The run's other tables, counted as gone (`UninstallOptions.alsoUninstalling`). */
  readonly alsoUninstalling: readonly TableName[];
  /** The install's own role names (`RoleSuffix`); tests only. */
  readonly roleSuffix?: RoleSuffix;
  /**
   * Whether the FacetDB store's tables are this database's. When they are not, the decision log is
   * the CLI's store door's: it is not looked up here, no note speaks of it, and a log-only purge
   * makes only the checks on the source's side.
   */
  readonly store: boolean;
};

/** The enqueue trigger functions there are now, by name: the ones the run's drop may remove. */
async function queueFunctions(query: SqlQuery): Promise<readonly string[]> {
  const rows = await query(
    `select p.proname::text as name from pg_catalog.pg_proc p
      where p.pronamespace = to_regnamespace('facetdb')
        and p.proname in (${TRIGGER_FUNCTIONS.map(quoteLiteral).join(", ")})
      order by 1`,
  );
  return rows.map((row) => String(row["name"]));
}

/**
 * A purge after the table was uninstalled earlier (no owner row, and nothing of an install of any
 * mode on the table): only the decision log of the source the store registers under the name given
 * is deleted, the script says exactly that, and the name typed back is the source's. It refuses,
 * changing nothing, when no single such source is found, when it may still be live, or when the
 * log holds nothing for it.
 */
async function draftLogOnlyPurge(
  query: SqlQuery,
  options: UninstallDraftOptions,
  schema: string,
): Promise<UninstallDraft> {
  const given = options.source.name;
  const { table } = options.source;
  const label = `${schema}.${table}`;
  const target = options.store
    ? await resolveLogOnlyTarget(query, options.source, schema, label)
    : await sourceSideLogOnlyTarget(query, options.source, schema);
  if (!target.ok) {
    return target;
  }
  const { log, projectId } = target;
  const forecast = await forecastStore(query, {
    schema,
    table,
    projectId,
    purge: true,
    purgedSourceId: log.sourceId,
    alsoUninstalling: options.alsoUninstalling,
    store: options.store,
  });
  const foreign = await foreignObjects(query);
  const plan: UninstallPlan = {
    mode: "log-only",
    schema,
    table,
    projectId,
    confirmName: given,
    tableRemoval: undefined,
    schemaUsageRevoked: [],
    purge: true,
    log,
    ...forecast,
    // What FacetDB did not make keeps the schema: no statement drops it.
    schemaDropped: forecast.schemaDropped && foreign.names.length === 0,
    resumeRows: options.store ? await readResumeRows(query, log.sourceId) : [],
    logOnlyPurge: undefined,
    otherSourceLogs: [],
    leftInPlace: [],
  };
  const pending = pendingNote(plan, projectId);
  const cursor = cursorNote(forecast, projectId);
  return {
    ok: true,
    statements: logOnlyPurgeSql({ schema, table, projectId, sourceId: log.sourceId }),
    plan,
    notes: [
      `${label} has no FacetDB install left${LOG_ONLY_PLANNED}`,
      ...(options.store ? [purgeNote(log)] : []),
      ...(pending === undefined ? [] : [pending]),
      ...(cursor === undefined ? [] : [cursor]),
      ...(foreign.note === undefined ? [] : [foreign.note]),
    ],
    confirm: { id: log.sourceId, name: given },
    mismatch: `the name typed is not the source's name (${given}); nothing was changed. Type the source name exactly to purge its decision log.`,
    queueFunctions: await queueFunctions(query),
  };
}

/**
 * Reads what install left on the table and writes the uninstall script with what it removes and
 * keeps, or says in plain words why there is nothing to uninstall. Nothing is changed.
 */
export async function draftUninstall(
  query: SqlQuery,
  options: UninstallDraftOptions,
): Promise<UninstallDraft> {
  const { purge } = options;
  const schema = options.source.schema ?? "public";
  const { table } = options.source;
  // The log-only path only for a table with no install of any mode left: a polling-mode table
  // (marked columns, no owner row) or one whose owner row went by hand gets the refusal below.
  if (
    purge &&
    !(await hasOwnerRow(query, schema, table)) &&
    !(await hasInstallMarks(query, schema, table))
  ) {
    return draftLogOnlyPurge(query, options, schema);
  }
  const installed = await readInstalled(query, options.source);
  if ("reason" in installed) {
    return { ok: false, reason: installed.reason };
  }
  // With the store elsewhere there is no log here to resolve: the store door purges it.
  const log: SourceLog = options.store
    ? await resolveTableLog(query, installed, options.source.name)
    : { status: "not-found", given: options.source.name, found: [], logged: 0 };
  const purgedSourceId = purge && log.status === "found" ? log.sourceId : undefined;
  // The source's resume rows are keyed as its log is: by the table's project and the source's
  // name, whether or not the store registers the source.
  const resumeOf = sourceIdOf(installed.project.id, options.source.name);
  // The log is keyed by the table's project and the source's name (`sourceIdOf`), so no other
  // installed table shares it, and `resolveTableLog` never resolves a live store source (one
  // with records); the transaction checks both again (`sharedLogGuardStatement`).
  const statements = uninstallSql(
    { ...installed, sourceId: purgedSourceId, resumeOf },
    { purge, ...(options.roleSuffix === undefined ? {} : { roleSuffix: options.roleSuffix }) },
  );
  const forecast = await forecastStore(query, {
    schema: installed.schema,
    table: installed.table,
    projectId: installed.project.id,
    purge,
    purgedSourceId,
    alsoUninstalling: options.alsoUninstalling,
    store: options.store,
  });
  const later: LogOnlyPurge | undefined =
    !purge &&
    log.status === "found" &&
    log.decisions + log.versions > 0 &&
    !forecast.otherTables.some((other) => other.projectId === installed.project.id)
      ? { source: log.given, command: `facetdb uninstall --purge --source ${log.given}` }
      : undefined;
  const others =
    purgedSourceId === undefined
      ? []
      : await otherSourceLogs(query, installed.project.id, purgedSourceId);
  const orphan = await orphanSideTable(query, installed);
  const removal = await tableRemoval(query, installed, workerRole(options.roleSuffix));
  const foreign = await foreignObjects(query);
  // The schemas whose usage the run takes from the worker: each run table's, once no table outside
  // the run is left in it (the last script in that schema revokes it); a polled table keeps it as
  // an installed one does.
  const runSchemas = [installed.schema, ...options.alsoUninstalling.map((other) => other.schema)];
  const polled = removal.workerGrants ? await polledSchemas(query) : new Set<string>();
  const schemaUsageRevoked = removal.workerGrants
    ? [...new Set(runSchemas)].filter(
        (schema) =>
          schema !== "facetdb" &&
          !polled.has(schema) &&
          !forecast.otherTables.some((other) => other.schema === schema),
      )
    : [];
  const plan: UninstallPlan = {
    mode: "table",
    schema: installed.schema,
    table: installed.table,
    projectId: installed.project.id,
    confirmName: installed.project.name,
    tableRemoval: removal,
    schemaUsageRevoked,
    purge,
    log,
    ...forecast,
    resumeRows: options.store ? await readResumeRows(query, resumeOf) : [],
    // An orphan side table left in place keeps the schema from being empty, and so does anything
    // in it FacetDB did not make.
    schemaDropped: forecast.schemaDropped && orphan === undefined && foreign.names.length === 0,
    logOnlyPurge: later,
    otherSourceLogs: others,
    leftInPlace: orphan === undefined ? [] : [orphan.name],
  };
  const kept = purge ? undefined : keptLogNote(log, later);
  const pending = pendingNote(plan, installed.project.id);
  const cursor = cursorNote(forecast, installed.project.id);
  return {
    ok: true,
    statements,
    plan,
    notes: [
      ...(purge && options.store ? [purgeNote(log)] : []),
      ...otherLogsNotes(others),
      ...(kept === undefined ? [] : [kept]),
      ...(pending === undefined ? [] : [pending]),
      ...(cursor === undefined ? [] : [cursor]),
      ...(orphan === undefined ? [] : [orphan.note]),
      ...(foreign.note === undefined ? [] : [foreign.note]),
    ],
    confirm: installed.project,
    mismatch: `the name typed is not the project's name (${installed.project.name}); nothing was changed. Type the project name exactly to uninstall.`,
    queueFunctions: await queueFunctions(query),
  };
}

/**
 * Reads what install left on the table, prints the script, asks for the project name, and runs the
 * script's statements in one transaction: all of it happens or none of it. The admin connection is
 * closed before this returns, whatever happened.
 *
 * @deprecated as an export: `postgresEngine.planUninstall`, `render` and `run`.
 */
export async function uninstall(options: UninstallOptions): Promise<UninstallResult> {
  const client = (options.connect ?? connectPostgres)(options.adminUrl);
  try {
    const draft = await draftUninstall(client.query, {
      source: options.source,
      purge: options.purge ?? false,
      alsoUninstalling: options.alsoUninstalling ?? [],
      ...(options.roleSuffix === undefined ? {} : { roleSuffix: options.roleSuffix }),
      store: true,
    });
    if (!draft.ok) {
      return draft;
    }
    const { statements, plan, notes } = draft;
    const sql = renderSql(statements);
    options.print(sql);
    if (options.dryRun === true) {
      return { ok: true, statements, sql, applied: false, plan, notes };
    }
    const typed = await options.confirm({ project: draft.confirm });
    if (typed.trim() !== draft.confirm.name) {
      return { ok: false, reason: draft.mismatch };
    }
    const live = await runScript(client, statements);
    if (live !== undefined) {
      return { ok: false, reason: live };
    }
    return { ok: true, statements, sql, applied: true, plan, notes: notes.map(ranNote) };
  } finally {
    await client.close();
  }
}
