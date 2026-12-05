import {
  type BackfillProgress,
  type Clock,
  type DoctorCheck,
  type DoctorCheckName,
  driverWords,
  HEARTBEAT_LOSS_MS,
  type PlanLocks,
  type QuestionSet,
} from "@facetdb/core";
import {
  ADMIN_SEARCH_PATH,
  AmbiguousHostError,
  connectTimedOut,
  createUsersStore,
  DOCTOR_CONNECT_TIMEOUT_S,
  deleteCursorsSql,
  LOCK_TIMEOUT,
  PlaintextUrlError,
  type PurgedSource,
  planStoreAdminStep,
  planStoreStep,
  readResumeRows,
  readStoreLog,
  readStoreLoginRights,
  rebuildStoreReviewQueue,
  requireTls,
  resumeRowsStatements,
  runStoreStep,
  SCHEMA_VERSION,
  SECRET_VARIABLE,
  type SqlConnect,
  STORE_NEWER_STATE,
  type StoreAdminRefusal,
  StoreBusyError,
  type StoreLog,
  StoreNotInstalledError,
  scriptLocks,
  serverDidNotAnswer,
  sourceIdOf,
  storeAccessRefusal,
  storePurgeRefusal,
  storePurgeStatements,
  storeScript,
  storeVersion,
  transactionPooler,
  type UsersStore,
} from "@facetdb/postgres";
import { hideSecrets, secretParts } from "@facetdb/server";
import type { SourceConfig } from "../config/index.ts";
import { type ClockReading, clockDoctorCheck, judgeStoreClock } from "./clock-skew.ts";
import { databaseChanged, isPostgresUrl, schemeOf } from "./engines.ts";
import { CliError, databaseLabel, plainMessage, type StoreClient } from "./program.ts";

// The reviewer accounts' rules: a command checks a name and hashes a password before it opens the
// store, so a bad invocation is refused before any connection.
export {
  hashPassword,
  isUserName,
  MIN_PASSWORD_LENGTH,
  USER_NAME_RULE,
  UsersNotWritableError,
} from "@facetdb/postgres";

/**
 * The store door: everything the CLI does with the FacetDB store, which is always the Postgres that
 * `DATABASE_URL` names, whatever engine a source has. A command reaches a source's database through
 * its engine and the store through here; the composition root opens the store's services
 * (`createStore`, main.ts). When the store is a source's own database (`storeShared`) the engine's
 * plans carry the store's statements (no-ops on a current store) and uninstall's and doctor's store
 * parts; otherwise, and always for a polling source, uninstall's purge and doctor's store group are
 * here. Migrate's store step is here in both cases: it runs on its own, before any source's
 * transaction.
 */

type Env = Readonly<Record<string, string | undefined>>;

/** The variable that names the store. */
export const STORE_VARIABLE = "DATABASE_URL";

/** The store's secret's variable: it encrypts what the store keeps. */
export const STORE_SECRET_VARIABLE = SECRET_VARIABLE;

/** The id the store keeps a source's log, versions and registration under: project and name. */
export const storeSourceId = sourceIdOf;

/** `DATABASE_URL`, or undefined when it is unset or empty. */
export function storeUrlOf(env: Env): string | undefined {
  const url = env[STORE_VARIABLE];
  return url === undefined || url === "" ? undefined : url;
}

/**
 * What the store's TLS rule (`requireTls`) says about a connection string: undefined when it may
 * be used, `"invalid"` when it is not a URL, `"ambiguous"` when its host cannot be read for sure
 * (more than one `@` before the path), else the host it would reach without TLS. `pgHost` is the
 * environment's `PGHOST`, where the driver goes for a URL that names no host.
 */
function tlsRefusal(
  url: string,
  allowInsecure: boolean | undefined,
  pgHost: string | undefined,
): "invalid" | "ambiguous" | { readonly host: string; readonly viaPgHost: boolean } | undefined {
  try {
    requireTls(url, allowInsecure ?? false, pgHost);
    return undefined;
  } catch (error) {
    if (error instanceof AmbiguousHostError) {
      return "ambiguous";
    }
    return error instanceof PlaintextUrlError
      ? { host: error.host, viaPgHost: error.viaPgHost }
      : "invalid";
  }
}

const AMBIGUOUS =
  "has more than one @ before the path, so its host cannot be read for sure (the driver and the check would read different hosts)";
const ambiguousFix = (target: string) =>
  `percent-encode every @ in the user and password of ${target} as %40`;

/** Where a refused URL would go: its host, or `PGHOST`'s when the URL names none. */
const reaches = (
  subject: string,
  refusal: { readonly host: string; readonly viaPgHost: boolean },
) =>
  refusal.viaPgHost
    ? `${subject} names no host, so the driver reaches PGHOST (${refusal.host}) without TLS`
    : `${subject} reaches ${refusal.host} without TLS`;

const fixFor = (target: string, viaPgHost: boolean) =>
  `add ?sslmode=require to ${target},${viaPgHost ? " point PGHOST at this machine or a socket directory," : ""} or pass --allow-insecure if that network is trusted`;

/**
 * The words for a Postgres connection string (`variable` names where it came from) that the
 * store's TLS rule refuses, with the fix, or undefined when the URL may be used.
 */
function tlsProblem(
  url: string,
  variable: string,
  allowInsecure: boolean | undefined,
  pgHost: string | undefined,
): { readonly problem: string; readonly fix: string } | undefined {
  const refusal = tlsRefusal(url, allowInsecure, pgHost);
  if (refusal === undefined) {
    return undefined;
  }
  if (refusal === "ambiguous") {
    return { problem: `${variable} ${AMBIGUOUS}`, fix: ambiguousFix(variable) };
  }
  return refusal === "invalid"
    ? {
        problem: `${variable} is not a connection string (postgres://user:password@host/database)`,
        fix: fixFor(variable, false),
      }
    : {
        problem: `${reaches(variable, refusal)}, so the password in it would travel in the clear`,
        fix: fixFor(variable, refusal.viaPgHost),
      };
}

/** A `pglite://` store is `facetdb dev`'s embedded one, never a store elsewhere. */
export const PGLITE_STORE = "a PGlite store is for facetdb dev; point DATABASE_URL at a Postgres";

const PGLITE_FIX =
  "set DATABASE_URL to a Postgres connection string (postgres://user:password@host/database; a free Supabase or Neon project is enough), or run facetdb dev, which keeps its own store under .facetdb/dev/";

/**
 * Why the store's URL may not be used, before anything connects; undefined when it may: a PGlite
 * store outside `facetdb dev`, a database of another kind (the store is always a Postgres), or a
 * password in the clear to another machine.
 */
export function storeUrlProblem(
  url: string,
  allowInsecure: boolean | undefined,
  pgHost: string | undefined,
):
  | {
      readonly code: "store-pglite" | "store-not-postgres" | "database-url-tls";
      readonly problem: string;
      readonly fix: string;
    }
  | undefined {
  const scheme = schemeOf(url);
  if (scheme === "pglite") {
    return { code: "store-pglite", problem: PGLITE_STORE, fix: PGLITE_FIX };
  }
  // A string with no scheme is no connection string at all: the TLS rule's words say so.
  if (scheme !== undefined && !isPostgresUrl(url)) {
    return {
      code: "store-not-postgres",
      problem: `DATABASE_URL names a ${scheme}: database, and the FacetDB store is always a Postgres`,
      fix: "point DATABASE_URL at a Postgres (postgres://user:password@host/database; a free Supabase or Neon project is enough), and read a source's own database from a variable of its own",
    };
  }
  const tls = tlsProblem(url, STORE_VARIABLE, allowInsecure, pgHost);
  return tls === undefined ? undefined : { code: "database-url-tls", ...tls };
}

/** Refuses a store URL that may not be used, before any connection, in the words a command prints. */
export function requireUsableStoreUrl(
  url: string,
  allowInsecure: boolean | undefined,
  pgHost: string | undefined,
): void {
  const refused = storeUrlProblem(url, allowInsecure, pgHost);
  if (refused !== undefined) {
    throw new CliError(
      refused.code,
      refused.code === "database-url-tls"
        ? `${refused.problem}; no connection was made`
        : refused.problem,
      refused.fix,
    );
  }
}

/**
 * The store's URL, refused before anything connects when it is unset, PGlite's, another kind of
 * database's or plaintext.
 */
export function requireStoreUrl(env: Env, allowInsecure: boolean | undefined): string {
  const url = storeUrlOf(env);
  if (url === undefined) {
    throw new CliError(
      "database-url",
      "DATABASE_URL is not set, so FacetDB has no database for its store",
      "set DATABASE_URL to the connection string of the database FacetDB keeps its store in",
    );
  }
  requireUsableStoreUrl(url, allowInsecure, env["PGHOST"]);
  return url;
}

/**
 * Where a Postgres URL connects, as postgres.js resolves it (3.4.9's `parseOptions`): the URL's
 * host, else `PGHOST`, else localhost; its port, else `PGPORT`, else 5432; its database (the path
 * as written, which the driver does not decode), else `PGDATABASE`, else the user, which is the
 * URL's, else `PGUSERNAME`, else `PGUSER`, else the machine's own (the same for both sides, so
 * written as empty). Undefined for any other URL.
 */
