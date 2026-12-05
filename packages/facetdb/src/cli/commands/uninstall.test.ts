import type { EngineObject, EngineTarget, KeptObject, PlanResult } from "@facetdb/core";
import { FakeClock, FakeEngine } from "@facetdb/core/testing";
import { tokenRun } from "@facetdb/mongodb";
import { versionRun } from "@facetdb/mssql";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { facetdb, noul, type ProjectConfig, type SourceInput } from "../../config/index.ts";
import { lazyEngine } from "../engines.ts";
import { runInProcess, runProgram } from "../program.ts";
import { MARK_SEEN } from "../store-door.ts";
import { NO_TERMINAL } from "../terminal.ts";
import {
  createPgliteWorld,
  type PgliteWorld,
  postgresEngines,
  readingDatabaseUrl,
  resetPgliteWorld,
  type SqlClient,
  type SqlConnect,
  sourceIdOf,
} from "../testing.ts";
import { questionSetOf } from "./database.ts";
import { COMMANDS } from "./index.ts";

/**
 * What `facetdb uninstall` says: every note the connector returns reaches the terminal, after the
 * script, on a dry run and a real one; before a real run the confirmation says what the script
 * removes and what it keeps, from the connector's plan; and "Removed FacetDB" stands alone only
 * when nothing of FacetDB is left behind. PGlite holds the database, installed by the real `facetdb
 * migrate`.
 */

const ADMIN_URL = "postgres://admin:s3cret-admin-password@localhost:5432/app";
const WORKER_URL = "postgres://facetdb_worker:worker-password@localhost:5432/app";
/** The project directory's name is the project's id and name: what uninstall asks to have typed back. */
const PROJECT_DIR = "/work/listings-market";
const PROJECT = "listings-market";
/** The id the worker keeps the `listings` source's log under. */
const LOG_ID = sourceIdOf(PROJECT, "listings");

const LISTINGS: SourceInput = {
  name: "listings",
  database: WORKER_URL,
  table: "listings",
  read: ["title", "description"],
  questions: { is_scam: noul("Is this listing a scam?") },
};

/** Every loader here reads it through `readingDatabaseUrl`: the store is the source's database. */
const config: ProjectConfig = facetdb({ model: "jev-1.14.0", sources: [LISTINGS] });

/** One engine for the file, emptied after every test: a boot per test cost 440 ms. */
let world: PgliteWorld;

beforeAll(async () => {
  world = await createPgliteWorld();
});

afterAll(async () => {
  await world.close();
});

beforeEach(async () => {
  await world.client.query(
    "create table public.listings (id text primary key, title text not null, description text)",
  );
  expect((await run(["migrate", "--yes", "--admin-url", ADMIN_URL])).code).toBe(0);
});

afterEach(async () => {
  await resetPgliteWorld(world);
});

const q = (text: string, params?: readonly unknown[]) => world.client.query(text, params);

function run(
  argv: readonly string[],
  answers?: readonly string[],
  withConfig: ProjectConfig = config,
) {
  return runInProcess(
    argv,
    {
      projectDir: PROJECT_DIR,
      env: {},
      loadConfig: () => Promise.resolve(readingDatabaseUrl(withConfig)),
      engines: postgresEngines(world.connect),
      connect: world.connect,
      ...(answers === undefined ? {} : { answers }),
    },
    COMMANDS,
  );
}

/** Runs a command and records, at each prompt, everything printed so far: what the user had seen. */
async function runSeeingPrompts(
  argv: readonly string[],
  answers: readonly string[],
  withConfig: ProjectConfig = config,
) {
  let stdout = "";
  let stderr = "";
  const seen: string[] = [];
  const left = [...answers];
  const unused = () => Promise.reject(new Error("this test gave the command no such dependency"));
  const code = await runProgram(
    argv,
    {
      io: {
        stdout: (text) => {
          stdout += text;
        },
        stderr: (text) => {
          stderr += text;
        },
        prompt: (question) => {
          seen.push(stdout);
          const answer = left.shift();
          return answer === undefined
            ? Promise.reject(new Error(`unexpected prompt: ${question}`))
            : Promise.resolve(answer);
        },
        answerable: () => Promise.resolve(true),
      },
      projectDir: PROJECT_DIR,
      env: {},
      loadConfig: () => Promise.resolve(readingDatabaseUrl(withConfig)),
      engines: postgresEngines(world.connect),
      connect: world.connect,
      store: unused,
      provider: () => {
        throw new Error("no provider");
      },
      workspace: {
        exists: () => Promise.resolve(false),
        write: unused,
        writeParts: unused,
        peek: unused,
        lines: () => {
          throw new Error("unused");
        },
        hasClaudeCommand: () => false,
      },
      clock: { now: () => 0, sleep: unused },
      backfill: unused,
      serve: unused,
      osUser: () => "tester",
      stopSignal: () => {
        throw new Error("no stop signal");
      },
      webhookFetch: unused,
      fetch: unused,
      abortAfter: () => {
        throw new Error("no timeout signal");
      },
      random: () => {
        throw new Error("no random numbers");
      },
      embedded: { open: unused, wipe: unused },
      examples: { read: unused },
      terminal: NO_TERMINAL,
      configFiles: { read: unused, replace: unused, gitState: unused },
      studio: { defaultDir: undefined, files: () => ({ read: unused }) },
      openBrowser: unused,
      setEnv: () => {
        throw new Error("this test gave the command no environment to set");
      },
      pluginHost: () => Promise.reject(new Error("this test gave the command no plugin host")),
      runCommand: () => Promise.reject(new Error("this test gave the command no program to run")),
      importPlugin: () => Promise.reject(new Error("this test gave the command no plugin import")),
      storeClock: () => Promise.reject(new Error("this test gave the command no store clock")),
    },
    COMMANDS,
  );
  return { code, stdout, stderr, seen };
}

/** The source as the worker registers it on its first start, with a decision log of its own. */
async function registerSourceWithLog(): Promise<void> {
  await q(
    `insert into facetdb.sources (id, project_id, name, kind) values ($1, $2, 'listings', 'plugin')`,
    [LOG_ID, PROJECT],
  );
  for (const key of ["1", "2"]) {
    await q(
      `insert into facetdb.decisions (source_id, record_key, kind, version, state_hash, model, answers, usage, at)
       values ($1, $2, 'answer', 1, 'h', 'jev-1.14.0', '{}', '{}', now())`,
      [LOG_ID, key],
    );
  }
  await q(
    `insert into facetdb.question_set_versions (source_id, version, content_hash, question_set) values ($1, 1, 'h', '{}')`,
    [LOG_ID],
  );
}

async function pendingDeliveries(n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    await q(
      `insert into facetdb.webhook_outbox (project_id, endpoint, payload, created_at, next_attempt_at)
       values ($1, 'https://hooks.example.com/f', '{}', 1, 1)`,
      [PROJECT],
    );
  }
}

/** The notes the engine's plan carries for this table, read without the CLI. */
async function connectorNotes(purge: boolean): Promise<readonly string[]> {
  const [entry] = postgresEngines(world.connect);
  const [source] = config.sources;
  if (entry === undefined || source === undefined) {
    throw new Error("the test registers the Postgres engine and a source");
  }
  const engine = await entry.load();
  const result = await engine.planUninstall(
    {
      project: { id: PROJECT, name: PROJECT },
      source: "listings",
      table: "listings",
      storage: "inline",
      onChange: "reset",
      questionSet: questionSetOf(config, source),
    },
    ADMIN_URL,
    {
      clock: new FakeClock(0),
      allowInsecure: false,
      storeShared: true,
      purge,
      alsoUninstalling: [],
    },
  );
  if (!result.ok) {
    throw new Error(result.refusal.message);
  }
  return result.plan.notes;
}

async function schemaExists(): Promise<boolean> {
  return (await q("select 1 from pg_namespace where nspname = 'facetdb'")).length > 0;
}

/** What the listings table's own script removes, as the catalog shows it after `migrate`. */
const REMOVES_TABLE =
  "from public.listings: 5 FacetDB columns (is_scam, is_scam_probability, facetdb_status, facetdb_updated_at, facetdb_reviewed), the trigger facetdb_listings, the policies facetdb_reads and facetdb_writes, its queued jobs and the facetdb_worker login's rights on it";
/** The last script in the schema takes the worker's usage of it: a run-wide removal. */
const USAGE = "the facetdb_worker login's usage of schema public";
const FUNCTIONS =
  "the functions facetdb.enqueue and facetdb.enqueue_keep (no longer called by any trigger)";
