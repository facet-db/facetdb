import {
  type DoctorCheck,
  type DoctorCheckName,
  type QuestionSet,
  type Worker,
  whenUtc,
} from "@facetdb/core";
import { FakeConnector, FakeDatabase, freshHeldModel } from "@facetdb/core/testing";
import type { Asker, ReloadSummary } from "@facetdb/server";
import { describe, expect, it } from "vitest";
import {
  type ConfigFiles,
  configFileSource,
  facetdb,
  noul,
  type ProjectConfig,
  type SourceConfig,
} from "../../config/index.ts";
import { CliError } from "../program.ts";
import { SteppedClock } from "../testing.ts";
import { configFileDoor, createFleet, type SourceLoop } from "./config-reload.ts";
import { questionSetOf } from "./database.ts";
import { DOCTOR_STEP_MS } from "./doctor.ts";
import { installReading, installRuns } from "./install-check.ts";

/**
 * A reload's reading of a source's install (`installed`, the engine's doctor under the worker
 * login) runs under doctor's 10-second step bound on the worker's clock. A database that never
 * answers is a reading that could not be made: the reload ends within the bound, says so, offers
 * Check again, and goes on; it is never read as "missing", and the finished install run is kept.
 * The fleet here is the real one, its `installed` the very function the worker wires
 * (`installReading`), over a fake engine's doctor the test answers, holds or fails, and a clock
 * that moves only when told.
 */

const PASSWORD = "worker-password";
const URL = `postgres://facetdb_worker:${PASSWORD}@db.example.com:5432/app`;
const START_MS = 1_700_000_000_000;
const SCAM = noul("Is this listing a scam?");
const VEHICLE = noul("Is it a vehicle?");
const OPERATOR: Asker = { operator: true };

type SourceShape = {
  readonly name: string;
  readonly questions?: Parameters<typeof facetdb>[0]["sources"][number]["questions"];
};

function project(sources: readonly SourceShape[]): ProjectConfig {
  const config = facetdb({
    model: "jev-1.14.0",
    sources: sources.map((source) => ({
      name: source.name,
      database: URL,
      table: source.name,
      read: ["title"],
      questions: source.questions ?? { is_scam: SCAM },
    })),
  });
  return {
    ...config,
    sources: config.sources.map((source) => ({ ...source, databaseEnv: "DATABASE_URL" })),
  };
}

const LISTINGS = project([{ name: "listings" }]);
const WITH_ORDERS = project([{ name: "listings" }, { name: "orders" }]);
const ADDED = project([{ name: "listings", questions: { is_scam: SCAM, is_vehicle: VEHICLE } }]);

const ok = (name: DoctorCheckName): DoctorCheck => ({
  name,
  status: "ok",
  detail: `${name} is fine`,
});
/** A doctor that read the columns and the worker login's rights itself (MySQL's, SQL Server's). */
const HOLDS: readonly DoctorCheck[] = [ok("database"), ok("install"), ok("grants")];
/** PostgreSQL's: no rights check, so only a finished install run lets the reading hold. */
const COLUMNS_ONLY: readonly DoctorCheck[] = [ok("database"), ok("install")];
const MISSING: readonly DoctorCheck[] = [
  ok("database"),
  { name: "install", status: "fail", detail: "public.orders lacks the answer column is_scam" },
  ok("grants"),
];

const UNREAD = "the PostgreSQL database did not answer within 10 seconds";
const UNREAD_NEW = `new in facetdb.config.ts and not answered yet: its database could not be read to check its install (${UNREAD}). Check again once the database answers; facetdb doctor says what is wrong.`;
const UNREAD_ADDED = `its database could not be read to check the question is_vehicle (${UNREAD}), so it keeps answering with version 1. Check again once the database answers; facetdb doctor says what is wrong.`;

