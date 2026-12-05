import { STATE_HASH_COLUMN } from "@facetdb/core";
import { createFakeProvider, type FakeProvider } from "@facetdb/model";
import { type OpenCursors, pollingLeaseRun } from "@facetdb/sql-polling";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { facetdb, noul, type ProjectConfig } from "../../config/index.ts";
import { runInProcess } from "../program.ts";
import {
  createPgliteWorld,
  createStore,
  failingFor,
  ownSession,
  type PgliteWorld,
  pollingEngines,
  resetPgliteWorld,
  type SqlConnect,
  SteppedClock,
  type Store,
  sessionNumbers,
  storeScript,
  storeStepStatements,
  TEST_SECRET,
  WORKER_ROLE,
} from "../testing.ts";
import { COMMANDS } from "./index.ts";

/**
 * A source with `connector: "polling"` on a Postgres host that forbids triggers, through the
 * in-process runner on PGlite: migrate prints the store's part (the store door's, since the polling
 * engine never plans the store) and the source's trigger-less script, and asks once for the one
 * database; uninstall finds the table by its mark and removes every column of FacetDB's; doctor
 * says the source polls every 10 seconds with no trigger. A polling source that reads DATABASE_URL,
 * the store's variable, is refused before anything connects.
 */

const ADMIN_URL = "postgres://admin:s3cret-admin-password@localhost:5432/app";
const WORKER_URL = `postgres://${WORKER_ROLE}:s3cret-worker-password@localhost:5432/app`;
/** The store's owner on the same database: the natural setup of a single Postgres. */
const STORE_URL = "postgres://owner:s3cret-owner-password@localhost:5432/app";
const PROJECT_DIR = "/work/listings-app";
const PROJECT_ID = "listings-app";
const START = 10_000_000;

/** The source as the loader makes it of `database: process.env.LISTINGS_URL, connector: "polling"`. */
function polling(databaseEnv = "LISTINGS_URL"): ProjectConfig {
  const config = facetdb({
    model: "jev-1.14.0",
    sources: [
      {
        name: "listings",
        database: WORKER_URL,
        connector: "polling",
        table: "listings",
        read: ["title", "description"],
        questions: { is_scam: noul("Is this listing a scam?") },
      },
    ],
  });
  return {
    ...config,
    sources: config.sources.map((source) => ({ ...source, databaseEnv })),
  };
}

let world: PgliteWorld;

beforeAll(async () => {
  world = await createPgliteWorld();
});

afterAll(async () => {
  await world.close();
});

beforeEach(async () => {
  await world.client.query(
    "create table public.listings (id text primary key, title text not null, description text, updated_at timestamptz not null default now())",
  );
});

afterEach(async () => {
  await resetPgliteWorld(world);
});

function run(
  argv: readonly string[],
  options: {
    readonly config?: ProjectConfig;
    readonly answers?: readonly string[];
    readonly env?: Readonly<Record<string, string>>;
    readonly engineConnect?: SqlConnect;
  } = {},
) {
  return runInProcess(
    argv,
    {
      projectDir: PROJECT_DIR,
      env: options.env ?? { DATABASE_URL: STORE_URL },
      loadConfig: () => Promise.resolve(options.config ?? polling()),
      engines: pollingEngines(options.engineConnect ?? world.connect),
      connect: world.connect,
      // Its sleeps end only when moved: each doctor step's 10-second bound waits.
      clock: new SteppedClock(START),
      ...(options.answers === undefined ? {} : { answers: options.answers }),
    },
    COMMANDS,
  );
}

async function columns(): Promise<string[]> {
  const rows = await world.client.query(
    "select column_name from information_schema.columns where table_schema = 'public' and table_name = 'listings' order by ordinal_position",
  );
  return rows.map((row) => String(row["column_name"]));
}

async function stateHashMark(): Promise<string | null> {
  const rows = await world.client.query(
    `select col_description('public.listings'::regclass, a.attnum) as mark
       from pg_attribute a where a.attrelid = 'public.listings'::regclass and a.attname = $1`,
    [STATE_HASH_COLUMN],
  );
  const mark = rows[0]?.["mark"];
  return mark === undefined || mark === null ? null : String(mark);
}

