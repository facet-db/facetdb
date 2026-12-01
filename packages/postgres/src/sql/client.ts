import postgres from "postgres";

/** A row as the driver returns it: column name to value. Callers cast to text in SQL where it matters. */
export type SqlRow = Readonly<Record<string, unknown>>;

/** Runs one statement with parameters (`$1`, `$2`, …) and returns its rows. */
export type SqlQuery = (text: string, params?: readonly unknown[]) => Promise<readonly SqlRow[]>;

/**
 * What the connectors need from a database driver, and nothing more: one query function, a
 * transaction, and a way to let go of the connection. postgres.js implements it in production
 * (`connectPostgres`); a test hands in PGlite through the same type, so no module is patched.
 */
export type SqlClient = {
  readonly query: SqlQuery;
  /** Runs `work` in one transaction; it commits when `work` resolves and rolls back when it throws. */
  transaction<T>(work: (query: SqlQuery) => Promise<T>): Promise<T>;
  /**
   * Runs `text` once per parameter set, each run its own statement in its own implicit
   * transaction, run by the server in the order given and sent in bursts that do not wait run by
   * run (a few round trips for the lot, not one per set). Resolves once every run has answered.
   * After a failure no further burst is sent, and the call rejects with the first failure once the
   * runs already sent have answered; those committed or failed on their own.
   */
  pipeline(text: string, paramSets: readonly (readonly unknown[])[]): Promise<void>;
  /**
   * `LISTEN channel`: `onNotify` runs on every notification until the returned function is
   * awaited. Optional: a driver without it (a handwritten fake) leaves a connector to its poll.
   */
  listen?(channel: string, onNotify: (payload: string) => void): Promise<() => Promise<void>>;
  close(): Promise<void>;
};

/**
 * How a client is opened: `max` is the most connections its pool keeps open at once;
 * `connectTimeoutSeconds` how long a connection may take to open before the call fails (the
 * driver's own default, 30 s, when absent).
 */
export type SqlConnectOptions = {
  readonly max?: number;
  readonly connectTimeoutSeconds?: number;
  /**
   * `false`: the pool stays its opener's, never lent to another connection to the same URL by a
   * composition root that shares pools (cli/pools.ts); it still borrows a pool already open there.
   * Doctor's pooler probe holds two connections at once, and two that shared one pool would read as
   * one server session answering both. The driver itself ignores it.
   */
  readonly lend?: boolean;
};

/**
 * Opens a client for a connection string. The composition root passes this (or a fake) around; a
 * fake may ignore the options, as one in-process database has no pool.
 */
export type SqlConnect = (url: string, options?: SqlConnectOptions) => SqlClient;

/**
 * The pool of a client opened without a size: enough for a command's few statements at once. The
 * worker asks for its own (`maxInFlight + 2`), so its lanes never queue for a connection.
 */
export const DEFAULT_MAX_CONNECTIONS = 10;

/**
 * The postgres.js client. Statements are plain SQL text with parameters; the driver never
 * interpolates a value. TLS follows the connection string (`sslmode=require`), as for every driver.
 */
/**
 * A string parameter goes to the server as the text it was given, whatever type the server infers
 * for it. postgres.js learns each parameter's type from the prepared statement and then runs its
 * own serializer on the value, and two of those rewrite a string (seen on Supabase; PGlite applies
 * no serializer, so no unit test saw either):
 *  - timestamp and timestamptz (OIDs 1114, 1184) go through a JavaScript Date, which keeps
 *    milliseconds only: a keyset cursor carrying `…20:06:13.788622+00:00` compared as `…13.788`, the
 *    scan found no row equal to or older than it, and a 2,000-row table backfilled 500 rows;
 *  - json and jsonb (OIDs 114, 3802) are JSON.stringify'd again: the decision log binds
 *    `JSON.stringify(answers)` to a jsonb column, so the stored value was a JSON string holding the
 *    object, and reading it back failed with "expected a JSON object" on every record.
 * A Date still formats as ISO 8601 and an object still stringifies; a string is already the text.
 * Registered through `types` (postgres.js merges those into its serializers; a bare `serializers`
 * option is ignored); each `parse` repeats the library's own so columns still read as before.
 */
