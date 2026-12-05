import {
  type Clock,
  type DoctorCheck,
  type DoctorCheckName,
  type DoctorDeps,
  driverWords,
  type EngineTarget,
  HEARTBEAT_LOSS_MS,
} from "@facetdb/core";
import { probePooler } from "@facetdb/sql-polling/pooler";
import { installOwnedColumns, triggerName, WORKER_ROLE } from "../install/index.ts";
import { POSTGRES_POOLER } from "../polling/index.ts";
import {
  SIDE_TABLE_SCHEMA,
  sideMarkFix,
  sideMarkNames,
  sideMarkProblem,
  sideTableName,
} from "../scan/index.ts";
import type { SqlConnect, SqlQuery } from "../sql/index.ts";
import { databaseLabel, plainMessage, subjectOf, urlProblem } from "./urls.ts";

/**
 * `facetdb doctor`'s checks of one table source, moved here from the CLI's doctor.ts with the same
 * names, details, fixes and statuses: the connection, the login and the round trip (with the
 * distance as a warning of its own), the pooler, the change capture and the install in the catalog,
 * and the worker's heartbeat. Nothing is changed. Where the CLI named the variable that holds the
 * URL, these words name the target's `urlVariable`, else `SOURCE_URL`.
 *
 * The catalog's facts are in two parts, read on one connection: `capture` holds what means the
 * install is gone (the facetdb schema, the jobs table, the table, the trigger missing or disabled),
 * which Connector lost access is raised on; `install` keeps what an install merely behind
 * facetdb.config.ts lacks (an answer column, a trigger watching other columns than the questions
 * read), which raises nothing. Each fact kept its words, and `capture` comes first, so a dropped
 * trigger is the source's failure even when a question was added since.
 */

/** The checks, in order, and what each looks at: what `doctor --dry-run` lists today. */
export const DOCTOR_CHECKS: readonly {
  readonly name: DoctorCheckName;
  readonly looksAt: string;
}[] = [
  {
    name: "database",
    looksAt:
      "connects to each table source with its own connection string, checks the login, and times three round trips",
  },
  {
    name: "pooler",
    looksAt:
      "holds two connections open at once and runs a prepared statement on each, to find a transaction-mode pooler",
  },
  {
    name: "capture",
    looksAt:
      "reads that changes are still queued: the facetdb schema, the jobs table and the trigger, present and enabled",
  },
  {
    name: "install",
    looksAt:
      "reads the catalog for the answer columns and the columns the trigger watches, which facetdb migrate brings forward to the config",
  },
  { name: "worker", looksAt: "reads the worker's last heartbeat from the FacetDB store" },
];

const ok = (name: DoctorCheckName, detail: string): DoctorCheck => ({ name, status: "ok", detail });
const fail = (name: DoctorCheckName, detail: string, fix: string): DoctorCheck => ({
  name,
  status: "fail",
  detail,
  fix,
});
const skip = (name: DoctorCheckName, detail: string): DoctorCheck => ({
  name,
  status: "skip",
  detail,
});

const WORKER_URL_SHAPE = `postgres://${WORKER_ROLE}:<a long random password>@<host>/<database>`;

/** How many `select 1` round trips measure the link; the median of them is what doctor reports. */
const ROUND_TRIPS = 3;

/** Above this many milliseconds a round trip is a warning: the 1 second target assumes a near database. */
const FAR_MS = 100;

/** The middle of three numbers, so a single slow or fast trip does not decide. */
function median(a: number, b: number, c: number): number {
  return Math.max(Math.min(a, b), Math.min(Math.max(a, b), c));
}

/** Times three `select 1` round trips with the given clock and returns the median, in ms. */
async function roundTripMs(clock: Clock, query: SqlQuery): Promise<number> {
  const taken: number[] = [];
  for (let trip = 0; trip < ROUND_TRIPS; trip += 1) {
    const started = clock.now();
    await query("select 1");
    taken.push(clock.now() - started);
  }
  const [first = 0, second = 0, third = 0] = taken;
  return Math.round(median(first, second, third));
}