const APP_COLUMNS = ["id", "title", "description", "updated_at"];

describe('facetdb migrate with connector: "polling"', () => {
  it("prints the store's part, then the source's trigger-less script, and asks once for the one database", async () => {
    const dry = await run(["migrate", "--dry-run", "--admin-url", ADMIN_URL]);
    expect(dry.code, dry.stderr).toBe(0);
    expect(
      dry.stdout.startsWith(`-- store: localhost:5432/app\n${storeScript(storeStepStatements())}`),
    ).toBe(true);
    // The trigger scripts' header and the table's lock, then the pinned column statements.
    const at = dry.stdout.indexOf(
      `-- source listings: localhost:5432/app\n-- facetdb migrate: listings (public.listings)\nbegin;\n\nset local standard_conforming_strings = on;\n\nset local lock_timeout = '10s';\n\nlock table "public"."listings" in share row exclusive mode;\n\nalter table "public"."listings"\n  add column if not exists "is_scam" boolean,`,
    );
    expect(at).toBeGreaterThan(0);
    expect(dry.stdout).toContain(
      "note: FacetDB polls public.listings every 10 seconds by updated_at: the application must set updated_at on every insert and every update, or a change it makes is never noticed\n",
    );
    // The source's part ends where the lock list begins: the store's step lists its tables there,
    // and the polling plan, which lists no locks yet, says so beside them.
    const locks = dry.stdout.indexOf("Locks (each waits at most 10 s for the table;");
    expect(locks).toBeGreaterThan(at);
    expect(dry.stdout.slice(locks)).toContain(
      "  install of listings: not listed (the polling engine does not list its locks yet)\nDry run: nothing was changed.\n",
    );
    const source = dry.stdout.slice(at, locks);
    expect(source).toContain(
      `comment on column "public"."listings"."facetdb_state_hash" is 'facetdb:${PROJECT_ID}'`,
    );
    expect(source).not.toMatch(/create trigger|facetdb\.jobs|facetdb\.decisions/);
    expect(dry.stdout + dry.stderr).not.toMatch(/s3cret/);
    expect(await columns()).toEqual(APP_COLUMNS);

    const real = await run(["migrate", "--admin-url", ADMIN_URL], { answers: ["yes"] });
    expect(real.code, real.stderr).toBe(0);
    expect(real.prompts).toEqual([
      "Run the SQL above on localhost:5432/app? Type yes to continue: ",
    ]);
    expect(real.stdout).toContain(
      "Migrated the FacetDB store on localhost:5432/app.\nInstalled on public.listings (source listings).\n",
    );
    expect(await columns()).toEqual([
      ...APP_COLUMNS,
      "is_scam",
      "is_scam_probability",
      "facetdb_status",
      "facetdb_updated_at",
      "facetdb_reviewed",
      STATE_HASH_COLUMN,
    ]);
    expect(await stateHashMark()).toBe(`facetdb:${PROJECT_ID}`);
    const triggers = await world.client.query(
      "select count(*)::int as n from pg_trigger where not tgisinternal",
    );
    expect(triggers[0]?.["n"]).toBe(0);
  });

  it("names the one database once when the store's string and the admin's differ but reach it alike", async () => {
    // localhost/app and localhost:5432/app read differently and are one database (port 5432).
    const result = await run(
      ["migrate", "--admin-url", "postgres://admin:s3cret-admin-password@localhost/app"],
      { answers: ["yes"] },
    );
    expect(result.code, result.stderr).toBe(0);
    expect(result.prompts).toEqual(["Run the SQL above on localhost/app? Type yes to continue: "]);
  });

  it("says, before it asks, when the table has no column to poll by", async () => {
    await world.client.query("alter table public.listings drop column updated_at");
    const dry = await run(["migrate", "--dry-run", "--admin-url", ADMIN_URL]);
    expect(dry.code, dry.stderr).toBe(0);
    expect(dry.stdout).toContain(
      "note: public.listings has no last-changed column (an updated_at or modified_at holding a time, NOT NULL), so FacetDB reads the whole table every hour;",
    );
  });

  it("refuses one run over a polled table and a table its scheme's engine watches: each runs alone", async () => {
    const [listings] = polling().sources;
    if (listings === undefined) {
      throw new Error("the config has its source");
    }
    const { connector: _polling, ...triggered } = listings;
    const mixed: ProjectConfig = {
      ...polling(),
      sources: [listings, { ...triggered, name: "orders", table: "orders" }],
    };
    const result = await run(["migrate", "--dry-run", "--admin-url", ADMIN_URL], {
      config: mixed,
    });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(
      'error: the sources listings, orders are watched in different ways (some with connector: "polling", some by their scheme\'s own engine), and one run plans with one engine',
    );
    expect(result.stderr).toContain("fix: run the command once per source with --source <name>");
    expect(await columns()).toEqual(APP_COLUMNS);
  });

  it("refuses, before anything connects, a polling source that reaches the store's database as the store's own login, whichever variable holds it", async () => {
    const noConnection: SqlConnect = (url) => {
      throw new Error(`a connection was opened to ${url}`);
    };
    const migrateWith = (databaseEnv: string) =>
      runInProcess(
        ["migrate", "--dry-run", "--admin-url", ADMIN_URL],
        {
          projectDir: PROJECT_DIR,
          // One login for both: the source's string is DATABASE_URL's.
          env: { DATABASE_URL: WORKER_URL },
          loadConfig: () => Promise.resolve(polling(databaseEnv)),
          engines: pollingEngines(noConnection),
          connect: noConnection,
        },
        COMMANDS,
      );
    // Read from the store's variable, or from a variable of its own that holds the same string:
    // decided by where the strings connect, never by the variable's name.
    for (const databaseEnv of ["DATABASE_URL", "LISTINGS_URL"]) {
      const result = await migrateWith(databaseEnv);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(
        `error: the source "listings" has connector: "polling" and connects to the FacetDB store's database as the store's own login (the one in DATABASE_URL); the polling connector installs the table's columns and none of the store's tables, so the source and the store need two logins`,
      );
      expect(result.stderr).toContain(
        "fix: keep the two credentials apart: set LISTINGS_URL to the worker login's connection string, postgres://facetdb_worker:<a long random password>@<host>/<database>, named with database: env(\"LISTINGS_URL\") in facetdb.config.ts, and keep the store owner's connection string in DATABASE_URL; the same database is fine",
      );
      expect(result.stdout + result.stderr).not.toContain("s3cret");
    }
  });
});

