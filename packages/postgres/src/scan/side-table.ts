import { REVIEWED_COLUMN, STATUS_COLUMN } from "@facetdb/core";
import { quoteIdent, quoteLiteral, quoteTable } from "../sql/index.ts";
import { SIDE_MARK, SIDE_READ_POLICY, sideTableMark, sideTieGuardSql } from "./side-mark.ts";

/**
 * The dollar-quote tag of the `do` blocks that must carry a literal from the config: a name can hold
 * `$$`, but `migrate` refuses one that holds this tag, so no name can end a body early.
 */
export const BODY_TAG = "$fdb$";

/**
 * Side-table mode: the answer and status columns live in `facetdb.<table>_answers`, keyed by the
 * source's primary key, and the view `<table>_with_answers` (next to the source table) joins the
 * two. The application's table is not altered; change capture stays a trigger on it. This module
 * owns the names and the SQL pieces of the variant; the install generator (`installSql`) composes
 * them in its one order of statements.
 */

export type StorageMode = "inline" | "side-table";

/** Where the side tables live: FacetDB's own schema, so uninstall finds them. */
export const SIDE_TABLE_SCHEMA = "facetdb";

/** Postgres truncates identifiers beyond this many bytes, silently: two long names would collide. */
const MAX_IDENTIFIER_BYTES = 63;

/** What the side-table pieces need to know about the source table. */
export type SideTableSource = {
  readonly table: string;
  /** Defaults to `public`. */
  readonly schema?: string | undefined;
  readonly key: string;
  /**
   * The key column's SQL type as the catalog prints it (`format_type`: `integer`, `uuid`,
   * `character varying(20)`). The side table's key must be the same type to join on it; `migrate`
   * reads it from the catalog, and the generator refuses to guess.
   */
  readonly keyType?: string | undefined;
  /** Its type oid (`pg_attribute.atttypid`), which the capture compares a record's key type with. */
  readonly keyTypeOid?: number | undefined;
  /**
   * The oid of its equality operator, the btree equality (strategy 3) of the primary key's
   * opclass: `enqueue_side` uses it, once the catalog confirms it, to compare a key whose type is
   * not Postgres's own (citext) by the side key's index (side-triggers.ts, `keyEquality`).
   */
  readonly keyEqualityOid?: number | undefined;
};

/** One column definition: its name and its SQL type with defaults, as the install generator lists them. */
export type ColumnDefinition = readonly [name: string, definition: string];

function checkedName(name: string): string {
  if (new TextEncoder().encode(name).length > MAX_IDENTIFIER_BYTES) {
    throw new Error(
      `"${name}" is longer than Postgres' ${MAX_IDENTIFIER_BYTES}-byte limit for a name; side-table mode derives a table and a view name from the source table's, so the table's name must leave room for the suffix`,
    );
  }
  return name;
}

/** `<table>_answers`, in the `facetdb` schema. */
export function sideTableName(table: string): string {
  return checkedName(`${table}_answers`);
}

/** `<table>_with_answers`, in the source table's schema. */
export function sideViewName(table: string): string {
  return checkedName(`${table}_with_answers`);
}

/** The relation that holds a source's answers and status, and its key column. */
export type AnswerTarget = {
  readonly schema: string;
  readonly table: string;
  readonly keyColumn: string;
};

/**
 * Where `read` finds the stored status and `write` stores a decision: the source table itself in
 * inline mode, the side table in side-table mode. The trigger is on the source table either way.
 */
export function answerTarget(
  source: SideTableSource & { readonly storage?: StorageMode },
): AnswerTarget {
  if (source.storage === "side-table") {
    return { schema: SIDE_TABLE_SCHEMA, table: sideTableName(source.table), keyColumn: source.key };
  }
  return { schema: source.schema ?? "public", table: source.table, keyColumn: source.key };
}

