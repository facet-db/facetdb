import type {
  EngineObject,
  EnginePlan,
  EngineTarget,
  FixCode,
  PlanStatement,
  Refusal,
  RunOptions,
  RunResult,
} from "@facetdb/core";
import {
  anotherProjectOwner,
  installRefusal,
  loginLock,
  PASSWORD_STATEMENT,
  pruneRefusal,
  ranNote,
  scramVerifier,
  sourceTableLock,
  uninstallRefusal,
} from "../install/index.ts";
import {
  SIDE_TABLE_SCHEMA,
  sideTableName,
  sideTableNowait,
  sideViewName,
  sideViewNowait,
} from "../scan/index.ts";
import {
  LOCK_TIMEOUT,
  quoteLiteral,
  type SqlClient,
  type SqlConnect,
  type SqlQuery,
  type SqlRow,
} from "../sql/index.ts";
import { REFUSED_FIX } from "./plans.ts";
import { adminUrlRefusal, plainMessage } from "./urls.ts";

/**
 * `run`: the plan's statements against the admin URL, in order and as printed, in one transaction
 * as `migrate`, `uninstall` and `prune` run theirs. The one statement that is not its printed text
 * is the `secret` one: a comment in the plan, run as `PASSWORD_STATEMENT` with a fresh SCRAM
 * verifier of the password given, so neither the password nor a verifier is in a plan, a script or
 * a result. A stop is the script's own refusal when it raised one (in its words, under the code the
 * CLI prints for it today), the database's error otherwise, with no secret in it.
 */

/** What a run says when it reaches the plan's `secret` statement without a password. */
const NO_PASSWORD: Refusal = {
  code: "worker-password",
  message: "this plan sets the worker login's password, and the run was given none",
  fix: "set the source's connection string to the worker login with its password",
};

/**
 * What a run says when the worker login it was planned to create exists by its `secret` statement:
 * another project's migrate created it between this plan and its run, and setting this password
 * would lock that project's worker out (an existing login keeps its password).
 */
function loginCreatedMeanwhile(login: string): Refusal {
  return {
    code: "worker-login-created",
    message: `the worker login ${login} was created meanwhile, by another project's migrate; its password was left as it is and nothing was changed`,
    fix: "run facetdb migrate again, which keeps it",
  };
}

/**
 * The worker login's row, read inside the run's transaction at its `secret` statement. The name is
 * `workerRole`'s (lower-case letters, digits and `_` only), written as a literal: the statement
 * carries no parameter, so nothing but the password statement ever binds one.
 */
const roleExists = (login: string) =>
  `select 1 from pg_catalog.pg_roles where rolname = ${quoteLiteral(login)}`;

/**
 * SQLSTATE `lock_not_available`: a wait passed the script's `lock_timeout`, or a `nowait` lock
 * found its table held.
 */
const LOCK_NOT_AVAILABLE = "55P03";

const UNITS: Readonly<Record<string, string>> = { ms: "millisecond", s: "second", min: "minute" };

/**
 * The script's `lock_timeout` in words (`10s`: "10 seconds"), from the one constant the scripts pin
 * (`LOCK_TIMEOUT`), so the words never say another wait than the one the script has.
 */
function lockWait(limit: string = LOCK_TIMEOUT): string {
  const [, amount, unit] = /^(\d+)(ms|s|min)$/.exec(limit) ?? [];
  const word = unit === undefined ? undefined : UNITS[unit];
  return amount === undefined || word === undefined
    ? limit
    : `${amount} ${word}${amount === "1" ? "" : "s"}`;
}

/**
 * The refusal of a run that waited past its `lock_timeout` on the login's lock (`loginLock`, its
 * third statement): another first install on the server is creating the worker login right now,
 * and holds the lock until it commits.
 */
function loginLockTimeout(
  error: unknown,
  statement: PlanStatement | undefined,
  login: string,
): Refusal | undefined {
  if (sqlState(error) !== LOCK_NOT_AVAILABLE || statement?.text !== loginLock(login)) {
    return undefined;
  }
  return {
    code: "worker-login-busy",
    message: `another project's migrate is creating the worker login ${login} at this moment, and this run waited ${lockWait()} for it; nothing was changed (the transaction rolled back after its two set local lines)`,
    fix: "run facetdb migrate again once that migrate has finished: it then finds the login and keeps its password",
  };
}

