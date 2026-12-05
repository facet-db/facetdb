import { quoteTable, type SqlQuery } from "../sql/index.ts";

/**
 * The side table's mark and tie: what ties `facetdb.<table>_answers` to its source, now that no
 * foreign key does. Two things, both required (`sideTableTied`):
 * - its mark, the side table's comment, `facetdb side table of "<schema>"."<table>"`, each name
 *   written as a quoted identifier (always double-quoted, a `"` inside doubled), so `"a.b"."c"`
 *   and `"a"."b.c"` differ and no name can be read as two. FacetDB never splits a mark to decide
 *   anything: it is compared whole with the source's (`sideTableMark`, or `sideMarkSql` in SQL);
 *   `sideMarkNames` reads the names back for the words only;
 * - its read policy's dependency on the source table by oid (`sideReadsSql`), which a comment
 *   cannot make and which follows a rename: a table renamed away keeps its answers, and a new
 *   table that took the old name is not taken for it.
 */

/** The bare mark: the view's, and the side table's in an earlier version (it held a foreign key then). */
export const SIDE_MARK = "facetdb";

const SIDE_MARK_PREFIX = `${SIDE_MARK} side table of `;

/** A source's table, as the mark names it. */
export type MarkedTable = { readonly schema: string; readonly table: string };

/** The comment that marks `facetdb.<table>_answers` as this source's side table. */
export function sideTableMark(source: MarkedTable): string {
  return `${SIDE_MARK_PREFIX}${quoteTable({ schema: source.schema, name: source.table })}`;
}

/**
 * `sideTableMark` as an SQL expression over two SQL text expressions (a catalog column, a
 * `current_setting`), for the checks that run inside a script. Only this module's constants and
 * the caller's expressions go in it, never a name's text.
 */
export function sideMarkSql(schema: string, table: string): string {
  return `'${SIDE_MARK_PREFIX}"' || replace(${schema}, '"', '""') || '"."' || replace(${table}, '"', '""') || '"'`;
}

