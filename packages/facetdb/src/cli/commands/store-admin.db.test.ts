import { randomBytes } from "node:crypto";
import type { Clock, EngineTarget, PlanResult } from "@facetdb/core";
import { FakeClock, FakeDatabase, FakeEngine } from "@facetdb/core/testing";
import { createFakeProvider } from "@facetdb/model";
import {
  connectPostgres,
  createStore,
  expectedStorePrivileges,
  listStorePrivileges,
  type SqlClient,
  type SqlConnect,
} from "@facetdb/postgres";
import { createScratchDatabase, type ScratchDatabase, serverUrl } from "@facetdb/postgres/testing";
import { afterAll, describe, expect, it } from "vitest";
import { facetdb, noul, type ProjectConfig } from "../../config/index.ts";
import { lazyEngine } from "../engines.ts";
import { type CapturedRun, databaseLabel, runInProcess } from "../program.ts";
import { openStore } from "../store-door.ts";
import { sourceIdOf, TEST_SECRET } from "../testing.ts";
import { COMMANDS } from "./index.ts";

/**
 * On a real Postgres, with the logins a store of its own has: the store's owner (its admin, which
 * owns the scratch database and is no superuser) and the login DATABASE_URL names, made with no
 * right to create anything. `facetdb migrate --store-admin-url` installs the store as the owner and
 * leaves DATABASE_URL's login exactly what the worker uses, read back from the catalog; the worker
 * then runs a pass as that login; a later store migration stops every command that opens the store
 * in words, and migrate without the flag too, until migrate with it brings the store up; a store
 * installed the old way (DATABASE_URL's login owning it) is handed over; uninstall --purge runs the
 * store's part as the owner, the source's as its own admin. The owner's password, planted with a
 * quote, a `%` and an `@`, is found in no output and no error. Each world removes everything it
 * made, its databases and its logins.
 */

const PROJECT_DIR = "/work/acme-store";
const PROJECT = "acme-store";
const LOG_ID = sourceIdOf(PROJECT, "listings");
/** The owner's password: what must never show, with characters a connection string encodes. */
const ADMIN_PASSWORD = `Own'r%PLANTED@${randomBytes(4).toString("hex")}"pw`;
const LOGIN_PASSWORD = "store-login-password-for-tests";
/** A reviewer account's password, typed at `facetdb users add`'s hidden prompts. */
const USER_PASSWORD = "reviewer-password-for-tests";
const SOURCE_ADMIN = "mysql://root:source-admin-password@localhost:3306/app";
const SOURCE_URL = "mysql://facetdb_worker:worker-password@localhost:3306/app";

const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`;
const quoteLiteral = (text: string) => `'${text.replaceAll("'", "''")}'`;

/** A connection string to `database` on the test server as `user`, its password percent-encoded. */
function urlOf(database: string, user: string, password: string): string {
  const server = new URL(serverUrl());
  return `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${server.host}/${database}`;
}

const madeScratches: ScratchDatabase[] = [];
const madeRoles: string[] = [];
const clients: SqlClient[] = [];

afterAll(async () => {
  for (const client of clients) {
    await client.close();
  }
  const [first] = madeScratches;
  for (const scratch of madeScratches) {
    await scratch.drop();
  }
  // Each login of this file, once the databases holding what they owned and were granted are gone.
  for (const role of madeRoles) {
    await first?.admin(`drop role if exists ${quoteIdent(role)}`);
  }
});

type World = {
  readonly scratch: ScratchDatabase;
  /** The store's owner. */
  readonly owner: string;
  /** DATABASE_URL's login. */
  readonly login: string;
  /** The owner's connection string: the store admin's. */
  readonly adminUrl: string;
  /** DATABASE_URL. */
  readonly storeUrl: string;
  /** The server's own superuser on the scratch database, for reading the catalog. */
  readonly superuser: SqlClient;
};

/**
 * A scratch database owned by a login of its own (no superuser) and a login for DATABASE_URL with no
 * right to create; `ownerCreatesLogin` has the owner make that login (it holds the admin option on
 * it, as the login that creates a worker's does), else the server's superuser makes it.
 */
async function world(options: { readonly ownerCreatesLogin?: boolean } = {}): Promise<World> {
  const scratch = await createScratchDatabase();
  madeScratches.push(scratch);
  const owner = `facetdb_so${scratch.roleSuffix}`;
  const login = `facetdb_sl${scratch.roleSuffix}`;
  madeRoles.push(login, owner);
  await scratch.admin(
    `create role ${quoteIdent(owner)} login ${options.ownerCreatesLogin === true ? "createrole " : ""}password ${quoteLiteral(ADMIN_PASSWORD)}`,
  );
  await scratch.admin(`alter database ${quoteIdent(scratch.name)} owner to ${quoteIdent(owner)}`);
  const adminUrl = urlOf(scratch.name, owner, ADMIN_PASSWORD);
  if (options.ownerCreatesLogin === true) {
    const asOwner = connectPostgres(adminUrl, { max: 1 });
    try {
      await asOwner.query(
        `create role ${quoteIdent(login)} login password ${quoteLiteral(LOGIN_PASSWORD)}`,
      );
    } finally {
      await asOwner.close();
    }
  } else {
    await scratch.admin(
      `create role ${quoteIdent(login)} login password ${quoteLiteral(LOGIN_PASSWORD)}`,
    );
  }
  const superuser = connectPostgres(scratch.url, { max: 1 });
  clients.push(superuser);
  return {
    scratch,
    owner,
    login,
    adminUrl,
    storeUrl: urlOf(scratch.name, login, LOGIN_PASSWORD),
    superuser,
  };
}