/** The side table, quoted. */
export function sideTableRelation(source: SideTableSource): string {
  return quoteTable({ schema: SIDE_TABLE_SCHEMA, name: sideTableName(source.table) });
}

/** The view, quoted. */
export function sideViewRelation(source: SideTableSource): string {
  return quoteTable({ schema: source.schema, name: sideViewName(source.table) });
}

/**
 * Transaction-local settings that carry the view's schema and name into the `do` blocks that save
 * and restore its grants (a `$$` body cannot quote a name; the generator sets them with
 * `set_config($n, true)` just before these statements).
 */
export const VIEW_SCHEMA_SETTING = "facetdb.install_view_schema";
export const VIEW_NAME_SETTING = "facetdb.install_view";
/** The side table's name (in the `facetdb` schema); the source's own schema and table use the install settings. */
export const SIDE_TABLE_SETTING = "facetdb.install_side_table";
const SOURCE_SCHEMA_SETTING = "facetdb.install_schema";
const SOURCE_TABLE_SETTING = "facetdb.install_table";

/**
 * Select on the side table and usage on its schema for every role that holds select on the source
 * table at install time: through a `security_invoker` view the reader needs both, and the install
 * cannot know the application's roles any other way. Readers granted later need a re-run. Row-level
 * security on the side table (`sideTableSecurityStatements`) keeps each reader to the rows it can
 * see in the source. Names reach the block as settings.
 */
export function sideTableReaderGrants(): string {
  return `do $$
declare
  r record;
begin
  for r in
    select case when a.grantee = 0 then 'public' else quote_ident(pg_catalog.pg_get_userbyid(a.grantee)) end as grantee_sql
      from pg_catalog.pg_class c
      join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      cross join lateral pg_catalog.aclexplode(c.relacl) a
     where n.nspname = current_setting('${SOURCE_SCHEMA_SETTING}') and c.relname = current_setting('${SOURCE_TABLE_SETTING}')
       and a.privilege_type = 'SELECT' and a.grantee <> c.relowner
  loop
    execute format('grant usage on schema %I to %s', '${SIDE_TABLE_SCHEMA}', r.grantee_sql);
    execute format('grant select on %I.%I to %s', '${SIDE_TABLE_SCHEMA}', current_setting('${SIDE_TABLE_SETTING}'), r.grantee_sql);
    execute format('grant select on %I.%I to %s', current_setting('${VIEW_SCHEMA_SETTING}'), current_setting('${VIEW_NAME_SETTING}'), r.grantee_sql);
  end loop;
end $$`;
}

/** The relation as `to_regclass` reads it, written as a literal for a condition. */
function regclassLiteral(relation: string): string {
  return `pg_catalog.to_regclass(${quoteLiteral(relation)})`;
}

/**
 * Names travel as SQL text inside FacetDB's `$fdb$` bodies (quoted, never through a `format`
 * template): `migrate` refuses a schema, table or key holding the tag, and this refuses it again
 * here, so no name can end a body early.
 */
function bodySafe(source: SideTableSource): void {
  for (const name of [source.schema ?? "public", source.table, source.key]) {
    if (name.includes(BODY_TAG)) {
      throw new Error(
        `a schema, table or key name holding ${BODY_TAG} cannot be installed: ${name}`,
      );
    }
  }
}

/** One `$fdb$` block running `statements` only while `condition` holds. */
function onlyWhen(condition: string, statements: readonly string[]): string {
  return `do ${BODY_TAG}
begin
  if ${condition} then
    ${statements.join(";\n    ")};
  end if;
end ${BODY_TAG}`;
}

/** The two policies `sideTableSecurityStatements` makes on the side table. */
const SIDE_POLICIES = [SIDE_READ_POLICY, "facetdb_side_workers"] as const;

/**
 * Conditions on the catalog alone (nothing here locks a table), each saying a statement of the
 * side-table script has something to change. The install's `sideTableLocks` reads them right after
 * the customer's table lock, and each statement that changes the side table or the view runs only
 * under its own: a run with nothing to change takes no lock on either.
 */