/** A whole mark: two quoted identifiers, each `"` inside doubled; nothing before or after. */
const MARK_PATTERN = /^facetdb side table of "((?:[^"]|"")+)"\."((?:[^"]|"")+)"$/;

/** The table a mark names, or undefined when the comment is not a side table's mark. For words only. */
export function sideMarkNames(mark: string | null | undefined): MarkedTable | undefined {
  const found = mark == null ? null : MARK_PATTERN.exec(mark);
  if (found === null || found[1] === undefined || found[2] === undefined) {
    return undefined;
  }
  return { schema: found[1].replaceAll('""', '"'), table: found[2].replaceAll('""', '"') };
}

/** `MARK_PATTERN` for Postgres's `~` (the same regular expression): which comments are side marks. */
export const SIDE_MARK_REGEX = MARK_PATTERN.source;

/**
 * Why the relation at a source's side-table name is not that source's side table, in words, or
 * undefined when its mark is the source's. `side` is the relation as the words name it.
 */
export function sideMarkProblem(
  mark: string | null | undefined,
  source: MarkedTable,
  side: string,
): string | undefined {
  if (mark === sideTableMark(source)) {
    return undefined;
  }
  if (mark === SIDE_MARK) {
    return `${side} comes from a FacetDB before 0.1.0, which tied it to its table by a foreign key`;
  }
  const named = sideMarkNames(mark);
  return named === undefined
    ? `${side} is not FacetDB's: it carries no mark of FacetDB's`
    : `${side} is FacetDB's side table, but its mark names another table (${named.schema}.${named.table})`;
}

/**
 * What to do about `sideMarkProblem`, in one sentence: migrate refuses in these words and doctor
 * gives them as its fix. `namedExists` says whether the table another mark names is still there
 * (when it is not, this table may be that one renamed, a schema's rename included).
 */
export function sideMarkFix(
  mark: string | null | undefined,
  namedExists: boolean,
): string | undefined {
  if (mark === SIDE_MARK) {
    return "Uninstall with that FacetDB, then run facetdb migrate with this one.";
  }
  const named = sideMarkNames(mark);
  if (named === undefined) {
    return "Rename it, or point this source at another table.";
  }
  const label = `${named.schema}.${named.table}`;
  return namedExists
    ? `Two tables of one name cannot both keep their answers there: keep storage "inline" for this one, or rename one of the tables.`
    : `${label} no longer exists: if this table was ${label}, rename it back, or run facetdb uninstall under that name.`;
}

/** The side table's read policy: the one FacetDB object that reads its source by the source's oid. */
export const SIDE_READ_POLICY = "facetdb_side_reads";

/**
 * The tables the side table's read policy reads, as `pg_depend` records them: by oid, so a rename
 * of the source keeps the tie with the renamed table and a new table of the old name has none, and
 * a dump restored whole rebuilds it against the restored table (the policy is dumped with the
 * table's name and created again after it). A comment cannot make one. `side` is an SQL expression
 * for the side table's oid; the rows are `refobjid`, one per column read and the table itself.
 */
export function sideReadsSql(side: string): string {
  return `select d.refobjid from pg_catalog.pg_policy p
    join pg_catalog.pg_depend d on d.classid = 'pg_catalog.pg_policy'::regclass and d.objid = p.oid
     and d.refclassid = 'pg_catalog.pg_class'::regclass and d.refobjid <> p.polrelid
   where p.polrelid = ${side} and p.polname = '${SIDE_READ_POLICY}'`;
}

/** What the catalog says of the relation at a source's side-table name. */
export type SideTableFacts = {
  readonly mark: string | null;
  /** A one-column primary key and FacetDB's status column. */
  readonly shaped: boolean;
  /** Its read policy reads this source's table, by oid. */
  readonly readsHere: boolean;
  /** The other tables its read policy reads (`schema.table`): its answers are theirs. */
  readonly readsElsewhere: readonly string[];
};

const SIDE_TABLE_FACTS = `select obj_description(c.oid, 'pg_class') as mark,
       exists (select 1 from pg_catalog.pg_attribute a
                where a.attrelid = c.oid and a.attname = $3 and a.attnum > 0 and not a.attisdropped)
         and (select count(*) from pg_catalog.pg_index i
               where i.indrelid = c.oid and i.indisprimary and i.indnatts = 1) = 1 as shaped,
       exists (${sideReadsSql("c.oid")}
                 and d.refobjid = to_regclass(format('%I.%I', $4::text, $5::text))) as here,
       array(select distinct rn.nspname || '.' || r.relname
               from (${sideReadsSql("c.oid")}) reads
               join pg_catalog.pg_class r on r.oid = reads.refobjid
               join pg_catalog.pg_namespace rn on rn.oid = r.relnamespace
              where reads.refobjid is distinct from to_regclass(format('%I.%I', $4::text, $5::text))
              order by 1) as elsewhere
  from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
 where n.nspname = $1 and c.relname = $2 and c.relkind in ('r', 'p')`;

/**
 * The facts of `<sideSchema>.<source table>_answers`, or undefined when there is no such table.
 * `status` is FacetDB's status column's name.
 */
export async function readSideTable(
  query: SqlQuery,
  sideSchema: string,
  source: MarkedTable,
  status: string,
): Promise<SideTableFacts | undefined> {
  const row = (
    await query(SIDE_TABLE_FACTS, [
      sideSchema,
      `${source.table}_answers`,
      status,
      source.schema,
      source.table,
    ])
  )[0];
  if (row === undefined) {
    return undefined;
  }
  const elsewhere = row["elsewhere"];
  return {
    mark: typeof row["mark"] === "string" ? row["mark"] : null,
    shaped: row["shaped"] === true,
    readsHere: row["here"] === true,
    readsElsewhere: Array.isArray(elsewhere) ? elsewhere.map(String) : [],
  };
}

/**
 * The tie, whole: the side table is this source's, for uninstall to drop and prune to rebuild,
 * only when its mark names the source exactly, it has a side table's shape, and its read policy
 * reads this very table (by oid) and no other.
 */
export function sideTableTied(facts: SideTableFacts | undefined, source: MarkedTable): boolean {
  return (
    facts !== undefined &&
    facts.mark === sideTableMark(source) &&
    facts.shaped &&
    facts.readsHere &&
    facts.readsElsewhere.length === 0
  );
}

/**
 * The words when the side table carries this source's mark but its read policy reads another
 * table: that table holds these answers (the source was renamed and another table took its name).
 */
export function sideTieProblem(
  readsElsewhere: readonly string[],
  source: MarkedTable,
  side: string,
): string {
  const other = readsElsewhere.join(", ");
  return `${source.schema}.${source.table}: ${side} holds the answers of ${other} (its read policy reads that table), not of this table. If ${other} was renamed from ${source.schema}.${source.table}, rename it back first; nothing was changed.`;
}

/**
 * The same tie checked inside a script, just before it drops the side table or its columns, so a
 * rename made while the operator confirmed cannot change whose answers go: raises `object_in_use`
 * with plain words, and the transaction rolls back whole. `schema` and `table` are SQL text
 * expressions (the script's settings); `sideSchema` is FacetDB's schema, a constant.
 */
export function sideTieGuardSql(
  sideSchema: string,
  schema: string,
  table: string,
  options: {
    /**
     * Migrate's guard: the read policy may be gone, as migrate adopts a side table whose policy the
     * customer dropped to change the key's type and makes it again; one that stands must read this
     * table.
     */
    readonly policyMayBeGone?: boolean;
  } = {},
): string {
  const policy = `(select 1 from pg_catalog.pg_policy p where p.polrelid = v_side and p.polname = '${SIDE_READ_POLICY}')`;
  const readsHere = `exists (${sideReadsSql("v_side")} and d.refobjid = v_source)`;
  return `do $$
declare
  v_schema text := ${schema};
  v_table text := ${table};
  v_source regclass := to_regclass(format('%I.%I', v_schema, v_table));
  v_side regclass := to_regclass(format('%I.%I', '${sideSchema}', v_table || '_answers'));
begin
  if v_source is null or v_side is null
     or obj_description(v_side, 'pg_class') is distinct from ${sideMarkSql("v_schema", "v_table")}
     or not ${options.policyMayBeGone === true ? `(${readsHere} or not exists ${policy})` : readsHere}
     or exists (${sideReadsSql("v_side")} and d.refobjid <> v_source) then
    raise exception '${sideSchema}.%_answers no longer holds the answers of %.% as the plan showed: the table was renamed or replaced since. Run the command again for a new plan; nothing was changed', v_table, v_schema, v_table
      using errcode = 'object_in_use';
  end if;
end $$`;
}