/**
 * How long each of doctor's connections may take to open, in seconds, where the driver's own
 * default is 30: the CLI gives each step of `facetdb doctor` 10 seconds (`DOCTOR_STEP_MS`,
 * cli/commands/doctor.ts), so a server that never answers ends the connection within that step too,
 * and no socket outlives the run.
 */
export const DOCTOR_CONNECT_TIMEOUT_S = 10;

/** Whether the driver gave up opening a connection (postgres.js's `CONNECT_TIMEOUT`), read at the boundary. */
export function connectTimedOut(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "CONNECT_TIMEOUT"
  );
}

/** A number of seconds in words: `1 second`, `0.5 seconds`, `10 seconds`. */
export function secondsWords(seconds: number): string {
  return `${seconds} ${seconds === 1 ? "second" : "seconds"}`;
}

/** A server that did not answer, in plain words naming its host, never the URL or the driver's words. */
export function serverDidNotAnswer(url: string, seconds = DOCTOR_CONNECT_TIMEOUT_S): string {
  let host = "";
  try {
    host = new URL(url).host;
  } catch {
    // Not a URL `new URL` reads: the words name no host.
  }
  return `${host === "" ? "the database server" : `the server at ${host}`} did not answer within ${secondsWords(seconds)}`;
}

/** What a driver's error is worded with: the URL it may quote, the connect bound, doctor's hide. */
type Wording = {
  readonly url: string;
  readonly seconds: number;
  readonly hide: ((text: string) => string) | undefined;
};

/**
 * A driver error as a check says it: a connection that timed out in plain words, else its message
 * with the URL and every secret doctor knows hidden, cut to the driver's fixed words.
 */
function errorWords(error: unknown, { url, seconds, hide }: Wording): string {
  return connectTimedOut(error)
    ? serverDidNotAnswer(url, seconds)
    : driverWords(plainMessage(error, [url]), hide);
}

