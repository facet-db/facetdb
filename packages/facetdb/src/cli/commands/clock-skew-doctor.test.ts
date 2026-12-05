import type { DoctorCheckName } from "@facetdb/core";
import { FakeEngine } from "@facetdb/core/testing";
import { createFakeProvider } from "@facetdb/model";
import { describe, expect, it, vi } from "vitest";
import { facetdb, noul } from "../../config/index.ts";
import { CLOCK_FIX, readStoreClock, STORE_CLOCK_SQL } from "../clock-skew.ts";
import { lazyEngine } from "../engines.ts";
import { docsLink, type EngineEntry, runInProcess } from "../program.ts";
import {
  CURRENT_STORE,
  ownSession,
  type SqlClient,
  type SqlConnect,
  SteppedClock,
  sessionNumbers,
  storeAtVersions,
} from "../testing.ts";
import { DOCTOR_STEP_MS } from "./doctor.ts";
import { COMMANDS } from "./index.ts";

/**
 * `facetdb doctor`'s `clock` check, the worker's judgement (clock-skew.test.ts) read by the store
 * door: ok, warn past 5 seconds, fail past 30, beside the worker's heartbeat line in the one-list
 * report and in the `store:` group, in `--json` too; skipped in the name of the line that already
 * failed to reach the store; bounded by the step's 10 seconds. A fake engine answers for the
 * source, a handwritten store for the store, the stepped clock for both.
 */

const SECOND = 1_000;
const START = 1_700_000_000_000;
/** `START` as every clock line writes an instant. */
const START_UTC = "2023-11-14 22:13:20 UTC";
const PROJECT_DIR = "/work/listings-app";

type SqlQuery = SqlClient["query"];

const SOURCE_URL =
  "postgres://facetdb_worker:s3cret-worker-password@db.example.com:5432/app?sslmode=require";
const STORE_URL =
  "postgres://facetdb_store:s3cret-store-password@store.example.com:5432/facetdb?sslmode=require";
const DOCTOR_SECRET = "a-long-random-secret-for-doctor-tests";
const MODEL_KEY = "tsk-s3cret-model-key";

const ENGINE_NAMES: readonly DoctorCheckName[] = [
  "database",
  "pooler",
  "capture",
  "install",
  "worker",
];
const ENGINE_CHECKS = ENGINE_NAMES.map((name) => ({ name, looksAt: `checks ${name}` }));

/**
 * A Postgres engine whose checks pass. Its `worker` line is the heartbeat as the engine reads it in
 * a store that is the source's own database; with `heartbeat: false` it leaves the read to the store
 * door.
 */
function engineEntry(options: { readonly heartbeat?: boolean } = {}): EngineEntry {
  return lazyEngine("postgres", () =>
    Promise.resolve(
      new FakeEngine({
        name: "postgres",
        schemes: ["postgres", "postgresql"],
        checks: ENGINE_CHECKS,
        doctor: () => [
          { name: "database", status: "ok", detail: "logged in as facetdb_worker" },
          { name: "pooler", status: "ok", detail: "prepared statements stay on one session" },
          { name: "capture", status: "ok", detail: "the trigger is in place" },
          { name: "install", status: "ok", detail: "answer columns are in place" },
          options.heartbeat === false
            ? { name: "worker", status: "skip", detail: "read by the store door" }
            : { name: "worker", status: "ok", detail: "the last heartbeat was 30 seconds ago" },
        ],
      }),
    ),
  );
}

/**
 * The store's driver: a current store with a heartbeat 30 seconds old, whose `clock_timestamp()`
 * is `ahead` ms from the doctor's clock; `clockRead` scripts the clock read instead when given.
 */
function doctorStore(
  doctorClock: SteppedClock,
  ahead: () => number,
  clockRead?: () => Promise<readonly Record<string, unknown>[]>,
): { readonly connect: SqlConnect; readonly opened: string[] } {
  const opened: string[] = [];
  const session = sessionNumbers();
  const versions = storeAtVersions(CURRENT_STORE);
  return {
    opened,
    connect: (url, options) => {
      opened.push(url);
      const base = versions(url, options);
      const query: SqlQuery = (text, params) => {
        if (text === STORE_CLOCK_SQL) {
          return clockRead?.() ?? Promise.resolve([{ at: String(doctorClock.now() + ahead()) }]);
        }
        if (text.startsWith("select at::text as at from facetdb.heartbeats")) {
          return Promise.resolve([{ at: String(doctorClock.now() - 30 * SECOND) }]);
        }
        return base.query(text, params);
      };
      return ownSession({ ...base, query }, session());
    },
  };
}

