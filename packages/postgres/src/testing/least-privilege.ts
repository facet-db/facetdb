import type {
  Clock,
  EngineDeps,
  EngineTarget,
  OpenConnector,
  QuestionSet,
  RecordDecision,
} from "@facetdb/core";
import { SILENT_VOICE } from "@facetdb/core/testing";
import { expect } from "vitest";
import { createPostgresEngine } from "../engine/index.ts";
import { installOwnedColumns } from "../install/index.ts";
import { connectPostgres, type SqlClient, type SqlQuery } from "../sql/index.ts";
import {
  createStore,
  expectedStorePrivileges,
  listStorePrivileges,
  planStoreAdminStep,
  runStoreStep,
  sourceIdOf,
} from "../store/index.ts";
import { createScratchDatabase, type ScratchOptions } from "./postgres.ts";

/**
 * FacetDB's whole life on a table, run by an admin that is not a superuser and holds CREATEROLE and
 * CREATEDB (`createScratchDatabase`'s `createrole` admin, as Supabase's and Neon's admins are), on
 * the server a URL names: install, `migrate` after a question is added, `migrate --prune`,
 * `uninstall` and `uninstall --purge`, each planned and run through the engine the CLI runs, in
 * inline or side-table mode, the worker login claiming, reading, answering and acking between them;
 * and the store's own step (`--store-admin-url`) in a database of its own. After every step the
 * rights are read from the catalog, never assumed: the admin's own, the worker login's on the
 * table, the side table and the store, the enqueue role's functions.
 *
 * The functions take the server (a superuser's URL: the scratch database and its admin are made
 * there and dropped after, pass or fail), so the same cases run on Postgres 16 and later here
 * (`install/least-privilege-admin.db.test.ts`, on DATABASE_URL's server) and on Postgres 13. Each
 * throws through vitest's `expect` at the first step that does not hold.
 */

const PASSWORD = "a-long-random-password-for-least-privilege";
const PROJECT = { id: "proj_least", name: "Least privilege" } as const;
const SECRET = "a-long-random-secret-for-tests-only";

const question = (name: string) =>
  ({ type: "noul", name, instructions: `Is it ${name}?`, stakes: "high" }) as const;

/** The listings example: one question, two state columns. */
const FIRST: QuestionSet = {
  questions: [question("is_scam")],
  read: ["title", "description"],
  model: "jev-1.14.0",
  thresholds: {},
};
/** A question added: migrate adds its columns and grants. */
const ADDED: QuestionSet = { ...FIRST, questions: [question("is_scam"), question("is_spam")] };
/** The question removed again and one state column less: what `migrate --prune` takes back. */
const PRUNED: QuestionSet = { ...FIRST, read: ["title"] };

const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};
const deps: EngineDeps = { clock: realClock, allowInsecure: true, storeShared: true };

/** Where a source's answers live. */
export type Storage = EngineTarget["storage"];

/** What the CREATEROLE admin is beyond CREATEROLE and CREATEDB (its INHERIT, its own settings). */
export type AdminShape = Pick<ScratchOptions, "inherit" | "settings">;

function target(storage: Storage, questionSet: QuestionSet): EngineTarget {
  return {
    project: PROJECT,
    source: "listings",
    table: "listings",
    storage,
    onChange: "reset",
    questionSet,
  };
}

/** Each step's catalog, read by the admin: what `expect` compares. */
type Rights = {
  /** The worker login's rights on `public.listings`, table and column, sorted (`select title`). */
  readonly table: readonly string[];
  /** Its rights on the side table (side-table mode), the same way. */
  readonly side: readonly string[];
};

