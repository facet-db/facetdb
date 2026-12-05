import { LOCK_TIMEOUT, quoteIdent, quoteLiteral, type SqlQuery } from "../sql/index.ts";
import { flag, text, textOrNull } from "./rows.ts";
import {
  rekeyNotes,
  SCHEMA_VERSION,
  STORE_APPEND_ONLY_TABLES,
  STORE_FUNCTIONS,
  STORE_SEQUENCES,
  STORE_TABLES,
  STORE_VERSION_TABLE,
  STORE_WORKER_HOLD_COLUMNS,
  STORE_WORKER_READ_ONLY_TABLES,
  STORE_WORKER_SET_ONCE_COLUMN,
  STORE_WORKER_UPSERT_TABLES,
  storeStepBody,
  storeStepHead,
  storeVersion,
} from "./schema.ts";

/**
 * The store in a database of its own, run by an admin login of its own. `facetdb migrate
 * --store-admin-url` runs the store's step as that login (`planStoreAdminStep`): it takes the
 * store's schema, tables and function from `DATABASE_URL`'s login when that login owns them (a
 * store installed before), runs the store's migrations and puts the install's salt in, then gives
 * `DATABASE_URL`'s login exactly what the worker uses there: the rights the shared-store install
 * gives the worker, table for table (`storeTableRights`, the one definition install/sql.ts uses
 * too), built from the store's lists (`STORE_TABLES`, the sequences, the function), so a table a
 * later migration adds is granted by the list.
 *
 * What the login may do is read as its EFFECTIVE rights (`heldSql`): every privilege `has_*_privilege`
 * says it holds on every object of the store, on every schema (CREATE) and on the database (CREATE),
 * for the login and for every role it may become (a member, inherited or not: it may `set role`),
 * PUBLIC's grants included; the roles' attributes (SUPERUSER, CREATEROLE, CREATEDB, REPLICATION);
 * and what any of those roles owns in the store. Who holds each right is read from the access lists
 * (their defaults when they have none). Anything beyond the worker's list is "excess": the plan
 * refuses before anything runs what its own revokes cannot take back (a right held by PUBLIC or by
 * another role, an attribute, a schema of the database the store does not own), naming the statement
 * the object's owner runs, and the guard at the end of the step's transaction refuses whatever is
 * left, rolling the whole step back. BYPASSRLS is not refused: no store table has row-level
 * security, so it lets the login read or change nothing its grants do not already allow. TEMP on
 * the database stays (PUBLIC's by default): the words say temporary tables may still be made.
 */

/** The store's schema, as every statement here names it. */
const SCHEMA = quoteIdent("facetdb");

/** A store table as the statements name it. */
const tableName = (name: string) => `${SCHEMA}.${quoteIdent(name)}`;

/** The store's schema's oid, or null while it is absent. */
const NAMESPACE = "(select n.oid from pg_catalog.pg_namespace n where n.nspname = 'facetdb')";

/**
 * The search path every statement of the store admin's runs under (the step's `set local`, the admin
 * connections' session): the catalog first and the session's own temporary schema last, so nothing
 * the worker's login could create in `public` (writable by PUBLIC before Postgres 15) can stand in
 * for a function the admin's SQL calls (CVE-2018-1058's pattern).
 */
export const ADMIN_SEARCH_PATH = "pg_catalog, pg_temp";

/**
 * The rights the worker's login holds on one store table: the reviewer accounts read only, the
 * append-only logs read and inserted into, the set in force upserted, every other table read and
 * written. The shared-store install's grants and this step's both come from here.
 */
export function storeTableRights(name: string): string {
  if (STORE_WORKER_READ_ONLY_TABLES.includes(name)) {
    return "select";
  }
  if (STORE_APPEND_ONLY_TABLES.includes(name)) {
    return "select, insert";
  }
  if (STORE_WORKER_UPSERT_TABLES.includes(name)) {
    return "select, insert, update";
  }
  return "select, insert, update, delete";
}

/** A function's bare name from its signature: `reserve_usage` from `facetdb.reserve_usage(…)`. */
const functionName = (signature: string) =>
  signature.slice(signature.indexOf(".") + 1, signature.indexOf("("));

/**
 * Every right the worker's login holds in the store, as `heldSql` labels them: one
 * `[object, privilege]` pair each, the object as `schema facetdb`, `table decisions`, `sequence
 * runs_id_seq`, `column question_set_versions.held_by` or `function reserve_usage`.
 */
function expectedPairs(): readonly (readonly [string, string])[] {
  const pairs: (readonly [string, string])[] = [["schema facetdb", "USAGE"]];
  for (const name of STORE_TABLES) {
    for (const right of storeTableRights(name).split(", ")) {
      pairs.push([`table ${name}`, right.toUpperCase()]);
    }
  }
  pairs.push([`table ${STORE_VERSION_TABLE}`, "SELECT"]);
  pairs.push([
    `column ${STORE_WORKER_SET_ONCE_COLUMN.table}.${STORE_WORKER_SET_ONCE_COLUMN.column}`,
    "UPDATE",
  ]);
  for (const column of STORE_WORKER_HOLD_COLUMNS.columns) {
    pairs.push([`column ${STORE_WORKER_HOLD_COLUMNS.table}.${column}`, "UPDATE"]);
  }
  for (const name of STORE_SEQUENCES) {
    pairs.push([`sequence ${name}`, "SELECT"], [`sequence ${name}`, "USAGE"]);
  }
  for (const signature of STORE_FUNCTIONS) {
    pairs.push([`function ${functionName(signature)}`, "EXECUTE"]);
  }
  return pairs;
}

