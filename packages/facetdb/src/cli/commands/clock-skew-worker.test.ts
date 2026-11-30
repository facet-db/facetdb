import type { ModelProvider } from "@facetdb/core";
import { createFakeProvider, type FakeProvider } from "@facetdb/model";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { facetdb, noul, type ProjectConfig } from "../../config/index.ts";
import { CLOCK_FIX, readStoreClock, STOPPING_LINE, STORE_CLOCK_SQL } from "../clock-skew.ts";
import { sharePools } from "../pools.ts";
import { docsLink, type HttpHandler, runInProcess } from "../program.ts";
import {
  createPgliteWorld,
  createStore,
  migrate,
  type PgliteWorld,
  postgresEngines,
  resetPgliteWorld,
  type SqlClient,
  SteppedClock,
  type Store,
  TEST_SECRET,
} from "../testing.ts";
import { projectRef, questionSetOf } from "./database.ts";
import { COMMANDS } from "./index.ts";

/**
 * `facetdb worker` against the store's clock (the judgement itself is clock-skew.test.ts). PGlite
 * holds the source and the store; the commands' connect answers `clock_timestamp()` with the test's
 * stepped clock, `storeAhead` ms on, and the worker reads it with the production statement
 * (`readStoreClock`), as the process does. In step it runs; 10 seconds off it warns and runs; 31
 * seconds off it refuses to start before any source opens; a running worker whose beat finds 31
 * seconds stops as on a stop signal, and its restart refuses before it claims. Last, the statement
 * on PGlite itself: an instant whatever the time zone, `clock_timestamp()` and never `now()`.
 */

const SECOND = 1_000;
const START = 1_700_000_000_000;
/** `START` as every clock line writes an instant. */
const START_UTC = "2023-11-14 22:13:20 UTC";

const WORKER_URL = "postgres://facetdb_worker:worker-password@localhost:5432/app";
const PROJECT_DIR = "/work/listings-app";
const PROJECT = projectRef(PROJECT_DIR).id;

const LISTINGS = {
  name: "listings",
  database: WORKER_URL,
  table: "listings",
  read: ["id", "title"],
  questions: { is_scam: noul("Is this listing a scam?") },
};

const config: ProjectConfig = facetdb({ model: "jev-1.14.0", sources: [LISTINGS] });

let world: PgliteWorld;
let store: Store;
let clock: SteppedClock;
let provider: FakeProvider;
/** How far the store's clock is ahead of the worker's, in ms; negative: behind. */
let storeAhead = 0;
/** Whether the store answers a read of its clock, or never does. */
let storeClockRead: "answers" | "hangs" | "held" = "answers";
/** A held read of the store's clock, answered when the clean stop removes the heartbeat row. */
let heldRead: ((rows: readonly Record<string, unknown>[]) => void) | undefined;
let heldAnswered = false;
/** How long a read of the store's clock takes there and back, on the test's clock. */
let slowTripMs = 0;

beforeAll(async () => {
  world = await createPgliteWorld();
});

afterAll(async () => {
  await world.close();
});

beforeEach(async () => {
  storeAhead = 0;
  storeClockRead = "answers";
  heldRead = undefined;
  heldAnswered = false;
  slowTripMs = 0;
  clock = new SteppedClock(START);
  store = await createStore({ pglite: world.db, secret: TEST_SECRET, clock });
  provider = createFakeProvider({ defaults: { noul: 0.01 } });
  await world.client.query("create table public.listings (id text primary key, title text)");
  const [source] = config.sources;
  if (source === undefined) {
    throw new Error("the test config has a source");
  }
  const installed = await migrate({
    adminUrl: "pglite://admin",
    connect: world.connect,
    print: () => undefined,
    plan: {
      source: { table: "listings", schema: "public", onChange: "reset", storage: "inline" },
      questionSet: questionSetOf(config, source),
      project: projectRef(PROJECT_DIR),
      workerPassword: "worker-password",
    },
  });
  if (!installed.ok) {
    throw new Error(installed.reason);
  }
});