function addressOf(
  url: string,
  env: Env,
):
  | {
      readonly host: string;
      readonly port: string;
      readonly database: string;
      readonly user: string;
    }
  | undefined {
  if (!isPostgresUrl(url)) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  /** A part of the URL, absent when empty, as the driver's `||` reads it. */
  const given = (text: string) => (text === "" ? undefined : text);
  const setting = (name: string) => given(env[name] ?? "");
  const user =
    given(decodeURIComponent(parsed.username)) ?? setting("PGUSERNAME") ?? setting("PGUSER") ?? "";
  return {
    host: (given(parsed.hostname) ?? setting("PGHOST") ?? "localhost").toLowerCase(),
    port: given(parsed.port) ?? setting("PGPORT") ?? "5432",
    database: given(parsed.pathname.slice(1)) ?? setting("PGDATABASE") ?? user,
    user,
  };
}

/**
 * Whether two connection strings reach one database (`storeShared`, the CLI's to compute): the same
 * host, port and database once postgres.js's defaults apply to both, read from `env` as the driver
 * reads `process.env`, so two URLs the driver routes to different databases never compare equal,
 * and a port written on one side matches `PGPORT` on the other. Logins may differ.
 */
export function sameDatabase(a: string, b: string, env: Env): boolean {
  const left = addressOf(a, env);
  const right = addressOf(b, env);
  return (
    left !== undefined &&
    right !== undefined &&
    left.host === right.host &&
    left.port === right.port &&
    left.database === right.database
  );
}

/**
 * The mark one live database alone can show: a transaction-level advisory lock under two random
 * keys, taken on the first connection without waiting (`pg_try_…`: nothing else holds those keys).
 * Anything a copy carries (initdb's system identifier, the database's name, its content) is the
 * same in a restored copy of a moved store; a lock held right now is not.
 */
export const MARK_TAKE = "select pg_catalog.pg_try_advisory_xact_lock($1::int4, $2::int4) as taken";

/** The mark's statements wait for nothing longer than this; `MARK_TAKE` waits for nothing at all. */
export const MARK_BOUND = "set local statement_timeout = '5s'";

/**
 * Whether that very lock is held, granted, in the database this second connection is in. Postgres
 * shows a two-int4 advisory key with the first key in `classid`, the second in `objid` and
 * `objsubid` 2; the keys are positive, so their `oid` reading is their value. `pg_locks` is
 * readable by any login.
 */
export const MARK_SEEN = `select exists (
  select 1 from pg_catalog.pg_locks l
   where l.locktype = 'advisory' and l.objsubid = 2 and l.granted
     and l.classid = $1::int8::oid and l.objid = $2::int8::oid
     and l.database = (select d.oid from pg_catalog.pg_database d
                        where d.datname = pg_catalog.current_database())) as seen`;

/** How long either side may take to connect, and the second side to answer, before it counts as unreachable. */
const MARK_WAIT_MS = 10_000;

/** What the two databases showed: one database, two, or why it could not be asked. */
export type SameDatabaseAnswer =
  | { readonly kind: "same" }
  | { readonly kind: "different" }
  | { readonly kind: "unknown"; readonly why: string };

/** A server's own error words (an SQLSTATE comes with them), never a driver's, which may hold an address. */
function serverWords(error: unknown): string | undefined {
  return error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    /^[0-9A-Z]{5}$/.test(error.code)
    ? error.message
    : undefined;
}

/** Thrown inside the first side's transaction to roll it back, whatever the answer. */
class Answered extends Error {
  readonly answer: SameDatabaseAnswer;

  constructor(answer: SameDatabaseAnswer) {
    super("answered");
    this.answer = answer;
  }
}

/** `work`, or the reason it did not finish in `ms` (a stalled connection counts as unreachable). */
async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("no answer in time")), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** A key of the mark, from a number in [0, 1): positive, so `pg_locks` shows it as itself. */
const markKey = (random: () => number) => 1 + Math.floor(random() * (2 ** 31 - 2));

/**
 * Whether two connection strings reach one live database, shown rather than read from their text
 * (`sameDatabase` is only the fast path for "certainly the same"): the first takes `MARK_TAKE`
 * inside a transaction (held through a transaction pooler too, unlike a session lock), the second
 * looks for it (`MARK_SEEN`), and the first's transaction then rolls back on every path, so the
 * mark writes nothing and is gone. Seen: one database. Not seen: two, a restored copy of the other
 * included. Either side failing or not answering in time: unknown, with why, and a caller about to
 * drop or name a store's tables refuses instead of guessing. Each side is a connection of its own
 * (`max: 1`, lent to no one), so the transaction and its lock are one session.
 */
export async function askSameDatabase(
  connect: SqlConnect,
  random: () => number,
  a: string,
  b: string,
): Promise<SameDatabaseAnswer> {
  const keys = [markKey(random), markKey(random)];
  const options = { max: 1, lend: false, connectTimeoutSeconds: MARK_WAIT_MS / 1000 } as const;
  const unknown = (url: string, error: unknown): SameDatabaseAnswer => ({
    kind: "unknown",
    why: `${databaseLabel(url)} could not be asked (${serverWords(error) ?? "it could not be reached"})`,
  });
  const first = connect(a, options);
  const second = connect(b, options);
  try {
    await first.transaction(async (query) => {
      let taken: unknown;
      try {
        await query(MARK_BOUND);
        taken = (await query(MARK_TAKE, keys))[0]?.["taken"];
      } catch (error) {
        throw new Answered(unknown(a, error));
      }
      if (taken !== true) {
        throw new Answered({
          kind: "unknown",
          why: `${databaseLabel(a)} could not take its mark (an advisory lock); run it again`,
        });
      }
      let seen: unknown;
      try {
        seen = (await within(MARK_WAIT_MS, second.query(MARK_SEEN, keys)))[0]?.["seen"];
      } catch (error) {
        throw new Answered(unknown(b, error));
      }
      throw new Answered({ kind: seen === true ? "same" : "different" });
    });
    // The work always throws: a transaction that commits is a bug, not an answer.
    throw new Error("the mark's transaction ended without an answer");
  } catch (error) {
    if (error instanceof Answered) {
      return error.answer;
    }
    return unknown(a, error);
  } finally {
    await Promise.allSettled([first.close(), second.close()]);
  }
}

/** Whether two connection strings reach one database as one login (the user as the driver reads it). */
function sameLogin(a: string, b: string, env: Env): boolean {
  return sameDatabase(a, b, env) && addressOf(a, env)?.user === addressOf(b, env)?.user;
}

/**
 * The variable a source's own connection string is read from when it is not the store's: never
 * `DATABASE_URL`, which names the store, so a source called `database` reads `DATABASE_SOURCE_URL`.
 */
export function ownVariable(sourceName: string): string {
  const variable = `${sourceName.toUpperCase()}_URL`;
  return variable === STORE_VARIABLE ? `${sourceName.toUpperCase()}_SOURCE_URL` : variable;
}

/**
 * A source that reads `DATABASE_URL`, the store's variable, for a database that is not a Postgres:
 * a configuration error, since the store is always a Postgres, as the error to print (doctor makes
 * it the source's failed database check); undefined for any other source.
 */
export function storeVariableMisuse(
  source: SourceConfig,
  url: string | undefined,
): CliError | undefined {
  if (source.databaseEnv !== STORE_VARIABLE || url === undefined || isPostgresUrl(url)) {
    return undefined;
  }
  const variable = ownVariable(source.name);
  return new CliError(
    "store-not-postgres",
    `the source "${source.name}" reads DATABASE_URL, the store's variable, and its database is not a Postgres (${schemeOf(url) ?? "no scheme"}); the FacetDB store is always a Postgres, so a source of another kind reads a variable of its own`,
    `write database: env("${variable}") for the source in facetdb.config.ts, set ${variable} to its connection string, and point DATABASE_URL at the store's Postgres`,
  );
}

/**
 * A polling source whose connection string reaches the store's database as the store's own login
 * (`DATABASE_URL`'s: the same database and the same user, whatever variable holds either), as the
 * error to print; undefined for any other source. Its engine installs the table's columns and none
 * of the store's tables, so the store door runs the store's part as `DATABASE_URL`'s login while
 * the source's string must log in as the worker: one login cannot be both. The same database with
 * the worker's own login on the source is the two-credential setup, and passes. A shared store for
 * a polling source, in one plan, is not supported yet.
 */
