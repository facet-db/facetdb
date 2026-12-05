import type { EnginePlan, PlanLock, PlanLocks, PlanResult } from "@facetdb/core";
import { FakeEngine } from "@facetdb/core/testing";
import { createSqliteEngine } from "@facetdb/sqlite";
import { type TemporaryDatabase, temporaryDatabase } from "@facetdb/sqlite/testing";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  env,
  facetdb,
  noul,
  type ProjectConfig,
  type QuestionDraft,
  sourceCall,
} from "../../config/index.ts";
import { lazyEngine } from "../engines.ts";
import { runInProcess } from "../program.ts";
import {
  createPgliteWorld,
  type PgliteWorld,
  postgresEngines,
  resetPgliteWorld,
  type SqlConnect,
  TEST_SECRET,
} from "../testing.ts";
import { COMMANDS } from "./index.ts";
import { lockLine, lockSection } from "./migrate.ts";

/**
 * `facetdb migrate` names each lock it will take before it runs: from an engine's plans, the lines
 * it prints before the confirmation and in `--dry-run`, the same list under `--json`, no list for a
 * plan whose engine lists none, and a list that could not be made said in one line while the
 * migration goes on. A project whose sources read no table gets the store's list the same way. The
 * store is a Postgres of its own (PGlite), whose step's list the Postgres package reads; the source
 * is on core's fake engine, whose plans carry the locks a test gives them.
 */

const STORE_URL = "postgres://store-owner:s3cret-store-password@localhost:5432/facetdb";
const SOURCE_URL = "mysql://facetdb_worker:s3cret-worker@127.0.0.1:3306/shop";
const ADMIN_URL = "mysql://root:s3cret-admin@127.0.0.1:3306/shop";

/** The header, with the scripts' lock timeout. */
const HEADER =
  "Locks (each waits at most 10 s for the table; new queries queue behind it meanwhile; then migrate stops and changes nothing):";

const config: ProjectConfig = facetdb({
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
});

const onOwnVariable: ProjectConfig = {
  ...config,
  sources: config.sources.map((source) => ({ ...source, databaseEnv: "LISTINGS_URL" })),
};

/** The GitHub triage example's shape: one plugin source, its records and answers in the store. */
const triage: ProjectConfig = facetdb({
  model: "jev-1.14.0",
  plugins: { github: { token: env("GITHUB_TOKEN") } },
  sources: [
    {
      name: "issues",
      source: sourceCall("@facetdb/github", "issues", { repo: "acme/web" }),
      read: ["title", "body"],
      questions: { not_priority: noul("Is this low priority?") },
    },
  ],
});

const INSTALL_LOCKS: readonly PlanLock[] = [
  { step: "install", table: "listings", mode: "no reads or writes", rows: "none" },
  { step: "install", table: "facetdb_jobs", mode: "no reads or writes", rows: "empty" },
  { step: "install", table: "facetdb_owners", mode: "no reads or writes", rows: "empty" },
  { step: "install", table: "listings_history", mode: "no writes", rows: 1_234_567 },
];
const PRUNE_LOCKS: readonly PlanLock[] = [
  { step: "prune", table: "listings", mode: "no reads or writes", rows: "unknown" },
];

/** A plan of one statement, with `locks` when given (an engine that fills them). */
function plan(text: string, locks?: PlanLocks): PlanResult {
  const made: EnginePlan = {
    statements: [{ database: "source", purpose: "columns", text }],
    transactional: false,
    removes: [],
    keeps: [],
    notes: [],
  };
  return { ok: true, plan: locks === undefined ? made : { ...made, locks } };
}

function engine(
  install: PlanLocks | undefined,
  prune: PlanLocks | undefined = install === undefined ? undefined : { listed: PRUNE_LOCKS },
): FakeEngine {
  return new FakeEngine({
    name: "mysql",
    schemes: ["mysql"],
    plans: {
      install: () => plan("alter table listings add column is_scam boolean", install),
      prune: () => plan("alter table listings drop column is_spam", prune),
    },
  });
}

const listing = () => engine({ listed: INSTALL_LOCKS });

let world: PgliteWorld;

