import { OWNED_MARK, STATUS_COLUMN } from "@facetdb/core";
import {
  readSideTable,
  SIDE_MARK,
  SIDE_TABLE_SCHEMA,
  sideMarkFix,
  sideMarkProblem,
  sideTableMark,
  sideTableTied,
  sideTieProblem,
  sideTriggerNames,
} from "../scan/index.ts";
import {
  lockTimeoutStatement,
  quoteLiteral,
  quoteTable,
  type SqlQuery,
  type SqlRow,
} from "../sql/index.ts";
import { type InstallStatement, type ProjectRef, plain } from "./sql.ts";

/**
 * What an earlier install left on a table, read from the catalog: `migrate --prune` and `uninstall`
 * drop only what this finds and FacetDB marked, never a name taken from the config alone.
 */
export type InstalledTable = {
  readonly schema: string;
  readonly table: string;
  /** The project that installed on the table, from `facetdb.table_owners`. */
  readonly project: ProjectRef;
  readonly key: string;
  /** The key column's type as `format_type` prints it (the side table is created with it). */
  readonly keyType: string;
  /** FacetDB's marked columns on the table itself (inline mode), in table order. */
  readonly marked: readonly string[];
  /** The columns of FacetDB's marked side table other than the key; undefined when there is none. */
  readonly sideColumns: readonly string[] | undefined;
  /** Whether `<table>_with_answers` beside the table exists and carries FacetDB's mark. */
  readonly viewMarked: boolean;
  /**
   * The side-table mode triggers on the table (a deleted, truncated or re-keyed record's answers go
   * with it), by name, as the catalog shows them, whatever became of the side table.
   */
  readonly sideTriggers: readonly string[];
};

/** Which of the given trigger names are on the table, in the order given. */
const TRIGGERS_ON = `select t.tgname::text as name
  from pg_catalog.pg_trigger t
 where t.tgrelid = format('%I.%I', $1::text, $2::text)::regclass
   and t.tgname = any($3::text[]) and not t.tgisinternal
 order by array_position($3::text[], t.tgname::text)`;

const TABLE_PRESENT = `select to_regclass(format('%I.%I', $1::text, $2::text)) is not null as present`;

const OWNERS_PRESENT = `select to_regclass('facetdb.table_owners') is not null and to_regclass('facetdb.projects') is not null as present`;

const OWNER = `select o.project_id as id, p.name as name
  from facetdb.table_owners o join facetdb.projects p on p.id = o.project_id
 where o.table_schema = $1 and o.table_name = $2`;

const PRIMARY_KEY = `select a.attname as name, format_type(a.atttypid, a.atttypmod) as type
  from pg_catalog.pg_index i
  join pg_catalog.pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
 where i.indrelid = format('%I.%I', $1::text, $2::text)::regclass and i.indisprimary`;

/**
 * The columns that carry exactly the bare mark: the trigger install's own. Never a prefix match: a
 * polling install's `facetdb:<project>` on `facetdb_state_hash` is not this install's, and an
 * uninstall here must never drop it.
 */
const MARKED_COLUMNS = `select a.attname as name
  from pg_catalog.pg_attribute a
 where a.attrelid = format('%I.%I', $1::text, $2::text)::regclass
   and a.attnum > 0 and not a.attisdropped
   and col_description(a.attrelid, a.attnum) = $3
 order by a.attnum`;

const RELATION_MARK = `select obj_description(c.oid, 'pg_class') as mark
  from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
 where n.nspname = $1 and c.relname = $2 and c.relkind = any($3::text[])`;

/*
 * The side table (`readSideTable`, side-mark.ts) is this source's, which uninstall drops and prune
 * rebuilds, only when all of these hold (no foreign key ties it to the source any more):
 * - it is `facetdb.<table>_answers`, where FacetDB's naming puts it, an ordinary or partitioned table;
 * - its comment equals `sideTableMark` of this source's schema and table, compared whole: each name
 *   is double-quoted in it, so `"a.b"."c"` and `"a"."b.c"` differ, and nothing is split. A
 *   same-named table of another schema shares the side table's name, but its mark names that schema;
 * - it has a side table's shape: a one-column primary key and FacetDB's status column;
 * - its read policy `facetdb_side_reads` reads this very table, by oid in `pg_depend`, and no
 *   other: a table renamed away keeps it, a new table under the old name does not get it, and a
 *   comment cannot forge it. A forged comment needs the right to create a table in `facetdb`;
 *   `create table … (like … including comments)` copies no table's comment.
 */

const ALL_COLUMNS = `select a.attname as name
  from pg_catalog.pg_attribute a
 where a.attrelid = format('%I.%I', $1::text, $2::text)::regclass and a.attnum > 0 and not a.attisdropped
 order by a.attnum`;

/**
 * Why there is nothing to read: `absent` when the table or its install is not there (a prune of a
 * source not installed yet has nothing to do), not when an install lost its key.
 */
export type NotInstalled = { readonly reason: string; readonly absent: boolean };