/** In a run of two tables, the function the second table's trigger still called until its run. */
const ENQUEUE_LEFT = "the function facetdb.enqueue (no longer called by any trigger)";
/** The function no trigger calls while another table's trigger keeps `facetdb.enqueue`. */
const KEEP_FUNCTION_GONE = "the function facetdb.enqueue_keep (no longer called by any trigger)";
const QUEUE = "the jobs table and the table-ownership marks (facetdb.jobs, facetdb.table_owners)";
/** What the sweep checked before it drops the store's tables. */
const NOTHING_LEFT =
  "no project, source, credential, API key, installed table or pending delivery is left";
/** Every table of the store the sweep drops, by name, in its order. */
const STORE_TABLES = [
  "api_keys",
  "credentials",
  "sources",
  "question_sets_in_force",
  "records",
  "usage",
  "usage_reservations",
  "usage_alerts",
  "alerts",
  "alert_history",
  "heartbeats",
  "worker_heartbeats",
  "cursors",
  "install",
  "webhook_outbox",
  "reviews",
  "users",
  "runs",
  "store_migrations",
].map((name) => `facetdb.${name}`);
const RESERVE_USAGE = "facetdb.reserve_usage(text, text, bigint, bigint, bigint, bigint)";
/** The store's function, then its tables and the projects, as the run's words name them. */
const SHARED_FUNCTION = `the function ${RESERVE_USAGE} (the FacetDB store's own, dropped after its tables)`;
const SHARED_TABLES = `the FacetDB store tables (${NOTHING_LEFT}): ${[...STORE_TABLES, "facetdb.projects"].join(", ").replace(/, (?=facetdb\.projects$)/, " and ")}`;
/** The run's words when the sweep runs: the functions, the queue and marks, the store's tables. */
const SWEEP = `${FUNCTIONS}; ${SHARED_FUNCTION}; ${QUEUE}; ${SHARED_TABLES}`;
const LOG_TABLES_GONE =
  "the decision log tables facetdb.decisions and facetdb.question_set_versions, now empty";
const WORKER =
  "the facetdb_worker and facetdb_enqueue logins (uninstall never drops them: every project on the server may share them)";
const LOG_SIZE = "2 decisions, 1 question-set version";
const LATER = "facetdb uninstall --purge --source listings";

describe("a plain uninstall while another project remains", () => {
  beforeEach(async () => {
    await registerSourceWithLog();
    await q(`insert into facetdb.projects (id, name) values ('listings-admin', 'listings-admin')`);
    await q(
      `insert into facetdb.usage (project_id, month, input_tokens) values ('listings-admin', '2026-11', 4200)`,
    );
  });

  const REMOVES = `${REMOVES_TABLE}; ${USAGE}; ${FUNCTIONS}`;
  const KEEPS = `the decision log of source listings (${LOG_SIZE}): run \`${LATER}\` later to delete it; the FacetDB store tables and functions, because the FacetDB store still registers a source, a credential or an API key and project listings-admin remains; ${WORKER}`;

  it("says before the confirmation what goes and what stays, and names what it kept after", async () => {
    const notes = await connectorNotes(false);
    expect(notes).toEqual([
      `the decision log of source "listings" stays (2 decision(s), 1 question-set version(s)); to delete it later: ${LATER}`,
    ]);
    const result = await runSeeingPrompts(["uninstall", "--admin-url", ADMIN_URL], [PROJECT]);
    expect(result.code, result.stderr).toBe(0);
    expect(result.seen).toHaveLength(1);
    const before = result.seen[0] ?? "";
    expect(before).toContain(`This removes: ${REMOVES}.\n`);
    expect(before).toContain(`This keeps: ${KEEPS}.\n`);
    for (const note of notes) {
      expect(before).toContain(`note: ${note}\n`);
    }
    const after = result.stdout.slice(before.length);
    expect(after).toBe(
      `Removed ${REMOVES}.\nRemoved FacetDB from public.listings; kept: ${KEEPS}.\n`,
    );
    expect(result.stdout).not.toContain("Removed FacetDB from public.listings.");
    expect(await q(`select count(*)::int as n from facetdb.decisions`)).toEqual([{ n: 2 }]);
  });

  it("a dry run prints the same words and every note, and asks nothing", async () => {
    const notes = await connectorNotes(false);
    const result = await run(["uninstall", "--dry-run", "--admin-url", ADMIN_URL]);
    expect(result.code, result.stderr).toBe(0);
    expect(result.prompts).toEqual([]);
    expect(result.stdout).toContain(`This removes: ${REMOVES}.\n`);
    expect(result.stdout).toContain(`This keeps: ${KEEPS}.\n`);
    for (const note of notes) {
      expect(result.stdout).toContain(`note: ${note}\n`);
    }
    // The notes come after the script they are about.
    expect(result.stdout.indexOf("note: ")).toBeGreaterThan(result.stdout.indexOf("commit;"));
    expect(result.stdout).toContain("Dry run: nothing was changed.");
  });

  it("under --json, the words and the notes are in the result too", async () => {
    const notes = await connectorNotes(false);
    const result = await run(["uninstall", "--dry-run", "--json", "--admin-url", ADMIN_URL]);
    expect(result.code, result.stderr).toBe(0);
    const parsed = JSON.parse(result.stdout) as {
      removes: string[];
      keeps: string[];
      sources: { notes: string[] }[];
    };
    expect(parsed.removes).toEqual([REMOVES_TABLE, USAGE, FUNCTIONS]);
    expect(parsed.keeps.join("; ")).toBe(KEEPS);
    expect(parsed.sources[0]).toMatchObject({ notes });
    for (const note of notes) {
      expect(result.stderr).toContain(`note: ${note}\n`);
    }
  });
});

describe("the last table, with a project row kept by its heartbeat", () => {
  it("says the shared tables stay and why, and never says Removed FacetDB alone", async () => {
    await q(`insert into facetdb.heartbeats (project, at) values ($1, 1)`, [PROJECT]);
    await pendingDeliveries(3);
    const notes = await connectorNotes(false);
    expect(notes).toEqual([
      `3 webhook deliveries of project ${PROJECT} still pending: the project and the webhook outbox stay until each is delivered or given up (retried for 24 hours).`,
    ]);
    const keeps = `the decision log tables (only --purge deletes a log); the FacetDB store tables and functions, because project ${PROJECT} still has worker heartbeats and 3 pending webhook deliveries; ${WORKER}`;
    // No store use and no other table: the queue and the ownership marks go, the rest stays.
    const removes = `${REMOVES_TABLE}; ${USAGE}; ${FUNCTIONS}; ${QUEUE}`;
    const result = await runSeeingPrompts(["uninstall", "--admin-url", ADMIN_URL], [PROJECT]);
    expect(result.code, result.stderr).toBe(0);
    const before = result.seen[0] ?? "";
    expect(before).toContain(`This removes: ${removes}.\n`);
    expect(before).toContain(`This keeps: ${keeps}.\n`);
    for (const note of notes) {
      expect(before).toContain(`note: ${note}\n`);
    }
    expect(result.stdout.slice(before.length)).toBe(
      `Removed ${removes}.\nRemoved FacetDB from public.listings; kept: ${keeps}.\n`,
    );
    expect(await q(`select id from facetdb.projects`)).toEqual([{ id: PROJECT }]);
    expect(await q(`select count(*)::int as n from facetdb.webhook_outbox`)).toEqual([{ n: 3 }]);
  });
});

