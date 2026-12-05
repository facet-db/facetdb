import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type {
  Clock,
  DatabaseEngine,
  EngineDeps,
  EnginePlan,
  EngineTarget,
  OnChange,
  OpenConnector,
  PlanLocks,
  QuestionSet,
  RecordDecision,
} from "@facetdb/core";
import { SILENT_VOICE } from "@facetdb/core/testing";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPostgresEngine } from "../engine/index.ts";
import { queueKeyPrefix } from "../install/index.ts";
import { connectPostgres, quoteIdent, quoteLiteral, type SqlClient } from "../sql/index.ts";
import { createScratchDatabase, type ScratchDatabase } from "../testing/index.ts";
import { readSideTable, sideTableTied } from "./side-mark.ts";
import { keyMisfit } from "./side-table.ts";

/**
 * On a real Postgres: in side-table mode no side row of a record the customer deleted, truncated or
 * re-keyed survives the statement that did it, so no record shows another record's answers. The
 * application's role does it with no right on the side table; the three functions are the enqueue
 * role's and act only on the side table tied to the table they fire on; migrate makes the side key
 * follow a changed key type, with the read policy dropped and made again in the same transaction;
 * prune deletes what the triggers could not see, named and counted first; and uninstall names and
 * removes the triggers and their functions.
 */

const QUESTIONS: QuestionSet = {
  questions: [{ type: "noul", name: "is_scam", instructions: "Is this a scam?", stakes: "low" }],
  read: ["title"],
  model: "jev-1.14.0",
  thresholds: {},
};
const PROJECT = { id: "proj_triggers", name: "Triggers" } as const;
const PASSWORD = "a-long-random-password-for-side-table-triggers";
const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};
const deps: EngineDeps = { clock: realClock, allowInsecure: false, storeShared: true };

let scratch: ScratchDatabase;
let admin: SqlClient;
/**
 * The server's superuser on the scratch database, for what the world around FacetDB does: the
 * application's role acting (`set role`, which an admin that is not a superuser may not take for a
 * role it did not make and take), a table given to it, replication's apply. Never a step of FacetDB's.
 */
let server: SqlClient;
let engine: DatabaseEngine;
/** The application's role: no right on any side table. Cluster-wide, so dropped in afterAll. */
let app: string;
/** A role that may read a view and nothing else. */
let viewer: string;
const connectors: OpenConnector[] = [];
const clients: SqlClient[] = [];
const scratches: ScratchDatabase[] = [];

beforeAll(async () => {
  scratch = await createScratchDatabase();
  scratches.push(scratch);
  app = `app${scratch.roleSuffix}`;
  viewer = `viewer${scratch.roleSuffix}`;
  admin = connectPostgres(scratch.url);
  clients.push(admin);
  server = connectPostgres(scratch.superuserUrl);
  clients.push(server);
  engine = createPostgresEngine({
    connect: connectPostgres,
    pgHost: undefined,
    roleSuffix: scratch.roleSuffix,
  });
  await scratch.admin(`create role ${quoteIdent(app)} nologin`);
  await scratch.admin(`create role ${quoteIdent(viewer)} nologin`);
  await admin.query(`grant usage on schema public to ${quoteIdent(app)}, ${quoteIdent(viewer)}`);
});

afterAll(async () => {
  for (const connector of connectors.splice(0)) {
    await connector.close();
  }
  for (const client of clients.splice(0)) {
    await client.close();
  }
  // The database first (its grants to the two roles go with it), then the roles.
  for (const made of scratches.splice(0)) {
    await made.drop();
    await made.admin(`drop role if exists ${quoteIdent(app)}`);
    await made.admin(`drop role if exists ${quoteIdent(viewer)}`);
  }
});

function target(table: string, onChange: OnChange = "reset"): EngineTarget {
  return {
    project: PROJECT,
    source: table,
    table,
    storage: "side-table",
    onChange,
    questionSet: QUESTIONS,
  };
}

/** The customer's table: a key of `keyType`, a title. */
async function customerTable(table: string, keyType = "integer", key = "primary key") {
  await admin.query(`create table public.${quoteIdent(table)} (id ${keyType} ${key}, title text)`);
}

/**
 * The application's role may do anything to the table: granted after the install, which gives
 * the table's readers of the moment select on the side table (`sideTableReaderGrants`).
 */
async function grantApp(table: string): Promise<void> {
  await admin.query(`grant all on public.${quoteIdent(table)} to ${quoteIdent(app)}`);
}

async function run(planned: EnginePlan, of: EngineTarget): Promise<void> {
  const result = await engine.run(of, planned, scratch.url, { ...deps, workerPassword: PASSWORD });
  expect(result.stopped, JSON.stringify(result.stopped)).toBeUndefined();
}

async function planInstall(of: EngineTarget): Promise<EnginePlan> {
  const planned = await engine.planInstall(of, scratch.url, { ...deps, workerPassword: PASSWORD });
  if (!planned.ok) {
    throw new Error(`install refused: ${planned.refusal.message}`);
  }
  return planned.plan;
}

/**
 * A plan's lock list, planned again (up to five times) while it comes back unlisted, saying each
 * time why it could not be made: a flake shows in the run's output, never hides.
 */
async function lockList(planned: EnginePlan, of: EngineTarget): Promise<PlanLocks | undefined> {
  let locks = planned.locks;
  for (let attempt = 0; attempt < 5 && (locks === undefined || "unlisted" in locks); attempt += 1) {
    console.info(
      `the lock list of ${of.table} could not be made (${locks === undefined ? "absent" : locks.unlisted}); planning again`,
    );
    locks = (await planInstall(of)).locks;
  }
  return locks;
}

/** `facetdb migrate`: plans and runs the install; a refusal is the test's failure. */
async function install(of: EngineTarget): Promise<EnginePlan> {
  const planned = await planInstall(of);
  await run(planned, of);
  return planned;
}

async function open(of: EngineTarget): Promise<OpenConnector> {
  const connector = await engine.open(of, scratch.as(scratch.workerRole, PASSWORD), {
    ...deps,
    ...SILENT_VOICE,
    workerId: `triggers-${of.table}`,
  });
  connectors.push(connector);
  return connector;
}

const DONE: RecordDecision = {
  decisions: { is_scam: { kind: "decided", value: true, probabilityOrConfidence: 0.97 } },
  status: "done",
};

/** The worker answers each key (a person's review for `reviewed`); every write must land. */
async function answer(
  connector: OpenConnector,
  keys: readonly string[],
  reviewed: readonly string[] = [],
): Promise<void> {
  const { rows } = await connector.read(keys);
  for (const key of keys) {
    const hash = rows.find((row) => row.key === key)?.hash ?? "";
    const decision: RecordDecision = reviewed.includes(key) ? { ...DONE, reviewed: true } : DONE;
    expect((await connector.write(key, decision, hash)).written, key).toBe(true);
  }
}

/** Statements run as the application's role, in one transaction. */
async function asApp(...texts: readonly string[]): Promise<void> {
  await server.transaction(async (query) => {
    await query(`set local role ${quoteIdent(app)}`);
    for (const text of texts) {
      await query(text);
    }
  });
}

/**
 * Statements in one transaction, as `role` when given, on a connection of their own that keeps
 * the server's warnings (the package's client drops them); the warnings, in order.
 */
async function warned(
  role: string | undefined,
  ...texts: readonly string[]
): Promise<readonly string[]> {
  const notices: string[] = [];
  // As the admin, or as `role` through the server's superuser (`server`'s reason).
  const sql = postgres(role === undefined ? scratch.url : scratch.superuserUrl, {
    max: 1,
    onnotice: (notice) => notices.push(String(notice["message"])),
  });
  try {
    await sql.begin(async (tx) => {
      if (role !== undefined) {
        await tx.unsafe(`set local role ${quoteIdent(role)}`);
      }
      for (const text of texts) {
        await tx.unsafe(text);
      }
    });
  } finally {
    await sql.end();
  }
  return notices;
}

/**
 * How the statements read the side table, by this backend's own counters (`pg_stat_xact_…`, so
 * nothing else on the server counts), read before and after them: since Postgres 15 they hold
 * every count the backend has not flushed yet (at most once a second), a pooled connection's
 * earlier statements included, so only the difference is the statements'. With sequential scans
 * off, a key compared in its own type goes through the side key's index, and only a key compared
 * as text scans the table.
 */
async function sideScans(
  table: string,
  ...texts: readonly string[]
): Promise<{ readonly seq: number; readonly idx: number }> {
  return admin.transaction(async (query) => {
    const counts = async () => {
      const row = (
        await query(
          `select coalesce(seq_scan, 0)::int as seq, coalesce(idx_scan, 0)::int as idx
             from pg_catalog.pg_stat_xact_user_tables where schemaname = 'facetdb' and relname = $1`,
          [`${table}_answers`],
        )
      )[0];
      return { seq: Number(row?.["seq"] ?? 0), idx: Number(row?.["idx"] ?? 0) };
    };
    await query(`set local enable_seqscan = off`);
    const before = await counts();
    for (const text of texts) {
      await query(text);
    }
    const after = await counts();
    return { seq: after.seq - before.seq, idx: after.idx - before.idx };
  });
}