const clock = new FakeClock(Date.parse("2026-11-20T10:00:00Z"));

/** The process's clock, as main.ts's: doctor bounds each step with waits that must pass. */
const processClock: Clock = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    }),
};

/** A table source on a fake engine, so the source's database is not the store's. */
const TABLE_CONFIG: ProjectConfig = facetdb({
  model: "jev-1.14.0",
  sources: [
    {
      name: "listings",
      database: SOURCE_URL,
      table: "listings",
      read: ["body"],
      questions: { scam: noul("Is this listing likely a scam?") },
    },
  ],
});

/** An API source alone: migrate is the store's step alone. */
const API_CONFIG: ProjectConfig = facetdb({
  model: "jev-1.14.0",
  sources: [{ name: "inbox", read: ["body"], questions: { spam: noul("Is it spam?") } }],
});

type Runner = {
  readonly engine: FakeEngine;
  readonly database: FakeDatabase;
  /** Every connection string the store's driver was asked to open. */
  readonly reached: string[];
  run(argv: readonly string[], answers?: readonly string[]): Promise<CapturedRun>;
};

function runner(w: World, config: ProjectConfig): Runner {
  const database = new FakeDatabase({ fields: ["body"], clock });
  const plan = (target: EngineTarget, text: string, removes: boolean): PlanResult => ({
    ok: true,
    plan: {
      statements: [{ database: "source", purpose: "columns", text }],
      transactional: true,
      removes: removes ? [{ kind: "column", name: "scam", of: target.table, scope: "source" }] : [],
      keeps: [],
      notes: [],
      ...(removes ? { confirm: { kind: "project" as const, name: target.project.name } } : {}),
    },
  });
  const engine = new FakeEngine({
    name: "mysql",
    schemes: ["mysql", "mariadb"],
    database,
    plans: {
      install: (target) => plan(target, `alter table ${target.table} add scam`, false),
      uninstall: (target) => plan(target, `alter table ${target.table} drop scam`, true),
    },
  });
  const reached: string[] = [];
  const connect: SqlConnect = (url, options) => {
    reached.push(url);
    return connectPostgres(url, options);
  };
  return {
    engine,
    database,
    reached,
    run: (argv, answers = []) =>
      runInProcess(
        argv,
        {
          projectDir: PROJECT_DIR,
          env: {
            DATABASE_URL: w.storeUrl,
            FACETDB_SECRET: TEST_SECRET,
            TYPESAFE_API_KEY: "ts-test-key",
          },
          loadConfig: () => Promise.resolve(config),
          engines: [lazyEngine("mysql", () => Promise.resolve(engine))],
          connect,
          // The store as main.ts opens it: through the one door every command's store passes.
          store: (options) =>
            openStore(
              () =>
                createStore({
                  url: w.storeUrl,
                  pgHost: undefined,
                  secret: TEST_SECRET,
                  clock,
                  connect: options?.connect ?? connect,
                }),
              databaseLabel(w.storeUrl),
            ),
          provider: () => createFakeProvider({ defaults: { noul: 0.6 } }),
          clock: argv[0] === "doctor" ? processClock : clock,
          random: Math.random,
          osUser: () => "alex",
          webhookFetch: () => Promise.reject(new Error("no webhook is queued in this test")),
          stopSignal: () => new AbortController().signal,
          answers,
        },
        COMMANDS,
      ),
  };
}

/** Every form the owner's password and string could take in words. */
function plantedIn(w: World, result: CapturedRun): readonly string[] {
  const words = `${result.stdout}\n${result.stderr}`;
  return [
    ADMIN_PASSWORD,
    encodeURIComponent(ADMIN_PASSWORD),
    w.adminUrl,
    JSON.stringify(ADMIN_PASSWORD).slice(1, -1),
    "PLANTED",
  ].filter((form) => words.includes(form));
}

/** What the login may do in the store beyond the grants, from the catalog. */
async function rightsOf(w: World): Promise<unknown> {
  const [row] = await w.superuser.query(
    `select pg_catalog.has_database_privilege($1, pg_catalog.current_database(), 'CREATE') as on_database,
            pg_catalog.has_schema_privilege($1, 'facetdb', 'CREATE') as on_schema,
            (select count(*)::int from pg_catalog.pg_class c
              where c.relnamespace = 'facetdb'::regnamespace
                and pg_catalog.pg_has_role($1, c.relowner, 'MEMBER')) as owned,
            (select pg_catalog.pg_get_userbyid(n.nspowner)::text from pg_catalog.pg_namespace n
              where n.nspname = 'facetdb') as schema_owner,
            (select pg_catalog.string_agg(distinct pg_catalog.pg_get_userbyid(c.relowner)::text, ',')
               from pg_catalog.pg_class c where c.relnamespace = 'facetdb'::regnamespace) as owners`,
    [w.login],
  );
  return row;
}

/**
 * The rights the worker's login holds in the store, written out: what the shared-store install
 * gives the worker (install/sql.ts), table for table. A table, column or sequence a later migration
 * adds and the grants miss fails `every relation of the store is granted` below; one granted here
 * and not written out fails this list.
 */