describe("uninstall --purge", () => {
  it("names the log it deletes, and says Removed FacetDB once nothing is left", async () => {
    await registerSourceWithLog();
    const forecast = await connectorNotes(true);
    expect(forecast).toEqual([
      `purge: will delete 2 decision(s) and 1 question-set version(s) of source "listings".`,
    ]);
    const result = await runSeeingPrompts(
      ["uninstall", "--purge", "--admin-url", ADMIN_URL],
      [PROJECT],
    );
    expect(result.code, result.stderr).toBe(0);
    const before = result.seen[0] ?? "";
    const removes = `${REMOVES_TABLE}; the decision log of source listings (${LOG_SIZE}); ${USAGE}; ${SWEEP}; ${LOG_TABLES_GONE}; the facetdb schema, now empty`;
    expect(before).toContain(`This removes: ${removes}.\n`);
    expect(before).toContain(`This keeps: ${WORKER}.\n`);
    for (const note of forecast) {
      expect(before).toContain(`note: ${note}\n`);
    }
    // What the run did, in its own words: the past tense of the forecast, printed once.
    expect(result.stdout.slice(before.length)).toBe(
      [
        `Removed ${removes}.`,
        `note: purge: deleted 2 decision(s) and 1 question-set version(s) of source "listings".`,
        `Removed FacetDB from public.listings; only ${WORKER} stay.`,
        "",
      ].join("\n"),
    );
    expect(await schemaExists()).toBe(false);
  });

  it("a log a plain uninstall left is purged later with the command it named", async () => {
    await registerSourceWithLog();
    const plain = await run(["uninstall", "--admin-url", ADMIN_URL], [PROJECT]);
    expect(plain.code, plain.stderr).toBe(0);
    expect(plain.stdout).toContain(`run \`${LATER}\` later to delete it`);

    const later = await runSeeingPrompts(
      ["uninstall", "--purge", "--source", "listings", "--admin-url", ADMIN_URL],
      ["listings"],
    );
    expect(later.code, later.stderr).toBe(0);
    const before = later.seen[0] ?? "";
    // Before the run in the present tense, after it in the past.
    expect(before).toContain(
      "note: public.listings has no FacetDB install left; only the decision log is purged.\n",
    );
    // The plain uninstall left the queue and the marks for the registered source; they go now.
    const removes = `the decision log of source listings (${LOG_SIZE}); ${SHARED_FUNCTION}; ${QUEUE}; ${SHARED_TABLES}; ${LOG_TABLES_GONE}; the facetdb schema, now empty`;
    expect(before).toContain(`This removes: ${removes}.\n`);
    expect(before).toContain(`This keeps: ${WORKER}.\n`);
    expect(later.stdout.slice(before.length)).toBe(
      [
        `Removed ${removes}.`,
        "note: public.listings has no FacetDB install left; only the decision log was purged.",
        `note: purge: deleted 2 decision(s) and 1 question-set version(s) of source "listings".`,
        `Purged the decision log of source listings; only ${WORKER} stay.`,
        "",
      ].join("\n"),
    );
    expect(await schemaExists()).toBe(false);
  });

  it("asks for the source's name on a log-only purge, and a wrong one changes nothing", async () => {
    await registerSourceWithLog();
    expect((await run(["uninstall", "--admin-url", ADMIN_URL], [PROJECT])).code).toBe(0);
    const result = await run(["uninstall", "--purge", "--admin-url", ADMIN_URL], [PROJECT]);
    expect(result.code).toBe(1);
    expect(result.prompts).toEqual(["Type the source name (listings) to continue: "]);
    expect(result.stderr).toContain("the name typed is not the source's name (listings)");
    expect(await q(`select count(*)::int as n from facetdb.decisions`)).toEqual([{ n: 2 }]);
  });
});

describe("the source's resume rows in the store's cursors", () => {
  async function cursors(runs: readonly string[]): Promise<void> {
    for (const run of runs) {
      await q(`insert into facetdb.cursors (run, cursor, done) values ($1, 'k', false)`, [run]);
    }
  }
  const runs = async () =>
    (await q(`select run from facetdb.cursors`)).map((row) => String(row["run"])).sort();

  it("a plain uninstall says it removes the source's backfill place, and deletes it", async () => {
    // Another project keeps the shared tables, so the rows left are there to read afterwards.
    await q(`insert into facetdb.projects (id, name) values ('other', 'other')`);
    await cursors([`backfill:${LOG_ID}:all@v1`, `backfill:${PROJECT}:orders:all@v1`]);
    const result = await runSeeingPrompts(["uninstall", "--admin-url", ADMIN_URL], [PROJECT]);
    expect(result.code, result.stderr).toBe(0);
    const before = result.seen[0] ?? "";
    expect(before).toContain(
      `This removes: ${REMOVES_TABLE}; the resume rows of source listings in facetdb.cursors (1 row);`,
    );
    expect(before).toContain("delete from facetdb.cursors where");
    expect(result.stdout.slice(before.length)).toContain(
      `Removed ${REMOVES_TABLE}; the resume rows of source listings in facetdb.cursors (1 row);`,
    );
    expect(await runs()).toEqual([`backfill:${PROJECT}:orders:all@v1`]);
  });

  it("--purge with no other project drops the shared tables, whatever stream tokens and versions earlier uninstalls left", async () => {
    // A MongoDB and a Change Tracking source of the project, uninstalled by an earlier version:
    // their rows stayed, `done: false`, and kept every shared table. They keep nothing now.
    await registerSourceWithLog();
    await cursors([`mongo:${PROJECT}:items`, `ct:${PROJECT}:orders`, `backfill:${LOG_ID}:all@v2`]);
    const result = await run(["uninstall", "--purge", "--admin-url", ADMIN_URL], [PROJECT]);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain(
      `the resume rows of source listings in facetdb.cursors (1 row); ${USAGE}; ${SWEEP};`,
    );
    expect(result.stdout).not.toContain("backfill cursor that names no source");
    expect(await schemaExists()).toBe(false);
  });
});

describe("what the purge's checks say, through the CLI", () => {
  /** The same project with a second table, `orders`: a log may be shared while it is installed. */
  const twoTables: ProjectConfig = facetdb({
    model: "jev-1.14.0",
    sources: [
      LISTINGS,
      {
        name: "orders",
        database: WORKER_URL,
        table: "orders",
        read: ["title"],
        questions: { is_scam: noul("Is this order a scam?") },
      },
    ],
  });

  async function installOrders(): Promise<void> {
    await q("create table public.orders (id text primary key, title text not null)");
    const installed = await run(["migrate", "--yes", "--admin-url", ADMIN_URL], [], twoTables);
    expect(installed.code, installed.stderr).toBe(0);
  }

  it("purges the table's log while another table of the project is installed: its log has its own id", async () => {
    await registerSourceWithLog();
    await installOrders();
    const result = await run(
      ["uninstall", "--purge", "--source", "listings", "--admin-url", ADMIN_URL],
      [PROJECT],
      twoTables,
    );
    expect(result.code, result.stderr).toBe(0);
    // Its rows were the log's last, so the emptied log table went with them.
    expect(await q(`select to_regclass('facetdb.decisions') is null as gone`)).toEqual([
      { gone: true },
    ]);
    expect(await q(`select table_name from facetdb.table_owners order by table_name`)).toEqual([
      { table_name: "orders" },
    ]);
  });

  it("a plain uninstall says the log stays because another table may share it", async () => {
    await registerSourceWithLog();
    await installOrders();
    const result = await run(
      ["uninstall", "--dry-run", "--source", "listings", "--admin-url", ADMIN_URL],
      [],
      twoTables,
    );
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain(
      `This keeps: the decision log of source listings (${LOG_SIZE}), which public.orders may share: run \`${LATER}\` once no other table is installed to delete it; the FacetDB store tables and functions, because project ${PROJECT} still has another installed table (public.orders) and the FacetDB store still registers a source, a credential or an API key; ${WORKER}.\n`,
    );
    // The other table's trigger keeps the enqueue function it calls, and the schema keeps its
    // usage; the one no trigger calls goes, and is named.
    expect(result.stdout).toContain(`This removes: ${REMOVES_TABLE}; ${KEEP_FUNCTION_GONE}.\n`);
    expect(result.stdout).toContain(
      `note: the decision log of source "listings" stays (2 decision(s), 1 question-set version(s)); it can be purged once no other table of its project is installed in this database (${LATER}).\n`,
    );
  });

  it("prints the stale-cursor note and names the run that keeps the shared tables", async () => {
    await q(`insert into facetdb.cursors (run, cursor, done) values ('v1', 'c-17', false)`);
    const notes = await connectorNotes(false);
    expect(notes).toEqual([
      `the project ${PROJECT} and the store's shared tables stay because of an unfinished backfill cursor that names no source (run v1); it was written before a backfill kept its place per source, no backfill resumes it any more, and it keeps the shared tables until it is deleted: delete from facetdb.cursors where run in ('v1');`,
    ]);
    const result = await run(["uninstall", "--admin-url", ADMIN_URL], [PROJECT]);
    expect(result.code, result.stderr).toBe(0);
    for (const note of notes) {
      expect(result.stdout).toContain(`note: ${note}\n`);
    }
    const keeps = `the decision log tables (only --purge deletes a log); the FacetDB store tables and functions, because a backfill cursor that names no source is unfinished (run v1; no backfill resumes it, so it stays until it is deleted); ${WORKER}`;
    expect(result.stdout).toContain(`This keeps: ${keeps}.\n`);
    expect(result.stdout).toContain(`Removed FacetDB from public.listings; kept: ${keeps}.\n`);
  });

  it("prints that nothing was ever logged for a purged source, and removes everything", async () => {
    const notes = await connectorNotes(true);
    expect(notes).toEqual([
      `purge: no decisions were ever logged for source "listings", nothing to purge.`,
    ]);
    const result = await run(["uninstall", "--purge", "--admin-url", ADMIN_URL], [PROJECT]);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain(`note: ${notes[0]}\n`);
    expect(result.stdout).toContain(
      `This removes: ${REMOVES_TABLE}; ${USAGE}; ${SWEEP}; ${LOG_TABLES_GONE}; the facetdb schema, now empty.\n`,
    );
    expect(result.stdout).toContain(`Removed FacetDB from public.listings; only ${WORKER} stay.\n`);
    expect(await schemaExists()).toBe(false);
  });

  it("a trigger with no owner row keeps the queue and its functions, and the words say so", async () => {
    await installOrders();
    // The other table lost its owner row by hand; its trigger still writes to the queue.
    await q(`delete from facetdb.table_owners where table_name = 'orders'`);
    const result = await run(
      ["uninstall", "--source", "listings", "--admin-url", ADMIN_URL],
      [PROJECT],
      twoTables,
    );
    expect(result.code, result.stderr).toBe(0);
    const kept =
      "the jobs table and the enqueue functions (a trigger on public.orders still uses them)";
    expect(result.stdout).toContain(
      // The function no trigger calls goes, named; the one orders' trigger calls stays, said so.
      `This removes: ${REMOVES_TABLE}; ${USAGE}; ${KEEP_FUNCTION_GONE}; ${SHARED_FUNCTION}; the table-ownership marks (facetdb.table_owners); ${SHARED_TABLES}.\n`,
    );
    expect(result.stdout).toContain(
      `This keeps: the decision log tables (only --purge deletes a log); ${kept}; ${WORKER}.\n`,
    );
    expect(result.stdout).not.toContain(`only ${WORKER} stay`);
    expect(result.stdout).toContain(`Removed FacetDB from public.listings; kept: `);
    expect(await q(`select to_regclass('facetdb.jobs') is not null as present`)).toEqual([
      { present: true },
    ]);
  });
});