/** The driver's own words, before the cut, for telling one failure from another (never printed). */
function rawWords(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Opens a connection, runs `work` and closes it, whatever happens. */
async function withConnection<T>(
  connect: SqlConnect,
  url: string,
  work: (query: SqlQuery) => Promise<T>,
): Promise<T> {
  const client = connect(url);
  try {
    return await work(client.query);
  } finally {
    await client.close();
  }
}

/** `facetdb_worker`, or `facetdb_worker.<suffix>`: a connection pooler routes by the user (Supabase). */
const WORKER_LOGIN = new RegExp(`^${WORKER_ROLE}(?:\\.([A-Za-z0-9_-]+))?$`);

/** The pooler suffix of the worker login a URL names, when it names one. */
function poolerSuffix(url: string): string | undefined {
  let username: string;
  try {
    username = decodeURIComponent(new URL(url).username);
  } catch {
    return undefined;
  }
  return WORKER_LOGIN.exec(username)?.[1];
}

/** SQLSTATE `invalid_password`: the server, or a pooler in front of it, refused the password. */
const INVALID_PASSWORD = "28P01";

/**
 * Whether the server refused the password of a URL that logs in as the worker login (read by the
 * driver's code, a boundary; by its words too, for a pooler that sends another code): the login
 * exists with another password, which migrate never changes.
 */
function workerPasswordRefused(error: unknown, url: string): boolean {
  let username: string;
  try {
    username = decodeURIComponent(new URL(url).username);
  } catch {
    return false;
  }
  const refused =
    sqlState(error) === INVALID_PASSWORD ||
    (error instanceof Error && /password authentication failed/i.test(error.message));
  return refused && WORKER_LOGIN.test(username);
}

/** A Supabase pooler host (Supavisor), which keeps a login's credentials for a while. */
function supabasePooler(url: string): boolean {
  try {
    return new URL(url).hostname.endsWith(".pooler.supabase.com");
  } catch {
    return false;
  }
}

/**
 * The fix for a refused worker password, in migrate's words for a login it found: the admin's
 * statement takes the password from the variable, so no password is ever in the words.
 */
function refusedPasswordFix(subject: string, url: string): string {
  const pooler = supabasePooler(url)
    ? " (Supabase's pooler may refuse the new password for a few minutes after that)"
    : "";
  return `facetdb migrate keeps the password of a worker login it finds; if ${subject} has another one, run this as the admin: alter role ${WORKER_ROLE} password '<the password in ${subject}>'${pooler}`;
}

/** The database check, and the distance worth a warning line of its own. */
async function databaseCheck(
  connect: SqlConnect,
  target: EngineTarget,
  url: string,
  deps: DoctorDeps,
  pgHost: string | undefined,
  seconds: number,
  workerLogin: string,
): Promise<{ readonly check: DoctorCheck; readonly warning?: string }> {
  const subject = subjectOf(target);
  const insecure = urlProblem(url, subject, deps.allowInsecure, pgHost);
  if (insecure !== undefined) {
    return { check: fail("database", `"${target.source}": ${insecure.problem}`, insecure.fix) };
  }
  try {
    const { login, milliseconds } = await withConnection(connect, url, async (query) => {
      const rows = await query("select current_user::text as name");
      return {
        login: String(rows[0]?.["name"]),
        milliseconds: await roundTripMs(deps.clock, query),
      };
    });
    if (login !== workerLogin) {
      return {
        check: fail(
          "database",
          `"${target.source}" logs in as ${login} on ${databaseLabel(url)}, not as the worker login ${workerLogin}`,
          `set ${subject} to ${WORKER_URL_SHAPE}; facetdb migrate creates that login with the password in it, and it is the only login the worker needs`,
        ),
      };
    }
    const suffix = poolerSuffix(url);
    return {
      check: ok(
        "database",
        `logged in as ${workerLogin}${suffix === undefined ? "" : ` (through a pooler as ${workerLogin}.${suffix})`}: ${target.source} on ${databaseLabel(url)} (round trip ${milliseconds} ms)`,
      ),
      ...(milliseconds > FAR_MS
        ? {
            warning: `the database answers in ${milliseconds} ms; run the worker in the same region for fast answers`,
          }
        : {}),
    };
  } catch (error) {
    const fix = workerPasswordRefused(error, url)
      ? refusedPasswordFix(subject, url)
      : `check the host, port, user and password in ${subject}, and that the database accepts connections from this machine (a firewall or an allow-list)`;
    if (connectTimedOut(error)) {
      return {
        check: {
          ...fail("database", `"${target.source}": ${serverDidNotAnswer(url, seconds)}`, fix),
          unreachable: true,
          silent: true,
        },
      };
    }
    return {
      check: {
        ...fail(
          "database",
          `"${target.source}" cannot connect to ${databaseLabel(url)}: ${errorWords(error, { url, seconds, hide: deps.hide })}`,
          fix,
        ),
        unreachable: true,
      },
    };
  }
}

/** The server's error code, read off the driver's error (a boundary). */
function sqlState(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }
  return typeof error.code === "string" ? error.code : undefined;
}

/**
 * Why a Postgres connection string cannot keep the worker's prepared statements, or undefined when
 * it can: Supabase's port 6543 by name, else the one probe of every pooler check (`probePooler`):
 * two client connections of one connection each (`max: 1`), held open at once and kept out of any
 * shared pool (`lend: false`), each opening within `seconds`. The trigger engine's check and the
 * CLI's store door both ask this.
 */
export function transactionPooler(
  connect: SqlConnect,
  url: string,
  seconds: number = DOCTOR_CONNECT_TIMEOUT_S,
): Promise<string | undefined> {
  return probePooler(
    POSTGRES_POOLER,
    () => connect(url, { max: 1, lend: false, connectTimeoutSeconds: seconds }),
    url,
  );
}

const poolerFix = (subject: string) =>
  `use the session pooler (port 5432) or a direct connection in ${subject}; the worker prepares each statement once per connection`;