/** `role`'s privileges on `relation` as lines: the table's (`delete`) and each column's (`select id`). */
async function rightsOn(query: SqlQuery, relation: string, role: string): Promise<string[]> {
  const rows = await query(
    `select lower(x.privilege_type) as line
       from pg_catalog.pg_class c cross join lateral pg_catalog.aclexplode(c.relacl) x
      where c.oid = pg_catalog.to_regclass($1) and x.grantee = $2::regrole
     union all
     select lower(x.privilege_type) || ' ' || a.attname
       from pg_catalog.pg_attribute a cross join lateral pg_catalog.aclexplode(a.attacl) x
      where a.attrelid = pg_catalog.to_regclass($1) and a.attnum > 0 and not a.attisdropped
        and x.grantee = $2::regrole
     order by 1`,
    [relation, role],
  );
  return rows.map((row) => String(row["line"]));
}

async function rights(query: SqlQuery, worker: string): Promise<Rights> {
  return {
    table: await rightsOn(query, "public.listings", worker),
    side: await rightsOn(query, "facetdb.listings_answers", worker),
  };
}

/** What the install gives the worker for `questionSet` in `storage` mode, as `rights` reads it. */
function expectedRights(storage: Storage, questionSet: QuestionSet): Rights {
  const owned = installOwnedColumns(questionSet);
  const state = ["id", ...questionSet.read];
  const lines = (privilege: string, columns: readonly string[]) =>
    columns.map((column) => `${privilege} ${column}`);
  return storage === "inline"
    ? {
        table: [...lines("select", [...state, ...owned]), ...lines("update", owned)].sort(),
        side: [],
      }
    : {
        table: lines("select", state).sort(),
        side: [
          ...lines("select", ["id", ...owned]),
          ...lines("insert", ["id", ...owned]),
          ...lines("update", owned),
        ].sort(),
      };
}

/** FacetDB's objects on and beside the table: the trigger, its marked columns, the side table and view. */
async function installed(query: SqlQuery): Promise<Record<string, unknown>> {
  const [row] = await query(
    `select (select count(*)::int from pg_catalog.pg_trigger t
              where t.tgrelid = 'public.listings'::regclass and not t.tgisinternal
                and t.tgname like 'facetdb%') as triggers,
            (select count(*)::int from pg_catalog.pg_attribute a
              where a.attrelid = 'public.listings'::regclass and a.attnum > 0 and not a.attisdropped
                and a.attname not in ('id', 'title', 'description', 'notes')) as columns,
            pg_catalog.to_regclass('facetdb.listings_answers') is not null as side_table,
            pg_catalog.to_regclass('public.listings_with_answers') is not null as view`,
  );
  return { ...row };
}

/**
 * The enqueue role's side: it owns every trigger function and logs in as nothing; no function of it
 * may be run by PUBLIC; and how the admin holds it, which is what lets the admin attach the
 * functions (`create trigger` checks EXECUTE through the admin's membership).
 */
async function enqueueFacts(query: SqlQuery, enqueue: string): Promise<Record<string, unknown>> {
  const [row] = await query(
    `select r.rolcanlogin as can_login, r.rolsuper as superuser,
            (select count(*)::int from pg_catalog.pg_proc p
              where p.pronamespace = 'facetdb'::regnamespace and p.prorettype = 'trigger'::regtype
                and p.proowner <> r.oid) as functions_not_its,
            (select count(*)::int from pg_catalog.pg_proc p
              cross join lateral pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))) x
              where p.pronamespace = 'facetdb'::regnamespace and p.prorettype = 'trigger'::regtype
                and x.grantee = 0 and x.privilege_type = 'EXECUTE') as public_execute,
            pg_catalog.pg_has_role(current_user, r.oid, 'USAGE') as admin_inherits,
            -- SET apart from membership since Postgres 16; membership alone before.
            case when pg_catalog.current_setting('server_version_num')::int >= 160000
                 then pg_catalog.pg_has_role(current_user, r.oid, 'SET')
                 else pg_catalog.pg_has_role(current_user, r.oid, 'MEMBER') end as admin_may_set
       from pg_catalog.pg_roles r where r.rolname = $1`,
    [enqueue],
  );
  return { ...row };
}