describe("a run of several tables", () => {
  const twoTables: ProjectConfig = facetdb({
    model: "jev-1.14.0",
    sources: [
      LISTINGS,
      {
        name: "orders",
        database: WORKER_URL,
        table: "orders",
        read: ["title"],
        questions: { is_scam: noul("Is this order a scam?") },
      },
    ],
  });

  const REMOVES_ORDERS =
    "from public.orders: 5 FacetDB columns (is_scam, is_scam_probability, facetdb_status, facetdb_updated_at, facetdb_reviewed), the trigger facetdb_orders, the policies facetdb_reads and facetdb_writes, its queued jobs and the facetdb_worker login's rights on it";

  beforeEach(async () => {
    await q("create table public.orders (id text primary key, title text not null)");
    const installed = await run(["migrate", "--yes", "--admin-url", ADMIN_URL], [], twoTables);
    expect(installed.code, installed.stderr).toBe(0);
    await q(`insert into facetdb.alert_history (record) values ('{"kind": "outage"}')`);
  });

  it("says once, before the prompt, that the shared tables go, and after the last table that they went", async () => {
    const result = await runSeeingPrompts(
      ["uninstall", "--admin-url", ADMIN_URL],
      [PROJECT],
      twoTables,
    );
    expect(result.code, result.stderr).toBe(0);
    expect(result.seen).toHaveLength(1);
    const before = result.seen[0] ?? "";
    const removes = `${REMOVES_TABLE}; ${REMOVES_ORDERS}; ${USAGE}; ${SWEEP}`;
    const keeps = `the decision log tables (only --purge deletes a log); ${WORKER}`;
    expect(before.match(/^This removes: /gm)).toHaveLength(1);
    expect(before).toContain(`This removes: ${removes}.\n`);
    expect(before).toContain(`This keeps: ${keeps}.\n`);
    expect(before).not.toContain("still has another installed table");
    expect(result.stdout.slice(before.length)).toBe(
      [
        // Each table's run says what it removed, run-wide objects included: the first takes the
        // function no trigger calls any more, the last the rest.
        `Removed ${REMOVES_TABLE}; the function facetdb.enqueue_keep (no longer called by any trigger).`,
        `Removed ${REMOVES_ORDERS}; ${USAGE}; ${SWEEP.replace(FUNCTIONS, ENQUEUE_LEFT)}.`,
        `Removed FacetDB from public.listings, public.orders; kept: ${keeps}.`,
        "",
      ].join("\n"),
    );
    expect(await q(`select to_regclass('facetdb.alert_history') is null as gone`)).toEqual([
      { gone: true },
    ]);
  });

  it("a later table refused after an earlier one went says which were removed, in --json too", async () => {
    // After the first table's run, the second table is renamed: its run finds nothing to uninstall.
    let transactions = 0;
    const connect: SqlConnect = (url) => {
      const inner = world.connect(url);
      return {
        ...inner,
        transaction: async (work) => {
          const done = await inner.transaction(work);
          transactions += 1;
          if (transactions === 1) {
            await q("alter table public.orders rename to orders_old");
          }
          return done;
        },
      };
    };
    const result = await runInProcess(
      ["uninstall", "--json", "--admin-url", ADMIN_URL],
      {
        projectDir: PROJECT_DIR,
        env: {},
        loadConfig: () => Promise.resolve(readingDatabaseUrl(twoTables)),
        engines: postgresEngines(connect),
        connect,
        answers: [PROJECT],
      },
      COMMANDS,
    );
    expect(result.code).toBe(1);
    const parsed = JSON.parse(result.stdout) as {
      error: { message: string };
      details: { removed: string[] };
    };
    expect(parsed.error.message).toContain(
      "Already removed in this run, before this: public.listings.",
    );
    // The refused table's own "nothing was changed" is not the run's: the first table went.
    expect(parsed.error.message).not.toMatch(/nothing was changed/i);
    expect(parsed.details).toEqual({ removed: ["public.listings"] });
  });

  it("a raw database error in a later table's script still says what went and what did not", async () => {
    // The second script fails as a customer's view on orders.is_scam would make it (2BP01).
    let transactions = 0;
    const connect: SqlConnect = (url) => {
      const inner = world.connect(url);
      return {
        ...inner,
        transaction: async (work) => {
          transactions += 1;
          if (transactions === 2) {
            throw Object.assign(
              new Error(
                "cannot drop column is_scam of table orders because other objects depend on it",
              ),
              { code: "2BP01" },
            );
          }
          return inner.transaction(work);
        },
      };
    };
    const result = await runInProcess(
      ["uninstall", "--json", "--admin-url", ADMIN_URL],
      {
        projectDir: PROJECT_DIR,
        env: {},
        loadConfig: () => Promise.resolve(readingDatabaseUrl(twoTables)),
        engines: postgresEngines(connect),
        connect,
        answers: [PROJECT],
      },
      COMMANDS,
    );
    expect(result.code).toBe(1);
    const parsed = JSON.parse(result.stdout) as {
      error: { code: string; message: string };
      details: { removed: string[] };
    };
    expect(parsed.error.code).toBe("unexpected");
    expect(parsed.error.message).toBe(
      // The first table's run took facetdb.enqueue_keep (no trigger called it): not in this list.
      `cannot drop column is_scam of table orders because other objects depend on it. Already removed in this run, before this: public.listings. The run-wide removals "This removes" listed did not happen: ${USAGE}; ${SWEEP.replace(FUNCTIONS, ENQUEUE_LEFT)}.`,
    );
    expect(parsed.details).toEqual({ removed: ["public.listings"] });
  });

  it("refuses, before asking, sources whose tables ask for different names (exit 1)", async () => {
    await q(`insert into facetdb.projects (id, name) values ('orders-app', 'orders-app')`);
    await q(
      `update facetdb.table_owners set project_id = 'orders-app' where table_name = 'orders'`,
    );
    const result = await run(["uninstall", "--admin-url", ADMIN_URL], [], twoTables);
    expect(result.code).toBe(1);
    expect(result.prompts).toEqual([]);
    expect(result.stderr).toContain(
      `error: these sources ask for different names to be typed back (${PROJECT}, orders-app); nothing was changed`,
    );
    expect(result.stderr).toContain("run facetdb uninstall once per source with --source <name>");
  });
});

