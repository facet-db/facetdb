import {
  type Clock,
  type DoctorCheck,
  type DoctorCheckName,
  type DoctorDeps,
  driverWords,
  type EngineTarget,
} from "@facetdb/core";
import type {
  LoginRule,
  PollingConnect,
  PollingQuery,
  PoolerRule,
  SqlDialect,
} from "../dialect/index.ts";
import {
  driftedColumns,
  labelOf,
  ownedColumnNames,
  type PollingTable,
  readTable,
} from "../install/index.ts";
import {
  hourlyScan,
  keyProblem,
  pollingWords,
  refusedPasswordFix,
  typeDriftParts,
  unreadColumn,
} from "./plans.ts";
import { probePooler } from "./pooler.ts";
import { databaseLabel, plainMessage, subjectOf, urlProblem } from "./urls.ts";

/** doctor's hide of every secret it knows (`DoctorDeps.hide`). */
type Hide = DoctorDeps["hide"];

/** A driver's error as a check says it: the URL and every secret hidden, cut to its fixed words. */
function said(error: unknown, url: string, hide: Hide): string {
  return driverWords(plainMessage(error, [url]), hide);
}

/**
 * `facetdb doctor`'s checks of a polling source, under the names and in the words of the Postgres
 * trigger engine's where the two check the same thing: the connection, the login and the round trip
 * (with the distance as a warning of its own), the pooler where the dialect's driver prepares
 * statements, and the install in the catalog, which says the source polls ("polls every 10 seconds
 * by updated_at; no trigger", or "reads whole every hour") and, on a polling line of its own, warns
 * when the table has no column to poll by and the config did not choose the hourly scan
 * (`lastChanged: false`), or fails, a line per refusal, when the column the config's `lastChanged`
 * names cannot be polled by or a state field cannot be read; where the dialect grants a table
 * whole, a `grants` line reads whether the worker may read and update. The worker's heartbeat is in
 * the store, which the CLI's store door checks. Nothing is changed.
 */

/** A check `doctor --dry-run` lists, and what it looks at. */
type ListedCheck = { readonly name: DoctorCheckName; readonly looksAt: string };

/** The checks, in order, and what each looks at: what `doctor --dry-run` lists. */
export function doctorChecksOf(dialect: SqlDialect): readonly ListedCheck[] {
  return [
    {
      name: "database",
      looksAt:
        "connects to each table source with its own connection string, checks the login, and times three round trips",
    },
    ...(dialect.pooler === undefined
      ? []
      : [
          {
            name: "pooler",
            looksAt:
              "holds two connections open at once and runs a prepared statement on each, to find a transaction-mode pooler",
          } satisfies ListedCheck,
        ]),
    {
      name: "install",
      looksAt:
        "reads the catalog for the answer columns, facetdb_state_hash, the project's mark and the column FacetDB polls by",
    },
    ...(dialect.login?.wholeTable === undefined
      ? []
      : [
          {
            name: "grants",
            looksAt: `reads whether the worker login may read and update the table, which ${dialect.name} grants whole`,
          } satisfies ListedCheck,
        ]),
    { name: "worker", looksAt: "reads the worker's last heartbeat from the FacetDB store" },
  ];
}

const ok = (name: DoctorCheckName, detail: string): DoctorCheck => ({ name, status: "ok", detail });
const fail = (name: DoctorCheckName, detail: string, fix: string): DoctorCheck => ({
  name,
  status: "fail",
  detail,
  fix,
});

/** How many round trips measure the link; the median of them is what doctor reports. */
const ROUND_TRIPS = 3;

/** Above this many milliseconds a round trip is a warning: the 1 second target assumes a near database. */
const FAR_MS = 100;

/** The middle of three numbers, so a single slow or fast trip does not decide. */
function median(a: number, b: number, c: number): number {
  return Math.max(Math.min(a, b), Math.min(Math.max(a, b), c));
}

