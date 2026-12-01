import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { BackfillProgress, DatabaseEngine, OpenOptions } from "@facetdb/core";
import {
  FakeDatabase,
  FakeEngine,
  type FakeEngineOptions,
  SILENT_VOICE,
} from "@facetdb/core/testing";
import { createFakeProvider, type FakeProvider } from "@facetdb/model";
import { createMongoEngine, tokenRun } from "@facetdb/mongodb";
import { FakeServerError, FakeWorkerMongo } from "@facetdb/mongodb/testing";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { facetdb, noul, type ProjectConfig } from "../config/index.ts";
import { engineTarget, projectRef, splitTable } from "./commands/database.ts";
import { COMMANDS } from "./commands/index.ts";
import { workerLog } from "./commands/worker-log.ts";
import { engineLineText, engineMessage, engineVoice } from "./engine-warnings.ts";
import { lazyEngine } from "./engines.ts";
import type { CliDeps, EngineEntry } from "./program.ts";
import { runInProcess } from "./program.ts";
import {
  createPgliteWorld,
  createStore,
  type PgliteWorld,
  pollingEngines,
  resetPgliteWorld,
  SteppedClock,
  type Store,
  TEST_SECRET,
} from "./testing.ts";

/**
 * An engine's warnings, the polling engine's hourly scan and a lost change feed's among them, reach
 * the log of whoever opened it, never bare stderr. Every caller of `open` hands the engine a `warn`
 * (and SQL Server's `note`): the worker its log, under its hide, a line naming the source, and
 * under `--json` one JSON line per warning with nothing outside JSON on either stream; every other
 * command its own printer, its `--json` result alone on stdout. And no engine module writes to the
 * process's stderr or console: the scan at the end reads their sources.
 */

const PROJECT_DIR = "/work/listings-app";
const START = 1_700_000_000_000;
const PASSWORD = "a-worker-password-to-hide";
const MONGO_URL = `mongodb://facetdb_worker:${PASSWORD}@localhost:27017/app`;

const mongoConfig: ProjectConfig = facetdb({
  model: "jev-1.14.0",
  sources: [
    {
      name: "listings",
      database: MONGO_URL,
      table: "listings",
      read: ["title"],
      questions: { is_scam: noul("Is this listing a scam?") },
    },
  ],
});

let world: PgliteWorld;
let store: Store;
let clock: SteppedClock;
let provider: FakeProvider;

beforeAll(async () => {
  world = await createPgliteWorld();
});

afterAll(async () => {
  await world.close();
});

beforeEach(async () => {
  clock = new SteppedClock(START);
  store = await createStore({ pglite: world.db, secret: TEST_SECRET, clock });
  provider = createFakeProvider({ defaults: { noul: 0.01 } });
});

afterEach(async () => {
  await store.close();
  await resetPgliteWorld(world);
});

/** A command run in this process over the test's store, engines and config. */
function run(
  argv: readonly string[],
  options: {
    readonly engines: readonly EngineEntry[];
    readonly config?: ProjectConfig;
    readonly stop?: AbortSignal;
    readonly env?: Readonly<Record<string, string>>;
    readonly backfill?: CliDeps["backfill"];
    /** The store's clock as the worker reads it; the test's clock when absent. */
    readonly storeClock?: CliDeps["storeClock"];
  },
) {
  return runInProcess(
    argv,
    {
      projectDir: PROJECT_DIR,
      env: {
        FACETDB_SECRET: TEST_SECRET,
        DATABASE_URL: "postgres://localhost:5432/facetdb",
        TYPESAFE_API_KEY: "ts-test-key",
        ...options.env,
      },
      osUser: () => "alex",
      loadConfig: () => Promise.resolve(options.config ?? mongoConfig),
      engines: options.engines,
      connect: world.connect,
      store: () => Promise.resolve({ ...store, close: () => Promise.resolve() }),
      provider: () => provider,
      clock,
      random: () => 0.5,
      webhookFetch: () => Promise.reject(new Error("no webhook is queued in these tests")),
      ...(options.stop === undefined ? {} : { stopSignal: () => options.stop as AbortSignal }),
      ...(options.backfill === undefined ? {} : { backfill: options.backfill }),
      ...(options.storeClock === undefined ? {} : { storeClock: options.storeClock }),
    },
    COMMANDS,
  );
}