export function pollingStoreClash(
  env: Env,
  source: SourceConfig,
  url: string | undefined,
): CliError | undefined {
  const store = storeUrlOf(env);
  if (
    enginePlansStore(source) ||
    url === undefined ||
    store === undefined ||
    !sameLogin(store, url, env)
  ) {
    return undefined;
  }
  const variable =
    source.databaseEnv === undefined || source.databaseEnv === STORE_VARIABLE
      ? ownVariable(source.name)
      : source.databaseEnv;
  return new CliError(
    "store-polling",
    `the source "${source.name}" has connector: "polling" and connects to the FacetDB store's database as the store's own login (the one in DATABASE_URL); the polling connector installs the table's columns and none of the store's tables, so the source and the store need two logins`,
    `keep the two credentials apart: set ${variable} to the worker login's connection string, postgres://facetdb_worker:<a long random password>@<host>/<database>, named with database: env("${variable}") in facetdb.config.ts, and keep the store owner's connection string in DATABASE_URL; the same database is fine`,
  );
}

/**
 * Whether a source's engine plans the store's part when the store is the source's own database:
 * only the Postgres trigger engine's plans hold it (today's one script). The polling engine
 * (`connector: "polling"`) serves every SQL database and plans the source's part alone, so for a
 * polling source the store door runs the store's part wherever the store is.
 */
export function enginePlansStore(source: SourceConfig): boolean {
  return source.connector !== "polling";
}

/**
 * Whether the store is this source's own database. A Postgres source whose connection string the
 * config reads from `DATABASE_URL` is, by definition: the loader read it there. Any other Postgres
 * source is compared with `DATABASE_URL` (`sameDatabase`), and without it has no store yet. A
 * source of another kind never shares the store, which is always a Postgres; one that reads
 * `DATABASE_URL` is refused in words (`storeVariableMisuse`), so no later engine shares by
 * accident. Nor does a polling source (`enginePlansStore`): its engine never plans the store's
 * part, so the store door runs it even when `DATABASE_URL` names the source's database.
 */
export function storeSharedFor(env: Env, source: SourceConfig): boolean {
  const misuse =
    storeVariableMisuse(source, source.database) ?? pollingStoreClash(env, source, source.database);
  if (misuse !== undefined) {
    throw misuse;
  }
  if (!enginePlansStore(source)) {
    return false;
  }
  if (source.database !== undefined && !isPostgresUrl(source.database)) {
    return false;
  }
  if (source.databaseEnv === STORE_VARIABLE) {
    return true;
  }
  const store = storeUrlOf(env);
  return (
    store !== undefined &&
    source.database !== undefined &&
    sameDatabase(store, source.database, env)
  );
}

/** The store's part of `facetdb migrate` (its step), as shown before it runs. */
export type StoreMigration = {
  /** Where it runs: `host/db`, what the script's header and the confirmation name. */
  readonly label: string;
  /**
   * Whether the store is at this FacetDB's schema version already: then nothing runs there, no
   * DDL is shown, and `--json` reports nothing applied.
   */
  readonly current: boolean;
  /**
   * The step's script (`storeStepStatements`: the store's lock, then its whole idempotent DDL),
   * what migrate brings it to and runs statement for statement; empty when it is current.
   */
  readonly script: string;
  /** The step's statements, as `script` prints them; none when it is current. */
  readonly statements: readonly string[];
  /** What its migrations cannot settle (store version 4's shared logs), said before it runs. */
  readonly notes: readonly string[];
  /** Whether the login may create the store's tables; true when it is current (nothing to create). */
  readonly mayCreate: boolean;
  /**
   * The step as the `--store-admin-url` login runs it, for `DATABASE_URL`'s login: then `current`
   * means nothing at all to run (the store current, its salt in, the login holding exactly what the
   * worker uses), and the script holds the hand-over and the grants too.
   */
  readonly admin?: StoreAdminPart;
};

/** What the step under `--store-admin-url` does beside the store's migrations. */
export type StoreAdminPart = {
  /** `DATABASE_URL`'s login, as its server names it: the one the grants are for. */
  readonly login: string;
  /** Whether the store is behind this FacetDB (its migrations are in the script). */
  readonly behind: boolean;
  /** The store's objects the step takes from that login, in words. */
  readonly handOver: readonly string[];
  /** Whether the step grants: the login does not hold exactly what the worker uses yet. */
  readonly grants: boolean;
};

/**
 * Whose connection string reaches the store for its step: `DATABASE_URL`'s when the store is its
 * own database, the admin's when it is the source's (the store's step runs on its own there too,
 * under the admin string the source's install runs with), and the store admin's when
 * `--store-admin-url` gives one.
 */
export type StoreLogin = "store" | "admin" | "store-admin";

/** The flag that gives the store's own admin connection string. */
export const STORE_ADMIN_FLAG = "--store-admin-url";

/** The flag's own words, the same on migrate and uninstall. */
export const STORE_ADMIN_OPTION = {
  flags: `${STORE_ADMIN_FLAG} [url]`,
  description:
    "for a store in a database of its own: its owner's connection string, which runs the store's SQL while DATABASE_URL's login keeps only the worker's rights. Give the flag alone to type it hidden (a value here stays in your shell history). Used once, never stored",
} as const;

/** The same flag on `facetdb users`: the owner's string for the one write `add` or `remove` makes. */
export const STORE_ADMIN_USERS_OPTION = {
  flags: `${STORE_ADMIN_FLAG} [url]`,
  description:
    "add, remove: the store owner's connection string, when DATABASE_URL's login only reads the accounts. Give the flag alone to type it hidden (a value here stays in your shell history). Used once, never stored",
} as const;

/**
 * The fix for a worker's login that cannot be left with only what the worker uses: a login of its
 * own. The statement's password is a bare placeholder, so it cannot run as printed.
 */
const OWN_LOGIN_FIX = `give the worker its own login (create role facetdb_store login password <a long random password>), point DATABASE_URL at it, then run facetdb migrate ${STORE_ADMIN_FLAG}`;

/** The same, in words alone, for doctor's line. */
const OWN_LOGIN_WORDS = `give the worker its own login in DATABASE_URL, then run facetdb migrate ${STORE_ADMIN_FLAG}`;

/**
 * A session of the store admin's: one connection, its search path pinned to the catalog before any
 * statement (nothing another login made in `public` stands in for a function the admin's SQL calls,
 * CVE-2018-1058's pattern), used for the call and closed by the caller.
 */
export async function storeAdminSession(
  connect: SqlConnect,
  url: string,
): Promise<ReturnType<SqlConnect>> {
  const client = connect(url, { max: 1, lend: false });
  try {
    await client.query(`set search_path = ${ADMIN_SEARCH_PATH}`);
  } catch (error) {
    await client.close();
    throw error;
  }
  return client;
}

function storeNewer(label: string, newest: number): CliError {
  return new CliError(
    "store-newer",
    `the FacetDB store on ${label} is at schema version ${newest}, newer than this FacetDB knows (${SCHEMA_VERSION}); nothing was run`,
    "upgrade FacetDB to the version that wrote the store, then run facetdb migrate again",
  );
}

/**
 * The store's step as it stands, read and nothing else: current, or the script that brings it to
 * this version. A store newer than this FacetDB is refused here, before the confirmation, in words.
 */
export async function showStoreMigration(
  connect: SqlConnect,
  url: string,
): Promise<StoreMigration> {
  const client = connect(url);
  try {
    const label = databaseLabel(url);
    const step = await planStoreStep(client.query);
    if (step.kind === "newer") {
      throw storeNewer(label, step.newest);
    }
    return step.kind === "current"
      ? { label, current: true, script: "", statements: [], notes: [], mayCreate: true }
      : {
          label,
          current: false,
          script: storeScript(step.statements),
          statements: step.statements,
          notes: step.notes,
          mayCreate: step.mayCreate,
        };
  } finally {
    await client.close();
  }
}

/**
 * The store's tables its step locks against the workers and the studio, read from the step's
 * statements and the store as it stands (nothing is changed): none when it is current. A list that
 * cannot be made never stops the migration: why is `unlisted`, said in its place.
 */
export async function storeStepLocks(
  connect: SqlConnect,
  url: string,
  store: StoreMigration,
): Promise<PlanLocks> {
  if (store.current) {
    return { listed: [] };
  }
  const client = connect(url);
  try {
    return { listed: await scriptLocks(client, store.statements, { step: "store" }) };
  } catch (error) {
    return { unlisted: error instanceof Error ? error.message : String(error) };
  } finally {
    await client.close();
  }
}

/**
 * How long each of FacetDB's scripts waits for a lock before it stops, in words (`10 s`), read from
 * the timeout the scripts pin (`LOCK_TIMEOUT`), never written twice.
 */
export const LOCK_WAIT = LOCK_TIMEOUT.replace(/^(\d+)s$/, "$1 s");

/**
 * The refusal of a store step whose login may not create the store's tables, before the
 * confirmation: in the words of the string that reaches it (`DATABASE_URL`, or the admin string
 * when the store is the source's own database).
 */