/** The worker login's attributes and memberships: a login and nothing else. */
async function workerFacts(query: SqlQuery, worker: string): Promise<Record<string, unknown>> {
  const [row] = await query(
    `select r.rolcanlogin as login, r.rolsuper as superuser, r.rolcreaterole as createrole,
            r.rolcreatedb as createdb, r.rolbypassrls as bypassrls, r.rolreplication as replication,
            (select count(*)::int from pg_catalog.pg_auth_members m where m.member = r.oid) as member_of,
            pg_catalog.has_database_privilege(r.oid, pg_catalog.current_database(), 'CREATE') as creates_schemas,
            pg_catalog.has_schema_privilege(r.oid, 'facetdb', 'CREATE') as creates_in_facetdb
       from pg_catalog.pg_roles r where r.rolname = $1`,
    [worker],
  );
  return { ...row };
}

/**
 * The admin as the server sees it is the one `shape` asked for: CREATEROLE and CREATEDB, nothing
 * more, and INHERIT as asked (true unless false), so a setup that quietly made a superuser or an
 * INHERIT admin fails every case that names the other.
 */
async function expectAdmin(query: SqlQuery, shape: AdminShape): Promise<void> {
  const [row] = await query(
    `select rolsuper as superuser, rolcreaterole as createrole, rolcreatedb as createdb,
            rolbypassrls as bypassrls, rolreplication as replication, rolinherit as inherit
       from pg_catalog.pg_roles where rolname = current_user`,
  );
  expect({ ...row }).toEqual({
    superuser: false,
    createrole: true,
    createdb: true,
    bypassrls: false,
    replication: false,
    inherit: shape.inherit !== false,
  });
}

/**
 * The connection's login's memberships in `role`, each row whole but its oid (Postgres 16 gives a
 * row one, and a row deleted and made again gets another), sorted: what a step must leave as it
 * found it.
 */
async function memberships(query: SqlQuery, role: string): Promise<string[]> {
  const rows = await query(
    `select (pg_catalog.to_jsonb(m) - 'oid')::text as row from pg_catalog.pg_auth_members m
      where m.roleid = (select r.oid from pg_catalog.pg_roles r where r.rolname = $1::name)
        and m.member = (select r.oid from pg_catalog.pg_roles r where r.rolname = current_user)
      order by 1`,
    [role],
  );
  return rows.map((row) => String(row["row"]));
}

/** The worker's pass: claims what the queue holds, reads, answers every question yes, acks. */
async function work(connector: OpenConnector, questionSet: QuestionSet): Promise<string[]> {
  const keys = await connector.claim(100);
  const { rows } = await connector.read(keys);
  const decision: RecordDecision = {
    decisions: Object.fromEntries(
      questionSet.questions.map((one) => [
        one.name,
        { kind: "decided", value: true, probabilityOrConfidence: 0.97 } as const,
      ]),
    ),
    status: "done",
  };
  for (const key of keys) {
    const hash = rows.find((row) => row.key === key)?.hash ?? "";
    expect((await connector.write(key, decision, hash)).written, key).toBe(true);
  }
  await connector.ack(keys);
  return [...keys].sort();
}

/**
 * The table's life under a CREATEROLE admin in one storage mode, each step's rights read from the
 * catalog. Throws at the first that does not hold; the scratch database and every role it made are
 * dropped whatever happened.
 */
