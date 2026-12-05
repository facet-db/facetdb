import { randomUUID } from "node:crypto";
import {
  type Clock,
  type CursorStore,
  type DatabaseEngine,
  driverWords,
  type EnginePlan,
  EngineRefusal,
  type EngineTarget,
  type FixCode,
  type OpenConnector,
  type PlanResult,
  type Refusal,
} from "@facetdb/core";
import {
  createPollingConnector,
  POLLING_CAPABILITIES,
  type PollingLeases,
  pollingLeaseRun,
  queuedMarkRun,
} from "../connector/index.ts";
import type { PollingConnect, PollingQuery, SqlDialect } from "../dialect/index.ts";
import {
  driftedColumns,
  labelOf,
  type PollingTable,
  readTable,
  tableOf,
} from "../install/index.ts";
import { doctorChecks, doctorChecksOf } from "./doctor.ts";
import {
  anotherProject,
  installPlan,
  keyProblem,
  lastChangedRefused,
  logOnlyPlan,
  missingTable,
  prunePlan,
  refusedPlan,
  triggerInstall,
  typeDrift,
  uninstallPlan,
  unreadColumn,
} from "./plans.ts";
import { runPlan } from "./run.ts";
import { adminUrlRefusal, plainMessage, subjectOf, workerUrlRefusal } from "./urls.ts";

/**
 * The polling engine: a `DatabaseEngine` for any SQL database through its dialect, and for a
 * Postgres host that forbids triggers (`connector: "polling"`). It plans the answer and status
 * columns, `facetdb_state_hash`, the table's project mark, and the worker login with its grants
 * where the dialect has logins; no trigger and no jobs table. Its plans hold `source` statements
 * only, whatever `storeShared` says: the store is always a Postgres and this engine is every SQL
 * database's, so the CLI's store door runs the store's part for a polling source. `open` hands out
 * the polling connector, with the column it polls by found in the catalog: the one the source's
 * `lastChanged` names, none for `lastChanged: false`, else the first fitting name. Install, prune,
 * `open` and doctor read that one decision, so migrate and the worker agree.
 */

/** The store's cursors for a connector, and how to let go of what was opened for them. */
export type OpenedCursors = {
  readonly cursors: CursorStore;
  /** The store's polling leases, one row of the same cursors per source. */
  readonly leases: PollingLeases;
  close(): Promise<void>;
};

/** Opens the store's cursors, under the same `--allow-insecure` the source was opened with. */
export type OpenCursors = (options: { readonly allowInsecure: boolean }) => Promise<OpenedCursors>;

/**
 * What the engine is made with. No `warn`: the hourly-scan warning goes to the `warn` of whoever
 * opens a connector (`OpenOptions`), a line of that caller's log.
 */
export type PollingEngineOptions = {
  /**
   * The store's cursors, where a connector's `enqueue` leaves its source's queued mark and a
   * running worker's `watch` reads it each poll, and where the source's lease is kept: a required
   * key, so every caller decides. The composition root passes them; undefined (tools and tests that
   * follow no backfill and run one worker), the connectors read and save no mark and take no lease.
   * Opened only once a connector's `watch`, `claim` or `enqueue` first needs them, closed with the
   * connector; a failed open is tried again at the next need, never kept.
   */
  readonly cursors: OpenCursors | undefined;
};

/**
 * A failure of the store met opening, reading or saving the queued mark, or taking or letting go of
 * the polling lease, in words that name the store. It carries no `code` and no `cause`: the worker
 * reads a loop's failure by its code as the source's own (53300 as the source's database out of
 * connections, 42501 as a right of the worker login taken away), and these are the store's. The
 * driver's words come cut as the engine's other outside words are (`driverWords`; the store holds
 * no customer row, only FacetDB's own token), and the worker hides them again as it hides every
 * outside word.
 */
export class StoreMarkError extends Error {
  override readonly name = "StoreMarkError";
}

/** The driver's words of a store failure, cut to its fixed words: never its raw message. */
function storeWords(error: unknown): string {
  return driverWords(plainMessage(error, []));
}

/**
 * The store's cursors opened on first use and closed with the connector that asked for them. A
 * failed open is forgotten, so a store down for a moment fails one poll (the worker stops the
 * source alone and tries it again), never every later one; after `close`, nothing opens. Whatever
 * the store throws reaches the connector as a `StoreMarkError`.
 */