export function storeLoginError(label: string, login: StoreLogin): CliError {
  if (login === "store-admin") {
    return new CliError(
      "store-login",
      `the login in ${STORE_ADMIN_FLAG} may not create the store's tables in ${label}; nothing was run`,
      `give ${STORE_ADMIN_FLAG} the connection string of a login that may create tables in that database (its owner), then run facetdb migrate again`,
    );
  }
  return login === "store"
    ? new CliError(
        "store-login",
        `the login in DATABASE_URL may not create the store's tables in ${label}; nothing was run`,
        `run facetdb migrate ${STORE_ADMIN_FLAG}; DATABASE_URL's login needs no right to create`,
      )
    : new CliError(
        "store-login",
        `the login in the admin connection string may not create the store's tables in ${label}; nothing was run`,
        "give the admin connection string of a login that may create tables in that database (its owner, as a free Supabase or Neon project gives you), then run facetdb migrate again",
      );
}

/**
 * Refuses, in FacetDB's words, a store step the login may not run (it may not create the store's
 * tables), so no caller meets Postgres's bare "permission denied": `runStoreMigration` checks it at
 * every run, and migrate before its confirmation too. A dry run prints the step without it.
 */
export function requireStoreRunnable(store: StoreMigration, login: StoreLogin): void {
  if (!store.current && !store.mayCreate) {
    throw storeLoginError(store.label, login);
  }
}

/**
 * The step stopped at its lock timeout, in FacetDB's words: which store table is busy and what to
 * do. Its one transaction rolled back, so nothing of it ran.
 */
function storeBusy(
  error: StoreBusyError,
  label: string,
  /** The command to run again: `facetdb migrate`, with `--store-admin-url` when the step had it. */
  again = "facetdb migrate",
): CliError {
  if (error.migrating) {
    return new CliError(
      "store-busy",
      `another FacetDB is migrating the FacetDB store on ${label}, so this migration stopped waiting for it; nothing was run`,
      `run ${again} again once that one has finished`,
    );
  }
  const table = error.table ?? "one of the store's tables";
  return new CliError(
    "store-busy",
    `another transaction holds ${table} on ${label}, so the FacetDB store's migration stopped waiting for it after ${LOCK_TIMEOUT}; nothing was run`,
    `wait for that transaction to end, or end it (pg_stat_activity names it; pg_locks shows what it holds on ${table}), then run ${again} again`,
  );
}

/**
 * Opens the store's services for any command (main.ts's `deps.store`, the one door every command's
 * store passes): a store that is behind this FacetDB is migrated as it opens (`migrateStore`), and
 * a migration that stopped at its lock timeout reaches the user as `store-busy` in words true of
 * whatever command opened it, never as an unexpected error. A store that is behind while
 * `DATABASE_URL`'s login may not create tables (the store installed with `--store-admin-url`, then
 * a FacetDB that brings a store migration) is `store-not-current`, with the migrate that brings it
 * up to date. `label` is the store's `host/db`.
 */
export async function openStore<T>(open: () => Promise<T>, label: string): Promise<T> {
  try {
    return await open();
  } catch (error) {
    if (error instanceof StoreBusyError) {
      throw storeOpenBusy(error);
    }
    if (error instanceof StoreNotInstalledError) {
      throw storeOpenBehind(error.found, label);
    }
    throw error;
  }
}

/**
 * A store this command may not bring up to date as it opens: `DATABASE_URL`'s login only uses the
 * store's tables, and a migrate as the store's owner must run first. Nothing was changed.
 */
export function storeOpenBehind(found: number, label: string): CliError {
  const state =
    found === 0
      ? "is not installed"
      : `is at schema version ${found}, behind this FacetDB (${SCHEMA_VERSION})`;
  return new CliError(
    "store-not-current",
    `the FacetDB store on ${label} ${state}, and the login in DATABASE_URL may not create tables to bring it up to date; nothing was changed`,
    `run facetdb migrate as the store's owner (with ${STORE_ADMIN_FLAG} when the store has a database of its own), then run this command again`,
  );
}

/** A store that could not be brought up to date as it opened: what held it, and what to do. */
function storeOpenBusy(error: StoreBusyError): CliError {
  if (error.migrating) {
    return new CliError(
      "store-busy",
      "another FacetDB is bringing the FacetDB store up to date, so this command stopped waiting for it; nothing was changed",
      "run the command again once that one has finished",
    );
  }
  return new CliError(
    "store-busy",
    `the FacetDB store needs bringing up to date, and another transaction (an export or a backup, for example) holds ${error.table ?? "one of its tables"}, so this command stopped waiting for it; nothing was changed`,
    "run the command again once that transaction has ended (pg_stat_activity names it)",
  );
}

/**
 * Brings the store to this FacetDB's schema version in its own transaction, before any source's
 * part runs: the step is planned again right before the run and runs only when its script is the
 * one shown, statement for statement, so the SQL executed is the SQL printed. A store that moved
 * since the show (another migrate, a worker's start) runs nothing: the words say to look again. A
 * login that may not create the store's tables, and a store table another transaction holds past
 * the step's lock timeout, stop in FacetDB's words.
 */
export async function runStoreMigration(
  connect: SqlConnect,
  url: string,
  shown: StoreMigration,
  login: StoreLogin,
): Promise<void> {
  const client = connect(url);
  try {
    const again = await planStoreStep(client.query);
    if (again.kind === "newer") {
      throw storeNewer(shown.label, again.newest);
    }
    // For a store that is behind, the script is a constant (the whole idempotent DDL), so this
    // compare checks the kind alone: still behind, as shown. What protects the run from a store
    // that moves after it is the script itself: the store's advisory lock taken first, and FD053
    // raised under it when a newer FacetDB wrote the store.
    if (again.kind !== "behind" || storeScript(again.statements) !== shown.script) {
      throw databaseChanged();
    }
    requireStoreRunnable({ ...shown, mayCreate: again.mayCreate }, login);
    await runStoreStep(client, again.statements);
  } catch (error) {
    if (error instanceof StoreBusyError) {
      throw storeBusy(error, shown.label);
    }
    // The step's own check under the store's lock: a newer FacetDB migrated it between the two
    // reads. The driver's error is a boundary, read by its code; the transaction rolled back.
    if (error instanceof Error && "code" in error && error.code === STORE_NEWER_STATE) {
      const found = await storeVersion(client.query);
      throw storeNewer(shown.label, found.kind === "found" ? found.newest : 0);
    }
    throw error;
  } finally {
    await client.close();
  }
}

/**
 * The store admin's connection string's parts, hidden from outside words (a driver's, a server's):
 * the whole string, its password as written and decoded, every credential in its query, its user
 * and its host, each in every form `hideSecrets` knows (JSON, URL-encoded, base64). The string is
 * used for one run and never shown back.
 */
export function storeAdminHide(url: string): (text: string) => string {
  const parts = secretParts(url);
  return (text) => hideSecrets(text, parts);
}

/**
 * The net over FacetDB's own words of a run that was given `--store-admin-url`: every part of the
 * string that is never an ordinary word (the whole string, a password of 8 characters or more, in
 * every form) hidden from an error's message and fix, so not even a sentence of FacetDB's can carry
 * it. A raw error is reworded through the full hide first.
 */
export function netStoreAdmin(error: unknown, url: string): unknown {
  const parts = secretParts(url).filter((part) => !part.bounded);
  const net = (text: string) => hideSecrets(text, parts);
  if (error instanceof CliError) {
    return new CliError(error.code, net(error.message), net(error.fix), error.exit, error.details);
  }
  return new Error(
    net(storeAdminHide(url)(error instanceof Error ? error.message : String(error))),
  );
}

/**
 * Refuses a store admin connection string FacetDB may not use, before anything connects with it:
 * one that is not a Postgres connection string (the store is always a Postgres), one whose host
 * cannot be read for sure, one that would carry its password to another machine without TLS. The
 * words never quote the string.
 */
export function requireUsableStoreAdminUrl(
  url: string,
  allowInsecure: boolean | undefined,
  pgHost: string | undefined,
): void {
  if (!isPostgresUrl(url)) {
    throw new CliError(
      "store-admin-url",
      `the connection string given to ${STORE_ADMIN_FLAG} is not a Postgres one, and the FacetDB store is always a Postgres; nothing was connected`,
      `give ${STORE_ADMIN_FLAG} the store's database as postgres://user:password@host/database, logged in as a login that may create tables there (its owner)`,
    );
  }
  const subject = `the connection string in ${STORE_ADMIN_FLAG}`;
  const refusal = tlsRefusal(url, allowInsecure, pgHost);
  if (refusal === undefined) {
    return;
  }
  if (refusal === "invalid" || refusal === "ambiguous") {
    throw new CliError(
      "store-admin-url",
      refusal === "invalid"
        ? `${subject} is not a connection string; nothing was connected`
        : `${subject} ${AMBIGUOUS}; nothing was connected`,
      refusal === "invalid"
        ? `give ${STORE_ADMIN_FLAG} postgres://user:password@host/database`
        : ambiguousFix(subject),
    );
  }
  throw new CliError(
    "admin-url-tls",
    `${reaches(subject, refusal)}, so its password would travel in the clear; no connection was made`,
    fixFor(subject, refusal.viaPgHost),
  );
}

/**
 * `--store-admin-url` with the store in the source's own database: the admin connection string
 * runs the store's statements there, so the flag has nothing to do. Refused before it is asked for.
 */
