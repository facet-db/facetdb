import { type DoctorCheck, type DoctorDeps, driverWords, type ModelProvider } from "@facetdb/core";
import { FakeEngine } from "@facetdb/core/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { actionCall, env, facetdb, noul, type ProjectConfig } from "../../config/index.ts";
import { VERSION } from "../../index.ts";
import { action, createPluginHost, definePlugin, type Plugin, z } from "../../plugin/index.ts";
import { type CapturedRun, CliError, type EngineEntry, runInProcess } from "../program.ts";
import {
  createPgliteWorld,
  createStore,
  ownSession,
  type PgliteWorld,
  postgresEngines,
  readingDatabaseUrl,
  type SqlConnect,
  SteppedClock,
  sessionNumbers,
  WORKER_ROLE,
} from "../testing.ts";
import { COMMANDS } from "./index.ts";

/**
 * A user who asks for help pastes `facetdb doctor --json` into an issue, so neither `facetdb
 * doctor` nor `facetdb doctor --json`, on stdout or stderr, passing or failing, carries a record's
 * content or a secret. A record's key and state values are planted in the source's table (PGlite,
 * installed by the real migrate, the trigger queuing the row), and every secret the process can
 * read from its environment or the config names: the worker's password (with characters a URL must
 * encode, so both forms), a short password, `FACETDB_SECRET`, `TYPESAFE_API_KEY`, a preset's key, a
 * plugin's `z.secret()` variable, `FACETDB_API_KEY` and each connection string. Then every place
 * doctor reads answers with a driver's error that quotes them: the Postgres engine's checks and the
 * store door's (through the driver doctor is given), every other engine (fakes that word a driver's
 * error as the real ones do, one that throws, one that does not load), the model, a plugin that
 * fails while it loads and a config that cannot be read. Every planted value holds `PLANTED`, which
 * nothing in FacetDB's own words does.
 */

const RECORD_KEY = "rk-PLANTED-4417";
const RECORD_VALUE = "rv-PLANTED-9083";
/** The worker's password, with characters a connection string must percent-encode. */
const WORKER_PASSWORD = 'wpw"PLANTED:9/x@y#z';
const WORKER_URL = `postgres://${WORKER_ROLE}:${encodeURIComponent(WORKER_PASSWORD)}@localhost:5432/app`;
const MYSQL_URL = "mysql://facetdb_worker:mypw-PLANTED-0005@127.0.0.1:3306/shop";
const MSSQL_URL = "mssql://facetdb_worker:mspw-PLANTED-0001@127.0.0.1:1433/parts";
const SQLITE_URL = "file:/srv/data/notes.db";
const MONGO_URL = "mongodb://facetdb_worker:mgpw-PLANTED-0002@127.0.0.1:27017/app";
const POLLING_URL = "mysql://facetdb_worker:plpw-PLANTED-0003@127.0.0.1:3306/stock";
const LIBSQL_URL = "libsql://localhost:8080";
const COCKROACH_URL = "cockroachdb://facetdb_worker:crpw-PLANTED-0004@127.0.0.1:26257/ledger";
const STORE_SECRET = "fsec-PLANTED-5150-long";
const MODEL_KEY = "tsk-PLANTED-7731";
/** A short key: hidden only where it stands as a word of its own. */
const PRESET_KEY = "zq7Pw";
const PLUGIN_SECRET = "hook-PLANTED-6402";
const API_KEY = "fdb-PLANTED-3391";

const ENV = {
  DATABASE_URL: WORKER_URL,
  PARTS_URL: MSSQL_URL,
  FACETDB_SECRET: STORE_SECRET,
  TYPESAFE_API_KEY: MODEL_KEY,
  UPSTAGE_API_KEY: PRESET_KEY,
  HOOK_TOKEN: PLUGIN_SECRET,
  FACETDB_API_KEY: API_KEY,
};

/**
 * Every secret in every form a driver, a provider or a plugin might quote it in. The other
 * engines' connection strings are secrets of a process whose config names them (`everyEngine`);
 * a driver can only quote a string the process gave it, so they are planted only there.
 */
const SECRETS = [
  WORKER_PASSWORD,
  encodeURIComponent(WORKER_PASSWORD),
  STORE_SECRET,
  MODEL_KEY,
  PRESET_KEY,
  PLUGIN_SECRET,
  API_KEY,
  WORKER_URL,
];
/** In PARTS_URL, which only `everyEngine`'s `parts` source names. */
const SOURCE_SECRETS = [MSSQL_URL, MYSQL_URL, MONGO_URL, POLLING_URL, COCKROACH_URL];