describe('facetdb uninstall with connector: "polling"', () => {
  it("finds the table by its mark, says what goes and what stays, and removes every column of FacetDB's", async () => {
    expect((await run(["migrate", "--yes", "--admin-url", ADMIN_URL])).code).toBe(0);
    const result = await run(["uninstall", "--admin-url", ADMIN_URL], {
      answers: [PROJECT_ID],
    });
    expect(result.code, result.stderr).toBe(0);
    expect(result.prompts).toEqual([`Type the project name (${PROJECT_ID}) to continue: `]);
    expect(result.stdout).toContain(
      `-- source listings: localhost:5432/app\n-- facetdb uninstall: listings (public.listings)\nbegin;\n\nset local standard_conforming_strings = on;\n\nset local lock_timeout = '10s';\n\nlock table "public"."listings" in share row exclusive mode;\n\ndrop policy if exists`,
    );
    expect(result.stdout).toContain(
      "This removes: from public.listings: 6 FacetDB columns (is_scam, is_scam_probability, facetdb_status, facetdb_updated_at, facetdb_reviewed, facetdb_state_hash), the policies facetdb_reads and facetdb_writes and the facetdb_worker login's rights on it.",
    );
    expect(result.stdout).toContain(
      "This keeps: the decision log of source listings in the FacetDB store (only --purge deletes a log); the rights of the login facetdb_worker on public, because another FacetDB table in the schema may still need it; the facetdb_worker login (uninstall never drops it: every project on the server may share it).",
    );
    expect(result.stdout).toContain("Removed FacetDB from public.listings; kept: ");
    expect(await columns()).toEqual(APP_COLUMNS);
  });

  it("with --purge, removes the install and then the source's log from the store", async () => {
    expect((await run(["migrate", "--yes", "--admin-url", ADMIN_URL])).code).toBe(0);
    const result = await run(["uninstall", "--purge", "--admin-url", ADMIN_URL], {
      answers: [PROJECT_ID],
    });
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("-- store: localhost:5432/app");
    expect(result.stdout).toContain("delete from facetdb.decisions");
    expect(await columns()).toEqual(APP_COLUMNS);
  });
});