export function storeAdminShared(command: "migrate" | "uninstall"): CliError {
  return new CliError(
    "store-admin-url",
    `${STORE_ADMIN_FLAG} is for a FacetDB store in a database of its own, and DATABASE_URL names the source's own database here, where the admin connection string runs the store's statements; nothing was run`,
    `run facetdb ${command} without ${STORE_ADMIN_FLAG}`,
  );
}

/**
 * Proves the store admin's connection string reaches the store `DATABASE_URL` names, by the store's
 * mark (`askSameDatabase`: two connections, one live database), never by comparing the strings'
 * text: a pooler's host, an address for a name or another port to the same server is the same
 * database, and the same host and database name on another server is not. Then reads the login
 * `DATABASE_URL` logs in as, from its server (`current_user`): the one the store's grants are for.
 * Refuses, naming both databases by `host/db` and never a password, when they are two or cannot be
 * asked.
 */
export async function storeAdminLogin(
  connect: SqlConnect,
  random: () => number,
  adminUrl: string,
  storeUrl: string,
): Promise<string> {
  const hide = storeAdminHide(adminUrl);
  // The string's own login first, so a refused password or an unreachable host is said of it, in
  // the server's words through the string's hide (a quoted user cut out), never as the mark's.
  const probe = connect(adminUrl, {
    max: 1,
    lend: false,
    connectTimeoutSeconds: MARK_WAIT_MS / 1000,
  });
  try {
    await within(MARK_WAIT_MS, probe.query("select 1"));
  } catch (error) {
    throw new CliError(
      "store-admin-url",
      `the ${STORE_ADMIN_FLAG} login could not connect to ${databaseLabel(adminUrl)} (${driverWords(serverWords(error) ?? "it could not be reached", hide)}); nothing was run`,
      `check the user, password, host and port in the ${STORE_ADMIN_FLAG} connection string, then run the command again`,
    );
  } finally {
    await probe.close();
  }
  const answer = await askSameDatabase(connect, random, adminUrl, storeUrl);
  if (answer.kind === "different") {
    throw new CliError(
      "store-admin-database",
      `${STORE_ADMIN_FLAG} reaches ${databaseLabel(adminUrl)}, and DATABASE_URL names the FacetDB store on ${databaseLabel(storeUrl)}: two databases; nothing was run`,
      `give ${STORE_ADMIN_FLAG} a connection string to the database DATABASE_URL names, as a login that may create tables there (its owner)`,
    );
  }
  if (answer.kind === "unknown") {
    // Its words name a database by `host/db` and quote the server: only what is never an ordinary
    // word of the string (its password, the whole string) is hidden, so the names stay readable.
    const net = (text: string) =>
      hideSecrets(
        text,
        secretParts(adminUrl).filter((part) => !part.bounded),
      );
    throw new CliError(
      "store-admin-database",
      `FacetDB could not ask whether ${STORE_ADMIN_FLAG} reaches the FacetDB store DATABASE_URL names (${databaseLabel(storeUrl)}): ${net(answer.why)}; nothing was run`,
      "check that both connection strings reach the store's database with their user and password, then run the command again",
    );
  }
  const client = connect(storeUrl, { max: 1, lend: false });
  try {
    const [row] = await client.query("select current_user::text as login");
    const login = row?.["login"];
    if (typeof login !== "string") {
      throw new Error("current_user came back as no text");
    }
    return login;
  } finally {
    await client.close();
  }
}

/** Who runs the statements that take a right back: only its grantor, or the object's owner, may. */
const GRANTOR_RUNS = "as the role that granted or owns each, run: ";

/**
 * The fix for rights the step cannot take back: the attributes call for a login of its own; each
 * other right is taken back by its object's owner, with the statement read from the catalog (or, for
 * a right only a predefined role gives, by taking the login out of it).
 */
function excessFix(
  rights: readonly { readonly fix: string | null }[],
  attributes: boolean,
): string {
  if (attributes) {
    return OWN_LOGIN_FIX;
  }
  const fixes = [...new Set(rights.flatMap((right) => (right.fix === null ? [] : [right.fix])))];
  const rest = rights.some((right) => right.fix === null)
    ? "; take the login out of the role that gives the rest"
    : "";
  return `${GRANTOR_RUNS}${fixes.join("; ")}${rest}; then run facetdb migrate ${STORE_ADMIN_FLAG} again`;
}

/** A refusal of the step under `--store-admin-url`, before anything runs, in words. */
function storeAdminRefused(refusal: StoreAdminRefusal): CliError {
  switch (refusal.kind) {
    case "same-login":
      return new CliError(
        "store-admin-login",
        `${STORE_ADMIN_FLAG} logs in as ${refusal.login}, the login in DATABASE_URL, so that login would keep every right on the store; nothing was run`,
        OWN_LOGIN_FIX,
      );
    case "superuser":
      return new CliError(
        "store-admin-login",
        `the login in DATABASE_URL (${refusal.login}) is a superuser, so it may change anything in the store whatever is granted; nothing was run`,
        OWN_LOGIN_FIX,
      );
    case "member":
      return new CliError(
        "store-admin-login",
        `the login in DATABASE_URL (${refusal.login}) is a member of the ${STORE_ADMIN_FLAG} login's role, so it holds every right that login holds; nothing was run`,
        OWN_LOGIN_FIX,
      );
    case "owns-database":
      return new CliError(
        "store-admin-login",
        `the login in DATABASE_URL (${refusal.login}) owns the database ${refusal.database}, so it may always create there; nothing was run`,
        OWN_LOGIN_FIX,
      );
    case "other-owner":
      return new CliError(
        "store-admin-login",
        `${refusal.objects.join(", ")} ${refusal.objects.length === 1 ? "belongs" : "belong"} to ${refusal.owner}, and the ${STORE_ADMIN_FLAG} login is neither ${refusal.owner} nor a member of it, so it may not grant on them; nothing was run`,
        `give ${STORE_ADMIN_FLAG} the connection string of ${refusal.owner}, the store's owner`,
      );
    case "excess":
      return new CliError(
        "store-admin-login",
        `the login in DATABASE_URL (${refusal.login}) may do more than the worker needs, and this step cannot take it back: ${refusal.rights.map((right) => right.words).join("; ")}; nothing was run`,
        excessFix(refusal.rights, refusal.attributes),
      );
  }
}

/** A raw failure while the store admin's login read the store, in words with nothing of the string. */
function storeAdminUnread(error: unknown, label: string, hide: (text: string) => string): unknown {
  if (error instanceof CliError) {
    return error;
  }
  return new CliError(
    "store-admin-url",
    `the FacetDB store on ${label} could not be read as the ${STORE_ADMIN_FLAG} login: ${driverWords(rawWords(error), hide)}; nothing was run`,
    `check the user and password in the ${STORE_ADMIN_FLAG} connection string, then run the command again`,
  );
}

/**
 * The store's step as the `--store-admin-url` login runs it, read and nothing else, for
 * `DATABASE_URL`'s `login`: the hand-over of what that login owns, the store's migrations when it
 * is behind, the salt when there is none, the grants that leave the login exactly what the worker
 * uses, and the guard, in one script; `current` when there is nothing at all to run. `label` is the
 * store's `host/db` as `DATABASE_URL` names it. A store newer than this FacetDB, and a login the
 * step could not leave with only what the worker uses, are refused here, before the confirmation.
 */
export async function showStoreAdminMigration(
  connect: SqlConnect,
  adminUrl: string,
  storeUrl: string,
  login: string,
): Promise<StoreMigration> {
  const label = databaseLabel(storeUrl);
  const asLogin = connect(storeUrl);
  let client: ReturnType<SqlConnect> | undefined;
  try {
    client = await storeAdminSession(connect, adminUrl);
    const step = await planStoreAdminStep(client.query, login, { asLogin: asLogin.query });
    if (step.kind === "newer") {
      throw storeNewer(label, step.newest);
    }
    if (step.kind === "refused") {
      throw storeAdminRefused(step.refusal);
    }
    const admin = { login, behind: step.behind, handOver: step.handOver, grants: step.grants };
    return step.statements.length === 0
      ? { label, current: true, script: "", statements: [], notes: [], mayCreate: true, admin }
      : {
          label,
          current: false,
          script: storeScript(step.statements),
          statements: step.statements,
          notes: step.notes,
          mayCreate: step.mayCreate,
          admin,
        };
  } catch (error) {
    throw storeAdminUnread(error, label, storeAdminHide(adminUrl));
  } finally {
    await Promise.allSettled([client?.close(), asLogin.close()]);
  }
}

/**
 * Runs the step `showStoreAdminMigration` showed, as shown, in one transaction: planned again first
 * and run only when its script is the one printed. Every failure is said in FacetDB's words with
 * nothing of the string in them, and the transaction rolled back whole: the guard's findings (what
 * the login could still do), a statement the admin was refused, the store's lock.
 */
