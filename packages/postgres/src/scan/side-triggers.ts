import { JOBS_TABLE, quoteIdent, quoteLiteral, quoteTable } from "../sql/index.ts";
import { sideMarkSql, sideReadsSql } from "./side-mark.ts";
import { SIDE_TABLE_SCHEMA, type SideTableSource, sideTableName } from "./side-table.ts";

/**
 * The side table follows its records. With no foreign key from the side table to the customer's
 * table, four triggers on the customer's table, beside the change capture, keep a record's answers
 * from outliving it and a new record from starting with another's:
 * - after insert: the side rows under the keys just inserted go, whatever left them (a delete
 *   made while the triggers did not fire, a restore, a worker's write that landed just after a
 *   delete), so a new record never starts with another record's answers. Once per statement over
 *   its inserted rows (a transition table, which holds only rows really inserted: an `insert … on
 *   conflict do update` that updates a record leaves its answers and its reviewed flag). Its cost,
 *   measured on Postgres 17 beside the capture: about a quarter of a millisecond on a single-row
 *   insert (0.23 to 0.30 ms, 13 to 18 %), a few percent (2 to 7 %) on 200,000 rows inserted in one
 *   statement. On a partitioned table it fires per row, the one form Postgres fires on a partition
 *   for a row inserted there directly or moved there by an update, where a bulk insert takes about
 *   half again as long (the per-row form, measured on a plain table);
 * - after delete, once per statement: the side rows of the deleted records go, in one delete joined
 *   to the statement's deleted rows (a row trigger ran one dynamic statement per row: 200,000 rows
 *   took 22 s in place of 1.3 s, measured on Postgres 17);
 * - after truncate, once per statement: the side table is truncated too, or, when another session
 *   holds any lock on it (a reader, the worker's write in flight) or the customer's own session has
 *   it open (a cursor), emptied by a delete that waits for no table lock, so FacetDB never closes a
 *   lock cycle with the customer's TRUNCATE. On a
 *   table with inheritance children it cannot tell `truncate only` (the children keep their rows)
 *   from a plain truncate, and it never reads the customer's table (the enqueue role holds no
 *   right there): it keeps the side table as it is and warns, and prune removes what is gone;
 * - after update, per row, only when the key changed (`when`, so no other update calls it, and a
 *   key a BEFORE trigger of the customer's changed counts too): the side rows under the old and the
 *   new key go and the new key is queued as the capture queues it, so the record starts fresh under
 *   its new key, in either `onChange` (its earlier answers stay in the decision log). Its `when`
 *   reads the key column, so, like the view and the read policy, it holds the key's type:
 *   Postgres refuses `alter column <key> type` while it stands.
 *
 * Each function runs as the enqueue role (`security definer`, `set search_path = ''`, every name
 * qualified, the side table reached through `format('%I.%I')`), takes the trigger arguments
 * `enqueue_side` takes (`sideTriggerArguments`: the key column, the queue prefix, `facetdb`,
 * `<table>_answers` and the key's type oid). No argument ever reaches SQL text but through `%I`,
 * a cast to `regclass` or a cast to `oid`: never into a `format` template, never as a `%s`. It stops
 * with an error only when it is called otherwise than FacetDB installs it, which only an admin
 * attaching it elsewhere can do. It acts only on the side table tied to the table it fires on, read
 * as the root of its partition tree (Postgres fires a partitioned table's row triggers on the
 * partition that holds the row): the side table's read policy reads that table by oid
 * (`sideReadsSql`), or, while the policy is gone (the customer dropped it to change the key's type,
 * until the next migrate), its mark names that table's current name. When the side table is
 * missing, not tied to it, or no longer writable by the enqueue role (checked first, so no error
 * and no subtransaction is spent per row), it changes nothing, raises a warning, and the
 * customer's statement goes on: nothing of FacetDB's ever stops a customer's insert, delete,
 * truncate or key update. Execute is revoked from public, on these and on the enqueue functions,
 * so only the enqueue role's members (the installing admin) and superusers can attach them. Keys
 * compare by the key's own equality, which each function reads from the catalog itself
 * (`keyEquality`), so the side key's index serves even a type whose operator lives outside
 * pg_catalog. While the side key's type is not the table's
 * (the customer changed it, and migrate has not run since), keys compare as text, which reads the
 * whole side table on every insert, delete and key update, and the capture's update on every
 * insert and update: run facetdb migrate right away.
 *
 * What the triggers do not see leaves a side row whose record is gone, until `migrate --prune`
 * deletes it: a delete, truncate or key update made while they do not fire (`alter table …
 * disable trigger`, `session_replication_role = replica` as `pg_restore --disable-triggers` and
 * logical replication's apply set it, a restore of the customer's table alone); a delete or
 * truncate aimed at one partition directly (the statement triggers are the partitioned table's); a
 * detached or dropped partition; a truncate of a table with inheritance children; the old key of a
 * row a key update moves to another partition (Postgres runs the move as a delete and an insert,
 * firing no row-level update trigger and no delete statement trigger: the insert trigger cleans the new key and the
 * capture queues it; a per-row delete trigger would clean the old one, at one dynamic statement per
 * deleted row, 22 s in place of 1.3 s for 200,000 rows, so prune does); and a worker's write that
 * lands just after a delete, from a snapshot taken before the delete committed (a statement's
 * length under read committed, a whole transaction's under repeatable read). Such a row harms no
 * record: the insert trigger and the re-key trigger remove it the moment a record comes to its
 * key. What neither the triggers nor prune see: a record deleted and another inserted under the
 * same key, both while the triggers do not fire, leave no orphan, and the new record shows the old
 * one's answers and is never asked. The cure is a backfill that skips a done record only when the
 * decision log's `state_hash` for it matches the row's current hash.
 */