/**
 * The pauses between the attempts of a side-table install whose side table or view was in use: five
 * attempts in all, about three seconds of pauses. What holds the side table is almost always short:
 * the FacetDB worker's write of one record (it writes the side table and then reads the customer's
 * table, so a write that starts while migrate waits at the table lock holds the side table and
 * queues behind migrate), a query on the view in flight, or an autovacuum of the side table. Each
 * attempt is a fresh transaction, so the customer's table is released during the pause and the
 * application and the worker run on; doubling pauses let a burst of the worker's writes pass
 * without keeping the operator waiting long.
 */
export const SIDE_LOCK_PAUSES_MS: readonly number[] = [200, 400, 800, 1_600];

/**
 * The longest an attempt's lock on the customer's table may take to get for a refused attempt to
 * be tried again. A table whose lock is slow to get has long transactions on it: each further
 * attempt would queue the application's writes behind migrate again, for up to the script's lock
 * timeout each time, and the refusal's fix already says what to do. So migrate stops after that
 * attempt, saying how many it made.
 */
export const SIDE_LOCK_RETRY_TABLE_WAIT_MAX_MS = 1_000;

/** The side table's or the view's `nowait` lock (`sideTableLocks`), which never waits. */
type NowaitLock = { readonly kind: "side table" | "view"; readonly name: string };

/** The `nowait` lock a statement of a side-table install takes, when it is one of the two. */
function nowaitLock(
  statement: PlanStatement | undefined,
  target: EngineTarget,
): NowaitLock | undefined {
  if (statement === undefined || target.storage !== "side-table") {
    return undefined;
  }
  const locks: readonly (NowaitLock & { readonly lock: string })[] = [
    {
      kind: "side table",
      lock: sideTableNowait(target),
      name: `${SIDE_TABLE_SCHEMA}.${sideTableName(target.table)}`,
    },
    {
      kind: "view",
      lock: sideViewNowait(target),
      name: `${target.schema ?? "public"}.${sideViewName(target.table)}`,
    },
  ];
  return locks.find(({ lock }) => statement.text.includes(lock));
}

/**
 * The refusal of an install that found a table busy, known by the statement that stopped, never by
 * the server's words: its first lock on the customer's table, which waits up to the script's
 * `lock_timeout` behind a transaction that holds the table open; or, in side-table mode, the side
 * table's or the view's lock, which never waits while the customer's table is held
 * (`sideTableLocks`), refused on each of the `attempts` it made. Each names the table and what to
 * do; every transaction rolled back whole. The code is Oracle's for a busy table (`table-busy`). A
 * timeout on any other statement (another FacetDB command holding a row of the store's or a
 * function this one replaces) keeps the database's words.
 */
function tableBusy(
  error: unknown,
  statement: PlanStatement | undefined,
  target: EngineTarget,
  attempts: number,
): Refusal | undefined {
  if (sqlState(error) !== LOCK_NOT_AVAILABLE || statement === undefined) {
    return undefined;
  }
  const table = `${target.schema ?? "public"}.${target.table}`;
  if (statement.text === sourceTableLock(target)) {
    return {
      code: "table-busy",
      message: `${table} is held by another transaction, most likely your application's, and migrate waited ${lockWait()} for it; nothing was changed`,
      fix: "let that transaction finish, or find it in pg_stat_activity, then run facetdb migrate again",
    };
  }
  const held = nowaitLock(statement, target);
  if (held === undefined) {
    return undefined;
  }
  const tried = attempts === 1 ? "once" : `${attempts} times`;
  return {
    code: "table-busy",
    message: `${held.name} is in use by another transaction, and migrate does not wait for it while it holds ${table}; it tried ${tried}; nothing was changed`,
    // The side table: the worker writes it all the time, an autovacuum now and then. The view:
    // only queries on it hold it (the worker never reads it).
    fix:
      held.kind === "side table"
        ? "stop the FacetDB worker for this table, then run facetdb migrate again; if nothing of FacetDB is running, find the transaction in pg_stat_activity (an autovacuum of the side table also holds it)"
        : `run facetdb migrate again when fewer queries read ${held.name}, or find the one holding it in pg_stat_activity`,
  };
}

/** Thrown inside the run's transaction to stop it, and roll it back, with a refusal. */
class Stop extends Error {
  readonly refusal: Refusal;

  constructor(refusal: Refusal) {
    super(refusal.message);
    this.name = "Stop";
    this.refusal = refusal;
  }
}

/** The SQLSTATE of a plpgsql `raise exception` with no code of its own. */
const RAISED = "P0001";

/** How the scripts' own `raise`s begin their messages. */
const FACETDB = "FacetDB: ";

/** The server's error code, read off the driver's error (a boundary). */
function sqlState(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }
  return typeof error.code === "string" ? error.code : undefined;
}

