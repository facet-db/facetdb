import {
  type DatabaseEngine,
  EngineRefusal,
  type EngineTarget,
  type PlanResult,
} from "@facetdb/core";
import {
  createSqliteConnector,
  LIBSQL_POLL_MS,
  type Repeat,
  SQLITE_CAPABILITIES,
  sharedClients,
} from "../connector/index.ts";
import { logOnlyPurge } from "../engine/index.ts";
import {
  planInstall,
  planPrune,
  planUninstall,
  readInstalled,
  render,
  runThrough,
  type SqliteQuery,
  withLocks,
} from "../install/index.ts";
import { type LibsqlConfig, type OpenLibsql, openLibsql, REQUEST_TIMEOUT_MS } from "./client.ts";
import { LIBSQL_DOCTOR_CHECKS, libsqlDoctor } from "./doctor.ts";
import { forServer } from "./plan.ts";
import {
  connectionOf,
  type Environment,
  isRefusal,
  type LibsqlConnection,
  labelOf,
} from "./server.ts";

/**
 * The libSQL engine: Turso and sqld through @libsql/client, with SQLite's SQL and triggers and its
 * connector, unchanged. The CLI picks it for `libsql:` URLs and for `https:` and `http:` ones with
 * `turso.io` or `libsql` in the host (cli/engines.ts).
 *
 * - Every call reads the URL and the auth token first (`connectionOf`, libsql/server.ts) and refuses
 *   before it connects; the token comes from the environment it is made with, never the config.
 * - The plans are SQLite's, read through the client, with the journal mode left out (the server
 * owns
 *   it, libsql/plan.ts); `run` is the same order through the client, inside `begin immediate`. The
 *   install and prune plans say what they lock: the database's writes, named by its
 *   host, for the statements the run sends, each a round trip.
 * - Doctor's client gives a request 10 seconds, every other client 30.
 * - One worker, as on SQLite: the lock is the SQLite connector's, a row of
 *   `facetdb_table_owners` taken in a transaction by the first poll and by every claim that takes a
 *   job, which on a server holds for workers on other machines too while their clocks agree (the
 *   lock and the lease compare each worker's own time); `multipleWorkers` is false, so
 *   `facetdb worker` runs one.
 * - An idle worker polls every 5 seconds (`LIBSQL_POLL_MS`), every connection this engine
 *   opens being a server: each poll after the first, and each claim that finds nothing waiting, is
 *   one read outside any transaction, so it never holds the server's write lock against the
 *   application, and the only row it writes is its lock's, once every 30 seconds by the heartbeat.
 *   On Turso that is about 86,400 billed row writes a month per idle worker, where a write
 *   transaction every second was about 2.6 million.
 * - One client per URL for the connectors of one process (`sharedClients`), so their statements
 *   take turns in the process, not on the server's write lock.
 * - `--purge`: the store is Postgres, never this database, as on a SQLite file.
 */

/** How the CLI names this engine (`DatabaseEngine.name`). */
export const LIBSQL_ENGINE_NAME = "libsql";

export type LibsqlEngineOptions = {
  /** Where the auth token is read: `process.env` in the CLI's composition root, a test's record. */
  readonly env: Environment;
  /** Opens a server's client; @libsql/client over HTTP by default, a test passes its own. */
  readonly open?: OpenLibsql;
  /** Beats each connector's lock heartbeat; real timers by default, a test's fake clock otherwise. */
  readonly repeat?: Repeat;
};

/** What the worker, migrate and the plans open a server with: 30 seconds a request. */
function configOf(connection: LibsqlConnection): LibsqlConfig {
  return {
    url: connection.server.url,
    ...(connection.token === undefined ? {} : { authToken: connection.token.value }),
    requestTimeoutMs: REQUEST_TIMEOUT_MS,
  };
}

