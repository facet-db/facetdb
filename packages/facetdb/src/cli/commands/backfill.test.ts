import {
  type AnswerEntry,
  type BackfillDeps,
  type BackfillProgress,
  type Connector,
  type CursorStore,
  type EngineTarget,
  lostPassProgress,
  lostRun,
  type QuestionSet,
  type RecordKey,
  reviewsOf,
  stateHash,
} from "@facetdb/core";
import {
  FakeClock,
  FakeConnector,
  FakeDatabase,
  FakeDecisionLog,
  FakeEngine,
  FakeReviewQueue,
  freshHeldModel,
} from "@facetdb/core/testing";
import { createFakeProvider, type FakeProvider, type FakeScript } from "@facetdb/model";
import { beforeEach, describe, expect, it } from "vitest";
import {
  choice,
  facetdb,
  noul,
  type ProjectConfig,
  type SourceConfig,
} from "../../config/index.ts";
import { wireBackfillDryRun } from "../backfill-wiring.ts";
import { lazyEngine } from "../engines.ts";
import { type EngineEntry, runInProcess } from "../program.ts";
import { postgresEngines, type SqlConnect } from "../testing.ts";
import { questionSetOf } from "./database.ts";
import { COMMANDS } from "./index.ts";

/** The driver the command never reaches: a backfill reads its source through the connector. */
const noDatabase: SqlConnect = () => {
  throw new Error("backfill reaches the database only through its connector");
};

/**
 * `facetdb backfill` through the in-process runner. The engine is core's; these tests prove the
 * command around it: the estimate comes before anything is asked, a decline or a dry run asks
 * nothing, a run goes newest first, and a stopped run resumes from the saved place. Fakes are
 * handwritten and passed through `CliDeps.backfill`, the same door the composition root fills.
 */

const KEYS = ["r1", "r2", "r3", "r4", "r5", "r6"] as const;

const config: ProjectConfig = facetdb({
  model: "jev-1.14.0",
  sources: [
    {
      name: "listings",
      database: "postgres://facetdb_worker:pw@localhost:5432/app",
      table: "listings",
      read: ["id", "title"],
      questions: {
        is_scam: noul("Is this listing a scam?"),
        category: choice("Which category is this listing?", { car: "A car", flat: "A flat" }),
      },
    },
  ],
});
const firstSource = config.sources[0];
if (firstSource === undefined) {
  throw new Error("the fixture config has a source");
}
const source: SourceConfig = firstSource;
const questionSet: QuestionSet = questionSetOf(config, source);
/** The project of `/work/listings-app`, as the composition root names it (`projectRef`). */
const PROJECT = { id: "listings-app", name: "listings-app" };
/** The source's runs in the store's cursors: the project, the source, then the kind. */
const ALL_V1 = "backfill:listings-app:listings:all@v1";
const ONLY_CATEGORY = "backfill:listings-app:listings:only@v1:category";

/** Counts enqueues in order, so a test can assert newest first and that a decline queued nothing. */
class RecordingConnector extends FakeConnector {
  readonly queued: RecordKey[] = [];
  override async enqueue(keys: readonly RecordKey[]): Promise<readonly RecordKey[]> {
    this.queued.push(...keys);
    return super.enqueue(keys);
  }
}

class Memory implements CursorStore {
  readonly saved = new Map<string, BackfillProgress>();
  saves = 0;
  load(run: string) {
    return Promise.resolve(this.saved.get(run));
  }
  save(run: string, progress: BackfillProgress) {
    this.saves += 1;
    this.saved.set(run, progress);
    return Promise.resolve();
  }
  /** The store's removal of a lost feed's row, only as it was read. */
  dropIf(run: string, expected: BackfillProgress) {
    const row = this.saved.get(run);
    const same = row !== undefined && row.cursor === expected.cursor && row.done === expected.done;
    if (same) {
      this.saved.delete(run);
    }
    return Promise.resolve(same);
  }
}