/**
 * The test's one PGlite under a second connection string that answers the look for the source's
 * mark (`MARK_SEEN`) with `answer`: seen (one database), not seen (two), or an error (it cannot be
 * asked). PGlite is one session, which the source's open transaction holds, so the look cannot
 * reach it here: the real-Postgres suite (uninstall-alias.db.test.ts) carries the proof that the
 * look sees the mark. Everything else goes to the one database. The client behind it opens only for
 * another statement, so a connection that only looked is not counted by a test that counts the
 * store's connections.
 */
function storeAnswering(
  connect: SqlConnect,
  storeUrl: string,
  answer: boolean | Error,
): SqlConnect {
  return (url, options) => {
    if (url !== storeUrl) {
      return connect(url, options);
    }
    let inner: SqlClient | undefined;
    const real = () => {
      inner ??= connect(url, options);
      return inner;
    };
    return {
      query: (text, params) =>
        text !== MARK_SEEN
          ? real().query(text, params)
          : answer instanceof Error
            ? Promise.reject(answer)
            : Promise.resolve([{ seen: answer }]),
      transaction: (work) => real().transaction(work),
      pipeline: (text, paramSets) => real().pipeline(text, paramSets),
      close: () => inner?.close() ?? Promise.resolve(),
    };
  };
}

describe("with the store in its own database", () => {
  const STORE_URL = "postgres://store-owner:s3cret-store-password@localhost:5432/facetdb";
  /** The one PGlite, its store string not seeing the source's mark: two databases. */
  const twoDatabases = (connect: SqlConnect = world.connect) =>
    storeAnswering(connect, STORE_URL, false);
  /** The source on its own variable, as the loader makes of `database: process.env.LISTINGS_URL`. */
  const ownVariable: ProjectConfig = {
    ...config,
    sources: config.sources.map((source) => ({ ...source, databaseEnv: "LISTINGS_URL" })),
  };

  function runWithStore(argv: readonly string[], answers?: readonly string[]) {
    return runInProcess(
      argv,
      {
        projectDir: PROJECT_DIR,
        env: { DATABASE_URL: STORE_URL },
        loadConfig: () => Promise.resolve(ownVariable),
        engines: postgresEngines(world.connect),
        connect: twoDatabases(),
        random: () => 0.5,
        ...(answers === undefined ? {} : { answers }),
      },
      COMMANDS,
    );
  }

  it("--purge prints the source's script and the store's under their headers, then purges the store after the source", async () => {
    await registerSourceWithLog();
    const dry = await runWithStore(["uninstall", "--purge", "--dry-run", "--admin-url", ADMIN_URL]);
    expect(dry.code, dry.stderr).toBe(0);
    const source = dry.stdout.indexOf(
      "-- source listings: localhost:5432/app\n-- facetdb uninstall --purge: listings (public.listings)\nbegin;\n",
    );
    const store = dry.stdout.indexOf("-- store: localhost:5432/facetdb\nbegin;\n");
    expect(source).toBe(0);
    expect(store).toBeGreaterThan(source);
    // The engine's script is the source's side alone; the log goes in the store's part.
    expect(dry.stdout.slice(source, store)).not.toContain("delete from facetdb.decisions");
    expect(dry.stdout.slice(store)).toContain("delete from facetdb.decisions");
    expect(dry.stdout).toContain(
      `This removes: ${REMOVES_TABLE}; the decision log of source listings (${LOG_SIZE});`,
    );
    expect(dry.stdout + dry.stderr).not.toContain("s3cret-store-password");
    expect(await q(`select count(*)::int as n from facetdb.decisions`)).toEqual([{ n: 2 }]);

    const real = await runWithStore(["uninstall", "--purge", "--admin-url", ADMIN_URL], [PROJECT]);
    expect(real.code, real.stderr).toBe(0);
    expect(real.stdout).toContain(
      `Removed ${REMOVES_TABLE}; the decision log of source listings (${LOG_SIZE});`,
    );
    expect(
      await q(`select count(*)::int as n from facetdb.decisions where source_id = $1`, [LOG_ID]),
    ).toEqual([{ n: 0 }]);
    expect(await q(`select count(*)::int as n from facetdb.question_set_versions`)).toEqual([
      { n: 0 },
    ]);
    expect(
      await q(
        "select column_name from information_schema.columns where table_schema = 'public' and table_name = 'listings' order by ordinal_position",
      ),
    ).toEqual([{ column_name: "id" }, { column_name: "title" }, { column_name: "description" }]);
  });

  it.each([
    [
      "the store unreachable",
      "unexpected",
      "connect ECONNREFUSED 10.0.0.5:5432",
      (): Promise<unknown> => Promise.reject(new Error("connect ECONNREFUSED 10.0.0.5:5432")),
    ],
    [
      "the store's guard refusing",
      "uninstall-refused",
      `the decision log of source "listings" is shared with the store source "listings" of project ${PROJECT}, which holds records and is live`,
      // A store source of the same id starts writing the log between the show and the run.
      async (): Promise<unknown> => {
        await q(
          `insert into facetdb.records (source_id, record_key, state, hash, status) values ($1, 'r1', '{}', 'h', 'pending')`,
          [LOG_ID],
        );
        return undefined;
      },
    ],
  ])(
    "--purge says both halves when the store's purge fails after the source's run: %s",
    async (_name, code, why, beforePurge) => {
      await registerSourceWithLog();
      // The second connection to the store is the run's purge (the first read the log to show it).
      let storeConnections = 0;
      const connect: SqlConnect = (url, options) => {
        const inner = world.connect(url, options);
        if (url !== STORE_URL) {
          return inner;
        }
        storeConnections += 1;
        if (storeConnections !== 2) {
          return inner;
        }
        return {
          ...inner,
          transaction: async (work) => {
            await beforePurge();
            return inner.transaction(work);
          },
        };
      };
      const result = await runInProcess(
        ["uninstall", "--purge", "--json", "--admin-url", ADMIN_URL],
        {
          projectDir: PROJECT_DIR,
          env: { DATABASE_URL: STORE_URL },
          loadConfig: () => Promise.resolve(ownVariable),
          engines: postgresEngines(connect),
          connect: twoDatabases(connect),
          random: () => 0.5,
          answers: [PROJECT],
        },
        COMMANDS,
      );
      expect(result.code).toBe(1);
      const parsed = JSON.parse(result.stdout) as {
        error: { code: string; message: string; fix: string };
        details: unknown;
      };
      expect(parsed.error.code).toBe(code);
      expect(parsed.error.message).toBe(
        `the FacetDB install on public.listings was removed; the decision log of source listings in the FacetDB store on localhost:5432/facetdb was not purged: ${why}.`,
      );
      expect(parsed.error.fix).toBe(
        "fix what the message says, then run facetdb uninstall --purge --source listings again: with the install gone, it purges the log alone",
      );
      expect(parsed.details).toEqual({ removed: ["public.listings"], notPurged: ["listings"] });
      // Both halves as said: the source's side gone, the log still in the store.
      expect(
        await q(
          "select column_name from information_schema.columns where table_schema = 'public' and table_name = 'listings' and column_name = 'is_scam'",
        ),
      ).toEqual([]);
      expect(
        await q(`select count(*)::int as n from facetdb.decisions where source_id = $1`, [LOG_ID]),
      ).toEqual([{ n: 2 }]);
    },
  );

  it("names every table and function of a store left in the source's database, alike on a dry run, in --json and in the run", async () => {
    // The store migrate made in this database, from when DATABASE_URL named it; nothing uses it.
    const other = `a FacetDB store other than the one DATABASE_URL names left them here, and ${NOTHING_LEFT} in them`;
    const tables = `the FacetDB store tables (${other}): ${STORE_TABLES.slice(0, -1).join(", ")} and ${STORE_TABLES.at(-1)}`;
    const register = `the project register facetdb.projects (${NOTHING_LEFT})`;
    const removes = `${REMOVES_TABLE}; ${USAGE}; ${FUNCTIONS}; ${SHARED_FUNCTION}; ${QUEUE}; ${tables}; ${register}`;
    const log =
      "the decision log tables facetdb.decisions (0 rows) and facetdb.question_set_versions (0 rows), because uninstall deletes a decision log only in the store DATABASE_URL names, and these are another FacetDB store's (if no FacetDB store uses this database any more, drop them by hand: drop table facetdb.decisions, facetdb.question_set_versions)";
    const keeps = `the decision log of source listings in the FacetDB store (only --purge deletes a log); ${log}; ${WORKER}`;
    const tablesHere = async () =>
      (
        await q("select tablename from pg_tables where schemaname = 'facetdb' order by tablename")
      ).map((row) => String(row["tablename"]));
    const before = await tablesHere();

    const dry = await runWithStore(["uninstall", "--dry-run", "--admin-url", ADMIN_URL]);
    expect(dry.code, dry.stderr).toBe(0);
    expect(dry.stdout).toContain(`This removes: ${removes}.\nThis keeps: ${keeps}.\n`);
    expect(dry.stdout).toContain("Dry run: nothing was changed.");
    expect(await tablesHere()).toEqual(before);

    const json = await runWithStore(["uninstall", "--dry-run", "--json", "--admin-url", ADMIN_URL]);
    const parsed = JSON.parse(json.stdout) as { removes: string[]; keeps: string[] };
    expect(parsed.removes.join("; ")).toBe(removes);
    expect(parsed.keeps.join("; ")).toBe(keeps);
    for (const name of [...STORE_TABLES, RESERVE_USAGE, "facetdb.projects"]) {
      expect(parsed.removes.join("; "), name).toContain(name);
    }
    expect(await tablesHere()).toEqual(before);

    const real = await runWithStore(["uninstall", "--admin-url", ADMIN_URL], [PROJECT]);
    expect(real.code, real.stderr).toBe(0);
    expect(real.stdout).toContain(`This removes: ${removes}.\nThis keeps: ${keeps}.\n`);
    expect(real.stdout).toContain(`Removed ${removes}.\n`);
    expect(await tablesHere()).toEqual(["decisions", "question_set_versions"]);
  });

  it("asks the two databases who they are: one database under two strings is the shared store, planned and worded as such", async () => {
    // The source's string and DATABASE_URL differ as written, yet reach the one PGlite, and the
    // store's side sees the source's mark: localhost against 127.0.0.1, a pooler's host against the
    // direct one (uninstall-alias.db.test.ts shows the mark seen on a real Postgres).
    await registerSourceWithLog();
    const alias = (argv: readonly string[], answers?: readonly string[]) =>
      runInProcess(
        argv,
        {
          projectDir: PROJECT_DIR,
          env: { DATABASE_URL: STORE_URL },
          loadConfig: () => Promise.resolve(ownVariable),
          engines: postgresEngines(world.connect),
          connect: storeAnswering(world.connect, STORE_URL, true),
          random: () => 0.5,
          ...(answers === undefined ? {} : { answers }),
        },
        COMMANDS,
      );
    const kept = await alias(["uninstall", "--dry-run", "--admin-url", ADMIN_URL]);
    expect(kept.code, kept.stderr).toBe(0);
    // The shared store's one script and words: no store part, no word of another store.
    expect(kept.stdout).not.toContain("-- store:");
    expect(kept.stdout).not.toContain("-- source listings:");
    expect(kept.stdout).not.toContain("other than the one DATABASE_URL names");
    expect(kept.stdout).not.toContain("drop them by hand");
    expect(kept.stdout).toContain(
      `This keeps: the decision log of source listings (${LOG_SIZE}): run \`${LATER}\` later to delete it; the FacetDB store tables and functions, because the FacetDB store still registers a source, a credential or an API key; ${WORKER}.\n`,
    );

    // With --purge, nothing using it, the sweep: the shared store's words, the log purged in it.
    const purge = await alias(["uninstall", "--purge", "--admin-url", ADMIN_URL], [PROJECT]);
    expect(purge.code, purge.stderr).toBe(0);
    expect(purge.stdout).not.toContain("-- store:");
    expect(purge.stdout).not.toContain("other than the one DATABASE_URL names");
    expect(purge.stdout).toContain(
      `This removes: ${REMOVES_TABLE}; the decision log of source listings (${LOG_SIZE}); ${USAGE}; ${SWEEP}; ${LOG_TABLES_GONE}; the facetdb schema, now empty.\n`,
    );
    expect(await schemaExists()).toBe(false);
  });

  it.each([
    [
      "answers with an error",
      Object.assign(new Error("canceling statement due to statement timeout"), {
        code: "57014",
      }),
      "localhost:5432/facetdb could not be asked (canceling statement due to statement timeout)",
    ],
    [
      "cannot be reached",
      Object.assign(new Error("connect ECONNREFUSED 10.0.0.5:5432"), { code: "ECONNREFUSED" }),
      "localhost:5432/facetdb could not be asked (it could not be reached)",
    ],
  ])(
    "refuses, changing nothing, when the store's database %s and the source's holds a store's tables",
    async (_name, error, why) => {
      const before = await q("select tablename from pg_tables where schemaname = 'facetdb'");
      const result = await runInProcess(
        ["uninstall", "--json", "--admin-url", ADMIN_URL],
        {
          projectDir: PROJECT_DIR,
          env: { DATABASE_URL: STORE_URL },
          loadConfig: () => Promise.resolve(ownVariable),
          engines: postgresEngines(world.connect),
          connect: storeAnswering(world.connect, STORE_URL, error),
          random: () => 0.5,
          answers: [PROJECT],
        },
        COMMANDS,
      );
      expect(result.code).toBe(1);
      expect(result.prompts).toEqual([]);
      const parsed = JSON.parse(result.stdout) as {
        error: { code: string; message: string; fix: string };
      };
      expect(parsed.error).toMatchObject({
        code: "store-unknown",
        message: `localhost:5432/app holds tables of a FacetDB store, and FacetDB could not ask whether it is the store DATABASE_URL names (localhost:5432/facetdb) under another address or another store: ${why}; nothing was changed`,
        fix: `check that DATABASE_URL reaches the FacetDB store, then run facetdb uninstall again; if the store moved and these are its leftovers in localhost:5432/app, drop its bookkeeping by hand first: drop table ${STORE_TABLES.join(", ")}; drop function ${RESERVE_USAGE} (its decision log tables are yours to judge)`,
      });
      // A failure message never tells anyone to drop a decision log: this may be the live store.
      expect(parsed.error.fix).not.toContain("facetdb.decisions");
      expect(parsed.error.fix).not.toContain("facetdb.question_set_versions");
      expect(await q("select tablename from pg_tables where schemaname = 'facetdb'")).toEqual(
        before,
      );
    },
  );

  it("without --purge keeps the log in the store, and says so", async () => {
    await registerSourceWithLog();
    const dry = await runWithStore(["uninstall", "--dry-run", "--admin-url", ADMIN_URL]);
    expect(dry.code, dry.stderr).toBe(0);
    expect(dry.stdout).not.toContain("-- store:");
    expect(dry.stdout).toContain(
      "This keeps: the decision log of source listings in the FacetDB store (only --purge deletes a log);",
    );
  });
});