/** What must never be printed: every secret, the record's content, and the mark they all carry. */
const NEVER = [...SECRETS, ...SOURCE_SECRETS, RECORD_KEY, RECORD_VALUE, "PLANTED"];

/** Each secret as a driver might quote it, unquoted, so only the hide can remove it. */
const QUOTED_SECRETS = SECRETS.join(" ");
const QUOTED_SOURCE_SECRETS = `${QUOTED_SECRETS} ${SOURCE_SECRETS.join(" ")}`;

/** A Postgres driver's error over a read of a state column, its DETAIL quoting the record's key. */
const POSTGRES_SAID = `${QUOTED_SECRETS} invalid input syntax for type integer: "${RECORD_VALUE}"\nDETAIL: Key (id)=(${RECORD_KEY}) already exists.`;

/** The same failure as each other engine's driver words it. */
const ENGINE_SAID: Readonly<Record<string, string>> = {
  mysql: `${QUOTED_SOURCE_SECRETS} Duplicate entry '${RECORD_KEY}' for key 'orders.PRIMARY'`,
  mssql: `${QUOTED_SOURCE_SECRETS} Violation of PRIMARY KEY constraint 'PK_parts'. The duplicate key value is (${RECORD_KEY}).`,
  sqlite: `${QUOTED_SOURCE_SECRETS} datatype mismatch: "${RECORD_VALUE}"`,
  mongodb: `${QUOTED_SOURCE_SECRETS} E11000 duplicate key error collection: app.events index: _id_ dup key: { _id: "${RECORD_KEY}" }`,
  polling: `${QUOTED_SOURCE_SECRETS} could not parse "${RECORD_VALUE}" as type int`,
};

const PROJECT_DIR = "/work/listings-app";
const PROJECT_ID = "listings-app";
const START = 10_000_000;
// Its sleeps end only when a test moves it: each doctor step's 10-second bound waits.
const clock = new SteppedClock(START);

const QUESTIONS = { is_scam: noul("Is this listing a scam?") };

/** A plugin whose settings hold a secret (`z.secret()`), read from HOOK_TOKEN. */
const HOOK: Plugin = definePlugin({
  name: "hook",
  version: "1.0.0",
  facetdb: "*",
  config: z.object({ token: z.secret() }),
  actions: { label: action({ config: z.object({ add: z.string() }), run: async () => undefined }) },
});

const PLUGINS = { hook: { token: env("HOOK_TOKEN") } };

/** The one source the store shares, as migrate installs it. */
function listingsOnly(project: { readonly provider?: string } = {}): ProjectConfig {
  return facetdb({
    model: "jev-1.14.0",
    ...project,
    plugins: PLUGINS,
    sources: [
      {
        name: "listings",
        database: WORKER_URL,
        table: "listings",
        read: ["title", "description"],
        questions: QUESTIONS,
        actions: [actionCall("@facetdb/hook", "label", { add: "scam" })],
      },
    ],
  });
}

/** Every engine at once: the store and Postgres source, and one source on each other engine. */
function everyEngine(): ProjectConfig {
  const table = (name: string, database: string, more: Record<string, unknown> = {}) => ({
    name,
    database,
    table: name,
    read: ["title"],
    questions: QUESTIONS,
    ...more,
  });
  const config = facetdb({
    model: "jev-1.14.0",
    plugins: PLUGINS,
    sources: [
      {
        ...table("listings", WORKER_URL),
        read: ["title", "description"],
        actions: [actionCall("@facetdb/hook", "label", { add: "scam" })],
      },
      table("orders", MYSQL_URL),
      table("parts", MSSQL_URL),
      table("notes", SQLITE_URL),
      table("events", MONGO_URL),
      table("stock", POLLING_URL, { connector: "polling" }),
      table("logs", LIBSQL_URL),
      table("ledger", COCKROACH_URL),
    ],
  });
  // `parts` reads its connection string from PARTS_URL, as `database: env("PARTS_URL")` loads.
  return {
    ...config,
    sources: config.sources.map((source) => {
      if (source.name !== "parts") {
        return source;
      }
      const { database: _written, ...rest } = source;
      return { ...rest, databaseEnv: "PARTS_URL" };
    }),
  };
}