export function lazyCursors(open: OpenCursors, allowInsecure: boolean): OpenedCursors {
  let opened: Promise<OpenedCursors> | undefined;
  let closed = false;
  const ready = async (purpose: string): Promise<OpenedCursors> => {
    if (closed) {
      throw new StoreMarkError(
        "the store's cursors were let go of with their connector, which is closed",
      );
    }
    if (opened === undefined) {
      const pending = open({ allowInsecure });
      opened = pending;
      pending.catch(() => {
        if (opened === pending) {
          opened = undefined;
        }
      });
    }
    try {
      return await opened;
    } catch (error) {
      throw new StoreMarkError(`the store could not be opened to ${purpose}: ${storeWords(error)}`);
    }
  };
  const mark = "read or save the backfill mark";
  const lease = "take or let go of the polling lease";
  return {
    cursors: {
      async load(run) {
        const { cursors } = await ready(mark);
        try {
          return await cursors.load(run);
        } catch (error) {
          throw new StoreMarkError(
            `the store did not answer a read of the backfill mark: ${storeWords(error)}`,
          );
        }
      },
      async save(run, progress) {
        const { cursors } = await ready(mark);
        try {
          await cursors.save(run, progress);
        } catch (error) {
          throw new StoreMarkError(
            `the store did not save the backfill mark: ${storeWords(error)}`,
          );
        }
      },
    },
    leases: {
      async take(run, holder, worker, ms) {
        const { leases } = await ready(lease);
        try {
          return await leases.take(run, holder, worker, ms);
        } catch (error) {
          throw new StoreMarkError(
            `the store did not answer a take of the polling lease: ${storeWords(error)}`,
          );
        }
      },
      async release(run, holder) {
        const { leases } = await ready(lease);
        try {
          await leases.release(run, holder);
        } catch (error) {
          throw new StoreMarkError(
            `the store did not let go of the polling lease: ${storeWords(error)}`,
          );
        }
      },
    },
    async close() {
      closed = true;
      const store = await opened?.catch(() => undefined);
      opened = undefined;
      await store?.close();
    },
  };
}

/**
 * The monotonic half of the opener's clock, which the polling lease counts its time on beside the
 * wall clock. A clock without one cannot keep a lease safely through a wall-clock step: the
 * connector is refused, never opened to count on the wall clock alone.
 */
function monotonicOf(clock: Clock): () => number {
  if (clock.monotonic === undefined) {
    throw new Error(
      "the polling lease needs the opener's clock to read monotonic time (Clock.monotonic), and this clock has none",
    );
  }
  const read = clock.monotonic.bind(clock);
  return () => read();
}

/** A plan with nothing to do: a prune of a source not installed yet. */
function nothing(dialect: SqlDialect): EnginePlan {
  return {
    statements: [],
    transactional: dialect.transactionalDdl,
    removes: [],
    keeps: [],
    notes: [],
  };
}

/** The polling connector keeps the answers in the table's own columns (`sideTable: false`). */
function sideTableRefusal(target: EngineTarget): Refusal | undefined {
  return target.storage === "side-table"
    ? {
        code: "polling-side-table",
        message: `the source "${target.source}" asks for side-table mode, and the polling connector keeps the answers in the table's own columns`,
        fix: 'use storage: "inline" for a source watched by polling, or watch it with the trigger (without connector: "polling")',
      }
    : undefined;
}