/** Pairs as lines, one per object: `table decisions: INSERT, SELECT`, sorted. */
function asLines(pairs: readonly (readonly [string, string])[]): string[] {
  const byObject = new Map<string, string[]>();
  for (const [object, privilege] of pairs) {
    byObject.set(object, [...(byObject.get(object) ?? []), privilege]);
  }
  return [...byObject]
    .map(([object, privileges]) => `${object}: ${[...new Set(privileges)].sort().join(", ")}`)
    .sort();
}

/** What the worker's login holds in a store it only uses, as `listStorePrivileges` lists it. */
export function expectedStorePrivileges(): readonly string[] {
  return asLines(expectedPairs());
}

/** The privilege names every supported server knows, per kind; a newer one comes from the access list. */
const TABLE_PRIVILEGES = [
  "SELECT",
  "INSERT",
  "UPDATE",
  "DELETE",
  "TRUNCATE",
  "REFERENCES",
  "TRIGGER",
];
const SEQUENCE_PRIVILEGES = ["USAGE", "SELECT", "UPDATE"];
const COLUMN_PRIVILEGES = ["SELECT", "INSERT", "UPDATE", "REFERENCES"];

const valuesOf = (names: readonly string[]) =>
  `(values ${names.map((name) => `(${quoteLiteral(name)})`).join(", ")}) v(priv)`;

/**
 * Everything `role` (an SQL expression of type `name`) may do in the store and its database, one
 * row each: `label` (the object as `expectedPairs` names it, `database` or `role`), `priv`, `words`
 * (what and through whom), `holders` (the grantees that give it, PUBLIC included; null when only a
 * predefined role it is a member of does) and `fix` (the statement that takes it back, run by the
 * object's owner). A right counts when the login or any role it may become holds it effectively.
 * Written without `case` and without a string that is a lone bracket, so the lock list reads it.
 */