beforeAll(async () => {
  world = await createPgliteWorld();
});

afterAll(async () => {
  await world.close();
});

afterEach(async () => {
  await resetPgliteWorld(world);
});

function migrate(
  source: FakeEngine,
  argv: readonly string[],
  more: {
    readonly answers?: readonly string[];
    readonly connect?: SqlConnect;
    readonly config?: ProjectConfig;
  } = {},
) {
  const connect = more.connect ?? world.connect;
  return runInProcess(
    more.config === undefined ? [...argv, "--admin-url", ADMIN_URL] : argv,
    {
      projectDir: "/work/listings-app",
      env: { DATABASE_URL: STORE_URL, FACETDB_SECRET: TEST_SECRET, GITHUB_TOKEN: "ghp_x" },
      loadConfig: () => Promise.resolve(more.config ?? onOwnVariable),
      engines: [...postgresEngines(connect), lazyEngine("mysql", () => Promise.resolve(source))],
      connect,
      ...(more.answers === undefined ? {} : { answers: more.answers }),
    },
    COMMANDS,
  );
}

/** The store brought to this version by a first migrate, so its step locks nothing after. */
async function currentStore(): Promise<void> {
  const first = await migrate(engine(undefined), ["migrate", "--yes"]);
  expect(first.code, first.stderr).toBe(0);
}

/** The lines a source's locks print, in the order of the run: its prune, then its install. */
const SOURCE_LINES = [
  "  prune of listings, listings: blocks reads and writes until the prune ends; every row (the database has no estimate yet)",
  "  install of listings: creates 2 tables",
  "  install of listings, listings: blocks reads and writes until the install ends; no rows",
  "  install of listings, listings_history: blocks writes until the install ends; about 1.2M rows (the database's estimate)",
].join("\n");

describe("the lock list migrate prints before it runs", () => {
  it("prints the store's step first, its new tables in one line, then each step's locks, before the confirmation", async () => {
    // A fresh store: its step makes every table, so they are one line.
    const refused = await migrate(listing(), ["migrate", "--prune"], { answers: ["no"] });
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("the SQL was not confirmed, so nothing was run");
    const at = refused.stdout.indexOf(`${HEADER}\n`);
    expect(at).toBeGreaterThan(refused.stdout.indexOf("-- facetdb migrate: listings (listings)"));
    expect(refused.stdout.slice(at)).toMatch(
      new RegExp(
        `^${literally(HEADER)}\n {2}store step: creates \\d+ tables in facetdb\n${literally(SOURCE_LINES)}\n$`,
      ),
    );
  });

  it("prints the same list in --dry-run, and --json carries it", async () => {
    await currentStore();
    const dry = await migrate(listing(), ["migrate", "--prune", "--dry-run"]);
    expect(dry.code, dry.stderr).toBe(0);
    expect(dry.stdout).toContain(`\n${HEADER}\n${SOURCE_LINES}\nDry run: nothing was changed.\n`);
    const json = await migrate(listing(), ["migrate", "--prune", "--dry-run", "--json"]);
    expect(json.code, json.stderr).toBe(0);
    // Under --json the words go to stderr, and the list is plain data on stdout.
    expect(json.stderr).toContain(`${HEADER}\n${SOURCE_LINES}\n`);
    const parsed = JSON.parse(json.stdout) as {
      store: { locks: PlanLocks };
      sources: { locks?: { prune?: PlanLocks; install?: PlanLocks } }[];
    };
    expect(parsed.store.locks).toEqual({ listed: [] });
    expect(parsed.sources[0]?.locks).toEqual({
      prune: { listed: PRUNE_LOCKS },
      install: { listed: INSTALL_LOCKS },
    });
  });

  it("prints no list from a plan without one, and says so only beside a list that is printed", async () => {
    await currentStore();
    const dry = await migrate(engine(undefined), ["migrate", "--prune", "--dry-run"]);
    expect(dry.code, dry.stderr).toBe(0);
    expect(dry.stdout).not.toContain("Locks");
    expect(dry.stdout).not.toContain("not listed");
    const json = await migrate(engine(undefined), ["migrate", "--dry-run", "--json"]);
    expect((JSON.parse(json.stdout) as { sources: object[] }).sources[0]).not.toHaveProperty(
      "locks",
    );
    // Beside the store's list on a fresh store, the plan's silence is said, never read as none.
    await resetPgliteWorld(world);
    const fresh = await migrate(engine(undefined), ["migrate", "--dry-run"]);
    expect(fresh.stdout).toContain(
      "  install of listings: not listed (the mysql engine does not list its locks yet)\nDry run",
    );
  });

  it("puts no row's content and no secret in a lock line", async () => {
    const dry = await migrate(listing(), ["migrate", "--prune", "--dry-run"]);
    const at = dry.stdout.indexOf(`${HEADER}\n`);
    const section = dry.stdout.slice(at, dry.stdout.indexOf("Dry run: nothing was changed."));
    for (const secret of ["s3cret", "root", "store-owner", "facetdb_worker", "127.0.0.1"]) {
      expect(section).not.toContain(secret);
    }
    // A line holds the step, the table, the mode in words and a count: nothing read from a row.
    for (const line of section.split("\n").slice(1, -1)) {
      expect(line).toMatch(
        /^ {2}(store step|prune of listings|install of listings)(: creates \d+ tables?( in \w+)?|, [\w.]+: blocks (reads and writes|writes) until the (store step|prune|install) ends; .+)$/,
      );
    }
  });
});