export function pollingEngine(
  dialect: SqlDialect,
  connect: PollingConnect,
  options: PollingEngineOptions,
): DatabaseEngine {
  /** Plans with the admin URL: opened for the call, closed whatever happens, kept nowhere. */
  async function withAdmin<T>(url: string, work: (query: PollingQuery) => Promise<T>): Promise<T> {
    const client = connect(url);
    try {
      return await work(client.query);
    } finally {
      await client.close();
    }
  }

  /** The worker login as the plan sees it: its rule, and whether it exists already. */
  async function loginOf(query: PollingQuery) {
    const rule = dialect.login;
    return rule === undefined ? undefined : { rule, exists: await rule.exists(query) };
  }

  /** Why a plan cannot touch the table: a trigger install's, or another project's. */
  function claimed(
    found: PollingTable,
    target: EngineTarget,
    code: FixCode,
  ): PlanResult | undefined {
    const label = labelOf(found.table);
    if (found.facts.triggers.length > 0) {
      return refusedPlan(code, triggerInstall(label, found.facts.triggers));
    }
    return found.project !== undefined && found.project !== target.project.id
      ? refusedPlan(code, anotherProject(label, found.project))
      : undefined;
  }

  return {
    name: "polling",
    schemes: dialect.schemes,
    capabilities: POLLING_CAPABILITIES,
    checks: doctorChecksOf(dialect),
    // In the dialect's default schema (`public`), or bare where it has none (Oracle).
    label: (target) => labelOf(tableOf(dialect, target)),

    async planInstall(target, url, installOptions) {
      const refused =
        adminUrlRefusal(dialect, url, installOptions.allowInsecure) ?? sideTableRefusal(target);
      if (refused !== undefined) {
        return { ok: false, refusal: refused };
      }
      return withAdmin(url, async (query) => {
        const found = await readTable(dialect, query, target);
        if (found === undefined) {
          return refusedPlan(
            "migrate-refused",
            missingTable(labelOf(tableOf(dialect, target)), "install"),
          );
        }
        const label = labelOf(found.table);
        const key = target.key ?? found.key;
        if (key === undefined) {
          return refusedPlan("migrate-refused", `${keyProblem(label, found.facts.key)}.`);
        }
        if (found.collisions.length > 0) {
          return refusedPlan(
            "migrate-refused",
            `${label} already has ${found.collisions.map((name) => `"${name}"`).join(", ")}, which FacetDB did not create; rename the question or the column.`,
          );
        }
        const taken = claimed(found, target, "migrate-refused");
        if (taken !== undefined) {
          return taken;
        }
        // `add column if not exists` keeps a column of FacetDB's whatever its type: one of another
        // type is refused, never adopted beside the new ones.
        const drifted = driftedColumns(dialect, target.questionSet, found.facts.columns);
        if (drifted.length > 0) {
          return refusedPlan("migrate-refused", typeDrift(label, drifted));
        }
        // The column the config names is checked before anything is planned: a poll by a column
        // that is not there would fail at the worker's first read, and one by a column that is not
        // a time, or may be NULL, would miss changes without a word.
        const unfit = lastChangedRefused(found);
        if (unfit !== undefined) {
          return unfit;
        }
        // A state field no poll can read (an Oracle BLOB): every poll would fail on it, so it is
        // refused here, in the words the worker's `open` refuses it with.
        if (found.stateRefusal !== undefined) {
          return { ok: false, refusal: found.stateRefusal };
        }
        const login = await loginOf(query);
        if (login !== undefined && !login.exists && installOptions.workerPassword === undefined) {
          // The contract's code, before anything is drafted: the CLI words it from the source's
          // connection string.
          return {
            ok: false,
            refusal: {
              code: "worker-login",
              message: `the worker login ${login.rule.name} does not exist yet, and no password was given to create it with`,
              fix: `put the worker login and a long random password in ${subjectOf(target)}: ${login.rule.urlShape}; the install creates the login with that password`,
            },
          };
        }
        return { ok: true, plan: installPlan(dialect, target, found, key, login) };
      });
    },

    async planUninstall(target, url, uninstallOptions) {
      const refused = adminUrlRefusal(dialect, url, uninstallOptions.allowInsecure);
      if (refused !== undefined) {
        return { ok: false, refusal: refused };
      }
      return withAdmin(url, async (query) => {
        const found = await readTable(dialect, query, target);
        const label = labelOf(tableOf(dialect, target));
        if (found !== undefined) {
          const taken = claimed(found, target, "uninstall-refused");
          if (taken !== undefined) {
            return taken;
          }
        }
        if (found?.installed !== true) {
          // No polling install left: `--purge` deletes the log alone (the store door's), and the
          // source's name is typed back; without it there is nothing to do, said as the trigger
          // engine says it.
          if (uninstallOptions.purge && (found === undefined || found.owned.length === 0)) {
            return { ok: true, plan: logOnlyPlan(dialect, target) };
          }
          return refusedPlan(
            "uninstall-refused",
            found === undefined
              ? missingTable(label, "remove")
              : `FacetDB is not installed on ${label} in polling mode (it has no facetdb_state_hash of FacetDB's); run migrate first, or check the source's schema and table.`,
          );
        }
        return { ok: true, plan: uninstallPlan(dialect, target, found, await loginOf(query)) };
      });
    },

    async planPrune(target, url, deps) {
      const refused = adminUrlRefusal(dialect, url, deps.allowInsecure);
      if (refused !== undefined) {
        return { ok: false, refusal: refused };
      }
      return withAdmin(url, async (query) => {
        const found = await readTable(dialect, query, target);
        if (found === undefined) {
          return { ok: true, plan: nothing(dialect) };
        }
        const taken = claimed(found, target, "prune-refused");
        if (taken !== undefined) {
          return taken;
        }
        // A source not installed yet has nothing to prune: an empty plan, not a refusal.
        if (!found.installed) {
          return { ok: true, plan: nothing(dialect) };
        }
        const key = target.key ?? found.key;
        if (key === undefined) {
          return refusedPlan(
            "prune-refused",
            `${labelOf(found.table)} no longer has a single-column primary key, which FacetDB installed by; restore it first.`,
          );
        }
        // The worker's read of the column it polls by stays; one the config names wrongly is
        // refused here as at install, never read as "no column" and revoked.
        const unfit = lastChangedRefused(found);
        if (unfit !== undefined) {
          return unfit;
        }
        return { ok: true, plan: prunePlan(dialect, target, found, key, await loginOf(query)) };
      });
    },

    render(plan) {
      if (plan.statements.length === 0) {
        return "";
      }
      const body = plan.statements.map((statement) => statement.text).join(";\n\n");
      return plan.transactional ? `begin;\n\n${body};\n\ncommit;\n` : `${body};\n`;
    },

    run: (target, plan, url, runOptions) =>
      runPlan(dialect, connect, target, plan, url, runOptions),

    checkUrl: (target, url, deps) =>
      workerUrlRefusal(dialect, url, deps.allowInsecure, subjectOf(target)) ??
      sideTableRefusal(target),

    async open(target, url, openOptions): Promise<OpenConnector> {
      const refused =
        workerUrlRefusal(dialect, url, openOptions.allowInsecure, subjectOf(target)) ??
        sideTableRefusal(target);
      if (refused !== undefined) {
        throw new EngineRefusal(refused);
      }
      const max = openOptions.maxConnections;
      const client = max === undefined ? connect(url) : connect(url, { max });
      try {
        // The worker login reads the key and the column to poll by from the catalog; the CLI reads
        // no catalog.
        const found = await readTable(dialect, client.query, target);
        const key = target.key ?? found?.key;
        if (found === undefined || key === undefined) {
          const label = labelOf(tableOf(dialect, target));
          throw new EngineRefusal({
            code: "primary-key",
            message:
              found === undefined
                ? `${label} needs a single-column primary key, and has none, or does not exist`
                : keyProblem(label, found.facts.key),
            fix: "run facetdb migrate first; a table needs a primary key (or a surrogate key), FacetDB keys its answers by it",
          });
        }
        // The mark is in the catalog read already: a table another project installed (or claimed
        // while this one's install ran, where the dialect locks nothing) is never this worker's.
        if (found.project !== undefined && found.project !== target.project.id) {
          throw new EngineRefusal({
            code: "another-project",
            message: anotherProject(labelOf(found.table), found.project),
            fix: "point this source at its own table, or run the worker of the project that installed it",
          });
        }
        // The config's lastChanged decides here as at migrate: a column it names that the worker
        // cannot poll by is refused in migrate's words, never polled as "no column".
        if (found.lastChangedRefusal !== undefined) {
          throw new EngineRefusal(found.lastChangedRefusal);
        }
        // A state field read names since the install that no poll can read: migrate's words.
        if (found.stateRefusal !== undefined) {
          throw new EngineRefusal(found.stateRefusal);
        }
        const { lastChanged } = found;
        const column = lastChanged.column;
        // A column the application added after the install: the worker's first poll would fail on
        // it, so it is refused now, with the command that grants the read.
        const unread = unreadColumn(found);
        if (unread !== undefined) {
          throw new EngineRefusal(unread);
        }
        // The store's cursors for the source's queued mark, with a column to poll by only (without
        // one every poll reads the table whole); and for the source's lease, with or without one.
        // Nothing opens until the connector's `watch`, `claim` or `enqueue` needs them.
        const store =
          options.cursors === undefined
            ? undefined
            : lazyCursors(options.cursors, openOptions.allowInsecure);
        const connector = createPollingConnector(
          dialect,
          client,
          { ...target, key },
          {
            ...(column === undefined ? {} : { lastChangedColumn: column }),
            // lastChanged: false chose the hourly scan: the worker does not warn of it.
            ...(lastChanged.column === undefined && lastChanged.chosen === true
              ? { fullScanChosen: true }
              : {}),
            // Each state field read by its type where the dialect needs it (an Oracle CLOB, whole).
            columns: found.facts.columns,
            ...(store === undefined || column === undefined
              ? {}
              : {
                  queuedMark: {
                    cursors: store.cursors,
                    run: queuedMarkRun(target.project.id, target.source),
                  },
                }),
            // One worker polls the source at a time, named by the worker's id.
            ...(store === undefined
              ? {}
              : {
                  lease: {
                    leases: store.leases,
                    run: pollingLeaseRun(target.project.id, target.source),
                    worker: openOptions.workerId ?? `worker-${randomUUID()}`,
                    monotonic: monotonicOf(openOptions.clock),
                  },
                }),
            clock: openOptions.clock,
            // The hourly-scan warning, as a line of the log of whoever opened it.
            warn: openOptions.warn,
          },
        );
        if (store === undefined) {
          return connector;
        }
        return {
          ...connector,
          async close() {
            try {
              await connector.close();
            } finally {
              await store.close();
            }
          },
        };
      } catch (error) {
        await client.close();
        throw error;
      }
    },

    doctor: (target, url, deps) => doctorChecks(dialect, connect, target, url, deps),
  };
}