let world: PgliteWorld;

beforeAll(async () => {
  world = await createPgliteWorld();
  await world.client.query(
    "create table public.listings (id text primary key, title text not null, description text)",
  );
  const installed = await runInProcess(
    ["migrate", "--yes", "--admin-url", "postgres://admin:admin-pw@localhost:5432/app"],
    {
      projectDir: PROJECT_DIR,
      env: {},
      loadConfig: () => Promise.resolve(readingDatabaseUrl(listingsOnly())),
      engines: postgresEngines(world.connect),
      connect: world.connect,
      pluginHost: (config) => hostOf(config),
    },
    COMMANDS,
  );
  expect(installed.code, installed.stdout + installed.stderr).toBe(0);
  const store = await createStore({ pglite: world.db, secret: STORE_SECRET, clock });
  await store.close();
  await world.client.query(`grant select on facetdb.heartbeats to ${WORKER_ROLE}`);
  // The record doctor must never quote: its key and state in the table, its key in the queue.
  await world.client.query("insert into public.listings values ($1, $2, $2)", [
    RECORD_KEY,
    RECORD_VALUE,
  ]);
  await world.client.query("insert into facetdb.heartbeats (project, at) values ($1, $2)", [
    PROJECT_ID,
    START - 1000,
  ]);
});

afterAll(async () => {
  await world.close();
});

/** The plugin host over the hook plugin, or one whose import fails quoting `said`. */
function hostOf(config: ProjectConfig, failing?: string) {
  return createPluginHost({
    config,
    env: ENV,
    projectDir: PROJECT_DIR,
    coreVersion: VERSION,
    importModule: (specifier) =>
      failing === undefined && specifier === "@facetdb/hook"
        ? Promise.resolve({ default: HOOK })
        : Promise.reject(new Error(failing ?? `no package ${specifier}`)),
    builtins: {},
  });
}

/**
 * The worker login's driver over the installed database: its own server session per connection (the
 * pooler probe), and every statement holding one of `failing` failing as the server would, with
 * `POSTGRES_SAID`.
 */
function driver(failing: readonly string[] = []): SqlConnect {
  const session = sessionNumbers();
  const fails = (text: string) => failing.some((part) => text.includes(part));
  const said = () => Object.assign(new Error(POSTGRES_SAID), { code: "22P02" });
  return () => {
    let entered: Promise<unknown> | undefined;
    const enter = () => {
      entered ??= world.client.query(`set role ${WORKER_ROLE}`);
      return entered;
    };
    const client = ownSession(
      {
        query: async (text, params) => {
          await enter();
          return world.client.query(text, params);
        },
        transaction: async (work) => {
          await enter();
          return world.client.transaction(work);
        },
        pipeline: async (text, paramSets) => {
          await enter();
          return world.client.pipeline(text, paramSets);
        },
        close: async () => {
          await world.client.query("reset role");
        },
      },
      session(),
    );
    return {
      ...client,
      query: (text, params) => (fails(text) ? Promise.reject(said()) : client.query(text, params)),
      transaction: (work) =>
        client.transaction((query) =>
          work((text, params) => (fails(text) ? Promise.reject(said()) : query(text, params))),
        ),
    };
  };
}

/** A model that answers, or one whose every answer is an error quoting every secret. */
function model(answers: boolean): ModelProvider {
  return {
    ask: (request) =>
      answers
        ? Promise.resolve({
            model: request.model,
            answers: { doctor_ping: { type: "noul", probability: 0.9 } },
            usage: { inputTokens: 12, outputTokens: 1 },
          })
        : Promise.reject(new Error(`401 Incorrect API key provided: ${QUOTED_SECRETS}`)),
  };
}

/** An engine of `key` whose database check fails in the words its real engine says it with. */
function failingEngine(key: string, schemes: readonly string[]): EngineEntry {
  const said = ENGINE_SAID[key] ?? "";
  const engine = new FakeEngine({
    name: key,
    schemes,
    checks: [
      { name: "database", looksAt: "connects" },
      { name: "install", looksAt: "reads the catalog" },
    ],
    doctor: (target, deps: DoctorDeps): readonly DoctorCheck[] => [
      {
        name: "database",
        status: "fail",
        detail: `"${target.source}": the server could not be reached as the worker login: ${driverWords(said, deps.hide)}`,
        fix: "check the host, port, database and worker password, and that the server lets this machine connect",
        unreachable: true,
      },
      { name: "install", status: "skip", detail: "not checked: the database check did not pass" },
    ],
  });
  return { key, load: () => Promise.resolve(engine) };
}