describe("what a run says on its way (a side table in use, tried again)", () => {
  const SAID = "facetdb.listings_answers is in use by another transaction; trying again (2 of 5)";
  const saying = () =>
    new FakeEngine({
      name: "mysql",
      schemes: ["mysql"],
      plans: { install: () => plan("alter table listings add column is_scam boolean") },
      runSays: [SAID],
    });

  it("prints the engine's line with migrate's other lines", async () => {
    await currentStore();
    const run = await migrate(saying(), ["migrate", "--yes"]);
    expect(run.code, run.stderr).toBe(0);
    expect(run.stdout).toContain(`${SAID}\nInstalled on listings (source listings).\n`);
  });

  it("puts it on stderr under --json, never on stdout", async () => {
    await currentStore();
    const run = await migrate(saying(), ["migrate", "--yes", "--json"]);
    expect(run.code, run.stderr).toBe(0);
    expect(run.stderr).toContain(`${SAID}\n`);
    expect(run.stdout).not.toContain(SAID);
    expect(JSON.parse(run.stdout)).toMatchObject({ ok: true });
  });
});

describe("a list that cannot be made never stops a migration", () => {
  it("says why for the step in one line, its secrets hidden, and the migration runs", async () => {
    await currentStore();
    const source = engine(
      { unlisted: `the lock list cannot read the catalog on ${ADMIN_URL}` },
      undefined,
    );
    const run = await migrate(source, ["migrate", "--yes"]);
    expect(run.code, run.stderr).toBe(0);
    expect(run.stdout).toContain(
      `${HEADER}\n  install of listings: could not list this step's locks: the lock list cannot read the catalog on ***\n`,
    );
    expect(run.stdout).not.toContain("s3cret");
    expect(source.runs.map((one) => one.source)).toEqual(["listings"]);
    const json = await migrate(
      engine({ unlisted: `the lock list cannot read the catalog on ${ADMIN_URL}` }, undefined),
      ["migrate", "--dry-run", "--json"],
    );
    expect(JSON.parse(json.stdout).sources[0].locks).toEqual({
      install: { unlisted: "the lock list cannot read the catalog on ***" },
    });
  });

  it("the store's step too: a store whose catalog the list cannot read is still migrated", async () => {
    // The listing's own read-only transaction fails; the step's run does not.
    const failing: SqlConnect = (url, options) => {
      const client = world.connect(url, options);
      return {
        ...client,
        transaction: (work) =>
          client.transaction((query) =>
            work((text, params) =>
              text === "set transaction read only"
                ? Promise.reject(new Error(`permission denied on ${STORE_URL}`))
                : query(text, params),
            ),
          ),
      };
    };
    const run = await migrate(engine({ listed: [] }), ["migrate", "--yes"], { connect: failing });
    expect(run.code, run.stderr).toBe(0);
    expect(run.stdout).toContain(
      `${HEADER}\n  store step: could not list this step's locks: permission denied on ***\n`,
    );
    expect(run.stdout).toContain("Migrated the FacetDB store on localhost:5432/facetdb.");
    expect(run.stdout).not.toContain("s3cret");
  });
});