function sideConditions(source: SideTableSource, names: readonly string[]) {
  const side = regclassLiteral(sideTableRelation(source));
  const view = regclassLiteral(sideViewRelation(source));
  const table = regclassLiteral(quoteTable({ schema: source.schema, name: source.table }));
  const list = `array[${names.map(quoteLiteral).join(", ")}]::text[]`;
  const live = (relation: string, alias: string) =>
    `${alias}.attrelid = ${relation} and ${alias}.attnum > 0 and not ${alias}.attisdropped`;
  const described = (name: string) =>
    `pg_catalog.format('%I %s %s', ${name}, a.atttypid, a.atttypmod)`;
  const columnsMissing = `exists (select 1 from pg_catalog.unnest(${list}) as c(name)
                   where not exists (select 1 from pg_catalog.pg_attribute a where ${live(side, "a")} and a.attname = c.name))`;
  // The view as this script makes it: its mark, `security_invoker`, and its columns, by name, type
  // and modifier, in order: the source's (`t.*`, which Postgres expands when the view is made), then
  // the answer columns as the side table holds them, a column the side table lacks yet counting as
  // a difference. What the view reads is fixed by FacetDB's generator, so a release that changes it
  // beyond its columns must make this check see that too.
  const viewCurrent = `coalesce(pg_catalog.obj_description(${view}, 'pg_class') = ${quoteLiteral(SIDE_MARK)}
          and (select c.reloptions from pg_catalog.pg_class c where c.oid = ${view}) @> array['security_invoker=true']::text[]
          and array(select ${described("a.attname")} from pg_catalog.pg_attribute a
                     where ${live(view, "a")} order by a.attnum)
            = array(select ${described("a.attname")} from pg_catalog.pg_attribute a
                     where ${live(table, "a")} order by a.attnum)
              || array(select ${described("c.name")} from pg_catalog.unnest(${list}) with ordinality as c(name, n)
                         left join pg_catalog.pg_attribute a on ${live(side, "a")} and a.attname = c.name
                        order by c.n), false)`;
  const markStale = `pg_catalog.obj_description(${side}, 'pg_class') is distinct from ${quoteLiteral(
    sideTableMark({ schema: source.schema ?? "public", table: source.table }),
  )}`;
  const securityOff = `not coalesce((select c.relrowsecurity from pg_catalog.pg_class c where c.oid = ${side}), false)`;
  const policiesMissing = `(select count(*) from pg_catalog.pg_policy p
                  where p.polrelid = ${side} and p.polname in (${SIDE_POLICIES.map(quoteLiteral).join(", ")})) < ${SIDE_POLICIES.length}`;
  return {
    side,
    view,
    columnsMissing,
    viewCurrent,
    viewDrops: `${view} is not null and not ${viewCurrent}`,
    markStale,
    securityOff,
    policiesMissing,
  };
}

/**
 * The side table's and the view's locks, taken right after the customer's table (`installSql`) and
 * only when this run changes them: `nowait`, so migrate never waits for a lock while it holds the
 * customer's table. A wait there could close a cycle with an application transaction that holds one
 * of them and then needs the customer's table (one that read the side table and then writes the
 * table; a query on the view in flight, which holds the view and waits at the table), and Postgres
 * would end one of the two; no single order is safe, since the triggers write the table and then
 * the side table. A busy one stops the run at once, in `table-busy`'s words (engine/run.ts), the
 * transaction rolled back. The side table goes first: locking the view locks every table it reads
 * in the same mode (Postgres 11 and later), and the side table's condition holds whenever the
 * view's does, so the view's lock finds the other two already held. `rebuild` (the side key follows
 * a changed key's type) changes both whatever the catalog says. The customer's table is read only
 * through the catalog here; a run that changes nothing of the side table or the view takes no lock
 * on either.
 */