export async function leastPrivilegeLife(
  server: string,
  storage: Storage,
  shape: AdminShape = {},
): Promise<void> {
  const scratch = await createScratchDatabase({ server, admin: "createrole", ...shape });
  const engine = createPostgresEngine({
    connect: connectPostgres,
    pgHost: undefined,
    roleSuffix: scratch.roleSuffix,
  });
  const clients: SqlClient[] = [];
  const connectors: OpenConnector[] = [];
  const workerUrl = scratch.as(scratch.workerRole, PASSWORD);
  const openWorker = async (questionSet: QuestionSet) => {
    const connector = await engine.open(target(storage, questionSet), workerUrl, {
      ...deps,
      ...SILENT_VOICE,
      workerId: `least-${storage}`,
    });
    connectors.push(connector);
    return connector;
  };
  const migrate = async (questionSet: QuestionSet, password?: string) => {
    const of = target(storage, questionSet);
    const options = { ...deps, ...(password === undefined ? {} : { workerPassword: password }) };
    const planned = await engine.planInstall(of, scratch.url, options);
    if (!planned.ok) {
      throw new Error(`migrate refused: ${planned.refusal.message}`);
    }
    const ran = await engine.run(of, planned.plan, scratch.url, options);
    expect(ran.stopped, JSON.stringify(ran.stopped)).toBeUndefined();
  };
  const uninstall = async (questionSet: QuestionSet, purge: boolean) => {
    const of = target(storage, questionSet);
    const planned = await engine.planUninstall(of, scratch.url, {
      ...deps,
      purge,
      alsoUninstalling: [],
    });
    if (!planned.ok) {
      throw new Error(`uninstall refused: ${planned.refusal.message}`);
    }
    const ran = await engine.run(of, planned.plan, scratch.url, deps);
    expect(ran.stopped, JSON.stringify(ran.stopped)).toBeUndefined();
  };
  try {
    const admin = connectPostgres(scratch.url);
    clients.push(admin);
    await expectAdmin(admin.query, shape);
    await admin.query(
      `create table public.listings (id integer primary key, title text, description text, notes text)`,
    );
    await admin.query(
      `insert into public.listings (id, title, description, notes) values (1, 'a', 'b', 'c'), (2, 'd', 'e', 'f')`,
    );
    const read = (columns: string) =>
      admin.query(
        `select id, ${columns} from public.${storage === "inline" ? "listings" : "listings_with_answers"} order by id`,
      );

    // Install: the worker login, the enqueue role, the trigger, every grant, as this admin.
    await migrate(FIRST, PASSWORD);
    expect(await installed(admin.query)).toEqual({
      triggers: storage === "inline" ? 1 : 5,
      columns: storage === "inline" ? installOwnedColumns(FIRST).length : 0,
      side_table: storage === "side-table",
      view: storage === "side-table",
    });
    expect(await rights(admin.query, scratch.workerRole)).toEqual(expectedRights(storage, FIRST));
    expect(await workerFacts(admin.query, scratch.workerRole)).toEqual({
      login: true,
      superuser: false,
      createrole: false,
      createdb: false,
      bypassrls: false,
      replication: false,
      member_of: 0,
      creates_schemas: false,
      creates_in_facetdb: false,
    });
    expect(await enqueueFacts(admin.query, scratch.enqueueRole)).toEqual({
      can_login: false,
      superuser: false,
      functions_not_its: 0,
      public_execute: 0,
      admin_inherits: true,
      admin_may_set: true,
    });
    // The store's tables in this database are the admin's, and the worker uses them only (the side
    // table, in the same schema, is the table's: read above).
    expect(
      (await listStorePrivileges(admin.query, scratch.workerRole)).filter(
        (line) => !line.includes("listings_answers"),
      ),
    ).toEqual(expectedStorePrivileges());

    // The worker answers what the install queued (the trigger fires on insert; these were there
    // before, so the application touches them).
    await admin.query(`update public.listings set title = title || '!'`);
    expect(await work(await openWorker(FIRST), FIRST)).toEqual(["1", "2"]);
    expect(await read("is_scam, facetdb_status")).toEqual([
      { id: 1, is_scam: true, facetdb_status: "done" },
      { id: 2, is_scam: true, facetdb_status: "done" },
    ]);

    // A question added: migrate adds its columns and their grants; the worker answers both.
    await migrate(ADDED);
    expect(await rights(admin.query, scratch.workerRole)).toEqual(expectedRights(storage, ADDED));
    await admin.query(`insert into public.listings (id, title, description) values (3, 'g', 'h')`);
    expect(await work(await openWorker(ADDED), ADDED)).toEqual(["3"]);
    expect(await read("is_scam, is_spam")).toEqual([
      { id: 1, is_scam: true, is_spam: null },
      { id: 2, is_scam: true, is_spam: null },
      { id: 3, is_scam: true, is_spam: true },
    ]);

    // migrate --prune: the removed question's columns and the dropped state column's read go.
    const pruned = await engine.planPrune(target(storage, PRUNED), scratch.url, deps);
    if (!pruned.ok) {
      throw new Error(`prune refused: ${pruned.refusal.message}`);
    }
    const ranPrune = await engine.run(target(storage, PRUNED), pruned.plan, scratch.url, deps);
    expect(ranPrune.stopped, JSON.stringify(ranPrune.stopped)).toBeUndefined();
    expect(await rights(admin.query, scratch.workerRole)).toEqual(expectedRights(storage, PRUNED));
    await admin.query(`update public.listings set title = 'changed' where id = 1`);
    expect(await work(await openWorker(PRUNED), PRUNED)).toEqual(["1"]);

    // uninstall: nothing of FacetDB on or beside the table, the worker holds nothing on it.
    await uninstall(PRUNED, false);
    expect(await installed(admin.query)).toEqual({
      triggers: 0,
      columns: 0,
      side_table: false,
      view: false,
    });
    expect(await rights(admin.query, scratch.workerRole)).toEqual({ table: [], side: [] });
    // The decision log stays without --purge.
    expect(
      await admin.query(`select pg_catalog.to_regclass('facetdb.decisions') is not null as kept`),
    ).toEqual([{ kept: true }]);

    // Installed again (the worker login is there: no password), then uninstall --purge, whose
    // statements on the log run as this admin too.
    await migrate(FIRST);
    expect(await rights(admin.query, scratch.workerRole)).toEqual(expectedRights(storage, FIRST));
    await uninstall(FIRST, true);
    expect(await installed(admin.query)).toEqual({
      triggers: 0,
      columns: 0,
      side_table: false,
      view: false,
    });
    expect(await rights(admin.query, scratch.workerRole)).toEqual({ table: [], side: [] });
  } finally {
    for (const connector of connectors.splice(0)) {
      await connector.close();
    }
    for (const client of clients.splice(0)) {
      await client.close();
    }
    await scratch.drop();
  }
}