describe("a project whose sources read no table is told the store's locks", () => {
  it("prints them before the confirmation and in --dry-run, and --json carries them", async () => {
    const first = await migrate(engine(undefined), ["migrate", "--yes"], { config: triage });
    expect(first.code, first.stderr).toBe(0);
    // The store as it stood before migration 6 built its time index on a log of 240 decisions.
    await world.client.query("drop index facetdb.decisions_by_time");
    await world.client.query("delete from facetdb.store_migrations where version = 6");
    await world.client.query(
      `insert into facetdb.decisions (source_id, record_key, kind, version, state_hash, model, answers, usage, at)
       select 'p:issues', g::text, 'answer', 1, 'h', 'jev-1.14.0', '{}', '{}', now() from generate_series(1, 240) g`,
    );
    await world.client.query("analyze facetdb.decisions");
    const line =
      "  store step, facetdb.decisions: blocks writes until the store step ends; about 240 rows (Postgres's estimate)";
    const dry = await migrate(engine(undefined), ["migrate", "--dry-run"], { config: triage });
    expect(dry.code, dry.stderr).toBe(0);
    expect(dry.stdout).toContain(`\n${HEADER}\n${line}\nDry run: nothing was changed.\n`);
    const refused = await migrate(engine(undefined), ["migrate"], {
      config: triage,
      answers: ["no"],
    });
    expect(refused.code).toBe(1);
    expect(refused.stdout.endsWith(`${HEADER}\n${line}\n`)).toBe(true);
    const json = await migrate(engine(undefined), ["migrate", "--dry-run", "--json"], {
      config: triage,
    });
    expect(JSON.parse(json.stdout).store.locks).toEqual({
      listed: [{ step: "store", table: "facetdb.decisions", mode: "no writes", rows: 240 }],
    });
  });
});

describe("the words of a lock line", () => {
  it.each([
    [{ rows: 0 }, "about 0 rows (Postgres's estimate)"],
    [{ rows: 1 }, "about 1 row (Postgres's estimate)"],
    [{ rows: 12_400 }, "about 12,400 rows (Postgres's estimate)"],
    [{ rows: 999_999 }, "about 999,999 rows (Postgres's estimate)"],
    [{ rows: 1_000_000 }, "about 1M rows (Postgres's estimate)"],
    [{ rows: 1_250_000 }, "about 1.3M rows (Postgres's estimate)"],
    [{ rows: 3_000_000_000 }, "about 3B rows (Postgres's estimate)"],
    [{ rows: "none" }, "no rows"],
    [{ rows: "unknown" }, "every row (Postgres has no estimate yet)"],
  ] as const)("%o: %s", ({ rows }, words) => {
    expect(lockLine({ step: "store", table: "facetdb.decisions", mode: "no writes", rows })).toBe(
      `  store step, facetdb.decisions: blocks writes until the store step ends; ${words}`,
    );
  });

  it("folds a step's new tables into one line, by schema", () => {
    const made = (table: string): PlanLock => ({
      step: "install",
      table,
      mode: "no reads or writes",
      rows: "empty",
    });
    const install: EnginePlan = {
      statements: [],
      transactional: true,
      removes: [],
      keeps: [],
      notes: [],
      locks: {
        listed: [made("facetdb.listings_answers"), made("public.listings_with_answers")],
      },
    };
    expect(
      lockSection({ listed: [] }, [{ source: "listings", prune: undefined, install }], "postgres"),
    ).toEqual([HEADER, "  install of listings: creates 1 table in facetdb and 1 in public"]);
  });

  it("says none when every step lists its locks and none takes one", () => {
    const empty: EnginePlan = {
      statements: [],
      transactional: true,
      removes: [],
      keeps: [],
      notes: [],
      locks: { listed: [] },
    };
    expect(
      lockSection(
        { listed: [] },
        [{ source: "listings", prune: undefined, install: empty }],
        "postgres",
      ),
    ).toEqual(["Locks: none."]);
  });
});