afterEach(async () => {
  await store.close();
  await resetPgliteWorld(world);
});

/** The worker's reads of the store's clock: the production statement, as recorded. */
const isClockRead = (text: string) => text.startsWith("select (extract(epoch from");
/** A claim of jobs, the loop's or one record's (packages/postgres/src/sql/jobs.ts). */
const isClaim = (text: string) => text.includes("claimed_by = $2");

/** One client whose `clock_timestamp()` is the test's clock, `storeAhead` ms on, and its refusals. */
function throughTheTest(
  client: SqlClient,
  record: string[] | undefined,
  refuse: ((text: string) => string | undefined) | undefined,
): SqlClient {
  return {
    ...client,
    query: (text, params) => {
      record?.push(text);
      const refused = refuse?.(text);
      if (refused !== undefined) {
        return Promise.reject(new Error(refused));
      }
      if (isClockRead(text) && storeClockRead === "hangs") {
        return new Promise(() => undefined);
      }
      if (isClockRead(text) && storeClockRead === "held") {
        return new Promise((answer) => {
          heldRead = answer;
        });
      }
      // The clean stop's removal of the heartbeat row comes after the loops settled: a held read of
      // the store's clock answers now, a minute behind, and the removal waits a turn for its look.
      if (
        text.trim().startsWith("delete from facetdb.worker_heartbeats") &&
        heldRead !== undefined
      ) {
        const answer = heldRead;
        heldRead = undefined;
        answer([{ at: String(clock.now() + 60 * SECOND) }]);
        heldAnswered = true;
        return new Promise<void>((turn) => setImmediate(turn)).then(() =>
          client.query(text, params),
        );
      }
      if (isClockRead(text) && slowTripMs > 0) {
        // The store answers in the middle of a slow round trip, on the test's clock.
        clock.advance(slowTripMs / 2);
        const answered = client.query(
          text.replaceAll(
            "clock_timestamp()",
            `to_timestamp(${clock.now() + storeAhead}::double precision / 1000)`,
          ),
          params,
        );
        return answered.then((rows) => {
          clock.advance(slowTripMs / 2);
          return rows;
        });
      }
      return client.query(
        text.replaceAll(
          "clock_timestamp()",
          `to_timestamp(${clock.now() + storeAhead}::double precision / 1000)`,
        ),
        params,
      );
    },
  };
}

function run(
  argv: readonly string[],
  options: {
    readonly stop?: AbortSignal;
    readonly record?: string[];
    readonly refuse?: (text: string) => string | undefined;
    readonly provider?: ModelProvider;
    readonly config?: ProjectConfig;
    /** Hears the HTTP surface's handler once it listens. */
    readonly served?: (handler: HttpHandler) => void;
  } = {},
) {
  const connect = sharePools((url, connectOptions) =>
    throughTheTest(world.connect(url, connectOptions), options.record, options.refuse),
  );
  return runInProcess(
    argv,
    {
      projectDir: PROJECT_DIR,
      env: {
        FACETDB_SECRET: TEST_SECRET,
        DATABASE_URL: "postgres://localhost:5432/facetdb",
        TYPESAFE_API_KEY: "ts-test-key",
      },
      osUser: () => "alex",
      loadConfig: () => Promise.resolve(options.config ?? config),
      engines: postgresEngines(connect),
      connect,
      // The store's clock as the process reads it: `clock_timestamp()`, which the connect sets.
      storeClock: readStoreClock,
      store: (storeOptions) =>
        storeOptions?.connect === undefined
          ? Promise.resolve({ ...store, close: () => Promise.resolve() })
          : createStore({
              url: "postgres://localhost:5432/facetdb",
              pgHost: undefined,
              connect: storeOptions.connect,
              secret: TEST_SECRET,
              clock,
            }),
      provider: () => options.provider ?? provider,
      clock,
      random: () => 0.5,
      webhookFetch: () => Promise.reject(new Error("no webhook is queued in these tests")),
      serve: (handler, port) => {
        options.served?.(handler);
        return Promise.resolve({ port, close: () => Promise.resolve() });
      },
      stopSignal: () => options.stop ?? new AbortController().signal,
    },
    COMMANDS,
  );
}