export function sideTableLocks(
  source: SideTableSource,
  names: readonly string[],
  options: { readonly rebuild?: boolean } = {},
): readonly string[] {
  bodySafe(source);
  const conditions = sideConditions(source, names);
  const rebuild = options.rebuild === true;
  const changes = [
    conditions.columnsMissing,
    conditions.markStale,
    conditions.securityOff,
    conditions.policiesMissing,
    `not ${conditions.viewCurrent}`,
  ];
  return [
    onlyWhen(
      rebuild
        ? `${conditions.side} is not null`
        : `${conditions.side} is not null\n     and (${changes.join("\n          or ")})`,
      [sideTableNowait(source)],
    ),
    // The view's lock. A rebuild of the view alone (the customer added a column to the table, the
    // most common change of all) needs the side table too: locking a view locks every table it
    // reads, in the same mode, so this takes the side table in access exclusive mode as well. That
    // is why the side table's condition above holds whenever this one does, and why the side table
    // is asked for first, by itself.
    onlyWhen(rebuild ? `${conditions.view} is not null` : conditions.viewDrops, [
      sideViewNowait(source),
    ]),
  ];
}

/**
 * Whether the install drops the view (and so makes it again): the very condition its script runs
 * `drop view` under, read by migrate's plan to refuse only a migrate that would drop a view others
 * depend on (`names`: the answer columns the view shows, in install order). A plan that aligns the
 * side key's type drops the view whatever this says.
 */
export function sideViewDropsSql(source: SideTableSource, names: readonly string[]): string {
  return sideConditions(source, names).viewDrops;
}

/** The side table's lock as `sideTableLocks` takes it; `run` knows a busy side table by it. */
export function sideTableNowait(source: Pick<SideTableSource, "table">): string {
  return `lock table ${quoteTable({ schema: SIDE_TABLE_SCHEMA, name: sideTableName(source.table) })} in access exclusive mode nowait`;
}

/** The view's lock as `sideTableLocks` takes it; `run` knows a busy view by it. */
export function sideViewNowait(source: Pick<SideTableSource, "table" | "schema">): string {
  return `lock table ${quoteTable({ schema: source.schema, name: sideViewName(source.table) })} in access exclusive mode nowait`;
}

/**
 * The side table and its view. The table carries the key and exactly the columns inline mode adds
 * to the source table (`columns`, same definitions, same order), each added only when it is missing
 * and the mark written only when it differs, so a run with nothing to change takes no lock on the
 * side table (`add column if not exists` alone takes access exclusive even when every column is
 * there). No constraint on it references the source (an earlier version's foreign key is gone), so
 * the customer's TRUNCATE succeeds while it stands. Two FacetDB objects still hold the customer's
 * table: the view is `select t.*`, so while it stands a change of type or a drop of ANY column of
 * the table is refused, and so is a plain drop of the table; the side table's read policy reads the
 * key and the table, so it holds the key's type and a plain drop too, and so does the re-key
 * trigger's `update of <key>` (side-triggers.ts). Its mark and that policy tie it to its source
 * (side-mark.ts: the source's schema and table in its comment, the table's oid in the policy's
 * dependency). The view reads `source.*` plus the answer columns; a record without a side row
 * (never answered, or inserted without the trigger) reads as pending and unreviewed, the defaults
 * inline mode gives. It runs with the caller's rights (`security_invoker`, Postgres 15), so the
 * source's row-level security applies to whoever reads it; a Supabase REST role sees through it
 * exactly what it sees in the table. It is dropped and created, not replaced: `t.*` is expanded at
 * creation, and `create or replace` would refuse the next run after the application added a column.
 * It is dropped only when it differs from the view this script makes (its columns, its mark,
 * `security_invoker`), and made only when it is not there, so a run that changes nothing takes no
 * lock on it. Both relations carry a mark (the view the bare one); `migrate` refuses to touch a
 * relation of these names that does not. `whileViewDropped` runs between the drop and the create,
 * the view dropped whatever it reads: `migrate --prune` drops the side table's columns of removed
 * questions there, since the view reads them by name, and the install aligns the side key's type
 * there.
 */