/** The header over a SQLite file's steps: its own wait, and nothing kept when a step stops. */
const FILE_HEADER =
  "Locks (each step waits at most 5 s for the database's write lock, then migrate stops; a stopped step changes nothing):";
/** The same, where the install first puts the file in WAL mode. */
const FILE_HEADER_WAL =
  "Locks (each step waits at most 5 s for the database's write lock, then migrate stops; a stopped step changes nothing, though an install may keep the file's switch to WAL):";
/** The header over a libSQL server's steps: the server decides how long they wait. */
const SERVER_HEADER =
  "Locks (each step waits for the database's write lock as long as the server allows, then migrate stops; a stopped step changes nothing):";

describe("a whole database's lock (SQLite and libSQL)", () => {
  const plan = (step: "install" | "prune", locks: readonly PlanLock[]): EnginePlan => ({
    statements: [{ database: "source", purpose: "columns", text: "select 1" }],
    transactional: true,
    removes: [],
    keeps: [],
    notes: [],
    locks: { listed: locks.map((lock) => ({ ...lock, step })) },
  });
  const file: PlanLock = {
    step: "install",
    table: "the file ./app.db",
    mode: "no writes",
    rows: "none",
    database: { waitMs: 5_000, readsGoOn: true },
  };
  const server: PlanLock = {
    ...file,
    table: "the libSQL database at listings-acme.turso.io",
    database: { readsGoOn: true, roundTrips: 14 },
  };
  const rewrite = (rows: PlanLock["rows"], more: Partial<PlanLock> = {}): PlanLock => ({
    step: "prune",
    table: "listings",
    mode: "no writes",
    rows,
    ...more,
  });
  const section = (prune: readonly PlanLock[] | undefined, install: readonly PlanLock[]) =>
    lockSection(
      { listed: [] },
      [
        {
          source: "listings",
          prune: prune === undefined ? undefined : plan("prune", prune),
          install: plan("install", install),
        },
      ],
      "sqlite",
    );

  it("a file: its own header, the writes that wait, then each table a prune rewrites", () => {
    expect(section([file, rewrite(1_240, { ceiling: true })], [file])).toEqual([
      FILE_HEADER,
      "  prune of listings: writes to the file ./app.db wait until the script commits; reads go on",
      "  prune of listings: rewrites listings: at most 1,240 rows",
      "  install of listings: writes to the file ./app.db wait until the script commits; reads go on",
    ]);
  });

  it("a file outside WAL mode: the prune's reads may wait too, and a stopped install may keep the switch to WAL", () => {
    const prune: PlanLock = { ...file, database: { waitMs: 5_000, readsGoOn: false } };
    const install: PlanLock = {
      ...file,
      database: { waitMs: 5_000, readsGoOn: true, stopKeeps: "the file's switch to WAL" },
    };
    expect(section([prune, rewrite("unknown")], [install])).toEqual([
      FILE_HEADER_WAL,
      "  prune of listings: writes to the file ./app.db wait until the script commits; reads may wait too",
      "  prune of listings: rewrites listings: its size is not known",
      "  install of listings: writes to the file ./app.db wait until the script commits; reads go on",
    ]);
  });

  it("a libSQL server: no number for its wait, and the most round trips the lock is held for", () => {
    expect(section(undefined, [server])).toEqual([
      SERVER_HEADER,
      "  install of listings: writes to the libSQL database at listings-acme.turso.io wait until the script commits (up to 14 round trips); reads go on",
    ]);
  });

  it("the Postgres store's header stays above its own lines, the file's above the source's", () => {
    const made: PlanLock = {
      step: "store",
      table: "facetdb.decisions",
      mode: "no writes",
      rows: 240,
    };
    expect(
      lockSection(
        { listed: [made] },
        [{ source: "listings", prune: undefined, install: plan("install", [file]) }],
        "sqlite",
      ),
    ).toEqual([
      HEADER,
      "  store step, facetdb.decisions: blocks writes until the store step ends; about 240 rows (Postgres's estimate)",
      FILE_HEADER,
      "  install of listings: writes to the file ./app.db wait until the script commits; reads go on",
    ]);
  });

  it.each([
    [{ rows: 0 }, "no rows"],
    [{ rows: 1, ceiling: true }, "at most 1 row"],
    [{ rows: 2_500_000, ceiling: true }, "at most 2.5M rows"],
    [{ rows: 1_240 }, "about 1,240 rows"],
    [{ rows: "unknown" }, "its size is not known"],
    [
      { rows: 1_240, ceiling: true, rewrites: 3 },
      "rewrites listings 3 times: at most 1,240 rows each",
    ],
    [{ rows: "unknown", rewrites: 3 }, "rewrites listings 3 times: its size is not known"],
  ] as const)("%o: %s", (more, words) => {
    const line = section([file, rewrite(more.rows, more)], [])[2];
    expect(line).toBe(
      words.startsWith("rewrites")
        ? `  prune of listings: ${words}`
        : `  prune of listings: rewrites listings: ${words}`,
    );
  });
});

