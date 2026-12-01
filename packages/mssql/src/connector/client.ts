import { type BackoffCurve, backoffDelayMs, type Clock } from "@facetdb/core";
import type { ConnectionConfiguration } from "tedious";
import {
  connectionConfig,
  type MssqlClient,
  type MssqlSession,
  openSession,
  parseMssqlUrl,
  temporaryError,
  unavailableWords,
} from "../sql/index.ts";

/**
 * The driver door of the runtime connector: a pool of tedious connections under the worker login,
 * as many as the worker has lanes, one statement per call on whichever connection is free. tedious
 * has no pool of its own, and one connection runs one request at a time, so the worker's eight
 * lanes would queue behind each other on one. The install plans go through `connectMssql` (one
 * admin connection for the moment of a run); the connector lives for the process. A test passes its
 * own `MssqlPoolConnect` through the same parameter: no module is patched.
 *
 * Every connection runs as tedious's login batch sets it, plus `SESSION_STATEMENTS` below, and the
 * db suite reads each setting back from the session: `read committed` (`connectionIsolationLevel`, so
 * a claim's `readpast` skips the rows other transactions hold rather than wait for them, and no
 * statement takes range locks) and `xact_abort on` (`abortTransactionOnError`, so a failed statement
 * never leaves a transaction open on a pooled connection). Values are bound as parameters
 * (`sp_executesql`), never written into the text, so no session setting decides how a value is
 * read, as MySQL's `NO_BACKSLASH_ESCAPES` does there.
 */

export type MssqlPoolOptions = {
  /** The most connections open at once: the worker's in-flight limit plus two (`OpenOptions`). */
  readonly maxConnections: number;
  /** The clock a reconnect's backoff waits on and its two minutes are counted by. */
  readonly clock: Clock;
  /** The process's stop (`OpenOptions.stopSignal`): a backoff's wait ends at once when it aborts. */
  readonly stopSignal?: () => AbortSignal;
  /** The jitter's random source, a number in [0, 1); `Math.random` when absent. */
  readonly random?: () => number;
  /**
   * Where the pool says, once, that it has begun waiting out a temporary error: `unavailableWords`
   * as one line, through the opener's `OpenOptions.warn`, when the first wait of a run of failed
   * opens begins; said again only after a connection has opened.
   */
  readonly warn: (line: string) => void;
};

/** Opens a pool for the worker login's connection string: the composition root passes this, or a fake. */
export type MssqlPoolConnect = (url: string, options: MssqlPoolOptions) => MssqlClient;

/** How many connections the pool opens when `open` names no width: the worker's 8 lanes plus two. */
export const DEFAULT_MAX_CONNECTIONS = 10;

/**
 * How long one statement of the worker may run: a minute, where the admin's is ten (a plan's
 * uninstall can delete millions of jobs) and tedious's own default is 15 seconds. The longest a
 * worker's statement takes is a scan page ordered by a `created_at` without an index on a large
 * table, or a one-key settle waiting for an application transaction to end (`Connector.ack`).
 */
export const WORKER_REQUEST_TIMEOUT_MS = 60_000;

/**
 * What every connection of the pool runs as it opens, before any statement of the connector's, as
 * a batch of its own (a `set` inside `sp_executesql` would end with that call):
 *
 * - `deadlock_priority low`: should a statement of the worker ever close a lock cycle with an
 *   application's transaction (one at repeatable read or serializable, .NET TransactionScope's
 *   default, holding a job row the worker converts a lock on), SQL Server picks the session of
 *   lower priority as the victim, so it ends the worker's statement, which the worker retries,
 *   never the customer's transaction.
 */
export const SESSION_STATEMENTS: readonly string[] = ["set deadlock_priority low"];

/**
 * tedious's options for the worker's connections: the URL's, with the worker's request timeout, and
 * none of tedious's own retries of a temporary login error (three, 500 ms apart, on a timer of its
 * own): the pool retries them on its clock instead, for `TEMPORARY_WINDOW_MS`.
 */
export function workerConfig(url: string): ConnectionConfiguration {
  const config = connectionConfig(parseMssqlUrl(url));
  return {
    ...config,
    options: {
      ...config.options,
      requestTimeout: WORKER_REQUEST_TIMEOUT_MS,
      maxRetriesOnTransientErrors: 0,
    },
  };
}