function doctorRun(
  doctorClock: SteppedClock,
  connect: SqlConnect,
  env: Readonly<Record<string, string>>,
  argv: readonly string[] = ["--offline"],
  engine: EngineEntry = engineEntry(),
) {
  return runInProcess(
    ["doctor", ...argv],
    {
      projectDir: PROJECT_DIR,
      env,
      loadConfig: () =>
        Promise.resolve(
          facetdb({
            model: "jev-1.14.0",
            sources: [
              {
                name: "listings",
                database: SOURCE_URL,
                table: "listings",
                read: ["title"],
                questions: { is_scam: noul("Is this listing a scam?") },
              },
            ],
          }),
        ),
      engines: [engine],
      connect,
      storeClock: readStoreClock,
      provider: () => createFakeProvider({ defaults: { noul: 0.9 } }),
      clock: doctorClock,
      random: () => 0.5,
    },
    COMMANDS,
  );
}

/** The store is the source's own database: one list, the clock beside the heartbeat. */
const ONE_LIST = {
  DATABASE_URL: SOURCE_URL,
  FACETDB_SECRET: DOCTOR_SECRET,
  TYPESAFE_API_KEY: MODEL_KEY,
};
/** The store elsewhere: the clock in the `store:` group. */
const GROUPED = {
  DATABASE_URL: STORE_URL,
  FACETDB_SECRET: DOCTOR_SECRET,
  TYPESAFE_API_KEY: MODEL_KEY,
};

function printed(stdout: string): string[] {
  return stdout.split("\n").filter((text) => text !== "");
}

const DOCTOR_LINES = {
  ok: "ok    clock: this machine's clock and the store's are 0.2 seconds apart",
  warn: `warn  clock: this machine's clock is 6.0 seconds ahead of the store's (this machine ${START_UTC}, the store 2023-11-14 22:13:14 UTC); a worker here stops past 30 seconds Fix: ${CLOCK_FIX}. See ${docsLink("doctor-clock")}`,
  fail: `FAIL  clock: this machine's clock is 31.0 seconds behind the store's (this machine ${START_UTC}, the store 2023-11-14 22:13:51 UTC); a worker more than 30 seconds off could take jobs another worker still holds Fix: ${CLOCK_FIX}. See ${docsLink("doctor-clock")}`,
} as const;