const timeAsGiven = (value: unknown): string =>
  value instanceof Date ? value.toISOString() : String(value);
const jsonAsGiven = (value: unknown): string =>
  typeof value === "string" ? value : JSON.stringify(value);
const TEXT_AS_GIVEN_TYPES = {
  time: { to: 1184, from: [1114, 1184], serialize: timeAsGiven, parse: (x: string) => new Date(x) },
  json: { to: 114, from: [114, 3802], serialize: jsonAsGiven, parse: (x: string) => JSON.parse(x) },
};

/** How long `close` lets statements still running finish before it destroys the connections. */
const CLOSE_TIMEOUT_S = 5;

/**
 * Runs a pipeline sends at once: postgres.js keeps at most 100 statements in flight on a
 * connection (its `max_pipeline` default) and holds the next one back until an answer comes.
 */
const PIPELINE_BURST = 100;

/**
 * The driver's error (a boundary): is the connection itself gone? Either postgres.js's own
 * `CONNECTION_*` codes (it closed the socket, or found it closed), or a server error of severity
 * `FATAL` or `PANIC`, after which the server ends the session and closes the socket (an
 * administrator's `pg_terminate_backend`, an idle timeout, a shutdown). Never the SQLSTATE alone:
 * class 08 or 57P at severity `ERROR` arrives on a connection that is alive (a trigger whose
 * dblink or postgres_fdw remote is down, a `raise … using errcode = '08006'`), and that
 * transaction must roll back as any other error does. Not counted either: a Node socket error
 * (`ECONNRESET`, `EPIPE`), which postgres.js reports before its close; a rollback asked for in
 * that moment meets the same race this guard closes for the cases above, as it did before.
 */
function connectionLost(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const { code, severity } = error as { readonly code?: unknown; readonly severity?: unknown };
  return (
    (typeof code === "string" && code.startsWith("CONNECTION_")) ||
    severity === "FATAL" ||
    severity === "PANIC"
  );
}

/**
 * Every statement with parameters is a named prepared statement (`prepare: true`). `unsafe`
 * defaults to an unnamed one, which postgres.js describes before every run: two round trips each,
 * measured through a counting relay (capture.db.test.ts), and about eleven of them per answered
 * record on Supabase. A named statement is described once per connection and kept there under a
 * name postgres.js derives from its text; every later run on that connection is one round trip. A
 * statement without parameters goes as a simple query, one round trip, never named (postgres.js's
 * rule, kept).
 *
 * A prepared statement lives in the server session that parsed it, so the connection must stay on
 * one session: a direct connection or a session pooler (Supabase port 5432), never a
 * transaction-mode pooler (Supabase port 6543, PgBouncer `pool_mode = transaction`), which hands
 * each transaction to whichever server connection is free. `facetdb doctor` checks it (the
 * `pooler` check). postgres.js never sends `DISCARD ALL` (3.4.9 has no such statement), so a
 * connection given back to the pool keeps what it prepared; a statement the server no longer knows
 * (SQLSTATE 26000, `FetchPreparedStatement`) or whose result type changed under it (0A000,
 * `RevalidateCachedQuery`, as after a schema is dropped and made again) is described again under a
 * new name and run once more, by postgres.js itself, once.
 */
const PREPARED = { prepare: true } as const;