function heldSql(role: string): string {
  const become = (alias: string) => `pg_catalog.pg_has_role(${role}, ${alias}.oid, 'MEMBER')`;
  const anyRole = (check: string) =>
    `exists (select 1 from pg_catalog.pg_roles b where ${become("b")} and ${check})`;
  const grantees = (acl: string, priv: string, name: string) =>
    `(select pg_catalog.string_agg(distinct ${name}, ', ') from pg_catalog.aclexplode(${acl}) x
       where x.privilege_type = ${priv}
         and (x.grantee = 0::oid or x.grantee in (select b.oid from pg_catalog.pg_roles b where ${become("b")})))`;
  const holders = (acl: string, priv: string) =>
    grantees(
      acl,
      priv,
      "coalesce(pg_catalog.pg_get_userbyid(nullif(x.grantee, 0::oid))::text, 'PUBLIC')",
    );
  const fixHolders = (acl: string, priv: string) =>
    grantees(
      acl,
      priv,
      "coalesce(pg_catalog.quote_ident(pg_catalog.pg_get_userbyid(nullif(x.grantee, 0::oid))::text), 'public')",
    );
  // Who holds it, then who granted it: only the grantor (or the owner, revoking with cascade) may
  // take a grant back, so the words name both.
  const through = (acl: string, priv: string) =>
    `coalesce(${holders(acl, priv)}, 'a role it is a member of') || coalesce(', granted by ' || ${grantees(acl, priv, "pg_catalog.pg_get_userbyid(x.grantor)::text")}, '')`;
  const privileges = (names: readonly string[], acl: string) =>
    `(select v.priv from ${valuesOf(names)} union select x.privilege_type from pg_catalog.aclexplode(${acl}) x) p`;
  const relationAcl = "coalesce(c.relacl, pg_catalog.acldefault('r', c.relowner))";
  const sequenceAcl = "coalesce(c.relacl, pg_catalog.acldefault('s', c.relowner))";
  const functionAcl = "coalesce(f.proacl, pg_catalog.acldefault('f', f.proowner))";
  const schemaAcl = "coalesce(n.nspacl, pg_catalog.acldefault('n', n.nspowner))";
  const databaseAcl = "coalesce(d.datacl, pg_catalog.acldefault('d', d.datdba))";
  const owned = (owner: string) =>
    `${owner} in (select b.oid from pg_catalog.pg_roles b where ${become("b")})`;
  const parts = [
    // The store's tables and views: every privilege a table takes.
    `select 'table ' || c.relname as label, p.priv,
       pg_catalog.format('%s on facetdb.%s, held by %s', p.priv, c.relname, ${through(relationAcl, "p.priv")}) as words,
       ${holders(relationAcl, "p.priv")} as holders,
       pg_catalog.format('revoke %s on table facetdb.%I from %s', pg_catalog.lower(p.priv), c.relname, ${fixHolders(relationAcl, "p.priv")}) as fix
  from pg_catalog.pg_class c cross join lateral ${privileges(TABLE_PRIVILEGES, relationAcl)}
 where c.relnamespace = ${NAMESPACE} and c.relkind in ('r', 'p', 'v', 'm', 'f')
   and ${anyRole("pg_catalog.has_table_privilege(b.oid, c.oid, p.priv)")}`,
    // The store's sequences.
    `select 'sequence ' || c.relname, p.priv,
       pg_catalog.format('%s on sequence facetdb.%s, held by %s', p.priv, c.relname, ${through(sequenceAcl, "p.priv")}),
       ${holders(sequenceAcl, "p.priv")},
       pg_catalog.format('revoke %s on sequence facetdb.%I from %s', pg_catalog.lower(p.priv), c.relname, ${fixHolders(sequenceAcl, "p.priv")})
  from pg_catalog.pg_class c cross join lateral ${privileges(SEQUENCE_PRIVILEGES, sequenceAcl)}
 where c.relnamespace = ${NAMESPACE} and c.relkind = 'S'
   and ${anyRole("pg_catalog.has_sequence_privilege(b.oid, c.oid, p.priv)")}`,
    // A column's right that its table's does not already give.
    `select 'column ' || c.relname || '.' || a.attname, v.priv,
       pg_catalog.format('%s on column facetdb.%s.%s, held by %s', v.priv, c.relname, a.attname, ${through("a.attacl", "v.priv")}),
       ${holders("a.attacl", "v.priv")},
       pg_catalog.format('revoke %s (%I) on table facetdb.%I from %s', pg_catalog.lower(v.priv), a.attname, c.relname, ${fixHolders("a.attacl", "v.priv")})
  from pg_catalog.pg_class c join pg_catalog.pg_attribute a on a.attrelid = c.oid
  cross join ${valuesOf(COLUMN_PRIVILEGES)}
 where c.relnamespace = ${NAMESPACE} and c.relkind in ('r', 'p') and a.attnum > 0 and not a.attisdropped
   and ${anyRole("pg_catalog.has_column_privilege(b.oid, c.oid, a.attnum, v.priv) and not pg_catalog.has_table_privilege(b.oid, c.oid, v.priv)")}`,
    // The store's functions.
    `select 'function ' || f.proname, 'EXECUTE',
       pg_catalog.format('EXECUTE on function %s, held by %s', f.oid::regprocedure, ${through(functionAcl, "'EXECUTE'")}),
       ${holders(functionAcl, "'EXECUTE'")},
       pg_catalog.format('revoke execute on function %s from %s', f.oid::regprocedure, ${fixHolders(functionAcl, "'EXECUTE'")})
  from pg_catalog.pg_proc f
 where f.pronamespace = ${NAMESPACE}
   and ${anyRole("pg_catalog.has_function_privilege(b.oid, f.oid, 'EXECUTE')")}`,
    // Every schema of the database: CREATE (a table anywhere); USAGE only on the store's own.
    `select 'schema ' || n.nspname, v.priv,
       pg_catalog.format('%s on schema %s, held by %s', v.priv, n.nspname, ${through(schemaAcl, "v.priv")}),
       ${holders(schemaAcl, "v.priv")},
       pg_catalog.format('revoke %s on schema %I from %s', pg_catalog.lower(v.priv), n.nspname, ${fixHolders(schemaAcl, "v.priv")})
  from pg_catalog.pg_namespace n cross join ${valuesOf(["CREATE", "USAGE"])}
 where (v.priv = 'CREATE' or n.nspname = 'facetdb')
   and n.nspname not like 'pg\\_temp%' and n.nspname not like 'pg\\_toast%'
   and ${anyRole("pg_catalog.has_schema_privilege(b.oid, n.oid, v.priv)")}`,
    // The database: CREATE (a schema). TEMP stays.
    `select 'database', 'CREATE',
       pg_catalog.format('CREATE on database %s, held by %s', d.datname, ${through(databaseAcl, "'CREATE'")}),
       ${holders(databaseAcl, "'CREATE'")},
       pg_catalog.format('revoke create on database %I from %s', d.datname, ${fixHolders(databaseAcl, "'CREATE'")})
  from pg_catalog.pg_database d
 where d.datname = pg_catalog.current_database()
   and ${anyRole("pg_catalog.has_database_privilege(b.oid, d.oid, 'CREATE')")}`,
    // What any of those roles owns in the store: its tables, views, sequences, functions, schema.
    `select 'table ' || c.relname, 'OWNER',
       pg_catalog.format('%s owns facetdb.%s', pg_catalog.pg_get_userbyid(c.relowner), c.relname),
       pg_catalog.pg_get_userbyid(c.relowner)::text,
       pg_catalog.format('alter table facetdb.%I owner to %I', c.relname, current_user)
  from pg_catalog.pg_class c
 where c.relnamespace = ${NAMESPACE} and c.relkind in ('r', 'p', 'v', 'm', 'f') and ${owned("c.relowner")}`,
    `select 'sequence ' || c.relname, 'OWNER',
       pg_catalog.format('%s owns facetdb.%s', pg_catalog.pg_get_userbyid(c.relowner), c.relname),
       pg_catalog.pg_get_userbyid(c.relowner)::text,
       pg_catalog.format('alter sequence facetdb.%I owner to %I', c.relname, current_user)
  from pg_catalog.pg_class c
 where c.relnamespace = ${NAMESPACE} and c.relkind = 'S' and ${owned("c.relowner")}`,
    `select 'function ' || f.proname, 'OWNER',
       pg_catalog.format('%s owns %s', pg_catalog.pg_get_userbyid(f.proowner), f.oid::regprocedure),
       pg_catalog.pg_get_userbyid(f.proowner)::text,
       pg_catalog.format('alter function %s owner to %I', f.oid::regprocedure, current_user)
  from pg_catalog.pg_proc f
 where f.pronamespace = ${NAMESPACE} and ${owned("f.proowner")}`,
    `select 'schema facetdb', 'OWNER',
       pg_catalog.format('%s owns the schema facetdb', pg_catalog.pg_get_userbyid(n.nspowner)),
       pg_catalog.pg_get_userbyid(n.nspowner)::text,
       pg_catalog.format('alter schema facetdb owner to %I', current_user)
  from pg_catalog.pg_namespace n
 where n.nspname = 'facetdb' and ${owned("n.nspowner")}`,
    // The attributes of the login and of every role it may become.
    `select 'role', a.priv,
       pg_catalog.format('%s has %s', b.rolname, a.priv),
       b.rolname::text,
       pg_catalog.format('alter role %I no%s', b.rolname, pg_catalog.lower(a.priv))
  from pg_catalog.pg_roles b
  cross join lateral (values ('SUPERUSER', b.rolsuper), ('CREATEROLE', b.rolcreaterole),
                             ('CREATEDB', b.rolcreatedb), ('REPLICATION', b.rolreplication)) a(priv, held)
 where a.held and ${become("b")}`,
  ];
  return parts.join("\nunion all\n");
}