describe("facetdb doctor's clock check", () => {
  const outcomes = [
    ["ok", 200, 0],
    ["warn", -6 * SECOND, 0],
    ["fail", 31 * SECOND, 1],
  ] as const;

  for (const [status, ahead, code] of outcomes) {
    it(`one-list report: ${status} beside the worker's heartbeat line, exit ${code}`, async () => {
      const doctorClock = new SteppedClock(START);
      const store = doctorStore(doctorClock, () => ahead);

      const result = await doctorRun(doctorClock, store.connect, ONE_LIST);

      expect(result.code, result.stderr).toBe(code);
      const lines = printed(result.stdout);
      const heartbeat = lines.findIndex((text) => text.startsWith("ok    worker heartbeat:"));
      expect(heartbeat).toBeGreaterThan(0);
      expect(lines[heartbeat + 1]).toBe(DOCTOR_LINES[status]);
      expect(lines.some((text) => text === "store:")).toBe(false);
      expect(result.stdout + result.stderr).not.toContain("s3cret");
    });

    it(`grouped report: ${status} in the store: group after the heartbeat, exit ${code}`, async () => {
      const doctorClock = new SteppedClock(START);
      const store = doctorStore(doctorClock, () => ahead);

      const result = await doctorRun(doctorClock, store.connect, GROUPED);

      expect(result.code, result.stderr).toBe(code);
      const lines = printed(result.stdout);
      const group = lines.slice(lines.indexOf("store:"));
      // A warning is a note, not a check: the total counts it out (doctor's rule).
      const total = {
        ok: "All 12 checks passed.",
        warn: "All 11 checks passed.",
        fail: "1 of 12 checks failed.",
      }[status];
      expect(group.map((text) => text.split(":")[0])).toEqual([
        "store",
        "ok    store",
        "ok    pooler",
        "ok    worker heartbeat",
        `${{ ok: "ok  ", warn: "warn", fail: "FAIL" }[status]}  clock`,
        "ok    FACETDB_SECRET",
        total,
      ]);
      expect(group[4]).toBe(DOCTOR_LINES[status]);
    });
  }

  it("--json carries the clock as a check, a warning or the failure the error names", async () => {
    type Body = {
      readonly checks?: readonly { id: string; status: string; group?: string }[];
      readonly warnings?: readonly { id: string; status: string; detail: string }[];
      readonly error?: { readonly code: string };
      readonly details?: { readonly checks: readonly { id: string; status: string }[] };
    };
    const json = async (ahead: number, env: Readonly<Record<string, string>>): Promise<Body> => {
      const doctorClock = new SteppedClock(START);
      const result = await doctorRun(
        doctorClock,
        doctorStore(doctorClock, () => ahead).connect,
        env,
        ["--offline", "--json"],
      );
      return JSON.parse(result.stdout) as Body;
    };
    expect((await json(200, ONE_LIST)).checks?.find((check) => check.id === "clock")).toEqual(
      expect.objectContaining({ status: "ok", label: "clock" }),
    );
    expect((await json(200, GROUPED)).checks?.find((check) => check.id === "clock")).toEqual(
      expect.objectContaining({ status: "ok", group: "store" }),
    );
    const warned = await json(-6 * SECOND, GROUPED);
    expect(warned.checks?.some((check) => check.id === "clock")).toBe(false);
    expect(warned.warnings?.map((warning) => warning.id)).toEqual(["clock"]);
    const failed = await json(31 * SECOND, ONE_LIST);
    expect(failed.error?.code).toBe("doctor-clock");
    expect(failed.details?.checks.find((check) => check.id === "clock")?.status).toBe("fail");
  });

  it("with no store set, the clock is skipped in the heartbeat's name and nothing connects for it", async () => {
    const doctorClock = new SteppedClock(START);
    const store = doctorStore(doctorClock, () => 0);
    const { DATABASE_URL: _unset, ...env } = ONE_LIST;
    // As every engine does with no store set, it leaves the heartbeat to the store door.
    const result = await doctorRun(
      doctorClock,
      store.connect,
      env,
      ["--offline"],
      engineEntry({ heartbeat: false }),
    );

    const lines = printed(result.stdout);
    expect(lines.find((text) => text.slice(6).startsWith("worker heartbeat:"))).toMatch(
      /^FAIL {2}worker heartbeat: DATABASE_URL is not set/,
    );
    expect(lines).toContain("skip  clock: not checked: the worker heartbeat check did not pass");
    expect(store.opened).toEqual([]);
  });

  it("a store the heartbeat could not reach is not failed a second time by the clock", async () => {
    const doctorClock = new SteppedClock(START);
    const opened: string[] = [];
    const refused: SqlConnect = (url) => {
      opened.push(url);
      const no = () => Promise.reject(new Error("connect ECONNREFUSED 10.0.0.9:5432"));
      return { query: no, transaction: no, pipeline: no, close: () => Promise.resolve() };
    };
    // The engine leaves the heartbeat to the store door, which cannot reach the store.
    const result = await doctorRun(
      doctorClock,
      refused,
      ONE_LIST,
      ["--offline"],
      engineEntry({ heartbeat: false }),
    );

    const lines = printed(result.stdout);
    expect(lines.find((text) => text.slice(6).startsWith("worker heartbeat:"))).toMatch(
      /^FAIL {2}worker heartbeat: the store could not be read: connect ECONNREFUSED/,
    );
    expect(lines).toContain("skip  clock: not checked: the worker heartbeat check did not pass");
    expect(lines.filter((text) => text.startsWith("FAIL"))).toHaveLength(1);
  });

  it("a heartbeat that failed on a reachable store still lets the clock be read (no worker has run yet)", async () => {
    const doctorClock = new SteppedClock(START);
    const base = doctorStore(doctorClock, () => 31 * SECOND);
    const never: SqlConnect = (url, options) => {
      const client = base.connect(url, options);
      return {
        ...client,
        query: (text, params) =>
          text.startsWith("select at::text as at from facetdb.heartbeats")
            ? Promise.resolve([])
            : client.query(text, params),
      };
    };
    const result = await doctorRun(
      doctorClock,
      never,
      ONE_LIST,
      ["--offline"],
      engineEntry({ heartbeat: false }),
    );

    const lines = printed(result.stdout);
    expect(lines.find((text) => text.slice(6).startsWith("worker heartbeat:"))).toMatch(
      /^FAIL {2}worker heartbeat: the worker has never sent a heartbeat/,
    );
    expect(lines).toContain(DOCTOR_LINES.fail);
  });

  it("a PGlite store is refused by the store check, and the clock is skipped without a connection", async () => {
    const doctorClock = new SteppedClock(START);
    const store = doctorStore(doctorClock, () => 0);
    const result = await doctorRun(doctorClock, store.connect, {
      ...GROUPED,
      DATABASE_URL: "pglite://./.facetdb/dev",
    });
    expect(printed(result.stdout)).toContain(
      "skip  clock: not checked: the store check did not pass",
    );
    expect(store.opened.filter((url) => url.startsWith("pglite"))).toEqual([]);
  });

  it("@timing a store whose clock read never answers fails the clock alone within 10 seconds, and nothing waits on", async () => {
    const doctorClock = new SteppedClock(START);
    let asked = false;
    const store = doctorStore(
      doctorClock,
      () => 0,
      () => {
        asked = true;
        return new Promise(() => undefined);
      },
    );
    const running = doctorRun(doctorClock, store.connect, GROUPED);
    await vi.waitFor(() => expect(asked).toBe(true), { timeout: 10_000 });
    expect(doctorClock.pending()).toEqual([doctorClock.now() + DOCTOR_STEP_MS]);
    doctorClock.advance(DOCTOR_STEP_MS);
    const result = await running;

    expect(result.code).toBe(1);
    expect(printed(result.stdout)).toContain(
      `FAIL  clock: the FacetDB store: the server at store.example.com:5432 did not answer within 10 seconds Fix: check the host and port in DATABASE_URL, and that the database accepts connections from this machine (a firewall or an allow-list). See ${docsLink("doctor-clock")}`,
    );
    expect(printed(result.stdout).filter((text) => text.startsWith("FAIL"))).toHaveLength(1);
    expect(doctorClock.pending()).toEqual([]);
  });

  /** A read of the store's clock `ahead` ms on, taking `trip` ms there and back on the doctor's clock. */
  const slowRead = (doctorClock: SteppedClock, ahead: number, trip: number) => () => {
    doctorClock.advance(trip / 2);
    const at = doctorClock.now() + ahead;
    doctorClock.advance(trip / 2);
    return Promise.resolve([{ at: String(at) }]);
  };

  const SLOW_STORE_FIX = "check the store: its load, a failover, a paused serverless database";

  it("a store too slow to compare clocks with is a warning about the store, never a failed clock, as a worker here would start", async () => {
    const doctorClock = new SteppedClock(START);
    // 30 seconds behind through 3-second round trips, three times: anything from 28.5 to 31.5.
    const store = doctorStore(doctorClock, () => 0, slowRead(doctorClock, 30 * SECOND, 3_000));

    const result = await doctorRun(doctorClock, store.connect, GROUPED);

    expect(result.code, result.stderr).toBe(0);
    expect(printed(result.stdout)).toContain(
      `warn  clock: the store took 3.0 seconds to answer, too slow to compare its clock with this machine's (this machine's clock reads 30.0 seconds behind the store's, give or take 1.5 seconds) Fix: ${SLOW_STORE_FIX}. See ${docsLink("doctor-clock")}`,
    );
    expect(result.stdout).not.toContain("time sync");
  });

  it("@timing a step that runs out after the store answered a read reports from the best reading in hand, give or take", async () => {
    const doctorClock = new SteppedClock(START);
    let reads = 0;
    const store = doctorStore(
      doctorClock,
      () => 0,
      () => {
        reads += 1;
        // The first read takes 6 seconds and cannot tell 30 seconds apart; the second never ends.
        return reads === 1
          ? slowRead(doctorClock, 30 * SECOND, 6_000)()
          : new Promise(() => undefined);
      },
    );
    const running = doctorRun(doctorClock, store.connect, GROUPED);
    await vi.waitFor(() => expect(reads).toBe(2), { timeout: 10_000 });
    const [deadline] = doctorClock.pending();
    doctorClock.advance((deadline ?? doctorClock.now()) - doctorClock.now());
    const result = await running;

    expect(result.code, result.stderr).toBe(0);
    expect(printed(result.stdout)).toContain(
      `warn  clock: the store took 6.0 seconds to answer, too slow to compare its clock with this machine's (this machine's clock reads 30.0 seconds behind the store's, give or take 3.0 seconds) Fix: ${SLOW_STORE_FIX}. See ${docsLink("doctor-clock")}`,
    );
    expect(result.stdout).not.toContain("did not finish");
    expect(doctorClock.pending()).toEqual([]);
  });

  it("an in-step clock read through a slow store says how sure the reading is", async () => {
    const doctorClock = new SteppedClock(START);
    const store = doctorStore(doctorClock, () => 0, slowRead(doctorClock, 200, 2_000));

    const result = await doctorRun(doctorClock, store.connect, ONE_LIST);

    expect(printed(result.stdout)).toContain(
      "ok    clock: this machine's clock and the store's are 0.2 seconds apart, give or take 1.0 seconds (the store took 2.0 seconds to answer)",
    );
  });
});