describe("what is left in place on purpose", () => {
  it("prints the connector's note and keeps Removed FacetDB from standing alone", async () => {
    const sideConfig: ProjectConfig = facetdb({
      model: "jev-1.14.0",
      sources: [
        {
          name: "gadgets",
          database: WORKER_URL,
          table: "gadgets",
          storage: "side-table",
          read: ["title"],
          questions: { is_scam: noul("Is this gadget a scam?") },
        },
      ],
    });
    await q("create table public.gadgets (id text primary key, title text not null)");
    const runSide = (argv: readonly string[], answers?: readonly string[]) =>
      runInProcess(
        argv,
        {
          projectDir: PROJECT_DIR,
          env: {},
          loadConfig: () => Promise.resolve(readingDatabaseUrl(sideConfig)),
          engines: postgresEngines(world.connect),
          connect: world.connect,
          // A side-table install times its lock on the table with the command's clock.
          clock: new FakeClock(0),
          ...(answers === undefined ? {} : { answers }),
        },
        COMMANDS,
      );
    expect((await runSide(["migrate", "--yes", "--admin-url", ADMIN_URL])).code).toBe(0);
    // Its mark names a table that is not installed (an install lost by hand).
    await q(`comment on table facetdb.gadgets_answers is 'facetdb side table of "b"."gadgets"'`);
    const result = await runSide(
      ["uninstall", "--source", "gadgets", "--admin-url", ADMIN_URL],
      [PROJECT],
    );
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain(
      `note: left in place: "facetdb"."gadgets_answers" is FacetDB's side table, but its mark names another table (b.gadgets)`,
    );
    expect(result.stdout).toContain("facetdb.gadgets_answers, left in place (see the note above)");
    expect(result.stdout).not.toContain("Removed FacetDB from public.gadgets.");
  });
});