/**
 * Postgres 16 and later only: a NOINHERIT admin's install as it was in an earlier version (its
 * membership in the enqueue role granted without INHERIT, so its revokes of EXECUTE took nothing
 * back and PUBLIC still runs the capture's functions), made again through the server's superuser on
 * a fresh install. `migrate`: the next migrate, with a question added, runs and takes both back.
 * `uninstall`: an uninstall with no migrate before it drops the trigger and the functions the
 * enqueue role owns, as that admin.
 */
export async function noInheritUpgrade(
  server: string,
  next: "migrate" | "uninstall" = "migrate",
): Promise<void> {
  const shape: AdminShape = { inherit: false };
  const scratch = await createScratchDatabase({ server, admin: "createrole", ...shape });
  const engine = createPostgresEngine({
    connect: connectPostgres,
    pgHost: undefined,
    roleSuffix: scratch.roleSuffix,
  });
  const clients: SqlClient[] = [];
  const migrate = async (questionSet: QuestionSet, password?: string) => {
    const of = target("inline", questionSet);
    const options = { ...deps, ...(password === undefined ? {} : { workerPassword: password }) };
    const planned = await engine.planInstall(of, scratch.url, options);
    if (!planned.ok) {
      throw new Error(`migrate refused: ${planned.refusal.message}`);
    }
    const ran = await engine.run(of, planned.plan, scratch.url, options);
    expect(ran.stopped, JSON.stringify(ran.stopped)).toBeUndefined();
  };
  try {
    const admin = connectPostgres(scratch.url);
    clients.push(admin);
    await expectAdmin(admin.query, shape);
    const superuser = connectPostgres(scratch.superuserUrl);
    clients.push(superuser);
    const [version] = await admin.query(
      "select pg_catalog.current_setting('server_version_num')::int >= 160000 as split",
    );
    if (version?.["split"] !== true) {
      throw new Error(
        "noInheritUpgrade is for Postgres 16 and later, where a membership has options",
      );
    }
    await admin.query(
      `create table public.listings (id integer primary key, title text, description text)`,
    );
    await migrate(FIRST, PASSWORD);
    const enqueue = scratch.enqueueRole;
    // What the old `grant <enqueue> to current_user` left: the admin's grant without INHERIT, and
    // EXECUTE still PUBLIC's.
    await superuser.query(
      `grant ${enqueue} to ${scratch.adminRole} with inherit false granted by ${scratch.adminRole}`,
    );
    await superuser.query(
      `grant execute on function facetdb.enqueue(), facetdb.enqueue_keep() to public`,
    );
    expect(await enqueueFacts(admin.query, enqueue)).toMatchObject({
      public_execute: 2,
      admin_inherits: false,
    });
    if (next === "uninstall") {
      const of = target("inline", FIRST);
      const planned = await engine.planUninstall(of, scratch.url, {
        ...deps,
        purge: false,
        alsoUninstalling: [],
      });
      if (!planned.ok) {
        throw new Error(`uninstall refused: ${planned.refusal.message}`);
      }
      const ran = await engine.run(of, planned.plan, scratch.url, deps);
      expect(ran.stopped, JSON.stringify(ran.stopped)).toBeUndefined();
      expect(await installed(admin.query)).toEqual({
        triggers: 0,
        columns: 0,
        side_table: false,
        view: false,
      });
      expect(
        await admin.query(
          `select count(*)::int as n from pg_catalog.pg_proc p
            where p.pronamespace = 'facetdb'::regnamespace and p.prorettype = 'trigger'::regtype`,
        ),
      ).toEqual([{ n: 0 }]);
      return;
    }
    await migrate(ADDED);
    expect(await enqueueFacts(admin.query, enqueue)).toMatchObject({
      public_execute: 0,
      admin_inherits: true,
      admin_may_set: true,
    });
    expect(await rights(admin.query, scratch.workerRole)).toEqual(expectedRights("inline", ADDED));
  } finally {
    for (const client of clients.splice(0)) {
      await client.close();
    }
    await scratch.drop();
  }
}