/** The trigger functions, by name in the `facetdb` schema. */
export const SIDE_INSERT_FUNCTION = "side_insert";
export const SIDE_DELETE_FUNCTION = "side_delete";
export const SIDE_TRUNCATE_FUNCTION = "side_truncate";
export const SIDE_REKEY_FUNCTION = "side_rekey";

/** The four, in install order. */
export const SIDE_TRIGGER_FUNCTIONS: readonly string[] = [
  SIDE_INSERT_FUNCTION,
  SIDE_DELETE_FUNCTION,
  SIDE_TRUNCATE_FUNCTION,
  SIDE_REKEY_FUNCTION,
];

/** The names the statement triggers give their statement's rows. */
const INSERTED_ROWS = "facetdb_inserted";
const DELETED_ROWS = "facetdb_deleted";

/**
 * The four triggers' names on a table: FacetDB's capture trigger's name and a three-letter
 * suffix, so the longest table side-table mode takes (50 bytes, `sideViewName`) stays within
 * Postgres's 63 and no name is cut.
 */
export function sideTriggerNames(table: string): {
  readonly inserted: string;
  readonly deleted: string;
  readonly truncated: string;
  readonly rekeyed: string;
} {
  return {
    inserted: `facetdb_${table}_ins`,
    deleted: `facetdb_${table}_del`,
    truncated: `facetdb_${table}_trn`,
    rekeyed: `facetdb_${table}_key`,
  };
}

function qualified(name: string): string {
  return `${quoteIdent(SIDE_TABLE_SCHEMA)}.${quoteIdent(name)}`;
}

/** The warning when the side table cannot be cleaned: the customer's statement goes on. */
const UNCLEANED = `'FacetDB: %.% is missing, not tied to %.%, or not writable by FacetDB, so the answers under the keys this % touched were not cleaned; the % went on. Run facetdb migrate, then facetdb migrate --prune.',
      tg_argv[2], tg_argv[3], v_schema, v_table, pg_catalog.lower(tg_op), pg_catalog.lower(tg_op)`;

/**
 * The declarations and checks every function begins with: called as installed; the side table its
 * arguments name, tied to the root of the firing table, and writable as `rights` says; and whether
 * the key compares in its own type (the side key and the table's key share it) or, until migrate
 * aligns the side key after the customer changed the key's type, as text.
 */