/** The rows of `heldSql` beyond the worker's list: what the login may do and should not. */
function excessSql(role: string): string {
  const expected = expectedPairs()
    .map(([object, privilege]) => `(${quoteLiteral(object)}, ${quoteLiteral(privilege)})`)
    .join(", ");
  return `select h.label, h.priv, h.words, h.holders, h.fix from (
${heldSql(role)}
) h where (h.label, h.priv) not in (values ${expected})`;
}

/** One right beyond the worker's list, as `excessSql` reads it. */
export type ExcessRight = {
  readonly label: string;
  readonly priv: string;
  /** `TRUNCATE on facetdb.decisions, held by reporting`. */
  readonly words: string;
  /** Who gives it; null when only a predefined role the login is a member of does. */
  readonly holders: string | null;
  /** What the object's owner runs to take it back; null when `holders` is. */
  readonly fix: string | null;
};

async function excessOf(query: SqlQuery, role: string, params: readonly unknown[]) {
  return (await query(excessSql(role), [...params])).map((row): ExcessRight => {
    const holders = textOrNull(row, "holders");
    return {
      label: text(row, "label"),
      priv: text(row, "priv"),
      words: text(row, "words"),
      holders,
      fix: holders === null ? null : textOrNull(row, "fix"),
    };
  });
}

/**
 * Every right `login` holds in the store, effectively (through PUBLIC and every role it may become
 * too), as lines (`table decisions: INSERT, SELECT`), sorted: the list `expectedStorePrivileges` is
 * compared with. Readable by any login.
 */
export async function listStorePrivileges(query: SqlQuery, login: string): Promise<string[]> {
  const rows = await query(
    `select h.label, h.priv from (${heldSql("$1::name")}) h
      where h.priv <> 'OWNER'
        and (h.label = 'schema facetdb' or h.label like 'table %' or h.label like 'sequence %'
             or h.label like 'column %' or h.label like 'function %')`,
    [login],
  );
  return asLines(rows.map((row) => [text(row, "label"), text(row, "priv")] as const));
}

/** The setting the guard reads the login from: a `$$` body never holds a value. */
const LOGIN_SETTING = "facetdb.store_login";

/** The SQLSTATE the guard raises when the login is left with more than the worker uses. */
export const STORE_ACCESS_STATE = "FD054";

/** How the guard begins its message, so the CLI reads its findings back by its own words. */
const FACETDB = "FacetDB: ";

/** Where the guard's message turns from what is left to what takes it back. */
const FIXES = " FIX: ";

/**
 * The step's last statement: what `DATABASE_URL`'s login may still do once the step's grants ran,
 * read as `excessSql` reads it, inside the step's transaction. Anything beyond what the worker uses
 * (an attribute, a right to create anywhere in the database, an object it owns, a right held through
 * PUBLIC, another role or another grantor, which the step's revokes cannot take back) stops the step,
 * rolled back whole, with each right and the statement that takes it back.
 */
function guardStatement(): string {
  const role = `pg_catalog.current_setting('${LOGIN_SETTING}')::name`;
  return `do $$
declare
  wrong text;
  fixes text;
begin
  select pg_catalog.string_agg(h.words, '; ' order by h.words),
         pg_catalog.string_agg(h.fix, '; ' order by h.fix) filter (where h.holders is not null)
    into wrong, fixes
    from (${excessSql(role)}) h;
  if wrong is not null then
    raise exception using errcode = '${STORE_ACCESS_STATE}',
      message = '${FACETDB}' || wrong || '${FIXES}' || coalesce(fixes, '');
  end if;
end $$`;
}

/**
 * The guard's findings (`TRUNCATE on facetdb.decisions, held by reporting; …`) and the statements
 * that take them back; undefined for any other error.
 */
export function storeAccessRefusal(
  error: unknown,
): { readonly found: string; readonly fixes: readonly string[] } | undefined {
  if (
    !(error instanceof Error) ||
    !("code" in error) ||
    error.code !== STORE_ACCESS_STATE ||
    !error.message.startsWith(FACETDB)
  ) {
    return undefined;
  }
  const said = error.message.slice(FACETDB.length);
  const at = said.lastIndexOf(FIXES);
  return at < 0
    ? { found: said, fixes: [] }
    : {
        found: said.slice(0, at),
        fixes: said
          .slice(at + FIXES.length)
          .split("; ")
          .filter((fix) => fix !== ""),
      };
}