type World = {
  readonly db: FakeDatabase;
  readonly connector: RecordingConnector;
  readonly log: FakeDecisionLog;
  readonly cursors: Memory;
  readonly clock: FakeClock;
  closes: number;
  /** The mode the command asked the composition root for, per call. */
  readonly modes: { readonly dryRun: boolean; readonly allowInsecure?: boolean }[];
};

let world: World;

beforeEach(async () => {
  const db = new FakeDatabase({ fields: ["id", "title"], pageSize: 2 });
  const connector = new RecordingConnector(db);
  await connector.install();
  for (const key of KEYS) {
    db.edit(key, { id: key, title: `Listing ${key}` });
  }
  // The rows existed before FacetDB was installed: the trigger queued none of them.
  db.jobs.clear();
  world = {
    db,
    connector,
    log: new FakeDecisionLog(),
    cursors: new Memory(),
    clock: new FakeClock(1_000),
    closes: 0,
    modes: [],
  };
});

/** What a prior whole-set run left: every record answered for `is_scam` only, at the current state. */
async function seedFirstQuestion(): Promise<void> {
  for (const key of KEYS) {
    const state = { id: key, title: `Listing ${key}` };
    const entry: AnswerEntry = {
      kind: "answer",
      key,
      version: 1,
      model: questionSet.model,
      stateHash: stateHash(questionSet.read, state),
      answers: { is_scam: { type: "noul", probability: 0.02 } },
      usage: { inputTokens: 10, outputTokens: 0 },
      at: new Date(0),
    };
    await world.log.appendAnswer(entry);
  }
}

function depsFor(provider: FakeProvider, connector: Connector = world.connector): BackfillDeps {
  return {
    project: PROJECT.id,
    source: source.name,
    connector,
    worker: provider,
    clock: world.clock,
    cursorStore: world.cursors,
    lostFeed: world.cursors,
    log: world.log,
    reviews: reviewsOf(new FakeReviewQueue(), source.name),
    questionSet,
    version: 1,
    heldModel: freshHeldModel(),
    spending: {
      allowsWork: () => Promise.resolve(true),
      admit: () => Promise.resolve("reservation"),
      settle: () => Promise.resolve(),
      record: () => Promise.resolve(),
      finish: () => Promise.resolve(),
    },
  };
}

function run(
  argv: readonly string[],
  provider: FakeProvider,
  answers: readonly string[] = [],
  setup: {
    readonly config?: ProjectConfig;
    readonly env?: Record<string, string>;
    readonly engines?: readonly EngineEntry[];
  } = {},
) {
  return runInProcess(
    argv,
    {
      projectDir: "/work/listings-app",
      env: setup.env ?? {},
      loadConfig: () => Promise.resolve(setup.config ?? config),
      // The source's engine says whether its URL may be used, and connects to nothing for that.
      engines: setup.engines ?? postgresEngines(noDatabase),
      connect: noDatabase,
      // The same split the composition root makes: a dry run is wired without any store
      // (`world.log` and `world.cursors` stand for the store and are not handed to it).
      backfill: (_config, _source, mode) => {
        // The engine's voice is engine-warnings.test.ts's to prove.
        const { voice: _voice, ...asked } = mode;
        world.modes.push(asked);
        return Promise.resolve({
          deps: mode.dryRun
            ? wireBackfillDryRun({
                config,
                source,
                project: PROJECT,
                connector: world.connector,
                clock: world.clock,
              })
            : depsFor(provider),
          close: () => {
            world.closes += 1;
            return Promise.resolve();
          },
        });
      },
      answers,
    },
    COMMANDS,
  );
}

const SCRIPT: FakeScript = { defaults: { choice: 0 } };