function preamble(
  name: string,
  wrongly: string,
  installed: string,
  rights: readonly string[],
): string {
  // One check per `if`, in order: a right is asked only of what the checks before found there.
  const unless = (condition: string) => `
  if not (${condition}) then
    raise warning ${UNCLEANED};
    return null;
  end if;`;
  return `declare
  v_side regclass := pg_catalog.to_regclass(pg_catalog.format('%I.%I', tg_argv[2], tg_argv[3]));
  v_root regclass := coalesce(pg_catalog.pg_partition_root(tg_relid), tg_relid);
  v_schema name;
  v_table name;
  v_key text := tg_argv[0];
  v_type oid;
  v_same boolean;
  v_new text;
  v_op text;
begin
  if ${wrongly} or tg_argv[2] is distinct from ${quoteLiteral(SIDE_TABLE_SCHEMA)} then
    raise exception 'FacetDB: ${SIDE_TABLE_SCHEMA}.${name} runs only as the ${installed} trigger FacetDB installs';
  end if;
  select n.nspname, c.relname into v_schema, v_table
    from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
   where c.oid = v_root;
  v_type := (select a.atttypid from pg_catalog.pg_attribute a
              where a.attrelid = v_side and a.attname = v_key and not a.attisdropped);
  v_same := v_type = (select a.atttypid from pg_catalog.pg_attribute a
                       where a.attrelid = tg_relid and a.attname = v_key and not a.attisdropped);
  if v_side is null or v_same is null
     or not (exists (${sideReadsSql("v_side")} and d.refobjid = v_root)
             or (not exists (select 1 from pg_catalog.pg_policy p
                              where p.polrelid = v_side and p.polname = 'facetdb_side_reads')
                 and pg_catalog.obj_description(v_side, 'pg_class') = ${sideMarkSql("v_schema", "v_table")})) then
    raise warning ${UNCLEANED};
    return null;
  end if;${rights.map(unless).join("")}
${keyEquality("v_type", "v_side", "v_op")}`;
}

/** Delete, and read the key it deletes by. */
const DELETES = [
  "pg_catalog.has_table_privilege(v_side, 'DELETE')",
  "pg_catalog.has_column_privilege(v_side, v_key, 'SELECT')",
];

/**
 * The key's equality operator, into `op`, read by the function itself from the catalog, never
 * taken as text from a caller. `type` is the key's type, or the type under it for a domain.
 * - A type of Postgres's own (oid below 16384, every one of initdb's): a plain `=`, which the
 *   functions' empty search path resolves among pg_catalog's operators, with no catalog read.
 * - Any other (an enum, an extension's such as citext, whose `=` is public's): the btree equality
 *   (strategy 3) of the side key's primary-key index, rendered `operator(<schema>.<name>)` from
 *   the catalog's own names. With `given`, an oid variable (`enqueue_side`'s sixth argument, the
 *   operator migrate read), that oid is used, rendered by `regoper`, only once the catalog confirms it is
 *   a btree strategy-3 equality of `type` (one read of pg_amop); anything else falls to the
 *   lookup. Per row, measured on 400,000 citext keys inserted in bulk: the lookup +51 %, the
 *   confirmed oid +28 %; a single-row insert, no difference measured.
 * `op` goes into SQL only as a `%s` argument of `format`, never into its template.
 */
export function keyEquality(type: string, side: string, op: string, given?: string): string {
  const lookup = `select pg_catalog.format('operator(%I.%s)', n.nspname, o.oprname) into ${op}
      from pg_catalog.pg_index i
      join pg_catalog.pg_opclass c on c.oid = i.indclass[0]
      join pg_catalog.pg_amop m on m.amopfamily = c.opcfamily and m.amopmethod = c.opcmethod
       and m.amopstrategy = 3 and m.amoplefttype = c.opcintype and m.amoprighttype = c.opcintype
      join pg_catalog.pg_operator o on o.oid = m.amopopr
      join pg_catalog.pg_namespace n on n.oid = o.oprnamespace
     where i.indrelid = ${side} and i.indisprimary;`;
  // 403 is btree's access method (BTREE_AM_OID, fixed since Postgres 7).
  return `  if ${type} >= 16384 then${
    given === undefined
      ? `
    ${lookup}`
      : `
    if exists (select from pg_catalog.pg_amop m
                where m.amopopr = ${given} and m.amopmethod = 403 and m.amopstrategy = 3
                  and m.amoplefttype = ${type} and m.amoprighttype = ${type}) then
      ${op} := pg_catalog.format('operator(%s)', ${given}::pg_catalog.regoper);
    else
      ${lookup}
    end if;`
  }
  end if;
  ${op} := coalesce(${op}, '=');`;
}