/**
 * The grants that leave `login` exactly what the worker uses in the store, each run again harmlessly:
 * whatever it held before is taken back first (a revoke takes back what the admin, the owner of
 * every store object by then, granted; the guard sees the rest), then the rights are given by the
 * store's lists, and its right to create in the database is taken back.
 */
function accessStatements(login: string, database: string): string[] {
  const role = quoteIdent(login);
  const list = (names: readonly string[]) => names.join(",\n  ");
  const tables = [...STORE_TABLES, STORE_VERSION_TABLE];
  const byRights = new Map<string, string[]>();
  for (const name of STORE_TABLES) {
    const rights = storeTableRights(name);
    byRights.set(rights, [...(byRights.get(rights) ?? []), tableName(name)]);
  }
  byRights.set("select", [...(byRights.get("select") ?? []), tableName(STORE_VERSION_TABLE)]);
  const sequences = STORE_SEQUENCES.map(tableName);
  return [
    `revoke all on schema ${SCHEMA} from ${role}`,
    `grant usage on schema ${SCHEMA} to ${role}`,
    `revoke all on table\n  ${list(tables.map(tableName))}\n  from ${role}`,
    ...[...byRights].map(
      ([rights, names]) => `grant ${rights} on table\n  ${list(names)}\n  to ${role}`,
    ),
    `grant update (${quoteIdent(STORE_WORKER_SET_ONCE_COLUMN.column)}) on table ${tableName(STORE_WORKER_SET_ONCE_COLUMN.table)} to ${role}`,
    `grant update (${STORE_WORKER_HOLD_COLUMNS.columns.map(quoteIdent).join(", ")}) on table ${tableName(STORE_WORKER_HOLD_COLUMNS.table)} to ${role}`,
    `revoke all on sequence ${sequences.join(", ")} from ${role}`,
    `grant usage, select on sequence ${sequences.join(", ")} to ${role}`,
    `revoke all on function ${STORE_FUNCTIONS.join(", ")} from ${role}`,
    `grant execute on function ${STORE_FUNCTIONS.join(", ")} to ${role}`,
    `revoke create on database ${quoteIdent(database)} from ${role}`,
  ];
}

/**
 * The install's key-derivation salt (crypto.ts's form: 16 random bytes in base64), made by the
 * admin when the store has none, so the worker's start only reads it. Random bytes from the server
 * (`gen_random_uuid`, a strong random source), so the statement printed is the one run.
 */
const SALT_SQL = `insert into ${tableName("install")} (key, value)
values ('salt', pg_catalog.encode(pg_catalog.uuid_send(pg_catalog.gen_random_uuid()), 'base64'))
on conflict (key) do nothing`;

/** Why the step cannot leave `DATABASE_URL`'s login with only what the worker uses: refused before it runs. */
export type StoreAdminRefusal =
  /** Both strings log in as one login: nothing can be taken from it that the admin keeps. */
  | { readonly kind: "same-login"; readonly login: string }
  /** A superuser may do anything whatever is granted. */
  | { readonly kind: "superuser"; readonly login: string }
  /** It is a member of the admin's role, so it holds whatever the admin holds. */
  | { readonly kind: "member"; readonly login: string; readonly admin: string }
  /** It owns the store's database, so it may always create in it. */
  | { readonly kind: "owns-database"; readonly login: string; readonly database: string }
  /** Store objects belong to a third login the admin does not act for, so it may not grant on them. */
  | {
      readonly kind: "other-owner";
      readonly owner: string;
      readonly admin: string;
      readonly objects: readonly string[];
    }
  /**
   * Rights the step's revokes cannot take back (`ExcessRight`): an attribute of the login or of a
   * role it may become, a right held through PUBLIC or another role, a schema it may create in.
   */
  | {
      readonly kind: "excess";
      readonly login: string;
      readonly rights: readonly ExcessRight[];
      /** Whether an attribute is among them: then the login cannot be made a worker's at all. */
      readonly attributes: boolean;
    };

/** The store's step under the store admin's login, read and nothing else. */
export type StoreAdminStep =
  /** Written by a newer FacetDB: refused, never guessed at. */
  | { readonly kind: "newer"; readonly newest: number }
  | { readonly kind: "refused"; readonly refusal: StoreAdminRefusal }
  | {
      readonly kind: "ready";
      /** The admin's login, as the server names it. */
      readonly admin: string;
      /** The step's statements in one transaction, as printed; none when there is nothing to do. */
      readonly statements: readonly string[];
      /** Whether the store is behind this FacetDB (its migrations are in the statements). */
      readonly behind: boolean;
      /** What its migrations cannot settle (store version 4's shared logs), said before it runs. */
      readonly notes: readonly string[];
      /** Whether the admin may create the store's tables; true when nothing is behind. */
      readonly mayCreate: boolean;
      /** The store's objects the step takes from `DATABASE_URL`'s login, in words. */
      readonly handOver: readonly string[];
      /** Whether the step grants (the login does not hold exactly what the worker uses yet). */
      readonly grants: boolean;
    };

/** The labels of the store's own objects, which the step's hand-over and revokes reach. */
function storeLabels(): ReadonlySet<string> {
  return new Set([
    "schema facetdb",
    ...[...STORE_TABLES, STORE_VERSION_TABLE].map((name) => `table ${name}`),
    ...STORE_SEQUENCES.map((name) => `sequence ${name}`),
    ...STORE_FUNCTIONS.map((signature) => `function ${functionName(signature)}`),
  ]);
}

