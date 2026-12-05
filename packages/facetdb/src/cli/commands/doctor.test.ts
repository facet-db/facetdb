import { type DoctorCheck, HEARTBEAT_LOSS_MS } from "@facetdb/core";
import { FakeEngine } from "@facetdb/core/testing";
import { createFakeProvider, type FakeProvider } from "@facetdb/model";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  ConfigError,
  choice,
  facetdb,
  noul,
  type ProjectConfig,
  type SourceInput,
} from "../../config/index.ts";
import { CliError, type EngineEntry, runInProcess } from "../program.ts";
import {
  createPgliteWorld,
  createStore,
  freshPglite,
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
 * `facetdb doctor` through the in-process runner: PGlite holds the database (installed by the real
 * `facetdb migrate`, then damaged one way at a time), the store the worker would have made holds the
 * heartbeat (doctor reads it with one select and never opens the store),
 * a fake clock ages it, and a scripted fake provider stands in for the model. Each check has a
 * test that makes it, and only it, fail.
 */

const ADMIN_URL = "postgres://admin:s3cret-admin-password@localhost:5432/app";
const WORKER_URL = `postgres://${WORKER_ROLE}:s3cret-worker-password@localhost:5432/app`;
/** The project directory's name is the project's id: the heartbeat's key. */
const PROJECT_DIR = "/work/listings-app";
const PROJECT_ID = "listings-app";
const SECRET = "a-long-random-secret-for-doctor-tests";
const START = 10_000_000;

function configWith(
  source: Partial<SourceInput> = {},
  project: { readonly modelUrl?: string } = {},
): ProjectConfig {
  return facetdb({
    model: "jev-1.14.0",
    ...(project.modelUrl === undefined ? {} : { modelUrl: project.modelUrl }),
    sources: [
      {
        name: "listings",
        database: WORKER_URL,
        table: "listings",
        read: ["title", "description"],
        questions: {
          is_scam: noul("Is this listing a scam?"),
          category: choice("Which category is this listing?", { car: "A car", flat: "A flat" }),
        },
        ...source,
      },
    ],
  });
}

let world: PgliteWorld;
// Its sleeps end only when a test moves it: each doctor step's 10-second bound waits.
const clock = new SteppedClock(START);

/**
 * One installed database for the whole file, built once by the real `facetdb migrate` (installing
 * is the slow part): `listings` inline, `gadgets` in side-table mode. Each test runs inside a
 * transaction and damages the install in it, and the rollback after puts it back.
 */
beforeAll(async () => {
  world = await createPgliteWorld();
  await world.client.query(
    "create table public.listings (id text primary key, title text not null, description text)",
  );
  await world.client.query(
    "create table public.gadgets (id text primary key, title text not null, description text)",
  );
  const installed = [
    configWith(),
    configWith({ name: "gadgets", table: "gadgets", storage: "side-table" }),
  ];
  for (const config of installed) {
    await install(config);
  }
  // The store as its owner login made it; the operator then lets the worker login read the heartbeats.
  const store = await createStore({ pglite: world.db, secret: SECRET, clock });
  await store.close();
  await world.client.query(`grant select on facetdb.heartbeats to ${WORKER_ROLE}`);
});

afterAll(async () => {
  await world.close();
});

beforeEach(async () => {
  await world.db.exec("begin");
});

afterEach(async () => {
  await world.db.exec("rollback");
});

/** The connection a worker login would get: the same engine, with its privileges for the session. */
function asWorker(role: string | null = WORKER_ROLE): SqlConnect {
  const session = sessionNumbers();
  return () => {
    let entered: Promise<unknown> | undefined;
    const enter = () => {
      entered ??= role === null ? Promise.resolve() : world.client.query(`set role ${role}`);
      return entered;
    };
    // Each connection answers the pooler probe from a server session of its own.
    return ownSession(
      {
        query: async (text, params) => {
          await enter();
          // The test wraps everything in one transaction; a savepoint lets a failed query leave the
          // connection usable, as it is on a real one.
          await world.client.query("savepoint doctor_query");
          try {
            const rows = await world.client.query(text, params);
            await world.client.query("release savepoint doctor_query");
            return rows;
          } catch (error) {
            await world.client.query("rollback to savepoint doctor_query");
            throw error;
          }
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
  };
}

/** Installs with the real `facetdb migrate`, as the admin, the store in the source's database. */
async function install(config: ProjectConfig): Promise<void> {
  const result = await runInProcess(
    ["migrate", "--yes", "--admin-url", ADMIN_URL],
    {
      projectDir: PROJECT_DIR,
      env: {},
      loadConfig: () => Promise.resolve(readingDatabaseUrl(config)),
      engines: postgresEngines(world.connect),
      connect: world.connect,
      // A side-table install times its lock on the table with the command's clock.
      clock,
    },
    COMMANDS,
  );
  expect(result.code, result.stderr).toBe(0);
}

/** A model that answers every question with certainty, so doctor's tiny question gets an answer. */
function fakeModel(script: Parameters<typeof createFakeProvider>[0] = {}): FakeProvider {
  return createFakeProvider({ defaults: { noul: 0.9 }, ...script });
}

const goodEnv = {
  DATABASE_URL: WORKER_URL,
  FACETDB_SECRET: SECRET,
  TYPESAFE_API_KEY: "tsk-s3cret-model-key",
};

type Setup = {
  readonly config?: ProjectConfig;
  readonly env?: Record<string, string | undefined>;
  readonly connect?: SqlConnect;
  readonly provider?: FakeProvider;
  readonly loadConfig?: () => Promise<ProjectConfig>;
  /** The project directory, whose name is the project's id; the default one has a heartbeat saved. */
  readonly projectDir?: string;
  /** Engines registered beside the Postgres one, as main.ts appends theirs. */
  readonly moreEngines?: readonly EngineEntry[];
};

function doctor(argv: readonly string[], setup: Setup = {}) {
  const provider = setup.provider ?? fakeModel();
  // The source's engine and the store door connect through the same driver, as in the process.
  const connect = setup.connect ?? asWorker();
  return runInProcess(
    ["doctor", ...argv],
    {
      projectDir: setup.projectDir ?? PROJECT_DIR,
      env: setup.env ?? goodEnv,
      loadConfig: setup.loadConfig ?? (() => Promise.resolve(setup.config ?? configWith())),
      engines: [...postgresEngines(connect), ...(setup.moreEngines ?? [])],
      connect,
      provider: () => provider,
      clock,
    },
    COMMANDS,
  );
}

/** The report's lines, without the heading words: `["ok  config: …", …]`. */
function lines(stdout: string): string[] {
  return stdout.split("\n").filter((text) => text !== "");
}

function lineFor(stdout: string, label: string): string {
  const found = lines(stdout).find((text) => text.slice(6).startsWith(`${label}:`));
  if (found === undefined) {
    throw new Error(`no line for ${label} in:\n${stdout}`);
  }
  return found;
}

async function beat(msAgo: number): Promise<void> {
  await world.client.query(
    `insert into facetdb.heartbeats (project, at) values ($1, $2)
     on conflict (project) do update set at = excluded.at`,
    [PROJECT_ID, clock.now() - msAgo],
  );
}

describe("facetdb doctor, when everything is in place", () => {
  it("prints one ok line per check in order, exits 0, and asks the model one tiny question", async () => {
    await beat(30_000);
    const provider = fakeModel();
    const result = await doctor([], { provider });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    const printed = lines(result.stdout);
    expect(
      printed.slice(0, -1).map((text) => text.slice(0, 6) + text.slice(6).split(":")[0]),
    ).toEqual([
      "ok    config",
      "      engine",
      "ok    database",
      "ok    pooler",
      "ok    capture",
      "ok    install",
      "ok    worker heartbeat",
      "ok    clock",
      "ok    model key",
      "ok    model reachable",
      "ok    FACETDB_SECRET",
    ]);
    // The engine's line names it before its checks, and is no check of its own.
    expect(printed[1]).toBe("      engine: postgres, for Postgres");
    expect(printed.at(-1)).toBe("All 10 checks passed.");
    expect(lineFor(result.stdout, "worker heartbeat")).toContain("30 seconds ago");
    expect(lineFor(result.stdout, "database")).toContain(`logged in as ${WORKER_ROLE}`);
    expect(provider.callCount).toBe(1);
    expect(provider.requests[0]?.model).toBe("jev-1.14.0");
    expect(result.stderr).toBe("");
  });

  it("never prints a secret", async () => {
    await beat(0);
    const result = await doctor([]);
    const everything = result.stdout + result.stderr;
    for (const secret of ["s3cret-worker-password", "s3cret-model-key", SECRET]) {
      expect(everything).not.toContain(secret);
    }
  });

  it("--json lists every check as data", async () => {
    await beat(1000);
    const result = await doctor(["--json"]);
    expect(result.code, result.stderr).toBe(0);
    const parsed = JSON.parse(result.stdout) as {
      ok: boolean;
      checks: { id: string; status: string }[];
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.checks.map((check) => `${check.id}:${check.status}`)).toEqual([
      "config:ok",
      "database:ok",
      "pooler:ok",
      "capture:ok",
      "install:ok",
      "worker:ok",
      "clock:ok",
      "model-key:ok",
      "model-reachable:ok",
      "secret:ok",
    ]);
  });

  it("checks a side-table install on the side table's columns", async () => {
    const config = configWith({ name: "gadgets", table: "gadgets", storage: "side-table" });
    await beat(0);
    const result = await doctor([], { config });
    expect(result.code, result.stdout + result.stderr).toBe(0);

    await world.client.query("alter table facetdb.gadgets_answers drop column category cascade");
    const broken = await doctor([], { config });
    expect(broken.code).toBe(1);
    expect(lineFor(broken.stdout, "install")).toContain(
      "facetdb.gadgets_answers lacks the answer columns category",
    );
  });

  it("is fine with no table source at all: an API source has nothing to install", async () => {
    await beat(0);
    const config = facetdb({
      model: "jev-1.14.0",
      sources: [
        {
          name: "tickets",
          api: true,
          read: ["subject"],
          questions: { urgent: noul("Is this urgent?") },
        },
      ],
    });
    const result = await doctor([], { config });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    expect(lineFor(result.stdout, "database")).toContain("no source reads a table");
  });
});

describe("facetdb doctor names the first failing check and says how to fix it", () => {
  it("config: a config that does not load fails first, and the checks that need it are skipped", async () => {
    const result = await doctor([], {
      loadConfig: () =>
        Promise.reject(
          new ConfigError([{ path: "sources[0].questions.urgency", message: "is not a question" }]),
        ),
    });
    expect(result.code).toBe(1);
    const config = lineFor(result.stdout, "config");
    expect(config).toMatch(/^FAIL/);
    expect(config).toContain("sources[0].questions.urgency: is not a question");
    expect(config).toContain("Fix: do what each problem says in facetdb.config.ts");
    expect(lineFor(result.stdout, "database")).toMatch(/^skip.*the config did not load/);
    expect(lineFor(result.stdout, "install")).toMatch(/^skip/);
    expect(lineFor(result.stdout, "model reachable")).toMatch(/^skip/);
    // The secret needs no config, so it is still checked.
    expect(lineFor(result.stdout, "FACETDB_SECRET")).toMatch(/^ok/);
    expect(result.stderr).toContain("error: the config check failed:");
    expect(result.stderr).toContain("see: https://docs.facetdb.dev/fix/doctor-config");
  });

  it("config: a file that cannot be read says so", async () => {
    const result = await doctor([], {
      loadConfig: () => Promise.reject(new Error("no such file")),
    });
    expect(result.code).toBe(1);
    expect(lineFor(result.stdout, "config")).toContain("could not be read: no such file");
  });

  it("database: a connection that fails, with the password left out", async () => {
    const result = await doctor([], {
      connect: () => {
        throw new CliError("database-url", `connect ECONNREFUSED using ${WORKER_URL}`, "n/a");
      },
    });
    expect(result.code).toBe(1);
    const database = lineFor(result.stdout, "database");
    expect(database).toMatch(/^FAIL/);
    expect(database).toContain('"listings" cannot connect to localhost:5432/app');
    expect(database).toContain("ECONNREFUSED");
    expect(result.stdout + result.stderr).not.toContain("s3cret-worker-password");
    expect(result.stderr).toContain("error: the database check failed:");
    expect(lineFor(result.stdout, "install")).toMatch(/^skip.*database check did not pass/);
  });

  it("database: a pooler-suffixed worker login passes and the line names the suffix", async () => {
    await beat(0);
    const pooled = configWith({
      database: `postgres://${WORKER_ROLE}.jkqrabcd:s3cret-worker-password@aws-0.pooler.supabase.com:5432/postgres?sslmode=require`,
    });
    const result = await doctor([], { config: pooled });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    const database = lineFor(result.stdout, "database");
    expect(database).toMatch(/^ok/);
    expect(database).toContain(
      `logged in as ${WORKER_ROLE} (through a pooler as ${WORKER_ROLE}.jkqrabcd)`,
    );
    expect(result.stdout + result.stderr).not.toContain("s3cret-worker-password");
  });

  it("database: a login that is not the worker's", async () => {
    const result = await doctor([], { connect: asWorker(null) });
    expect(result.code).toBe(1);
    const database = lineFor(result.stdout, "database");
    expect(database).toContain(
      `logs in as postgres on localhost:5432/app, not as the worker login ${WORKER_ROLE}`,
    );
    expect(database).toContain(
      `postgres://${WORKER_ROLE}:<a long random password>@<host>/<database>`,
    );
  });

  it("database: a pooler-suffixed worker URL whose login is another role fails on current_user", async () => {
    // The URL names the worker login through a pooler, but the server says the session is another
    // role's: the check believes `current_user`, never the user written in the URL.
    const pooled = configWith({
      database: `postgres://${WORKER_ROLE}.jkqrabcd:s3cret-worker-password@aws-0.pooler.supabase.com:5432/postgres?sslmode=require`,
    });
    const result = await doctor([], { config: pooled, connect: asWorker(null) });
    expect(result.code).toBe(1);
    const database = lineFor(result.stdout, "database");
    expect(database).toMatch(/^FAIL/);
    expect(database).toContain(
      `"listings" logs in as postgres on aws-0.pooler.supabase.com:5432/postgres, not as the worker login ${WORKER_ROLE}`,
    );
    expect(database).not.toContain("through a pooler");
    expect(result.stdout + result.stderr).not.toContain("s3cret-worker-password");
  });

  it("database: a connection string the environment does not hold", async () => {
    const { database: _written, ...rest } = configWith()
      .sources[0] as ProjectConfig["sources"][number];
    const config: ProjectConfig = {
      ...configWith(),
      sources: [{ ...rest, databaseEnv: "LISTINGS_URL" }],
    };
    const result = await doctor([], { config, env: { ...goodEnv, DATABASE_URL: undefined } });
    expect(result.code).toBe(1);
    expect(lineFor(result.stdout, "database")).toContain(
      'LISTINGS_URL is not set, so "listings" has no database to connect to',
    );
    expect(lineFor(result.stdout, "database")).toContain("Fix: set LISTINGS_URL to postgres://");
    // The engine is not known without a connection string: the page shows every database's shape.
    expect(lineFor(result.stdout, "database")).toContain(
      "or the worker's connection string for your database in the shape https://docs.facetdb.dev/databases shows",
    );
  });

  describe("capture: what means the install is gone", () => {
    beforeEach(async () => {
      await beat(0);
    });

    /** The capture line of a failing run, and the install line beside it. */
    async function captureLines(): Promise<{ capture: string; install: string }> {
      const result = await doctor([], { config: configWith() });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("error: the capture check failed:");
      return {
        capture: lineFor(result.stdout, "capture"),
        install: lineFor(result.stdout, "install"),
      };
    }

    it("the schema is missing", async () => {
      await world.client.query("drop schema facetdb cascade");
      const { capture } = await captureLines();
      expect(capture).toContain("listings: the facetdb schema does not exist");
    });

    it("the jobs table is missing", async () => {
      await world.client.query("drop table facetdb.jobs cascade");
      const { capture, install } = await captureLines();
      expect(capture).toContain("listings: the jobs table facetdb.jobs does not exist");
      expect(capture).toContain("Fix: run facetdb migrate");
      expect(capture).toContain("See https://docs.facetdb.dev/fix/doctor-capture");
      expect(install).toMatch(/^ok/);
    });

    it("the trigger is missing", async () => {
      await world.client.query("drop trigger facetdb_listings on public.listings");
      const { capture, install } = await captureLines();
      expect(capture).toContain(
        "public.listings has no trigger facetdb_listings, so changes are not queued",
      );
      expect(install).toMatch(/^ok/);
    });

    it("the trigger is disabled", async () => {
      await world.client.query("alter table public.listings disable trigger facetdb_listings");
      const { capture, install } = await captureLines();
      expect(capture).toContain("the trigger facetdb_listings on public.listings is disabled");
      expect(install).toMatch(/^ok/);
    });

    it("the table itself is gone", async () => {
      await world.client.query("drop table public.listings cascade");
      const { capture, install } = await captureLines();
      expect(capture).toContain("the table public.listings does not exist");
      expect(install).toMatch(/^skip.*the table does not exist/);
    });

    it("nothing was ever installed: the capture fails first, the install beside it", async () => {
      await world.client.query("drop schema facetdb cascade");
      await world.client.query("drop trigger if exists facetdb_listings on public.listings");
      await world.client.query("alter table public.listings drop column category");
      const { capture, install } = await captureLines();
      expect(capture).toContain("the facetdb schema does not exist");
      expect(capture).toContain("has no trigger");
      expect(install).toMatch(/^FAIL/);
      expect(install).toContain("lacks the answer columns");
    });
  });

  describe("install: what an install behind the file lacks", () => {
    beforeEach(async () => {
      await beat(0);
    });

    async function installLine(config: ProjectConfig = configWith()): Promise<string> {
      const result = await doctor([], { config });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("error: the install check failed:");
      expect(lineFor(result.stdout, "capture")).toMatch(/^ok/);
      return lineFor(result.stdout, "install");
    }

    it("the trigger watches other columns than the questions read", async () => {
      expect(await installLine(configWith({ read: ["title"] }))).toContain(
        "the trigger on public.listings watches description,title, not the columns the questions read (title)",
      );
    });

    it("an answer column is missing", async () => {
      await world.client.query("alter table public.listings drop column category");
      expect(await installLine()).toContain("public.listings lacks the answer columns category");
    });
  });

  describe("worker heartbeat", () => {
    beforeEach(async () => {});

    it("the worker has never reported", async () => {
      // A project directory no other test beats for: the store is shared across the file.
      const result = await doctor([], { projectDir: "/work/never-ran" });
      expect(result.code).toBe(1);
      const line = lineFor(result.stdout, "worker heartbeat");
      expect(line).toMatch(/^FAIL/);
      expect(line).toContain("has never sent a heartbeat");
      expect(line).toContain("Fix: start it with facetdb worker");
      expect(result.stderr).toContain("error: the worker heartbeat check failed:");
    });

    it("the last heartbeat is older than two minutes", async () => {
      await beat(HEARTBEAT_LOSS_MS + 180_000);
      const result = await doctor([]);
      expect(result.code).toBe(1);
      expect(lineFor(result.stdout, "worker heartbeat")).toContain(
        "the last heartbeat was 5 minutes ago, and a worker counts as down after 2 minutes",
      );
    });

    it("exactly two minutes is already down; just under is alive", async () => {
      await beat(HEARTBEAT_LOSS_MS);
      expect((await doctor([])).code).toBe(1);
      await beat(HEARTBEAT_LOSS_MS - 1);
      expect((await doctor([])).code).toBe(0);
    });

    const schemaObjects =
      "select count(*)::int as n from pg_catalog.pg_class c join pg_catalog.pg_namespace s on s.oid = c.relnamespace where s.nspname = 'facetdb'";

    it("DATABASE_URL is not set: the check says so and what to set", async () => {
      const result = await doctor([], { env: { ...goodEnv, DATABASE_URL: undefined } });
      expect(result.code).toBe(1);
      const line = lineFor(result.stdout, "worker heartbeat");
      expect(line).toMatch(/^FAIL.*DATABASE_URL is not set/);
      expect(line).toContain("Fix: set DATABASE_URL");
    });

    it("reads with one select as the worker login: no store is opened and nothing is created", async () => {
      await beat(30_000);
      // The runner's default `store` rejects when called, and the worker login cannot create
      // anything in the facetdb schema: the check passes only by reading.
      const before = await world.client.query(schemaObjects);
      const result = await doctor([]);
      expect(result.code, result.stdout + result.stderr).toBe(0);
      expect(lineFor(result.stdout, "worker heartbeat")).toContain("30 seconds ago");
      expect(await world.client.query(schemaObjects)).toEqual(before);
    });

    it("an owner login does not create the store: with none yet, the check fails and the schema stays absent", async () => {
      await world.client.query("drop schema facetdb cascade");
      const result = await doctor([], { connect: asWorker(null) });
      expect(result.code).toBe(1);
      const line = lineFor(result.stdout, "worker heartbeat");
      expect(line).toMatch(/^FAIL.*no heartbeats table/);
      expect(line).toContain("Fix: run facetdb migrate");
      const schema = await world.client.query("select to_regnamespace('facetdb')::text as name");
      expect(schema[0]?.["name"]).toBeNull();
    });

    it("a login that may not read the heartbeats: says so and what to grant", async () => {
      await world.client.query(`revoke select on facetdb.heartbeats from ${WORKER_ROLE}`);
      const result = await doctor([]);
      expect(result.code).toBe(1);
      const line = lineFor(result.stdout, "worker heartbeat");
      expect(line).toMatch(/^FAIL.*may not read the store's heartbeats/);
      expect(line).toContain("Fix: grant select on facetdb.heartbeats");
    });

    it("the read fails some other way, with the connection string and secret left out", async () => {
      const worker = asWorker()(WORKER_URL);
      const result = await doctor([], {
        connect: () => ({
          ...worker,
          query: (text, params) =>
            text.includes("facetdb.heartbeats")
              ? Promise.reject(new Error(`connection to ${WORKER_URL} lost; key ${SECRET}`))
              : worker.query(text, params),
        }),
      });
      expect(result.code).toBe(1);
      expect(lineFor(result.stdout, "worker heartbeat")).toContain("the store could not be read");
      expect(result.stdout + result.stderr).not.toContain("s3cret-worker-password");
      expect(result.stdout + result.stderr).not.toContain(SECRET);
    });

    it("needs no FACETDB_SECRET: it is still read, and only the secret check fails", async () => {
      await beat(0);
      const result = await doctor([], { env: { ...goodEnv, FACETDB_SECRET: undefined } });
      expect(result.code).toBe(1);
      expect(lineFor(result.stdout, "worker heartbeat")).toMatch(/^ok/);
      expect(lineFor(result.stdout, "FACETDB_SECRET")).toMatch(/^FAIL/);
      expect(result.stderr).toContain("error: the FACETDB_SECRET check failed:");
    });
  });

  describe("model", () => {
    beforeEach(async () => {
      await beat(0);
    });

    it("the model key is missing: the reachability check is not attempted", async () => {
      const provider = fakeModel();
      const result = await doctor([], {
        provider,
        env: { ...goodEnv, TYPESAFE_API_KEY: undefined },
      });
      expect(result.code).toBe(1);
      const line = lineFor(result.stdout, "model key");
      expect(line).toMatch(/^FAIL/);
      expect(line).toContain("TYPESAFE_API_KEY is not set");
      expect(line).toContain("or set modelUrl in the config to a compatible server");
      expect(lineFor(result.stdout, "model reachable")).toMatch(
        /^skip.*model key check did not pass/,
      );
      expect(provider.callCount).toBe(0);
      expect(result.stderr).toContain("error: the model key check failed:");
    });

    it("an empty key counts as missing", async () => {
      const result = await doctor([], { env: { ...goodEnv, TYPESAFE_API_KEY: "" } });
      expect(result.code).toBe(1);
      expect(lineFor(result.stdout, "model key")).toMatch(/^FAIL/);
    });

    it("a compatible server needs no TypeSafe key", async () => {
      const provider = fakeModel();
      const result = await doctor([], {
        provider,
        config: configWith({}, { modelUrl: "http://localhost:11434" }),
        env: { ...goodEnv, TYPESAFE_API_KEY: undefined },
      });
      expect(result.code, result.stdout + result.stderr).toBe(0);
      expect(lineFor(result.stdout, "model key")).toContain("http://localhost:11434");
      expect(provider.callCount).toBe(1);
    });

    it("the provider cannot be reached, and the key is left out of the message", async () => {
      const failing = fakeModel({ failures: { 0: { kind: "timeout" } } });
      const result = await doctor([], { provider: failing });
      expect(result.code).toBe(1);
      const line = lineFor(result.stdout, "model reachable");
      expect(line).toMatch(/^FAIL/);
      expect(line).toContain("the model did not answer");
      expect(line).toContain("facetdb doctor --offline");
      expect(result.stderr).toContain("error: the model reachable check failed:");
      expect(result.stdout + result.stderr).not.toContain("s3cret-model-key");
    });

    it("a provider that throws because no key reached it is the same failure, in words", async () => {
      const result = await doctor([], {
        provider: {
          callCount: 0,
          requests: [],
          ask: () => Promise.reject(new Error("401 for key tsk-s3cret-model-key")),
        },
      });
      expect(result.code).toBe(1);
      expect(lineFor(result.stdout, "model reachable")).toContain("401 for key [hidden]");
    });

    it("--offline leaves the network check out and passes", async () => {
      const provider = fakeModel({ failures: { 0: { kind: "timeout" } } });
      const result = await doctor(["--offline"], { provider });
      expect(result.code, result.stdout + result.stderr).toBe(0);
      expect(lineFor(result.stdout, "model reachable")).toMatch(/^skip.*--offline/);
      expect(provider.callCount).toBe(0);
    });
  });

  it("FACETDB_SECRET: not set", async () => {
    await beat(0);
    const result = await doctor([], { env: { ...goodEnv, FACETDB_SECRET: "" } });
    expect(result.code).toBe(1);
    const line = lineFor(result.stdout, "FACETDB_SECRET");
    expect(line).toMatch(/^FAIL/);
    expect(line).toContain("openssl rand -hex 32");
  });
});

describe("facetdb doctor, TLS to a remote database", () => {
  const REMOTE_PLAIN = `postgres://${WORKER_ROLE}:s3cret-worker-password@db.example.com/x`;

  /** Every URL a connection was opened to, wrapped around the real fake database. */
  function watching(): { readonly connect: SqlConnect; readonly urls: string[] } {
    const urls: string[] = [];
    const inner = asWorker();
    return {
      urls,
      connect: (url) => {
        urls.push(url);
        return inner(url);
      },
    };
  }

  it("fails the database check on a plaintext remote URL, naming the variable, before connecting", async () => {
    const seen = watching();
    const result = await doctor(["--offline"], {
      config: configWith({ database: REMOTE_PLAIN }),
      connect: seen.connect,
    });
    expect(result.code).toBe(1);
    const database = lineFor(result.stdout, "database");
    expect(database).toMatch(/^FAIL/);
    expect(database).toContain(
      '"listings": DATABASE_URL reaches db.example.com without TLS, so the password in it would travel in the clear',
    );
    expect(database).toContain(
      "Fix: add ?sslmode=require to DATABASE_URL, or pass --allow-insecure if that network is trusted.",
    );
    // The store's own words ("set allowInsecure") are not a CLI instruction.
    expect(database).not.toContain("set allowInsecure");
    expect(lineFor(result.stdout, "install")).toMatch(/^skip/);
    expect(seen.urls.filter((url) => url.includes("db.example.com"))).toEqual([]);
    expect(result.stdout + result.stderr).not.toContain("s3cret-worker-password");
  });

  it("names the variable the source reads, not DATABASE_URL, when the config says another", async () => {
    // What the loader makes of `database: process.env.LISTINGS_URL`: the variable's name, and the value read.
    const base = configWith();
    const config: ProjectConfig = {
      ...base,
      sources: base.sources.map(({ database: _database, ...source }) => ({
        ...source,
        database: REMOTE_PLAIN,
        databaseEnv: "LISTINGS_URL",
      })),
    };
    const result = await doctor(["--offline"], { config });
    const database = lineFor(result.stdout, "database");
    expect(database).toContain('"listings": LISTINGS_URL reaches db.example.com without TLS');
    expect(database).toContain(
      "Fix: add ?sslmode=require to LISTINGS_URL, or pass --allow-insecure if that network is trusted.",
    );
  });

  it("fails the worker heartbeat check when DATABASE_URL is a plaintext remote URL", async () => {
    const seen = watching();
    const result = await doctor(["--offline"], {
      env: { ...goodEnv, DATABASE_URL: REMOTE_PLAIN },
      connect: seen.connect,
    });
    expect(result.code).toBe(1);
    const heartbeat = lineFor(result.stdout, "worker heartbeat");
    expect(heartbeat).toMatch(/^FAIL/);
    expect(heartbeat).toContain("DATABASE_URL reaches db.example.com without TLS");
    expect(heartbeat).toContain("Fix: add ?sslmode=require to DATABASE_URL");
    expect(seen.urls).not.toContain(REMOTE_PLAIN);
  });

  it("passes with ?sslmode=require, and on a loopback host without it", async () => {
    await beat(0);
    const remote = await doctor([], {
      config: configWith({ database: `${REMOTE_PLAIN}?sslmode=require` }),
      env: { ...goodEnv, DATABASE_URL: `${REMOTE_PLAIN}?sslmode=require` },
    });
    expect(remote.code, remote.stdout + remote.stderr).toBe(0);
    expect(lineFor(remote.stdout, "database")).toContain("listings on db.example.com/x");
    const local = await doctor([]);
    expect(local.code, local.stdout + local.stderr).toBe(0);
  });

  it("--allow-insecure passes a plaintext remote URL on a trusted network", async () => {
    await beat(0);
    const result = await doctor(["--allow-insecure"], {
      config: configWith({ database: REMOTE_PLAIN }),
      env: { ...goodEnv, DATABASE_URL: REMOTE_PLAIN },
    });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    expect(lineFor(result.stdout, "database")).toMatch(/^ok/);
  });
});

/** The connection of `asWorker`, whose `select 1` round trips take the given milliseconds on the fake clock. */
function farAway(trips: readonly number[]): SqlConnect {
  const inner = asWorker();
  return (url) => {
    const connection = inner(url);
    let taken = 0;
    return {
      ...connection,
      query: (text, params) => {
        if (text === "select 1") {
          clock.advance(trips[taken % trips.length] ?? 0);
          taken += 1;
        }
        return connection.query(text, params);
      },
    };
  };
}

describe("facetdb doctor, how far the database is", () => {
  it("prints the median of three round trips on the database line, with no warning when near", async () => {
    await beat(0);
    const result = await doctor([], { connect: farAway([12]) });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    expect(lineFor(result.stdout, "database")).toContain(
      "listings on localhost:5432/app (round trip 12 ms)",
    );
    expect(lines(result.stdout).some((text) => text.startsWith("warn"))).toBe(false);
    expect(lines(result.stdout).at(-1)).toBe("All 10 checks passed.");
  });

  it("takes the median, so one slow trip does not decide", async () => {
    await beat(0);
    const result = await doctor([], { connect: farAway([300, 12, 14]) });
    expect(lineFor(result.stdout, "database")).toContain("round trip 14 ms");
    expect(lines(result.stdout).some((text) => text.startsWith("warn"))).toBe(false);
  });

  it("at 190 ms adds a warn line after the database line, and the exit code stays 0", async () => {
    await beat(0);
    const result = await doctor([], { connect: farAway([190]) });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    expect(lineFor(result.stdout, "database")).toMatch(/^ok.*round trip 190 ms/);
    const printed = lines(result.stdout);
    const warn = printed.findIndex((text) => text.startsWith("warn"));
    expect(printed[warn]).toBe(
      "warn  distance: the database answers in 190 ms; run the worker in the same region for fast answers",
    );
    expect(printed[warn - 1]).toMatch(/^ok\s+database:/);
    expect(printed.at(-1)).toBe("All 10 checks passed.");
    expect(result.stderr).toBe("");
  });

  it("100 ms is not far; 101 ms is", async () => {
    await beat(0);
    const edge = await doctor([], { connect: farAway([100]) });
    expect(lines(edge.stdout).some((text) => text.startsWith("warn"))).toBe(false);
    const over = await doctor([], { connect: farAway([101]) });
    expect(lines(over.stdout).some((text) => text.startsWith("warn"))).toBe(true);
  });

  it("does not count the warning as a check, a failure or a reason to exit 1", async () => {
    await beat(0);
    const failing = await doctor([], {
      connect: farAway([190]),
      env: { DATABASE_URL: WORKER_URL, TYPESAFE_API_KEY: "tsk-s3cret-model-key" },
    });
    expect(failing.code).toBe(1);
    expect(lines(failing.stdout).at(-1)).toBe("1 of 10 checks failed.");
    expect(lines(failing.stdout).some((text) => text.startsWith("warn  distance"))).toBe(true);
    const json = await doctor(["--json"], { connect: farAway([190]) });
    expect(json.code, json.stderr).toBe(0);
    const parsed = JSON.parse(json.stdout) as {
      checks: { id: string; status: string }[];
      warnings: { id: string; status: string; detail: string }[];
    };
    // A warning is not a check: it has a field of its own, and `checks` holds only the 9 checks.
    expect(parsed.checks.map((check) => check.id)).toEqual([
      "config",
      "database",
      "pooler",
      "capture",
      "install",
      "worker",
      "clock",
      "model-key",
      "model-reachable",
      "secret",
    ]);
    expect(parsed.checks.every((check) => check.status === "ok")).toBe(true);
    expect(parsed.warnings).toEqual([
      {
        id: "distance",
        label: "distance",
        status: "warn",
        detail:
          "the database answers in 190 ms; run the worker in the same region for fast answers",
      },
    ]);
  });

  it("a failing run lists the warning beside the checks in --json too", async () => {
    await beat(0);
    const result = await doctor(["--json"], {
      connect: farAway([190]),
      env: { DATABASE_URL: WORKER_URL, TYPESAFE_API_KEY: "tsk-s3cret-model-key" },
    });
    expect(result.code).toBe(1);
    const parsed = JSON.parse(result.stdout) as {
      details: { checks: { id: string }[]; warnings: { id: string }[] };
    };
    expect(parsed.details.checks).toHaveLength(10);
    expect(parsed.details.warnings.map((warning) => warning.id)).toEqual(["distance"]);
  });

  it("a select 1 that fails while timing is a database failure, not swallowed", async () => {
    const inner = asWorker();
    const connect: SqlConnect = (url) => {
      const connection = inner(url);
      let trips = 0;
      return {
        ...connection,
        query: (text, params) => {
          if (text === "select 1" && ++trips === 2) {
            return Promise.reject(new Error("connection terminated mid round trip"));
          }
          return connection.query(text, params);
        },
      };
    };
    const result = await doctor([], { connect });
    expect(result.code).toBe(1);
    const database = lineFor(result.stdout, "database");
    expect(database).toMatch(/^FAIL/);
    expect(database).toContain('"listings" cannot connect to localhost:5432/app');
    expect(database).toContain("connection terminated mid round trip");
    expect(lineFor(result.stdout, "install")).toMatch(/^skip/);
    expect(lines(result.stdout).some((text) => text.startsWith("warn"))).toBe(false);
  });
});

describe("facetdb doctor, a transaction-mode pooler", () => {
  /**
   * The connection of `asWorker`, behind a pretend pooler: the doctor's prepared statement is
   * `dropped` on its second run (a server connection that never parsed it: SQLSTATE 26000), or
   * `moved` to another server session (the driver prepared it again there). It records the pool
   * size each connection of a probe asked for (two connections a probe).
   */
  function pooled(behaviour: "dropped" | "moved" | "session"): {
    readonly connect: SqlConnect;
    readonly pools: (number | undefined)[];
  } {
    const inner = asWorker();
    const pools: (number | undefined)[] = [];
    return {
      pools,
      connect: (url, connectOptions) => {
        const connection = inner(url);
        let runs = 0;
        return {
          ...connection,
          query: async (text, params) => {
            if (!text.includes("pg_backend_pid()")) {
              return connection.query(text, params);
            }
            runs += 1;
            if (runs === 1) {
              pools.push(connectOptions?.max);
            }
            if (runs === 2 && behaviour === "dropped") {
              throw Object.assign(new Error('prepared statement "k1x2" does not exist'), {
                code: "26000",
              });
            }
            const rows = await connection.query(text, params);
            return behaviour === "moved" && runs === 2
              ? rows.map((row) => ({ ...row, pid: Number(row["pid"]) + 1 }))
              : rows;
          },
        };
      },
    };
  }

  const POOLER_DETAIL =
    "the database is behind a transaction-mode pooler (Supabase port 6543, PgBouncer transaction mode)";
  const POOLER_FIX = "use the session pooler (port 5432) or a direct connection in DATABASE_URL";

  it("passes on one server session, checking each connection the worker opens once, on one client connection", async () => {
    await beat(0);
    const probe = pooled("session");
    const result = await doctor([], { connect: probe.connect });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    // The source and the store share DATABASE_URL here: one connection string, checked once, by two
    // connections of one each held at once.
    expect(lineFor(result.stdout, "pooler")).toBe(
      'ok    pooler: prepared statements stay on one server session on "listings" (a direct connection or a session pooler)',
    );
    expect(probe.pools).toEqual([1, 1]);
  });

  it("fails when the statement is gone on its second run (SQLSTATE 26000), and says what to use", async () => {
    await beat(0);
    const result = await doctor([], { connect: pooled("dropped").connect });
    expect(result.code).toBe(1);
    const line = lineFor(result.stdout, "pooler");
    expect(line).toMatch(/^FAIL/);
    expect(line).toContain(`"listings" on localhost:5432/app: ${POOLER_DETAIL}`);
    expect(line).toContain("SQLSTATE 26000");
    expect(line).toContain(`Fix: ${POOLER_FIX}`);
    expect(result.stderr).toContain("error: the pooler check failed:");
    // The checks that follow still run: the pooler is the worker's problem, not the install's.
    expect(lineFor(result.stdout, "install")).toMatch(/^ok/);
  });

  it("fails when the statement ran in another server session, as after the driver prepared it again", async () => {
    await beat(0);
    const result = await doctor([], { connect: pooled("moved").connect });
    expect(result.code).toBe(1);
    expect(lineFor(result.stdout, "pooler")).toContain(
      `${POOLER_DETAIL}: one prepared statement ran in two server sessions on one connection`,
    );
  });

  it.each([
    ["Supavisor's pooler host", "facetdb_worker.abcd", "aws-0-eu-west-1.pooler.supabase.com"],
    ["the dedicated PgBouncer", "facetdb_worker", "db.abcdefghijkl.supabase.co"],
  ])(
    "fails on port 6543 of %s without trying it, and checks the store's URL too",
    async (_name, user, host) => {
      await beat(0);
      const supabase = `postgres://${user}:s3cret-worker-password@${host}:6543/postgres?sslmode=require`;
      const probe = pooled("session");
      const result = await doctor(["--offline"], {
        config: configWith({ database: supabase }),
        connect: probe.connect,
      });
      expect(result.code).toBe(1);
      const line = lineFor(result.stdout, "pooler");
      expect(line).toContain(
        `"listings" on ${host}:6543/postgres: ${POOLER_DETAIL}: port 6543 of a Supabase host is its transaction-mode pooler`,
      );
      expect(line).not.toContain("s3cret-worker-password");
      // DATABASE_URL (the store) is another connection string: it was probed, and passed.
      expect(probe.pools).toEqual([1, 1]);
      expect(line).not.toContain("the store on");
    },
  );

  it("probes the Supabase database itself on 5432 like any direct connection", async () => {
    await beat(0);
    const direct =
      "postgres://facetdb_worker:s3cret-worker-password@db.abcdefghijkl.supabase.co:5432/postgres?sslmode=require";
    const probe = pooled("session");
    const result = await doctor(["--offline"], {
      config: configWith({ database: direct }),
      connect: probe.connect,
    });
    expect(lineFor(result.stdout, "pooler")).toMatch(/^ok/);
    // The source's database and the store's are two connection strings, each probed once.
    expect(probe.pools).toEqual([1, 1, 1, 1]);
  });
});

describe("facetdb doctor with the store in its own database", () => {
  /** The store in another database: same server, another database name, as a separate Postgres. */
  const STORE_URL = `postgres://${WORKER_ROLE}:s3cret-worker-password@localhost:5432/facetdb`;

  it("prints a source group and a store group, each with its own checks, and passes", async () => {
    await beat(0);
    const result = await doctor([], { env: { ...goodEnv, DATABASE_URL: STORE_URL } });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    const printed = lines(result.stdout);
    expect(printed.map((text) => (text.endsWith(":") ? text : text.split(":")[0]))).toEqual([
      "ok    config",
      "ok    model key",
      "ok    model reachable",
      "source listings:",
      "      engine",
      "ok    database",
      "ok    pooler",
      "ok    capture",
      "ok    install",
      "store:",
      "ok    store",
      // PGlite is one database, so the source's install (its marks and side table, in facetdb) is
      // in the "store's" too, and the worker's rights there are beyond the store's list: a warning
      // says so, never a check. Its trigger functions add none: no one but the enqueue role's
      // members may execute them.
      "warn  store rights",
      "ok    pooler",
      "ok    worker heartbeat",
      "ok    clock",
      "ok    FACETDB_SECRET",
      "All 12 checks passed.",
    ]);
    expect(lineFor(result.stdout, "store")).toMatch(
      /^ok {4}store: the FacetDB store on localhost:5432\/facetdb is reachable and current \(schema version \d+\)$/,
    );
    expect(printed[11]).toBe(
      "warn  store rights: DATABASE_URL's login holds 23 rights the worker does not use; the worker needs only the store's tables Fix: run facetdb migrate --store-admin-url; it takes these back or says who must. See https://docs.facetdb.dev/fix/doctor-store-rights",
    );
    expect(printed[12]).toBe(
      "ok    pooler: prepared statements stay on one server session on the store (a direct connection or a session pooler)",
    );
    expect(result.stdout + result.stderr).not.toContain("s3cret-worker-password");

    const json = await doctor(["--json"], { env: { ...goodEnv, DATABASE_URL: STORE_URL } });
    const parsed = JSON.parse(json.stdout) as {
      checks: { id: string; group?: string }[];
    };
    expect(parsed.checks.map((check) => `${check.group ?? "-"} ${check.id}`)).toEqual([
      "- config",
      "- model-key",
      "- model-reachable",
      "source listings database",
      "source listings pooler",
      "source listings capture",
      "source listings install",
      "store store",
      "store pooler",
      "store worker",
      "store clock",
      "store secret",
    ]);
  });

  it("gives each table source its group when there are several, and checks the store once", async () => {
    await beat(0);
    const listings = configWith();
    const gadgets = configWith({ name: "gadgets", table: "gadgets", storage: "side-table" });
    const config: ProjectConfig = {
      ...listings,
      sources: [...listings.sources, ...gadgets.sources],
    };
    const result = await doctor(["--offline"], { config });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    const printed = lines(result.stdout);
    expect(printed.filter((text) => text.endsWith(":"))).toEqual([
      "source listings:",
      "source gadgets:",
      "store:",
    ]);
    expect(printed.filter((text) => text.startsWith("ok    worker heartbeat"))).toHaveLength(1);
  });

  it("fails the database check of a source whose scheme no engine here reads, naming the engines", async () => {
    await beat(0);
    const result = await doctor(["--offline"], {
      config: configWith({ database: "mysql://facetdb_worker:s3cret-mysql@db.example.com/shop" }),
    });
    expect(result.code).toBe(1);
    const database = lineFor(result.stdout, "database");
    expect(database).toContain(
      `"listings": the connection string is MySQL or MariaDB's (mysql:), and no MySQL or MariaDB engine is registered here; the engines registered here read postgres (postgres://, postgresql://)`,
    );
    expect(database).toContain("https://docs.facetdb.dev/databases");
    expect(lineFor(result.stdout, "install")).toMatch(/^skip/);
    expect(result.stdout + result.stderr).not.toContain("s3cret-mysql");
  });

  it("fails the database check of a source whose engine does not load, and still checks the rest", async () => {
    await beat(0);
    const listings = configWith();
    const orders = configWith({
      name: "orders",
      database: "sqlserver://facetdb_worker:s3cret-mssql@db.example.com/shop",
      table: "orders",
    });
    const config: ProjectConfig = {
      ...listings,
      sources: [...listings.sources, ...orders.sources],
    };
    const result = await doctor(["--offline"], {
      config,
      moreEngines: [
        { key: "mssql", load: () => Promise.reject(new Error("Cannot find module 'tedious'")) },
      ],
    });
    expect(result.code).toBe(1);
    const printed = lines(result.stdout);
    const ordersGroup = printed.slice(printed.indexOf("source orders:"));
    expect(ordersGroup[1]).toBe(
      `FAIL  database: "orders": the engine for its database could not be loaded: Cannot find module 'tedious' Fix: reinstall facetdb with its dependencies (npm install facetdb), then run facetdb doctor again. See https://docs.facetdb.dev/fix/doctor-database`,
    );
    expect(ordersGroup[2]).toMatch(/^skip {2}pooler/);
    // The other source and the store are still checked.
    const listingsGroup = printed.slice(printed.indexOf("source listings:"));
    expect(listingsGroup[1]).toBe("      engine: postgres, for Postgres");
    expect(listingsGroup.slice(2, 5).every((text) => text.startsWith("ok"))).toBe(true);
    expect(lineFor(result.stdout, "store")).toMatch(/^ok/);
    expect(result.stdout + result.stderr).not.toContain("s3cret-mssql");
  });

  it("fails the database check of a source of another kind that reads DATABASE_URL, the store's variable", async () => {
    const MYSQL_URL = "mysql://facetdb_worker:s3cret-mysql@db.example.com/shop";
    const base = configWith({ database: MYSQL_URL });
    const config: ProjectConfig = {
      ...base,
      sources: base.sources.map((source) => ({ ...source, databaseEnv: "DATABASE_URL" })),
    };
    const result = await doctor(["--offline"], {
      config,
      env: { ...goodEnv, DATABASE_URL: MYSQL_URL },
    });
    expect(result.code).toBe(1);
    expect(lineFor(result.stdout, "database")).toContain(
      `the source "listings" reads DATABASE_URL, the store's variable, and its database is not a Postgres (mysql); the FacetDB store is always a Postgres, so a source of another kind reads a variable of its own`,
    );
    expect(lineFor(result.stdout, "store")).toContain(
      "DATABASE_URL names a mysql: database, and the FacetDB store is always a Postgres",
    );
    expect(result.stdout + result.stderr).not.toContain("s3cret-mysql");
  });

  it("fails the store check of a PGlite store outside facetdb dev, and says what to point it at", async () => {
    const seen: string[] = [];
    const inner = asWorker();
    const result = await doctor(["--offline"], {
      env: { ...goodEnv, DATABASE_URL: "pglite://.facetdb/dev" },
      connect: (url, options) => {
        seen.push(url);
        return inner(url, options);
      },
    });
    expect(result.code).toBe(1);
    const store = lineFor(result.stdout, "store");
    expect(store).toMatch(/^FAIL/);
    expect(store).toContain("a PGlite store is for facetdb dev; point DATABASE_URL at a Postgres");
    expect(store).toContain("Fix: set DATABASE_URL to a Postgres connection string");
    expect(lineFor(result.stdout, "worker heartbeat")).toContain(
      "a PGlite store is for facetdb dev",
    );
    expect(result.stderr).toContain("see: https://docs.facetdb.dev/fix/doctor-store");
    // The store is never opened: nothing connected to the PGlite URL.
    expect(seen.filter((url) => url.startsWith("pglite:"))).toEqual([]);
  });

  it("while facetdb dev runs on its own PGlite store, whatever DATABASE_URL says", async () => {
    const devDb = await freshPglite();
    try {
      const result = await runInProcess(
        ["dev", "--once", "--no-http"],
        {
          projectDir: "/work/dev-app",
          env: { DATABASE_URL: "pglite://.facetdb/dev" },
          setEnv: () => undefined,
          loadConfig: () => Promise.resolve(configWith()),
          connect: () => {
            throw new Error("dev connected to a database outside the embedded one");
          },
          clock,
          embedded: {
            open: () => Promise.resolve({ pglite: devDb, close: () => Promise.resolve() }),
            wipe: () => Promise.resolve(),
          },
        },
        COMMANDS,
      );
      expect(result.code, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain("answers come from the scripted fake provider");
      expect(result.stdout + result.stderr).not.toContain("a PGlite store is for facetdb dev");
    } finally {
      await devDb.close();
    }
  });
});

describe("facetdb doctor reports the first failure, whatever else fails", () => {
  it("names the earliest failing check in the error, counts them all, and lists them under --json", async () => {
    // Nothing installed and nothing set: the database is the first failure, then the rest.
    await world.client.query("drop schema facetdb cascade");
    await world.client.query("alter table public.listings drop column category cascade");
    const result = await doctor([], { env: {} });
    expect(result.code).toBe(1);
    // The schema gone is the capture's, the column the install's: capture comes first.
    expect(result.stderr).toContain("error: the capture check failed:");
    expect(lineFor(result.stdout, "capture")).toMatch(/^FAIL/);
    expect(lineFor(result.stdout, "install")).toMatch(/^FAIL/);
    expect(lineFor(result.stdout, "worker heartbeat")).toMatch(/^FAIL.*DATABASE_URL is not set/);
    expect(lineFor(result.stdout, "model key")).toMatch(/^FAIL/);
    expect(lineFor(result.stdout, "FACETDB_SECRET")).toMatch(/^FAIL/);
    expect(lines(result.stdout).at(-1)).toBe("5 of 10 checks failed.");

    const json = await doctor(["--json"], { env: {} });
    expect(json.code).toBe(1);
    const parsed = JSON.parse(json.stdout) as {
      ok: boolean;
      error: { code: string };
      details: { checks: { id: string; status: string; fix?: string }[] };
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.error.code).toBe("doctor-capture");
    expect(
      parsed.details.checks.filter((check) => check.status === "fail").map((c) => c.id),
    ).toEqual(["capture", "install", "worker", "model-key", "secret"]);
    expect(parsed.details.checks.find((check) => check.id === "capture")?.fix).toContain(
      "facetdb migrate",
    );
    expect(parsed.details.checks.find((check) => check.id === "install")?.fix).toContain(
      "facetdb migrate",
    );
  });

  it("--dry-run says what each check would look at, and looks at nothing", async () => {
    const provider = fakeModel();
    const result = await doctor(["--dry-run"], {
      provider,
      connect: () => {
        throw new Error("a dry run opens no connection");
      },
      loadConfig: () => Promise.reject(new Error("a dry run loads no config")),
    });
    expect(result.code, result.stderr).toBe(0);
    expect(lines(result.stdout)).toHaveLength(11);
    expect(result.stdout).toContain("1. config:");
    expect(result.stdout).toContain("3. pooler:");
    expect(result.stdout).toContain(
      "4. capture: reads that changes are still queued: the facetdb schema, the jobs table and the trigger, present and enabled",
    );
    expect(result.stdout).toContain(
      "7. clock: compares this machine's clock with the store's (a worker stops past 30 seconds)",
    );
    expect(result.stdout).toContain("10. FACETDB_SECRET:");
    expect(result.stdout).toContain("Dry run: nothing was checked.");
    expect(provider.callCount).toBe(0);
  });
});

describe("facetdb doctor names each source's engine, then its checks under their own names", () => {
  const MYSQL_URL = "mysql://facetdb_worker:s3cret-mysql@localhost:3306/shop";
  const MONGO_URL = "mongodb://facetdb_worker:s3cret-mongo@localhost:27017/shop?replicaSet=rs0";
  const MYSQL_CHECKS: readonly DoctorCheck[] = [
    { name: "database", status: "ok", detail: '"orders" on localhost:3306/shop: 1 ms away' },
    { name: "version", status: "ok", detail: "MySQL 8.4.3" },
    { name: "install", status: "ok", detail: "the columns, facetdb_jobs and the triggers" },
    { name: "grants", status: "ok", detail: "facetdb_worker holds what it needs" },
    { name: "queue", status: "ok", detail: "no job waiting" },
  ];
  const MONGO_CHECKS: readonly DoctorCheck[] = [
    { name: "database", status: "ok", detail: '"events" on localhost:27017/shop: 1 ms away' },
    { name: "version", status: "ok", detail: "MongoDB 7.0.14" },
    { name: "replica-set", status: "ok", detail: "rs0, so change streams run" },
    { name: "login", status: "ok", detail: "facetdb_worker holds facetdb_worker_events" },
    { name: "install", status: "ok", detail: "the marker, facetdb_jobs and its indexes" },
    { name: "oplog", status: "ok", detail: "the oplog holds 3 days" },
    { name: "queue", status: "ok", detail: "no job waiting" },
  ];

  /** An engine as main.ts registers it, over core's fake engine with the given doctor report. */
  function fakeEngine(
    key: string,
    schemes: readonly string[],
    checks: readonly DoctorCheck[],
  ): EngineEntry {
    return {
      key,
      load: () =>
        Promise.resolve(
          new FakeEngine({
            name: key,
            schemes,
            checks: checks.map((check) => ({ name: check.name, looksAt: `checks ${check.name}` })),
            doctor: () => checks,
          }),
        ),
    };
  }

  const orders = configWith({ name: "orders", database: MYSQL_URL, table: "orders" });
  const events = configWith({ name: "events", database: MONGO_URL, table: "events" });

  it("prints an engine line with the server's version first in each source's group, for two engines", async () => {
    await beat(0);
    const config: ProjectConfig = { ...orders, sources: [...orders.sources, ...events.sources] };
    const moreEngines = [
      fakeEngine("mysql", ["mysql", "mariadb"], MYSQL_CHECKS),
      fakeEngine("mongodb", ["mongodb", "mongodb+srv"], MONGO_CHECKS),
    ];
    const result = await doctor(["--offline"], { config, moreEngines });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    const printed = lines(result.stdout);
    const group = (name: string) => {
      const from = printed.indexOf(`source ${name}:`);
      const rest = printed.slice(from + 1);
      const end = rest.findIndex((text) => text.endsWith(":") && !text.startsWith(" "));
      return (end === -1 ? rest : rest.slice(0, end)).map((text) => text.split(":")[0]);
    };
    expect(group("orders")).toEqual([
      "      engine",
      "ok    database",
      "ok    version",
      "ok    install",
      "ok    grants",
      "ok    queue",
    ]);
    expect(group("events")).toEqual([
      "      engine",
      "ok    database",
      "ok    version",
      "ok    replica-set",
      "ok    login",
      "ok    install",
      "ok    oplog",
      "ok    queue",
    ]);
    expect(printed).toContain(
      "      engine: mysql, for MySQL or MariaDB; the server is MySQL 8.4.3",
    );
    expect(printed).toContain("      engine: mongodb, for MongoDB; the server is MongoDB 7.0.14");
    // Two sources' checks, the config, the model's two and the store's five; no engine line counts.
    expect(printed.at(-1)).toBe("All 20 checks passed.");
    expect(result.stdout + result.stderr).not.toContain("s3cret");

    const json = await doctor(["--offline", "--json"], { config, moreEngines });
    const parsed = JSON.parse(json.stdout) as {
      checks: { id: string; status: string }[];
      engines: unknown[];
      engine?: unknown;
    };
    expect(parsed.engines).toEqual([
      { source: "orders", name: "mysql", database: "MySQL or MariaDB", version: "MySQL 8.4.3" },
      { source: "events", name: "mongodb", database: "MongoDB", version: "MongoDB 7.0.14" },
    ]);
    expect(parsed.engine).toBeUndefined();
    expect(parsed.checks.some((check) => check.id === "engine")).toBe(false);
  });

  it("--json carries the one source's engine, and a failing check's fix ends with its page", async () => {
    await beat(0);
    const failing = MONGO_CHECKS.map(
      (check): DoctorCheck =>
        check.name === "replica-set"
          ? {
              name: "replica-set",
              status: "fail" as const,
              detail: "the server is a standalone mongod, and change streams need a replica set",
              fix: "restart mongod with --replSet rs0 and run rs.initiate() once",
            }
          : check,
    );
    const moreEngines = [fakeEngine("mongodb", ["mongodb", "mongodb+srv"], failing)];
    const result = await doctor(["--offline"], { config: events, moreEngines });
    expect(result.code).toBe(1);
    expect(lineFor(result.stdout, "replica-set")).toBe(
      "FAIL  replica-set: the server is a standalone mongod, and change streams need a replica set Fix: restart mongod with --replSet rs0 and run rs.initiate() once. See https://docs.facetdb.dev/fix/doctor-replica-set",
    );
    expect(result.stderr).toContain("see: https://docs.facetdb.dev/fix/doctor-replica-set");

    const json = await doctor(["--offline", "--json"], { config: events, moreEngines });
    const parsed = JSON.parse(json.stdout) as {
      error: { code: string };
      details: { engine: unknown; engines: unknown[] };
    };
    expect(parsed.error.code).toBe("doctor-replica-set");
    expect(parsed.details.engine).toEqual({
      source: "events",
      name: "mongodb",
      database: "MongoDB",
      version: "MongoDB 7.0.14",
    });
  });

  it("names the engine's own checks as the ones left unrun when the source cannot be checked", async () => {
    await beat(0);
    const base = configWith({ name: "orders", database: MYSQL_URL, table: "orders" });
    const config: ProjectConfig = {
      ...base,
      sources: base.sources.map((source) => ({ ...source, databaseEnv: "DATABASE_URL" })),
    };
    const result = await doctor(["--offline"], {
      config,
      env: { ...goodEnv, DATABASE_URL: MYSQL_URL },
      moreEngines: [fakeEngine("mysql", ["mysql", "mariadb"], MYSQL_CHECKS)],
    });
    expect(result.code).toBe(1);
    const printed = lines(result.stdout);
    const from = printed.indexOf("source orders:");
    expect(printed.slice(from + 1, from + 6).map((text) => text.split(":")[0])).toEqual([
      "FAIL  database",
      "skip  version",
      "skip  install",
      "skip  grants",
      "skip  queue",
    ]);
  });
});