/** A fake MongoDB holding one queued record, saying `warns` at each moment named. */
function mongoWorld(
  warns: NonNullable<FakeEngineOptions["warns"]>,
  extra: { readonly keyText?: boolean } = {},
) {
  const database = new FakeDatabase({ fields: ["title"] });
  database.install();
  database.edit("1", { title: "A red car" });
  const engine = new FakeEngine({
    name: "mongodb",
    schemes: ["mongodb", "mongodb+srv"],
    database,
    warns,
    ...(extra.keyText === true
      ? {
          keyTextOf: () => ({
            toText: (key) => key,
            fromText: (text) => text,
            form: "the document's _id as you write it",
          }),
        }
      : {}),
  });
  return { engine, engines: [lazyEngine("mongodb", () => Promise.resolve(engine))] };
}

/** Each line of a stream as JSON; the test fails on any byte outside a JSON line. */
function jsonLines(stream: string): Record<string, unknown>[] {
  if (stream === "") {
    return [];
  }
  expect(stream.endsWith("\n"), "a stream ends with its line's newline").toBe(true);
  return stream
    .slice(0, -1)
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

const warningsOf = (lines: readonly Record<string, unknown>[]) =>
  lines.filter((line) => line["event"] === "warning");

describe("the worker's log hears its engines' warnings", () => {
  it("puts a warning said at open, at a claim and at close in the log, naming the source once, and nothing on stderr", async () => {
    const { engines } = mongoWorld({
      open: ["listings: the change stream's resume token was lost"],
      claim: ["a claim took longer than it should"],
      close: ["the connection closed with a pass in hand"],
    });

    const result = await run(["worker", "--once", "--no-http"], { engines });

    expect(result.code, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain(
      "warning: listings: the change stream's resume token was lost\n",
    );
    expect(result.stdout).toContain("warning: listings: a claim took longer than it should\n");
    expect(result.stdout).toContain(
      "warning: listings: the connection closed with a pass in hand\n",
    );
    expect(result.stdout).not.toContain("listings: listings:");
  });

  it("@timing under --json, says the clock's lines (the 5-second warning, a slow store's note) as JSON lines too, nothing outside JSON", async () => {
    const { engines } = mongoWorld({ open: ["an engine's word beside them"] });
    // The store's clock 6 seconds ahead: past 5, within 30, the warning line at the start.
    const ahead = await run(["worker", "--once", "--no-http", "--json"], {
      engines,
      storeClock: () => Promise.resolve(clock.now() + 6_000),
    });
    // A store that takes 70 seconds to answer each read: unsure of 30 seconds, the note.
    const slow = await run(["worker", "--once", "--no-http", "--json"], {
      engines,
      storeClock: () => {
        const at = clock.now();
        clock.advance(70_000);
        return Promise.resolve(at + 35_000);
      },
    });

    for (const [result, said] of [
      [ahead, "warning: this machine's clock is 6.0 seconds behind the store's"],
      [slow, "note: the store took 70.0 seconds to answer, too slow to compare its clock"],
    ] as const) {
      expect(result.code, result.stderr).toBe(0);
      expect(jsonLines(result.stdout)).toEqual([expect.objectContaining({ ok: true })]);
      const err = jsonLines(result.stderr);
      const logged = err
        .filter((line) => line["event"] === "log")
        .map((line) => String(line["message"]));
      expect(logged.some((message) => message.startsWith(said))).toBe(true);
      expect(warningsOf(err)).toEqual([
        { event: "warning", source: "listings", message: "an engine's word beside them" },
      ]);
    }
  });

  it("@timing under --json, says every warning (at watch, at claim, at close) as one JSON line naming the source, and nothing outside JSON on stdout or stderr", async () => {
    const long = `${"x".repeat(10_000)} end`;
    const { engine, engines } = mongoWorld({
      watch: [
        "listings: the stream was lost\nand the second line \u001b[31mred\u001b[0m",
        `connect failed for ${MONGO_URL}`,
      ],
      claim: [long],
      close: ["closing with a pass in hand"],
    });
    const stop = new AbortController();

    const running = run(["worker", "--no-http", "--json"], { engines, stop: stop.signal });
    await vi.waitFor(() => expect(engine.reached).toEqual(expect.arrayContaining(["watch"])), {
      timeout: 10_000,
    });
    stop.abort();
    const result = await running;

    expect(result.code, result.stderr).toBe(0);
    const out = jsonLines(result.stdout);
    expect(out).toEqual([expect.objectContaining({ ok: true })]);
    const err = jsonLines(result.stderr);
    // The worker's own lines are JSON too: the start, the stop, the tally.
    expect(err.filter((line) => line["event"] === "log").length).toBeGreaterThan(0);
    const warnings = warningsOf(err);
    for (const warning of warnings) {
      expect(Object.keys(warning).sort()).toEqual(["event", "message", "source"]);
      expect(warning["source"]).toBe("listings");
    }
    const messages = warnings.map((warning) => String(warning["message"]));
    // One line each, its control characters (the newline, the ANSI escape) made a space.
    expect(messages).toContain("listings: the stream was lost and the second line  [31mred [0m");
    expect(messages).toContain(long);
    expect(messages).toContain("closing with a pass in hand");
    // The connection string's password, its user and host are hidden.
    const hidden = messages.find((message) => message.startsWith("connect failed for"));
    expect(hidden).toBeDefined();
    expect(hidden).not.toContain(PASSWORD);
    expect(hidden).toContain("[hidden]");
    expect(`${result.stdout}${result.stderr}`).not.toContain(PASSWORD);
    // Each moment the engine reached said its words, every one through the log.
    const said = engine.reached.filter((moment) => moment !== "open");
    expect(said).toContain("claim");
    expect(said).toContain("close");
    expect(messages.filter((message) => message === long)).toHaveLength(
      said.filter((moment) => moment === "claim").length,
    );
  });

  it("says a MongoDB lost stream's two lines, the real connector's on its fake server, in the log and as --json events, word for word", async () => {
    const fake = new FakeWorkerMongo();
    fake.insert("facetdb_meta", {
      _id: "owner:listings",
      project: projectRef(PROJECT_DIR).id,
      source: "listings",
      installedAt: new Date(START - 86_400_000),
    });
    fake.documents("facetdb_jobs");
    fake.insert("listings", { _id: "n0", title: "never answered" });
    fake.feed({
      error: new FakeServerError(
        286,
        "ChangeStreamHistoryLost",
        "Resume of change stream was not possible, as the resume point may no longer be in the oplog.",
      ),
    });
    const target = engineTarget(
      mongoConfig,
      { source: mongoConfig.sources[0] ?? never(), ...splitTable("listings") },
      projectRef(PROJECT_DIR),
    );
    const saved = new Map<string, BackfillProgress>([
      [tokenRun(target), { cursor: '{"_data":"old"}', done: false }],
    ]);
    const heard: string[] = [];
    const engine = hearing(
      createMongoEngine({
        worker: fake.connect,
        cursors: () =>
          Promise.resolve({
            cursors: {
              load: (key) => Promise.resolve(saved.get(key)),
              save: (key, progress) => {
                saved.set(key, progress);
                return Promise.resolve();
              },
            },
            close: () => Promise.resolve(),
          }),
      }),
      heard,
    );
    const engines = [lazyEngine("mongodb", () => Promise.resolve(engine))];
    const lost =
      "listings: the change stream cannot resume from its stored point (MongoDB: Resume of change stream was not possible, as the resume point may no longer be in the oplog.), so changes made while the worker was away may be missing. FacetDB reads every document of app.listings once and queues each it has answered whose state changed since; the documents it never answered are counted and left for facetdb backfill, which shows its estimate first. Then it follows changes again from before that pass";
    const done =
      "listings: the pass over app.listings is done: of 1 documents read, it queued 0 it had answered whose state changed, and left 1 it never answered for facetdb backfill --source listings; following changes";

    for (const json of [false, true]) {
      heard.splice(0);
      const stop = new AbortController();
      const running = run(["worker", "--no-http", ...(json ? ["--json"] : [])], {
        engines,
        stop: stop.signal,
      });
      await vi.waitFor(() => expect(heard).toHaveLength(2), { timeout: 10_000 });
      stop.abort();
      const result = await running;
      expect(result.code, result.stderr).toBe(0);
      expect(heard).toEqual([lost, done]);
      if (json) {
        expect(jsonLines(result.stdout)).toHaveLength(1);
        expect(warningsOf(jsonLines(result.stderr))).toEqual([
          { event: "warning", source: "listings", message: lost },
          { event: "warning", source: "listings", message: done },
        ]);
      } else {
        expect(result.stderr).toBe("");
        expect(result.stdout).toContain(`warning: ${lost}\n`);
        expect(result.stdout).toContain(`warning: ${done}\n`);
      }
      // The next run resumes from the token the pass stored: the stream is not lost twice.
      fake.feed({
        error: new FakeServerError(
          286,
          "ChangeStreamHistoryLost",
          "Resume of change stream was not possible, as the resume point may no longer be in the oplog.",
        ),
      });
      saved.set(tokenRun(target), { cursor: '{"_data":"old"}', done: false });
    }
  });

  it("@timing says the polling engine's hourly-scan warning in the log as the engine words it, naming the source", async () => {
    const WORKER = "postgres://facetdb_worker:s3cret-worker-password@localhost:5432/app";
    const polling = (config: ProjectConfig): ProjectConfig => ({
      ...config,
      sources: config.sources.map((source) => ({ ...source, databaseEnv: "LISTINGS_URL" })),
    });
    const config = polling(
      facetdb({
        model: "jev-1.14.0",
        sources: [
          {
            name: "listings",
            database: WORKER,
            connector: "polling",
            table: "listings",
            read: ["title"],
            questions: { is_scam: noul("Is this listing a scam?") },
          },
        ],
      }),
    );
    await world.client.query("create table public.listings (id text primary key, title text)");
    const env = { DATABASE_URL: "postgres://owner:s3cret-owner-password@localhost:5432/app" };
    const [postgres, pollingEntry] = pollingEngines(world.connect);
    if (postgres === undefined || pollingEntry === undefined) {
      throw new Error("the polling engines are two");
    }
    const installed = await run(
      ["migrate", "--yes", "--admin-url", "postgres://admin:s3cret-admin@localhost:5432/app"],
      { engines: [postgres, pollingEntry], config, env },
    );
    expect(installed.code, installed.stdout + installed.stderr).toBe(0);
    const heard: string[] = [];
    const engines = [
      postgres,
      lazyEngine("polling", async () => hearing(await pollingEntry.load(), heard)),
    ];
    const scan =
      "public.listings has no last-changed column, so FacetDB reads the whole table every 60 minutes; give it an updated_at the application sets on every insert and every update (NOT NULL) to notice changes within 10 seconds";

    const stop = new AbortController();
    const running = run(["worker", "--no-http", "--json"], {
      engines,
      config,
      env,
      stop: stop.signal,
    });
    await vi.waitFor(() => expect(heard).toEqual([scan]), { timeout: 10_000 });
    stop.abort();
    const result = await running;

    expect(result.code, result.stderr).toBe(0);
    expect(warningsOf(jsonLines(result.stderr))).toEqual([
      { event: "warning", source: "listings", message: scan },
    ]);
    expect(jsonLines(result.stdout)).toHaveLength(1);
  });
});

describe("every other command that opens a connector says its engine's warnings in its own lines", () => {
  it("preview: on stdout in words, and under --json on stderr while stdout holds the one result", async () => {
    const { engines } = mongoWorld({ open: ["the table has no last-changed column"] });

    const plain = await run(["preview", "--source", "listings"], { engines });
    expect(plain.code, plain.stderr).toBe(0);
    expect(plain.stdout).toContain("warning: listings: the table has no last-changed column\n");

    const json = await run(["preview", "--source", "listings", "--json"], { engines });
    expect(json.code, json.stderr).toBe(0);
    expect(jsonLines(json.stdout)).toEqual([expect.objectContaining({ ok: true })]);
    expect(json.stderr).toContain("warning: listings: the table has no last-changed column\n");
  });

  it("explain: a key type its engine reads outside open (MongoDB's marker) is said the same way", async () => {
    const { engines } = mongoWorld(
      { keyText: ['the marker records the _id type "uuid"'] },
      {
        keyText: true,
      },
    );

    const json = await run(["explain", "listings", "1", "--json"], { engines });

    expect(json.code, json.stderr).toBe(0);
    expect(jsonLines(json.stdout)).toEqual([expect.objectContaining({ ok: true })]);
    expect(json.stderr).toContain('warning: listings: the marker records the _id type "uuid"\n');
  });

  it("backfill: the voice it hands the setup prints in its lines, through its hide", async () => {
    const { engines } = mongoWorld({});
    const backfill: CliDeps["backfill"] = (_config, _source, mode) => {
      mode.voice.warn(`the engine said ${MONGO_URL}`);
      return Promise.reject(new Error("the test's backfill stops here"));
    };

    const json = await run(["backfill", "--source", "listings", "--dry-run", "--json"], {
      engines,
      backfill,
    });

    expect(jsonLines(json.stdout)).toEqual([expect.objectContaining({ ok: false })]);
    expect(json.stderr).toMatch(/^warning: listings: the engine said .*\[hidden\]/m);
    expect(json.stderr).not.toContain(PASSWORD);
  });
});

describe("an engine's words as a line", () => {
  it("are one line, hidden first, the source named once", () => {
    const hide = (text: string) => text.replaceAll("s3cret", "[hidden]");
    expect(engineMessage("a\nb\r\n\u001b[31mc d s3cret", hide)).toBe("a b [31mc d [hidden]");
    expect(engineLineText({ kind: "warning", source: "listings", message: "listings: lost" })).toBe(
      "warning: listings: lost",
    );
    expect(engineLineText({ kind: "warning", source: "listings", message: "lost" })).toBe(
      "warning: listings: lost",
    );
    expect(engineLineText({ kind: "note", source: "orders", message: "orders: polls" })).toBe(
      "orders: polls",
    );
  });

  it("never throws back into the engine, even when its printer is gone (a close after the command ended)", () => {
    const voice = engineVoice(
      () => {
        throw new Error("write after end");
      },
      "listings",
      (text) => text,
    );
    expect(() => voice.warn("closing")).not.toThrow();
    expect(() => voice.note("closing")).not.toThrow();
  });

  it("under --json the worker's own lines are JSON lines too, on stderr", () => {
    const written: string[] = [];
    const log = workerLog({
      options: { json: true },
      print: () => {
        throw new Error("never the context's printer under --json");
      },
      deps: { io: { stderr: (text: string) => written.push(text) } } as unknown as CliDeps,
    });
    log.print("Stopped: every claim was settled.\n");
    log.voice("listings", (text) => text).note("listings: this worker polls Change Tracking");
    expect(written).toEqual([
      '{"event":"log","message":"Stopped: every claim was settled."}\n',
      '{"event":"note","source":"listings","message":"listings: this worker polls Change Tracking"}\n',
    ]);
  });
});

describe("no engine module writes to the process's stderr or console", () => {
  it("reads every source file of the six engine packages but their tests and test harness", () => {
    const packages = fileURLToPath(new URL("../../../", import.meta.url));
    const engines = ["postgres", "mysql", "mssql", "sqlite", "mongodb", "sql-polling"];
    const offending: string[] = [];
    let read = 0;
    for (const name of engines) {
      const src = join(packages, name, "src");
      for (const file of readdirSync(src, { recursive: true, encoding: "utf8" })) {
        const path = join(src, file);
        const inSrc = relative(src, path);
        if (
          !inSrc.endsWith(".ts") ||
          inSrc.endsWith(".test.ts") ||
          // The packages' test harness (skipUnless's SKIPPED line, a scratch database's notes):
          // loaded by test suites only, never by the CLI.
          inSrc.split(sep)[0] === "testing"
        ) {
          continue;
        }
        read += 1;
        const text = readFileSync(path, "utf8");
        if (/process\.(stderr|stdout)|console\./.test(text)) {
          offending.push(`${name}/src/${inSrc}`);
        }
      }
    }
    expect(read).toBeGreaterThan(100);
    expect(offending).toEqual([]);
  });

  it("hands every open a warn and a note: the type makes them required", () => {
    const options: OpenOptions = {
      clock: { now: () => 0, sleep: () => Promise.resolve() },
      allowInsecure: false,
      storeShared: false,
      ...SILENT_VOICE,
    };
    // @ts-expect-error -- an open without a warn does not compile.
    const missing: OpenOptions = { clock: options.clock, allowInsecure: false, storeShared: false };
    expect(missing).toBeDefined();
  });
});

/** The engine as it is, each warning its opens say also kept in `heard`. */
function hearing(engine: DatabaseEngine, heard: string[]): DatabaseEngine {
  return {
    ...engine,
    open: (target, url, options) =>
      engine.open(target, url, {
        ...options,
        warn: (message) => {
          heard.push(message);
          options.warn(message);
        },
      }),
  };
}

function never(): never {
  throw new Error("the config has its source");
}