/**
 * Whether the step itself takes an excess right back: one the login holds itself (not through PUBLIC
 * or another role) on one of the store's own objects or on the database, or one of the store's
 * objects the login owns (the hand-over). A right another grantor gave the login directly passes
 * here and is the guard's to stop.
 */
function stepTakesBack(right: ExcessRight, login: string): boolean {
  if (right.holders !== login) {
    return false;
  }
  if (right.label === "database") {
    return right.priv === "CREATE";
  }
  const labels = storeLabels();
  if (right.label.startsWith("column ")) {
    const table = right.label.slice("column ".length).split(".")[0] ?? "";
    return labels.has(`table ${table}`);
  }
  return labels.has(right.label);
}

/** Whether `login` already holds every right of the worker's list (effectively). */
async function holdsWorkerRights(query: SqlQuery, login: string): Promise<boolean> {
  const regclass = (name: string) => `pg_catalog.to_regclass(${quoteLiteral(`facetdb.${name}`)})`;
  const checks = expectedPairs().map(([object, privilege]) => {
    const [kind, name = ""] = object.split(" ");
    const right = quoteLiteral(privilege);
    if (kind === "schema") {
      return `pg_catalog.has_schema_privilege($1::name, pg_catalog.to_regnamespace('facetdb'), ${right})`;
    }
    if (kind === "sequence") {
      return `pg_catalog.has_sequence_privilege($1::name, ${regclass(name)}, ${right})`;
    }
    if (kind === "function") {
      const signature = STORE_FUNCTIONS.find((one) => functionName(one) === name) ?? name;
      return `pg_catalog.has_function_privilege($1::name, pg_catalog.to_regprocedure(${quoteLiteral(signature)}), ${right})`;
    }
    if (kind === "column") {
      const [table = "", column = ""] = name.split(".");
      // A column a later migration adds is not there yet in a store that is behind: not held.
      return `case when exists (select 1 from pg_catalog.pg_attribute a
                                 where a.attrelid = ${regclass(table)} and a.attname = ${quoteLiteral(column)}
                                   and not a.attisdropped)
                   then pg_catalog.has_column_privilege($1::name, ${regclass(table)}, ${quoteLiteral(column)}, ${right})
                   else false end`;
    }
    return `pg_catalog.has_table_privilege($1::name, ${regclass(name)}, ${right})`;
  });
  const [row] = await query(
    `select ${checks.map((check) => `coalesce(${check}, false)`).join("\n   and ")} as held`,
    [login],
  );
  return row?.["held"] === true;
}

/**
 * Plans the store's step as the store admin's login (`query` is its connection) for the worker's
 * `login`: reads where the store stands and who owns and holds what, changes nothing. The statements:
 * the store's lock, lock timeout and search path; the hand-over of every store object `login` owns
 * (the admin made a member of `login` for it when it is not one, and that membership taken back at
 * the end); the store's migrations when it is behind; the salt when there is none; the grants when
 * `login` does not hold exactly what the worker uses; the guard. None at all when the store is
 * current, the salt there and `login` holds exactly that: a second run changes nothing. Refused
 * before anything: the admin's own login, a superuser, a member of the admin, the database's owner,
 * store objects of a third login, and every right of `login` the step's revokes cannot take back.
 *
 * The store's own rows (its version, its salt, version 4's notes) are read as the admin, or, when
 * the admin may not use the store's schema yet (a store `login` installed and owns, before the
 * hand-over), through `asLogin`, a connection as `login`, which reads them in every setup. The
 * catalog, which any login reads, is read as the admin.
 */
