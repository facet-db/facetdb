import type { BackfillProgress, Clock, EngineTarget, OpenOptions } from "@facetdb/core";
import { FakeClock, SILENT_VOICE } from "@facetdb/core/testing";
import { describe, expect, it } from "vitest";
import { createMssqlEngine } from "../engine/index.ts";
import { MARK_QUERY } from "../install/index.ts";
import {
  type MssqlClient,
  type MssqlRow,
  type MssqlSession,
  TEMPORARY_ERRORS,
  temporaryError,
  withLoginErrors,
} from "../sql/index.ts";
import {
  answer,
  freshWorld,
  installedWorld,
  LISTINGS,
  recordingClient,
  SQL_SERVER,
} from "../testing/index.ts";
import {
  BUSY_RETRY_MS,
  createMssqlConnector,
  createMssqlPool,
  type MssqlPoolOptions,
  MssqlUnavailableError,
  POLLER_LOCK,
  SESSION_STATEMENTS,
  TEMPORARY_WINDOW_MS,
} from "./index.ts";

/**
 * Azure SQL's temporary errors (a reconfiguration, a serverless database resuming, a busy service)
 * are told by the server's number, waited out on the clock for two minutes when a connection opens,
 * and never read as a refused login; a wrong password still fails at once; an idle connection the
 * server ended is never handed out. The driver's shapes are tedious 20.3.8's, read from its source
 * (`lib/errors.js`, `lib/token/handler.js`): a refused login is a `ConnectionError` with the code
 * `ELOGIN` and the last error message's words, no number, the numbers kept by `openSession` from
 * tedious's `errorMessage` events (`withLoginErrors`); a statement's error is a `RequestError` with
 * the code `EREQUEST`, the server's `number` and its severity as `class`. No server runs these: the
 * shapes are the driver's as written, not as met.
 */

const START = Date.parse("2026-11-19T09:00:00.000Z");
const WORKER = "mssql://facetdb_worker:secret@127.0.0.1:1433/listings";
const TRACKED: EngineTarget = { ...LISTINGS, capture: "change-tracking" };
const RUN = "ct:proj_listings:listings";

/** A refused login as tedious reports it, with the server's numbers `openSession` kept on it. */
function loginRefused(message: string, numbers: readonly number[]): Error {
  const error = Object.assign(new Error(message), { code: "ELOGIN" });
  withLoginErrors(error, numbers);
  return error;
}

/** Azure SQL's login while the database is away (a reconfiguration, a serverless resume). */
const notAvailable = () =>
  loginRefused(
    "Database 'listings' on server 'contoso' is not currently available.  Please retry the connection later.",
    [40613],
  );

/** A database SQL Server cannot open for the login: 4060, then 18456, the last one's words kept. */
const cannotOpen = () => loginRefused("Login failed for user 'facetdb_worker'.", [4060, 18456]);

/** A wrong password, or a disabled login: 18456 alone. */
const wrongPassword = () => loginRefused("Login failed for user 'facetdb_worker'.", [18456]);

/** A statement's error as tedious reports it: `EREQUEST`, the number, the severity. */
function statementError(message: string, number: number, severity: number): Error {
  return Object.assign(new Error(message), { code: "EREQUEST", number, class: severity });
}

const busy = () =>
  statementError(
    "The service is currently busy. Retry the request after 10 seconds. Incident ID: 1.",
    40501,
    20,
  );

/** One fake connection: what it ran, whether it was let go, and a `broken` the test can set. */
type FakeConnection = {
  readonly id: number;
  readonly ran: string[];
  closed: boolean;
  broken: boolean;
};

/**
 * The connections a pool opens, each try failing with the script's next error or opening (`"open"`)
 * once the script runs out: `open` goes through `createMssqlPool`'s own parameter, so no driver is
 * patched.
 */