describe("facetdb backfill", () => {
  it("--dry-run prints the estimate and makes no provider call, no queue entry and no prompt", async () => {
    const provider = createFakeProvider(SCRIPT);

    const result = await run(["backfill", "--dry-run"], provider);

    expect(result.code).toBe(0);
    // A dry run opens no store, so no billed answer scales the estimate: it is a floor.
    expect(result.stdout).toMatch(
      /\n6 records to answer, at least [\d,.]+k? input tokens, at least \$0\.0*[1-9]\d?\.\n/,
    );
    expect(result.stdout).toContain("Dry run: nothing was asked and nothing was changed.");
    expect(result.prompts).toEqual([]);
    expect(provider.callCount).toBe(0);
    expect(world.connector.queued).toEqual([]);
    expect(world.cursors.saves).toBe(0);
    expect(world.closes).toBe(1);
  });

  it("says the pace is a ceiling, with the seconds it takes on a database close to the worker", async () => {
    const atDefault = await run(["backfill", "--dry-run"], createFakeProvider(SCRIPT));
    // 6 records at 50 a second: under a second, rounded up. Each queue call is a round trip, so a
    // far database goes slower than the pace (seen on Supabase).
    expect(atDefault.stdout).toContain(
      "Pace: at most 50 records per second, so about 1 second on a database close to the worker.",
    );

    const slower = await run(["backfill", "--dry-run", "--pace", "2"], createFakeProvider(SCRIPT));
    expect(slower.stdout).toContain(
      "Pace: at most 2 records per second, so about 3 seconds on a database close to the worker.",
    );
    expect(slower.stdout).not.toContain("roughly");
  });

  it("--dry-run asks for a setup without the store; a real run asks for the full one", async () => {
    const dry = await run(["backfill", "--dry-run"], createFakeProvider(SCRIPT));
    expect(dry.code).toBe(0);
    // The estimate came from the source alone, and says what it could not see.
    expect(dry.stdout).toContain("6 records to answer");
    expect(dry.stdout).toContain("does not open FacetDB's store");
    expect(world.modes).toEqual([{ dryRun: true }]);

    await run(["backfill", "--yes"], createFakeProvider(SCRIPT));
    expect(world.modes).toEqual([{ dryRun: true }, { dryRun: false }]);
  });

  it("--allow-insecure reaches the composition root, and is absent without it", async () => {
    await run(["backfill", "--yes", "--allow-insecure"], createFakeProvider(SCRIPT));
    expect(world.modes).toEqual([{ dryRun: false, allowInsecure: true }]);
  });

  describe("refuses the worker's password in the clear to another machine", () => {
    const REMOTE_PLAIN = "postgres://facetdb_worker:s3cret-worker-password@db.example.com/x";

    /** What the loader makes of `database: process.env.LISTINGS_URL`: the value read, and the variable. */
    function ownUrl(url: string): ProjectConfig {
      return {
        ...config,
        sources: config.sources.map(({ database: _database, ...own }) => ({
          ...own,
          database: url,
          databaseEnv: "LISTINGS_URL",
        })),
      };
    }

    it.each([
      ["a dry run", ["backfill", "--dry-run"]],
      ["a real run", ["backfill", "--yes"]],
    ])(
      "%s with a plaintext remote source URL is refused before anything is set up",
      async (_name, argv) => {
        const result = await run(argv, createFakeProvider(SCRIPT), [], {
          config: ownUrl(REMOTE_PLAIN),
          env: { DATABASE_URL: `${REMOTE_PLAIN}?sslmode=require` },
        });
        expect(result.code).toBe(1);
        expect(result.stderr).toContain(
          "error: LISTINGS_URL reaches db.example.com without TLS, so the password in it would travel in the clear; no connection was made",
        );
        expect(result.stderr).toContain(
          "fix: add ?sslmode=require to LISTINGS_URL, or pass --allow-insecure if that network is trusted",
        );
        expect(result.stderr).not.toContain("s3cret-worker-password");
        expect(world.modes).toEqual([]);
      },
    );

    it("a real run is refused for a plaintext remote DATABASE_URL, a dry run (no store) is not", async () => {
      const env = { DATABASE_URL: REMOTE_PLAIN };
      const real = await run(["backfill", "--yes"], createFakeProvider(SCRIPT), [], { env });
      expect(real.code).toBe(1);
      expect(real.stderr).toContain("error: DATABASE_URL reaches db.example.com without TLS");
      expect(world.modes).toEqual([]);
      const dry = await run(["backfill", "--dry-run"], createFakeProvider(SCRIPT), [], { env });
      expect(dry.code, dry.stderr).toBe(0);
    });

    it("--allow-insecure lets a trusted network through", async () => {
      const result = await run(
        ["backfill", "--dry-run", "--allow-insecure"],
        createFakeProvider(SCRIPT),
        [],
        {
          config: ownUrl(REMOTE_PLAIN),
        },
      );
      expect(result.code, result.stderr).toBe(0);
      expect(world.modes).toEqual([{ dryRun: true, allowInsecure: true }]);
    });
  });

  it("the dry-run wiring reads the source and refuses every write and every model call", async () => {
    const deps = wireBackfillDryRun({
      config,
      source,
      project: PROJECT,
      connector: world.connector,
      clock: world.clock,
    });

    expect([deps.project, deps.source]).toEqual(["listings-app", "listings"]);
    expect(await deps.cursorStore.load(ALL_V1)).toBeUndefined();
    expect(await deps.log.latestAnswer("r1")).toBeUndefined();
    expect(() => deps.cursorStore.save(ALL_V1, { cursor: null, done: true })).toThrow(
      "a dry run never",
    );
    expect(() => deps.worker.ask({} as never)).toThrow("a dry run never");
    expect(() => deps.spending.admit(1)).toThrow("a dry run never");
    expect(() => deps.log.appendAnswer({} as never)).toThrow("a dry run never");
  });

  it("a declined prompt asks nothing, queues nothing and leaves the cursor alone", async () => {
    const provider = createFakeProvider(SCRIPT);

    const result = await run(["backfill"], provider, ["no"]);

    expect(result.code).toBe(0);
    expect(result.prompts).toHaveLength(1);
    // The estimate was on the screen before the question.
    expect(result.stdout).toContain("6 records to answer");
    expect(result.stdout).toContain("Nothing was asked and nothing was changed.");
    expect(provider.callCount).toBe(0);
    expect(world.connector.queued).toEqual([]);
    expect(world.cursors.saves).toBe(0);
  });

  it("a whole-set run queues every record for the worker, newest first, and shows the resume point", async () => {
    const provider = createFakeProvider(SCRIPT);

    const result = await run(["backfill"], provider, ["yes"]);

    expect(result.code).toBe(0);
    expect(world.connector.queued).toEqual(["r6", "r5", "r4", "r3", "r2", "r1"]);
    expect(provider.callCount).toBe(0);
    expect(result.stdout).toContain("Resume point saved:");
    expect(result.stdout).toContain("6 records done. That was the last page.");
    expect(result.stdout).toContain("6 records queued for the worker");
    expect(world.cursors.saved.get(ALL_V1)?.done).toBe(true);
  });

  it("says the estimate is at least its figures when no record has a billed answer", async () => {
    const result = await run(["backfill", "--yes", "--json"], createFakeProvider(SCRIPT));

    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      estimate: { records: 6, calibration: null },
    });
    // The estimator counts 67 tokens a record: 402 for six, $0.0000169 at $0.042 per million,
    // said rounded down so the floor stays one.
    const words = await run(["backfill", "--dry-run"], createFakeProvider(SCRIPT));
    expect(words.stdout).toContain(
      "\n6 records to answer, at least 402 input tokens, at least $0.00001.\n",
    );
  });

  it("scales the estimate by what the answered records were billed, and says about", async () => {
    // Every record answered at its present state, each billed a million input tokens: far above
    // the estimator's count of characters, so the estimate is a million a record.
    for (const key of KEYS) {
      await world.log.appendAnswer({
        kind: "answer",
        key,
        version: 1,
        model: questionSet.model,
        stateHash: stateHash(questionSet.read, { id: key, title: `Listing ${key}` }),
        answers: {
          is_scam: { type: "noul", probability: 0.02 },
          category: { type: "choice", top: "car", probabilities: [0.9, 0.1] },
        },
        usage: { inputTokens: 1_000_000, outputTokens: 0, asked: ["is_scam", "category"] },
        at: new Date(0),
      });
    }

    const result = await run(["backfill"], createFakeProvider(SCRIPT), ["no"]);

    expect(result.code, result.stderr).toBe(0);
    // 6 records at a million each, at $0.042 per million.
    expect(result.stdout).toContain("6 records to answer, about 6M input tokens, about $0.25.\n");

    const json = await run(["backfill", "--json"], createFakeProvider(SCRIPT), ["no"]);
    expect(JSON.parse(json.stdout)).toMatchObject({
      estimate: { records: 6, tokens: expect.closeTo(6_000_000, 6), calibration: { records: 6 } },
    });
  });

  it("--yes starts without a prompt", async () => {
    const result = await run(["backfill", "--yes"], createFakeProvider(SCRIPT));

    expect(result.code).toBe(0);
    expect(result.prompts).toEqual([]);
    expect(world.connector.queued).toHaveLength(6);
  });

  it("--question asks only that question, newest first, and --pace spaces the records", async () => {
    await seedFirstQuestion();
    const provider = createFakeProvider(SCRIPT);

    const result = await run(
      ["backfill", "--yes", "--question", "category", "--pace", "10"],
      provider,
    );

    expect(result.code).toBe(0);
    expect(provider.requests.map((request) => request.state["id"])).toEqual([
      "r6",
      "r5",
      "r4",
      "r3",
      "r2",
      "r1",
    ]);
    for (const request of provider.requests) {
      expect(request.questions.map((question) => question.name)).toEqual(["category"]);
    }
    // 10 records a second: each record starts 100 ms after the last.
    expect(world.clock.sleeps.filter((ms) => ms > 0)).toContain(100);
    expect(result.stdout).toContain("Done: 6 answered.\n");
    for (const key of KEYS) {
      expect(world.db.decisionOf(key)?.status).toBe("done");
    }
  });

  it("a run that stops resumes from the saved place, and does not ask the answered records again", async () => {
    await seedFirstQuestion();
    // Page 1 (r6, r5) is calls 0 and 1; call 2 is the first of page 2 (r4, r3).
    const first = createFakeProvider({ ...SCRIPT, failures: { 2: { kind: "503" } } });

    const stopped = await run(["backfill", "--yes", "--question", "category"], first);

    expect(stopped.code).toBe(1);
    expect(stopped.stderr).toContain("the backfill stopped at the page it was on");
    expect(stopped.stderr).toContain("run facetdb backfill again");
    expect(stopped.stdout).toContain("Resume point saved:");
    const saved = world.cursors.saved.get(ONLY_CATEGORY);
    expect(saved?.done).toBe(false);
    expect(saved?.cursor).not.toBeNull();

    const second = createFakeProvider(SCRIPT);
    const resumed = await run(["backfill", "--yes", "--question", "category"], second);

    expect(resumed.code).toBe(0);
    const asked = second.requests.map((request) => request.state["id"]);
    // Page 1 is not visited again; page 2 asks only the record that failed, then pages 3.
    expect(asked).not.toContain("r6");
    expect(asked).not.toContain("r5");
    expect(asked).toEqual(expect.arrayContaining(["r2", "r1"]));
    expect(asked.filter((key) => key === "r4" || key === "r3")).toHaveLength(1);
    expect(world.cursors.saved.get(ONLY_CATEGORY)?.done).toBe(true);
    for (const key of KEYS) {
      expect(world.db.decisionOf(key)?.status).toBe("done");
    }
  });

  it("starts from the top, and says so, when the source's change feed was lost and an earlier run left a saved place", async () => {
    const lost = lostRun(PROJECT.id, source.name);
    world.cursors.saved.set(ALL_V1, {
      cursor: (await world.connector.scan(null)).next,
      done: false,
    });
    world.cursors.saved.set(lost, lostPassProgress({ at: 0, queued: 0, left: 2 }));

    const result = await run(["backfill", "--yes"], createFakeProvider(SCRIPT));

    expect(result.code).toBe(0);
    expect(result.stdout).toContain(
      "The change feed was lost, so this backfill starts from the top, not from the saved place.\n",
    );
    // The newest page, before the saved place, is read again.
    expect(world.connector.queued.slice(0, 2)).toEqual(["r6", "r5"]);
    expect(world.cursors.saved.has(lost)).toBe(false);
  });

  it("names the questions it has when --question is wrong, as a bad invocation", async () => {
    const provider = createFakeProvider(SCRIPT);

    const result = await run(["backfill", "--yes", "--question", "colour"], provider);

    expect(result.code).toBe(2);
    expect(result.stderr).toContain('no question named "colour"');
    expect(result.stderr).toContain("is_scam, category");
    expect(provider.callCount).toBe(0);
  });

  it("refuses a pace that is not above zero, as a bad invocation", async () => {
    const result = await run(["backfill", "--pace", "0"], createFakeProvider(SCRIPT));

    expect(result.code).toBe(2);
    expect(result.stderr).toContain("--pace");
  });
});