/** The header over MongoDB's steps, which lock no collection. */
const DOCUMENT_HEADER =
  "Locks (MongoDB locks one document at a time: the application reads and writes meanwhile):";

describe("a collection MongoDB's steps lock nothing on", () => {
  const plan = (step: "install" | "prune", rows: PlanLock["rows"] | undefined): EnginePlan => ({
    statements:
      rows === undefined ? [] : [{ database: "source", purpose: "columns", text: "db.x" }],
    transactional: false,
    removes: [],
    keeps: [],
    notes: [],
    locks: {
      listed: rows === undefined ? [] : [{ step, table: "app.listings", mode: "nothing", rows }],
    },
  });
  const section = (prune: PlanLock["rows"] | undefined, install: PlanLock["rows"] | undefined) =>
    lockSection(
      { listed: [] },
      [{ source: "listings", prune: plan("prune", prune), install: plan("install", install) }],
      "mongodb",
    );

  it("an install locks nothing on the collection; a prune rewrites each document holding a removed field", () => {
    expect(section(1_240, "none")).toEqual([
      DOCUMENT_HEADER,
      "  prune of listings: rewrites every document of app.listings that holds a removed field; it holds about 1,240 documents",
      "  install of listings: locks nothing on app.listings",
    ]);
  });

  it.each([
    [0, "it holds no documents"],
    [1, "it holds about 1 document"],
    [2_500_000, "it holds about 2.5M documents"],
    ["unknown", "its size is not known"],
  ] as const)("a prune of a collection of %s: %s", (rows, words) => {
    expect(section(rows, undefined)[1]).toBe(
      `  prune of listings: rewrites every document of app.listings that holds a removed field; ${words}`,
    );
  });

  it("a plan with nothing to run lists nothing: none at all says none", () => {
    expect(section(undefined, undefined)).toEqual(["Locks: none."]);
  });

  it("the Postgres store's header stays above its own lines, MongoDB's above the source's", () => {
    const made: PlanLock = {
      step: "store",
      table: "facetdb.decisions",
      mode: "no writes",
      rows: 240,
    };
    expect(
      lockSection(
        { listed: [made] },
        [{ source: "listings", prune: undefined, install: plan("install", "none") }],
        "mongodb",
      ),
    ).toEqual([
      HEADER,
      "  store step, facetdb.decisions: blocks writes until the store step ends; about 240 rows (Postgres's estimate)",
      DOCUMENT_HEADER,
      "  install of listings: locks nothing on app.listings",
    ]);
  });
});