/** Times three round trips with the given clock and returns the median, in ms. */
async function roundTripMs(clock: Clock, query: PollingQuery, ping: string): Promise<number> {
  const taken: number[] = [];
  for (let trip = 0; trip < ROUND_TRIPS; trip += 1) {
    const started = clock.now();
    await query(ping);
    taken.push(clock.now() - started);
  }
  const [first = 0, second = 0, third = 0] = taken;
  return Math.round(median(first, second, third));
}

/** Opens a connection, runs `work` and closes it, whatever happens. */
async function withConnection<T>(
  connect: PollingConnect,
  url: string,
  work: (query: PollingQuery) => Promise<T>,
): Promise<T> {
  const client = connect(url);
  try {
    return await work(client.query);
  } finally {
    await client.close();
  }
}

/** The database check, and the distance worth a warning line of its own. */
async function databaseCheck(
  dialect: SqlDialect,
  connect: PollingConnect,
  target: EngineTarget,
  url: string,
  deps: DoctorDeps,
): Promise<{ readonly check: DoctorCheck; readonly warning?: string }> {
  const subject = subjectOf(target);
  const refused = urlProblem(dialect, url, subject, deps.allowInsecure);
  if (refused !== undefined) {
    return { check: fail("database", `"${target.source}": ${refused.problem}`, refused.fix) };
  }
  const { login } = dialect;
  try {
    const { name, milliseconds } = await withConnection(connect, url, async (query) => ({
      name: login === undefined ? undefined : String((await query(login.whoami))[0]?.["name"]),
      milliseconds: await roundTripMs(deps.clock, query, dialect.ping),
    }));
    if (login !== undefined && name !== login.name) {
      return {
        check: fail(
          "database",
          `"${target.source}" logs in as ${name} on ${databaseLabel(url)}, not as the worker login ${login.name}`,
          `set ${subject} to ${login.urlShape}; facetdb migrate creates that login with the password in it, and it is the only login the worker needs`,
        ),
      };
    }
    return {
      check: ok(
        "database",
        `${login === undefined ? "connected" : `logged in as ${login.name}`}: ${target.source} on ${databaseLabel(url)} (round trip ${milliseconds} ms)`,
      ),
      ...(milliseconds > FAR_MS
        ? {
            warning: `the database answers in ${milliseconds} ms; run the worker in the same region for fast answers`,
          }
        : {}),
    };
  } catch (error) {
    // Read on the raw error, before its words are cut: the worker login's password refused.
    const refused = login !== undefined && workerLogin(url, login) && login.refusedPassword(error);
    return {
      check: {
        ...fail(
          "database",
          `"${target.source}" cannot connect to ${databaseLabel(url)}: ${said(error, url, deps.hide)}`,
          refused
            ? refusedPasswordFix(login, target)
            : `check the host, port, user and password in ${subject}, and that the database accepts connections from this machine (a firewall or an allow-list)`,
        ),
        unreachable: true,
      },
    };
  }
}

/**
 * Whether a connection string logs in as the worker login, compared without case: Oracle keeps an
 * unquoted `facetdb_worker` as `FACETDB_WORKER`.
 */
function workerLogin(url: string, login: LoginRule): boolean {
  try {
    return decodeURIComponent(new URL(url).username).toLowerCase() === login.name.toLowerCase();
  } catch {
    return false;
  }
}

async function poolerCheck(
  pooler: PoolerRule,
  connect: PollingConnect,
  target: EngineTarget,
  url: string,
  hide: Hide,
): Promise<DoctorCheck> {
  const where = `"${target.source}" on ${databaseLabel(url)}`;
  const fix = `use the session pooler (port 5432) or a direct connection in ${subjectOf(target)}; the worker prepares each statement once per connection`;
  try {
    // The one probe of every pooler check: two connections of one each, held at once and kept out
    // of a pool the composition root shares by URL.
    const why = await probePooler(pooler, () => connect(url, { max: 1, lend: false }), url);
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
      `${where}: a prepared statement could not be run: ${said(error, url, hide)}`,
      fix,
    );
  }
}

const REINSTALL = "run facetdb migrate: it prints the SQL first and installs what is missing";