/**
 * How long the pool keeps opening a connection that fails with a temporary error: two minutes,
 * counted from the first try, which covers an Azure SQL reconfiguration and a serverless database
 * resuming (up to a minute). Past it the error surfaces as `MssqlUnavailableError`.
 */
export const TEMPORARY_WINDOW_MS = 120_000;

/**
 * The waits between those tries, on core's backoff curve: from 6.25 seconds, doubling, at most 30,
 * a fifth of each taken off at random, so the first is never under the five seconds Microsoft asks
 * for before a first retry ("Troubleshoot transient connection errors"), and the many workers of a
 * database that went away at once do not come back in step.
 */
export const RECONNECT_CURVE: BackoffCurve = {
  baseMs: 6_250,
  factor: 2,
  maxMs: 30_000,
  jitter: 0.2,
};

/** 40501 (the service is busy) asks for a retry after 10 seconds: no wait after it is shorter. */
export const BUSY_RETRY_MS = 10_000;

/**
 * A temporary error that outlasted `TEMPORARY_WINDOW_MS`, or the stop that ended the wait for it,
 * in FacetDB's words. It carries no driver code and no server number, so nothing reads it as a
 * refused login (`ELOGIN`) or as a temporary error to wait out again: the call fails, and the
 * worker's fleet stops the source and tries it again later, as it does any failure that is not a
 * refusal. `serverError` keeps the number for a caller that reasons on it.
 */
export class MssqlUnavailableError extends Error {
  readonly serverError: number;

  constructor(message: string, serverError: number, options: { readonly cause: unknown }) {
    super(message, options);
    this.name = "MssqlUnavailableError";
    this.serverError = serverError;
  }
}

/** A temporary error still met once `TEMPORARY_WINDOW_MS` of retries are over, in words. */
export function outlasted(number: number, database: string, cause: unknown): MssqlUnavailableError {
  return new MssqlUnavailableError(
    `${unavailableWords(number, database)}${number === 4060 ? ";" : ": temporary, but"} still so after ${TEMPORARY_WINDOW_MS / 60_000} minutes of retries`,
    number,
    { cause },
  );
}

/** One connection opened and ready for statements, or the driver's error. */
export type OpenSession = () => Promise<MssqlSession>;

type Waiter = {
  readonly resolve: (session: MssqlSession) => void;
  readonly reject: (error: unknown) => void;
};

/**
 * The pool over tedious, for the worker login's connection string. A connection string that cannot
 * be read throws here, before anything connects.
 */
export function connectMssqlPool(url: string, options: MssqlPoolOptions): MssqlClient {
  const config = workerConfig(url);
  return createMssqlPool(() => openSession(config), { ...options, database: databaseOf(url) });
}

/** The database a connection string names, as the words name it: no user, no password. */
export function databaseOf(url: string): string {
  const parsed = parseMssqlUrl(url);
  return parsed.database ?? `at ${parsed.host}:${parsed.port}`;
}

/**
 * The pool: a statement takes a free connection, opens one while fewer than `maxConnections` are
 * open, or waits for the first to come back. A connection a socket error ended is let go and not
 * handed out again, whether it comes back from a statement or sits idle when the server ends it.
 * Opening a connection is the one thing retried: a temporary error (`temporaryError`) is tried
 * again on the clock, with backoff, for `TEMPORARY_WINDOW_MS`; any other error, a wrong password
 * among them, is the caller's at once. No statement is ever sent twice: a statement runs once on a
 * connection that opened, and its failure is the caller's, as before.
 */