/** Reads what FacetDB installed on a table, or says in plain words why there is nothing to read. */
export async function readInstalled(
  query: SqlQuery,
  source: { readonly table: string; readonly schema?: string },
): Promise<InstalledTable | NotInstalled> {
  const schema = source.schema ?? "public";
  const { table } = source;
  const label = `${schema}.${table}`;
  const flag = (rows: readonly SqlRow[]) => rows[0]?.["present"] === true;
  if (!flag(await query(TABLE_PRESENT, [schema, table]))) {
    // A renamed table leaves its side table under the old name, marked with the old name: named
    // here, never dropped. Its read policy follows the rename, so it names the table it serves.
    const orphan = await readSideTable(query, SIDE_TABLE_SCHEMA, { schema, table }, STATUS_COLUMN);
    const side = `${SIDE_TABLE_SCHEMA}.${table}_answers`;
    const serves = orphan?.readsElsewhere.join(", ") ?? "";
    return {
      reason:
        orphan?.mark !== sideTableMark({ schema, table })
          ? `${label} does not exist; there is nothing of FacetDB's on it to remove.`
          : serves !== ""
            ? `${label} does not exist, but its side table ${side} does, holding the answers of ${serves}. If ${serves} was renamed from ${label}, rename it back and run facetdb uninstall again.`
            : `${label} does not exist, but its side table ${side} does. If the table was renamed, rename it back and run facetdb uninstall again; if it was dropped, drop the side table yourself: drop table ${quoteTable({ schema: SIDE_TABLE_SCHEMA, name: `${table}_answers` })};`,
      absent: true,
    };
  }
  const owners = flag(await query(OWNERS_PRESENT)) ? await query(OWNER, [schema, table]) : [];
  const owner = owners[0];
  if (owner === undefined) {
    return {
      reason: `FacetDB is not installed on ${label} (facetdb.table_owners has no row for it); run migrate first, or check the source's schema and table.`,
      absent: true,
    };
  }
  const keys = await query(PRIMARY_KEY, [schema, table]);
  const keyRow = keys[0];
  if (keys.length !== 1 || keyRow === undefined) {
    return {
      reason: `${label} no longer has a single-column primary key, which FacetDB installed by; restore it first.`,
      absent: false,
    };
  }
  const key = String(keyRow["name"]);
  const names = (rows: readonly SqlRow[]) => rows.map((row) => String(row["name"]));
  const marked = names(await query(MARKED_COLUMNS, [schema, table, OWNED_MARK]));
  const sideName = `${table}_answers`;
  const side = await readSideTable(query, SIDE_TABLE_SCHEMA, { schema, table }, STATUS_COLUMN);
  // A side table from an earlier version carries the bare mark and a foreign key to its table:
  // never dropped here, nor left holding the customer's table while the rest goes.
  if (side?.mark === SIDE_MARK && marked.length === 0) {
    return {
      reason: `${label}: ${sideMarkProblem(SIDE_MARK, { schema, table }, `${SIDE_TABLE_SCHEMA}.${sideName}`)}. ${sideMarkFix(SIDE_MARK, false)}`,
      absent: false,
    };
  }
  // This table's mark, but the answers of another table (renamed away, its name taken since):
  // refused whole, so neither the side table nor the view and policy of that table go.
  if (side?.mark === sideTableMark({ schema, table }) && side.readsElsewhere.length > 0) {
    return {
      reason: sideTieProblem(
        side.readsElsewhere,
        { schema, table },
        `${SIDE_TABLE_SCHEMA}.${sideName}`,
      ),
      absent: false,
    };
  }
  const sideColumns = sideTableTied(side, { schema, table })
    ? names(await query(ALL_COLUMNS, [SIDE_TABLE_SCHEMA, sideName])).filter((c) => c !== key)
    : undefined;
  const viewRows = await query(RELATION_MARK, [schema, `${table}_with_answers`, ["v"]]);
  const triggers = sideTriggerNames(table);
  return {
    schema,
    table,
    project: { id: String(owner["id"]), name: String(owner["name"]) },
    key,
    keyType: String(keyRow["type"]),
    marked,
    sideColumns,
    viewMarked: viewRows[0]?.["mark"] === SIDE_MARK,
    sideTriggers: names(
      await query(TRIGGERS_ON, [
        schema,
        table,
        [triggers.inserted, triggers.deleted, triggers.truncated, triggers.rekeyed],
      ]),
    ),
  };
}

/**
 * Transaction-local settings as one plain statement, the values written as literals (outside any
 * `do` body, so `quoteLiteral` is enough): the `do` blocks read them with `current_setting`, and the
 * printed script carries no parameter, so what prints is what runs.
 */
export function settingsStatement(
  settings: readonly (readonly [name: string, value: string])[],
): InstallStatement {
  return plain(
    "settings",
    `select ${settings
      .map(([name, value]) => `set_config(${quoteLiteral(name)}, ${quoteLiteral(value)}, true)`)
      .join(", ")}`,
  );
}

/** The rules every destructive script pins for its transaction, as install does. */
export const SCRIPT_HEADER: readonly InstallStatement[] = [
  plain("settings", "set local standard_conforming_strings = on"),
  plain("settings", lockTimeoutStatement()),
];