/**
 * The install check, and the polling lines: a warning of the hourly scan when the table has no
 * column to poll by and the config did not choose the scan, or a failure for each refusal found,
 * all on the first run: the column the config's `lastChanged` names that cannot be polled by, then
 * the state fields that cannot be read as text, each with its fix. A column of FacetDB's of another
 * type fails the install check, with its own fix, since migrate refuses it. The table as read, for
 * the grants line.
 */
async function installCheck(
  dialect: SqlDialect,
  connect: PollingConnect,
  target: EngineTarget,
  url: string,
  hide: Hide,
): Promise<{
  readonly check: DoctorCheck;
  readonly polling: readonly DoctorCheck[];
  readonly found?: PollingTable;
}> {
  let problems: string[];
  let polls = "";
  let polling: readonly DoctorCheck[] = [];
  let fix = REINSTALL;
  let table: PollingTable | undefined;
  try {
    const found = await withConnection(connect, url, (query) => readTable(dialect, query, target));
    if (found === undefined) {
      problems = [
        `the table ${labelOf({ schema: target.schema ?? dialect.defaultSchema, name: target.table })} does not exist`,
      ];
    } else {
      table = found;
      const label = labelOf(found.table);
      const unread = unreadColumn(found);
      const owned = new Set(found.owned);
      const absent = ownedColumnNames(target.questionSet).filter((name) => !owned.has(name));
      const drifted = driftedColumns(dialect, target.questionSet, found.facts.columns);
      const drift = drifted.length === 0 ? undefined : typeDriftParts(label, drifted);
      // Migrate refuses a column of another type, so its fix replaces "run facetdb migrate".
      fix = drift?.fix ?? REINSTALL;
      problems = [
        ...(found.facts.triggers.length === 0
          ? []
          : [
              `${label} is watched by FacetDB's trigger (${found.facts.triggers.join(", ")}) as well, a trigger install's`,
            ]),
        ...(target.key === undefined && found.key === undefined
          ? [keyProblem(label, found.facts.key)]
          : []),
        ...(absent.length === 0 ? [] : [`${label} lacks the answer columns ${absent.join(", ")}`]),
        ...(drift === undefined ? [] : [drift.problem]),
        ...(found.installed && found.project === undefined
          ? [
              `${label} carries no project mark yet (a polling install from before FacetDB marked one)`,
            ]
          : []),
        ...(found.project !== undefined && found.project !== target.project.id
          ? [`${label} is marked as project ${found.project}'s, not ${target.project.id}'s`]
          : []),
        // A column the application added after the install: the worker cannot read it until
        // migrate grants it, and `open` refuses it in the same words.
        ...(unread === undefined ? [] : [unread.message]),
      ];
      // A column the config's lastChanged names that cannot be polled by, and the state fields no
      // poll can read, each fail on a polling line of its own, in the words migrate and the worker
      // refuse them with: the install is not what is wrong.
      const refusals = [found.lastChangedRefusal, found.stateRefusal].filter(
        (refusal) => refusal !== undefined,
      );
      polls = refusals.length === 0 ? `; ${pollingWords(label, found.lastChanged)}` : "";
      const scan = hourlyScan(label, found.lastChanged);
      polling =
        refusals.length > 0
          ? refusals.map(
              (refusal): DoctorCheck => ({
                name: "polling",
                status: "fail",
                detail: refusal.message,
                fix: refusal.fix,
              }),
            )
          : scan === undefined
            ? []
            : [{ name: "polling", status: "warn", detail: scan.detail, fix: scan.fix }];
    }
  } catch (error) {
    const login = dialect.login?.name;
    problems = [
      `the catalog could not be read${login === undefined ? "" : ` as ${login}`}: ${said(error, url, hide)}`,
    ];
  }
  return {
    check:
      problems.length === 0
        ? ok("install", `the answer columns and facetdb_state_hash are in place${polls}`)
        : fail(
            "install",
            problems.map((problem) => `${target.source}: ${problem}`).join("; "),
            fix,
          ),
    polling,
    ...(table === undefined ? {} : { found: table }),
  };
}