export function createMssqlPool(
  open: OpenSession,
  options: MssqlPoolOptions & { readonly database: string },
): MssqlClient {
  if (!Number.isInteger(options.maxConnections) || options.maxConnections < 1) {
    throw new Error(`a pool holds at least one connection, not ${options.maxConnections}`);
  }
  const { clock, database } = options;
  const random = options.random ?? Math.random;
  const idle: MssqlSession[] = [];
  const waiting: Waiter[] = [];
  let size = 0;
  let closed = false;
  /** Whether this run of failed opens has been said: once, until a connection opens. */
  let waitSaid = false;
  const isClosed = () => closed;
  /** Aborted by `close`: a backoff's wait ends at once. */
  const closing = new AbortController();

  const closedError = () => new Error("the connector was closed: no statement runs any more");

  /** One try: the connection and its session statements; one whose setup failed is closed. */
  async function openOnce(): Promise<MssqlSession> {
    let session: MssqlSession | undefined;
    try {
      session = await open();
      for (const text of SESSION_STATEMENTS) {
        await session.query(text);
      }
      return session;
    } catch (error) {
      // A connection whose setup failed is never handed out: no statement runs unprepared.
      await session?.close().catch(() => undefined);
      throw error;
    }
  }

  /** Tries until a connection opens, a temporary error waited out on the clock for two minutes. */
  async function openWithRetries(): Promise<MssqlSession> {
    const deadline = clock.now() + TEMPORARY_WINDOW_MS;
    for (let attempt = 0; ; attempt += 1) {
      let failure: unknown;
      try {
        const session = await openOnce();
        if (!closed) {
          waitSaid = false;
          return session;
        }
        // Closed while it opened: let it go rather than leak it.
        await session.close().catch(() => undefined);
        throw closedError();
      } catch (error) {
        failure = error;
      }
      // A try that failed after `close()` is the pool's closed error, whatever the driver said: a
      // temporary login error rethrown as it came would read as a refused login (`ELOGIN`).
      if (isClosed()) {
        throw closedError();
      }
      const number = temporaryError(failure);
      if (number === undefined) {
        throw failure;
      }
      const left = deadline - clock.now();
      if (left <= 0) {
        throw outlasted(number, database, failure);
      }
      const curve = backoffDelayMs(RECONNECT_CURVE, attempt, random);
      const wait = Math.min(left, number === 40501 ? Math.max(BUSY_RETRY_MS, curve) : curve);
      // The first wait of the run says why the worker is quiet, once.
      if (!waitSaid) {
        waitSaid = true;
        options.warn(unavailableWords(number, database));
      }
      const stop = options.stopSignal?.();
      const signal = stop === undefined ? closing.signal : AbortSignal.any([closing.signal, stop]);
      await clock.sleep(wait, signal);
      // `close()` sets the flag while the wait runs: read through a call, so it is not narrowed.
      if (isClosed()) {
        throw closedError();
      }
      if (signal.aborted) {
        throw new MssqlUnavailableError(
          `${unavailableWords(number, database)}; the worker stopped while it retried`,
          number,
          { cause: failure },
        );
      }
    }
  }

  async function opened(): Promise<MssqlSession> {
    size += 1;
    try {
      return await openWithRetries();
    } catch (error) {
      size -= 1;
      // With no connection open or opening, no release will ever serve a waiter: each gets the
      // error this open met, rather than waiting for ever.
      if (size === 0) {
        for (const waiter of waiting.splice(0)) {
          waiter.reject(error);
        }
      }
      throw error;
    }
  }

  function acquire(): Promise<MssqlSession> {
    if (closed) {
      return Promise.reject(closedError());
    }
    // An idle connection the server ended while it waited (a reconfiguration, a failover) is let
    // go, never handed out: the next one is taken, or a new one opened in its place.
    for (let ready = idle.pop(); ready !== undefined; ready = idle.pop()) {
      if (!ready.broken) {
        return Promise.resolve(ready);
      }
      size -= 1;
      void ready.close().catch(() => undefined);
    }
    if (size < options.maxConnections) {
      return opened();
    }
    return new Promise((resolve, reject) => {
      waiting.push({ resolve, reject });
    });
  }

  function release(session: MssqlSession): void {
    if (closed || session.broken) {
      size -= 1;
      void session.close().catch(() => undefined);
      // The connection a waiter was promised is gone: open another for it.
      const next = closed ? undefined : waiting.shift();
      if (next !== undefined) {
        opened().then(next.resolve, next.reject);
      }
      return;
    }
    const next = waiting.shift();
    if (next === undefined) {
      idle.push(session);
    } else {
      next.resolve(session);
    }
  }

  async function using<T>(work: (session: MssqlSession) => Promise<T>): Promise<T> {
    const session = await acquire();
    try {
      return await work(session);
    } finally {
      release(session);
    }
  }

  return {
    query: (text, params) => using((session) => session.query(text, params)),
    transaction: (work) => using((session) => session.transaction(work)),
    async close() {
      if (closed) {
        return;
      }
      closed = true;
      closing.abort();
      for (const waiter of waiting.splice(0)) {
        waiter.reject(closedError());
      }
      const open = idle.splice(0);
      size -= open.length;
      await Promise.all(open.map((session) => session.close().catch(() => undefined)));
    },
  };
}