async function poolerCheck(
  connect: SqlConnect,
  target: EngineTarget,
  wording: Wording,
): Promise<DoctorCheck> {
  const { url, seconds } = wording;
  const where = `"${target.source}" on ${databaseLabel(url)}`;
  const fix = poolerFix(subjectOf(target));
  try {
    const why = await transactionPooler(connect, url, seconds);
    return why === undefined
      ? ok(
          "pooler",
          `prepared statements stay on one server session on "${target.source}" (a direct connection or a session pooler)`,
        )
      : fail(
          "pooler",
          `${where}: the database is behind a transaction-mode pooler (Supabase port 6543, PgBouncer transaction mode): ${why}`,
          fix,
        );
  } catch (error) {
    return fail(
      "pooler",
      `${where}: a prepared statement could not be run: ${errorWords(error, wording)}`,
      fix,
    );
  }
}

const TABLE_FACTS = `select
  to_regnamespace('facetdb') is not null as schema_present,
  to_regclass('facetdb.jobs') is not null as jobs_present,
  to_regclass(format('%I.%I', $1::text, $2::text)) is not null as table_present`;

const TRIGGER_FACTS = `select t.tgenabled::text as enabled,
  coalesce((select string_agg(a.attname::text, ',' order by a.attname)
              from pg_catalog.pg_attribute a
             where a.attrelid = t.tgrelid and a.attnum = any(t.tgattr)), '') as columns
  from pg_catalog.pg_trigger t
 where t.tgrelid = to_regclass(format('%I.%I', $1::text, $2::text))
   and t.tgname = $3 and not t.tgisinternal`;

const COLUMNS_OF = `select a.attname::text as name
  from pg_catalog.pg_attribute a
 where a.attrelid = to_regclass(format('%I.%I', $1::text, $2::text))
   and a.attnum > 0 and not a.attisdropped`;

/** A relation's comment, read through the catalog by name: any login may read it. */
const SIDE_MARK_OF = `select obj_description(c.oid, 'pg_class') as mark
  from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
 where n.nspname = $1 and c.relname = $2`;

/** Whether a relation of that name is there, read through the catalog: any login may read it. */
const RELATION_PRESENT = `select 1 from pg_catalog.pg_class c
  join pg_catalog.pg_namespace n on n.oid = c.relnamespace
 where n.nspname = $1 and c.relname = $2`;

const REINSTALL = "run facetdb migrate: it prints the SQL first and installs what is missing";

/**
 * What the catalog says of the source, as plain sentences in two sets (each empty when it is whole):
 * `gone`, what means changes are no longer queued, and `behind`, what migrate brings forward to the
 * config. `table` is false when the table itself is gone, and nothing of the install was read.
 */
type CatalogFacts = {
  readonly gone: readonly string[];
  readonly behind: readonly string[];
  readonly table: boolean;
  /** Whether the trigger is there, so the install's words may say what it watches. */
  readonly trigger: boolean;
  /** The fix when migrate would refuse what `behind` names (a side table not this table's). */
  readonly fix?: string | undefined;
};