/** `copy … from stdin` as the application's role, with the rows given in COPY's text format. */
async function copyAsApp(table: string, rows: string): Promise<void> {
  const sql = postgres(scratch.superuserUrl, { max: 1, onnotice: () => undefined });
  try {
    await sql.unsafe(`set role ${quoteIdent(app)}`);
    const into = await sql
      .unsafe(`copy public.${quoteIdent(table)} (id, title) from stdin`)
      .writable();
    await pipeline(Readable.from([rows]), into);
  } finally {
    await sql.end();
  }
}

/** `facetdb migrate --prune`: plans and runs it; the side keys it deleted. */
async function prunes(table: string): Promise<readonly string[]> {
  const before = await sideKeys(table);
  const planned = await engine.planPrune(target(table), scratch.url, deps);
  if (!planned.ok) {
    throw new Error(planned.refusal.message);
  }
  if (planned.plan.statements.length > 0) {
    await run(planned.plan, target(table));
  }
  const after = new Set(await sideKeys(table));
  return before.filter((key) => !after.has(key));
}

/** The message a statement fails with, or undefined when it succeeds. */
async function failure(run: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await run();
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** The side table's keys, as text, in order. */
async function sideKeys(table: string): Promise<readonly string[]> {
  const rows = await admin.query(
    `select a.id::text as k from facetdb.${quoteIdent(`${table}_answers`)} a order by a.id`,
  );
  return rows.map((row) => String(row["k"]));
}

/** What the view shows of one record. */
async function viewed(table: string, id: number | string): Promise<unknown> {
  return (
    await admin.query(
      `select is_scam, facetdb_status, facetdb_reviewed from public.${quoteIdent(`${table}_with_answers`)} where id::text = $1`,
      [String(id)],
    )
  )[0];
}

const PENDING = { is_scam: null, facetdb_status: "pending", facetdb_reviewed: false };

/** The table's queued keys, without the prefix. */
async function queued(table: string): Promise<readonly string[]> {
  const prefix = queueKeyPrefix({ schema: "public", table });
  const rows = await admin.query(
    `select substr(record_key, length($1) + 1) as key from facetdb.jobs where starts_with(record_key, $1) order by 1`,
    [prefix],
  );
  return rows.map((row) => String(row["key"]));
}

async function clearQueue(table: string): Promise<void> {
  await admin.query(`delete from facetdb.jobs where starts_with(record_key, $1)`, [
    queueKeyPrefix({ schema: "public", table }),
  ]);
}

/** A table with records 1..n, installed and answered. */
async function answered(
  table: string,
  n: number,
  options: { readonly onChange?: OnChange; readonly keyType?: string; readonly key?: string } = {},
): Promise<OpenConnector> {
  await customerTable(table, options.keyType, options.key);
  await install(target(table, options.onChange));
  await grantApp(table);
  const keys = Array.from({ length: n }, (_, index) => String(index + 1));
  for (const key of keys) {
    await admin.query(`insert into public.${quoteIdent(table)} (id, title) values ($1, 't')`, [
      key,
    ]);
  }
  const connector = await open(target(table, options.onChange));
  await answer(connector, keys);
  return connector;
}

describe("a deleted or truncated record's answers go with it", () => {
  it("a delete by the application's role, which holds no right on the side table, removes the side rows; the key inserted again reads pending, unreviewed, with no answer", async () => {
    await customerTable("d_app");
    await install(target("d_app"));
    await grantApp("d_app");
    await admin.query(`insert into public.d_app (id, title) values (1, 'a'), (2, 'b'), (3, 'c')`);
    // Record 1 carries a person's review: the answer the old bug showed on a new record.
    await answer(await open(target("d_app")), ["1", "2", "3"], ["1"]);
    expect(await viewed("d_app", 1)).toEqual({
      is_scam: true,
      facetdb_status: "done",
      facetdb_reviewed: true,
    });
    expect(
      await admin.query(
        `select bool_or(has_table_privilege($1, 'facetdb.d_app_answers', p)) as any
           from unnest(array['select', 'insert', 'update', 'delete', 'truncate']) p`,
        [app],
      ),
    ).toEqual([{ any: false }]);
    // Row-level security is on as installed: the trigger's delete runs under it, as the enqueue role.
    expect(
      await admin.query(
        `select relrowsecurity from pg_catalog.pg_class where oid = 'facetdb.d_app_answers'::regclass`,
      ),
    ).toEqual([{ relrowsecurity: true }]);
    await asApp(`delete from public.d_app where id in (1, 2)`);
    expect(await sideKeys("d_app")).toEqual(["3"]);
    await asApp(`insert into public.d_app (id, title) values (1, 'another record')`);
    expect(await viewed("d_app", 1)).toEqual(PENDING);
    // One statement that deletes nothing changes nothing.
    await asApp(`delete from public.d_app where id = 99`);
    expect(await sideKeys("d_app")).toEqual(["3"]);
  });

  it("a truncate by the application's role empties the side table, of two tables at once and through cascade too", async () => {
    await answered("t_one", 2);
    await asApp(`truncate public.t_one`);
    expect(await sideKeys("t_one")).toEqual([]);
    await answered("t_two_a", 2);
    await answered("t_two_b", 2);
    await asApp(`truncate public.t_two_a, public.t_two_b`);
    expect(await sideKeys("t_two_a")).toEqual([]);
    expect(await sideKeys("t_two_b")).toEqual([]);
    await answered("t_parent", 2);
    await admin.query(
      `create table public.t_child (id integer primary key, parent integer references public.t_parent (id), title text)`,
    );
    await install(target("t_child"));
    await grantApp("t_child");
    await admin.query(`insert into public.t_child (id, parent, title) values (1, 1, 'c')`);
    await answer(await open(target("t_child")), ["1"]);
    await asApp(`truncate public.t_parent cascade`);
    expect(await sideKeys("t_parent")).toEqual([]);
    expect(await sideKeys("t_child")).toEqual([]);
  });

  it("a truncate waits for no session that holds the side table: it deletes the side rows instead", async () => {
    await answered("t_held", 3);
    const reader = connectPostgres(scratch.url);
    clients.push(reader);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let holding: () => void = () => undefined;
    const holds = new Promise<void>((resolve) => {
      holding = resolve;
    });
    // A reader of the side table (a report, the worker's `current`) holds its lock open.
    const reading = reader.transaction(async (query) => {
      await query(`select count(*) from facetdb.t_held_answers`);
      holding();
      await held;
    });
    await holds;
    try {
      await server.transaction(async (query) => {
        await query(`set local lock_timeout = '2s'`);
        await query(`set local role ${quoteIdent(app)}`);
        await query(`truncate public.t_held`);
      });
    } finally {
      release();
      await reading;
    }
    expect(await sideKeys("t_held")).toEqual([]);
  });

  it("a truncate in a session that has the side table open in a cursor deletes the side rows instead", async () => {
    await answered("t_cursor", 3);
    const left = await admin.transaction(async (query) => {
      await query(`declare facetdb_test_cursor cursor for select id from facetdb.t_cursor_answers`);
      await query(`fetch 1 from facetdb_test_cursor`);
      // TRUNCATE of the side table would fail here (object_in_use): the trigger deletes instead.
      await query(`truncate public.t_cursor`);
      return query(`select count(*)::int as n from facetdb.t_cursor_answers`);
    });
    expect(left).toEqual([{ n: 0 }]);
  });

  it("a truncate of an inheritance parent, with only or without, keeps every answer and says so; prune removes those of records gone", async () => {
    await answered("t_inh", 1);
    await admin.query(`create table public.t_inh_child () inherits (public.t_inh)`);
    await admin.query(`insert into public.t_inh_child (id, title) values (2, 'child')`);
    await answer(await open(target("t_inh")), ["2"]);
    expect(await sideKeys("t_inh")).toEqual(["1", "2"]);
    const words =
      "FacetDB: public.t_inh has child tables, whose records a truncate may have kept, so facetdb.t_inh_answers keeps its answers. Run facetdb migrate --prune to remove those of records that are gone.";
    // The child's record is still there: its answers stay.
    expect(await warned(undefined, `truncate only public.t_inh`)).toEqual([words]);
    expect(await sideKeys("t_inh")).toEqual(["1", "2"]);
    expect(await viewed("t_inh", 2)).toMatchObject({ is_scam: true, facetdb_status: "done" });
    // The parent's own record is gone: prune removes its answers, and keeps the child's.
    expect(await prunes("t_inh")).toEqual(["1"]);
    // A plain truncate takes the children's rows too, and fires the parent's trigger alike.
    expect(await warned(undefined, `truncate public.t_inh`)).toEqual([words]);
    expect(await prunes("t_inh")).toEqual(["2"]);
  });
});

describe("a partitioned table, two levels deep: the triggers read the partition tree's root", () => {
  it("a key changed within a partition, a row moved to another partition, a delete and a truncate on the root and on a partition", async () => {
    await admin.query(
      `create table public.p_tree (id integer primary key, title text) partition by range (id)`,
    );
    await admin.query(
      `create table public.p_tree_low partition of public.p_tree for values from (0) to (100) partition by range (id)`,
    );
    await admin.query(
      `create table public.p_tree_low_a partition of public.p_tree_low for values from (0) to (50)`,
    );
    await admin.query(
      `create table public.p_tree_low_b partition of public.p_tree_low for values from (50) to (100)`,
    );
    await admin.query(
      `create table public.p_tree_high partition of public.p_tree for values from (100) to (200)`,
    );
    await install(target("p_tree"));
    await grantApp("p_tree");
    for (const leaf of ["p_tree_low_a", "p_tree_low_b", "p_tree_high"]) {
      await grantApp(leaf);
    }
    await admin.query(
      `insert into public.p_tree (id, title) values (1, 'a'), (2, 'b'), (60, 'c'), (61, 'd'), (150, 'e'), (151, 'f')`,
    );
    const worker = await open(target("p_tree"));
    await answer(worker, ["1", "2", "60", "61", "150", "151"], ["150"]);
    await clearQueue("p_tree");
    // A key changed within a leaf: the trigger Postgres clones onto the leaf finds the root's tie.
    expect(await warned(app, `update public.p_tree set id = 3 where id = 1`)).toEqual([]);
    expect(await viewed("p_tree", 3)).toEqual(PENDING);
    expect(await queued("p_tree")).toEqual(["3"]);
    // A key change that moves the row to another partition, onto a key whose answers stayed
    // behind: Postgres deletes the row from one leaf and inserts it into another, firing no update
    // trigger and neither statement trigger. The capture queues it under its new key, the insert
    // trigger (per row on a partitioned table) cleans that key, and its old key's side row is prune's.
    await admin.query(
      `insert into facetdb.p_tree_answers (id, is_scam, facetdb_status, facetdb_reviewed) values (160, true, 'done', true)`,
    );
    await clearQueue("p_tree");
    expect(await warned(app, `update public.p_tree set id = 160 where id = 60`)).toEqual([]);
    expect(await viewed("p_tree", 160)).toEqual(PENDING);
    expect(await queued("p_tree")).toEqual(["160"]);
    expect(await sideKeys("p_tree")).toContain("60");
    expect(await prunes("p_tree")).toEqual(["60"]);
    // An upsert that ends as an update of record 150 is no insert: its answers and its reviewed
    // flag stay.
    await asApp(
      `insert into public.p_tree (id, title) values (150, 'again') on conflict (id) do update set title = excluded.title`,
    );
    expect(await viewed("p_tree", 150)).toEqual({
      is_scam: true,
      facetdb_status: "pending",
      facetdb_reviewed: true,
    });
    // A delete on the root goes; one aimed at a leaf fires no statement trigger, and leaves the
    // row for prune, but a record inserted on the leaf under that key starts with none of it.
    await asApp(`delete from public.p_tree where id = 2`);
    expect(await sideKeys("p_tree")).not.toContain("2");
    await asApp(`delete from public.p_tree_low_b where id = 61`);
    expect(await sideKeys("p_tree")).toContain("61");
    await asApp(`insert into public.p_tree_low_b (id, title) values (61, 'again')`);
    expect(await viewed("p_tree", 61)).toEqual(PENDING);
    // A truncate aimed at a leaf fires nothing, and is prune's; on the root, the side table empties.
    await asApp(`truncate public.p_tree_high`);
    expect(await sideKeys("p_tree")).toContain("151");
    expect(await failure(() => admin.query(`truncate only public.p_tree`))).toBe(
      "cannot truncate only a partitioned table",
    );
    await asApp(`truncate public.p_tree`);
    expect(await sideKeys("p_tree")).toEqual([]);
  });
});

describe("the capture finds a key of a type named outside pg_catalog by the side key's index", () => {
  it("a domain, an enum and citext in public: the capture's update uses the equality form", async () => {
    await admin.query(`create domain public.listing_id as bigint`);
    await admin.query(`create type public.mood as enum ('calm', 'busy')`);
    const types: (readonly [table: string, type: string, key: string])[] = [
      ["c_domain", "public.listing_id", "7"],
      ["c_enum", "public.mood", "calm"],
    ];
    const citext =
      (await admin.query(`select 1 from pg_catalog.pg_available_extensions where name = 'citext'`))
        .length > 0;
    if (citext) {
      await admin.query(`create extension if not exists citext with schema public`);
      types.push(["c_citext", "public.citext", "Key"]);
    } else {
      console.info("citext is not available on this server: its case is not run");
    }
    for (const [table, type, key] of types) {
      await customerTable(table, type);
      await install(target(table));
      await admin.query(`insert into public.${table} (id, title) values ($1, 'a')`, [key]);
      const scans = await sideScans(
        table,
        `update public.${table} set title = 'b' where id = '${key}'`,
      );
      expect({ table, ...scans }).toEqual({ table, seq: 0, idx: scans.idx });
      expect(scans.idx, table).toBeGreaterThan(0);
      // The delete trigger names the same operator: its join goes through the index too.
      expect({
        table,
        ...(await sideScans(table, `delete from public.${table} where id = '${key}'`)),
      }).toMatchObject({ table, seq: 0 });
    }
  });
});

describe("a record inserted under a key whose answers stayed behind starts with none", () => {
  it("by insert, insert … select, copy and merge; an upsert that updates a record keeps its answers and reviewed flag; a fresh key is queued once and pending, as before", async () => {
    await customerTable("i_new");
    await install(target("i_new"));
    await grantApp("i_new");
    await admin.query(`insert into public.i_new (id, title) values (1, 'a')`);
    await answer(await open(target("i_new")), ["1"], ["1"]);
    // Answers under keys 2 to 5 that no record has: what a delete made while the triggers did not
    // fire, a restore, or a worker's write landing just after a delete leaves behind.
    await admin.query(
      `insert into facetdb.i_new_answers (id, is_scam, facetdb_status, facetdb_reviewed)
       select g, true, 'done', true from generate_series(2, 5) g`,
    );
    await clearQueue("i_new");
    await asApp(`insert into public.i_new (id, title) values (2, 'a')`);
    await asApp(`insert into public.i_new (id, title) select 3, 'b'`);
    await copyAsApp("i_new", "4\tc\n");
    await asApp(
      `merge into public.i_new t using (values (5, 'd')) s(id, title) on t.id = s.id
        when not matched then insert (id, title) values (s.id, s.title)`,
    );
    for (const key of [2, 3, 4, 5]) {
      expect(await viewed("i_new", key), String(key)).toEqual(PENDING);
    }
    expect(await queued("i_new")).toEqual(["2", "3", "4", "5"]);
    // An upsert that ends as an update of record 1 is not an insert: its answers and its reviewed
    // flag stay (the capture marks it pending, as it marks any change of its state).
    await asApp(
      `insert into public.i_new (id, title) values (1, 'again') on conflict (id) do update set title = excluded.title`,
    );
    expect(await viewed("i_new", 1)).toEqual({
      is_scam: true,
      facetdb_status: "pending",
      facetdb_reviewed: true,
    });
    // A fresh key with nothing behind it: queued once and pending, exactly as before the trigger.
    await clearQueue("i_new");
    await asApp(`insert into public.i_new (id, title) values (6, 'fresh')`);
    expect(await viewed("i_new", 6)).toEqual(PENDING);
    expect(await queued("i_new")).toEqual(["6"]);
  });
});

describe("a record whose key changes starts fresh under its new key", () => {
  for (const onChange of ["reset", "keep"] as const) {
    it(`onChange ${onChange}: the old key's side row goes, the record reads pending under its new key and is queued; a record inserted later under the old key reads pending with no answer`, async () => {
      const table = `k_${onChange}`;
      await answered(table, 2, { onChange });
      await clearQueue(table);
      await asApp(`update public.${table} set id = 10 where id = 1`);
      expect(await sideKeys(table)).toEqual(["2"]);
      expect(await viewed(table, 10)).toEqual(PENDING);
      expect(await queued(table)).toEqual(["10"]);
      await asApp(`insert into public.${table} (id, title) values (1, 'another record')`);
      expect(await viewed(table, 1)).toEqual(PENDING);
    });
  }

  it("a key swap in one statement leaves neither record with the other's answers", async () => {
    await answered("k_swap", 2, { key: "primary key deferrable initially immediate" });
    await clearQueue("k_swap");
    await asApp(`update public.k_swap set id = case id when 1 then 2 when 2 then 1 end`);
    expect(await sideKeys("k_swap")).toEqual([]);
    expect(await viewed("k_swap", 1)).toEqual(PENDING);
    expect(await viewed("k_swap", 2)).toEqual(PENDING);
    expect(await queued("k_swap")).toEqual(["1", "2"]);
  });

  it("a key moved onto a key whose answers stayed behind takes none of them", async () => {
    await answered("k_onto", 2);
    // An orphan under key 5, as a delete made while the triggers did not fire leaves one.
    await admin.query(
      `insert into facetdb.k_onto_answers (id, is_scam, facetdb_status, facetdb_reviewed) values (5, true, 'done', true)`,
    );
    await asApp(`update public.k_onto set id = 5 where id = 1`);
    expect(await viewed("k_onto", 5)).toEqual(PENDING);
  });

  it("a statement that changes the key and the state queues the new key once and never the old", async () => {
    await answered("k_both", 2);
    await clearQueue("k_both");
    await asApp(`update public.k_both set id = 20, title = 'changed' where id = 1`);
    expect(await queued("k_both")).toEqual(["20"]);
    expect(await sideKeys("k_both")).toEqual(["2"]);
  });

  it("a key the customer's own BEFORE trigger changes counts too, though the statement never names the key", async () => {
    await answered("k_before", 2);
    await admin.query(`create function public.k_before_move() returns trigger language plpgsql as $$
begin
  if new.title = 'move' then
    new.id := new.id + 1000;
  end if;
  return new;
end $$`);
    await admin.query(
      `create trigger k_before_move before update on public.k_before for each row execute function public.k_before_move()`,
    );
    await clearQueue("k_before");
    await asApp(`update public.k_before set title = 'move' where id = 1`);
    expect(await sideKeys("k_before")).toEqual(["2"]);
    expect(await viewed("k_before", 1001)).toEqual(PENDING);
    // The capture fires before the customer's trigger (Postgres runs BEFORE triggers by name) and
    // queues the key it saw; the job of key 1 finds no record and asks nothing.
    expect(await queued("k_before")).toContain("1001");
  });

  it("an update that sets the key to its own value fires nothing", async () => {
    await answered("k_same", 1);
    await clearQueue("k_same");
    await asApp(`update public.k_same set id = id`);
    expect(await sideKeys("k_same")).toEqual(["1"]);
    expect(await queued("k_same")).toEqual([]);
  });
});

describe("the functions are the enqueue role's and touch only the side table tied to their table", () => {
  it("are security definer with an empty search path, owned by the enqueue role, executable by no one else (the capture's three functions too); the role holds delete and truncate on the side table and nothing more", async () => {
    await customerTable("s_rights");
    await install(target("s_rights"));
    const functions = await admin.query(
      `select p.proname::text as name, pg_catalog.pg_get_userbyid(p.proowner) as owner, p.prosecdef as definer,
              p.proconfig as config, has_function_privilege($1, p.oid, 'execute') as app_executes
         from pg_catalog.pg_proc p
        where p.pronamespace = 'facetdb'::regnamespace and p.prorettype = 'pg_catalog.trigger'::regtype
        order by 1`,
      [app],
    );
    expect(functions).toEqual(
      [
        "enqueue",
        "enqueue_keep",
        "enqueue_side",
        "side_delete",
        "side_insert",
        "side_rekey",
        "side_truncate",
      ].map((name) => ({
        name,
        owner: scratch.enqueueRole,
        definer: true,
        config: ['search_path=""'],
        app_executes: false,
      })),
    );
    const enqueuer = await admin.query(
      `select a.privilege_type::text as right from pg_catalog.pg_class c
        cross join lateral pg_catalog.aclexplode(c.relacl) a
        where c.oid = 'facetdb.s_rights_answers'::regclass
          and a.grantee = (select oid from pg_catalog.pg_roles where rolname = $1)
        order by 1`,
      [scratch.enqueueRole],
    );
    expect(enqueuer.map((row) => row["right"])).toEqual(["DELETE", "TRUNCATE"]);
    const columns = await admin.query(
      `select t.attname::text as column, a.privilege_type::text as right
         from pg_catalog.pg_attribute t cross join lateral pg_catalog.aclexplode(t.attacl) a
        where t.attrelid = 'facetdb.s_rights_answers'::regclass
          and a.grantee = (select oid from pg_catalog.pg_roles where rolname = $1)
        order by 1, 2`,
      [scratch.enqueueRole],
    );
    expect(columns).toEqual([
      { column: "facetdb_status", right: "SELECT" },
      { column: "facetdb_status", right: "UPDATE" },
      { column: "id", right: "SELECT" },
    ]);
  });

  it("no one but the enqueue role's members may attach them; attached to another table they touch nothing and warn; named a table outside facetdb or fired as another trigger, they stop", async () => {
    await answered("s_tied", 2);
    await customerTable("s_other");
    await admin.query(`insert into public.s_other (id, title) values (1, 'x'), (2, 'y')`);
    const attach = (name: string, fn: string, args: string, event = "delete") =>
      `create trigger ${name} after ${event} on public.s_other
         ${event === "delete" ? "referencing old table as facetdb_deleted for each statement" : "for each row"}
         execute function facetdb.${fn}(${args})`;
    // The application's role, even owning the table and reaching the schema (a reader of an
    // installed table does), holds no right to execute them, so it cannot attach them.
    await server.query(`alter table public.s_other owner to ${quoteIdent(app)}`);
    await admin.query(`grant usage on schema facetdb to ${quoteIdent(app)}`);
    expect(
      await failure(() =>
        asApp(attach("hostile", "side_delete", "'id', 'x', 'facetdb', 's_tied_answers'")),
      ),
    ).toBe("permission denied for function facetdb.side_delete");
    await admin.query(`revoke usage on schema facetdb from ${quoteIdent(app)}`);
    await server.query(`alter table public.s_other owner to ${quoteIdent(scratch.adminRole)}`);
    // The installing admin can: the function finds the side table tied to another table, touches
    // nothing of it, and warns.
    await admin.query(attach("hostile", "side_delete", "'id', 'x', 'facetdb', 's_tied_answers'"));
    expect(await warned(undefined, `delete from public.s_other where id = 1`)).toEqual([
      "FacetDB: facetdb.s_tied_answers is missing, not tied to public.s_other, or not writable by FacetDB, so the answers under the keys this delete touched were not cleaned; the delete went on. Run facetdb migrate, then facetdb migrate --prune.",
    ]);
    await admin.query(`drop trigger hostile on public.s_other`);
    // A table outside facetdb named as the side table: the customer's own table is never touched.
    await admin.query(attach("hostile", "side_delete", "'id', 'x', 'public', 's_tied'"));
    expect(await failure(() => admin.query(`delete from public.s_other where id = 2`))).toBe(
      "FacetDB: facetdb.side_delete runs only as the after-delete trigger FacetDB installs",
    );
    await admin.query(`drop trigger hostile on public.s_other`);
    // Fired as another trigger than the one installed: refused before anything is read.
    await admin.query(
      attach("hostile", "side_rekey", "'id', 'x', 'facetdb', 's_tied_answers'", "delete or update"),
    );
    expect(await failure(() => admin.query(`delete from public.s_other where id = 2`))).toBe(
      "FacetDB: facetdb.side_rekey runs only as the after-update trigger FacetDB installs",
    );
    await admin.query(`drop trigger hostile on public.s_other`);
    expect(await sideKeys("s_tied")).toEqual(["1", "2"]);
    expect(await admin.query(`select count(*)::int as n from public.s_tied`)).toEqual([{ n: 2 }]);
  });
});

/** FacetDB's trigger functions, each run as the enqueue role. */
const TRIGGER_FUNCTIONS = [
  "enqueue",
  "enqueue_keep",
  "enqueue_side",
  "side_insert",
  "side_delete",
  "side_truncate",
  "side_rekey",
] as const;
type TriggerFunction = (typeof TRIGGER_FUNCTIONS)[number];

/** How `fn` is fired when FacetDB installs it, as `create trigger <name> <this> execute …`. */
function firing(fn: TriggerFunction, table: string): string {
  switch (fn) {
    case "side_insert":
      return `after insert on ${table} referencing new table as facetdb_inserted for each statement`;
    case "side_delete":
      return `after delete on ${table} referencing old table as facetdb_deleted for each statement`;
    case "side_truncate":
      return `after truncate on ${table} for each statement`;
    case "side_rekey":
      return `after update on ${table} for each row`;
    default:
      return `before insert or update on ${table} for each row`;
  }
}

/** Statements on `table` that fire `fn`, about record `n`. */
function fires(fn: TriggerFunction, table: string, n: number): readonly string[] {
  const insert = `insert into ${table} (id, title) values (${n}, 't')`;
  switch (fn) {
    case "side_delete":
      return [insert, `delete from ${table} where id = ${n}`];
    case "side_truncate":
      return [insert, `truncate ${table}`];
    case "side_rekey":
      return [insert, `update ${table} set id = ${n + 100_000} where id = ${n}`];
    default:
      return [insert];
  }
}

describe("no trigger argument reaches SQL as text, and only the enqueue role's members may attach the functions", () => {
  it("the application's role, owning a table and holding what the install gives a reader (usage on facetdb), may attach none of the seven", async () => {
    await customerTable("h_src");
    // A reader of the table when it is installed: the install gives it usage on facetdb.
    await admin.query(`grant select on public.h_src to ${quoteIdent(app)}`);
    await install(target("h_src"));
    expect(
      await admin.query(`select has_schema_privilege($1, 'facetdb', 'usage') as usage`, [app]),
    ).toEqual([{ usage: true }]);
    await admin.query(`create table public.h_own (id integer primary key, title text)`);
    await server.query(`alter table public.h_own owner to ${quoteIdent(app)}`);
    const refusals: (string | undefined)[] = [];
    for (const fn of TRIGGER_FUNCTIONS) {
      refusals.push(
        await failure(() =>
          asApp(
            `create trigger h_try ${firing(fn, "public.h_own")}
               execute function facetdb.${fn}('id', 'x', 'facetdb', 'h_src_answers')`,
          ),
        ),
      );
    }
    expect(refusals).toEqual(
      TRIGGER_FUNCTIONS.map((fn) => `permission denied for function facetdb.${fn}`),
    );
    await server.query(`drop table public.h_own`);
  });

  it("an inline install made while public could execute the capture's functions keeps capturing, and the next migrate takes execute back, named in its plan", async () => {
    const inline: EngineTarget = { ...target("h_inline"), storage: "inline" };
    await customerTable("h_inline");
    await install(inline);
    // As every install before this change left them.
    await admin.query(
      `grant execute on function facetdb.enqueue(), facetdb.enqueue_keep() to public`,
    );
    const planned = await planInstall(inline);
    expect(planned.statements.map((statement) => statement.text)).toEqual(
      expect.arrayContaining([
        `revoke execute on function "facetdb"."enqueue"() from public`,
        `revoke execute on function "facetdb"."enqueue_keep"() from public`,
      ]),
    );
    await run(planned, inline);
    expect(
      await admin.query(
        `select p.proname::text as name, has_function_privilege('public', p.oid, 'execute') as public,
                has_function_privilege($1, p.oid, 'execute') as app
           from pg_catalog.pg_proc p
          where p.oid in ('facetdb.enqueue()'::regprocedure, 'facetdb.enqueue_keep()'::regprocedure)
          order by 1`,
        [app],
      ),
    ).toEqual([
      { name: "enqueue", public: false, app: false },
      { name: "enqueue_keep", public: false, app: false },
    ]);
    await grantApp("h_inline");
    await asApp(`insert into public.h_inline (id, title) values (1, 'a')`);
    expect(await queued("h_inline")).toEqual(["1"]);
    expect(await admin.query(`select facetdb_status from public.h_inline`)).toEqual([
      { facetdb_status: "pending" },
    ]);
  });

  it('enqueue_side attached with a raw operator("%2$s".=) and a payload table name runs none of the payload: the answers stay, the sentinel stays empty, the insert goes on', async () => {
    await answered("h_tied", 3);
    await admin.query(`create table public.h_sentinel (who text)`);
    await admin.query(`grant insert on public.h_sentinel to public`);
    // What the payload would do, as the enqueue role: say so, and delete another table's answers.
    await admin.query(`create function public.hp() returns boolean language sql as $$
  insert into public.h_sentinel values (current_user);
  delete from facetdb.h_tied_answers;
  select true $$`);
    // A table whose name, spliced raw where `%2$s` stood, closes the operator and calls the payload.
    const payload = `pg_catalog".=)'0'or public.hp()or'0'operator("pg_catalog`;
    await admin.query(
      `create table facetdb.${quoteIdent(payload)} (id text primary key, facetdb_status text)`,
    );
    await admin.query(`insert into facetdb.${quoteIdent(payload)} values ('a', 'done')`);
    await admin.query(
      `grant select, update on facetdb.${quoteIdent(payload)} to ${quoteIdent(scratch.enqueueRole)}`,
    );
    await admin.query(
      `create table public.h_host (id text primary key, title text, facetdb_status text)`,
    );
    await admin.query(
      `create trigger h_attack before insert on public.h_host for each row
         execute function facetdb.enqueue_side('id', 'h:', 'facetdb', ${quoteLiteral(payload)}, '', 'operator("%2$s".=)')`,
    );
    expect(
      await failure(() => admin.query(`insert into public.h_host (id, title) values ('k1', 't')`)),
    ).toBeUndefined();
    expect(await admin.query(`select who from public.h_sentinel`)).toEqual([]);
    expect(await sideKeys("h_tied")).toEqual(["1", "2", "3"]);
    expect(await viewed("h_tied", 2)).toEqual({
      is_scam: true,
      facetdb_status: "done",
      facetdb_reviewed: false,
    });
  });

  it("a quote, a semicolon, a comment and a % in every argument of every function change nothing: each reaches SQL only as a name or a value, and the function goes on, warns, or stops naming it", async () => {
    await answered("h_args", 2);
    await admin.query(`create table public.h_sentinel2 (n integer)`);
    await admin.query(
      `create table public.h_fire (id integer primary key, title text, facetdb_status text)`,
    );
    const hostile = [`x"'; drop table public.h_sentinel2; -- %1$s %s %I /*`, `operator("%2$s".=)`];
    const statement = { side_insert: "insert", side_delete: "delete", side_truncate: "truncate" };
    /** What `fn` does with `text` as its argument `at`, every other argument as installed. */
    const expected = (fn: TriggerFunction, at: number, text: string): string => {
      if (fn.startsWith("enqueue")) {
        if (fn === "enqueue_side" && at === 2) {
          return "stopped: FacetDB: facetdb.enqueue_side runs only as the trigger FacetDB installs";
        }
        if (at === 0) {
          return `stopped: column "${text}" not found in data type public.h_fire`;
        }
        return fn === "enqueue_side" && at === 3
          ? `stopped: relation "facetdb.${text}" does not exist`
          : "went on";
      }
      const event = fn === "side_rekey" ? "update" : statement[fn as keyof typeof statement];
      return at === 2
        ? `stopped: FacetDB: facetdb.${fn} runs only as the after-${event} trigger FacetDB installs`
        : `warned: ${uncleaned("h_fire", event, `facetdb.${at === 3 ? text : "h_args_answers"}`)}`;
    };
    const outcomes: string[] = [];
    const expectations: string[] = [];
    let n = 0;
    for (const fn of TRIGGER_FUNCTIONS) {
      for (const text of hostile) {
        for (let at = 0; at < 6; at += 1) {
          const args = ["id", "h:", "facetdb", "h_args_answers", "23", ""];
          args[at] = text;
          await admin.query(
            `create trigger h_hostile ${firing(fn, "public.h_fire")}
               execute function facetdb.${fn}(${args.map(quoteLiteral).join(", ")})`,
          );
          n += 1;
          let outcome: string;
          try {
            const warnings = await warned(undefined, ...fires(fn, "public.h_fire", n));
            outcome = warnings.length === 0 ? "went on" : `warned: ${warnings.join(" | ")}`;
          } catch (error) {
            outcome = `stopped: ${error instanceof Error ? error.message : String(error)}`;
          }
          await admin.query(`drop trigger h_hostile on public.h_fire`);
          outcomes.push(`${fn} ${hostile.indexOf(text)}@${at}: ${outcome}`);
          expectations.push(`${fn} ${hostile.indexOf(text)}@${at}: ${expected(fn, at, text)}`);
        }
      }
    }
    expect(outcomes).toEqual(expectations);
    expect(
      await admin.query(`select to_regclass('public.h_sentinel2') is not null as kept`),
    ).toEqual([{ kept: true }]);
    expect(await sideKeys("h_args")).toEqual(["1", "2"]);
    expect(await viewed("h_args", 1)).toEqual({
      is_scam: true,
      facetdb_status: "done",
      facetdb_reviewed: false,
    });
  });

  it("a wrong operator or another type's oid among the arguments: the functions compare by the key's own equality from the catalog, through the side key's index", async () => {
    await answered("h_op", 3);
    const prefix = queueKeyPrefix({ schema: "public", table: "h_op" });
    // The installed delete trigger, again, with `<>` where an operator once went and text's oid.
    await admin.query(`drop trigger facetdb_h_op_del on public.h_op`);
    await admin.query(
      `create trigger facetdb_h_op_del after delete on public.h_op
         referencing old table as facetdb_deleted for each statement
         execute function facetdb.side_delete('id', ${quoteLiteral(prefix)}, 'facetdb', 'h_op_answers', '25', 'operator(pg_catalog.<>)')`,
    );
    await asApp(`delete from public.h_op where id = 1`);
    expect(await sideKeys("h_op")).toEqual(["2", "3"]);
    // The capture with a type oid that no longer matches (a dump and restore renumbers a user
    // type): it asks the catalog, and still compares in the key's type, by the index.
    const [capture] = await admin.query(
      `select t.tgname::text as name, pg_catalog.pg_get_triggerdef(t.oid) as definition
         from pg_catalog.pg_trigger t
        where t.tgrelid = 'public.h_op'::regclass and t.tgfoid = 'facetdb.enqueue_side'::regproc`,
    );
    const definition = String(capture?.["definition"]);
    const equality = await oidOf(`'pg_catalog.=(integer, integer)'::regoperator`);
    expect(definition).toContain(`'h_op_answers', '23', '${equality}')`);
    await admin.query(`drop trigger ${quoteIdent(String(capture?.["name"]))} on public.h_op`);
    const unequal = await oidOf(`'pg_catalog.<>(integer, integer)'::regoperator`);
    await admin.query(
      definition.replace(
        `'h_op_answers', '23', '${equality}')`,
        `'h_op_answers', '25', '${unequal}')`,
      ),
    );
    const scans = await sideScans("h_op", `update public.h_op set title = 'b' where id = 2`);
    expect(scans).toEqual({ seq: 0, idx: scans.idx });
    expect(scans.idx).toBeGreaterThan(0);
    expect(await viewed("h_op", 2)).toEqual({
      is_scam: true,
      facetdb_status: "pending",
      facetdb_reviewed: false,
    });
    expect(await viewed("h_op", 3)).toMatchObject({ facetdb_status: "done" });
  });

  it("a key of an extension's type (citext) given another operator's oid: the capture confirms none but the type's btree equality, and marks only its own record", async () => {
    const citext =
      (await admin.query(`select 1 from pg_catalog.pg_available_extensions where name = 'citext'`))
        .length > 0;
    if (!citext) {
      console.info("citext is not available on this server: its case is not run");
      return;
    }
    await admin.query(`create extension if not exists citext with schema public`);
    await answered("h_ci", 3, { keyType: "public.citext" });
    const [capture] = await admin.query(
      `select t.tgname::text as name, pg_catalog.pg_get_triggerdef(t.oid) as definition
         from pg_catalog.pg_trigger t
        where t.tgrelid = 'public.h_ci'::regclass and t.tgfoid = 'facetdb.enqueue_side'::regproc`,
    );
    const definition = String(capture?.["definition"]);
    const equality = await oidOf(`'public.=(public.citext, public.citext)'::regoperator`);
    expect(definition).toContain(`'${equality}')`);
    for (const operator of [
      `'public.<>(public.citext, public.citext)'::regoperator`,
      `'public.<(public.citext, public.citext)'::regoperator`,
      `'pg_catalog.=(text, text)'::regoperator`,
    ]) {
      await admin.query(`drop trigger ${quoteIdent(String(capture?.["name"]))} on public.h_ci`);
      await admin.query(definition.replace(`'${equality}')`, `'${await oidOf(operator)}')`));
      const scans = await sideScans("h_ci", `update public.h_ci set title = 'b' where id = '2'`);
      expect({ operator, ...scans }).toEqual({ operator, seq: 0, idx: scans.idx });
      expect(await viewed("h_ci", 1), operator).toMatchObject({ facetdb_status: "done" });
      expect(await viewed("h_ci", 2), operator).toMatchObject({ facetdb_status: "pending" });
      expect(await viewed("h_ci", 3), operator).toMatchObject({ facetdb_status: "done" });
    }
  });
});

/** The oid an expression (a `regoperator` literal) names, as text. */
async function oidOf(expression: string): Promise<string> {
  return String((await admin.query(`select (${expression})::oid::text as oid`))[0]?.["oid"]);
}

/** The warning when the side table cannot be cleaned, for one table and one kind of statement. */
const uncleaned = (table: string, statement: string, side = `facetdb.${table}_answers`) =>
  `FacetDB: ${side} is missing, not tied to public.${table}, or not writable by FacetDB, so the answers under the keys this ${statement} touched were not cleaned; the ${statement} went on. Run facetdb migrate, then facetdb migrate --prune.`;

async function rows(table: string): Promise<number> {
  return Number(
    (await admin.query(`select count(*)::int as n from public.${quoteIdent(table)}`))[0]?.["n"],
  );
}

describe("nothing of FacetDB's stops the customer's statement", () => {
  it("the enqueue role lost its right to delete: the delete, the insert and the key update go on and warn; the side rows stay", async () => {
    await answered("n_right", 3);
    await admin.query(
      `revoke delete on facetdb.n_right_answers from ${quoteIdent(scratch.enqueueRole)}`,
    );
    expect(await warned(app, `delete from public.n_right where id = 1`)).toEqual([
      uncleaned("n_right", "delete"),
    ]);
    expect(await rows("n_right")).toBe(2);
    expect(await sideKeys("n_right")).toEqual(["1", "2", "3"]);
    expect(await warned(app, `insert into public.n_right (id, title) values (1, 'again')`)).toEqual(
      [uncleaned("n_right", "insert")],
    );
    expect(await warned(app, `update public.n_right set id = 30 where id = 3`)).toEqual([
      uncleaned("n_right", "update"),
    ]);
    expect(await rows("n_right")).toBe(3);
    expect(await sideKeys("n_right")).toEqual(["1", "2", "3"]);
  });

  it("the enqueue role lost one column's right on the queue: the key update goes on and warns", async () => {
    await answered("n_queue", 2);
    await admin.query(
      `revoke update (claimed_by) on facetdb.jobs from ${quoteIdent(scratch.enqueueRole)}`,
    );
    try {
      expect(await warned(app, `update public.n_queue set id = 20 where id = 2`)).toEqual([
        uncleaned("n_queue", "update"),
      ]);
      expect(await rows("n_queue")).toBe(2);
    } finally {
      await admin.query(
        `grant update (claimed_by) on facetdb.jobs to ${quoteIdent(scratch.enqueueRole)}`,
      );
    }
  });

  it("the side table is missing: the insert and the truncate go on and warn", async () => {
    // onChange keep: its capture never reads the side table, so only the triggers here meet it.
    await answered("n_gone", 2, { onChange: "keep" });
    await admin.query(`alter table facetdb.n_gone_answers rename to n_gone_away`);
    expect(await warned(app, `insert into public.n_gone (id, title) values (3, 'c')`)).toEqual([
      uncleaned("n_gone", "insert"),
    ]);
    expect(await warned(app, `truncate public.n_gone`)).toEqual([uncleaned("n_gone", "truncate")]);
    expect(await rows("n_gone")).toBe(0);
    expect(await admin.query(`select count(*)::int as n from facetdb.n_gone_away`)).toEqual([
      { n: 2 },
    ]);
  });

  it("the read policy dropped and the table renamed, so nothing ties them: the delete and the insert go on and warn", async () => {
    await answered("n_untied", 2);
    await admin.query(`drop view public.n_untied_with_answers`);
    await admin.query(`drop policy facetdb_side_reads on facetdb.n_untied_answers`);
    await admin.query(`alter table public.n_untied rename to n_untied_renamed`);
    expect(await warned(app, `delete from public.n_untied_renamed where id = 1`)).toEqual([
      uncleaned("n_untied_renamed", "delete", "facetdb.n_untied_answers"),
    ]);
    expect(
      await warned(app, `insert into public.n_untied_renamed (id, title) values (3, 'c')`),
    ).toEqual([uncleaned("n_untied_renamed", "insert", "facetdb.n_untied_answers")]);
    expect(await rows("n_untied_renamed")).toBe(2);
    expect(await sideKeys("n_untied")).toEqual(["1", "2"]);
  });

  it("the read policy dropped alone (to change the key's type): the mark ties them and the answers still go, without a warning", async () => {
    await answered("n_mark", 3);
    await admin.query(`drop view public.n_mark_with_answers`);
    await admin.query(`drop policy facetdb_side_reads on facetdb.n_mark_answers`);
    expect(await warned(app, `delete from public.n_mark where id = 1`)).toEqual([]);
    expect(await sideKeys("n_mark")).toEqual(["2", "3"]);
    expect(await warned(app, `update public.n_mark set id = 30 where id = 3`)).toEqual([]);
    expect(await sideKeys("n_mark")).toEqual(["2"]);
  });
});

/** The tables the side table's read policy reads, by oid, as `schema.table`. */
async function reads(side: string): Promise<readonly string[]> {
  const rows = await admin.query(
    `select distinct format('%s.%s', rn.nspname, r.relname) as name
       from pg_catalog.pg_policy p
       join pg_catalog.pg_depend d on d.classid = 'pg_catalog.pg_policy'::regclass and d.objid = p.oid
        and d.refclassid = 'pg_catalog.pg_class'::regclass and d.refobjid <> p.polrelid
       join pg_catalog.pg_class r on r.oid = d.refobjid
       join pg_catalog.pg_namespace rn on rn.oid = r.relnamespace
      where p.polrelid = format('facetdb.%I', $1::text)::regclass and p.polname = 'facetdb_side_reads'
      order by 1`,
    [side],
  );
  return rows.map((row) => String(row["name"]));
}

async function sideKeyType(table: string): Promise<unknown> {
  return (
    await admin.query(
      `select format_type(atttypid, atttypmod) as type from pg_catalog.pg_attribute
        where attrelid = format('facetdb.%I', $1::text)::regclass and attname = 'id'`,
      [`${table}_answers`],
    )
  )[0]?.["type"];
}

async function tied(table: string): Promise<boolean> {
  const facts = await readSideTable(
    admin.query,
    "facetdb",
    { schema: "public", table },
    "facetdb_status",
  );
  return sideTableTied(facts, { schema: "public", table });
}

describe("migrate makes the side key follow the table's key type", () => {
  it("the customer's sequence: drop the view and the read policy, change the key's type, run migrate; the side key follows, the tie holds, a key past 2^31 is written; grants on the view go with it unless the role reads the table", async () => {
    await answered("m_big", 1);
    const reader = `${app}`;
    await admin.query(`grant select on public.m_big_with_answers to ${quoteIdent(viewer)}`);
    await admin.query(`grant select on public.m_big_with_answers to ${quoteIdent(reader)}`);
    // While FacetDB's view, read policy and re-key trigger stand, Postgres refuses the change,
    // naming each in turn: the customer drops the three (migrate makes them again).
    const change = `alter table public.m_big alter column id type bigint`;
    expect(await failure(() => admin.query(change))).toBe(
      "cannot alter type of a column used by a view or rule",
    );
    await admin.query(`drop view public.m_big_with_answers`);
    expect(await failure(() => admin.query(change))).toBe(
      "cannot alter type of a column used in a trigger definition",
    );
    await admin.query(`drop trigger facetdb_m_big_key on public.m_big`);
    expect(await failure(() => admin.query(change))).toBe(
      "cannot alter type of a column used in a policy definition",
    );
    await admin.query(`drop policy facetdb_side_reads on facetdb.m_big_answers`);
    await admin.query(change);
    // Until migrate runs, a deleted record's answers still go (the mark ties the side table).
    await asApp(
      `insert into public.m_big (id, title) values (2, 'b')`,
      `delete from public.m_big where id = 2`,
    );
    const planned = await planInstall(target("m_big"));
    expect(planned.notes).toContain(
      "facetdb.m_big_answers: its key id becomes bigint, as public.m_big's is, which rewrites the side table while public.m_big takes no reads or writes, until the install ends.",
    );
    const printed = engine.render(planned);
    expect(printed).toContain(
      `alter table "facetdb"."m_big_answers" alter column "id" type bigint using ("id"::text)::bigint`,
    );
    // The tie is checked, then the policy dropped, then the key changed: in that order.
    const at = (text: string) => printed.indexOf(text);
    expect(at("as the plan showed")).toBeLessThan(at(`drop policy if exists "facetdb_side_reads"`));
    expect(at(`drop policy if exists "facetdb_side_reads"`)).toBeLessThan(
      at(`alter column "id" type bigint`),
    );
    // The whole list, so a failure shows it (or why it could not be made). The list reads the
    // catalog under a one-second lock timeout and may come back unlisted while other files load
    // the server: planned again until it is made.
    expect(await lockList(planned, target("m_big"))).toMatchObject({
      listed: expect.arrayContaining([
        expect.objectContaining({
          step: "install",
          table: "facetdb.m_big_answers",
          mode: "no reads or writes",
        }),
      ]),
    });
    await run(planned, target("m_big"));
    expect(await sideKeyType("m_big")).toBe("bigint");
    expect(
      await admin.query(
        `select tgname::text as name from pg_catalog.pg_trigger where tgrelid = 'public.m_big'::regclass and tgname = 'facetdb_m_big_key'`,
      ),
    ).toEqual([{ name: "facetdb_m_big_key" }]);
    expect(await reads("m_big_answers")).toEqual(["public.m_big"]);
    expect(await tied("m_big")).toBe(true);
    expect(await viewed("m_big", 1)).toEqual({
      is_scam: true,
      facetdb_status: "done",
      facetdb_reviewed: false,
    });
    await admin.query(`insert into public.m_big (id, title) values (3000000000, 'big')`);
    await answer(await open(target("m_big")), ["3000000000"]);
    expect(await viewed("m_big", 3000000000)).toMatchObject({ facetdb_status: "done" });
    // Dropping the view dropped its grants: a role that reads the table gets the view back.
    const grants = await admin.query(
      `select has_table_privilege($1, 'public.m_big_with_answers', 'select') as viewer,
              has_table_privilege($2, 'public.m_big_with_answers', 'select') as reader`,
      [viewer, reader],
    );
    expect(grants).toEqual([{ viewer: false, reader: true }]);
    // A second migrate finds nothing to align.
    expect(engine.render(await planInstall(target("m_big")))).not.toContain(
      `alter column "id" type`,
    );
  });

  it("an integer side key under a bigint table (an install by an earlier version) fails the worker's write past 2^31 until the next migrate aligns it, with the read policy dropped and made again", async () => {
    await answered("m_old", 1, { keyType: "bigint" });
    // What a migrate in an earlier version left: the side key integer, the read policy standing.
    await admin.query(`drop view public.m_old_with_answers`);
    await admin.query(`drop policy facetdb_side_reads on facetdb.m_old_answers`);
    await admin.query(`alter table facetdb.m_old_answers alter column id type integer`);
    await admin.query(
      `create policy facetdb_side_reads on facetdb.m_old_answers for select using (exists (select 1 from public.m_old s where s.id = m_old_answers.id))`,
    );
    await admin.query(`insert into public.m_old (id, title) values (3000000000, 'big')`);
    const worker = await open(target("m_old"));
    const { rows } = await worker.read(["3000000000"]);
    expect(await failure(() => worker.write("3000000000", DONE, rows[0]?.hash ?? ""))).toBe(
      "integer out of range",
    );
    await install(target("m_old"));
    expect(await sideKeyType("m_old")).toBe("bigint");
    expect(await tied("m_old")).toBe(true);
    await answer(worker, ["3000000000"]);
  });

  it("a key that would not fit the narrower type: refused in words before anything runs, and inside the script when it appears after the plan, rolled back with the read policy in place", async () => {
    await answered("m_narrow", 1, { keyType: "bigint" });
    await admin.query(`drop view public.m_narrow_with_answers`);
    await admin.query(`drop policy facetdb_side_reads on facetdb.m_narrow_answers`);
    await admin.query(`drop trigger facetdb_m_narrow_key on public.m_narrow`);
    await admin.query(`alter table public.m_narrow alter column id type integer`);
    // The policy back by hand, as it reads (int = bigint holds), so the rollback has one to keep.
    await admin.query(
      `create policy facetdb_side_reads on facetdb.m_narrow_answers for select using (exists (select 1 from public.m_narrow s where s.id = m_narrow_answers.id))`,
    );
    const planned = await planInstall(target("m_narrow"));
    // A side row past 2^31 appears after the plan (an orphan written by hand here).
    await admin.query(
      `insert into facetdb.m_narrow_answers (id, facetdb_status, facetdb_reviewed) values (3000000000, 'done', false)`,
    );
    const words = keyMisfit("public.m_narrow", "facetdb.m_narrow_answers", "integer");
    const result = await engine.run(target("m_narrow"), planned, scratch.url, {
      ...deps,
      workerPassword: PASSWORD,
    });
    expect(
      result.stopped !== undefined && "refusal" in result.stopped
        ? result.stopped.refusal
        : result.stopped,
    ).toMatchObject({ code: "migrate-refused", message: words });
    expect(await sideKeyType("m_narrow")).toBe("bigint");
    expect(await reads("m_narrow_answers")).toEqual(["public.m_narrow"]);
    expect(await sideKeys("m_narrow")).toEqual(["1", "3000000000"]);
    // Planned again, the refusal comes before anything runs.
    const refused = await engine.planInstall(target("m_narrow"), scratch.url, {
      ...deps,
      workerPassword: PASSWORD,
    });
    expect(refused.ok ? "planned" : refused.refusal.message).toBe(words);
  });

  it("text to uuid: the side key follows when every key reads back the same; an upper-case key is refused", async () => {
    const lower = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";
    await customerTable("m_uuid", "text");
    await install(target("m_uuid"));
    await admin.query(`insert into public.m_uuid (id, title) values ($1, 'a')`, [lower]);
    await answer(await open(target("m_uuid")), [lower]);
    await admin.query(`drop view public.m_uuid_with_answers`);
    await admin.query(`drop policy facetdb_side_reads on facetdb.m_uuid_answers`);
    await admin.query(`drop trigger facetdb_m_uuid_key on public.m_uuid`);
    await admin.query(`alter table public.m_uuid alter column id type uuid using id::uuid`);
    await install(target("m_uuid"));
    expect(await sideKeyType("m_uuid")).toBe("uuid");
    expect(await viewed("m_uuid", lower)).toMatchObject({ is_scam: true, facetdb_status: "done" });

    await customerTable("m_upper", "text");
    await install(target("m_upper"));
    const upper = lower.toUpperCase();
    await admin.query(`insert into public.m_upper (id, title) values ($1, 'a')`, [upper]);
    await answer(await open(target("m_upper")), [upper]);
    await admin.query(`drop view public.m_upper_with_answers`);
    await admin.query(`drop policy facetdb_side_reads on facetdb.m_upper_answers`);
    await admin.query(`drop trigger facetdb_m_upper_key on public.m_upper`);
    await admin.query(`alter table public.m_upper alter column id type uuid using id::uuid`);
    const refused = await engine.planInstall(target("m_upper"), scratch.url, {
      ...deps,
      workerPassword: PASSWORD,
    });
    expect(refused.ok ? "planned" : refused.refusal.message).toBe(
      keyMisfit("public.m_upper", "facetdb.m_upper_answers", "uuid"),
    );
    expect(await sideKeyType("m_upper")).toBe("text");
  });

  it("integer to text: the application's inserts and updates go on between the change and migrate, and migrate aligns the side key", async () => {
    await answered("m_text", 2);
    await admin.query(`drop view public.m_text_with_answers`);
    await admin.query(`drop trigger facetdb_m_text_key on public.m_text`);
    await admin.query(`drop policy facetdb_side_reads on facetdb.m_text_answers`);
    await admin.query(`alter table public.m_text alter column id type text`);
    // The capture compares the keys as text while their types differ: nothing fails.
    await asApp(
      `insert into public.m_text (id, title) values ('3', 'c'), ('a-key', 'd')`,
      `update public.m_text set title = 'changed' where id = '1'`,
      `delete from public.m_text where id = '2'`,
    );
    expect(await sideKeys("m_text")).toEqual(["1"]);
    expect(
      await admin.query(`select facetdb_status from facetdb.m_text_answers where id = 1`),
    ).toEqual([{ facetdb_status: "pending" }]);
    // The capture's update took the text form: the side table read whole.
    expect(
      (await sideScans("m_text", `update public.m_text set title = 'again' where id = '1'`)).seq,
    ).toBeGreaterThan(0);
    await install(target("m_text"));
    expect(await sideKeyType("m_text")).toBe("text");
    expect(await tied("m_text")).toBe(true);
    // Aligned, it goes through the side key's index again.
    expect(
      await sideScans("m_text", `update public.m_text set title = 'once more' where id = '1'`),
    ).toMatchObject({ seq: 0 });
  });

  it("adds the triggers to an install that has none, and says once what they do", async () => {
    await answered("m_add", 1);
    for (const suffix of ["_ins", "_del", "_trn", "_key"]) {
      await admin.query(`drop trigger facetdb_m_add${suffix} on public.m_add`);
    }
    const planned = await install(target("m_add"));
    expect(planned.notes).toEqual([
      "public.m_add: a deleted record's answers go with it, a record whose key changes starts fresh under its new key, and a record inserted under a key that an earlier record used starts with no answers (the decision log keeps the earlier answers).",
      "public.m_add: that check adds about a quarter of a millisecond to each insert statement, a few percent to a bulk insert.",
    ]);
    await asApp(`delete from public.m_add where id = 1`);
    expect(await sideKeys("m_add")).toEqual([]);
    await admin.query(
      `insert into facetdb.m_add_answers (id, is_scam, facetdb_status, facetdb_reviewed) values (2, true, 'done', true)`,
    );
    await asApp(`insert into public.m_add (id, title) values (2, 'new')`);
    expect(await viewed("m_add", 2)).toEqual(PENDING);
    expect((await planInstall(target("m_add"))).notes).toEqual([]);
  });
});

describe("prune deletes what the triggers could not see", () => {
  it("with the triggers off, a deleted record's side row stays; prune names how many before it runs, then deletes them after checking the tie; the log is not touched", async () => {
    await answered("p_off", 3);
    await admin.query(`alter table public.p_off disable trigger facetdb_p_off_del`);
    await admin.query(`delete from public.p_off where id = 1`);
    await admin.query(`alter table public.p_off enable trigger facetdb_p_off_del`);
    // As pg_restore --disable-triggers and logical replication's apply run (a superuser's setting).
    await server.transaction(async (query) => {
      await query(`set local session_replication_role = replica`);
      await query(`delete from public.p_off where id = 2`);
    });
    expect(await sideKeys("p_off")).toEqual(["1", "2", "3"]);
    const planned = await engine.planPrune(target("p_off"), scratch.url, deps);
    if (!planned.ok) {
      throw new Error(planned.refusal.message);
    }
    expect(planned.plan.notes).toEqual([
      "facetdb.p_off_answers: the answers of 2 records that no longer exist are deleted (counted when this plan was made); the decision log keeps them.",
    ]);
    const printed = engine.render(planned.plan);
    const removal = `delete from "facetdb"."p_off_answers" a\n where not exists (select 1 from "public"."p_off" s where s."id" = a."id")`;
    expect(printed).toContain(removal);
    expect(printed.indexOf(`lock table "public"."p_off" in access share mode`)).toBeLessThan(
      printed.indexOf("as the plan showed"),
    );
    expect(printed.indexOf("as the plan showed")).toBeLessThan(printed.indexOf(removal));
    expect(printed).not.toContain("facetdb.decisions");
    await run(planned.plan, target("p_off"));
    expect(await sideKeys("p_off")).toEqual(["3"]);
    // Nothing left to prune: an empty plan.
    const again = await engine.planPrune(target("p_off"), scratch.url, deps);
    expect(again.ok && again.plan.statements).toEqual([]);
  });

  it("the limit: a record deleted and another inserted under its key while the triggers were off leave no orphan, and the new record shows the old one's answers", async () => {
    await answered("p_limit", 1);
    await server.transaction(async (query) => {
      await query(`set local session_replication_role = replica`);
      await query(`delete from public.p_limit where id = 1`);
      await query(`insert into public.p_limit (id, title) values (1, 'another record')`);
    });
    const planned = await engine.planPrune(target("p_limit"), scratch.url, deps);
    expect(planned.ok && planned.plan.statements).toEqual([]);
    expect(await viewed("p_limit", 1)).toMatchObject({ is_scam: true, facetdb_status: "done" });
  });
});

describe("uninstall names and removes the triggers and their functions", () => {
  it("names the five triggers, drops them, and the functions only once no trigger calls them", async () => {
    // A database of its own: the other tests' tables would keep the functions.
    const own = await createScratchDatabase();
    scratches.push(own);
    const ownAdmin = connectPostgres(own.url);
    clients.push(ownAdmin);
    const ownEngine = createPostgresEngine({
      connect: connectPostgres,
      pgHost: undefined,
      roleSuffix: own.roleSuffix,
    });
    const run = async (planned: EnginePlan, table: string) => {
      const result = await ownEngine.run(target(table), planned, own.url, {
        ...deps,
        workerPassword: PASSWORD,
      });
      expect(result.stopped, JSON.stringify(result.stopped)).toBeUndefined();
    };
    for (const table of ["u_one", "u_two"]) {
      await ownAdmin.query(`create table public.${table} (id integer primary key, title text)`);
      const planned = await ownEngine.planInstall(target(table), own.url, {
        ...deps,
        workerPassword: PASSWORD,
      });
      if (!planned.ok) {
        throw new Error(planned.refusal.message);
      }
      await run(planned.plan, table);
    }
    const uninstallOf = async (table: string) => {
      const planned = await ownEngine.planUninstall(target(table), own.url, {
        ...deps,
        purge: false,
        alsoUninstalling: [],
      });
      if (!planned.ok) {
        throw new Error(planned.refusal.message);
      }
      return planned.plan;
    };
    const first = await uninstallOf("u_one");
    expect(
      first.removes.filter((object) => object.kind === "trigger").map((object) => object.name),
    ).toEqual([
      "facetdb_u_one",
      "facetdb_u_one_ins",
      "facetdb_u_one_del",
      "facetdb_u_one_trn",
      "facetdb_u_one_key",
    ]);
    // u_two's triggers still call the functions: none goes.
    expect(first.removes.filter((object) => object.name.startsWith("facetdb.side_"))).toEqual([]);
    const printed = ownEngine.render(first);
    // Each trigger before the side table, the side table before the functions' cleanup.
    expect(printed.indexOf(`drop trigger if exists "facetdb_u_one_key"`)).toBeLessThan(
      printed.indexOf(`drop table "facetdb"."u_one_answers"`),
    );
    await run(first, "u_one");
    expect(
      await ownAdmin.query(
        `select tgname::text as name from pg_catalog.pg_trigger where tgrelid = 'public.u_one'::regclass`,
      ),
    ).toEqual([]);
    const last = await uninstallOf("u_two");
    expect(
      last.removes
        .filter((object) => object.kind === "function")
        .map((object) => object.name)
        .filter((name) => name.startsWith("facetdb.side_")),
    ).toEqual([
      "facetdb.side_delete",
      "facetdb.side_insert",
      "facetdb.side_rekey",
      "facetdb.side_truncate",
    ]);
    await run(last, "u_two");
    expect(
      await ownAdmin.query(
        `select p.proname::text as name from pg_catalog.pg_proc p
          where p.pronamespace = to_regnamespace('facetdb') and p.proname like 'side\\_%'`,
      ),
    ).toEqual([]);
  });

  it("refused for a new table under a renamed table's name, the renamed table's triggers keep working", async () => {
    await answered("u_ren", 3);
    await admin.query(`alter table public.u_ren rename to u_ren_old`);
    await customerTable("u_ren");
    await grantApp("u_ren");
    const planned = await engine.planUninstall(target("u_ren"), scratch.url, {
      ...deps,
      purge: false,
      alsoUninstalling: [],
    });
    expect(planned.ok).toBe(false);
    await asApp(`delete from public.u_ren_old where id = 1`);
    expect(await sideKeys("u_ren")).toEqual(["2", "3"]);
    await asApp(`update public.u_ren_old set id = 20 where id = 2`);
    expect(await sideKeys("u_ren")).toEqual(["3"]);
    await asApp(`truncate public.u_ren_old`);
    expect(await sideKeys("u_ren")).toEqual([]);
    // The new table's own writes never reach the old one's side table.
    await asApp(`insert into public.u_ren (id, title) values (5, 'new')`);
    expect(await sideKeys("u_ren")).toEqual([]);
  });
});