async function heartbeatRows(): Promise<readonly string[]> {
  const found = await world.client.query(
    "select worker from facetdb.worker_heartbeats where project = $1",
    [PROJECT],
  );
  return found.map((row) => String(row["worker"]));
}

async function jobs(): Promise<readonly { key: string; claimedBy: string | null }[]> {
  const found = await world.client.query(
    "select record_key, claimed_by from facetdb.jobs order by record_key",
  );
  return found.map((row) => ({
    key: String(row["record_key"]),
    claimedBy: row["claimed_by"] === null ? null : String(row["claimed_by"]),
  }));
}

async function decisionsFor(key: string): Promise<number> {
  const found = await world.client.query(
    "select count(*)::int as n from facetdb.decisions where record_key = $1",
    [key],
  );
  return Number(found[0]?.["n"]);
}

const REFUSAL_31_BEHIND = (here: string, there: string) =>
  `error: this machine's clock is 31.0 seconds behind the store's (this machine ${here}, the store ${there}); a worker more than 30 seconds off could take jobs another worker still holds\nfix: ${CLOCK_FIX}\nsee: ${docsLink("clock")}\n`;

describe("facetdb worker against the store's clock", () => {
  it("in step, it starts and answers with no clock line, and reads the store's clock_timestamp() before the source opens", async () => {
    await world.client.query("insert into public.listings (id, title) values ('r1', 'A red car')");
    const statements: string[] = [];

    const result = await run(["worker", "--once", "--no-http"], { record: statements });

    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("listings: answered r1");
    expect(result.stdout).not.toContain("clock");
    const firstRead = statements.findIndex(isClockRead);
    const firstClaim = statements.findIndex(isClaim);
    expect(firstRead).toBeGreaterThanOrEqual(0);
    expect(firstClaim).toBeGreaterThan(firstRead);
    expect(statements[firstRead]).toBe(STORE_CLOCK_SQL);
  });

  it("10 seconds ahead of the store's, it warns once with both times in UTC and the fix, and runs", async () => {
    storeAhead = -10 * SECOND;
    await world.client.query("insert into public.listings (id, title) values ('r1', 'A red car')");

    const result = await run(["worker", "--once", "--no-http"]);

    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("listings: answered r1");
    const warnings = result.stdout.split("\n").filter((text) => text.startsWith("warning:"));
    // The start's reading and the first beat's: the same difference, said once.
    expect(warnings).toEqual([
      `warning: this machine's clock is 10.0 seconds ahead of the store's (this machine ${START_UTC}, the store 2023-11-14 22:13:10 UTC); the worker stops past 30 seconds. Fix: ${CLOCK_FIX}.`,
    ]);
  });

  it("31 seconds behind the store's, it refuses to start before any source opens: no claim, no heartbeat row, exit 1", async () => {
    storeAhead = 31 * SECOND;
    await world.client.query("insert into public.listings (id, title) values ('r1', 'A red car')");
    const statements: string[] = [];

    const result = await run(["worker", "--no-http"], { record: statements });

    expect(result.code).toBe(1);
    expect(result.stderr).toBe(REFUSAL_31_BEHIND(START_UTC, "2023-11-14 22:13:51 UTC"));
    expect(result.stdout).not.toContain("Worker running");
    // The read is the start's first statement after the store opened, and nothing follows it: the
    // source unopened, nothing claimed, no heartbeat row, no project or source registered.
    const firstRead = statements.findIndex(isClockRead);
    expect(firstRead).toBeGreaterThanOrEqual(0);
    expect(statements.slice(firstRead).every(isClockRead)).toBe(true);
    expect(statements.filter(isClaim)).toEqual([]);
    expect(statements.filter((text) => text.includes("worker_heartbeats"))).toEqual([]);
    expect(await jobs()).toEqual([{ key: expect.stringContaining("r1"), claimedBy: null }]);
    expect(await heartbeatRows()).toEqual([]);
    expect(clock.pending()).toEqual([]);
  });

  it("@timing a running worker whose beat finds 31 seconds stops as on a stop signal: its batch settles, claims are released, it exits 1 in the same words, and a restart refuses before it claims", async () => {
    await world.client.query("insert into public.listings (id, title) values ('r1', 'A red car')");
    // The model is slow: the pass in hand holds r1's claim while the beat finds the clock off.
    let asked = 0;
    let answer: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const slow: ModelProvider = {
      ask: async (request) => {
        asked += 1;
        await gate;
        return provider.ask(request);
      },
    };
    const statements: string[] = [];
    const running = run(["worker", "--no-http"], { provider: slow, record: statements });
    await vi.waitFor(() => expect(asked).toBe(1), { timeout: 10_000 });
    expect(await jobs()).toEqual([
      { key: expect.stringContaining("r1"), claimedBy: expect.stringMatching(/^worker-/) },
    ]);

    storeAhead = 31 * SECOND;
    const readsBefore = statements.filter(isClockRead).length;
    // The next beat: the watch's sleep ends, it saves its row and reads the store's clock.
    await vi.waitFor(() => expect(clock.pending()).toContain(START + 15 * SECOND), {
      timeout: 10_000,
    });
    clock.advance(15 * SECOND);
    await vi.waitFor(
      () => expect(statements.filter(isClockRead).length).toBeGreaterThan(readsBefore),
      { timeout: 10_000 },
    );
    // The batch in hand settles: its one record answered and written, once.
    answer();
    const result = await running;

    expect(result.code).toBe(1);
    expect(result.stdout).toContain(`${STOPPING_LINE}\n`);
    expect(result.stdout).toContain("listings: answered r1");
    expect(result.stdout).toContain("Stopped: every claim was settled.");
    expect(result.stdout.indexOf(STOPPING_LINE)).toBeLessThan(
      result.stdout.indexOf("Stopped: every claim was settled."),
    );
    expect(result.stderr).toBe(
      REFUSAL_31_BEHIND("2023-11-14 22:13:35 UTC", "2023-11-14 22:14:06 UTC"),
    );
    expect(asked).toBe(1);
    expect(await jobs()).toEqual([]);
    expect(await decisionsFor("r1")).toBe(1);
    // Its row stays for the others to raise, as a worker that ends in an error leaves it.
    const [left] = await heartbeatRows();
    expect(left).toMatch(/^worker-/);
    // The watch ended with the stop: no next beat waits on the clock.
    expect(clock.pending()).not.toContain(START + 30 * SECOND);

    // A supervisor restarts it: the start refuses before it claims anything, and saves no row.
    await world.client.query("insert into public.listings (id, title) values ('r2', 'A blue van')");
    const again = await run(["worker", "--no-http"], { provider: slow });
    expect(again.code).toBe(1);
    expect(again.stderr).toBe(
      REFUSAL_31_BEHIND("2023-11-14 22:13:35 UTC", "2023-11-14 22:14:06 UTC"),
    );
    expect(await jobs()).toEqual([{ key: expect.stringContaining("r2"), claimedBy: null }]);
    expect(await heartbeatRows()).toEqual([left]);
    expect(asked).toBe(1);
  });

  it("@timing a check call that reaches a worker stopping for its clock claims nothing: the record waits in the queue", async () => {
    const withApi: ProjectConfig = facetdb({
      model: "jev-1.14.0",
      sources: [
        LISTINGS,
        {
          name: "tickets",
          api: true,
          read: ["subject"],
          questions: { urgent: noul("Is this ticket urgent?") },
        },
      ],
    });
    const { secret: apiKey } = await store.apiKeys.create(PROJECT, "test");
    await world.client.query("insert into public.listings (id, title) values ('r1', 'A red car')");
    let asked = 0;
    let answer: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const slow: ModelProvider = {
      ask: async (request) => {
        asked += 1;
        await gate;
        return provider.ask(request);
      },
    };
    let handler: HttpHandler | undefined;
    const statements: string[] = [];
    const running = run(["worker"], {
      config: withApi,
      provider: slow,
      record: statements,
      served: (served) => {
        handler = served;
      },
    });
    // The listings pass in hand holds the worker open while the beat stops it.
    await vi.waitFor(() => expect(asked).toBe(1), { timeout: 10_000 });
    storeAhead = 31 * SECOND;
    const readsBefore = statements.filter(isClockRead).length;
    await vi.waitFor(() => expect(clock.pending()).toContain(START + 15 * SECOND), {
      timeout: 10_000,
    });
    clock.advance(15 * SECOND);
    await vi.waitFor(
      () => expect(statements.filter(isClockRead).length).toBeGreaterThan(readsBefore),
      { timeout: 10_000 },
    );
    const claimsBefore = statements.filter(isClaim).length;

    const response = await handler?.(
      new Request("http://127.0.0.1:4040/v1/check", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          source: "tickets",
          id: "T-1",
          record: { subject: "Charged twice" },
        }),
      }),
      { remoteAddress: "127.0.0.1" },
    );

    // The check API's answer for a record not ready yet, which a client calls again.
    expect(response?.status).toBe(503);
    expect(await response?.json()).toMatchObject({ error: { code: "answer_pending" } });
    // Stored and queued by the check call, never claimed nor asked: another worker answers it.
    expect(statements.filter(isClaim).length).toBe(claimsBefore);
    expect(asked).toBe(1);
    expect((await jobs()).find((job) => job.key.includes("T-1"))).toEqual({
      key: expect.stringContaining("T-1"),
      claimedBy: null,
    });
    answer();
    const result = await running;
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("31.0 seconds behind the store's");
  });

  it("@timing beats stay on their 15 seconds while the store's clock read hangs, and a stop during the hanging read exits at once", async () => {
    const stop = new AbortController();
    const statements: string[] = [];
    const running = run(["worker", "--no-http"], { stop: stop.signal, record: statements });
    await vi.waitFor(async () => expect(await heartbeatRows()).toHaveLength(1), {
      timeout: 10_000,
    });
    // The start's read and the first beat's look have answered; from now on none does.
    await vi.waitFor(() => expect(statements.filter(isClockRead)).toHaveLength(2), {
      timeout: 10_000,
    });
    storeClockRead = "hangs";
    const beatAt = async () => {
      const found = await world.client.query(
        "select at::text as at from facetdb.worker_heartbeats where project = $1",
        [PROJECT],
      );
      return Number(found[0]?.["at"]);
    };
    for (let beat = 1; beat <= 4; beat += 1) {
      await vi.waitFor(() => expect(clock.pending()).toContain(START + beat * 15 * SECOND), {
        timeout: 10_000,
      });
      clock.advance(15 * SECOND);
      await vi.waitFor(async () => expect(await beatAt()).toBe(START + beat * 15 * SECOND), {
        timeout: 10_000,
      });
    }
    // One look at a time: beat 1's hangs; beats 2 and 4 start none; at beat 3 it is 30 seconds old,
    // given up, and another starts.
    expect(statements.filter(isClockRead)).toHaveLength(2 + 2);
    stop.abort();
    const result = await running;
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("Stopped: every claim was settled.");
    expect(await heartbeatRows()).toEqual([]);
  });

  it("@timing a look that answers after the loops settled prints nothing: no stop after Stopped, and the clean stop stands", async () => {
    const stop = new AbortController();
    const statements: string[] = [];
    const running = run(["worker", "--no-http"], { stop: stop.signal, record: statements });
    await vi.waitFor(() => expect(statements.filter(isClockRead)).toHaveLength(2), {
      timeout: 10_000,
    });
    // The next beat's look is held until the clean stop removes the row.
    storeClockRead = "held";
    await vi.waitFor(() => expect(clock.pending()).toContain(START + 15 * SECOND), {
      timeout: 10_000,
    });
    clock.advance(15 * SECOND);
    await vi.waitFor(() => expect(heldRead).toBeDefined(), { timeout: 10_000 });
    stop.abort();
    const result = await running;

    // The held look answered a minute behind, after the loops settled: it said and stopped nothing.
    expect(heldAnswered).toBe(true);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("Stopped: every claim was settled.");
    expect(result.stdout).not.toContain(STOPPING_LINE);
    expect(result.stderr).toBe("");
    expect(await heartbeatRows()).toEqual([]);
  });

  it("a store too slow at the start to compare clocks with lets the worker start, with one note that blames the store", async () => {
    // In step, through 70-second round trips: anything from -35 to 35 seconds, unsure of 30.
    slowTripMs = 70 * SECOND;
    await world.client.query("insert into public.listings (id, title) values ('r1', 'A red car')");

    const result = await run(["worker", "--once", "--no-http"]);

    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("listings: answered r1");
    expect(result.stdout.split("\n").filter((text) => text.startsWith("note: the store"))).toEqual([
      "note: the store took 70.0 seconds to answer, too slow to compare its clock with this machine's (this machine's clock reads 0.0 seconds ahead of the store's, give or take 35.0 seconds); the worker goes on and compares them again as it runs. If it lasts, check the store: its load, a failover, a paused serverless database.",
    ]);
    expect(result.stdout).not.toContain("time sync");
  });

  it("a read of the store's clock that fails after a beat is a line with the connection string hidden, and the worker answers all the same", async () => {
    await world.client.query("insert into public.listings (id, title) values ('r1', 'A red car')");
    let clockReads = 0;
    const result = await run(["worker", "--once", "--no-http"], {
      refuse: (text) => {
        if (!isClockRead(text)) {
          return undefined;
        }
        clockReads += 1;
        // The start's read answers; the first beat's does not.
        return clockReads === 1 ? undefined : `could not connect to ${WORKER_URL}: reset`;
      },
    });

    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("listings: answered r1");
    expect(result.stdout).toMatch(
      /worker clock: the store's clock could not be read: could not connect to \S*\[hidden\]\S*: reset/,
    );
    for (const secret of ["worker-password", "facetdb_worker"]) {
      expect(result.stdout + result.stderr).not.toContain(secret);
    }
  });

  it("a start whose read of the store's clock fails exits non-zero with the connection string hidden, and claims nothing", async () => {
    await world.client.query("insert into public.listings (id, title) values ('r1', 'A red car')");
    const result = await run(["worker", "--no-http"], {
      refuse: (text) =>
        isClockRead(text) ? `could not connect to ${WORKER_URL}: refused` : undefined,
    });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("refused");
    expect(result.stdout + result.stderr).not.toContain("worker-password");
    expect(await jobs()).toEqual([{ key: expect.stringContaining("r1"), claimedBy: null }]);
    expect(await heartbeatRows()).toEqual([]);
  });
});

describe("the store's clock as Postgres gives it", () => {
  it("is an instant whatever the session's time zone, and clock_timestamp() moves inside a transaction where now() stands still", async () => {
    const machine = Date.now();
    for (const zone of ["Pacific/Kiritimati", "Pacific/Pago_Pago", "UTC"]) {
      await world.client.query(`set time zone '${zone}'`);
      const at = await readStoreClock(world.client);
      // PGlite's clock is this machine's: a zone that leaked into the instant would be hours off.
      expect(Math.abs(at - machine)).toBeLessThan(60 * SECOND);
    }
    await world.client.query("reset time zone");
    await world.client.transaction(async (query) => {
      const [began] = await query("select (extract(epoch from now()) * 1000)::text as at");
      await query("select pg_sleep(0.05)");
      const at = await readStoreClock({ query });
      expect(at - Number(began?.["at"])).toBeGreaterThanOrEqual(40);
    });
  });
});