const WORKER_RIGHTS = [
  "column question_set_versions.answered_by: UPDATE",
  "column question_set_versions.held_by: UPDATE",
  "column question_set_versions.probe_at: UPDATE",
  "function reserve_usage: EXECUTE",
  "schema facetdb: USAGE",
  "sequence alert_history_id_seq: SELECT, USAGE",
  "sequence decisions_id_seq: SELECT, USAGE",
  "sequence runs_id_seq: SELECT, USAGE",
  "sequence webhook_outbox_id_seq: SELECT, USAGE",
  "table alert_history: DELETE, INSERT, SELECT, UPDATE",
  "table alerts: DELETE, INSERT, SELECT, UPDATE",
  "table api_keys: DELETE, INSERT, SELECT, UPDATE",
  "table credentials: DELETE, INSERT, SELECT, UPDATE",
  "table cursors: DELETE, INSERT, SELECT, UPDATE",
  "table decisions: INSERT, SELECT",
  "table heartbeats: DELETE, INSERT, SELECT, UPDATE",
  "table install: DELETE, INSERT, SELECT, UPDATE",
  "table jobs: DELETE, INSERT, SELECT, UPDATE",
  "table projects: DELETE, INSERT, SELECT, UPDATE",
  "table question_set_versions: INSERT, SELECT",
  "table question_sets_in_force: INSERT, SELECT, UPDATE",
  "table records: DELETE, INSERT, SELECT, UPDATE",
  "table reviews: DELETE, INSERT, SELECT, UPDATE",
  "table runs: DELETE, INSERT, SELECT, UPDATE",
  "table sources: DELETE, INSERT, SELECT, UPDATE",
  "table store_migrations: SELECT",
  "table usage: DELETE, INSERT, SELECT, UPDATE",
  "table usage_alerts: DELETE, INSERT, SELECT, UPDATE",
  "table usage_reservations: DELETE, INSERT, SELECT, UPDATE",
  "table users: SELECT",
  "table webhook_outbox: DELETE, INSERT, SELECT, UPDATE",
  "table worker_heartbeats: DELETE, INSERT, SELECT, UPDATE",
];

/** The relations of the store the login can use not at all: a table or sequence the grants missed. */
async function ungranted(w: World): Promise<unknown> {
  return w.superuser.query(
    `select c.relname from pg_catalog.pg_class c
      where c.relnamespace = 'facetdb'::regnamespace and c.relkind in ('r', 'p', 'S')
        and not (case c.relkind when 'S' then pg_catalog.has_sequence_privilege($1, c.oid, 'USAGE')
                 else pg_catalog.has_table_privilege($1, c.oid, 'SELECT') end)
      order by 1`,
    [w.login],
  );
}

/** The store's migration 12 undone, as a FacetDB before it left the store: a later version's to come. */
async function behindByOne(w: World): Promise<void> {
  await w.superuser.query("delete from facetdb.store_migrations where version = 12");
  await w.superuser.query(
    "alter table facetdb.question_set_versions drop column held_by, drop column probe_at",
  );
}

async function applied12(w: World): Promise<boolean> {
  const rows = await w.superuser.query("select 1 from facetdb.store_migrations where version = 12");
  return rows.length === 1;
}