describe('facetdb doctor with connector: "polling"', () => {
  /** The worker login's connection: every statement as the worker, on the same engine. */
  // Each connection answers the pooler probe from a server session of its own.
  const session = sessionNumbers();
  const asWorker: SqlConnect = () =>
    ownSession(
      {
        query: async (text, params) => {
          await world.client.query(`set role ${WORKER_ROLE}`);
          try {
            return await world.client.query(text, params);
          } finally {
            await world.client.query("reset role");
          }
        },
        transaction: (work) => world.client.transaction(work),
        pipeline: (text, paramSets) => world.client.pipeline(text, paramSets),
        close: () => Promise.resolve(),
      },
      session(),
    );

  it("says the source polls every 10 seconds with no trigger, and checks the store in its own group", async () => {
    expect((await run(["migrate", "--yes", "--admin-url", ADMIN_URL])).code).toBe(0);
    await world.client.query("insert into facetdb.heartbeats (project, at) values ($1, $2)", [
      PROJECT_ID,
      START - 30_000,
    ]);
    const result = await run(["doctor", "--offline"], {
      env: {
        DATABASE_URL: STORE_URL,
        FACETDB_SECRET: "a-long-random-secret-for-doctor-tests",
        TYPESAFE_API_KEY: "a-test-key",
      },
      engineConnect: asWorker,
    });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain(
      'source listings:\n      engine: polling, for Postgres (connector: "polling")\nok    database: logged in as facetdb_worker: listings on localhost:5432/app (round trip 0 ms)\nok    pooler:',
    );
    expect(result.stdout).toContain(
      "ok    install: the answer columns and facetdb_state_hash are in place; FacetDB polls public.listings every 10 seconds by updated_at; no trigger\n",
    );
    expect(result.stdout).toContain("store:\nok    store: the FacetDB store on localhost:5432/app");
    expect(result.stdout).toContain(
      "ok    worker heartbeat: the last heartbeat was 30 seconds ago",
    );
  });
});