function fakeServer(script: readonly (Error | "open")[] = []) {
  const left = [...script];
  const connections: FakeConnection[] = [];
  let tries = 0;
  const open = async (): Promise<MssqlSession> => {
    tries += 1;
    const next = left.shift() ?? "open";
    if (next !== "open") {
      throw next;
    }
    const connection: FakeConnection = {
      id: connections.length + 1,
      ran: [],
      closed: false,
      broken: false,
    };
    connections.push(connection);
    const query = async (text: string): Promise<readonly MssqlRow[]> => {
      if (connection.broken) {
        throw Object.assign(new Error("Requests can only be made in the LoggedIn state"), {
          code: "EINVALIDSTATE",
        });
      }
      connection.ran.push(text);
      return [{ on: connection.id }];
    };
    return {
      query,
      transaction: (work) => work(query),
      get broken() {
        return connection.broken;
      },
      async close() {
        connection.closed = true;
      },
    };
  };
  return { open, connections, tries: () => tries };
}

function pool(
  server: ReturnType<typeof fakeServer>,
  clock: Clock,
  options: Partial<MssqlPoolOptions> = {},
): MssqlClient {
  return createMssqlPool(server.open, {
    maxConnections: 2,
    clock,
    random: () => 0,
    database: "listings",
    warn: SILENT_VOICE.warn,
    ...options,
  });
}

/**
 * A clock whose sleeps end only when time is moved past them or their signal aborts, as the
 * real clock's: a wait that a stop must end is seen to be pending, then seen to end.
 */
class HeldClock implements Clock {
  #time: number;
  #sleepers: { readonly due: number; readonly wake: () => void }[] = [];

  constructor(start: number) {
    this.#time = start;
  }