/** The other engines: five that fail in their driver's words, one that throws, one that does not load. */
const OTHER_ENGINES: readonly EngineEntry[] = [
  failingEngine("mysql", ["mysql", "mariadb"]),
  failingEngine("mssql", ["mssql", "sqlserver"]),
  failingEngine("sqlite", ["sqlite", "file"]),
  failingEngine("mongodb", ["mongodb", "mongodb+srv"]),
  failingEngine("polling", []),
  {
    key: "libsql",
    load: () =>
      Promise.resolve(
        new FakeEngine({
          name: "libsql",
          schemes: ["libsql"],
          checks: [
            { name: "server", looksAt: "asks the server" },
            { name: "install", looksAt: "reads the catalog" },
          ],
          doctor: () => {
            throw new Error(`${QUOTED_SOURCE_SECRETS} ${POSTGRES_SAID}`);
          },
        }),
      ),
  },
  {
    key: "cockroachdb",
    load: () =>
      Promise.reject(new Error(`Cannot find module 'pg-native' ${QUOTED_SOURCE_SECRETS}`)),
  },
];

type Setup = {
  readonly config: () => Promise<ProjectConfig>;
  readonly failing?: readonly string[];
  readonly answers?: boolean;
  readonly engines?: readonly EngineEntry[];
  /** The plugin host's import fails with these words. */
  readonly pluginFails?: string;
};

/** `facetdb doctor` and `facetdb doctor --json`, each run as the process would. */
async function both(setup: Setup): Promise<readonly [CapturedRun, CapturedRun]> {
  const run = (argv: readonly string[]) => {
    const connect = driver(setup.failing);
    return runInProcess(
      ["doctor", ...argv],
      {
        projectDir: PROJECT_DIR,
        env: ENV,
        loadConfig: setup.config,
        engines: [...postgresEngines(connect), ...(setup.engines ?? [])],
        connect,
        provider: () => model(setup.answers ?? true),
        pluginHost: (config) => hostOf(config, setup.pluginFails),
        clock,
      },
      COMMANDS,
    );
  };
  return [await run([]), await run(["--json"])];
}

/** Everything a run printed, on both streams, for the report a user would paste. */
function printed(run: CapturedRun): string {
  return run.stdout + run.stderr;
}

function expectNothingPlanted(runs: readonly CapturedRun[]): void {
  for (const run of runs) {
    const words = printed(run);
    for (const planted of NEVER) {
      expect(words, `printed ${JSON.stringify(planted)}`).not.toContain(planted);
    }
  }
}