describe("a store of its own, installed and run with --store-admin-url", () => {
  it("installs as the owner, leaves DATABASE_URL's login only what the worker uses, and the worker runs a whole pass", async () => {
    const w = await world();
    const cli = runner(w, TABLE_CONFIG);

    // The documented way: the flag alone, the string typed at a hidden prompt.
    const installed = await cli.run(
      ["migrate", "--yes", "--admin-url", SOURCE_ADMIN, "--store-admin-url"],
      [w.adminUrl],
    );
    expect(installed.code, installed.stderr).toBe(0);
    expect(installed.prompts).toEqual([
      "Store admin connection string (used for this run only, never stored): ",
    ]);
    const label = databaseLabel(w.storeUrl);
    expect(installed.stdout).toContain(`-- store: ${label}, as the --store-admin-url login`);
    expect(installed.stdout).toContain(
      "begin;\n\nset local search_path = pg_catalog, pg_temp;\n\n",
    );
    expect(installed.stdout).toContain(
      `note: after this step, DATABASE_URL's login (${w.login}) holds only the worker's rights in the store, and may create no table, schema, role or database (temporary tables aside)`,
    );
    expect(installed.stdout).toContain(
      `Migrated the FacetDB store on ${label} and left DATABASE_URL's login (${w.login}) only the worker's rights in the store.`,
    );
    expect(plantedIn(w, installed)).toEqual([]);

    // The catalog: the owner owns everything, the login may create nothing and owns nothing.
    expect(await rightsOf(w)).toEqual({
      on_database: false,
      on_schema: false,
      owned: 0,
      schema_owner: w.owner,
      owners: w.owner,
    });
    const held = await listStorePrivileges(w.superuser.query, w.login);
    expect(held).toEqual(WORKER_RIGHTS);
    expect(held).toEqual(expectedStorePrivileges());
    expect(await ungranted(w)).toEqual([]);
    expect(
      await w.superuser.query("select count(*)::int as n from facetdb.install where key = 'salt'"),
    ).toEqual([{ n: 1 }]);
    // Nothing of the source reached the store's driver, nothing of the store the source's engine.
    expect(cli.reached).not.toContain(SOURCE_ADMIN);
    expect(cli.engine.runs.map((run) => run.url)).toEqual([SOURCE_ADMIN]);

    // A second migrate changes nothing and says so.
    const again = await cli.run([
      "migrate",
      "--yes",
      "--admin-url",
      SOURCE_ADMIN,
      "--store-admin-url",
      w.adminUrl,
    ]);
    expect(again.code, again.stderr).toBe(0);
    expect(again.stdout).toContain(
      `-- the FacetDB store is current, and DATABASE_URL's login (${w.login}) holds only the worker's rights in it: nothing to run`,
    );
    expect(again.stdout).toContain(
      `The FacetDB store on ${label} was current, and DATABASE_URL's login (${w.login}) held only the worker's rights in it: nothing ran there.`,
    );
    expect(await listStorePrivileges(w.superuser.query, w.login)).toEqual(WORKER_RIGHTS);
    expect(plantedIn(w, again)).toEqual([]);

    // The worker's pass as DATABASE_URL's login: the store opened, a decision in its log, its
    // heartbeat, the question set it runs.
    cli.database.install();
    cli.database.edit("r1", { body: "Cheap car, wire only" });
    const pass = await cli.run(["worker", "--once", "--no-http"]);
    expect(pass.code, pass.stderr).toBe(0);
    const count = async (sql: string) => (await w.superuser.query(sql))[0]?.["n"];
    expect(
      await count(
        `select count(*)::int as n from facetdb.decisions where source_id = '${LOG_ID}' and kind = 'answer'`,
      ),
    ).toBe(1);
    expect(
      await count(`select count(*)::int as n from facetdb.heartbeats where project = '${PROJECT}'`),
    ).toBe(1);
    expect(await count("select count(*)::int as n from facetdb.question_sets_in_force")).toBe(1);
    // The rest of what a worker writes, through the store's own services as that login: an alert,
    // its history, a cursor, the spending row and its reservation, a run.
    const store = await createStore({
      url: w.storeUrl,
      pgHost: undefined,
      secret: TEST_SECRET,
      clock,
    });
    try {
      const event = {
        kind: "model_failing" as const,
        what: "6 of 100 model calls failed.",
        project: PROJECT,
        source: "listings",
        question: null,
        did: "Retrying.",
        link: "https://docs.facetdb.dev/fix/model",
      };
      await store.alerts.setActive("k", { event, raisedAt: 1, lastSentAt: null });
      await store.alerts.append({
        at: 1,
        key: "k",
        phase: "raised",
        severity: "critical",
        event,
        delivered: true,
      });
      await store.alerts.saveHeartbeat(PROJECT, clock.now());
      await store.cursors.save("backfill:acme-store:listings:all@v1", {
        cursor: "c1",
        done: false,
      });
      const reserved = await store.usage.reserve(PROJECT, "2026-11", 10, 1_000, 1, 2);
      expect(reserved).toMatchObject({ reservation: expect.any(String) });
      expect(await store.usage.add(PROJECT, "2026-11", 10)).toBeGreaterThanOrEqual(10);
    } finally {
      await store.close();
    }
    expect(await count("select count(*)::int as n from facetdb.alert_history")).toBe(1);
    expect(await count("select count(*)::int as n from facetdb.cursors")).toBe(1);
    expect(await count("select count(*)::int as n from facetdb.usage")).toBe(1);

    // doctor: the store reached and current, and no warning about the store's login.
    const doctor = await cli.run(["doctor", "--offline"]);
    expect(doctor.stdout, doctor.stderr).toContain("ok    store: the FacetDB store on");
    expect(doctor.stdout).not.toContain("store rights");

    // A later FacetDB brings a store migration (here: migration 12 undone). Every command that
    // opens the store stops in words, the worker's included, and nothing changes.
    await behindByOne(w);
    for (const argv of [
      ["worker", "--once", "--no-http"],
      ["users", "list"],
      ["explain", "listings", "r1"],
    ]) {
      const stopped = await cli.run(argv);
      expect(stopped.code, `${argv.join(" ")}: ${stopped.stdout}`).toBe(1);
      expect(stopped.stderr).toContain(
        `error: the FacetDB store on ${label} is at schema version 11, behind this FacetDB (12), and the login in DATABASE_URL may not create tables to bring it up to date; nothing was changed`,
      );
      expect(stopped.stderr).toContain(
        "fix: run facetdb migrate as the store's owner (with --store-admin-url when the store has a database of its own), then run this command again",
      );
      expect(stopped.stderr).toContain("https://docs.facetdb.dev/fix/store-not-current");
      expect(stopped.stderr).not.toContain("open an issue");
    }
    expect(await applied12(w)).toBe(false);

    // migrate without the flag: refused before anything runs, the source's part included.
    const runsBefore = cli.engine.runs.length;
    const without = await cli.run(["migrate", "--yes", "--admin-url", SOURCE_ADMIN]);
    expect(without.code).toBe(1);
    expect(without.stderr).toContain(
      `error: the login in DATABASE_URL may not create the store's tables in ${label}; nothing was run`,
    );
    expect(without.stderr).toContain(
      "fix: run facetdb migrate --store-admin-url; DATABASE_URL's login needs no right to create",
    );
    expect(cli.engine.runs.length).toBe(runsBefore);
    expect(await applied12(w)).toBe(false);

    // migrate with it brings the store up, the new columns granted by the list.
    const upgraded = await cli.run(
      ["migrate", "--yes", "--admin-url", SOURCE_ADMIN, "--store-admin-url"],
      [w.adminUrl],
    );
    expect(upgraded.code, upgraded.stderr).toBe(0);
    expect(await applied12(w)).toBe(true);
    expect(await listStorePrivileges(w.superuser.query, w.login)).toEqual(WORKER_RIGHTS);
    expect((await cli.run(["worker", "--once", "--no-http"])).code).toBe(0);
    expect(plantedIn(w, upgraded)).toEqual([]);

    // uninstall --purge without the flag: the login may not delete the log; refused before the
    // confirmation, nothing changed on either side.
    const refused = await cli.run(["uninstall", "--purge", "--admin-url", SOURCE_ADMIN]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(
      `error: the login in DATABASE_URL may not delete the decision log of source listings from the FacetDB store on ${label} (it may not delete from decisions, question_set_versions, question_sets_in_force); nothing was changed`,
    );
    expect(refused.stderr).toContain("fix: run facetdb uninstall --purge --store-admin-url\n");
    expect(cli.engine.runs.length).toBe(runsBefore + 1);
    expect(
      await count(`select count(*)::int as n from facetdb.decisions where source_id = '${LOG_ID}'`),
    ).toBe(1);

    // With both strings: each only for its own database.
    const reachedBefore = cli.reached.length;
    const purged = await cli.run(
      ["uninstall", "--purge", "--admin-url", SOURCE_ADMIN, "--store-admin-url"],
      [w.adminUrl, PROJECT],
    );
    expect(purged.code, purged.stderr).toBe(0);
    expect(purged.stdout).toContain(`-- store: ${label}`);
    expect(
      await count(`select count(*)::int as n from facetdb.decisions where source_id = '${LOG_ID}'`),
    ).toBe(0);
    expect(
      await count(
        `select count(*)::int as n from facetdb.question_set_versions where source_id = '${LOG_ID}'`,
      ),
    ).toBe(0);
    expect(cli.reached.slice(reachedBefore)).not.toContain(SOURCE_ADMIN);
    expect(cli.reached.slice(reachedBefore)).toContain(w.adminUrl);
    expect(new Set(cli.engine.runs.map((run) => run.url))).toEqual(new Set([SOURCE_ADMIN]));
    // The grants stay with the store's tables, which a separate store keeps.
    expect(await listStorePrivileges(w.superuser.query, w.login)).toEqual(WORKER_RIGHTS);
    expect(plantedIn(w, purged)).toEqual([]);
  });

  it("refuses another database, a refused login and the worker's own login, in words with no password", async () => {
    const w = await world();
    const other = await world();
    const cli = runner(w, API_CONFIG);

    const elsewhere = await cli.run(["migrate", "--yes", "--store-admin-url", other.adminUrl]);
    expect(elsewhere.code).toBe(1);
    expect(elsewhere.stderr).toContain(
      `error: --store-admin-url reaches ${databaseLabel(other.adminUrl)}, and DATABASE_URL names the FacetDB store on ${databaseLabel(w.storeUrl)}: two databases; nothing was run`,
    );
    expect(elsewhere.stderr).toContain("https://docs.facetdb.dev/fix/store-admin-database");
    expect(plantedIn(w, elsewhere)).toEqual([]);

    const wrong = urlOf(w.scratch.name, w.owner, `${ADMIN_PASSWORD}x`);
    const refusedLogin = await cli.run(["migrate", "--yes", "--store-admin-url"], [wrong]);
    expect(refusedLogin.code).toBe(1);
    expect(refusedLogin.stderr).toContain(
      `error: the --store-admin-url login could not connect to ${databaseLabel(wrong)} (password authentication failed for user […]); nothing was run\nfix: check the user, password, host and port in the --store-admin-url connection string, then run the command again\nsee: https://docs.facetdb.dev/fix/store-admin-url`,
    );
    expect(refusedLogin.stderr).not.toContain(w.owner);
    expect(plantedIn(w, refusedLogin)).toEqual([]);
    expect(refusedLogin.stderr).not.toContain(encodeURIComponent(`${ADMIN_PASSWORD}x`));

    // A host that refuses the connection: said of the string's host and database, nothing more.
    const nowhere = `postgres://owner:${encodeURIComponent(ADMIN_PASSWORD)}@127.0.0.1:1/${w.scratch.name}`;
    const unreachable = await cli.run(["migrate", "--yes", "--store-admin-url", nowhere]);
    expect(unreachable.code).toBe(1);
    expect(unreachable.stderr).toContain(
      `error: the --store-admin-url login could not connect to 127.0.0.1:1/${w.scratch.name} (it could not be reached); nothing was run`,
    );
    expect(plantedIn(w, unreachable)).toEqual([]);

    const same = await cli.run(["migrate", "--yes", "--store-admin-url", w.storeUrl]);
    expect(same.code).toBe(1);
    expect(same.stderr).toContain(
      `error: --store-admin-url logs in as ${w.login}, the login in DATABASE_URL, so that login would keep every right on the store; nothing was run`,
    );
    expect(same.stderr).toContain("https://docs.facetdb.dev/fix/store-admin-login");
    expect(await w.superuser.query("select to_regnamespace('facetdb') is null as none")).toEqual([
      { none: true },
    ]);

    // The JSON shape of a refusal carries nothing of the string either.
    const json = await cli.run(["migrate", "--yes", "--json", "--store-admin-url"], [wrong]);
    expect(json.code).toBe(1);
    expect(JSON.parse(json.stdout)).toMatchObject({ error: { code: "store-admin-url" } });
    expect(plantedIn(w, json)).toEqual([]);
  });

  it("stops a step that would leave the login a right someone else granted, rolled back whole, with no password in the words", async () => {
    const w = await world();
    const cli = runner(w, API_CONFIG);
    expect((await cli.run(["migrate", "--yes", "--store-admin-url", w.adminUrl])).code).toBe(0);
    const granter = `facetdb_sg${w.scratch.roleSuffix}`;
    madeRoles.push(granter);
    await w.scratch.admin(`create role ${quoteIdent(granter)} nologin`);
    const asOwner = connectPostgres(w.adminUrl, { max: 1 });
    clients.push(asOwner);
    await asOwner.query(`grant usage on schema facetdb to ${quoteIdent(granter)}`);
    await asOwner.query(
      `grant update on facetdb.decisions to ${quoteIdent(granter)} with grant option`,
    );
    await w.superuser.query(`set role ${quoteIdent(granter)}`);
    await w.superuser.query(`grant update on facetdb.decisions to ${quoteIdent(w.login)}`);
    await w.superuser.query("reset role");
    const before = await listStorePrivileges(w.superuser.query, w.login);

    const stopped = await cli.run(["migrate", "--yes", "--store-admin-url", w.adminUrl]);
    expect(stopped.code).toBe(1);
    expect(stopped.stderr).toContain(
      `error: after the grants, the login in DATABASE_URL (${w.login}) may still do more than the worker needs: UPDATE on facetdb.decisions, held by ${w.login}, granted by ${granter}; nothing of the step was kept`,
    );
    expect(stopped.stderr).toContain(
      `fix: as the role that granted or owns each, run: revoke update on table facetdb.decisions from ${w.login}; then run facetdb migrate --store-admin-url again`,
    );
    expect(plantedIn(w, stopped)).toEqual([]);
    expect(await listStorePrivileges(w.superuser.query, w.login)).toEqual(before);

    await w.superuser.query(`set role ${quoteIdent(granter)}`);
    await w.superuser.query(`revoke update on facetdb.decisions from ${quoteIdent(w.login)}`);
    await w.superuser.query("reset role");
    await asOwner.query(`revoke all on facetdb.decisions from ${quoteIdent(granter)} cascade`);
    await asOwner.query(`revoke all on schema facetdb from ${quoteIdent(granter)}`);
    expect((await cli.run(["migrate", "--yes", "--store-admin-url", w.adminUrl])).code).toBe(0);
  });
});

/**
 * Postgres 17 is the only server here, so what older servers leave by default is built on it by
 * hand: CREATE on `public` for PUBLIC (every database before 15), a login with CREATEROLE (which
 * before 16 may grant itself any non-superuser role) or CREATEDB, a right held through PUBLIC, a
 * group role, or a membership that does not inherit (`set role` reaches it).
 */
describe("rights the step cannot take back", () => {
  const STEP_AGAIN = "then run facetdb migrate --store-admin-url again";

  it("refuses CREATE on public held by PUBLIC, naming the schema and the statement its owner runs; doctor says so", async () => {
    const w = await world();
    const cli = runner(w, API_CONFIG);
    await w.superuser.query("grant create on schema public to public");
    const [owner] = await w.superuser.query(
      "select pg_catalog.pg_get_userbyid(nspowner)::text as owner from pg_catalog.pg_namespace where nspname = 'public'",
    );

    const refused = await cli.run(["migrate", "--yes", "--store-admin-url", w.adminUrl]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(
      `error: the login in DATABASE_URL (${w.login}) may do more than the worker needs, and this step cannot take it back: CREATE on schema public, held by PUBLIC, granted by ${String(owner?.["owner"])}; nothing was run\nfix: as the role that granted or owns each, run: revoke create on schema public from public; ${STEP_AGAIN}\nsee: https://docs.facetdb.dev/fix/store-admin-login`,
    );
    expect(plantedIn(w, refused)).toEqual([]);
    expect(await w.superuser.query("select to_regnamespace('facetdb') is null as none")).toEqual([
      { none: true },
    ]);
    const doctor = await cli.run(["doctor", "--offline"]);
    expect(doctor.stdout).toContain(
      "warn  store rights: DATABASE_URL's login may create tables in schema public; the worker needs only the store's tables Fix: run facetdb migrate --store-admin-url; it takes these back or says who must.",
    );

    await w.superuser.query("revoke create on schema public from public");
    expect((await cli.run(["migrate", "--yes", "--store-admin-url", w.adminUrl])).code).toBe(0);
  });

  it("refuses a login with CREATEROLE or CREATEDB, with a login of its own as the fix; doctor says so", async () => {
    const w = await world();
    const cli = runner(w, API_CONFIG);
    await w.scratch.admin(`alter role ${quoteIdent(w.login)} createrole createdb`);

    const refused = await cli.run(["migrate", "--yes", "--store-admin-url", w.adminUrl]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(
      `error: the login in DATABASE_URL (${w.login}) may do more than the worker needs, and this step cannot take it back: ${w.login} has CREATEROLE; ${w.login} has CREATEDB; nothing was run\nfix: give the worker its own login (create role facetdb_store login password <a long random password>), point DATABASE_URL at it, then run facetdb migrate --store-admin-url\n`,
    );
    expect(await w.superuser.query("select to_regnamespace('facetdb') is null as none")).toEqual([
      { none: true },
    ]);
    const doctor = await cli.run(["doctor", "--offline"]);
    expect(doctor.stdout).toContain(
      "warn  store rights: DATABASE_URL's login may create roles and may create databases; the worker needs only the store's tables Fix: give the worker its own login in DATABASE_URL, then run facetdb migrate --store-admin-url.",
    );
  });

  it("refuses a right held through PUBLIC, a group role or a membership that does not inherit", async () => {
    const w = await world();
    const cli = runner(w, API_CONFIG);
    expect((await cli.run(["migrate", "--yes", "--store-admin-url", w.adminUrl])).code).toBe(0);
    const asOwner = connectPostgres(w.adminUrl, { max: 1 });
    clients.push(asOwner);
    const refusal = async (words: string, fix: string) => {
      const refused = await cli.run(["migrate", "--yes", "--store-admin-url", w.adminUrl]);
      expect(refused.code, refused.stdout).toBe(1);
      expect(refused.stderr).toContain(
        `this step cannot take it back: ${words}; nothing was run\nfix: as the role that granted or owns each, run: ${fix}; ${STEP_AGAIN}\n`,
      );
      expect(plantedIn(w, refused)).toEqual([]);
    };

    // PUBLIC: every login holds it, the worker's too.
    await asOwner.query("grant update on facetdb.decisions to public");
    expect(await listStorePrivileges(w.superuser.query, w.login)).toContain(
      "table decisions: INSERT, SELECT, UPDATE",
    );
    await refusal(
      `UPDATE on facetdb.decisions, held by PUBLIC, granted by ${w.owner}`,
      "revoke update on table facetdb.decisions from public",
    );
    await asOwner.query("revoke update on facetdb.decisions from public");

    // A group role the login inherits from.
    const group = `facetdb_sr${w.scratch.roleSuffix}`;
    madeRoles.push(group);
    await w.scratch.admin(`create role ${quoteIdent(group)} nologin`);
    await w.scratch.admin(`grant ${quoteIdent(group)} to ${quoteIdent(w.login)}`);
    await asOwner.query(`grant usage on schema facetdb to ${quoteIdent(group)}`);
    await asOwner.query(`grant truncate on facetdb.decisions to ${quoteIdent(group)}`);
    await refusal(
      `TRUNCATE on facetdb.decisions, held by ${group}, granted by ${w.owner}`,
      `revoke truncate on table facetdb.decisions from ${group}`,
    );
    const doctor = await cli.run(["doctor", "--offline"]);
    expect(doctor.stdout).toContain(
      "warn  store rights: DATABASE_URL's login holds 1 right the worker does not use; the worker needs only the store's tables",
    );
    await w.scratch.admin(`revoke ${quoteIdent(group)} from ${quoteIdent(w.login)}`);

    // A membership that does not inherit: the login holds nothing itself, and may still
    // `set role` to the group and truncate.
    await w.scratch.admin(
      `grant ${quoteIdent(group)} to ${quoteIdent(w.login)} with inherit false`,
    );
    const [inherited] = await w.superuser.query(
      "select pg_catalog.has_table_privilege($1, 'facetdb.decisions', 'TRUNCATE') as held",
      [w.login],
    );
    expect(inherited).toEqual({ held: false });
    await refusal(
      `TRUNCATE on facetdb.decisions, held by ${group}, granted by ${w.owner}`,
      `revoke truncate on table facetdb.decisions from ${group}`,
    );
    await w.scratch.admin(`revoke ${quoteIdent(group)} from ${quoteIdent(w.login)}`);
    expect((await cli.run(["migrate", "--yes", "--store-admin-url", w.adminUrl])).stdout).toContain(
      "holds only the worker's rights in it: nothing to run",
    );
  });
});

describe("facetdb users add and remove on a store installed with --store-admin-url", () => {
  it("are refused without the flag, naming it, and write as the owner with it", async () => {
    const w = await world();
    const cli = runner(w, API_CONFIG);
    expect((await cli.run(["migrate", "--yes", "--store-admin-url", w.adminUrl])).code).toBe(0);
    const accounts = async () =>
      (await w.superuser.query("select name from facetdb.users order by name")).map(
        (row) => row["name"],
      );

    const refused = await cli.run(["users", "add", "maya"], [USER_PASSWORD, USER_PASSWORD]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(
      "error: the login in DATABASE_URL may read the reviewer accounts but not change them; nothing was changed\nfix: run facetdb users add maya --store-admin-url\n",
    );
    expect(await accounts()).toEqual([]);

    const added = await cli.run(
      ["users", "add", "maya", "--store-admin-url"],
      [w.adminUrl, USER_PASSWORD, USER_PASSWORD],
    );
    expect(added.code, added.stderr).toBe(0);
    expect(added.prompts[0]).toBe(
      "Store admin connection string (used for this run only, never stored): ",
    );
    expect(await accounts()).toEqual(["maya"]);
    expect(plantedIn(w, added)).toEqual([]);
    expect(`${added.stdout}${added.stderr}`).not.toContain(USER_PASSWORD);

    const removed = await cli.run(
      ["users", "remove", "maya", "--store-admin-url"],
      [w.adminUrl, "maya"],
    );
    expect(removed.code, removed.stderr).toBe(0);
    expect(await accounts()).toEqual([]);
    expect(plantedIn(w, removed)).toEqual([]);

    // Another database is refused as migrate refuses it, before anything is written.
    const other = await world();
    const elsewhere = await cli.run(
      ["users", "add", "maya", "--store-admin-url", other.adminUrl],
      [USER_PASSWORD, USER_PASSWORD],
    );
    expect(elsewhere.code).toBe(1);
    expect(elsewhere.stderr).toContain("two databases; nothing was run");
    expect(await accounts()).toEqual([]);
  });
});

describe("a store installed the old way, its tables DATABASE_URL's login's", () => {
  /** The store as migrate without the flag installs it: by DATABASE_URL's login, given CREATE. */
  async function installedTheOldWay(w: World, cli: Runner): Promise<void> {
    await w.scratch.admin(
      `grant create on database ${quoteIdent(w.scratch.name)} to ${quoteIdent(w.login)}`,
    );
    const old = await cli.run(["migrate", "--yes"]);
    expect(old.code, old.stderr).toBe(0);
    expect(await rightsOf(w)).toMatchObject({
      on_database: true,
      on_schema: true,
      owners: w.login,
    });
  }

  it("doctor warns; migrate --store-admin-url is refused when the owner may not act as that login, nothing changed", async () => {
    const w = await world();
    const cli = runner(w, API_CONFIG);
    await installedTheOldWay(w, cli);

    // A warning, never a failure: the one failing check is the heartbeat no worker has sent yet.
    const doctor = await cli.run(["doctor", "--offline"]);
    expect(
      doctor.stdout.split("\n").filter((line) => line.startsWith("FAIL")),
      doctor.stdout + doctor.stderr,
    ).toEqual([
      "FAIL  worker heartbeat: the worker has never sent a heartbeat for this project Fix: start it with facetdb worker, and leave it running. See https://docs.facetdb.dev/fix/doctor-worker",
    ]);
    expect(doctor.stdout).toContain(
      `warn  store rights: DATABASE_URL's login may create schemas in ${w.scratch.name}, may create tables in schema facetdb and owns 25 of the store's objects; the worker needs only the store's tables Fix: run facetdb migrate --store-admin-url; it takes these back or says who must. See https://docs.facetdb.dev/fix/doctor-store-rights`,
    );

    const dry = await cli.run(["migrate", "--dry-run", "--store-admin-url", w.adminUrl]);
    expect(dry.code, dry.stderr).toBe(0);
    expect(dry.stdout).toContain(`grant ${quoteIdent(w.login)} to current_user`);
    expect(dry.stdout).toContain('alter table "facetdb"."decisions" owner to current_user');
    expect(dry.stdout).toContain(
      `note: DATABASE_URL's login (${w.login}) owns 25 of the store's objects; this step gives them to the --store-admin-url login`,
    );
    // The hand-over locks the store's tables, said before the confirmation as every step's locks.
    expect(dry.stdout).toContain(
      "store step, facetdb.decisions: blocks reads and writes until the store step ends",
    );

    const refused = await cli.run(["migrate", "--yes", "--store-admin-url", w.adminUrl]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(
      `error: the --store-admin-url login was refused a statement of the store's step on ${databaseLabel(w.storeUrl)}: permission denied to grant role`,
    );
    expect(refused.stderr).toContain("nothing of the step was kept");
    expect(refused.stderr).toContain("https://docs.facetdb.dev/fix/store-admin-login");
    expect(plantedIn(w, refused)).toEqual([]);
    expect(await rightsOf(w)).toMatchObject({ on_database: true, owners: w.login });
  });

  it("hands the store over when the owner made that login, and doctor's warning goes", async () => {
    const w = await world({ ownerCreatesLogin: true });
    const cli = runner(w, API_CONFIG);
    await installedTheOldWay(w, cli);

    const handed = await cli.run(["migrate", "--yes", "--store-admin-url"], [w.adminUrl]);
    expect(handed.code, handed.stderr).toBe(0);
    expect(handed.stdout).toContain(
      `Gave the --store-admin-url login the 25 store objects ${w.login} owned and left DATABASE_URL's login (${w.login}) only the worker's rights in the store.`,
    );
    expect(await rightsOf(w)).toEqual({
      on_database: false,
      on_schema: false,
      owned: 0,
      schema_owner: w.owner,
      owners: w.owner,
    });
    expect(await listStorePrivileges(w.superuser.query, w.login)).toEqual(WORKER_RIGHTS);
    // The membership the step took to hand the tables over is given back: the owner can no longer
    // act as that login.
    expect(
      await w.superuser.query("select pg_catalog.pg_has_role($1, $2, 'SET') as may", [
        w.owner,
        w.login,
      ]),
    ).toEqual([{ may: false }]);

    const doctor = await cli.run(["doctor", "--offline"]);
    expect(doctor.stdout, doctor.stderr).toContain("ok    clock:");
    expect(doctor.stdout).not.toContain("store rights");
    expect(plantedIn(w, handed)).toEqual([]);
  });
});