  now(): number {
    return this.#time;
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((wake) => {
      if (signal?.aborted === true) {
        wake();
        return;
      }
      const sleeper = { due: this.#time + ms, wake };
      this.#sleepers.push(sleeper);
      signal?.addEventListener(
        "abort",
        () => {
          this.#sleepers = this.#sleepers.filter((other) => other !== sleeper);
          wake();
        },
        { once: true },
      );
    });
  }

  pending(): readonly number[] {
    return this.#sleepers.map((sleeper) => sleeper.due - this.#time);
  }
}

/** Lets the promise chains in flight run until the pool sits in its next wait. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) {
    await Promise.resolve();
  }
}

describe("which errors are temporary", () => {
  it("reads the server's number from a statement's error, and from the login's own error messages on ELOGIN", () => {
    expect([...TEMPORARY_ERRORS].sort((a, b) => a - b)).toEqual([
      4060, 40197, 40501, 40613, 49918, 49919, 49920,
    ]);
    for (const number of TEMPORARY_ERRORS) {
      expect(temporaryError(statementError("any words", number, 16))).toBe(number);
      expect(temporaryError(loginRefused("any words", [number]))).toBe(number);
    }
    // SQL Server's two messages for a database it cannot open: the 4060 is what decides.
    expect(temporaryError(cannotOpen())).toBe(4060);
    // The same through serverFailure's flattening of several errors (the first number kept).
    expect(temporaryError(Object.assign(new Error("a b"), { number: 40197, class: 20 }))).toBe(
      40197,
    );
  });

  it("never reads a refusal, a missing table, a deadlock or anything without a temporary number as temporary", () => {
    expect(temporaryError(wrongPassword())).toBeUndefined();
    // tedious's own words when the server sent no error message at all.
    expect(temporaryError(Object.assign(new Error("Login failed."), { code: "ELOGIN" }))).toBe(
      undefined,
    );
    expect(temporaryError(statementError("permission denied", 229, 14))).toBeUndefined();
    expect(temporaryError(statementError("Invalid object name", 208, 16))).toBeUndefined();
    expect(temporaryError(statementError("deadlocked", 1205, 13))).toBeUndefined();
    expect(temporaryError(Object.assign(new Error("reset"), { code: "ESOCKET" }))).toBe(undefined);
    expect(temporaryError(new Error("no code, no number"))).toBeUndefined();
    expect(temporaryError("a string")).toBeUndefined();
    // The connector's own error past the window is no temporary error to wait out again.
    expect(
      temporaryError(new MssqlUnavailableError("words", 40613, { cause: notAvailable() })),
    ).toBeUndefined();
  });

  it("reads nothing from a message's words: a server in another language is read by its numbers alone", () => {
    // 40613 in German: still temporary, by its number.
    expect(
      temporaryError(
        loginRefused(
          "Die Datenbank 'listings' auf dem Server 'contoso' ist zurzeit nicht verfügbar.",
          [40613],
        ),
      ),
    ).toBe(40613);
    // An English message that names the condition but carries no number: not temporary, so a
    // refused login stays a refused login, never a wait.
    expect(
      temporaryError(
        Object.assign(new Error("Database 'listings' is not currently available (40613)."), {
          code: "ELOGIN",
        }),
      ),
    ).toBeUndefined();
  });
});

describe("opening a connection retries a temporary error on the clock", () => {
  it("@timing waits out 40613 with backoff and opens, the session statements on the connection that opened", async () => {
    const server = fakeServer([notAvailable(), notAvailable(), "open"]);
    const clock = new FakeClock(START);
    const client = pool(server, clock);
    expect(await client.query("select 1 as one")).toEqual([{ on: 1 }]);
    expect(server.tries()).toBe(3);
    // Core's curve: 6.25 seconds, then twice that; no real timer.
    expect(clock.sleeps).toEqual([6_250, 12_500]);
    expect(server.connections.map((one) => one.ran)).toEqual([
      [...SESSION_STATEMENTS, "select 1 as one"],
    ]);
    await client.close();
  });

  it("@timing says once, as its first wait begins, why it waits, and again only for a later outage once a connection opened", async () => {
    const said: string[] = [];
    const server = fakeServer([notAvailable(), notAvailable(), "open", notAvailable(), "open"]);
    const clock = new FakeClock(START);
    const client = pool(server, clock, {
      maxConnections: 1,
      warn: (line) => {
        said.push(line);
      },
    });
    expect(await client.query("select 1 as one")).toEqual([{ on: 1 }]);
    // Two waits, one line: unavailableWords, the connector's own words for 40613.
    expect(clock.sleeps).toEqual([6_250, 12_500]);
    expect(said).toEqual([
      "the database listings is not available yet (Azure SQL reconfiguring, or a serverless database resuming; SQL Server error 40613)",
    ]);
    // The connection the server ends, and the next outage is said once more.
    const [first] = server.connections;
    if (first === undefined) throw new Error("no connection opened");
    first.broken = true;
    expect(await client.query("select 2")).toEqual([{ on: 2 }]);
    expect(said).toHaveLength(2);
    expect(said[1]).toBe(said[0]);
    await client.close();
  });

  it("@timing gives up at two minutes on the clock, and a 4060 then names its three causes", async () => {
    const server = fakeServer(Array.from({ length: 50 }, cannotOpen));
    const clock = new FakeClock(START);
    const client = pool(server, clock);
    const failed = await client.query("select 1 as one").catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(MssqlUnavailableError);
    expect((failed as Error).message).toBe(
      "the worker login cannot open the database listings (SQL Server error 4060): it is not available yet (Azure SQL reconfiguring, or a serverless database resuming), its name in the connection string is wrong, or the login has no user in it; still so after 2 minutes of retries",
    );
    // The last wait is cut to the window's end, and one last try made there.
    expect(clock.sleeps).toEqual([6_250, 12_500, 25_000, 30_000, 30_000, 16_250]);
    expect(clock.now() - START).toBe(TEMPORARY_WINDOW_MS);
    expect(server.tries()).toBe(7);
    // No driver code, no server number: nothing reads it as a refused login or a right taken away.
    expect("code" in (failed as object)).toBe(false);
    expect("number" in (failed as object)).toBe(false);
    expect((failed as MssqlUnavailableError).serverError).toBe(4060);
    await client.close();
  });

  it("says a 40613 past the window is temporary, in the words of the database it names", async () => {
    const server = fakeServer(Array.from({ length: 50 }, notAvailable));
    const failed = await pool(server, new FakeClock(START))
      .query("select 1 as one")
      .catch((error: unknown) => error);
    expect((failed as Error).message).toBe(
      "the database listings is not available yet (Azure SQL reconfiguring, or a serverless database resuming; SQL Server error 40613): temporary, but still so after 2 minutes of retries",
    );
  });

  it("@timing waits at least the 10 seconds 40501 asks for, whatever the jitter takes off", async () => {
    const throttled = () => loginRefused("The service is currently busy.", [40501]);
    const server = fakeServer([throttled(), throttled(), "open"]);
    const clock = new FakeClock(START);
    // The most jitter there is: a fifth off every wait.
    const client = pool(server, clock, { random: () => 0.999_999 });
    await client.query("select 1 as one");
    expect(clock.sleeps[0]).toBe(BUSY_RETRY_MS);
    expect(clock.sleeps[1]).toBeGreaterThanOrEqual(BUSY_RETRY_MS);
    // Any other temporary error keeps the curve, never under five seconds.
    const resumed = new FakeClock(START);
    await pool(fakeServer([notAvailable(), "open"]), resumed, { random: () => 0.999_999 }).query(
      "select 1",
    );
    expect(resumed.sleeps).toEqual([5_000]);
  });

  it("fails a wrong password at once, with tedious's own error and no wait", async () => {
    const refused = wrongPassword();
    const server = fakeServer([refused]);
    const clock = new FakeClock(START);
    await expect(pool(server, clock).query("select 1")).rejects.toBe(refused);
    expect(clock.sleeps).toEqual([]);
    expect(server.tries()).toBe(1);
  });

  it("ends a wait at once when the worker stops, and when the connector closes", async () => {
    const clock = new HeldClock(START);
    const stop = new AbortController();
    const server = fakeServer(Array.from({ length: 50 }, notAvailable));
    const client = pool(server, clock, { stopSignal: () => stop.signal });
    const stopped = client.query("select 1").catch((error: unknown) => error);
    await settle();
    expect(clock.pending()).toEqual([6_250]);
    stop.abort();
    const error = await stopped;
    expect(error).toBeInstanceOf(MssqlUnavailableError);
    expect((error as Error).message).toBe(
      "the database listings is not available yet (Azure SQL reconfiguring, or a serverless database resuming; SQL Server error 40613); the worker stopped while it retried",
    );
    expect(clock.pending()).toEqual([]);
    expect(clock.now()).toBe(START);

    const closing = pool(fakeServer(Array.from({ length: 50 }, notAvailable)), clock);
    const closed = closing.query("select 1").catch((reason: unknown) => reason);
    await settle();
    expect(clock.pending()).toEqual([6_250]);
    await closing.close();
    expect(((await closed) as Error).message).toBe(
      "the connector was closed: no statement runs any more",
    );
    expect(clock.pending()).toEqual([]);
  });

  it("fails a login that met a temporary error after the pool closed with the closed error, never the driver's ELOGIN", async () => {
    let fail: (error: Error) => void = () => undefined;
    const client = createMssqlPool(
      () =>
        new Promise<MssqlSession>((_, reject) => {
          fail = reject;
        }),
      {
        maxConnections: 1,
        clock: new FakeClock(START),
        database: "listings",
        warn: SILENT_VOICE.warn,
      },
    );
    const pending = client.query("select 1").catch((error: unknown) => error);
    await settle();
    const closing = client.close();
    // The login in flight comes back with Azure SQL's temporary error once the pool is closed.
    fail(notAvailable());
    await closing;
    const error = await pending;
    expect((error as Error).message).toBe("the connector was closed: no statement runs any more");
    expect("code" in (error as object)).toBe(false);
  });

  it("lets go of a connection that opens after the pool closed, and fails every waiter once nothing is left to serve it", async () => {
    // A close while one call waits out a retry and another waits for the connection.
    const clock = new HeldClock(START);
    const client = pool(fakeServer([notAvailable(), "open"]), clock, { maxConnections: 1 });
    const first = client.query("select 1").catch((error: unknown) => error);
    const second = client.query("select 2").catch((error: unknown) => error);
    await settle();
    await client.close();
    expect(((await first) as Error).message).toContain("the connector was closed");
    expect(((await second) as Error).message).toContain("the connector was closed");
    expect(clock.pending()).toEqual([]);

    // A connection whose login completes after the close is closed, never left open.
    const inner = fakeServer();
    let release: () => void = () => undefined;
    const held = createMssqlPool(
      () =>
        new Promise<MssqlSession>((resolve) => {
          release = () => resolve(inner.open());
        }),
      { maxConnections: 1, clock, database: "listings", warn: SILENT_VOICE.warn },
    );
    const late = held.query("select 1").catch((error: unknown) => error);
    await settle();
    const closing = held.close();
    release();
    await closing;
    expect(((await late) as Error).message).toContain("the connector was closed");
    expect(inner.connections.map((one) => [one.closed, one.ran])).toEqual([
      [true, [...SESSION_STATEMENTS]],
    ]);

    // A pool of one whose only open fails for good: the waiter behind it gets the same error.
    const refused = wrongPassword();
    const lone = pool(fakeServer([refused]), new FakeClock(START), { maxConnections: 1 });
    const results = await Promise.all([
      lone.query("select 1").catch((error: unknown) => error),
      lone.query("select 2").catch((error: unknown) => error),
    ]);
    expect(results).toEqual([refused, refused]);
  });
});

describe("the pool never hands out a broken idle connection", () => {
  it("drops an idle connection the server ended, opens another in its place, and keeps its size", async () => {
    const server = fakeServer();
    const client = pool(server, new FakeClock(START), { maxConnections: 1 });
    expect(await client.query("select 1")).toEqual([{ on: 1 }]);
    // A reconfiguration ends the idle connection while it waits in the pool.
    const [first] = server.connections;
    if (first === undefined) throw new Error("no connection opened");
    first.broken = true;
    // A pool of one opens the new one at once: the dead one no longer counts.
    expect(await client.query("select 2")).toEqual([{ on: 2 }]);
    expect(first.closed).toBe(true);
    expect(first.ran).toEqual([...SESSION_STATEMENTS, "select 1"]);
    expect(server.connections).toHaveLength(2);
    // The new one is idle and handed out again, never a third opened.
    expect(await client.query("select 3")).toEqual([{ on: 2 }]);
    expect(server.connections).toHaveLength(2);
    await client.close();
    expect(server.connections.map((one) => one.closed)).toEqual([true, true]);
  });

  it("skips every broken idle connection before it opens one, never past its limit", async () => {
    const server = fakeServer();
    const client = pool(server, new FakeClock(START), { maxConnections: 2 });
    // Two connections in use at once, then both idle.
    await Promise.all([client.query("a"), client.transaction((query) => query("b"))]);
    expect(server.connections).toHaveLength(2);
    for (const connection of server.connections) {
      connection.broken = true;
    }
    await Promise.all([client.query("c"), client.query("d")]);
    // Both dead ones let go, two new ones: four in all, never more than two open.
    expect(server.connections.map((one) => one.closed)).toEqual([true, true, false, false]);
    expect(server.connections.slice(2).flatMap((one) => one.ran.slice(1))).toEqual(["c", "d"]);
    await client.close();
  });
});

describe("the watch and the Change Tracking lock session meet a temporary error", () => {
  const WAITING = "select top (@p2) j.[record_key] as record_key from";
  const VERSIONS = "select convert(nvarchar(20), change_tracking_current_version()) as now";

  /** A tracked table whose version stands still, so a tick is the lock and the announcement. */
  function trackedWorld(options: { lockFails?: () => Error | undefined } = {}) {
    const catalog = answer(installedWorld(LISTINGS, freshWorld(SQL_SERVER)));
    const saved = new Map<string, BackfillProgress>([[RUN, { cursor: "10", done: false }]]);
    const notes: string[] = [];
    const client = recordingClient({
      fail: (text) => (text === POLLER_LOCK ? options.lockFails?.() : undefined),
      answer: (text, params) => {
        if (text === POLLER_LOCK) return [{ held: 1 }];
        if (text.startsWith(VERSIONS)) return [{ now: "10", min: "0" }];
        if (text === MARK_QUERY) return [];
        if (text.startsWith(WAITING)) return [];
        return catalog(text, params);
      },
    });
    const clock = new FakeClock(START);
    const connector = createMssqlConnector(TRACKED, WORKER, {
      clock,
      connect: (url) => client.connect(url),
      cursors: {
        load: async (run) => saved.get(run),
        save: async (run, progress) => {
          saved.set(run, progress);
        },
      },
      warn: () => undefined,
      note: (line) => {
        notes.push(line);
      },
    });
    return { connector, notes, client };
  }