describe("facetdb doctor carries no record content and no secret", () => {
  it("passes with the record in the table and every secret in the environment, and prints none", async () => {
    const runs = await both({ config: () => Promise.resolve(listingsOnly()) });
    for (const run of runs) {
      expect(run.code, printed(run)).toBe(0);
    }
    expectNothingPlanted(runs);
  });

  it("the Postgres engine's database check: a driver's error quoting the row is cut, every secret hidden", async () => {
    const runs = await both({
      config: () => Promise.resolve(listingsOnly()),
      failing: ["current_user"],
    });
    const [text, json] = runs;
    expect(text.code).toBe(1);
    expect(json.code).toBe(1);
    expectNothingPlanted(runs);
    // Still says which check failed, the driver's fixed words, and what to do.
    // The engine blanks its own string (***) before doctor's hide ([hidden]) and the cut ([…]).
    expect(text.stdout).toContain(
      'FAIL  database: "listings" cannot connect to localhost:5432/app: *** [hidden] [hidden] [hidden] [hidden] [hidden] [hidden] *** invalid input syntax for type integer: […] Fix: check the host, port, user and password in DATABASE_URL',
    );
    expect(text.stderr).toContain("error: the database check failed:");
    const body = JSON.parse(json.stdout) as { error: { code: string } };
    expect(body.error.code).toBe("doctor-database");
  });

  it("the Postgres engine's pooler, catalog and heartbeat reads, and the plugin's secret in them", async () => {
    const runs = await both({
      config: () => Promise.resolve(listingsOnly({ provider: "solar-decide" })),
      failing: ["pg_backend_pid", "to_regnamespace", "facetdb.heartbeats"],
    });
    for (const run of runs) {
      expect(run.code).toBe(1);
    }
    expectNothingPlanted(runs);
    const [text] = runs;
    for (const label of ["pooler", "capture", "worker heartbeat"]) {
      expect(text.stdout).toMatch(new RegExp(`FAIL {2}${label}: .*integer: \\[…\\] Fix: `));
    }
  });

  it("every engine, the store door's four reads and the model at once, as plain words and as JSON", async () => {
    const runs = await both({
      config: () => Promise.resolve(everyEngine()),
      failing: ["store_migrations", "facetdb.heartbeats", "question_sets_in_force"],
      answers: false,
      engines: OTHER_ENGINES,
    });
    for (const run of runs) {
      expect(run.code).toBe(1);
    }
    expectNothingPlanted(runs);
    const [text, json] = runs;
    for (const group of [
      "source orders:",
      "source parts:",
      "source notes:",
      "source events:",
      "source stock:",
      "source logs:",
      "source ledger:",
      "store:",
    ]) {
      expect(text.stdout).toContain(group);
    }
    // Each engine's line keeps its driver's fixed words, up to what the driver quoted.
    expect(text.stdout).toContain("Duplicate entry […]");
    expect(text.stdout).toContain("Violation of PRIMARY KEY constraint […]");
    expect(text.stdout).toContain("dup key: […]");
    // An engine that reports its checks only at the end names none when it throws.
    expect(text.stdout).toContain(
      `FAIL  server: "logs": the engine's checks stopped before it reported any: [hidden] [hidden]`,
    );
    expect(text.stdout).toContain("the engine for its database could not be loaded: Cannot find");
    expect(text.stdout).toContain("FAIL  model reachable: the model did not answer: 401 Incorrect");
    const body = JSON.parse(json.stdout) as {
      details: { checks: { id: string; status: string; detail: string }[] };
    };
    expect(body.details.checks.filter((check) => check.status === "fail").length).toBeGreaterThan(
      8,
    );
  });

  it("the store door's pooler and the model's name notes, with the store reachable", async () => {
    const runs = await both({
      config: () => Promise.resolve(everyEngine()),
      failing: ["pg_backend_pid", "question_sets_in_force"],
      engines: OTHER_ENGINES,
    });
    expectNothingPlanted(runs);
    const [text] = runs;
    expect(text.stdout).toMatch(/FAIL {2}pooler: the store on .*integer: \[…\]/);
    expect(text.stdout).toMatch(
      /warn {2}model name: the store could not be read, .*integer: \[…\]/,
    );
  });

  it("a plugin that fails while it loads, quoting its own secret", async () => {
    const runs = await both({
      config: () => Promise.resolve(listingsOnly()),
      pluginFails: `the hook plugin could not start with ${QUOTED_SECRETS}`,
    });
    for (const run of runs) {
      expect(run.code).toBe(1);
    }
    expectNothingPlanted(runs);
    expect(runs[0].stdout).toContain(
      'FAIL  plugins: plugins.hook names the plugin "hook", which failed while it loaded: the hook plugin could not start with [hidden] [hidden]',
    );
  });

  it("a config file that cannot be read, its error quoting every secret the environment holds", async () => {
    const runs = await both({
      config: () => Promise.reject(new Error(`SyntaxError near ${QUOTED_SECRETS}`)),
    });
    for (const run of runs) {
      expect(run.code).toBe(1);
    }
    expectNothingPlanted(runs);
    expect(runs[0].stdout).toContain(
      "facetdb.config.ts could not be read: SyntaxError near [hidden]",
    );
  });

  it("a store password that is an ordinary word leaves FacetDB's own words whole", async () => {
    const ordinary = `postgres://${WORKER_ROLE}:facetdb@localhost:5432/app`;
    const connect = driver(["to_regnamespace"]);
    const result = await runInProcess(
      ["doctor", "--offline"],
      {
        projectDir: PROJECT_DIR,
        env: { ...ENV, DATABASE_URL: ordinary },
        loadConfig: () =>
          Promise.resolve({
            ...listingsOnly(),
            sources: listingsOnly().sources.map((source) => ({ ...source, database: ordinary })),
          }),
        engines: postgresEngines(connect),
        connect,
        pluginHost: (config) => hostOf(config),
        clock,
      },
      COMMANDS,
    );
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("Fix: run facetdb migrate: it prints the SQL first");
    expect(result.stdout).toContain("ok    config: facetdb.config.ts loads");
    expect(result.stdout).toContain(`ok    database: logged in as ${WORKER_ROLE}`);
    expect(result.stderr).toContain("see: https://docs.facetdb.dev/fix/doctor-capture");
  });
});