describe('facetdb worker --once with connector: "polling"', () => {
  const LEASE_RUN = pollingLeaseRun(PROJECT_ID, "listings");
  const stores: Store[] = [];

  afterEach(async () => {
    for (const store of stores.splice(0)) {
      await store.close();
    }
  });

  /** A store on the test's database, closed after the test. */
  async function storeOf(clock: SteppedClock): Promise<Store> {
    const store = await createStore({ pglite: world.db, secret: TEST_SECRET, clock });
    stores.push(store);
    return store;
  }

  /**
   * `worker --once --no-http` as main.ts wires it: the polling engine given the store's cursors,
   * so its connector keeps the source's lease there, and the scripted fake provider.
   */
  async function once(provider: FakeProvider, stop?: AbortSignal) {
    const clock = new SteppedClock(START);
    const store = await storeOf(clock);
    const cursors: OpenCursors = () =>
      Promise.resolve({
        cursors: store.cursors,
        leases: store.pollingLeases,
        close: () => Promise.resolve(),
      });
    return runInProcess(
      ["worker", "--once", "--no-http"],
      {
        projectDir: PROJECT_DIR,
        env: { DATABASE_URL: STORE_URL, FACETDB_SECRET: TEST_SECRET, TYPESAFE_API_KEY: "ts-key" },
        osUser: () => "alex",
        loadConfig: () => Promise.resolve(polling()),
        engines: pollingEngines(world.connect, cursors),
        connect: world.connect,
        store: () => Promise.resolve({ ...store, close: () => Promise.resolve() }),
        provider: () => provider,
        clock,
        random: () => 0.5,
        ...(stop === undefined ? {} : { stopSignal: () => stop }),
      },
      COMMANDS,
    );
  }

  async function statuses(): Promise<Record<string, string | null>> {
    const rows = await world.client.query(
      "select id, facetdb_status from public.listings order by id",
    );
    return Object.fromEntries(
      rows.map((row) => [String(row["id"]), row["facetdb_status"] as string | null]),
    );
  }

  it("polls the table once under the source's lease, answers every record it found, and lets go of the lease", async () => {
    expect((await run(["migrate", "--yes", "--admin-url", ADMIN_URL])).code).toBe(0);
    await world.client.query(
      "insert into public.listings (id, title) values ('r1', 'A red car'), ('r2', 'A blue bike')",
    );
    const provider = createFakeProvider({ defaults: { noul: 0.02 } });

    const result = await once(provider);

    expect(result.code, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("listings: answered r1, r2\n");
    expect(result.stdout).toContain("listings: answered 2, already answered 0, failed 0\n");
    expect(provider.requests.map((request) => request.state["title"])).toEqual([
      "A red car",
      "A blue bike",
    ]);
    expect(await statuses()).toEqual({ r1: "done", r2: "done" });
    // The lease went with the connector's close: a running worker takes the source at its next ask.
    const leases = await world.client.query("select run from facetdb.cursors where run = $1", [
      LEASE_RUN,
    ]);
    expect(leases).toEqual([]);

    // Run again: the poll finds nothing changed, and nothing is asked.
    const again = await once(provider);
    expect(again.code, again.stdout + again.stderr).toBe(0);
    expect(again.stdout).toContain("listings: answered 0, already answered 0, failed 0\n");
    expect(provider.callCount).toBe(2);
  });

  it("asks a record whose model call failed again in the next pass, as a trigger source does, and ends at the first pass that settles nothing", async () => {
    expect((await run(["migrate", "--yes", "--admin-url", ADMIN_URL])).code).toBe(0);
    for (let n = 0; n < 45; n += 1) {
      const id = String(n).padStart(2, "0");
      await world.client.query("insert into public.listings (id, title) values ($1, $2)", [
        `r${id}`,
        `ad ${id}`,
      ]);
    }
    const { provider, asked } = failingFor("ad 05");

    const result = await once(provider);

    // worker.test.ts runs the same 45 records on a trigger source: the same counts there. Passes of
    // 20: the first call's answer (ad 00's) does not parse, ad 05's never does; each goes back to the
    // queue and is asked in the next pass. ad 00 is answered there; ad 05 fails in each of the four
    // passes, the last asking it alone and settling nothing, which ends the run.
    expect(result.code, result.stdout + result.stderr).toBe(0);
    expect(asked).toHaveLength(49);
    expect(asked.filter((title) => title === "ad 05")).toHaveLength(4);
    expect(asked.filter((title) => title === "ad 00")).toHaveLength(2);
    expect(result.stdout).toContain("listings: answered 44, already answered 0, failed 5\n");
    expect(result.stdout.match(/^listings: r05 failed at ask: /gm)).toHaveLength(4);
  });

  it("on Ctrl+C or SIGTERM, ends after the pass in hand and lets go of the lease at once", async () => {
    expect((await run(["migrate", "--yes", "--admin-url", ADMIN_URL])).code).toBe(0);
    for (let n = 0; n < 25; n += 1) {
      const id = String(n).padStart(2, "0");
      await world.client.query("insert into public.listings (id, title) values ($1, $2)", [
        `r${id}`,
        `ad ${id}`,
      ]);
    }
    const stop = new AbortController();
    // The stop comes while the first pass asks (20 records): that pass ends, and no other begins.
    const scripted = createFakeProvider({ defaults: { noul: 0.02 } });
    const provider: FakeProvider = {
      get callCount() {
        return scripted.callCount;
      },
      get requests() {
        return scripted.requests;
      },
      ask: (request) => {
        stop.abort();
        return scripted.ask(request);
      },
    };

    const result = await once(provider, stop.signal);

    expect(result.code, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("Stopped: every claim was settled.\n");
    expect(result.stdout).toContain("listings: answered 20, already answered 0, failed 0\n");
    expect(provider.callCount).toBe(20);
    const settled = Object.values(await statuses());
    expect(settled.filter((status) => status === "done")).toHaveLength(20);
    // The five the stop left are pending, for the next worker: their claims were let go.
    expect(settled.filter((status) => status === "pending")).toHaveLength(5);
    const leases = await world.client.query("select run from facetdb.cursors where run = $1", [
      LEASE_RUN,
    ]);
    expect(leases).toEqual([]);
  });

  it("asks nothing while another worker polls the table, says so once, and leaves that worker's lease", async () => {
    expect((await run(["migrate", "--yes", "--admin-url", ADMIN_URL])).code).toBe(0);
    await world.client.query("insert into public.listings (id, title) values ('r1', 'A red car')");
    const running = await storeOf(new SteppedClock(START));
    expect(await running.pollingLeases.take(LEASE_RUN, "worker-a/1", "worker-a", 90_000)).toEqual({
      held: true,
    });
    const provider = createFakeProvider({ defaults: { noul: 0.02 } });

    const result = await once(provider);

    expect(result.code, result.stdout + result.stderr).toBe(0);
    expect(provider.callCount).toBe(0);
    expect(
      result.stdout.split("\n").filter((line) => line.includes("is polled by another worker")),
    ).toEqual([
      "warning: listings: public.listings is polled by another worker (worker-a); one worker polls a table at a time, so this run asked none of its records. The worker that holds the lease answers them.",
    ]);
    expect(result.stdout).toContain("listings: answered 0, already answered 0, failed 0\n");
    // Nothing read, nothing marked: the record waits for the worker that holds the lease.
    expect(await statuses()).toEqual({ r1: null });
    const [lease] = await world.client.query("select cursor from facetdb.cursors where run = $1", [
      LEASE_RUN,
    ]);
    expect(JSON.parse(String(lease?.["cursor"]))).toMatchObject({ worker: "worker-a" });
  });
});

describe("facetdb migrate with lastChanged on a polled source", () => {
  /** The polled source with `lastChanged` as the config file would say it. */
  function naming(lastChanged: string | false): ProjectConfig {
    const config = polling();
    return {
      ...config,
      sources: config.sources.map((source) => ({ ...source, lastChanged })),
    };
  }

  it("says which column the poll compares, the one lastChanged names", async () => {
    await world.client.query(
      "alter table public.listings add column changed_on timestamptz not null default now()",
    );
    const dry = await run(["migrate", "--dry-run", "--admin-url", ADMIN_URL], {
      config: naming("changed_on"),
    });
    expect(dry.code, dry.stderr).toBe(0);
    expect(dry.stdout).toContain(
      "note: FacetDB polls public.listings every 10 seconds by changed_on, the column lastChanged names: the application must set changed_on on every insert and every update, or a change it makes is never noticed\n",
    );
  });

  it("with false, says the table is read whole every hour, and warns of nothing", async () => {
    const dry = await run(["migrate", "--dry-run", "--admin-url", ADMIN_URL], {
      config: naming(false),
    });
    expect(dry.code, dry.stderr).toBe(0);
    expect(dry.stdout).toContain(
      "note: FacetDB reads public.listings whole every hour, as lastChanged: false says, so a change is noticed within the hour;",
    );
    expect(dry.stdout).not.toContain("has no last-changed column");
  });

  it("refuses a column the table lacks before any statement, with the fix", async () => {
    const result = await run(["migrate", "--admin-url", ADMIN_URL], {
      config: naming("nope"),
      answers: ["yes"],
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      "error: public.listings has no column nope, which lastChanged names as the column FacetDB polls by",
    );
    expect(result.stderr).toContain(
      "fix: name a column of public.listings that holds a time, NOT NULL, set by the application on every insert and every update, in lastChanged, or write lastChanged: false to read the whole table every hour on purpose",
    );
    expect(result.prompts).toEqual([]);
    expect(result.stdout).not.toContain('alter table "public"."listings"');
    expect(await columns()).toEqual(APP_COLUMNS);
  });
});