  it("reads the lock session's temporary error as a dropped connection, asked for again at the next tick", async () => {
    for (const error of [
      // The login on the lock's new connection, as tedious reports it.
      notAvailable(),
      cannotOpen(),
      // The pool of one's two minutes over.
      new MssqlUnavailableError("the database listings is not available yet", 40613, {
        cause: notAvailable(),
      }),
      // The lock's statement itself answered busy (severity 20), or short of resources (16).
      busy(),
      statementError("Cannot process request. Not enough resources to process request.", 49918, 16),
    ]) {
      let failing = true;
      const { connector, notes } = trackedWorld({
        lockFails: () => {
          if (!failing) return undefined;
          failing = false;
          return error;
        },
      });
      const tracked = (await connector).tracked;
      await expect(tracked?.poll()).resolves.toBeUndefined();
      expect(tracked?.polling()).toBe(false);
      expect(notes.at(-1)).toBe(
        `listings: the connection that held this worker's lock on polling Change Tracking for dbo.listings was lost (${error.message}); this worker claims only for this tick and asks for the lock again on a new connection at the next`,
      );
      expect(notes.join("\n")).not.toContain("disabled");
      expect(notes.join("\n")).not.toContain("password");
      await tracked?.poll();
      expect(tracked?.polling()).toBe(true);
    }
  });