/** Trigger argument `n` as an oid when it is written as one, else null: never an error. */
export function oidArgument(n: number): string {
  return `case when tg_argv[${n}] ~ '^[0-9]{1,10}$'
              then case when tg_argv[${n}]::bigint < 4294967296 then tg_argv[${n}]::bigint::oid end end`;
}

/** `a.<key> = o.<key>` in the key's type, by its equality (`%3$s`), or as text while the types differ. */
const MATCH = `case when v_same then 'a.%2$I %3$s o.%2$I' else 'a.%2$I::text = o.%2$I::text' end`;

/** `a.<key>` is the key of the trigger's row `$1`. */
const ROW_MATCH = `case when v_same then 'a.%2$I %3$s ($1).%2$I' else 'a.%2$I::text = ($1).%2$I::text' end`;

/**
 * The four functions, created or replaced together, run as the enqueue role once the install
 * hands them over. Only what the trigger arguments name is ever touched, and only after the checks.
 */
export function sideTriggerFunctions(): readonly string[] {
  const header = (name: string) => `create or replace function ${qualified(name)}() returns trigger
language plpgsql security definer set search_path = '' as $$`;
  return [
    `${header(SIDE_INSERT_FUNCTION)}
${preamble(SIDE_INSERT_FUNCTION, "tg_when <> 'AFTER' or tg_op <> 'INSERT'", "after-insert", DELETES)}
  if tg_level = 'STATEMENT' then
    execute pg_catalog.format('delete from %1$s a using ${INSERTED_ROWS} o where ' || ${MATCH}, v_side, v_key, v_op);
  else
    execute pg_catalog.format('delete from %1$s a where ' || ${ROW_MATCH}, v_side, v_key, v_op) using new;
  end if;
  return null;
end $$`,
    `${header(SIDE_DELETE_FUNCTION)}
${preamble(SIDE_DELETE_FUNCTION, "tg_when <> 'AFTER' or tg_op <> 'DELETE' or tg_level <> 'STATEMENT'", "after-delete", DELETES)}
  execute pg_catalog.format('delete from %1$s a using ${DELETED_ROWS} o where ' || ${MATCH}, v_side, v_key, v_op);
  return null;
end $$`,
    `${header(SIDE_TRUNCATE_FUNCTION)}
${preamble(SIDE_TRUNCATE_FUNCTION, "tg_when <> 'AFTER' or tg_op <> 'TRUNCATE'", "after-truncate", [
  "pg_catalog.has_table_privilege(v_side, 'TRUNCATE')",
  "pg_catalog.has_table_privilege(v_side, 'DELETE')",
])}
  -- A table with inheritance children: a truncate of it alone (truncate only) keeps theirs, and
  -- nothing here can tell the two apart. A partitioned table is always truncated whole.
  if exists (select 1 from pg_catalog.pg_inherits i where i.inhparent = tg_relid)
     and (select c.relkind from pg_catalog.pg_class c where c.oid = tg_relid) <> 'p' then
    raise warning 'FacetDB: %.% has child tables, whose records a truncate may have kept, so %.% keeps its answers. Run facetdb migrate --prune to remove those of records that are gone.',
      v_schema, v_table, tg_argv[2], tg_argv[3];
    return null;
  end if;
  begin
    execute pg_catalog.format('lock table %s in access exclusive mode nowait', v_side);
    execute pg_catalog.format('truncate table %s', v_side);
  exception when lock_not_available or object_in_use then
    -- Another session holds the side table, or this one has it open (a cursor): a delete waits
    -- for no table lock and minds no open cursor.
    execute pg_catalog.format('delete from %s', v_side);
  end;
  return null;
end $$`,
    `${header(SIDE_REKEY_FUNCTION)}
${preamble(
  SIDE_REKEY_FUNCTION,
  "tg_when <> 'AFTER' or tg_op <> 'UPDATE' or tg_level <> 'ROW'",
  "after-update",
  [
    ...DELETES,
    `pg_catalog.to_regclass('${JOBS_TABLE}') is not null`,
    `pg_catalog.has_table_privilege('${JOBS_TABLE}', 'INSERT')`,
    `pg_catalog.has_column_privilege('${JOBS_TABLE}', 'record_key', 'SELECT')`,
    `pg_catalog.has_column_privilege('${JOBS_TABLE}', 'claimed_at', 'UPDATE')`,
    `pg_catalog.has_column_privilege('${JOBS_TABLE}', 'claimed_by', 'UPDATE')`,
  ],
)}
  -- The answers under the old key were the record's before; any under the new key were another's.
  execute pg_catalog.format(case when v_same then 'delete from %1$s a where a.%2$I %3$s ($1).%2$I or a.%2$I %3$s ($2).%2$I'
                                 else 'delete from %1$s a where a.%2$I::text in (($1).%2$I::text, ($2).%2$I::text)' end,
                            v_side, v_key, v_op) using old, new;
  execute pg_catalog.format('select ($1).%I::text', v_key) into v_new using new;
  insert into ${JOBS_TABLE} (record_key)
  values (tg_argv[1] || v_new)
  on conflict (record_key) do update set claimed_at = null, claimed_by = null;
  perform pg_catalog.pg_notify('facetdb_jobs', '');
  return null;
end $$`,
  ];
}

