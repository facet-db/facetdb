import {
  type Clock,
  driverWords,
  type EnginePlan,
  type EngineTarget,
  type PlanStatement,
  type Refusal,
  type RunOptions,
  type RunResult,
} from "@facetdb/core";
import { isRestart, RESTART_BACKOFF_MS, RESTART_RETRIES } from "../connector/index.ts";
import type { PollingClient, PollingConnect, PollingQuery, SqlDialect } from "../dialect/index.ts";
import { labelOf, purposeWords, readTable, tableOf } from "../install/index.ts";
import { anotherProject, REFUSED_FIX } from "./plans.ts";
import { adminUrlRefusal, plainMessage } from "./urls.ts";

/**
 * `run`: the plan's statements against the admin URL, in order and as printed, in one transaction
 * where the dialect's DDL is transactional. Elsewhere a stopped run keeps what ran, and a fresh
 * plan made after the stop, from the table as it is then, completes it (the same plan run again
 * would add a column the stopped run already added). The one statement that is not its printed text
 * is the `secret` one: a comment in the plan, run as the dialect's statement with what it derives
 * from the password bound, so neither the password nor anything made of it is in a plan, a script
 * or a result. A run stopped by the database's error names the statement's purpose in plain words
 * before the driver's, which are cut to their fixed words as doctor's are.
 *
 * The run reads the table's mark again ("the engine checks again, inside the run, what the plan
 * read before it"): right after the plan's lock statement, as the trigger engine checks right after
 * its claim, so another install of the table has either committed its mark (and stops this run) or
 * waits for this one; before anything where the dialect locks nothing, and, where it groups DDL
 * instead (`SqlDialect.atomic`), again right after the claim that opens its install (the statement
 * the plan flags `claim`). A dialect's group runs inside the client's own transaction, so the
 * driver rolls a failure back and no connection is left in an aborted transaction, and a group the
 * server restarted runs again whole (`restartable`); no other statement is run twice. An empty plan
 * that asks for the source's name back (a log-only purge) reads the table too: an install made
 * since it was planned makes the log live again, and the store's purge must not follow.
 */

/** What a run says when it reaches the plan's `secret` statement without a password. */
const NO_PASSWORD: Refusal = {
  code: "worker-password",
  message: "this plan sets the worker login's password, and the run was given none",
  fix: "set the source's connection string to the worker login with its password",
};

/**
 * What a run says when the worker login its plan creates exists by the login's statement: it was
 * made after the plan was read, and this run's password must not replace its own, nor the plan's
 * note "creates it" be true of it. The trigger engine's code; a run without a transaction keeps
 * what ran before, which the next migrate finds in place.
 */
function loginMadeMeanwhile(login: string, transactional: boolean): Refusal {
  return {
    code: "worker-login-created",
    message: `the worker login ${login} was created after this plan was read; its password was left as it is${transactional ? ", and nothing was changed" : ""}`,
    fix: "run facetdb migrate again: it keeps that login's password and finishes the install",
  };
}

/** Thrown inside the run to stop it, and roll it back where it can, with a refusal. */
class Stop extends Error {
  readonly refusal: Refusal;

  constructor(refusal: Refusal) {
    super(refusal.message);
    this.name = "Stop";
    this.refusal = refusal;
  }
}

/**
 * A dialect's group, run again when the server restarted its transaction (SQLSTATE 40001,
 * CockroachDB's "restart transaction"), after the connector's backoff (25, 50, 100 ms by `clock`),
 * up to `RESTART_RETRIES` times; the count is the group's own. A 40001 means the server rolled the
 * transaction back, at a statement or at its commit, and the driver rolled back after it (were that
 * rollback to fail, its own error would arrive instead): nothing of the attempt was committed, and
 * the next one runs the whole group from its first statement in a fresh transaction. Any other
 * error is the run's, an ambiguous commit's above all (CockroachDB's 40003 "result is ambiguous",
 * or a connection lost during the commit), since such a group may have committed.
 */
async function restartable(clock: Clock, group: () => Promise<unknown>): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await group();
      return;
    } catch (error) {
      if (!isRestart(error) || attempt >= RESTART_RETRIES) {
        throw error;
      }
      await clock.sleep(RESTART_BACKOFF_MS * 2 ** attempt);
    }
  }
}

/** Stops the run when another project marked the table: the plan was read before it did. */
async function checkMark(dialect: SqlDialect, query: PollingQuery, target: EngineTarget) {
  const found = await readTable(dialect, query, target);
  if (found?.project !== undefined && found.project !== target.project.id) {
    throw new Stop({
      code: "another-project",
      message: anotherProject(labelOf(found.table), found.project),
      fix: REFUSED_FIX,
    });
  }
}