export const connectPostgres: SqlConnect = (url, options = {}) => {
  const sql = postgres(url, {
    max: options.max ?? DEFAULT_MAX_CONNECTIONS,
    ...(options.connectTimeoutSeconds === undefined
      ? {}
      : { connect_timeout: options.connectTimeoutSeconds }),
    onnotice: () => undefined,
    types: TEXT_AS_GIVEN_TYPES,
  });
  return {
    query: async (text, params = []) => {
      const rows = await sql.unsafe(text, [...params] as never[], PREPARED);
      return rows as unknown as readonly SqlRow[];
    },
    // A transaction whose connection goes (the server ended the session, a cut network) rejects at
    // once: postgres.js races `work` with the connection's close. Nothing more may then go to that
    // connection: postgres.js 3.4.9 writes a statement given to a closed connection on the next
    // tick to a socket that is gone, and the TypeError ends the process uncaught
    // (export-snapshot.db.test.ts). So once a statement fails with the connection lost
    // (`connectionLost`: the driver's own codes, or a FATAL from the server, which then closes it),
    // or the transaction is over, a statement of `work` is refused here instead of sent, and the
    // commit or rollback postgres.js would send when `work` settles is never asked for: `work`'s
    // promise is left unsettled, and the transaction's own rejects with the close. Any other error,
    // whatever its SQLSTATE, is the connection's to roll back, as before.
    transaction: (work) => {
      const state: { lost: { readonly error: unknown } | undefined; ended: boolean } = {
        lost: undefined,
        ended: false,
      };
      const gone = () => state.lost !== undefined || state.ended;
      const begun = sql.begin(async (tx) => {
        let result: unknown;
        try {
          result = await work(async (text, params = []) => {
            if (state.lost !== undefined) {
              throw state.lost.error;
            }
            if (state.ended) {
              throw new Error("this transaction has ended; nothing more is sent on it");
            }
            try {
              const rows = await tx.unsafe(text, [...params] as never[], PREPARED);
              return rows as unknown as readonly SqlRow[];
            } catch (error) {
              if (connectionLost(error)) {
                state.lost ??= { error };
              }
              throw error;
            }
          });
        } catch (error) {
          if (gone()) {
            return new Promise<never>(() => undefined);
          }
          throw error;
        }
        return gone() ? new Promise<never>(() => undefined) : (result as never);
      }) as Promise<never>;
      const end = () => {
        state.ended = true;
      };
      // Both outcomes are handled here; the caller awaits `begun` itself.
      void begun.then(end, end);
      return begun;
    },
    // Runs are sent back to back, each ending in its own Sync, so each is its own transaction. The
    // runs go on one reserved connection, so the server runs and commits them in the order sent:
    // the queue is ordered by `enqueued_at`, and runs spread over the pool's connections committed
    // out of order (store.db.test.ts, "passes over a job another connection holds").
    //
    // Every run must be sent to the server, never left in postgres.js's own queue for a reserved
    // connection: that queue is drained one run per answer and is never settled when the
    // connection drops, so a run left there would hang the call. A run waits there when the
    // connection is busy describing (a cold connection's first named run) or holds
    // `PIPELINE_BURST` runs in flight. So the first run goes alone and is awaited, which also
    // describes the statement, and the rest go in bursts of at most `PIPELINE_BURST`, each awaited.
    pipeline: async (text, paramSets) => {
      const connection = await sql.reserve();
      const run = (params: readonly unknown[]) =>
        connection.unsafe(text, [...params] as never[], PREPARED);
      let failure: { readonly reason: unknown } | undefined;
      // Set inside `settle`; a field, not a `let`, so the check below is not read as always false.
      const state = { lost: false };
      const settle = async (runs: readonly (readonly unknown[])[]): Promise<void> => {
        for (const result of await Promise.allSettled(runs.map(run))) {
          if (result.status === "rejected") {
            failure ??= { reason: result.reason };
            state.lost ||= connectionLost(result.reason);
          }
        }
      };
      try {
        const [first, ...rest] = paramSets;
        if (first !== undefined) {
          await settle([first]);
        }
        for (let start = 0; failure === undefined && start < rest.length; start += PIPELINE_BURST) {
          await settle(rest.slice(start, start + PIPELINE_BURST));
        }
      } finally {
        // `release` puts the connection back among the open ones whatever its state; a dropped one
        // the pool has already closed would take the next query to a socket that is gone. The pool
        // drops and replaces it on its own.
        if (!state.lost) {
          connection.release();
        }
      }
      if (failure !== undefined) {
        throw failure.reason;
      }
    },
    async listen(channel, onNotify) {
      // postgres.js keeps one dedicated connection for every LISTEN and resubscribes after a
      // reconnect; `unlisten` lets go of this channel's subscription.
      const { unlisten } = await sql.listen(channel, onNotify);
      return () => unlisten();
    },
    // Bounded: a connection the server ended mid-statement (a FATAL with no ReadyForQuery) keeps
    // that statement as its current one until it is reused, and a bare `end()` waits for it
    // forever; with a timeout postgres.js destroys what is still open (capture.db.test.ts, "a
    // pipeline whose connection is ended mid-way").
    close: () => sql.end({ timeout: CLOSE_TIMEOUT_S }),
  };
};