async function catalogFacts(query: SqlQuery, target: EngineTarget): Promise<CatalogFacts> {
  const schema = target.schema ?? "public";
  const { table } = target;
  const label = `${schema}.${table}`;
  const facts = (await query(TABLE_FACTS, [schema, table]))[0];
  const gone: string[] = [];
  const behind: string[] = [];
  if (facts?.["schema_present"] !== true) {
    gone.push("the facetdb schema does not exist");
  } else if (facts["jobs_present"] !== true) {
    gone.push("the jobs table facetdb.jobs does not exist");
  }
  if (facts?.["table_present"] !== true) {
    gone.push(`the table ${label} does not exist`);
    return { gone, behind, table: false, trigger: false };
  }
  const trigger = triggerName({ table });
  const found = (await query(TRIGGER_FACTS, [schema, table, trigger]))[0];
  if (found === undefined) {
    gone.push(`${label} has no trigger ${trigger}, so changes are not queued`);
  } else {
    if (found["enabled"] === "D") {
      gone.push(`the trigger ${trigger} on ${label} is disabled`);
    }
    const expected = [...target.questionSet.read].sort().join(",");
    const watched = String(found["columns"]);
    if (watched !== expected) {
      behind.push(
        `the trigger on ${label} watches ${watched === "" ? "no columns" : watched}, not the columns the questions read (${expected})`,
      );
    }
  }
  const [answerSchema, answerTable] =
    target.storage === "side-table" ? [SIDE_TABLE_SCHEMA, sideTableName(table)] : [schema, table];
  const present = new Set(
    (await query(COLUMNS_OF, [answerSchema, answerTable])).map((row) => String(row["name"])),
  );
  const absent = installOwnedColumns(target.questionSet).filter((name) => !present.has(name));
  if (absent.length > 0) {
    behind.push(`${answerSchema}.${answerTable} lacks the answer columns ${absent.join(", ")}`);
  }
  // Side-table mode: the side table is this table's only when its mark names it; one from before
  // that holds a foreign key to the table and is never "in place".
  const sideRows =
    target.storage === "side-table" && present.size > 0
      ? await query(SIDE_MARK_OF, [answerSchema, answerTable])
      : [];
  let fix: string | undefined;
  if (sideRows.length > 0) {
    const raw = sideRows[0]?.["mark"];
    const mark = typeof raw === "string" ? raw : null;
    const problem = sideMarkProblem(mark, { schema, table }, `${answerSchema}.${answerTable}`);
    if (problem !== undefined) {
      behind.push(problem);
      // migrate refuses such a side table: the fix is the refusal's own sentence, never "migrate".
      const named = sideMarkNames(mark);
      const namedExists =
        named !== undefined &&
        (await query(RELATION_PRESENT, [named.schema, named.table])).length > 0;
      fix = sideMarkFix(mark, namedExists);
    }
  }
  return { gone, behind, table: true, trigger: found !== undefined, fix };
}

/**
 * The `capture` and `install` checks, from one reading of the catalog on one connection. A catalog
 * the worker login cannot read (a right on the facetdb schema revoked, say) fails `capture`: the
 * worker cannot reach its queue either; then, as for a table that is gone, `install` is skipped,
 * with nothing of it read.
 */
async function installChecks(
  connect: SqlConnect,
  target: EngineTarget,
  wording: Wording,
): Promise<readonly [capture: DoctorCheck, install: DoctorCheck]> {
  const said = (problems: readonly string[]) =>
    problems.map((problem) => `${target.source}: ${problem}`).join("; ");
  let facts: CatalogFacts;
  try {
    facts = await withConnection(connect, wording.url, (query) => catalogFacts(query, target));
  } catch (error) {
    const unread = `the catalog could not be read as ${WORKER_ROLE}: ${errorWords(error, wording)}`;
    return [
      fail("capture", said([unread]), REINSTALL),
      skip("install", `not checked: the catalog could not be read as ${WORKER_ROLE}`),
    ];
  }
  const capture =
    facts.gone.length === 0
      ? ok("capture", "facetdb schema, jobs table and trigger are in place, the trigger enabled")
      : fail("capture", said(facts.gone), REINSTALL);
  if (!facts.table) {
    return [capture, skip("install", "not checked: the table does not exist")];
  }
  const install =
    facts.behind.length === 0
      ? ok(
          "install",
          facts.trigger
            ? "answer columns are in place, and the trigger watches the columns the questions read"
            : "answer columns are in place",
        )
      : fail("install", said(facts.behind), facts.fix ?? REINSTALL);
  return [capture, install];
}

const DATABASE_URL_FIX =
  "set DATABASE_URL to the connection string of the database FacetDB keeps its store in";

function ageOf(milliseconds: number): string {
  const seconds = Math.max(0, Math.round(milliseconds / 1000));
  if (seconds < 120) {
    return `${seconds} ${seconds === 1 ? "second" : "seconds"}`;
  }
  const minutes = Math.round(seconds / 60);
  return minutes < 120 ? `${minutes} minutes` : `${Math.round(minutes / 60)} hours`;
}

/**
 * The worker has reported within the last two minutes. Its heartbeat is in the FacetDB store
 * (`DATABASE_URL`): read here only when the store is this source's database; otherwise the CLI's
 * store door checks it.
 */