export function sideTableStatements(
  source: SideTableSource,
  columns: readonly ColumnDefinition[],
  options: { readonly whileViewDropped?: readonly string[] } = {},
): readonly string[] {
  if (source.keyType === undefined) {
    throw new Error(
      `side-table mode needs the type of ${source.table}'s key column (${source.key}); migrate reads it from the catalog`,
    );
  }
  const side = sideTableRelation(source);
  const view = sideViewRelation(source);
  const sourceTable = quoteTable({ schema: source.schema, name: source.table });
  const key = quoteIdent(source.key);
  const defaults: Readonly<Record<string, string>> = {
    [STATUS_COLUMN]: "'pending'",
    [REVIEWED_COLUMN]: "false",
  };
  const selected = columns.map(([name]) => {
    const fallback = defaults[name];
    const column = `a.${quoteIdent(name)}`;
    return fallback === undefined
      ? column
      : `coalesce(${column}, ${fallback}) as ${quoteIdent(name)}`;
  });
  bodySafe(source);
  const conditions = sideConditions(
    source,
    columns.map(([name]) => name),
  );
  // Prune's dropped columns and the side key's new type need the view gone whatever it reads.
  const rebuild = (options.whileViewDropped ?? []).length > 0;
  return [
    `create table if not exists ${side} (\n  ${key} ${source.keyType} primary key\n)`,
    onlyWhen(conditions.columnsMissing, [
      `alter table ${side}\n${columns
        .map(
          ([name, definition]) =>
            `      add column if not exists ${quoteIdent(name)} ${definition}`,
        )
        .join(",\n")}`,
    ]),
    onlyWhen(conditions.markStale, [
      `comment on table ${side} is ${quoteLiteral(sideTableMark({ schema: source.schema ?? "public", table: source.table }))}`,
    ]),
    // The customer's grants on the view (an app reader, a REST role) outlive the drop: saved from
    // the catalog into a temp table that lives for the transaction, re-applied after the create.
    // The owner's own rights are implicit and skipped. Names come from the settings, not the text.
    `do $$
begin
  create temp table if not exists facetdb_view_grants (grantee_sql text, privilege text, grantable boolean) on commit drop;
  delete from facetdb_view_grants;
  insert into facetdb_view_grants
    select case when a.grantee = 0 then 'public' else quote_ident(pg_catalog.pg_get_userbyid(a.grantee)) end,
           a.privilege_type, a.is_grantable
      from pg_catalog.pg_class c
      join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      cross join lateral pg_catalog.aclexplode(c.relacl) a
     where n.nspname = current_setting('${VIEW_SCHEMA_SETTING}') and c.relname = current_setting('${VIEW_NAME_SETTING}')
       and a.grantee <> c.relowner;
end $$`,
    // Dropped only when it is not the view this script makes (`sideConditions`), so a run with
    // nothing to change leaves it, and its readers, alone.
    rebuild ? `drop view if exists ${view}` : onlyWhen(conditions.viewDrops, [`drop view ${view}`]),
    ...(options.whileViewDropped ?? []),
    // Made, marked and given back its grants only when it is not there (just dropped, or never made).
    `do ${BODY_TAG}
declare
  g record;
begin
  if ${conditions.view} is null then
    create view ${view} with (security_invoker = true) as
    select t.*,
      ${selected.join(",\n      ")}
      from ${sourceTable} t
      left join ${side} a on a.${key} = t.${key};
    comment on view ${view} is '${SIDE_MARK}';
    for g in select * from facetdb_view_grants loop
      execute format('grant %s on %I.%I to %s%s', g.privilege, current_setting('${VIEW_SCHEMA_SETTING}'),
                     current_setting('${VIEW_NAME_SETTING}'), g.grantee_sql,
                     case when g.grantable then ' with grant option' else '' end);
    end loop;
  end if;
end ${BODY_TAG}`,
  ];
}