describe("facetdb doctor stays readable while it hides", () => {
  /** A doctor run over `config` with `engines` beside the Postgres one and a host from `host`. */
  function run(
    config: ProjectConfig,
    options: {
      readonly engines?: readonly EngineEntry[];
      readonly env?: Record<string, string>;
      readonly host?: (config: ProjectConfig) => ReturnType<typeof hostOf>;
    } = {},
  ) {
    const connect = driver();
    return runInProcess(
      ["doctor", "--offline"],
      {
        projectDir: PROJECT_DIR,
        env: { ...ENV, ...options.env },
        loadConfig: () => Promise.resolve(config),
        engines: [...postgresEngines(connect), ...(options.engines ?? [])],
        connect,
        pluginHost: options.host ?? ((loaded) => hostOf(loaded)),
        clock,
      },
      COMMANDS,
    );
  }

  it("a non-secret plugin setting does not blank a doctor line when the host did not load", async () => {
    // The channel's value is also the source's name: were it netted, "listings" would go.
    const config = {
      ...listingsOnly(),
      plugins: { hook: { token: env("HOOK_TOKEN"), channel: env("HOOK_CHANNEL") } },
    };
    const result = await run(config, {
      env: { HOOK_CHANNEL: "listings" },
      host: (loaded) =>
        hostOf(loaded, `the hook plugin could not start for listings: bad token${PLUGIN_SECRET}`),
    });
    expect(result.code).toBe(1);
    expect(result.stdout).toContain(`ok    database: logged in as ${WORKER_ROLE}: listings on`);
    // In the plugin's own words both are hidden, the token even glued to a word.
    expect(result.stdout).toContain(
      "the hook plugin could not start for [hidden]: bad token[hidden]",
    );
    expect(result.stdout).not.toContain(PLUGIN_SECRET);
  });

  it("names the check an engine stopped in only when the engine reported the ones before it", async () => {
    const engine = new FakeEngine({
      name: "mysql",
      schemes: ["mysql"],
      checks: [
        { name: "database", looksAt: "connects" },
        { name: "install", looksAt: "reads the catalog" },
        { name: "queue", looksAt: "counts the jobs" },
      ],
      doctor: (_target, deps) => {
        deps.onCheck?.({ name: "database", status: "ok", detail: "connected" });
        throw new Error(`could not read "${RECORD_VALUE}"`);
      },
    });
    const config = facetdb({
      model: "jev-1.14.0",
      sources: [
        {
          name: "listings",
          database: WORKER_URL,
          table: "listings",
          read: ["title"],
          questions: QUESTIONS,
        },
        {
          name: "orders",
          database: MYSQL_URL,
          table: "orders",
          read: ["title"],
          questions: QUESTIONS,
        },
      ],
    });
    const result = await run(config, {
      engines: [{ key: "mysql", load: () => Promise.resolve(engine) }],
    });
    expect(result.stdout).toContain("ok    database: connected");
    expect(result.stdout).toContain(
      'FAIL  install: "orders": the install check stopped: could not read […]',
    );
    expect(result.stdout).toContain("skip  queue: not checked: the install check stopped");
    expect(result.stdout).not.toContain(RECORD_VALUE);
  });

  it("a CliError a check lets escape keeps its code and its fix, under the report's net", async () => {
    const config = { ...listingsOnly(), provider: "hook/solar" };
    const result = await run(config, {
      host: async (loaded) => {
        const host = await hostOf(loaded);
        return {
          ...host,
          plugin: (name) => {
            if (name === "hook") {
              throw new CliError(
                "plugin-invalid",
                `the plugin hook changed under ${STORE_SECRET}`,
                `reinstall it, then unset ${MODEL_KEY}`,
              );
            }
            return host.plugin(name);
          },
        };
      },
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      "error: the plugin hook changed under [hidden]\nfix: reinstall it, then unset [hidden]",
    );
    expect(result.stderr).toContain("see: https://docs.facetdb.dev/fix/plugin-invalid");
  });
});