/**
 * A log-only purge's run: the table must still have no install of FacetDB's, or the decision log
 * the store's purge deletes next would be a live source's (the trigger engine's re-check, the same
 * words).
 */
async function checkStillGone(
  dialect: SqlDialect,
  connect: PollingConnect,
  target: EngineTarget,
  url: string,
): Promise<RunResult> {
  const client = connect(url);
  try {
    const found = await readTable(dialect, client.query, target);
    return found === undefined || found.owned.length === 0
      ? { ran: [], removed: [], notes: [] }
      : {
          ran: [],
          stopped: {
            at: 0,
            refusal: {
              code: "uninstall-refused",
              message: `the decision log of source "${target.source}" is live again: ${labelOf(found.table)} is now installed for its project; nothing was changed`,
              fix: REFUSED_FIX,
            },
          },
          removed: [],
          notes: [],
        };
  } finally {
    await client.close();
  }
}

export async function runPlan(
  dialect: SqlDialect,
  connect: PollingConnect,
  target: EngineTarget,
  plan: EnginePlan,
  url: string,
  options: RunOptions,
): Promise<RunResult> {
  const insecure = adminUrlRefusal(dialect, url, options.allowInsecure);
  if (insecure !== undefined) {
    return { ran: [], stopped: { at: 0, refusal: insecure }, removed: [], notes: [] };
  }
  if (plan.statements.length === 0) {
    return plan.confirm?.kind === "source"
      ? checkStillGone(dialect, connect, target, url)
      : { ran: [], removed: [], notes: plan.notes };
  }
  const { workerPassword } = options;
  const secrets: unknown[] = [url, workerPassword];
  const done: PlanStatement[] = [];
  const lock = dialect.lock?.(tableOf(dialect, target));
  const locks = lock !== undefined && plan.statements.some((statement) => statement.text === lock);
  let at = 0;
  // The statement being sent, until it is done: a failure then is that statement's, named by
  // its purpose; one of the run's own reads around it is not.
  let running: PlanStatement | undefined;
  let client: PollingClient | undefined;
  const work = async (query: PollingQuery): Promise<void> => {
    if (!locks) {
      await checkMark(dialect, query, target);
    }
    for (const [index, statement] of plan.statements.entries()) {
      at = index;
      running = statement;
      // Where nothing locks the table (CockroachDB), the install's first statement claims it: the
      // mark is read again right after the claim, and after a claim that failed (another run added
      // facetdb_state_hash first), so the loser stops with the refusal.
      const claim = statement.claim === true;
      try {
        if (statement.secret === true) {
          const login = dialect.login;
          if (workerPassword === undefined || login === undefined) {
            throw new Stop(NO_PASSWORD);
          }
          // The plan saw no login: one made since keeps its password, and the run stops.
          if (await login.exists(query)) {
            throw new Stop(loginMadeMeanwhile(login.name, plan.transactional));
          }
          const secret = login.secret(workerPassword);
          secrets.push(...secret.params);
          await query(secret.text, secret.params);
        } else {
          const inner = dialect.atomic?.inner(statement.text);
          const grouping = client;
          await (inner === undefined || grouping === undefined
            ? query(statement.text)
            : restartable(options.clock, () => grouping.transaction((grouped) => grouped(inner))));
        }
      } catch (error) {
        if (claim && !(error instanceof Stop)) {
          await checkMark(dialect, query, target);
        }
        throw error;
      }
      done.push(statement);
      running = undefined;
      if ((locks && statement.text === lock) || claim) {
        // The table is this run's until it commits: a mark read now is one another run committed.
        await checkMark(dialect, query, target);
      }
    }
  };
  try {
    client = connect(url);
    await (plan.transactional ? client.transaction(work) : work(client.query));
    return { ran: plan.statements, removed: plan.removes, notes: plan.notes };
  } catch (error) {
    // A transaction rolls back whole; without one, what ran before the stop stays. Nothing links
    // an object to a statement, so a stopped run reports none removed.
    if (error instanceof Stop) {
      return {
        ran: plan.transactional ? [] : done,
        stopped: { at, refusal: error.refusal },
        removed: [],
        notes: [],
      };
    }
    // The driver's words with every secret blanked, cut to their fixed words, after the statement's
    // purpose in plain words when one failed.
    const words = driverWords(plainMessage(error, secrets));
    return {
      ran: plan.transactional ? [] : done,
      stopped: {
        at,
        error: running === undefined ? words : `${purposeWords(running.purpose)} failed: ${words}`,
      },
      removed: [],
      notes: [],
    };
  } finally {
    await client?.close();
  }
}