/**
 * The store's step taking over a store `DATABASE_URL`'s login made itself (an early install, the
 * login allowed to create in the database): the CREATEROLE admin, which made the login and so holds
 * it with ADMIN OPTION only on Postgres 16 and later, takes the login's role for the hand-over,
 * owns every object after it, gives back nothing but the worker's rights, and leaves its own
 * memberships in the login as it found them. `setOnly` (Postgres 16 and later): the admin already
 * holds the login by a grant of its own with SET and without INHERIT, which the step changes for
 * the hand-over and must give back unchanged.
 */
export async function leastPrivilegeStoreHandOver(
  server: string,
  shape: AdminShape = {},
  setOnly = false,
): Promise<void> {
  const scratch = await createScratchDatabase({ server, admin: "createrole", ...shape });
  const login = `facetdb_sl${scratch.roleSuffix}`;
  const clients: SqlClient[] = [];
  try {
    const admin = connectPostgres(scratch.url);
    clients.push(admin);
    await expectAdmin(admin.query, shape);
    await admin.query(`create role ${login} login password '${PASSWORD}'`);
    await admin.query(`grant create on database ${scratch.name} to ${login}`);
    // The store as an early install made it: by DATABASE_URL's login, which owns it all.
    const early = await createStore({
      url: scratch.as(login, PASSWORD),
      pgHost: undefined,
      secret: SECRET,
      clock: realClock,
      allowInsecure: true,
    });
    await early.close();
    const asLogin = connectPostgres(scratch.as(login, PASSWORD));
    clients.push(asLogin);
    if (setOnly) {
      // The admin already holds the login by a grant of its own, SET without INHERIT (as
      // `createrole_self_grant = 'set'` gives): not enough to own what it hands over.
      await admin.query(`grant ${login} to current_user with inherit false, set true`);
    }
    const before = await memberships(admin.query, login);
    const step = await planStoreAdminStep(admin.query, login, { asLogin: asLogin.query });
    if (step.kind !== "ready") {
      throw new Error(`the store's step was not planned: ${JSON.stringify(step)}`);
    }
    expect(step.handOver.length).toBeGreaterThan(0);
    await runStoreStep(admin, step.statements);
    expect(await listStorePrivileges(admin.query, login)).toEqual(expectedStorePrivileges());
    const owners = await admin.query(
      `select count(*)::int as n from pg_catalog.pg_class c
        where c.relnamespace = 'facetdb'::regnamespace and c.relowner <> current_user::regrole`,
    );
    expect(owners).toEqual([{ n: 0 }]);
    // The admin's memberships in the login are as the step found them: the one it took for the
    // hand-over let go, one of its own given back with its options. The login creates nothing now.
    expect(await memberships(admin.query, login)).toEqual(before);
    expect(
      await admin.query(
        `select pg_catalog.has_database_privilege($1::name, pg_catalog.current_database(), 'CREATE') as creates`,
        [login],
      ),
    ).toEqual([{ creates: false }]);
  } finally {
    for (const client of clients.splice(0)) {
      await client.close();
    }
    await scratch.drop();
  }
}