/**
 * The refusal a script raised, read by its SQLSTATE and its own words, never by a guess at text:
 * the install's owner check right after the claim (another project claimed the table since the
 * plan was read), the install's and the prune's grant checks, an uninstall's re-checks and a lost
 * race (an uninstall's plan is the one that asks for a name back).
 */
function scriptRefusal(
  error: unknown,
  target: EngineTarget,
  plan: EnginePlan,
): Refusal | undefined {
  const refusal = (code: FixCode, message: string): Refusal => ({
    code,
    message,
    fix: REFUSED_FIX,
  });
  if (error instanceof Error && sqlState(error) === RAISED && error.message.startsWith(FACETDB)) {
    const message = error.message.slice(FACETDB.length);
    const table = `${target.schema ?? "public"}.${target.table}`;
    if (anotherProjectOwner(table, message) !== undefined) {
      return refusal("another-project", message);
    }
  }
  const install = installRefusal(error);
  if (install !== undefined) {
    return refusal("migrate-refused", install);
  }
  const prune = pruneRefusal(error);
  if (prune !== undefined) {
    return refusal("prune-refused", prune);
  }
  const uninstall = plan.confirm === undefined ? undefined : uninstallRefusal(error);
  return uninstall === undefined ? undefined : refusal("uninstall-refused", uninstall);
}

const flag = (rows: readonly SqlRow[]) => rows[0]?.["gone"] === true;

/** The worker's usage of a schema, by the schema's own rights (a role's usage through PUBLIC is not FacetDB's). */
const USAGE_GONE = `select not exists (
  select 1 from pg_catalog.pg_namespace n
  cross join lateral pg_catalog.aclexplode(n.nspacl) a
  where n.nspname = $1 and a.privilege_type = 'USAGE'
    and a.grantee = (select r.oid from pg_catalog.pg_roles r where r.rolname = $2)) as gone`;

const RELATION_GONE = "select to_regclass($1) is null as gone";

/** Whether a run-scoped object of the plan is gone now, read in the run's own transaction. */
async function gone(query: SqlQuery, object: EngineObject): Promise<boolean> {
  switch (object.kind) {
    case "function":
      // The enqueue functions are named bare (they take no argument), the store's by signature.
      return flag(
        await query("select to_regprocedure($1) is null as gone", [
          object.name.includes("(") ? object.name : `${object.name}()`,
        ]),
      );
    case "schema":
      return flag(await query("select to_regnamespace($1) is null as gone", [object.name]));
    case "grant":
      return flag(await query(USAGE_GONE, [object.of, object.name]));
    case "marker": {
      const tableGone = flag(await query(RELATION_GONE, [object.name]));
      if (tableGone || object.of === undefined) {
        return tableGone;
      }
      // The project's entry (the one marker an `of` names) goes with its row. Its table is this
      // module's constant: a name from a plan, which may have been read back, never becomes SQL.
      return (
        (await query("select 1 from facetdb.projects where id = $1", [object.of])).length === 0
      );
    }
    default:
      // A table: the queue, the marks, the store's shared tables, the log's.
      return flag(await query(RELATION_GONE, [object.name]));
  }
}

/**
 * What this run removed: its table's own objects, and each run-scoped object of the plan that is
 * gone now (the plan names only what was there when it was read). The last run of a multi-table
 * uninstall finds every one gone; an earlier one reports those it took itself (an enqueue function
 * no trigger called any more), so no object goes unreported.
 */
async function removedByRun(
  query: SqlQuery,
  removes: readonly EngineObject[],
): Promise<readonly EngineObject[]> {
  const removed: EngineObject[] = [];
  for (const object of removes) {
    if (object.scope === "source" || (await gone(query, object))) {
      removed.push(object);
    }
  }
  return removed;
}