/**
 * On every engine the words name the table as the engine does and the objects as its plan does,
 * with core's fake engine standing in for a schema-less database (SQLite's names, nothing kept) and
 * a schema-bearing one (SQL Server's dbo, its Change Tracking turned off), and MongoDB's role and
 * user.
 */
describe("the words of an engine that is not Postgres", () => {
  const STORE_URL = "postgres://store-owner:s3cret-store-password@localhost:5432/facetdb";

  /** A plan as the engine's uninstall makes it: no statement of the store's, since it is elsewhere. */
  function uninstallPlan(
    removes: readonly EngineObject[],
    keeps: readonly KeptObject[],
  ): (target: EngineTarget) => PlanResult {
    return (target) => ({
      ok: true,
      plan: {
        statements: [
          { database: "source", purpose: "columns", text: `alter table ${target.table} drop x` },
        ],
        transactional: true,
        removes,
        keeps,
        notes: [],
        confirm: { kind: "project", name: target.project.name },
      },
    });
  }

  /** `uninstall` on one engine, the source on its own variable and the store in its own Postgres. */
  function runOn(
    engine: FakeEngine,
    key: string,
    url: string,
    argv: readonly string[],
    answers?: readonly string[],
  ) {
    const onEngine: ProjectConfig = {
      ...config,
      sources: config.sources.map((source) => ({
        ...source,
        database: url,
        databaseEnv: "LISTINGS_URL",
      })),
    };
    return runInProcess(
      [...argv, "--admin-url", url],
      {
        projectDir: PROJECT_DIR,
        env: { DATABASE_URL: STORE_URL },
        loadConfig: () => Promise.resolve(onEngine),
        engines: [
          ...postgresEngines(world.connect),
          lazyEngine(key, () => Promise.resolve(engine)),
        ],
        connect: world.connect,
        ...(answers === undefined ? {} : { answers }),
      },
      COMMANDS,
    );
  }

  it("a schema-less engine: the bare table, its own queue and marks, and no kept line when nothing stays", async () => {
    const own = (kind: EngineObject["kind"], name: string): EngineObject => ({
      kind,
      name,
      of: "listings",
      scope: "source",
    });
    const sqlite = new FakeEngine({
      name: "sqlite",
      schemes: ["sqlite", "file"],
      plans: {
        uninstall: uninstallPlan(
          [
            own("column", "is_scam"),
            own("trigger", "facetdb_listings_ins"),
            own("jobs-table", "facetdb_jobs"),
            { kind: "jobs-table", name: "facetdb_jobs", scope: "run" },
            { kind: "marker", name: "facetdb_table_owners", scope: "run" },
          ],
          [],
        ),
      },
    });
    const url = "sqlite:///work/listings-market/app.db";
    const result = await runOn(sqlite, "sqlite", url, ["uninstall", "--purge"], [PROJECT]);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("-- facetdb uninstall --purge: listings (listings)\n");
    expect(result.stdout).toContain(
      "This removes: from listings: 1 FacetDB column (is_scam), the trigger facetdb_listings_ins and its queued jobs; the decision log of source listings (0 decisions, 0 question-set versions); the jobs table and the table-ownership marks (facetdb_jobs, facetdb_table_owners).\n",
    );
    expect(result.stdout).not.toContain("This keeps");
    expect(result.stdout).toMatch(/\nRemoved FacetDB from listings\.\n$/);
    expect(result.stdout).not.toContain("kept: .");
    // Without --purge the store keeps the log: that is said, and it is all that stays.
    const kept = await runOn(sqlite, "sqlite", url, ["uninstall"], [PROJECT]);
    expect(kept.code, kept.stderr).toBe(0);
    expect(kept.stdout).toContain(
      "This keeps: the decision log of source listings in the FacetDB store (only --purge deletes a log).\n",
    );
    for (const words of [result.stdout, kept.stdout]) {
      expect(words).not.toContain("public.");
      expect(words).not.toContain("facetdb.jobs");
      expect(words).not.toContain("facetdb.table_owners");
    }
  });

  it("a schema-bearing engine: dbo.listings, its Change Tracking turned off, and only its login staying", async () => {
    const own = (kind: EngineObject["kind"], name: string): EngineObject => ({
      kind,
      name,
      of: "dbo.listings",
      scope: "source",
    });
    const mssql = new FakeEngine({
      name: "mssql",
      schemes: ["mssql", "sqlserver"],
      label: (target) => `${target.schema ?? "dbo"}.${target.table}`,
      plans: {
        uninstall: uninstallPlan(
          [
            own("column", "is_scam"),
            { ...own("change-tracking", "dbo.listings"), reason: "FacetDB's install turned it on" },
            own("jobs-table", "dbo.facetdb_jobs"),
            own("marker", "dbo.facetdb_table_owners"),
            own("grant", "facetdb_worker"),
            { kind: "jobs-table", name: "dbo.facetdb_jobs", scope: "run" },
            { kind: "marker", name: "dbo.facetdb_table_owners", scope: "run", reason: "now empty" },
          ],
          [
            {
              kind: "login",
              name: "facetdb_worker",
              scope: "run",
              reason: "uninstall never drops it: every project on the server may share it",
            },
          ],
        ),
      },
    });
    const url = "mssql://facetdb_worker:s3cret-worker@127.0.0.1:1433/shop";
    const result = await runOn(mssql, "mssql", url, ["uninstall", "--purge"], [PROJECT]);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("-- facetdb uninstall --purge: listings (dbo.listings)\n");
    expect(result.stdout).toContain(
      "This removes: from dbo.listings: 1 FacetDB column (is_scam), its Change Tracking (turned off: FacetDB's install turned it on), its queued jobs, its table-ownership mark and the facetdb_worker login's rights on it; the decision log of source listings (0 decisions, 0 question-set versions); the jobs table and the table-ownership marks (dbo.facetdb_jobs, dbo.facetdb_table_owners).\n",
    );
    expect(result.stdout).toContain(
      "This keeps: the facetdb_worker login (uninstall never drops it: every project on the server may share it).\n",
    );
    expect(result.stdout).toContain(
      "Removed FacetDB from dbo.listings; only the facetdb_worker login (uninstall never drops it: every project on the server may share it) stays.\n",
    );
    expect(result.stdout).not.toContain("public.");
    const json = await runOn(mssql, "mssql", url, ["uninstall", "--dry-run", "--json"]);
    expect((JSON.parse(json.stdout) as { sources: { table: string }[] }).sources).toMatchObject([
      { table: "dbo.listings" },
    ]);
  });

  /** A plan as the MongoDB engine's uninstall makes one, with the store elsewhere. */
  const mongoPlan = () =>
    uninstallPlan(
      [{ kind: "field", name: "facetdb", of: "app.listings", scope: "source" }],
      [
        {
          kind: "login",
          name: "facetdb_worker",
          scope: "run",
          noun: "user",
          reason: "uninstall never drops it",
        },
      ],
    );
  const MONGO_URL = "mongodb://facetdb_worker:s3cret-worker@127.0.0.1:27017/app";
  /** Where the source's resume rows are, by the keys the MongoDB and SQL Server connectors write. */
  const at = { project: { id: PROJECT, name: PROJECT }, source: "listings" };
  const storeRuns = async () =>
    (await q(`select run from facetdb.cursors`)).map((row) => String(row["run"])).sort();

  it.each([
    ["the MongoDB stream's resume token", () => tokenRun(at)],
    ["the Change Tracking version", () => versionRun(at)],
  ])(
    "a plain uninstall deletes %s from the store, through the store door, and says so",
    async (_, run) => {
      await q(
        `insert into facetdb.cursors (run, cursor, done) values ($1, 'k', false), ($2, 'k', false)`,
        [run(), `mongo:${PROJECT}:items`],
      );
      const mongodb = new FakeEngine({
        name: "mongodb",
        schemes: ["mongodb", "mongodb+srv"],
        plans: { uninstall: mongoPlan() },
      });
      const dry = await runOn(mongodb, "mongodb", MONGO_URL, ["uninstall", "--dry-run"]);
      expect(dry.code, dry.stderr).toBe(0);
      expect(dry.stdout).toContain(
        `-- store: localhost:5432/facetdb\nbegin;\n\nselect set_config('facetdb.resume_source', '${PROJECT}:listings', true);\n\ndo $$`,
      );
      expect(dry.stdout).not.toContain("delete from facetdb.decisions");
      expect(dry.stdout).toContain(
        "This removes: from app.listings: 1 FacetDB field (facetdb); the resume rows of source listings in facetdb.cursors (1 row).\n",
      );
      expect(await storeRuns()).toHaveLength(2);

      const real = await runOn(mongodb, "mongodb", MONGO_URL, ["uninstall"], [PROJECT]);
      expect(real.code, real.stderr).toBe(0);
      expect(real.stdout).toContain(
        "Removed from app.listings: 1 FacetDB field (facetdb); the resume rows of source listings in facetdb.cursors (1 row).\n",
      );
      expect(await storeRuns()).toEqual([`mongo:${PROJECT}:items`]);
      // With nothing of the source's left in the store, the next one has no store part at all.
      const again = await runOn(mongodb, "mongodb", MONGO_URL, ["uninstall", "--dry-run"]);
      expect(again.stdout).not.toContain("-- store:");
    },
  );

  it("a plain uninstall whose store part fails says the rows stay, and the statement that deletes them", async () => {
    await q(`insert into facetdb.cursors (run, cursor, done) values ($1, 'k', false)`, [
      tokenRun(at),
    ]);
    const mongodb = new FakeEngine({
      name: "mongodb",
      schemes: ["mongodb", "mongodb+srv"],
      plans: { uninstall: mongoPlan() },
    });
    // The second connection to the store is the run's (the first read the rows to show them).
    let storeConnections = 0;
    const connect: SqlConnect = (url, options) => {
      const inner = world.connect(url, options);
      storeConnections += url === STORE_URL ? 1 : 0;
      return url === STORE_URL && storeConnections === 2
        ? {
            ...inner,
            transaction: () => Promise.reject(new Error("connect ECONNREFUSED 10.0.0.5:5432")),
          }
        : inner;
    };
    const onMongo: ProjectConfig = {
      ...config,
      sources: config.sources.map((source) => ({
        ...source,
        database: MONGO_URL,
        databaseEnv: "LISTINGS_URL",
      })),
    };
    const result = await runInProcess(
      ["uninstall", "--json", "--admin-url", MONGO_URL],
      {
        projectDir: PROJECT_DIR,
        env: { DATABASE_URL: STORE_URL },
        loadConfig: () => Promise.resolve(onMongo),
        engines: [
          ...postgresEngines(connect),
          lazyEngine("mongodb", () => Promise.resolve(mongodb)),
        ],
        connect,
        answers: [PROJECT],
      },
      COMMANDS,
    );
    expect(result.code).toBe(1);
    const parsed = JSON.parse(result.stdout) as {
      error: { message: string; fix: string };
      details: unknown;
    };
    expect(parsed.error.message).toBe(
      "the FacetDB install on listings was removed; the resume rows of source listings in the FacetDB store on localhost:5432/facetdb were not deleted: connect ECONNREFUSED 10.0.0.5:5432.",
    );
    expect(parsed.error.fix).toBe(
      `fix what the message says, then delete them in the store: delete from facetdb.cursors where run in ('mongo:${PROJECT}:listings');`,
    );
    expect(parsed.details).toEqual({ removed: ["listings"], resumeRowsLeft: ["listings"] });
    expect(await storeRuns()).toEqual([`mongo:${PROJECT}:listings`]);
  });

  it("refuses an uninstall with the store elsewhere and no DATABASE_URL, before anything connects: the store holds the source's resume rows", async () => {
    const noConnection: SqlConnect = (url) => {
      throw new Error(`a connection was opened to ${url}`);
    };
    const mongodb = new FakeEngine({
      name: "mongodb",
      schemes: ["mongodb", "mongodb+srv"],
      plans: { uninstall: mongoPlan() },
    });
    const onMongo: ProjectConfig = {
      ...config,
      sources: config.sources.map((source) => ({
        ...source,
        database: MONGO_URL,
        databaseEnv: "LISTINGS_URL",
      })),
    };
    const uninstall = (flags: readonly string[]) =>
      runInProcess(
        ["uninstall", ...flags, "--admin-url", MONGO_URL],
        {
          projectDir: PROJECT_DIR,
          env: {},
          loadConfig: () => Promise.resolve(onMongo),
          engines: [
            ...postgresEngines(noConnection),
            lazyEngine("mongodb", () => Promise.resolve(mongodb)),
          ],
          connect: noConnection,
        },
        COMMANDS,
      );
    const fix =
      "fix: set DATABASE_URL to the connection string of the FacetDB store's database; if that database is gone, point it at any Postgres where FacetDB may create its store. Nothing of the source is touched until you type the name back\n";
    const plain = await uninstall(["--dry-run"]);
    expect(plain.code).toBe(1);
    expect(plain.stderr).toContain(
      "error: DATABASE_URL is not set, and the FacetDB store, in another database than the source's, holds the resume rows of source listings (where a backfill or a change stream picks up again): uninstall needs DATABASE_URL to remove them; nothing was changed\n",
    );
    expect(plain.stderr).toContain(fix);
    expect(plain.stdout).toBe("");
    const purge = await uninstall(["--purge"]);
    expect(purge.code).toBe(1);
    expect(purge.stderr).toContain(
      "error: DATABASE_URL is not set, and the FacetDB store, in another database than the source's, holds the resume rows and the decision log of source listings: uninstall needs DATABASE_URL to remove them; nothing was changed\n",
    );
    expect(purge.stderr).toContain(fix);
    expect(purge.prompts).toEqual([]);
  });

  it("MongoDB: the collection, its role and its user", async () => {
    const mongodb = new FakeEngine({
      name: "mongodb",
      schemes: ["mongodb", "mongodb+srv"],
      plans: {
        uninstall: uninstallPlan(
          [
            { kind: "field", name: "facetdb", of: "app.listings", scope: "source" },
            { kind: "jobs-table", name: "facetdb_jobs", of: "app.listings", scope: "source" },
            {
              kind: "login",
              name: "facetdb_worker_listings",
              of: "app.listings",
              scope: "source",
              noun: "role",
            },
          ],
          [
            {
              kind: "login",
              name: "facetdb_worker",
              scope: "run",
              noun: "user",
              reason: "uninstall never drops it",
            },
          ],
        ),
      },
    });
    const url = "mongodb://facetdb_worker:s3cret-worker@127.0.0.1:27017/app";
    const result = await runOn(mongodb, "mongodb", url, ["uninstall", "--purge"], [PROJECT]);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("-- facetdb uninstall --purge: listings (listings)\n");
    expect(result.stdout).toContain(
      "This removes: from app.listings: 1 FacetDB field (facetdb), the role facetdb_worker_listings and its queued jobs;",
    );
    expect(result.stdout).toContain(
      "Removed FacetDB from listings; only the facetdb_worker user (uninstall never drops it) stays.\n",
    );
    expect(result.stdout).not.toContain("login");
  });
});

