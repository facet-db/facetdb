import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  type DatabaseEngine,
  type EnginePlan,
  EngineRefusal,
  type EngineTarget,
  type PlanResult,
} from "@facetdb/core";
import {
  createSqliteConnector,
  type OpenSqlite,
  openNodeSqlite,
  type Repeat,
  SQLITE_CAPABILITIES,
  sharedClients,
} from "../connector/index.ts";
import {
  BUSY_TIMEOUT_MS,
  planInstall,
  planPrune,
  planUninstall,
  readInstalled,
  render,
  run,
  type SqliteQuery,
  sqliteQuery,
  withLocks,
} from "../install/index.ts";
import { DOCTOR_CHECKS, doctorChecks } from "./doctor.ts";
import { pathRefusal, sqlitePath } from "./path.ts";

/**
 * The SQLite engine: `facetdb worker` opens the file itself through node:sqlite, in WAL mode, one
 * worker, polling every second (a libSQL server: 5 seconds), answers inline. Its plans are the
 * install's, read through a read-only handle (a writable one would create a missing file while
 * planning), and its run is the install's, on the file. The CLI picks it for `sqlite:` and `file:`
 * connection strings and bare paths ending in `.db`, `.sqlite` or `.sqlite3` (cli/engines.ts).
 *
 * The install and prune plans say what they lock (install/locks.ts): the file's writes, until the
 * script commits, and each table a prune rewrites with its rows.
 *
 * SQLite has no users: the file's path and its permissions are the credential, nothing travels over
 * a network, and `checkUrl` refuses only a string that names no file.
 *
 * `--purge`: the store is never the source's database (it is Postgres), so a plan holds no `store`
 * statement and the CLI's store door deletes the log after the engine's run. When the table no
 * longer carries FacetDB's install (an earlier uninstall left the log), `uninstall --purge` plans
 * the log-only purge Postgres plans: no statement on the file, the source's name typed back, and the
 * store door's part alone.
 *
 * One process opens one handle per file, shared by the connectors of every table of it the engine
 * opens: two handles of one process on one file would wait on each other's write lock, inside one
 * thread, and node:sqlite waits synchronously.
 */

/** How the CLI names this engine (`DatabaseEngine.name`). */
export const ENGINE_NAME = "sqlite";

export type SqliteEngineOptions = {
  /** Opens a file for the runtime connector; node:sqlite by default, a test passes its own. */
  readonly open?: OpenSqlite;
  /** Beats each connector's lock heartbeat; real timers by default, a test's fake clock otherwise. */
  readonly repeat?: Repeat;
};

/** The refusal of a file that is not there: FacetDB never creates one (`run` says the same). */
function noFile(path: string): PlanResult {
  return {
    ok: false,
    refusal: {
      code: "no-file",
      message: `${path} does not exist; FacetDB opens an existing SQLite file and never creates one, so nothing was planned`,
      fix: "check the file's path in the source's connection string, then run the command again",
    },
  };
}

/**
 * Plans through a read-only handle on the file, closed whatever happens. The callback is handed the
 * file's path as the given string names it, which is no secret.
 */
async function planning(
  target: EngineTarget,
  url: string,
  plan: (query: SqliteQuery, path: string) => Promise<PlanResult>,
): Promise<PlanResult> {
  const path = sqlitePath(url);
  if (path === undefined) {
    return { ok: false, refusal: pathRefusal(target) };
  }
  if (!existsSync(path)) {
    return noFile(path);
  }
  const db = new DatabaseSync(path, { readOnly: true, timeout: BUSY_TIMEOUT_MS });
  try {
    return await plan(sqliteQuery(db), path);
  } finally {
    db.close();
  }
}

/**
 * `uninstall --purge` of a table FacetDB is no longer installed on: the store's part alone. `where`
 * names the database in the note: the SQLite file, or a libSQL server's database.
 */
export function logOnlyPurge(
  target: EngineTarget,
  reason: string,
  where = "the SQLite file",
): EnginePlan {
  return {
    statements: [],
    transactional: true,
    removes: [],
    keeps: [],
    notes: [
      `${reason.replace(/\.$/, "")}: nothing is removed from ${where}, and only the decision log of source ${target.source} in the FacetDB store is deleted.`,
    ],
    confirm: { kind: "source", name: target.source },
  };
}

export function createSqliteEngine(options: SqliteEngineOptions = {}): DatabaseEngine {
  /** The file's shared client, by absolute path: the last connector that closes it closes the handle. */
  const share = sharedClients(options.open ?? openNodeSqlite, (path) => resolve(path));

  return {
    name: ENGINE_NAME,
    schemes: ["sqlite", "file"],
    capabilities: SQLITE_CAPABILITIES,
    checks: DOCTOR_CHECKS,
    // The file is the database: a table has no schema but `main`, said only where the config does.
    label: (target) =>
      target.schema === undefined ? target.table : `${target.schema}.${target.table}`,

    // What migrate runs says what it locks: the file's writes, until the script commits.
    planInstall: (target, url) =>
      planning(target, url, async (query, path) =>
        withLocks(await planInstall(target, query), "install", `the file ${path}`, query, false),
      ),

    planUninstall: (target, url, uninstallOptions) =>
      planning(target, url, async (query) => {
        if (uninstallOptions.purge) {
          const installed = await readInstalled(query, target.table);
          if ("reason" in installed) {
            return { ok: true, plan: logOnlyPurge(target, installed.reason) };
          }
        }
        return planUninstall(target, query, {
          alsoUninstalling: uninstallOptions.alsoUninstalling,
        });
      }),

    planPrune: (target, url) =>
      planning(target, url, async (query, path) =>
        withLocks(await planPrune(target, query), "prune", `the file ${path}`, query, false),
      ),

    render,

    async run(target, plan, url) {
      const path = sqlitePath(url);
      if (path === undefined) {
        return {
          ran: [],
          stopped: { at: 0, refusal: pathRefusal(target) },
          removed: [],
          notes: [],
        };
      }
      return run(target, plan, path);
    },

    checkUrl: (target, url) => (sqlitePath(url) === undefined ? pathRefusal(target) : undefined),

    async open(target, url, openOptions) {
      const path = sqlitePath(url);
      if (path === undefined) {
        throw new EngineRefusal(pathRefusal(target));
      }
      // A file polls every second (`POLL_MS`, the connector's own default): a read of a local file
      // is neither a request nor billed, where a libSQL server's poll is both.
      return createSqliteConnector(target, path, {
        clock: openOptions.clock,
        open: share,
        // A lock it could not renew, as a line of the opener's log.
        warn: openOptions.warn,
        ...(options.repeat === undefined ? {} : { repeat: options.repeat }),
        ...(openOptions.workerId === undefined ? {} : { workerId: openOptions.workerId }),
      });
    },

    async doctor(target, url, deps) {
      const path = sqlitePath(url);
      if (path === undefined) {
        const refusal = pathRefusal(target);
        return [
          { name: "file", status: "fail", detail: refusal.message, fix: refusal.fix },
          ...DOCTOR_CHECKS.slice(1).map(({ name }) => ({
            name,
            status: "skip" as const,
            detail: "the file could not be checked",
          })),
        ];
      }
      return doctorChecks(target, path, deps);
    },
  };
}

/**
 * The engine over node:sqlite, for tools and tests. The CLI's composition root makes its own with
 * `createSqliteEngine()`, so the handles it shares live and die with that process's registration.
 */
export const sqliteEngine: DatabaseEngine = createSqliteEngine();
