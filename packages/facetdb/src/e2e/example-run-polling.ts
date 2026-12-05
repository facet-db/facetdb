import { randomBytes } from "node:crypto";
import { connectCockroach, type PollingClient, type PollingConnect } from "@facetdb/sql-polling";
import { connectOracle } from "@facetdb/sql-polling/oracle";
import { dropEach, LISTINGS_COLUMNS } from "./example-run-postgres.ts";

/**
 * The databases an example run (example-run.ts) stands on for the two engines FacetDB polls by
 * default: CockroachDB and Oracle, each on the server its variable names, as a superuser
 * (CockroachDB's `root`, Oracle's `SYSTEM`). Each run makes its own place there and `drop` removes
 * it, pass or fail, so the run shares the server with every other suite and leaves no table, user
 * or database behind:
 *
 * - `cockroachSource`: a scratch database of its own, `facetdb_e283_<hex>`, and a worker login of
 *   its own, `facetdb_worker_e283_<hex>`, made by hand before migrate: an `--insecure` node refuses any
 *   password, so the install's own statement cannot make it there. The CLI is given the suffix
 *   (`ProcessSystem.roleSuffix`), so its engine names that login and never the bare
 *   `facetdb_worker`, which another suite on the node may hold. On a node that takes passwords
 *   (COCKROACH_URL with one, over TLS) the login is made with a random password the worker's URL
 *   carries. UNPROVEN here: the test node is the insecure container.
 * - `oracleSource`: Oracle has no `create database`, so the table lives in a scratch user,
 *   `FACETDB_E283_<HEX>`, which runs the seed itself (an unqualified `create table` lands in the
 *   session's own schema); the example's `APP.LISTINGS` is written as that user's. The worker login
 *   is the server's bare `FACETDB_WORKER` (the Oracle engine has no suffix), made by migrate with
 *   the password of the worker's URL, so the run refuses to start when it exists already (another
 *   run's or a project's: its password is not this run's), and drops it after only when this run's
 *   migrate made it, never one another process made meanwhile. UNPROVEN: no Oracle
 *   server was reachable when this was written.
 */

/** A source an example run polls, with what the run's file reads of it. */
export type PollingSource = {
  /** The admin's string on the run's own database or schema: what migrate and uninstall are typed. */
  readonly adminUrl: string;
  /** The worker login's string. */
  readonly workerUrl: string;
  /** Every password made here. */
  readonly secrets: readonly string[];
  /** Runs the example's quick seed as the table's owner. */
  readonly seed: (text: string) => Promise<void>;
  /** The listings table's status column, counted by value (NULL as "null"). */
  readonly statuses: () => Promise<Readonly<Record<string, number>>>;
  /** The smallest key of the seeded table, as `explain` reads it. */
  readonly firstKey: () => Promise<string>;
  /** What of FacetDB the database still holds, read from its catalog; empty when nothing is. */
  readonly leftovers: () => Promise<readonly string[]>;
  /** Removes the run's database or schema and its logins; each step tried whatever the others did. */
  readonly drop: () => Promise<void>;
  /** What of the run is still on the server after `drop` (its database, its logins); empty when nothing is. */
  readonly remaining: () => Promise<readonly string[]>;
};

/** Runs `work` on one connection to `url`, closed afterwards. */
async function on<T>(
  connect: PollingConnect,
  url: string,
  work: (query: PollingClient["query"]) => Promise<T>,
): Promise<T> {
  const client = connect(url, { max: 1 });
  try {
    return await work(client.query);
  } finally {
    await client.close();
  }
}

/** A password with characters a connection string must encode. */
function password(): string {
  return `Pw-${randomBytes(9).toString("hex")}`;
}

/** `server` with another login and database (or service path), its query string kept. */
function urlAs(
  server: string,
  login: string,
  secret: string | undefined,
  path: string | undefined,
): string {
  const url = new URL(server);
  url.username = encodeURIComponent(login);
  url.password = secret === undefined ? "" : encodeURIComponent(secret);
  if (path !== undefined) {
    url.pathname = `/${path}`;
  }
  return url.toString();
}

/** The listings table's columns that are not the example's: what FacetDB added and left. */
function extraColumns(columns: readonly string[]): string[] {
  const own = new Set(LISTINGS_COLUMNS.map((name) => name.toLowerCase()));
  return columns
    .filter((name) => !own.has(name.toLowerCase()))
    .map((name) => `the column listings.${name}`);
}

/** Each statement of a CockroachDB seed: its comment lines dropped, split at a line-ending `;`. */
export function cockroachStatements(text: string): readonly string[] {
  return text
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n")
    .split(/;\s*$/m)
    .map((statement) => statement.trim())
    .filter((statement) => statement !== "");
}