export async function runStoreAdminMigration(
  connect: SqlConnect,
  adminUrl: string,
  storeUrl: string,
  shown: StoreMigration & { readonly admin: StoreAdminPart },
): Promise<void> {
  const hide = storeAdminHide(adminUrl);
  const asLogin = connect(storeUrl);
  const kept = "nothing of the step was kept";
  const again_ = `facetdb migrate ${STORE_ADMIN_FLAG}`;
  let client: ReturnType<SqlConnect> | undefined;
  try {
    client = await storeAdminSession(connect, adminUrl);
    const again = await planStoreAdminStep(client.query, shown.admin.login, {
      asLogin: asLogin.query,
    });
    if (again.kind === "newer") {
      throw storeNewer(shown.label, again.newest);
    }
    if (again.kind === "refused") {
      throw storeAdminRefused(again.refusal);
    }
    if (storeScript(again.statements) !== shown.script) {
      throw databaseChanged();
    }
    requireStoreRunnable({ ...shown, mayCreate: again.mayCreate }, "store-admin");
    await runStoreStep(client, again.statements);
  } catch (error) {
    if (error instanceof CliError) {
      throw error;
    }
    if (error instanceof StoreBusyError) {
      throw storeBusy(error, shown.label, again_);
    }
    const refused = storeAccessRefusal(error);
    if (refused !== undefined) {
      throw new CliError(
        "store-admin-login",
        `after the grants, the login in DATABASE_URL (${shown.admin.login}) may still do more than the worker needs: ${refused.found}; ${kept}`,
        refused.fixes.length === 0
          ? OWN_LOGIN_FIX
          : `${GRANTOR_RUNS}${refused.fixes.join("; ")}; then run ${again_} again`,
      );
    }
    if (
      client !== undefined &&
      error instanceof Error &&
      "code" in error &&
      error.code === STORE_NEWER_STATE
    ) {
      const found = await storeVersion(client.query);
      throw storeNewer(shown.label, found.kind === "found" ? found.newest : 0);
    }
    if (error instanceof Error && "code" in error && error.code === INSUFFICIENT_PRIVILEGE) {
      throw new CliError(
        "store-admin-login",
        `the ${STORE_ADMIN_FLAG} login was refused a statement of the store's step on ${shown.label}: ${driverWords(rawWords(error), hide)}; ${kept}`,
        `give ${STORE_ADMIN_FLAG} the store tables' owner, or a login that may act as ${shown.admin.login} and create in the database`,
      );
    }
    throw new CliError(
      "store-admin-url",
      `the FacetDB store's step on ${shown.label} stopped: ${driverWords(rawWords(error), hide)}; ${kept}`,
      `fix what the message says, then run ${again_} again`,
    );
  } finally {
    await Promise.allSettled([client?.close(), asLogin.close()]);
  }
}

/** SQLSTATE `insufficient_privilege`: the server refused the login a statement. */
const INSUFFICIENT_PRIVILEGE = "42501";

/**
 * Once the store holds the review queue (migration 6), the records decided needs_review before it
 * existed get their cards from the decision log, once per project of the store
 * (`rebuildStoreReviewQueue`). `questionSets` maps each of the project's sources, by store id, to
 * the set it runs under. Returns how many records wait, or undefined when an earlier migrate of the
 * project already listed them.
 */
export async function rebuildReviewCards(
  connect: SqlConnect,
  url: string,
  projectId: string,
  questionSets: ReadonlyMap<string, QuestionSet>,
): Promise<number | undefined> {
  const client = connect(url);
  try {
    return await rebuildStoreReviewQueue(client, projectId, questionSets);
  } catch (error) {
    throw new CliError(
      "review-queue",
      `the review queue could not be listed from the decision log in ${databaseLabel(url)}: ${plainMessage(error, [url])}; everything above ran`,
      "run facetdb migrate again: it lists the records waiting for review once the store answers",
    );
  } finally {
    await client.close();
  }
}

/**
 * The store's part of `facetdb uninstall` when it is its own database, as shown: with `--purge` the
 * source's decision log (`log`), and always the source's resume rows in `facetdb.cursors` (its
 * backfills' places, a MongoDB stream's token, a Change Tracking version), so a source installed
 * again never resumes from where this one stopped.
 */
export type StoreUninstall = {
  readonly label: string;
  readonly statements: readonly string[];
  readonly script: string;
  /** The log the purge deletes; undefined without `--purge`, when the log stays. */
  readonly log: StoreLog | undefined;
  /** The run keys of the source's resume rows, as read before the script is shown. */
  readonly resumeRows: readonly string[];
};

/**
 * The store's part for one source, read and nothing else: undefined when there is nothing to do
 * there (no `--purge`, and no resume row of the source in the store). With `--purge` the script is
 * the log's purge then the resume rows' delete, in one transaction; without, the delete alone.
 */
export async function showStoreUninstall(
  connect: SqlConnect,
  url: string,
  source: PurgedSource,
  purge: boolean,
  /** Whose login `url` is: `DATABASE_URL`'s, or the `--store-admin-url` one. */
  login: "store" | "store-admin" = "store",
  /** The store's `host/db` as `DATABASE_URL` names it; `url`'s own by default. */
  label: string = databaseLabel(url),
): Promise<StoreUninstall | undefined> {
  // The store admin's reads run in a session pinned to the catalog.
  const client = login === "store-admin" ? await storeAdminSession(connect, url) : connect(url);
  try {
    const resumeRows = await readResumeRows(client.query, source.id);
    if (!purge && resumeRows.length === 0) {
      return undefined;
    }
    await requireStoreDeletes(client.query, source.name, purge, login, label);
    const statements = [
      ...(purge ? storePurgeStatements(source) : []),
      ...resumeRowsStatements(source.id),
    ];
    return {
      label,
      statements,
      script: storeScript(statements),
      log: purge ? await readStoreLog(client.query, source.id) : undefined,
      resumeRows,
    };
  } finally {
    await client.close();
  }
}

/** The store tables uninstall's store part deletes from: the purge's, then the resume rows'. */
const PURGED_TABLES = [
  "decisions",
  "question_set_versions",
  "question_sets_in_force",
  "reviews",
  "sources",
] as const;

/**
 * Refuses, before the confirmation, a store part the login may not run: a store installed with
 * `--store-admin-url` leaves `DATABASE_URL`'s login no right to delete from the append-only logs
 * nor the set in force, so its purge would fail half-way through the run, after the source's side
 * was gone. Only the tables present are asked about.
 */
async function requireStoreDeletes(
  query: ReturnType<SqlConnect>["query"],
  source: string,
  purge: boolean,
  login: "store" | "store-admin",
  label: string,
): Promise<void> {
  const tables = [...(purge ? PURGED_TABLES : []), "cursors"];
  const [row] = await query(
    `select pg_catalog.string_agg(t, ', ' order by t collate "C") as denied from unnest($1::text[]) t
      where pg_catalog.to_regclass('facetdb.' || t) is not null
        and not pg_catalog.has_table_privilege(pg_catalog.to_regclass('facetdb.' || t), 'DELETE')`,
    [tables],
  );
  const denied = row?.["denied"];
  if (typeof denied !== "string") {
    return;
  }
  const what = purge
    ? `the decision log of source ${source}`
    : `the resume rows of source ${source}`;
  throw login === "store"
    ? new CliError(
        "store-login",
        `the login in DATABASE_URL may not delete ${what} from the FacetDB store on ${label} (it may not delete from ${denied}); nothing was changed`,
        `run facetdb uninstall${purge ? " --purge" : ""} ${STORE_ADMIN_FLAG}`,
      )
    : new CliError(
        "store-login",
        `the login in ${STORE_ADMIN_FLAG} may not delete ${what} from the FacetDB store on ${label} (it may not delete from ${denied}); nothing was changed`,
        `give ${STORE_ADMIN_FLAG} the store tables' owner`,
      );
}

/**
 * The reviewer accounts as the store admin's login reads and writes them (a store installed with
 * `--store-admin-url` leaves `DATABASE_URL`'s login select alone on `facetdb.users`), in a session
 * pinned to the catalog, for the one call, then closed.
 */
export async function withStoreAdminUsers<T>(
  connect: SqlConnect,
  adminUrl: string,
  work: (users: UsersStore) => Promise<T>,
): Promise<T> {
  const client = await storeAdminSession(connect, adminUrl);
  try {
    return await work(createUsersStore(client));
  } finally {
    await client.close();
  }
}

/** The statement an operator runs in the store to delete the resume rows a failed part left. */
export function resumeRowsByHand(part: StoreUninstall): string {
  return deleteCursorsSql(part.resumeRows);
}

/** The fix of a refused purge, in the words of the engine's refusals. */
const REFUSED_FIX =
  "change the table or the config as the message says, then run the command again; nothing was changed";