  it("still ends the watch at once on a wrong password, in today's words", async () => {
    const { connector } = trackedWorld({ lockFails: wrongPassword });
    await expect((await connector).tracked?.poll()).rejects.toThrow(
      "listings: the worker login could not log in again on the connection that holds the lock on polling Change Tracking for dbo.listings (Login failed for user 'facetdb_worker'.); the login may be disabled or its password changed: check the login and the password in LISTINGS_URL, then start the worker again",
    );
  });

  it("@timing goes on past a statement's temporary error, and ends after two minutes of them in words that say so", async () => {
    const catalog = answer(installedWorld(LISTINGS, freshWorld(SQL_SERVER)));
    let busyTicks = 3;
    let always = false;
    const client = recordingClient({
      fail: (text) => {
        if (!text.startsWith(WAITING)) return undefined;
        if (always) return busy();
        if (busyTicks > 0) {
          busyTicks -= 1;
          return busy();
        }
        return undefined;
      },
      answer: (text, params) =>
        text.startsWith(WAITING) ? [{ record_key: "7" }] : catalog(text, params),
    });
    const clock = new FakeClock(START);
    const connector = await createMssqlConnector(LISTINGS, WORKER, {
      clock,
      connect: (url) => client.connect(url),
      ...SILENT_VOICE,
    });
    const watch = connector.watch()[Symbol.asyncIterator]();
    // Three busy ticks, then the key: the watch went on.
    expect((await watch.next()).value).toEqual(["7"]);
    expect(clock.sleeps).toEqual([1_000, 1_000, 1_000]);

    always = true;
    const ended = await watch.next().catch((error: unknown) => error);
    expect(ended).toBeInstanceOf(MssqlUnavailableError);
    expect((ended as Error).message).toBe(
      "the database listings is too busy to take a connection (Azure SQL, SQL Server error 40501): temporary, but still so after 2 minutes of retries",
    );
    // From the first busy tick of the run (after the poll that followed the key) to the one that
    // gave up: two minutes on the clock.
    expect(clock.sleeps.slice(4).reduce((sum, ms) => sum + ms, 0)).toBe(TEMPORARY_WINDOW_MS);
    await connector.close();
  });