/** A CockroachDB node a run may make a scratch database and a login on. */
export async function cockroachSource(
  server: string,
): Promise<PollingSource & { readonly roleSuffix: string }> {
  const hex = randomBytes(4).toString("hex");
  const database = `facetdb_e283_${hex}`;
  const roleSuffix = `_e283_${hex}`;
  const login = `facetdb_worker${roleSuffix}`;
  // A node that takes passwords is reached with one; the insecure container refuses any.
  const secured = new URL(server).password !== "";
  const secret = secured ? password() : undefined;
  const root = (work: (query: PollingClient["query"]) => Promise<unknown>) =>
    on(connectCockroach, server, work);
  const adminUrl = urlAs(
    server,
    decodeURIComponent(new URL(server).username),
    secured ? decodeURIComponent(new URL(server).password) : undefined,
    database,
  );
  const admin = <T>(work: (query: PollingClient["query"]) => Promise<T>) =>
    on(connectCockroach, adminUrl, work);
  const drop = () =>
    dropEach([
      () =>
        root((query) => query(`drop database if exists "${database}" cascade`)).then(
          () => undefined,
        ),
      () => root((query) => query(`drop user if exists "${login}"`)).then(() => undefined),
    ]);
  try {
    await root(async (query) => {
      await query(`create database "${database}"`);
      await query(
        secret === undefined
          ? `create user "${login}"`
          : `create user "${login}" with login password '${secret}'`,
      );
    });
  } catch (error) {
    await drop();
    throw error;
  }
  return {
    roleSuffix,
    adminUrl,
    workerUrl: urlAs(server, login, secret, database),
    secrets: secret === undefined ? [] : [secret],
    seed: async (text) => {
      await admin(async (query) => {
        for (const statement of cockroachStatements(text)) {
          await query(statement);
        }
      });
    },
    statuses: () =>
      admin(async (query) =>
        Object.fromEntries(
          (
            await query(
              "select coalesce(facetdb_status, 'null') as status, count(*)::int8 as n from listings group by 1",
            )
          ).map((row) => [String(row["status"]), Number(row["n"])]),
        ),
      ),
    firstKey: () =>
      admin(async (query) =>
        String((await query("select min(id)::string as k from listings"))[0]?.["k"]),
      ),
    leftovers: () =>
      admin(async (query) => {
        const columns = await query(
          "select column_name::string as name from information_schema.columns where table_schema = 'public' and table_name = 'listings'",
        );
        const relations = await query(
          "select (table_schema || '.' || table_name)::string as name from information_schema.tables where table_catalog = current_database() and (table_schema = 'facetdb' or table_name like 'facetdb%' or table_name like '%\\_with\\_answers')",
        );
        const schemas = await query(
          "select schema_name::string as name from information_schema.schemata where catalog_name = current_database() and schema_name = 'facetdb'",
        );
        const grants = await query(
          "select (object_type || ' ' || coalesce(object_name, schema_name, database_name) || ': ' || privilege_type)::string as name from [show grants] where grantee = $1",
          [login],
        );
        return [
          ...extraColumns(columns.map((row) => String(row["name"]))),
          ...relations.map((row) => `the relation ${String(row["name"])}`),
          ...schemas.map(() => "the schema facetdb"),
          ...grants.map((row) => `the worker login's grant on ${String(row["name"])}`),
        ].sort();
      }),
    drop,
    remaining: () =>
      on(connectCockroach, server, async (query) => [
        ...(await query("select 1 from [show databases] where database_name = $1", [database])).map(
          () => `the database ${database}`,
        ),
        ...(await query("select 1 from [show users] where username = $1", [login])).map(
          () => `the user ${login}`,
        ),
      ]),
  };
}

/**
 * Each statement of an Oracle seed as sqlplus runs it: comment lines and `exit` dropped, a SQL
 * statement ended by its line-ending `;` (sent without it), a PL/SQL unit (`create … trigger`) by a
 * line holding `/` alone (sent whole, its `end;` kept).
 */
export function oracleStatements(text: string): readonly string[] {
  const statements: string[] = [];
  let lines: string[] = [];
  let plsql = false;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (lines.length === 0) {
      if (trimmed === "" || trimmed.startsWith("--") || /^exit\b/i.test(trimmed)) {
        continue;
      }
      plsql = /^create\s+(or\s+replace\s+)?(trigger|procedure|function|package)\b/i.test(trimmed);
    }
    if (plsql) {
      if (trimmed === "/") {
        statements.push(lines.join("\n").trim());
        lines = [];
      } else {
        lines.push(line);
      }
      continue;
    }
    lines.push(line);
    if (trimmed.endsWith(";")) {
      statements.push(lines.join("\n").trim().slice(0, -1).trim());
      lines = [];
    }
  }
  if (lines.join("").trim() !== "") {
    throw new Error(`the seed ends inside a statement: ${lines.join("\n").trim().slice(0, 80)}`);
  }
  return statements;
}