/** Runs the store's part shown, as shown, in one transaction; its guard's refusal is the CLI's error. */
export async function runStoreUninstall(
  connect: SqlConnect,
  url: string,
  part: StoreUninstall,
  /** Whose login `url` is: the store admin's runs in a session pinned to the catalog. */
  login: "store" | "store-admin" = "store",
): Promise<void> {
  const client = login === "store-admin" ? await storeAdminSession(connect, url) : connect(url);
  try {
    await client.transaction(async (query) => {
      for (const statement of part.statements) {
        await query(statement);
      }
    });
  } catch (error) {
    const refused = storePurgeRefusal(error);
    if (refused !== undefined) {
      throw new CliError("uninstall-refused", refused, REFUSED_FIX);
    }
    throw error;
  } finally {
    await client.close();
  }
}

const ok = (name: DoctorCheckName, detail: string): DoctorCheck => ({ name, status: "ok", detail });
const fail = (name: DoctorCheckName, detail: string, fix: string): DoctorCheck => ({
  name,
  status: "fail",
  detail,
  fix,
});

const DATABASE_URL_FIX =
  "set DATABASE_URL to the connection string of the database FacetDB keeps its store in";

/** doctor's hide of every secret it knows: `createHide` over `secretsOf`. */
export type DoctorHide = (text: string) => string;

/**
 * A driver error as a doctor check says it: a connection that timed out in plain words naming the
 * host, any other with the store's URL and secret blanked, then through doctor's hide and cut to
 * the driver's fixed words (`driverWords`: no record content, no secret).
 */
function doctorWords(error: unknown, url: string, env: Env, hide: DoctorHide): string {
  return connectTimedOut(error)
    ? serverDidNotAnswer(url)
    : driverWords(plainMessage(error, [url, env[SECRET_VARIABLE]]), hide);
}