describe("facetdb backfill names the table as its engine does", () => {
  /** MySQL's and MongoDB's rule: a bare table is in the connection string's database. */
  const inUrlDatabase = (target: EngineTarget, url: string) =>
    `${target.schema ?? new URL(url).pathname.slice(1)}.${target.table}`;

  /** The fixture's source on another engine's connection string. */
  function on(url: string): ProjectConfig {
    return { ...config, sources: config.sources.map((one) => ({ ...one, database: url })) };
  }

  it("says public.listings on Postgres, as it always has", async () => {
    const result = await run(["backfill", "--dry-run"], createFakeProvider(SCRIPT));

    expect(result.stdout).toContain(
      "Backfill of public.listings (source listings), newest records first:",
    );
  });

  it("says app.listings on a MySQL source, as migrate's header does, never public.", async () => {
    const mysql = new FakeEngine({
      name: "mysql",
      schemes: ["mysql", "mariadb"],
      label: inUrlDatabase,
    });

    const result = await run(["backfill", "--dry-run"], createFakeProvider(SCRIPT), [], {
      config: on("mysql://facetdb_worker:pw@localhost:3306/app"),
      engines: [lazyEngine("mysql", () => Promise.resolve(mysql))],
    });

    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain(
      "Backfill of app.listings (source listings), newest records first:",
    );
    expect(result.stdout).not.toContain("public.");
  });

  it("says a MongoDB collection in its database, its tagged keys never on the screen", async () => {
    const mongo = new FakeEngine({
      name: "mongodb",
      schemes: ["mongodb", "mongodb+srv"],
      label: inUrlDatabase,
      keyText: {
        toText: (key) => key.replace(/^(?:oid|n):/, ""),
        fromText: (text) => (/^[0-9]+$/.test(text) ? `n:${text}` : `oid:${text}`),
        form: "the document's _id as you write it",
      },
    });
    // The documents behind the connector carry MongoDB's tagged keys.
    for (const key of ["n:1", "oid:65f1a2b3c4d5e6f708192a3b"]) {
      world.db.edit(key, { id: key, title: `Listing ${key}` });
    }

    const result = await run(["backfill", "--dry-run"], createFakeProvider(SCRIPT), [], {
      config: on("mongodb://facetdb_worker:pw@localhost:27017/app"),
      engines: [lazyEngine("mongodb", () => Promise.resolve(mongo))],
    });

    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("Backfill of app.listings (source listings)");
    expect(result.stdout).toContain("8 records to answer");
    expect(result.stdout).not.toContain("oid:");
    expect(result.stdout).not.toContain("public.");
  });
});