/** The Oracle worker login, as the dialect names it (Oracle's spelling of an unquoted name). */
const ORACLE_WORKER = "FACETDB_WORKER";

/** An Oracle server a run may make a scratch user and the worker login on (UNPROVEN: see above). */
export async function oracleSource(server: string): Promise<
  PollingSource & {
    readonly owner: string;
    /** Called after migrate: remembers whether this run's migrate made the worker login. */
    readonly afterMigrate: () => Promise<void>;
  }
> {
  const owner = `FACETDB_E283_${randomBytes(4).toString("hex").toUpperCase()}`;
  const ownerSecret = password();
  const workerSecret = password();
  const root = <T>(work: (query: PollingClient["query"]) => Promise<T>) =>
    on(connectOracle, server, work);
  const exists = (name: string) =>
    root(
      async (query) =>
        (await query("select 1 as found from all_users where username = :1", [name])).length > 0,
    );
  if (await exists(ORACLE_WORKER)) {
    throw new Error(
      `environment, not code: the Oracle server already has the login ${ORACLE_WORKER} (another run's, or a project's), whose password this run does not know; drop it, or point ORACLE_URL at a server without it`,
    );
  }
  const ownerUrl = urlAs(server, owner, ownerSecret, undefined);
  // Whether this run's migrate made the worker login: absent when the run began (refused above
  // otherwise) and present once this run's migrate, the only step that makes it, finished
  // (`afterMigrate`). Only then does `drop` remove it: never one another process made meanwhile.
  let workerMade = false;
  const ours = () => (workerMade ? [ORACLE_WORKER, owner] : [owner]);
  const drop = () =>
    dropEach(
      ours().map((name) => async () => {
        if (await exists(name)) {
          await root((query) => query(`drop user "${name}" cascade`));
        }
      }),
    );
  try {
    await root(async (query) => {
      await query(
        `create user "${owner}" identified by "${ownerSecret}" default tablespace users quota unlimited on users`,
      );
      await query(
        `grant create session, create table, create sequence, create trigger to "${owner}"`,
      );
    });
  } catch (error) {
    await drop();
    throw error;
  }
  const asOwner = <T>(work: (query: PollingClient["query"]) => Promise<T>) =>
    on(connectOracle, ownerUrl, work);
  return {
    owner,
    afterMigrate: async () => {
      workerMade = await exists(ORACLE_WORKER);
    },
    // The server's own admin: it adds the columns to the owner's table and makes the worker login.
    adminUrl: server,
    workerUrl: urlAs(server, ORACLE_WORKER.toLowerCase(), workerSecret, undefined),
    secrets: [ownerSecret, workerSecret],
    seed: async (text) => {
      await asOwner(async (query) => {
        for (const statement of oracleStatements(text)) {
          await query(statement);
        }
      });
    },
    statuses: () =>
      asOwner(async (query) =>
        Object.fromEntries(
          (
            await query(
              `select nvl("facetdb_status", 'null') as "status", count(*) as "n" from LISTINGS group by nvl("facetdb_status", 'null')`,
            )
          ).map((row) => [String(row["status"]), Number(row["n"])]),
        ),
      ),
    firstKey: () =>
      asOwner(async (query) =>
        String((await query(`select to_char(min(ID)) as "k" from LISTINGS`))[0]?.["k"]),
      ),
    leftovers: () =>
      root(async (query) => {
        const columns = await query(
          `select column_name as "name" from all_tab_columns where owner = :1 and table_name = 'LISTINGS'`,
          [owner],
        );
        const relations = await query(
          `select object_type || ' ' || object_name as "name" from all_objects where owner = :1 and (lower(object_name) like 'facetdb%' or lower(object_name) like '%\\_with\\_answers' escape '\\')`,
          [owner],
        );
        const grants = await query(
          `select privilege || ' on ' || table_name as "name" from all_tab_privs where grantee = :1 and table_schema = :2
           union all
           select privilege || ' on ' || table_name || '.' || column_name as "name" from all_col_privs where grantee = :1 and table_schema = :2`,
          [ORACLE_WORKER, owner],
        );
        return [
          ...extraColumns(columns.map((row) => String(row["name"]))),
          ...relations.map((row) => `the object ${String(row["name"])}`),
          ...grants.map((row) => `the worker login's ${String(row["name"])}`),
        ].sort();
      }),
    drop,
    remaining: async () =>
      (
        await Promise.all(
          ours().map(async (name) => ((await exists(name)) ? [`the user ${name}`] : [])),
        )
      ).flat(),
  };
}