/** One call of the fake engine's doctor, which the test answers, fails, or leaves unanswered. */
type DoctorCall = {
  readonly source: string;
  readonly questions: readonly string[];
  answer(checks: readonly DoctorCheck[]): void;
  fail(error: Error): void;
};

/** How the next doctor call of a source goes: answered at once, after a wait on the clock, or held. */
type Script =
  | { readonly kind: "now"; readonly checks: readonly DoctorCheck[] }
  | { readonly kind: "after"; readonly ms: number; readonly checks: readonly DoctorCheck[] }
  | { readonly kind: "never" };

async function flush(): Promise<void> {
  for (let turn = 0; turn < 60; turn += 1) {
    await Promise.resolve();
  }
}

async function until(done: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !done(); attempt += 1) {
    await flush();
  }
  expect(done()).toBe(true);
}

/** A promise's outcome as the test reads it, without awaiting it. */
function watch<T>(promise: Promise<T>) {
  const seen: { value?: T; error?: unknown; settled: boolean } = { settled: false };
  promise.then(
    (value) => {
      seen.value = value;
      seen.settled = true;
    },
    (error: unknown) => {
      seen.error = error;
      seen.settled = true;
    },
  );
  return seen;
}

function rig(initial: ProjectConfig) {
  const clock = new SteppedClock(START_MS);
  const lines: string[] = [];
  const calls: DoctorCall[] = [];
  const scripts = new Map<string, Script[]>();
  /** The finished install runs a reading took, by source: the real runs behind a counter. */
  const runs = installRuns();
  const took: string[] = [];
  /** Each loop's failure, by source: rejects its run as a lost database would. */
  const failers = new Map<string, (error: Error) => void>();
  const opened: string[] = [];
  const state = { file: initial };

  const doctorOf = (source: SourceConfig): Promise<readonly DoctorCheck[]> =>
    new Promise((resolve, reject) => {
      calls.push({
        source: source.name,
        questions: source.questions.map((question) => question.name),
        answer: resolve,
        fail: reject,
      });
      const script = scripts.get(source.name)?.shift() ?? { kind: "never" };
      if (script.kind === "now") {
        resolve(script.checks);
      } else if (script.kind === "after") {
        void clock.sleep(script.ms).then(() => resolve(script.checks));
      }
    });

  const loopOf = (source: SourceConfig, config: ProjectConfig): SourceLoop => {
    opened.push(source.name);
    const questionSet: QuestionSet = questionSetOf(config, source);
    const version = opened.filter((name) => name === source.name).length;
    const worker: Worker = {
      runOnce: () => Promise.reject(new Error("no pass in this test")),
      run: (signal) =>
        new Promise<void>((resolve, reject) => {
          if (signal.aborted) {
            resolve();
            return;
          }
          signal.addEventListener("abort", () => resolve(), { once: true });
          failers.set(source.name, reject);
        }),
      onHumanDecision: () => Promise.reject(new Error("no decision in this test")),
    };
    return {
      source,
      questionSet,
      version,
      heldModel: freshHeldModel(version),
      worker,
      connector: new FakeConnector(new FakeDatabase({ fields: source.read, clock })),
      keyText: undefined,
      close: () => Promise.resolve(),
    };
  };

  const fleet = createFleet({
    open: (source, config) => Promise.resolve(loopOf(source, config)),
    // The worker's own wiring (worker.ts), the engine's facts made fake.
    installed: installReading({
      clock,
      facts: (source) =>
        Promise.resolve({ database: "PostgreSQL", doctor: () => doctorOf(source) }),
      runs: {
        took: (source, config) => {
          took.push(source.name);
          return runs.took(source, config);
        },
      },
    }),
    load: () => Promise.resolve(state.file),
    beat: () => Promise.resolve(),
    clock,
    print: (line) => lines.push(line),
    // The worker's one hide: the connection string's password never reaches a word.
    hide: (text) => text.replaceAll(PASSWORD, "•••"),
    onPass: () => () => undefined,
  });

  const script = (source: string, ...steps: Script[]) => {
    scripts.set(source, [...(scripts.get(source) ?? []), ...steps]);
  };

  return { clock, lines, calls, took, runs, failers, opened, state, fleet, script };
}