  it("ends the watch at once on an error that is not temporary, as before", async () => {
    const catalog = answer(installedWorld(LISTINGS, freshWorld(SQL_SERVER)));
    const client = recordingClient({
      fail: (text) =>
        text.startsWith(WAITING) ? statementError("Invalid object name", 208, 16) : undefined,
      answer: (text, params) => catalog(text, params),
    });
    const connector = await createMssqlConnector(LISTINGS, WORKER, {
      clock: new FakeClock(START),
      connect: (url) => client.connect(url),
      ...SILENT_VOICE,
    });
    await expect(connector.watch()[Symbol.asyncIterator]().next()).rejects.toThrow(
      "Invalid object name",
    );
    await connector.close();
  });
});

describe("the stop and the clock reach the pool", () => {
  it("passes the worker's clock, its stop and its warn from open to both pools", async () => {
    const seen: MssqlPoolOptions[] = [];
    const catalog = answer(installedWorld(LISTINGS, freshWorld(SQL_SERVER)));
    const client = recordingClient({
      answer: (text, params) => (text === POLLER_LOCK ? [{ held: 1 }] : catalog(text, params)),
    });
    const engine = createMssqlEngine({
      pool: (url, options) => {
        seen.push(options);
        return client.connect(url);
      },
    });
    const clock = new FakeClock(START);
    const stopSignal = () => new AbortController().signal;
    const options: OpenOptions = {
      clock,
      allowInsecure: false,
      storeShared: false,
      stopSignal,
      warn: () => undefined,
      note: () => undefined,
    };
    await (await engine.open(TRACKED, WORKER, options)).close();
    expect(seen.map((one) => [one.maxConnections, one.clock, one.stopSignal, one.warn])).toEqual([
      [10, clock, stopSignal, options.warn],
      [1, clock, stopSignal, options.warn],
    ]);
  });
});