/**
 * Where the dialect grants a table whole (`LoginRule.wholeTable`: CockroachDB), the worker login's
 * rights on the table as the database decides them, read under the worker's own connection: ok only
 * when it may both select and update, said as the install plan's note says it (read and update
 * every column, while FacetDB reads only what the grants were drawn for, `workerColumns` in
 * plans.ts, and writes only its own); a failure naming what it lacks, which migrate grants again
 * (its plan always holds the grants). Asked whenever the catalog showed the table, the install
 * check passed or not; skipped when there is no table to ask of.
 */
async function grantsCheck(
  dialect: SqlDialect,
  connect: PollingConnect,
  rule: { readonly name: string; readonly rights: string },
  found: PollingTable | undefined,
  target: EngineTarget,
  url: string,
  hide: Hide,
): Promise<DoctorCheck> {
  if (found === undefined) {
    return { name: "grants", status: "skip", detail: "not checked: the table could not be read" };
  }
  const label = labelOf(found.table);
  const fix = `run facetdb migrate: it grants ${rule.name} its read and update of ${label} again`;
  let rights: { readonly select: boolean; readonly update: boolean };
  try {
    const [row] = await withConnection(connect, url, (query) =>
      query(rule.rights, [found.table.schema, found.table.name]),
    );
    // The database's answer, a boundary: anything but true is a right not held.
    rights = { select: row?.["can_select"] === true, update: row?.["can_update"] === true };
  } catch (error) {
    return fail(
      "grants",
      `${target.source}: the rights of ${rule.name} on ${label} could not be read: ${said(error, url, hide)}`,
      fix,
    );
  }
  if (!rights.select || !rights.update) {
    const lacks = rights.select ? "update" : rights.update ? "read" : "read or update";
    const so = rights.select
      ? "so the worker cannot write its answers"
      : rights.update
        ? "so the worker cannot poll it"
        : "so the worker can neither poll it nor write its answers";
    return fail("grants", `${rule.name} may not ${lacks} ${label}, ${so}`, fix);
  }
  const polled = found.lastChanged.column === undefined ? "" : ", the column it polls by";
  return ok(
    "grants",
    `${rule.name} may read and update every column of ${label}, as ${dialect.name} grants a table whole; FacetDB reads only the key, the state fields${polled} and its own columns, and writes only its own`,
  );
}

/**
 * Every check of the source in order, never throwing: what goes wrong inside one is its failure.
 * A check an earlier failure left nothing to look at is skipped.
 */
export async function doctorChecks(
  dialect: SqlDialect,
  connect: PollingConnect,
  target: EngineTarget,
  url: string,
  deps: DoctorDeps,
): Promise<readonly DoctorCheck[]> {
  const database = await databaseCheck(dialect, connect, target, url, deps);
  const reached = database.check.status === "ok";
  const skipped = (name: DoctorCheckName): DoctorCheck => ({
    name,
    status: "skip",
    detail: "not checked: the database check did not pass",
  });
  const install = reached
    ? await installCheck(dialect, connect, target, url, deps.hide)
    : undefined;
  const login = dialect.login;
  const wholeTable = login?.wholeTable;
  const grants =
    login === undefined || wholeTable === undefined
      ? undefined
      : install === undefined
        ? skipped("grants")
        : await grantsCheck(
            dialect,
            connect,
            { name: login.name, rights: wholeTable.rights },
            install.found,
            target,
            url,
            deps.hide,
          );
  return [
    database.check,
    ...(database.warning === undefined
      ? []
      : [{ name: "distance", status: "warn", detail: database.warning } satisfies DoctorCheck]),
    ...(dialect.pooler === undefined
      ? []
      : [
          reached
            ? await poolerCheck(dialect.pooler, connect, target, url, deps.hide)
            : skipped("pooler"),
        ]),
    install === undefined ? skipped("install") : install.check,
    ...(install?.polling ?? []),
    ...(grants === undefined ? [] : [grants]),
    {
      name: "worker",
      status: "skip",
      detail:
        "not checked here: the worker's heartbeat is in the FacetDB store, which the store's checks read",
    },
  ];
}