type Rig = ReturnType<typeof rig>;

/** The fleet opened on the file as it is and running, ended by `stop` at the test's end. */
async function running(t: Rig) {
  await t.fleet.open(t.state.file);
  const stop = new AbortController();
  const done = t.fleet.run(stop.signal);
  await flush();
  return {
    end: async () => {
      stop.abort();
      await done;
      await t.fleet.close();
    },
  };
}

/** No word a person reads holds the connection string or its password. */
function expectNoSecret(...said: readonly unknown[]): void {
  for (const words of said) {
    const text = JSON.stringify(words);
    expect(text).not.toContain(PASSWORD);
    expect(text).not.toContain(URL);
  }
}

describe("a reading of a source's install under doctor's bound", () => {
  const source = LISTINGS.sources[0] as SourceConfig;

  function reader(scripts: readonly Script[]) {
    const clock = new SteppedClock(START_MS);
    const calls: DoctorCall[] = [];
    const took: string[] = [];
    const queue = [...scripts];
    const read = installReading({
      clock,
      facts: () =>
        Promise.resolve({
          database: "PostgreSQL",
          doctor: () =>
            new Promise<readonly DoctorCheck[]>((resolve, reject) => {
              calls.push({ source: "listings", questions: [], answer: resolve, fail: reject });
              const next = queue.shift() ?? { kind: "never" };
              if (next.kind === "now") {
                resolve(next.checks);
              } else if (next.kind === "after") {
                void clock.sleep(next.ms).then(() => resolve(next.checks));
              }
            }),
        }),
      runs: {
        took: (taken) => {
          took.push(taken.name);
          return true;
        },
      },
    });
    return { clock, calls, took, read: () => read(source, LISTINGS) };
  }

  it("@timing gives up at exactly 10 seconds on the clock, as a reading that could not be made, and keeps the finished install run", async () => {
    expect(DOCTOR_STEP_MS).toBe(10_000);
    const r = reader([{ kind: "never" }]);
    const reading = watch(r.read());
    await until(() => r.calls.length === 1);
    r.clock.advance(DOCTOR_STEP_MS - 1);
    await flush();
    expect(reading.settled).toBe(false);
    r.clock.advance(1);
    await until(() => reading.settled);
    // A plain error, as `readInstall` throws an unread one: the fleet's "unread", never a
    // refusal (CliError) and never a verdict ("missing").
    expect(reading.error).toBeInstanceOf(Error);
    expect(reading.error).not.toBeInstanceOf(CliError);
    expect((reading.error as Error).message).toBe(UNREAD);
    expect(r.took).toEqual([]);
    // The bound's timer is off the clock once the reading ends.
    expect(r.clock.pending()).toEqual([]);
  });

  it("@timing a slow but healthy database, 8 seconds or 9.999, reads as today and takes the run", async () => {
    for (const ms of [8_000, DOCTOR_STEP_MS - 1]) {
      const r = reader([{ kind: "after", ms, checks: COLUMNS_ONLY }]);
      const reading = watch(r.read());
      await until(() => r.calls.length === 1);
      r.clock.advance(ms);
      await until(() => reading.settled);
      expect(reading.value).toEqual({ kind: "holds", rightsRead: false });
      expect(r.took).toEqual(["listings"]);
      expect(r.clock.pending()).toEqual([]);
    }
  });

  it("@timing a doctor that fails within the bound is that failure, as before", async () => {
    const r = reader([{ kind: "never" }]);
    const reading = watch(r.read());
    await until(() => r.calls.length === 1);
    r.clock.advance(3_000);
    r.calls[0]?.fail(new Error("connect ECONNREFUSED 10.0.0.5:5432"));
    await until(() => reading.settled);
    expect((reading.error as Error).message).toBe("connect ECONNREFUSED 10.0.0.5:5432");
    expect(r.took).toEqual([]);
  });

  it("@timing the late answer is dropped: a late resolve takes no run, a late reject is no unhandled rejection", async () => {
    const r = reader([{ kind: "never" }, { kind: "never" }]);
    const first = watch(r.read());
    await until(() => r.calls.length === 1);
    r.clock.advance(DOCTOR_STEP_MS);
    await until(() => first.settled);
    // The abandoned doctor answers late: nothing reads it, nothing takes the run.
    r.calls[0]?.answer(COLUMNS_ONLY);
    await flush();
    expect(r.took).toEqual([]);

    const second = watch(r.read());
    await until(() => r.calls.length === 2);
    r.clock.advance(DOCTOR_STEP_MS);
    await until(() => second.settled);
    // The abandoned doctor fails late: the race holds the only handler, so the failure is
    // dropped; vitest fails the run on an unhandled rejection.
    r.calls[1]?.fail(new Error("Connection terminated unexpectedly"));
    await flush();
    expect((second.error as Error).message).toBe(UNREAD);
    expect(r.took).toEqual([]);
  });
});