/**
 * The arguments every side-table mode trigger takes, `enqueue_side` included: the key column, the
 * table's queue prefix, `facetdb`, the side table, the key's type oid and its equality operator's
 * oid (each empty when migrate did not read it). Each reaches SQL only through `%I`, a cast to
 * `regclass` or an `oid`; the two oids only spare `enqueue_side` catalog reads per row, and the
 * catalog is asked whenever they do not match it (`keyEquality`).
 */
export function sideTriggerArguments(source: SideTableSource, prefix: string): readonly string[] {
  return [
    source.key,
    prefix,
    SIDE_TABLE_SCHEMA,
    sideTableName(source.table),
    source.keyTypeOid === undefined ? "" : String(source.keyTypeOid),
    source.keyEqualityOid === undefined ? "" : String(source.keyEqualityOid),
  ];
}

/** The functions handed to the enqueue role, and execute taken from public. */
export function sideTriggerOwnership(role: string): readonly string[] {
  return SIDE_TRIGGER_FUNCTIONS.flatMap((name) => [
    `alter function ${qualified(name)}() owner to ${role}`,
    `revoke execute on function ${qualified(name)}() from public`,
  ]);
}

/**
 * The four triggers on the customer's table, each dropped and created (Postgres 13 has no
 * `create or replace trigger`). `prefix` is the table's queue prefix (`queueKeyPrefix`);
 * `partitioned` says the table is a partitioned one, whose insert trigger fires per row.
 */
export function sideTriggerStatements(
  source: SideTableSource,
  prefix: string,
  partitioned: boolean,
): readonly string[] {
  const table = quoteTable({ schema: source.schema, name: source.table });
  const key = quoteIdent(source.key);
  const names = sideTriggerNames(source.table);
  const args = sideTriggerArguments(source, prefix).map(quoteLiteral).join(", ");
  return [
    `drop trigger if exists ${quoteIdent(names.inserted)} on ${table}`,
    `create trigger ${quoteIdent(names.inserted)} after insert on ${table}
  ${partitioned ? "for each row" : `referencing new table as ${INSERTED_ROWS} for each statement`}
  execute function ${qualified(SIDE_INSERT_FUNCTION)}(${args})`,
    `drop trigger if exists ${quoteIdent(names.deleted)} on ${table}`,
    `create trigger ${quoteIdent(names.deleted)} after delete on ${table}
  referencing old table as ${DELETED_ROWS} for each statement
  execute function ${qualified(SIDE_DELETE_FUNCTION)}(${args})`,
    `drop trigger if exists ${quoteIdent(names.truncated)} on ${table}`,
    `create trigger ${quoteIdent(names.truncated)} after truncate on ${table}
  for each statement execute function ${qualified(SIDE_TRUNCATE_FUNCTION)}(${args})`,
    `drop trigger if exists ${quoteIdent(names.rekeyed)} on ${table}`,
    `create trigger ${quoteIdent(names.rekeyed)} after update on ${table}
  for each row when (old.${key} is distinct from new.${key})
  execute function ${qualified(SIDE_REKEY_FUNCTION)}(${args})`,
  ];
}