export function createLibsqlEngine(options: LibsqlEngineOptions): DatabaseEngine {
  const { env } = options;
  const open = options.open ?? openLibsql;
  /** What each connector key opens: a server's URL and the token read for it. */
  const configs = new Map<string, LibsqlConfig>();
  /** One client per key for the connectors of this engine; the last to close closes it. */
  const share = sharedClients(
    (key) => {
      const config = configs.get(key);
      if (config === undefined) {
        throw new Error("a libSQL connector opened before its server was read");
      }
      return open(config);
    },
    (key) => key,
  );

  /**
   * Plans through a client of its own, closed whatever happens. A plan migrate runs (`step`) lists
   * what it locks: the database's writes, for as many statements as the run sends, the server named
   * by its host only.
   */
  async function planning(
    target: EngineTarget,
    url: string,
    allowInsecure: boolean,
    plan: (query: SqliteQuery, where: string) => Promise<PlanResult>,
    step?: "install" | "prune",
  ): Promise<PlanResult> {
    const connection = connectionOf(target, url, env, allowInsecure);
    if (isRefusal(connection)) {
      return { ok: false, refusal: connection };
    }
    const client = open(configOf(connection));
    const query: SqliteQuery = (sql, params) => client.all(sql, params);
    const where = labelOf(connection.server);
    try {
      const result = forServer(await plan(query, where));
      return step === undefined ? result : await withLocks(result, step, where, query, true);
    } finally {
      await client.close();
    }
  }

  return {
    name: LIBSQL_ENGINE_NAME,
    schemes: ["libsql", "https", "http"],
    capabilities: SQLITE_CAPABILITIES,
    checks: LIBSQL_DOCTOR_CHECKS,
    // As SQLite: no schema but `main`, said only where the config does.
    label: (target) =>
      target.schema === undefined ? target.table : `${target.schema}.${target.table}`,

    planInstall: (target, url, installOptions) =>
      planning(
        target,
        url,
        installOptions.allowInsecure,
        (query) => planInstall(target, query),
        "install",
      ),

    planUninstall: (target, url, uninstallOptions) =>
      planning(target, url, uninstallOptions.allowInsecure, async (query, where) => {
        if (uninstallOptions.purge) {
          const installed = await readInstalled(query, target.table);
          if ("reason" in installed) {
            return { ok: true, plan: logOnlyPurge(target, installed.reason, where) };
          }
        }
        return planUninstall(target, query, {
          alsoUninstalling: uninstallOptions.alsoUninstalling,
        });
      }),

    planPrune: (target, url, deps) =>
      planning(target, url, deps.allowInsecure, (query) => planPrune(target, query), "prune"),

    render,

    async run(target, plan, url, runOptions) {
      const connection = connectionOf(target, url, env, runOptions.allowInsecure);
      if (isRefusal(connection)) {
        return { ran: [], stopped: { at: 0, refusal: connection }, removed: [], notes: [] };
      }
      const client = open(configOf(connection));
      try {
        return await runThrough(target, plan, client, labelOf(connection.server));
      } finally {
        await client.close();
      }
    },

    checkUrl: (target, url, deps) => {
      const connection = connectionOf(target, url, env, deps.allowInsecure);
      return isRefusal(connection) ? connection : undefined;
    },

    async open(target, url, openOptions) {
      const connection = connectionOf(target, url, env, openOptions.allowInsecure);
      if (isRefusal(connection)) {
        throw new EngineRefusal(connection);
      }
      // The key names the URL and the token's variable, never the token: it is the connector's
      // `path`, which its words would fall back on without the label.
      const key = `${connection.server.url} ${connection.token?.variable ?? "(no token)"}`;
      configs.set(key, configOf(connection));
      return createSqliteConnector(target, key, {
        clock: openOptions.clock,
        open: share,
        label: labelOf(connection.server),
        pollMs: LIBSQL_POLL_MS,
        // A lock it could not renew, as a line of the opener's log.
        warn: openOptions.warn,
        ...(options.repeat === undefined ? {} : { repeat: options.repeat }),
        ...(openOptions.workerId === undefined ? {} : { workerId: openOptions.workerId }),
      });
    },

    doctor: (target, url, deps) => libsqlDoctor(target, url, deps, env, open),
  };
}