/** The driver's own words, before the cut, for telling one failure from another (never printed). */
function rawWords(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Opens a connection, runs `work` and closes it, whatever happens. A doctor check's: it may take
 * the engine's doctor's 10 seconds to open, not the driver's 30.
 */
async function withConnection<T>(
  connect: SqlConnect,
  url: string,
  work: (query: ReturnType<SqlConnect>["query"]) => Promise<T>,
): Promise<T> {
  const client = connect(url, { connectTimeoutSeconds: DOCTOR_CONNECT_TIMEOUT_S });
  try {
    return await work(client.query);
  } finally {
    await client.close();
  }
}

/**
 * One row of the store's `facetdb.cursors`, read and nothing else, for an engine's doctor (what a
 * lost change feed's pass left for a backfill): undefined when the row is absent or the store has
 * no cursors yet. It never opens the store's services, which would migrate a store that is behind:
 * doctor changes nothing. A failure is an error in the words a doctor check says, the store's URL
 * and secret blanked.
 */
export async function readStoreCursor(
  connect: SqlConnect,
  env: Env,
  allowInsecure: boolean,
  run: string,
): Promise<BackfillProgress | undefined> {
  const url = requireStoreUrl(env, allowInsecure);
  try {
    return await withConnection(connect, url, async (query) => {
      const [present] = await query("select to_regclass('facetdb.cursors') is not null as present");
      if (present?.["present"] !== true) {
        return undefined;
      }
      const [row] = await query("select cursor, done from facetdb.cursors where run = $1", [run]);
      if (row === undefined) {
        return undefined;
      }
      const { cursor, done } = row;
      if ((cursor !== null && typeof cursor !== "string") || typeof done !== "boolean") {
        throw new Error(`the store's cursor ${run} is not a row of text and a flag`);
      }
      return { cursor, done };
    });
  } catch (error) {
    // Read under the MongoDB engine's doctor, which hides these words with doctor's hide as it
    // words its own failure; the store's URL and secret are hidden here.
    throw new Error(
      doctorWords(error, url, env, (text) => text),
      { cause: error },
    );
  }
}

/**
 * doctor's store check: `DATABASE_URL` is set, a Postgres (never a PGlite store outside `facetdb
 * dev`), reached with TLS, and at this FacetDB's schema version. It reads; nothing is created, so a
 * store that is behind says so instead of being migrated.
 */
export async function storeCheck(
  connect: SqlConnect,
  env: Env,
  allowInsecure: boolean | undefined,
  hide: DoctorHide,
): Promise<DoctorCheck> {
  const url = storeUrlOf(env);
  if (url === undefined) {
    return fail(
      "store",
      "DATABASE_URL is not set, so FacetDB has no database for its store",
      DATABASE_URL_FIX,
    );
  }
  const refused = storeUrlProblem(url, allowInsecure, env["PGHOST"]);
  if (refused !== undefined) {
    return fail("store", refused.problem, refused.fix);
  }
  const label = databaseLabel(url);
  try {
    const found = await withConnection(connect, url, storeVersion);
    if (found.kind === "absent") {
      return fail(
        "store",
        `the FacetDB store on ${label} is not installed`,
        "run facetdb migrate with the admin credential: it prints the store's SQL first and installs it",
      );
    }
    if (found.newest > SCHEMA_VERSION) {
      return fail(
        "store",
        `the FacetDB store on ${label} is at schema version ${found.newest}, newer than this FacetDB knows (${SCHEMA_VERSION})`,
        "upgrade FacetDB to the version that wrote it",
      );
    }
    return found.current
      ? ok(
          "store",
          `the FacetDB store on ${label} is reachable and current (schema version ${SCHEMA_VERSION})`,
        )
      : fail(
          "store",
          `the FacetDB store on ${label} is at schema version ${found.newest}, behind this FacetDB (${SCHEMA_VERSION})`,
          "run facetdb migrate with the admin credential: it brings the store to this version",
        );
  } catch (error) {
    const unread = fail(
      "store",
      `the FacetDB store on ${label} could not be read: ${doctorWords(error, url, env, hide)}`,
      "check the host, port, user and password in DATABASE_URL, and that the database accepts connections from this machine (a firewall or an allow-list)",
    );
    // A server that let the connection time out is asked nothing more in the run.
    return connectTimedOut(error) ? { ...unread, silent: true } : unread;
  }
}

/** The doctor check's name: its page is `doctor-store-rights`. */
export const STORE_RIGHTS_CHECK = "store-rights";

/** The words for a list: `a`, `a and b`, `a, b and c`. */
function listed(items: readonly string[]): string {
  return items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/**
 * Whether the login in `DATABASE_URL`, a store in a database of its own, may do more there than the
 * worker uses, read from the catalog as that very login (`readStoreLoginRights`): a superuser, the
 * database's owner, a right to create in the database or in the store's schema, the store's tables
 * its own. A warning, never a failure: undefined when it may only use the tables, and a warning
 * that says it could not tell when the catalog could not be read.
 */
export async function storeRightsCheck(
  connect: SqlConnect,
  url: string,
  env: Env,
  hide: DoctorHide,
): Promise<DoctorCheck | undefined> {
  const warn = (detail: string, fix: string): DoctorCheck => ({
    name: STORE_RIGHTS_CHECK,
    status: "warn",
    detail,
    fix,
  });
  let rights: Awaited<ReturnType<typeof readStoreLoginRights>>;
  try {
    rights = await withConnection(connect, url, readStoreLoginRights);
  } catch (error) {
    return warn(
      `could not tell what DATABASE_URL's login may do: ${doctorWords(error, url, env, hide)}`,
      "run facetdb doctor again once the store answers",
    );
  }
  if (rights.superuser) {
    return warn(
      "DATABASE_URL's login is a superuser, far more than the worker needs",
      OWN_LOGIN_WORDS,
    );
  }
  const ATTRIBUTE_WORDS: Readonly<Record<string, string>> = {
    CREATEROLE: "may create roles",
    CREATEDB: "may create databases",
    REPLICATION: "may replicate the database",
  };
  const causes = [
    ...rights.attributes.map((attribute) => ATTRIBUTE_WORDS[attribute] ?? `has ${attribute}`),
    ...(rights.ownsDatabase
      ? [`owns the database ${rights.database}`]
      : rights.onDatabase
        ? [`may create schemas in ${rights.database}`]
        : []),
    ...(rights.schemas.length === 0
      ? []
      : [
          `may create tables in ${rights.schemas.length === 1 ? "schema" : "schemas"} ${listed(rights.schemas)}`,
        ]),
    ...(rights.owned > 0 ? [`owns ${rights.owned} of the store's objects`] : []),
    // An owner's rights come with what it owns: counted only when it owns nothing.
    ...(rights.owned === 0 && rights.extra > 0
      ? [`holds ${rights.extra} ${rights.extra === 1 ? "right" : "rights"} the worker does not use`]
      : []),
  ];
  if (causes.length === 0) {
    return undefined;
  }
  return warn(
    `DATABASE_URL's login ${listed(causes)}; the worker needs only the store's tables`,
    rights.attributes.length > 0 || rights.ownsDatabase
      ? OWN_LOGIN_WORDS
      : `run facetdb migrate ${STORE_ADMIN_FLAG}; it takes these back or says who must`,
  );
}

const STORE_POOLER_FIX =
  "use the session pooler (port 5432) or a direct connection in DATABASE_URL; the worker prepares each statement once per connection";

/**
 * The store's connection keeps a prepared statement from one run to the next, by the engine's own
 * probe (`transactionPooler`), as its pooler check proves a source's: the store's pool is the
 * worker's busiest.
 */
export async function storePoolerCheck(
  connect: SqlConnect,
  url: string,
  hide: DoctorHide,
): Promise<DoctorCheck> {
  const where = `the store on ${databaseLabel(url)}`;
  try {
    const why = await transactionPooler(connect, url);
    return why === undefined
      ? ok(
          "pooler",
          "prepared statements stay on one server session on the store (a direct connection or a session pooler)",
        )
      : fail(
          "pooler",
          `${where}: the database is behind a transaction-mode pooler (Supabase port 6543, PgBouncer transaction mode): ${why}`,
          STORE_POOLER_FIX,
        );
  } catch (error) {
    return fail(
      "pooler",
      `${where}: a prepared statement could not be run: ${doctorWords(error, url, {}, hide)}`,
      STORE_POOLER_FIX,
    );
  }
}

function ageOf(milliseconds: number): string {
  const seconds = Math.max(0, Math.round(milliseconds / 1000));
  if (seconds < 120) {
    return `${seconds} ${seconds === 1 ? "second" : "seconds"}`;
  }
  const minutes = Math.round(seconds / 60);
  return minutes < 120 ? `${minutes} minutes` : `${Math.round(minutes / 60)} hours`;
}

/**
 * The worker has reported within the last two minutes, read from the store with one plain select
 * over its own connection: opening the store (`createStore`) would create its schema and salt,
 * which a check never does and the worker login cannot.
 */
export async function heartbeatCheck(
  connect: SqlConnect,
  env: Env,
  clock: Clock,
  projectId: string,
  allowInsecure: boolean | undefined,
  hide: DoctorHide,
): Promise<DoctorCheck> {
  const url = storeUrlOf(env);
  if (url === undefined) {
    return fail(
      "worker",
      "DATABASE_URL is not set, so there is no store to read",
      DATABASE_URL_FIX,
    );
  }
  const refused = storeUrlProblem(url, allowInsecure, env["PGHOST"]);
  if (refused !== undefined) {
    return fail("worker", refused.problem, refused.fix);
  }
  let last: number | undefined;
  try {
    const rows = await withConnection(connect, url, (query) =>
      query("select at::text as at from facetdb.heartbeats where project = $1", [projectId]),
    );
    const at = rows[0]?.["at"];
    last = at === undefined ? undefined : Number(at);
  } catch (error) {
    const message = doctorWords(error, url, env, hide);
    // Told apart by the driver's own words, which are never printed whole.
    const said = rawWords(error);
    if (/permission denied/i.test(said)) {
      return fail(
        "worker",
        `the login in DATABASE_URL may not read the store's heartbeats: ${message}`,
        "grant select on facetdb.heartbeats to the login in DATABASE_URL, or point DATABASE_URL at a login that can read it",
      );
    }
    if (/does not exist/i.test(said)) {
      return fail(
        "worker",
        `the store has no heartbeats table yet: ${message}`,
        "run facetdb migrate with the admin credential: it installs the store's tables, and the worker only uses them",
      );
    }
    const unread = fail("worker", `the store could not be read: ${message}`, DATABASE_URL_FIX);
    return connectTimedOut(error) ? { ...unread, silent: true } : unread;
  }
  if (last === undefined) {
    return fail(
      "worker",
      "the worker has never sent a heartbeat for this project",
      "start it with facetdb worker, and leave it running",
    );
  }
  const age = clock.now() - last;
  return age >= HEARTBEAT_LOSS_MS
    ? fail(
        "worker",
        `the last heartbeat was ${ageOf(age)} ago, and a worker counts as down after 2 minutes`,
        "start the worker with facetdb worker, or restart it, and read its log for why it stopped",
      )
    : ok("worker", `the last heartbeat was ${ageOf(age)} ago`);
}

/**
 * This machine's clock against the store's, on a connection of its own, by the judgement a worker
 * makes at its start (`judgeStoreClock`): ok within 5 seconds, warn past them, fail where a worker
 * here would refuse to start. `url` is a store URL the TLS rule allows; `heard` is told the best
 * reading after each read the store answered, so the caller can report from it when the step runs
 * out, and tells a silent server from a slow one.
 */
export async function clockCheck(
  connect: SqlConnect,
  url: string,
  env: Env,
  clock: Clock,
  read: (client: Pick<StoreClient, "query">) => Promise<number>,
  hide: DoctorHide,
  heard: (best: ClockReading) => void,
): Promise<DoctorCheck> {
  try {
    const verdict = await withConnection(connect, url, (query) =>
      judgeStoreClock(() => read({ query }), clock, heard),
    );
    return clockDoctorCheck(verdict);
  } catch (error) {
    const unread = fail(
      "clock",
      `the store's clock could not be read: ${doctorWords(error, url, env, hide)}`,
      "run facetdb doctor again; if it repeats, check that the store's server answers (its load, a failover)",
    );
    return connectTimedOut(error) ? { ...unread, silent: true } : unread;
  }
}

/**
 * A source's question-set version in force: the model its set asks for, as the worker runs it, and
 * the model the store holds it to, as its first answer named it.
 */
export type HeldVersion = {
  readonly source: string;
  readonly version: number;
  readonly model: string;
  readonly held: string;
};

/**
 * The model each of `sources`'s versions in force is held to (store migration 11), for doctor's
 * model check: one plain select, as `heartbeatCheck` reads. A version nothing has answered holds
 * none, and so does a project with no store. A store that cannot be read (its URL refused, a store
 * before migration 11, a login that may not read it) is said in words with no secret in them.
 */
export async function heldVersions(
  connect: SqlConnect,
  env: Env,
  projectId: string,
  sources: readonly string[],
  allowInsecure: boolean | undefined,
  hide: DoctorHide,
): Promise<
  | { readonly kind: "read"; readonly versions: readonly HeldVersion[] }
  | { readonly kind: "unreadable"; readonly why: string }
> {
  const url = storeUrlOf(env);
  if (url === undefined) {
    return { kind: "read", versions: [] };
  }
  const refused = storeUrlProblem(url, allowInsecure, env["PGHOST"]);
  if (refused !== undefined) {
    return { kind: "unreadable", why: refused.problem };
  }
  const names = new Map(sources.map((name) => [sourceIdOf(projectId, name), name]));
  try {
    const rows = await withConnection(connect, url, (query) =>
      query(
        `select f.source_id, f.version::text as version, f.question_set->>'model' as model,
                v.answered_by
           from facetdb.question_sets_in_force f
           join facetdb.question_set_versions v on v.source_id = f.source_id and v.version = f.version
          where f.source_id = any($1::text[]) and v.answered_by is not null
          order by f.source_id`,
        [[...names.keys()]],
      ),
    );
    const versions = rows.map((row) => ({
      source: names.get(String(row["source_id"])) ?? String(row["source_id"]),
      version: Number(row["version"]),
      model: String(row["model"]),
      held: String(row["answered_by"]),
    }));
    return { kind: "read", versions };
  } catch (error) {
    return { kind: "unreadable", why: doctorWords(error, url, env, hide) };
  }
}

/** `FACETDB_SECRET`, or undefined when it is unset or empty. */
function storeSecretOf(env: Env): string | undefined {
  const secret = env[SECRET_VARIABLE];
  return secret === undefined || secret === "" ? undefined : secret;
}

/** What the store's secret is for, in the words every message about it uses. */
const SECRET_PURPOSE = "the FacetDB store encrypts the credentials it keeps for the worker with it";

/** The fix for an unset secret: a value, and why it must be kept. */
export const STORE_SECRET_FIX = `set ${SECRET_VARIABLE} to a long random value (openssl rand -hex 32) and keep it: credentials encrypted under it need the same value to be read later`;

/** The store's secret is in the environment: it encrypts the credentials the store holds. */
export function secretCheck(env: Env): DoctorCheck {
  return storeSecretOf(env) === undefined
    ? fail("secret", `${SECRET_VARIABLE} is not set`, STORE_SECRET_FIX)
    : ok("secret", `${SECRET_VARIABLE} is set`);
}

/**
 * The store's secret, refused before anything connects when it is unset: the first `facetdb worker`
 * of a new project meets this, and the words name the variable, what it is for and the fix, where
 * the store's own refusal would reach the user as an unexpected error.
 */
export function requireStoreSecret(env: Env): string {
  const secret = storeSecretOf(env);
  if (secret === undefined) {
    throw new CliError(
      "store-secret",
      `${SECRET_VARIABLE} is not set, and ${SECRET_PURPOSE}; nothing was connected`,
      STORE_SECRET_FIX,
    );
  }
  return secret;
}

/**
 * What `facetdb migrate` says when the secret is unset: migrate itself never opens the encrypted
 * part of the store, so it runs, but the worker it installs for will stop without one.
 */
export function storeSecretWarning(env: Env): string | undefined {
  return storeSecretOf(env) === undefined
    ? `warning: ${SECRET_VARIABLE} is not set. migrate does not need it, but facetdb worker does: ${SECRET_PURPOSE}. Before you start the worker, ${STORE_SECRET_FIX}.`
    : undefined;
}