describe("migrate on a SQLite file prints the file's lock", () => {
  let app: TemporaryDatabase;

  beforeEach(() => {
    app = temporaryDatabase();
    const db = app.open();
    db.exec("create table listings (id integer primary key, title text)");
    db.close();
  });

  afterEach(() => {
    app.remove();
  });

  /** The listings source on the test's file, asking `questions`. */
  function onFile(questions: { readonly [name: string]: QuestionDraft }): ProjectConfig {
    return facetdb({
      model: "jev-1.14.0",
      sources: [
        { name: "listings", database: app.path, table: "listings", read: ["title"], questions },
      ],
    });
  }

  function onSqlite(argv: readonly string[], project: ProjectConfig, answers?: readonly string[]) {
    return runInProcess(
      [...argv, "--admin-url", app.path],
      {
        projectDir: "/work/listings-app",
        env: { DATABASE_URL: STORE_URL, FACETDB_SECRET: TEST_SECRET },
        loadConfig: () => Promise.resolve(project),
        engines: [
          ...postgresEngines(world.connect),
          lazyEngine("sqlite", () => Promise.resolve(createSqliteEngine())),
        ],
        connect: world.connect,
        ...(answers === undefined ? {} : { answers }),
      },
      COMMANDS,
    );
  }

  const fileLine = (step: string, reads = "reads go on") =>
    `  ${step} of listings: writes to the file ${app.path} wait until the script commits; ${reads}`;

  it("in --dry-run and before the confirmation, under its own header; a prune's rewrites; a file outside WAL; a plan with nothing to run prints none", async () => {
    const two = onFile({
      is_scam: noul("Is this listing a scam?"),
      is_spam: noul("Is this listing spam?"),
    });
    // A fresh store and a file not yet in WAL mode: the store's lines under Postgres's header,
    // the file's under its own.
    const dry = await onSqlite(["migrate", "--dry-run"], two);
    expect(dry.code, dry.stderr).toBe(0);
    expect(dry.stdout).toMatch(
      new RegExp(
        `\n${literally(HEADER)}\n {2}store step: creates \\d+ tables in facetdb\n${literally(FILE_HEADER_WAL)}\n${literally(fileLine("install"))}\nDry run: nothing was changed.\n$`,
      ),
    );
    const done = await onSqlite(["migrate", "--yes"], two);
    expect(done.code, done.stderr).toBe(0);
    const db = app.open();
    db.exec("insert into listings (id, title) values (1, 'bike'), (2, 'car'), (3, 'flat')");
    db.close();

    const one = onFile({ is_scam: noul("Is this listing a scam?") });
    // Before the confirmation, refused: the list is the last thing printed. is_spam's two
    // columns rewrite the table twice.
    const pruning = await onSqlite(["migrate", "--prune"], one, ["no"]);
    expect(pruning.code).toBe(1);
    expect(pruning.stdout).toContain(
      `\n${FILE_HEADER}\n${fileLine("prune")}\n  prune of listings: rewrites listings 2 times: at most 3 rows each\n${fileLine("install")}\n`,
    );
    expect(pruning.stdout).not.toContain(HEADER);
    const json = await onSqlite(["migrate", "--prune", "--dry-run", "--json"], one);
    expect(JSON.parse(json.stdout).sources[0].locks.prune).toEqual({
      listed: [
        {
          step: "prune",
          table: `the file ${app.path}`,
          mode: "no writes",
          rows: "none",
          database: { waitMs: 5_000, readsGoOn: true },
        },
        {
          step: "prune",
          table: "listings",
          mode: "no writes",
          rows: 3,
          ceiling: true,
          rewrites: 2,
        },
      ],
    });

    // The application put the file back in rollback-journal mode: the prune switches nothing, so
    // reads may wait too; the install switches it first, and a stop may keep that.
    const back = app.open();
    back.exec("pragma journal_mode = delete");
    back.close();
    const outside = await onSqlite(["migrate", "--prune", "--dry-run"], one);
    expect(outside.code, outside.stderr).toBe(0);
    expect(outside.stdout).toContain(
      `\n${FILE_HEADER_WAL}\n${fileLine("prune", "reads may wait too")}\n  prune of listings: rewrites listings 2 times: at most 3 rows each\n${fileLine("install")}\nDry run`,
    );

    // Nothing to prune: the prune prints no line, and the install's line stays its own.
    const nothing = await onSqlite(["migrate", "--prune", "--dry-run"], two);
    expect(nothing.code, nothing.stderr).toBe(0);
    expect(nothing.stdout).not.toContain("prune of listings");
  });
});

/** Text as a regular expression that matches it literally. */
function literally(text: string): string {
  return text.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