/**
 * The store's own step (`facetdb migrate --store-admin-url`) in a database of its own, run by a
 * CREATEROLE admin for `DATABASE_URL`'s login, which that admin made (on Postgres 16 and later it
 * holds ADMIN on it, not SET): the step grants the login exactly what the worker uses, a second
 * plan is empty, and the store opens and records as that login.
 */
export async function leastPrivilegeStore(server: string, shape: AdminShape = {}): Promise<void> {
  const scratch = await createScratchDatabase({ server, admin: "createrole", ...shape });
  const login = `facetdb_sl${scratch.roleSuffix}`;
  const clients: SqlClient[] = [];
  try {
    const admin = connectPostgres(scratch.url);
    clients.push(admin);
    await expectAdmin(admin.query, shape);
    await admin.query(`create role ${login} login password '${PASSWORD}'`);
    const step = await planStoreAdminStep(admin.query, login);
    if (step.kind !== "ready") {
      throw new Error(`the store's step was not planned: ${JSON.stringify(step)}`);
    }
    expect(step).toMatchObject({ behind: true, grants: true, handOver: [], mayCreate: true });
    await runStoreStep(admin, step.statements);
    expect(await listStorePrivileges(admin.query, login)).toEqual(expectedStorePrivileges());
    const owners = await admin.query(
      `select count(*)::int as n from pg_catalog.pg_class c
        where c.relnamespace = 'facetdb'::regnamespace and c.relowner <> current_user::regrole`,
    );
    expect(owners).toEqual([{ n: 0 }]);
    expect(await planStoreAdminStep(admin.query, login)).toMatchObject({
      kind: "ready",
      statements: [],
      grants: false,
    });
    const store = await createStore({
      url: scratch.as(login, PASSWORD),
      pgHost: undefined,
      secret: SECRET,
      clock: realClock,
      allowInsecure: true,
    });
    try {
      await store.ensureProject(PROJECT);
      await store.ensureSource({ projectId: PROJECT.id, name: "listings", kind: "plugin" });
      const recorded = await store.questionSets.record(sourceIdOf(PROJECT.id, "listings"), FIRST);
      expect(recorded.version).toBe(1);
    } finally {
      await store.close();
    }
  } finally {
    for (const client of clients.splice(0)) {
      await client.close();
    }
    await scratch.drop();
  }
}