async function heartbeatCheck(
  connect: SqlConnect,
  target: EngineTarget,
  url: string,
  deps: DoctorDeps,
  pgHost: string | undefined,
  seconds: number,
): Promise<DoctorCheck> {
  if (!deps.storeShared) {
    return {
      name: "worker",
      status: "skip",
      detail: "not checked here: the worker's heartbeat is in the FacetDB store, another database",
    };
  }
  const insecure = urlProblem(url, "DATABASE_URL", deps.allowInsecure, pgHost);
  if (insecure !== undefined) {
    return fail("worker", insecure.problem, insecure.fix);
  }
  let last: number | undefined;
  try {
    // One plain select: opening the store would create its schema, which a check never does.
    const rows = await withConnection(connect, url, (query) =>
      query("select at::text as at from facetdb.heartbeats where project = $1", [
        target.project.id,
      ]),
    );
    const at = rows[0]?.["at"];
    last = at === undefined ? undefined : Number(at);
  } catch (error) {
    const message = errorWords(error, { url, seconds, hide: deps.hide });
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
    return fail("worker", `the store could not be read: ${message}`, DATABASE_URL_FIX);
  }
  if (last === undefined) {
    return fail(
      "worker",
      "the worker has never sent a heartbeat for this project",
      "start it with facetdb worker, and leave it running",
    );
  }
  const age = deps.clock.now() - last;
  return age >= HEARTBEAT_LOSS_MS
    ? fail(
        "worker",
        `the last heartbeat was ${ageOf(age)} ago, and a worker counts as down after 2 minutes`,
        "start the worker with facetdb worker, or restart it, and read its log for why it stopped",
      )
    : ok("worker", `the last heartbeat was ${ageOf(age)} ago`);
}

/**
 * Every check of the source in order, never throwing: what goes wrong inside one is its failure. A
 * check an earlier failure left nothing to look at is skipped, as the CLI skips it today. Each
 * check goes to `deps.onCheck` as it ends, so a run that gives up on a slow catalog keeps the
 * checks that answered; every connection opens within `deps.connectTimeoutSeconds`. `workerLogin`
 * is the login the database check expects: `facetdb_worker`, or the engine's suffixed one
 * (`roleSuffix`, tests only), as its install and `run` name it.
 */
export async function doctorChecks(
  connect: SqlConnect,
  pgHost: string | undefined,
  target: EngineTarget,
  url: string,
  deps: DoctorDeps,
  workerLogin: string = WORKER_ROLE,
): Promise<readonly DoctorCheck[]> {
  const seconds = deps.connectTimeoutSeconds ?? DOCTOR_CONNECT_TIMEOUT_S;
  const timed: SqlConnect = (to, options) =>
    connect(to, { ...options, connectTimeoutSeconds: seconds });
  const checks: DoctorCheck[] = [];
  const report = (check: DoctorCheck) => {
    checks.push(check);
    deps.onCheck?.(check);
  };
  const database = await databaseCheck(timed, target, url, deps, pgHost, seconds, workerLogin);
  report(database.check);
  if (database.warning !== undefined) {
    report({ name: "distance", status: "warn", detail: database.warning });
  }
  const reached = database.check.status === "ok";
  const skipped = (name: DoctorCheckName): DoctorCheck =>
    skip(name, "not checked: the database check did not pass");
  const wording: Wording = { url, seconds, hide: deps.hide };
  report(reached ? await poolerCheck(timed, target, wording) : skipped("pooler"));
  const [capture, install] = reached
    ? await installChecks(timed, target, wording)
    : [skipped("capture"), skipped("install")];
  report(capture);
  report(install);
  // The store is this database, whose server just let a connection time out: asked again, it would
  // hold a socket open for another wait after the CLI's step gave up.
  report(
    database.check.silent === true && deps.storeShared
      ? fail(
          "worker",
          `the store is in the same database: ${serverDidNotAnswer(url, seconds)}`,
          "check the host and port in DATABASE_URL, and that the database accepts connections from this machine (a firewall or an allow-list)",
        )
      : await heartbeatCheck(timed, target, url, deps, pgHost, seconds),
  );
  return checks;
}