/** The key's name and its new type, for the check before the side key follows the table's. */
const KEY_SETTING = "facetdb.install_key";
const KEY_TYPE_SETTING = "facetdb.install_key_type";

/** The SQLSTATE the alignment raises when a side key would not survive the new type unchanged. */
export const KEY_MISFIT_STATE = "FD054";

/**
 * Why the side key cannot follow the table's key to `type`, in words migrate refuses in before it
 * runs and the script raises in when it runs. `table` is `schema.table`, `side` the side table.
 */
export function keyMisfit(table: string, side: string, type: string): string {
  return `${table}: some answers in ${side} have keys that ${type} cannot hold unchanged, so its key cannot follow the table's; nothing was changed. Change the key's type back, or delete those answers (the decision log keeps them), then run facetdb migrate again.`;
}

/**
 * The side key's type made the source key's again, after the customer changed the key's type: the
 * worker's write of a key the old type cannot hold fails until it is. Run while the view is dropped
 * (`whileViewDropped`). The read policy reads the key, and Postgres refuses to change the type of a
 * column a policy reads, so it is dropped here and made again later in the same transaction
 * (`sideTableSecurityStatements`): the policy is the tie, and a failure anywhere rolls back with it
 * in place. First the tie is checked as the plan read it (the policy may be gone: the customer
 * dropped it to change the key's type), then every side key is read as the new type: a key that
 * cannot be, or that reads back differently (`varchar(10)` cutting a longer one, `bigint` beyond
 * `integer`, an upper-case uuid in text), stops the script in `keyMisfit`'s words, so no value is
 * ever cut or changed. The change rewrites the side table under an access exclusive lock, as the
 * plan's lock list says.
 */
export function sideKeyAlignment(
  source: SideTableSource & { readonly keyType: string },
): readonly string[] {
  const side = sideTableRelation(source);
  const key = quoteIdent(source.key);
  const setting = (name: string) => `pg_catalog.current_setting('${name}')`;
  const words = quoteLiteral(`FacetDB: ${keyMisfit("%s.%s", `${SIDE_TABLE_SCHEMA}.%s`, "%s")}`);
  const raise = `raise exception using errcode = '${KEY_MISFIT_STATE}', message = pg_catalog.format(${words},
      ${setting(SOURCE_SCHEMA_SETTING)}, ${setting(SOURCE_TABLE_SETTING)}, ${setting(SIDE_TABLE_SETTING)}, ${setting(KEY_TYPE_SETTING)})`;
  return [
    `select set_config(${quoteLiteral(KEY_SETTING)}, ${quoteLiteral(source.key)}, true), set_config(${quoteLiteral(KEY_TYPE_SETTING)}, ${quoteLiteral(source.keyType)}, true)`,
    sideTieGuardSql(
      SIDE_TABLE_SCHEMA,
      `current_setting('${SOURCE_SCHEMA_SETTING}')`,
      `current_setting('${SOURCE_TABLE_SETTING}')`,
      { policyMayBeGone: true },
    ),
    `drop policy if exists ${quoteIdent(SIDE_READ_POLICY)} on ${side}`,
    `do $$
declare
  v_misfit boolean;
begin
  execute format('select exists (select 1 from %I.%I a where ((a.%I::text)::%s)::text is distinct from a.%I::text)',
                 '${SIDE_TABLE_SCHEMA}', current_setting('${SIDE_TABLE_SETTING}'), current_setting('${KEY_SETTING}'),
                 current_setting('${KEY_TYPE_SETTING}'), current_setting('${KEY_SETTING}'))
    into v_misfit;
  if v_misfit then
    ${raise};
  end if;
exception when data_exception then
  ${raise};
end $$`,
    `alter table ${side} alter column ${key} type ${source.keyType} using (${key}::text)::${source.keyType}`,
  ];
}