describe("a reload whose source's database never answers", () => {
  it("@timing a source new in the file: the reload ends at 10 seconds with the unread words, never missing, and Check again starts it", async () => {
    const t = rig(LISTINGS);
    const { end } = await running(t);
    t.state.file = WITH_ORDERS;
    // The studio's install of orders ran to its end: a reading that tells nothing must keep it.
    t.runs.ran(WITH_ORDERS.sources[1] as SourceConfig, WITH_ORDERS);

    const reload = watch(t.fleet.reload());
    await until(() => t.calls.length === 1);
    t.clock.advance(DOCTOR_STEP_MS - 1);
    await flush();
    expect(reload.settled).toBe(false);
    t.clock.advance(1);
    await until(() => reload.settled);

    const summary = reload.value as ReloadSummary;
    expect(summary.loaded && summary.sources).toEqual([
      { source: "listings", outcome: "unchanged", version: 1, message: null },
      { source: "orders", outcome: "not-started", version: null, message: UNREAD_NEW },
    ]);
    expect(t.lines).toEqual([`orders: ${UNREAD_NEW}`]);
    // Blocked: nothing opened on its database, no version recorded. Let through: Check again,
    // and no migrate offered, since an install does not mend a database that did not answer.
    expect(t.opened).toEqual(["listings"]);
    expect(t.fleet.loop("orders")).toBeUndefined();
    expect(t.fleet.pending()).toEqual([
      {
        source: "orders",
        outcome: "not-started",
        message: UNREAD_NEW,
        migrate: false,
        added: [],
        removed: [],
        checkAgain: true,
      },
    ]);
    expect(t.took).toEqual([]);
    expectNoSecret(summary, t.lines, t.fleet.pending());

    // Check again with the database back, slow but in time: the run kept is taken, it starts.
    t.script("orders", { kind: "after", ms: 8_000, checks: COLUMNS_ONLY });
    const again = watch(t.fleet.reload());
    await until(() => t.calls.length === 2);
    t.clock.advance(8_000);
    await until(() => again.settled);
    expect(t.took).toEqual(["orders"]);
    expect((again.value as ReloadSummary).loaded).toBe(true);
    expect(t.fleet.loop("orders")?.version).toBe(1);
    expect(t.fleet.pending()).toEqual([]);

    // The first reading's doctor answers at last, saying the install is missing: nothing reads
    // it, so the source started on the newer reading stays started, and no run is taken.
    const said = t.lines.length;
    t.calls[0]?.answer(MISSING);
    await flush();
    expect(t.fleet.loop("orders")?.version).toBe(1);
    expect(t.fleet.pending()).toEqual([]);
    expect(t.took).toEqual(["orders"]);
    expect(t.lines).toHaveLength(said);
    await end();
  });

  it("@timing questions added: kept on the version it runs with the unread words, and a late failure changes nothing", async () => {
    const t = rig(LISTINGS);
    const { end } = await running(t);
    const listings = t.fleet.loop("listings");
    t.state.file = ADDED;

    const reload = watch(t.fleet.reload());
    await until(() => t.calls.length === 1);
    expect(t.calls[0]?.questions).toEqual(["is_scam", "is_vehicle"]);
    t.clock.advance(DOCTOR_STEP_MS);
    await until(() => reload.settled);

    const summary = reload.value as ReloadSummary;
    expect(summary.loaded && summary.sources).toEqual([
      { source: "listings", outcome: "kept", version: 1, message: UNREAD_ADDED },
    ]);
    expect(t.lines).toEqual([`listings: ${UNREAD_ADDED}`]);
    // Blocked: the switch; the loop in force is the one it ran. Let through: Check again.
    expect(t.fleet.loop("listings")).toBe(listings);
    expect(t.fleet.pending()).toEqual([
      {
        source: "listings",
        outcome: "kept",
        message: UNREAD_ADDED,
        migrate: true,
        added: ["is_vehicle"],
        removed: [],
        checkAgain: true,
      },
    ]);
    expectNoSecret(summary, t.lines);

    t.calls[0]?.fail(new Error("Connection terminated unexpectedly"));
    await flush();
    expect(t.fleet.loop("listings")).toBe(listings);
    expect(t.lines).toEqual([`listings: ${UNREAD_ADDED}`]);
    expect(t.took).toEqual([]);
    await end();
  });

  it("@timing a stopped source's try gives up at 10 seconds and is tried again on its schedule", async () => {
    const t = rig(LISTINGS);
    const { end } = await running(t);
    t.failers.get("listings")?.(new Error("Connection terminated unexpectedly"));
    await until(() => t.fleet.stopped().length === 1);
    const firstTry = START_MS + 30_000;
    expect(t.fleet.stopped()[0]?.retryAt).toBe(new Date(firstTry).toISOString());

    t.clock.advance(30_000);
    await until(() => t.calls.length === 1);
    t.clock.advance(DOCTOR_STEP_MS - 1);
    await flush();
    expect(t.lines.some((line) => line.includes("could not start again"))).toBe(false);
    t.clock.advance(1);
    const nextTry = firstTry + DOCTOR_STEP_MS + 60_000;
    const line = `listings: could not start again (${UNREAD}); the worker tries it again at ${whenUtc(new Date(nextTry))}.`;
    await until(() => t.lines.includes(line));
    expect(t.fleet.stopped()).toEqual([
      {
        source: "listings",
        why: UNREAD,
        since: new Date(START_MS).toISOString(),
        retryAt: new Date(nextTry).toISOString(),
      },
    ]);
    expect(t.opened).toEqual(["listings"]);
    expect(t.took).toEqual([]);

    // The database answers on the next try: it starts again.
    t.script("listings", { kind: "now", checks: HOLDS });
    t.clock.advance(60_000);
    await until(() => t.fleet.loop("listings") !== undefined);
    expect(t.opened).toEqual(["listings", "listings"]);
    await end();
  });
});