describe("doctor meets a temporary error", () => {
  /** A clock doctor may read but never wait on: a wait here would be a retry. */
  const NO_WAIT: Clock = {
    now: () => START,
    sleep: () => Promise.reject(new Error("doctor waited")),
  };

  async function doctorOn(error: Error) {
    const client = recordingClient({ fail: () => error });
    const engine = createMssqlEngine({ connect: client.connect });
    return engine.doctor(LISTINGS, WORKER, {
      clock: NO_WAIT,
      allowInsecure: false,
      storeShared: false,
    });
  }

  it("fails the database check in the connector's words, saying to try again, without waiting", async () => {
    const [database, next] = await doctorOn(notAvailable());
    expect(database).toEqual({
      name: "database",
      status: "fail",
      detail:
        '"listings": the database 127.0.0.1:1433/listings is not available yet (Azure SQL reconfiguring, or a serverless database resuming; SQL Server error 40613)',
      fix: "this is temporary: run facetdb doctor again in a minute",
      unreachable: true,
    });
    expect(next).toEqual({
      name: "version",
      status: "skip",
      detail: "not checked: the database check could not finish",
    });
    const [named] = await doctorOn(cannotOpen());
    expect(named?.detail).toBe(
      '"listings": the worker login cannot open the database 127.0.0.1:1433/listings (SQL Server error 4060): it is not available yet (Azure SQL reconfiguring, or a serverless database resuming), its name in the connection string is wrong, or the login has no user in it',
    );
    expect(named?.fix).toBe(
      "run facetdb doctor again in a minute; if it still fails, check the database name in LISTINGS_URL and that the worker login has a user in that database (run facetdb migrate to make it)",
    );
  });

  it("keeps today's words for a wrong password", async () => {
    const [database] = await doctorOn(wrongPassword());
    expect(database?.detail).toBe(
      '"listings": 127.0.0.1:1433/listings could not be reached as the worker login: Login failed for user […].',
    );
    expect(database?.fix).toBe(
      "check the host, port, database and worker password in LISTINGS_URL, and that the server lets this machine connect",
    );
  });
});