export async function runPlan(
  connect: SqlConnect,
  pgHost: string | undefined,
  /** The worker login the plan's role block names (`workerRole` of the engine's suffix). */
  workerLogin: string,
  target: EngineTarget,
  plan: EnginePlan,
  url: string,
  options: RunOptions,
): Promise<RunResult> {
  const insecure = adminUrlRefusal(url, options.allowInsecure, pgHost);
  if (insecure !== undefined) {
    return { ran: [], stopped: { at: 0, refusal: insecure }, removed: [], notes: [] };
  }
  if (plan.statements.length === 0) {
    return { ran: [], removed: [], notes: plan.notes.map(ranNote) };
  }
  // A side-table install whose side table or view was in use runs again, whole, in a fresh
  // transaction after a pause (`SIDE_LOCK_PAUSES_MS`): the refused attempt rolled back, so it left
  // nothing behind and the customer's table was released. Only a transactional plan, and only a
  // stop at one of those two `nowait` locks: never at the customer's table lock, whose wait already
  // ran its course, and never on any other error. Nor after an attempt whose lock on the customer's
  // table was slow to get (`SIDE_LOCK_RETRY_TABLE_WAIT_MAX_MS`).
  const retries =
    plan.transactional &&
    plan.statements.some((statement) => nowaitLock(statement, target) !== undefined);
  const attempts = retries ? SIDE_LOCK_PAUSES_MS.length + 1 : 1;
  for (let attempt = 1; ; attempt += 1) {
    const { result, busy } = await attemptPlan(
      connect,
      workerLogin,
      target,
      plan,
      url,
      options,
      attempt,
      retries,
    );
    const pause = SIDE_LOCK_PAUSES_MS[attempt - 1];
    if (
      busy === undefined ||
      busy.tableWaitMs > SIDE_LOCK_RETRY_TABLE_WAIT_MAX_MS ||
      attempt >= attempts ||
      pause === undefined
    ) {
      return result;
    }
    options.note?.(
      `${busy.name} is in use by another transaction; trying again (${attempt + 1} of ${attempts})`,
    );
    await options.clock.sleep(pause);
  }
}

/**
 * One attempt at the plan, in one transaction when the plan is transactional; `busy` names the
 * side table or the view when the attempt stopped at its `nowait` lock, with how long the
 * attempt's lock on the customer's table took to get (the injected clock around that statement).
 */
async function attemptPlan(
  connect: SqlConnect,
  workerLogin: string,
  target: EngineTarget,
  plan: EnginePlan,
  url: string,
  options: RunOptions,
  attempt: number,
  /** Whether the plan may be tried again: only then is the table lock timed (the clock read). */
  timed: boolean,
): Promise<{
  readonly result: RunResult;
  readonly busy?: NowaitLock & { readonly tableWaitMs: number };
}> {
  const { workerPassword } = options;
  const verifiers: string[] = [];
  const done: PlanStatement[] = [];
  const tableLock = timed ? sourceTableLock(target) : undefined;
  let tableWaitMs = 0;
  let at = 0;
  let client: SqlClient | undefined;
  const work = async (query: SqlQuery): Promise<readonly EngineObject[]> => {
    for (const [index, statement] of plan.statements.entries()) {
      at = index;
      if (statement.secret === true) {
        if (workerPassword === undefined) {
          throw new Stop(NO_PASSWORD);
        }
        // A plan holds a `secret` statement only when the login was absent as it was planned
        // (planInstall). Read again here, in the run's transaction: a login that exists now was
        // made by someone else since, and the role block would reset its password. The script took
        // the login's lock as its third statement, right after its two `set local` lines
        // (`loginLock`), and every script that may create the login takes it too, so none can
        // create it between this read and the role block.
        if ((await query(roleExists(workerLogin))).length > 0) {
          throw new Stop(loginCreatedMeanwhile(workerLogin));
        }
        const verifier = scramVerifier(workerPassword);
        verifiers.push(verifier);
        await query(PASSWORD_STATEMENT, [verifier]);
      } else if (statement.text === tableLock) {
        const asked = options.clock.now();
        await query(statement.text);
        tableWaitMs = options.clock.now() - asked;
      } else {
        await query(statement.text);
      }
      done.push(statement);
    }
    // Every statement ran: a failure from here (the reading below, or the commit) is after the
    // last one, at the statement count, never blamed on the last statement.
    at = plan.statements.length;
    return removedByRun(query, plan.removes);
  };
  try {
    client = connect(url);
    const { query } = client;
    const removed = plan.transactional ? await client.transaction(work) : await work(query);
    return { result: { ran: plan.statements, removed, notes: plan.notes.map(ranNote) } };
  } catch (error) {
    // A transaction rolls back whole; without one, what ran before the stop stays. Nothing links
    // an object to a statement, so a stopped run reports none removed.
    const ran = plan.transactional ? [] : done;
    const statement = plan.statements[at];
    const refusal =
      error instanceof Stop
        ? error.refusal
        : (loginLockTimeout(error, statement, workerLogin) ??
          tableBusy(error, statement, target, attempt) ??
          scriptRefusal(error, target, plan));
    const busy = sqlState(error) === LOCK_NOT_AVAILABLE ? nowaitLock(statement, target) : undefined;
    return {
      result: {
        ran,
        stopped:
          refusal === undefined
            ? { at, error: plainMessage(error, [url, workerPassword, ...verifiers]) }
            : { at, refusal },
        removed: [],
        notes: [],
      },
      ...(busy === undefined ? {} : { busy: { ...busy, tableWaitMs } }),
    };
  } finally {
    await client?.close();
  }
}