describe("no Apply waits behind a reading that never ends", () => {
  it("@timing an Apply queued behind a stuck Check again writes once the reading gives up, in order, and its own reload says what it read", async () => {
    const t = rig(LISTINGS);
    const { end } = await running(t);
    // orders added by hand to the file; its database never answers.
    t.state.file = WITH_ORDERS;
    const order: string[] = [];
    const capped: ProjectConfig = { ...WITH_ORDERS, spendingCap: 1_000_000 };
    const files: ConfigFiles = {
      read: () => Promise.resolve({ kind: "file", text: configFileSource(t.state.file) }),
      replace: (_path, text) => {
        order.push("write");
        expect(text).toContain("spendingCap");
        t.state.file = capped;
        return Promise.resolve();
      },
      gitState: () => Promise.resolve({ kind: "clean" }),
    };
    const door = configFileDoor({
      path: "facetdb.config.ts",
      files,
      load: () => Promise.resolve(t.state.file),
      // The file is written whole here: no splice is taken (config-blocks.test.ts proves it).
      loadText: () => Promise.reject(new Error("this test takes no splice")),
      env: { DATABASE_URL: URL },
      spending: () => t.fleet.config(),
      reload: (applied) => t.fleet.reload(applied),
    });
    const draft = { project: { spendingCap: 1_000_000 } };
    const shown = await door.diff(draft, OPERATOR);
    if (shown.kind !== "planned") {
      throw new Error(`the diff is planned, not ${shown.kind}`);
    }

    const checkAgain = watch(
      door.reload().then((summary) => {
        order.push("check again");
        return summary;
      }),
    );
    const apply = watch(
      door.apply(draft, { plan: shown.plan, force: false, by: "maya" }, OPERATOR).then((done) => {
        order.push("apply");
        return done;
      }),
    );
    await until(() => t.calls.length === 1);
    await flush();
    // The Apply waits in the queue behind the Check again, which waits on the reading.
    expect(order).toEqual([]);

    t.clock.advance(DOCTOR_STEP_MS);
    await until(() => checkAgain.settled && t.calls.length === 2);
    // The Check again ended within the bound, and the Apply wrote right after it.
    expect(order).toEqual(["check again", "write"]);
    expect((checkAgain.value as ReloadSummary).loaded).toBe(true);

    // The Apply's own reload reads orders again, under its own bound.
    t.clock.advance(DOCTOR_STEP_MS);
    await until(() => apply.settled);
    expect(order).toEqual(["check again", "write", "apply"]);
    // The write stands and is in force; the source it could not read is not started, in the
    // unread words: Apply never starts a source on a reading it could not make.
    expect(apply.value).toMatchObject({
      kind: "applied",
      reload: {
        loaded: true,
        sources: [
          { source: "listings", outcome: "unchanged", version: 1, message: null },
          { source: "orders", outcome: "not-started", version: null, message: UNREAD_NEW },
        ],
      },
    });
    expect(t.fleet.config().spendingCap).toBe(1_000_000);
    expect(t.fleet.loop("orders")).toBeUndefined();
    expect(t.opened).toEqual(["listings"]);
    expectNoSecret(apply.value, checkAgain.value);
    await end();
  });

  it("@timing readings run one source at a time: one database down among five holds the reload 10 seconds, two hold it 20", async () => {
    const names = ["a", "b", "c", "d", "e"];
    const five = project([{ name: "listings" }, ...names.map((name) => ({ name }))]);
    for (const down of [["c"], ["b", "d"]]) {
      const t = rig(LISTINGS);
      const { end } = await running(t);
      for (const name of names) {
        t.script(name, down.includes(name) ? { kind: "never" } : { kind: "now", checks: HOLDS });
      }
      t.state.file = five;
      const reload = watch(t.fleet.reload());
      for (let waited = 1; waited <= down.length; waited += 1) {
        await until(() => t.calls.filter((call) => down.includes(call.source)).length === waited);
        await flush();
        expect(reload.settled).toBe(false);
        t.clock.advance(DOCTOR_STEP_MS);
      }
      await until(() => reload.settled);
      expect(t.clock.now() - START_MS).toBe(down.length * DOCTOR_STEP_MS);
      const summary = reload.value as ReloadSummary;
      expect(summary.loaded && summary.sources.map((each) => [each.source, each.outcome])).toEqual([
        ["listings", "unchanged"],
        ...names.map((name) => [name, down.includes(name) ? "not-started" : "started"]),
      ]);
      await end();
    }
  });
});