export async function planStoreAdminStep(
  query: SqlQuery,
  login: string,
  options: { readonly asLogin?: SqlQuery; readonly lockTimeout?: string } = {},
): Promise<StoreAdminStep> {
  const lockTimeout = options.lockTimeout ?? LOCK_TIMEOUT;
  const [usable] = await query(
    `select coalesce(pg_catalog.has_schema_privilege(pg_catalog.to_regnamespace('facetdb'), 'USAGE'),
                     true) as usable`,
  );
  const reader = usable?.["usable"] === true ? query : (options.asLogin ?? query);
  const found = await storeVersion(reader);
  if (found.kind === "found" && found.newest > SCHEMA_VERSION) {
    return { kind: "newer", newest: found.newest };
  }
  const behind = !(found.kind === "found" && found.current);
  const [facts] = await query(
    `select current_user::text as admin, pg_catalog.current_database()::text as database,
            r.rolsuper as superuser,
            pg_catalog.pg_has_role($1::name, current_user, 'MEMBER') as login_in_admin,
            pg_catalog.pg_has_role($1::name, d.datdba, 'MEMBER') as owns_database,
            pg_catalog.has_database_privilege(d.oid, 'CREATE') as admin_on_database,
            coalesce(pg_catalog.has_schema_privilege(pg_catalog.to_regnamespace('facetdb'), 'CREATE'),
                     false) as admin_on_schema
       from pg_catalog.pg_roles r, pg_catalog.pg_database d
      where r.rolname = $1::name and d.datname = pg_catalog.current_database()`,
    [login],
  );
  if (facts === undefined) {
    throw new Error(`the login ${login} is not a role of this server`);
  }
  const admin = text(facts, "admin");
  const database = text(facts, "database");
  if (login === admin) {
    return { kind: "refused", refusal: { kind: "same-login", login } };
  }
  if (flag(facts, "superuser")) {
    return { kind: "refused", refusal: { kind: "superuser", login } };
  }
  if (flag(facts, "login_in_admin")) {
    return { kind: "refused", refusal: { kind: "member", login, admin } };
  }
  if (flag(facts, "owns_database")) {
    return { kind: "refused", refusal: { kind: "owns-database", login, database } };
  }
  const objects = (
    await query(
      `select kind, name, owner, admin_acts from (
       select 'schema' as kind, n.nspname::text as name, pg_catalog.pg_get_userbyid(n.nspowner)::text as owner,
              pg_catalog.pg_has_role(current_user, n.nspowner, 'USAGE') as admin_acts
         from pg_catalog.pg_namespace n where n.nspname = 'facetdb'
       union all
       select 'table', c.relname::text, pg_catalog.pg_get_userbyid(c.relowner)::text,
              pg_catalog.pg_has_role(current_user, c.relowner, 'USAGE')
         from pg_catalog.pg_class c
        where c.relnamespace = ${NAMESPACE} and c.relkind in ('r', 'p') and c.relname = any($1::text[])
       union all
       select 'function', p.proname::text, pg_catalog.pg_get_userbyid(p.proowner)::text,
              pg_catalog.pg_has_role(current_user, p.proowner, 'USAGE')
         from pg_catalog.pg_proc p
        where p.pronamespace = ${NAMESPACE} and p.proname = any($2::text[])
       ) objects
       -- The schema first: a table's or a function's new owner needs create on it.
       order by case kind when 'schema' then 0 when 'table' then 1 else 2 end, name`,
      [[...STORE_TABLES, STORE_VERSION_TABLE], STORE_FUNCTIONS.map(functionName)],
    )
  ).map((row) => ({
    kind: text(row, "kind"),
    name: text(row, "name"),
    owner: text(row, "owner"),
    adminActs: flag(row, "admin_acts"),
  }));
  const words = (object: { readonly kind: string; readonly name: string }) =>
    object.kind === "schema" ? "the schema facetdb" : `the ${object.kind} facetdb.${object.name}`;
  const others = objects.filter((object) => object.owner !== login && !object.adminActs);
  const [other] = others;
  if (other !== undefined) {
    return {
      kind: "refused",
      refusal: {
        kind: "other-owner",
        owner: other.owner,
        admin,
        objects: others.filter((object) => object.owner === other.owner).map(words),
      },
    };
  }
  const excess = await excessOf(query, "$1::name", [login]);
  const beyond = excess.filter((right) => !stepTakesBack(right, login));
  if (beyond.length > 0) {
    return {
      kind: "refused",
      refusal: {
        kind: "excess",
        login,
        rights: beyond,
        attributes: beyond.some((right) => right.label === "role"),
      },
    };
  }
  const owned = objects.filter((object) => object.owner === login);
  const acts = await actsFor(query, login);
  const role = quoteIdent(login);
  // The membership the hand-over takes, and how it gives it back: the admin's memberships are left
  // exactly as the step found them. Since Postgres 16 a membership carries its own INHERIT, which a
  // grant left to its defaults takes from the admin's role, so a NOINHERIT admin's would not let it
  // own what it hands over ("must be owner of schema facetdb"): it is said, and an existing grant
  // of the admin's own gets its options back at the end. Before 16 a membership has no options: one
  // the admin holds already is neither granted again nor revoked.
  const membership =
    owned.length === 0 || acts.holds
      ? { take: [], giveBack: [] }
      : acts.options
        ? {
            take: [`grant ${role} to current_user with inherit true, set true`],
            giveBack: [
              acts.own === undefined
                ? `revoke ${role} from current_user`
                : `grant ${role} to current_user with inherit ${acts.own.inherit}, set ${acts.own.set}`,
            ],
          }
        : acts.own === undefined
          ? {
              take: [`grant ${role} to current_user`],
              giveBack: [`revoke ${role} from current_user`],
            }
          : { take: [], giveBack: [] };
  const handOver = [
    ...membership.take,
    ...owned.map((object) =>
      object.kind === "schema"
        ? `alter schema ${SCHEMA} owner to current_user`
        : object.kind === "table"
          ? `alter table ${tableName(object.name)} owner to current_user`
          : `alter function ${STORE_FUNCTIONS.find((signature) => functionName(signature) === object.name) ?? object.name} owner to current_user`,
    ),
  ];
  const exact = excess.length === 0 && (await holdsWorkerRights(query, login));
  const salted = await saltPresent(reader);
  const schemaPresent = objects.some((object) => object.kind === "schema");
  const mayCreate =
    !behind ||
    (schemaPresent
      ? flag(facts, "admin_on_schema") || owned.some((object) => object.kind === "schema")
      : flag(facts, "admin_on_database"));
  const grants = !exact;
  const work = [
    ...handOver,
    ...(behind ? storeStepBody() : []),
    ...(salted ? [] : [SALT_SQL]),
    ...(grants ? accessStatements(login, database) : []),
    ...membership.giveBack,
  ];
  return {
    kind: "ready",
    admin,
    statements:
      work.length === 0
        ? []
        : [
            ...storeStepHead(lockTimeout),
            ...work,
            `select pg_catalog.set_config('${LOGIN_SETTING}', ${quoteLiteral(login)}, true)`,
            guardStatement(),
          ],
    behind,
    notes: behind ? await rekeyNotes(reader) : [],
    mayCreate,
    handOver: owned.map(words),
    grants,
  };
}