/**
 * What the owner of the trigger functions needs on the side table: read the key and the status and
 * update the status, so `enqueue_side` can put a changed record's stored status back to pending
 * (`onChange: reset`); delete and truncate, so the record's answers go with a deleted, truncated or
 * re-keyed record (side-triggers.ts). Nothing else: no insert, no other column read. Truncate is a
 * right on the whole table, which Postgres cannot narrow.
 */
export function sideTableEnqueuerGrants(source: SideTableSource, role: string): readonly string[] {
  const side = sideTableRelation(source);
  const key = quoteIdent(source.key);
  const status = quoteIdent(STATUS_COLUMN);
  return [
    `grant select (${key}, ${status}), update (${status}) on ${side} to ${role}`,
    `grant delete, truncate on ${side} to ${role}`,
  ];
}

/**
 * Row-level security on the side table, mirroring the source's: a reader sees a side row only
 * when it can see the source row (the policy's subquery runs as the reader, so the source's own
 * policies decide), while the worker and the trigger's owner see and write every row. Without it,
 * select on the side table would show a tenant every record's answers.
 * Emitted after the worker role exists; the names reach the block as settings, the key through
 * FacetDB's own dollar tag.
 */
export function sideTableSecurityStatements(
  source: SideTableSource,
  workerRole: string,
  enqueueRole: string,
): readonly string[] {
  bodySafe(source);
  return [
    // Only while it is off: `enable row level security` takes access exclusive even when it is on.
    onlyWhen(sideConditions(source, []).securityOff, [
      `alter table ${sideTableRelation(source)} enable row level security`,
    ]),
    `do ${BODY_TAG}
begin
  if not exists (select 1 from pg_catalog.pg_policies where schemaname = '${SIDE_TABLE_SCHEMA}'
                  and tablename = current_setting('${SIDE_TABLE_SETTING}') and policyname = 'facetdb_side_reads') then
    execute format('create policy %I on %I.%I for select using (exists (select 1 from %I.%I s where s.%I = %I.%I.%I))',
                   'facetdb_side_reads', '${SIDE_TABLE_SCHEMA}', current_setting('${SIDE_TABLE_SETTING}'),
                   current_setting('${SOURCE_SCHEMA_SETTING}'), current_setting('${SOURCE_TABLE_SETTING}'), ${quoteLiteral(source.key)},
                   '${SIDE_TABLE_SCHEMA}', current_setting('${SIDE_TABLE_SETTING}'), ${quoteLiteral(source.key)});
  end if;
  if not exists (select 1 from pg_catalog.pg_policies where schemaname = '${SIDE_TABLE_SCHEMA}'
                  and tablename = current_setting('${SIDE_TABLE_SETTING}') and policyname = 'facetdb_side_workers') then
    execute format('create policy %I on %I.%I to %I, %I using (true) with check (true)',
                   'facetdb_side_workers', '${SIDE_TABLE_SCHEMA}', current_setting('${SIDE_TABLE_SETTING}'), ${quoteLiteral(workerRole)}, ${quoteLiteral(enqueueRole)});
  end if;
end ${BODY_TAG}`,
  ];
}

/**
 * The worker's rights on the side table: read and insert its own columns and the key (a first
 * answer inserts the row), update its own columns only. The source table needs select on the state
 * columns and nothing more (the caller grants that).
 */
export function sideTableWorkerGrants(
  source: SideTableSource,
  owned: readonly string[],
  role: string,
): readonly string[] {
  const side = sideTableRelation(source);
  const withKey = [source.key, ...owned].map(quoteIdent).join(", ");
  return [
    `grant select (${withKey}) on ${side} to ${role}`,
    `grant insert (${withKey}) on ${side} to ${role}`,
    `grant update (${owned.map(quoteIdent).join(", ")}) on ${side} to ${role}`,
  ];
}