/**
 * The engine is resolved from the source's connection string before the admin one is asked, so an
 * unknown scheme is refused with nobody typing a credential, and the admin string must be of the
 * source's kind.
 */
describe("before the admin connection string", () => {
  const noConnection: SqlConnect = (url) => {
    throw new Error(`a connection was opened to ${url}`);
  };

  it("refuses a foo:// source before asking for the admin connection string", async () => {
    const foo: ProjectConfig = {
      ...config,
      sources: config.sources.map((source) => ({
        ...source,
        database: "foo://worker:s3cret-foo@db.example.com/app",
        databaseEnv: "LISTINGS_URL",
      })),
    };
    const result = await runInProcess(
      ["uninstall"],
      {
        projectDir: PROJECT_DIR,
        env: {},
        loadConfig: () => Promise.resolve(foo),
        engines: postgresEngines(noConnection),
        connect: noConnection,
      },
      COMMANDS,
    );
    expect(result.code).toBe(1);
    expect(result.prompts).toEqual([]);
    expect(result.stderr).toContain(
      "error: the connection string names no database FacetDB connects to (its scheme is foo:)",
    );
    expect(result.stdout + result.stderr).not.toContain("s3cret-foo");
  });

  it("refuses an admin connection string of another kind than the source's, before any plan", async () => {
    const result = await run(
      ["uninstall", "--dry-run", "--admin-url", "sqlite:///tmp/app.db"],
      undefined,
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      `error: the admin connection string is SQLite's (sqlite:), and the source "listings" reads Postgres's (postgres:) from DATABASE_URL`,
    );
    expect(result.stdout).not.toContain("drop column");
  });
});