/**
 * Whether the connection's login acts for `login` to hand its objects over: `alter … owner to
 * current_user` needs it to own each object, which is to hold `login`'s privileges (`USAGE` in
 * `pg_has_role`'s words: a membership that inherits, the whole chain). Membership alone is not it,
 * nor is SET, which Postgres 16 grants apart (a login's creator holds the admin option on it,
 * neither SET nor INHERIT; a NOINHERIT admin's membership inherits nothing). `options`: the server
 * takes a membership's options (Postgres 16 and later). `own`: the membership in `login` the
 * connection's login already holds as the grant a `grant … to current_user` would change (its own
 * grant, since 16; any, before), with its options, so the step gives it back as it was.
 */
async function actsFor(
  query: SqlQuery,
  login: string,
): Promise<{
  readonly holds: boolean;
  readonly options: boolean;
  readonly own: { readonly inherit: boolean; readonly set: boolean } | undefined;
}> {
  const [row] = await query(
    `select pg_catalog.pg_has_role(current_user, $1::name, 'USAGE') as holds,
            pg_catalog.current_setting('server_version_num')::int >= 160000 as options`,
    [login],
  );
  const options = row?.["options"] === true;
  // `inherit_option` and `set_option` exist since 16 only: read apart, never named before it.
  const [own] = await query(
    options
      ? `select m.inherit_option as inherit, m.set_option as set from pg_catalog.pg_auth_members m
          where m.roleid = (select r.oid from pg_catalog.pg_roles r where r.rolname = $1::name)
            and m.member = (select r.oid from pg_catalog.pg_roles r where r.rolname = current_user)
            and m.grantor = m.member`
      : `select true as inherit, true as set from pg_catalog.pg_auth_members m
          where m.roleid = (select r.oid from pg_catalog.pg_roles r where r.rolname = $1::name)
            and m.member = (select r.oid from pg_catalog.pg_roles r where r.rolname = current_user)`,
    [login],
  );
  return {
    holds: row?.["holds"] === true,
    options,
    own: own === undefined ? undefined : { inherit: flag(own, "inherit"), set: flag(own, "set") },
  };
}

/** Whether the store holds its install's salt; false while it has no `facetdb.install`. */
async function saltPresent(query: SqlQuery): Promise<boolean> {
  const [present] = await query(
    "select pg_catalog.to_regclass('facetdb.install') is not null as present",
  );
  if (present?.["present"] !== true) {
    return false;
  }
  const [salt] = await query(
    "select exists (select 1 from facetdb.install where key = 'salt') as salted",
  );
  return salt?.["salted"] === true;
}

/**
 * What the login a connection logs in as may do beyond using the store, read from the catalog as
 * that login (`facetdb doctor`'s store group), as `excessSql` reads it.
 */
export type StoreLoginRights = {
  /** A superuser, itself or through a role it may become. */
  readonly superuser: boolean;
  readonly database: string;
  readonly ownsDatabase: boolean;
  /** CREATEROLE, CREATEDB, REPLICATION, held by it or by a role it may become. */
  readonly attributes: readonly string[];
  /** CREATE on the database: it may make schemas. */
  readonly onDatabase: boolean;
  /** The schemas it may create tables in. */
  readonly schemas: readonly string[];
  /** How many of the store's objects it owns. */
  readonly owned: number;
  /** How many other rights on the store's objects it holds beyond the worker's. */
  readonly extra: number;
};

export async function readStoreLoginRights(query: SqlQuery): Promise<StoreLoginRights> {
  const [row] = await query(
    `select r.rolsuper as superuser, pg_catalog.current_database()::text as database,
            pg_catalog.pg_has_role(current_user, d.datdba, 'MEMBER') as owns_database
       from pg_catalog.pg_roles r, pg_catalog.pg_database d
      where r.rolname = current_user and d.datname = pg_catalog.current_database()`,
  );
  if (row === undefined) {
    throw new Error("the catalog does not list the login this connection logs in as");
  }
  const base = {
    database: text(row, "database"),
    ownsDatabase: flag(row, "owns_database"),
  };
  if (flag(row, "superuser")) {
    return {
      ...base,
      superuser: true,
      attributes: [],
      onDatabase: true,
      schemas: [],
      owned: 0,
      extra: 0,
    };
  }
  const excess = await excessOf(query, "current_user", []);
  const roleRights = excess.filter((right) => right.label === "role").map((right) => right.priv);
  return {
    ...base,
    superuser: roleRights.includes("SUPERUSER"),
    attributes: [...new Set(roleRights.filter((priv) => priv !== "SUPERUSER"))],
    onDatabase: excess.some((right) => right.label === "database"),
    schemas: [
      ...new Set(
        excess
          .filter((right) => right.label.startsWith("schema ") && right.priv === "CREATE")
          .map((right) => right.label.slice("schema ".length)),
      ),
    ].sort(),
    // A sequence goes with the table its column owns: counted with it, as the hand-over moves it.
    owned: excess.filter((right) => right.priv === "OWNER" && !right.label.startsWith("sequence "))
      .length,
    extra: excess.filter(
      (right) =>
        right.priv !== "OWNER" &&
        right.label !== "role" &&
        right.label !== "database" &&
        !(right.label.startsWith("schema ") && right.priv === "CREATE"),
    ).length,
  };
}
