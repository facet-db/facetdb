import type {
  Clock,
  DatabaseEngine,
  EngineDeps,
  EnginePlan,
  EngineTarget,
  OpenConnector,
  QuestionSet,
  RecordDecision,
} from "@facetdb/core";
import { SILENT_VOICE } from "@facetdb/core/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPostgresEngine } from "../engine/index.ts";
import { connectPostgres, quoteIdent, quoteTable, type SqlClient } from "../sql/index.ts";
import { createScratchDatabase, type ScratchDatabase } from "../testing/index.ts";
import { sideTableMark } from "./side-mark.ts";

/**
 * On a real Postgres: in side-table mode the side table holds no foreign key to the customer's
 * table, and its mark (its comment, naming the source's schema and table) is what ties it to its
 * source, with its read policy's dependency on the source's oid. The customer's TRUNCATE succeeds
 * while it stands; a change of any column's type and a plain drop of the table are still held by
 * FacetDB's view and read policy, never by a constraint; the application's role needs no right on
 * it. Uninstall drops a side table only when its mark names the source whole and its read policy
 * reads this very table, names it in the plan first, checks the tie again inside the script, and
 * leaves every other table in `facetdb` alone: a same-named table's of another schema, a customer's
 * with a look-alike comment, a renamed table's (its new name's too), and one from an earlier
 * version (refused, with words).
 */

const QUESTIONS: QuestionSet = {
  questions: [{ type: "noul", name: "is_scam", instructions: "Is this a scam?", stakes: "low" }],
  read: ["title"],
  model: "jev-1.14.0",
  thresholds: {},
};
const PROJECT = { id: "proj_unbound", name: "Unbound" } as const;
const PASSWORD = "a-long-random-password-for-side-table-unbound";
const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};
const deps: EngineDeps = { clock: realClock, allowInsecure: false, storeShared: true };

let scratch: ScratchDatabase;
let admin: SqlClient;
/**
 * The server's superuser on the scratch database: the application's role acting (`set role`, which
 * an admin that is not a superuser may not take for a role it did not make and take). Never a step
 * of FacetDB's.
 */
let server: SqlClient;
let engine: DatabaseEngine;
/** The application's role of the permission test: cluster-wide, so dropped in afterAll. */
let appRole: string;
const connectors: OpenConnector[] = [];
/** What beforeAll made, emptied in afterAll even when beforeAll stopped halfway. */
const clients: SqlClient[] = [];
const scratches: ScratchDatabase[] = [];

beforeAll(async () => {
  scratch = await createScratchDatabase();
  scratches.push(scratch);
  appRole = `app${scratch.roleSuffix}`;
  admin = connectPostgres(scratch.url);
  clients.push(admin);
  server = connectPostgres(scratch.superuserUrl);
  clients.push(server);
  engine = createPostgresEngine({
    connect: connectPostgres,
    pgHost: undefined,
    roleSuffix: scratch.roleSuffix,
  });
});

afterAll(async () => {
  for (const connector of connectors.splice(0)) {
    await connector.close();
  }
  for (const client of clients.splice(0)) {
    await client.close();
  }
  // The database first (its grants to the app role go with it), then the roles.
  for (const made of scratches.splice(0)) {
    await made.drop();
    await made.admin(`drop role if exists ${quoteIdent(appRole)}`);
    await made.admin(`drop role if exists ${quoteIdent(`${appRole}_none`)}`);
  }
});

function target(
  table: string,
  options: { readonly schema?: string; readonly storage?: "inline" | "side-table" } = {},
): EngineTarget {
  return {
    project: PROJECT,
    source: table,
    table,
    ...(options.schema === undefined ? {} : { schema: options.schema }),
    storage: options.storage ?? "side-table",
    onChange: "reset",
    questionSet: QUESTIONS,
  };
}

/** Creates the customer's table: an integer key, a title. */
async function customerTable(schema: string, table: string): Promise<void> {
  await admin.query(`create schema if not exists ${quoteIdent(schema)}`);
  await admin.query(
    `create table ${quoteTable({ schema, name: table })} (id integer primary key, title text)`,
  );
}

async function run(planned: EnginePlan, of: EngineTarget): Promise<void> {
  const result = await engine.run(of, planned, scratch.url, {
    ...deps,
    workerPassword: PASSWORD,
  });
  expect(result.stopped, JSON.stringify(result.stopped)).toBeUndefined();
}

/** `facetdb migrate`: plans and runs the install; a refusal is the test's failure. */
async function install(of: EngineTarget): Promise<void> {
  const planned = await engine.planInstall(of, scratch.url, { ...deps, workerPassword: PASSWORD });
  if (!planned.ok) {
    throw new Error(`install refused: ${planned.refusal.message}`);
  }
  await run(planned.plan, of);
}

/** `facetdb uninstall`'s plan (what the dry run prints), or the refusal's words. */
async function planUninstall(of: EngineTarget) {
  return engine.planUninstall(of, scratch.url, { ...deps, purge: false, alsoUninstalling: [] });
}

/** Plans the uninstall, checks the plan names exactly the side tables given, and runs it. */
async function uninstall(of: EngineTarget, sideTables: readonly string[]): Promise<string> {
  const planned = await planUninstall(of);
  if (!planned.ok) {
    throw new Error(`uninstall refused: ${planned.refusal.message}`);
  }
  expect(
    planned.plan.removes.filter((object) => object.kind === "side-table").map((o) => o.name),
  ).toEqual(sideTables);
  const printed = engine.render(planned.plan);
  await run(planned.plan, of);
  return printed;
}

async function present(schema: string, name: string): Promise<boolean> {
  const rows = await admin.query(
    `select to_regclass(format('%I.%I', $1::text, $2::text)) is not null as present`,
    [schema, name],
  );
  return rows[0]?.["present"] === true;
}

async function markOf(name: string): Promise<unknown> {
  const rows = await admin.query(
    `select obj_description(format('facetdb.%I', $1::text)::regclass, 'pg_class') as mark`,
    [name],
  );
  return rows[0]?.["mark"];
}

/** Every constraint on the side table besides not-null, and every one that references the source. */
async function constraints(schema: string, table: string): Promise<readonly unknown[]> {
  return admin.query(
    `select contype::text as type from pg_catalog.pg_constraint
      where (conrelid = format('facetdb.%I', $2::text)::regclass
             or confrelid = format('%I.%I', $1::text, $3::text)::regclass)
        and contype <> 'n' order by 1`,
    [schema, `${table}_answers`, table],
  );
}

/** The worker's runtime connector for a source, under the worker login. */
async function open(of: EngineTarget): Promise<OpenConnector> {
  const connector = await engine.open(of, scratch.as(scratch.workerRole, PASSWORD), {
    ...deps,
    ...SILENT_VOICE,
    workerId: `unbound-${of.table}`,
  });
  connectors.push(connector);
  return connector;
}

const DONE: RecordDecision = {
  decisions: { is_scam: { kind: "decided", value: true, probabilityOrConfidence: 0.97 } },
  status: "done",
};

/** The worker answers each key: read, then the hash-guarded write; every write must land. */
async function answer(connector: OpenConnector, keys: readonly string[]): Promise<void> {
  const { rows } = await connector.read(keys);
  for (const key of keys) {
    const hash = rows.find((row) => row.key === key)?.hash ?? "";
    expect((await connector.write(key, DONE, hash)).written, key).toBe(true);
  }
}

/** The error a statement fails with (Postgres's message and detail), or undefined when it succeeds. */
async function failure(
  text: string,
): Promise<{ readonly message: string; readonly detail: string | undefined } | undefined> {
  try {
    await admin.query(text);
    return undefined;
  } catch (error) {
    const detail =
      typeof error === "object" && error !== null && "detail" in error
        ? String(error.detail)
        : undefined;
    return { message: error instanceof Error ? error.message : String(error), detail };
  }
}

describe("the side table holds no foreign key", () => {
  it("lets the customer TRUNCATE the table while the side table stands", async () => {
    await customerTable("public", "t_truncate");
    await install(target("t_truncate"));
    expect(await constraints("public", "t_truncate")).toEqual([{ type: "p" }]);
    expect(await markOf("t_truncate_answers")).toBe(
      sideTableMark({ schema: "public", table: "t_truncate" }),
    );
    await admin.query(`insert into public.t_truncate (id, title) values (1, 'a'), (2, 'b')`);
    await answer(await open(target("t_truncate")), ["1", "2"]);
    expect(await failure(`truncate public.t_truncate`)).toBeUndefined();
    expect(await admin.query(`select count(*)::int as n from public.t_truncate`)).toEqual([
      { n: 0 },
    ]);
    // The side table stands, emptied by the truncate trigger; the view shows no record.
    expect(await present("facetdb", "t_truncate_answers")).toBe(true);
    expect(await admin.query(`select id from facetdb.t_truncate_answers`)).toEqual([]);
    expect(await admin.query(`select id from public.t_truncate_with_answers`)).toEqual([]);
  });

  it("needs no right of the application's role on the side table", async () => {
    await customerTable("public", "t_app");
    await install(target("t_app"));
    await admin.query(`insert into public.t_app (id, title) values (1, 'a'), (2, 'b')`);
    await answer(await open(target("t_app")), ["1", "2"]);
    await scratch.admin(`create role ${quoteIdent(appRole)} nologin`);
    await admin.query(`grant usage on schema public to ${quoteIdent(appRole)}`);
    await admin.query(`grant all on public.t_app to ${quoteIdent(appRole)}`);
    expect(
      await admin.query(
        `select bool_or(has_table_privilege($1, 'facetdb.t_app_answers', p)) as any
           from unnest(array['select', 'insert', 'update', 'delete', 'truncate', 'references', 'trigger']) p`,
        [appRole],
      ),
    ).toEqual([{ any: false }]);
    await server.transaction(async (query) => {
      await query(`set local role ${quoteIdent(appRole)}`);
      await query(`insert into public.t_app (id, title) values (3, 'c')`);
      // A change of the state with onChange: reset puts the side row back to pending, as the
      // trigger's owner, never as the application.
      await query(`update public.t_app set title = 'changed' where id = 1`);
      await query(`delete from public.t_app where id = 2`);
    });
    expect(
      await admin.query(`select id, facetdb_status from facetdb.t_app_answers order by id`),
    ).toEqual([
      // The deleted record's answers went with it, as the trigger's owner.
      { id: 1, facetdb_status: "pending" },
    ]);
    await server.transaction(async (query) => {
      await query(`set local role ${quoteIdent(appRole)}`);
      await query(`truncate public.t_app`);
    });
    expect(await admin.query(`select count(*)::int as n from public.t_app`)).toEqual([{ n: 0 }]);
  });

  // The two below pin what still holds the customer's columns and a plain drop of the table once
  // the foreign key is gone: FacetDB's view (`select t.*`: every column) and the side table's read
  // policy (the key).
  it("a change of any column's type is held by FacetDB's view, and the key's by the read policy too, never by a constraint", async () => {
    await customerTable("public", "t_key");
    await install(target("t_key"));
    await admin.query(`insert into public.t_key (id, title) values (1, 'a')`);
    await answer(await open(target("t_key")), ["1"]);
    for (const change of [
      `alter table public.t_key alter column title type varchar(200)`,
      `alter table public.t_key drop column title`,
    ]) {
      expect((await failure(change))?.message, change).toMatch(
        /^cannot (alter type of a column used by a view or rule|drop column title of table t_key because other objects depend on it)$/,
      );
    }
    const bigint = `alter table public.t_key alter column id type bigint`;
    expect((await failure(bigint))?.message).toBe(
      "cannot alter type of a column used by a view or rule",
    );
    // The view is FacetDB's to drop: migrate makes it again. Then the re-key trigger and the read
    // policy hold it.
    await admin.query(`drop view public.t_key_with_answers`);
    expect((await failure(bigint))?.message).toBe(
      "cannot alter type of a column used in a trigger definition",
    );
    await admin.query(`drop trigger facetdb_t_key_key on public.t_key`);
    expect((await failure(bigint))?.message).toBe(
      "cannot alter type of a column used in a policy definition",
    );
    expect(await constraints("public", "t_key")).toEqual([{ type: "p" }]);
    await install(target("t_key"));
    expect(
      await admin.query(`select id, is_scam, facetdb_status from public.t_key_with_answers`),
    ).toEqual([{ id: 1, is_scam: true, facetdb_status: "done" }]);
  });

  it("an ORM's rebuild (create, copy, drop, rename) is held only by FacetDB's view and read policy; with cascade the side table stands and migrate ties the answers back", async () => {
    await customerTable("public", "t_orm");
    await install(target("t_orm"));
    await admin.query(`insert into public.t_orm (id, title) values (1, 'a'), (2, 'b')`);
    await answer(await open(target("t_orm")), ["1", "2"]);
    await admin.query(`create table public.t_orm_new (id integer primary key, title text)`);
    await admin.query(`insert into public.t_orm_new select id, title from public.t_orm`);
    const plain = await failure(`drop table public.t_orm`);
    expect(plain?.message).toBe("cannot drop table t_orm because other objects depend on it");
    // Every dependent Postgres names: the view and the policy, no constraint.
    expect(plain?.detail?.split("\n").sort()).toEqual([
      "policy facetdb_side_reads on table facetdb.t_orm_answers depends on table t_orm",
      "view t_orm_with_answers depends on table t_orm",
    ]);
    expect(await failure(`drop table public.t_orm cascade`)).toBeUndefined();
    expect(await failure(`alter table public.t_orm_new rename to t_orm`)).toBeUndefined();
    expect(await present("facetdb", "t_orm_answers")).toBe(true);
    // facetdb migrate: the trigger, the view and the read policy again; the answers join back.
    await install(target("t_orm"));
    expect(
      await admin.query(
        `select id, is_scam, facetdb_status from public.t_orm_with_answers order by id`,
      ),
    ).toEqual([
      { id: 1, is_scam: true, facetdb_status: "done" },
      { id: 2, is_scam: true, facetdb_status: "done" },
    ]);
    expect(
      await admin.query(
        `select policyname::text as name from pg_policies
          where schemaname = 'facetdb' and tablename = 't_orm_answers' order by 1`,
      ),
    ).toEqual([{ name: "facetdb_side_reads" }, { name: "facetdb_side_workers" }]);
    // The read policy made again reads the new table, by its oid: no adopted side table keeps a
    // policy reading another table.
    expect(await reads("t_orm_answers")).toEqual(["public.t_orm"]);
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

/** An insert and an update of the table's state succeed, and the answers of `key` are still there. */
async function stillServed(table: string, side: string, key: number): Promise<void> {
  const relation = quoteTable({ schema: "public", name: table });
  await admin.query(
    `insert into ${relation} (id, title) select coalesce(max(id), 0) + 1, 'new' from ${relation}`,
  );
  await admin.query(`update ${relation} set title = 'changed' where id = $1`, [key]);
  expect(
    await admin.query(`select is_scam from facetdb.${quoteIdent(side)} where id = $1`, [key]),
  ).toEqual([{ is_scam: true }]);
}

describe("the tie by oid: a table renamed away keeps its answers", () => {
  it("refuses uninstall, prune and migrate of a new table under the renamed one's name, and the renamed one keeps working", async () => {
    await customerTable("public", "r_swap");
    await install(target("r_swap"));
    await admin.query(`insert into public.r_swap (id, title) values (1, 'a')`);
    await answer(await open(target("r_swap")), ["1"]);
    // An archive, or a swap that stopped halfway: the table renamed, a new one under its name.
    await admin.query(`alter table public.r_swap rename to r_swap_old`);
    await customerTable("public", "r_swap");
    const words =
      "public.r_swap: facetdb.r_swap_answers holds the answers of public.r_swap_old (its read policy reads that table), not of this table. If public.r_swap_old was renamed from public.r_swap, rename it back first; nothing was changed.";
    const removal = await planUninstall(target("r_swap"));
    expect(removal.ok ? "planned" : removal.refusal.message).toBe(words);
    await stillServed("r_swap_old", "r_swap_answers", 1);
    const prune = await engine.planPrune(target("r_swap"), scratch.url, deps);
    expect(prune.ok ? "planned" : prune.refusal.message).toBe(words);
    await stillServed("r_swap_old", "r_swap_answers", 1);
    const migrate = await engine.planInstall(target("r_swap"), scratch.url, {
      ...deps,
      workerPassword: PASSWORD,
    });
    expect(migrate.ok ? "planned" : migrate.refusal.message).toBe(words);
    await stillServed("r_swap_old", "r_swap_answers", 1);
    expect(await reads("r_swap_answers")).toEqual(["public.r_swap_old"]);
    // Renamed back, the tie holds again and uninstall finds it.
    await admin.query(`drop table public.r_swap`);
    await admin.query(`alter table public.r_swap_old rename to r_swap`);
    await uninstall(target("r_swap"), ["facetdb.r_swap_answers"]);
    expect(await present("facetdb", "r_swap_answers")).toBe(false);
  });

  it("names the table a renamed source now is, when its old name is gone", async () => {
    await customerTable("public", "r_gone");
    await install(target("r_gone"));
    await admin.query(`alter table public.r_gone rename to r_gone_old`);
    const removal = await planUninstall(target("r_gone"));
    expect(removal.ok ? "planned" : removal.refusal.message).toBe(
      "public.r_gone does not exist, but its side table facetdb.r_gone_answers does, holding the answers of public.r_gone_old. If public.r_gone_old was renamed from public.r_gone, rename it back and run facetdb uninstall again.",
    );
    expect(await present("facetdb", "r_gone_answers")).toBe(true);
    await admin.query(`alter table public.r_gone_old rename to r_gone`);
    await uninstall(target("r_gone"), ["facetdb.r_gone_answers"]);
  });

  it("checks the tie again inside the script: a rename while the operator confirms drops nothing", async () => {
    await customerTable("public", "r_race");
    await install(target("r_race"));
    await admin.query(`insert into public.r_race (id, title) values (1, 'a')`);
    await answer(await open(target("r_race")), ["1"]);
    const planned = await planUninstall(target("r_race"));
    if (!planned.ok) {
      throw new Error(planned.refusal.message);
    }
    expect(engine.render(planned.plan)).toContain(`drop table "facetdb"."r_race_answers"`);
    // While the operator types the project's name back:
    await admin.query(`alter table public.r_race rename to r_race_old`);
    await customerTable("public", "r_race");
    const result = await engine.run(target("r_race"), planned.plan, scratch.url, {
      ...deps,
      workerPassword: PASSWORD,
    });
    expect(JSON.stringify(result.stopped)).toContain(
      "facetdb.r_race_answers no longer holds the answers of public.r_race as the plan showed: the table was renamed or replaced since. Run the command again for a new plan; nothing was changed",
    );
    expect(await present("facetdb", "r_race_answers")).toBe(true);
    expect(await present("public", "r_race_with_answers")).toBe(true);
    await stillServed("r_race_old", "r_race_answers", 1);
  });

  it("checks the tie again inside prune's script: a rename while it runs drops no column", async () => {
    const two: QuestionSet = {
      ...QUESTIONS,
      questions: [
        ...QUESTIONS.questions,
        { type: "noul", name: "is_spam", instructions: "Is this spam?", stakes: "low" },
      ],
    };
    await customerTable("public", "r_prune");
    await install({ ...target("r_prune"), questionSet: two });
    const planned = await engine.planPrune(target("r_prune"), scratch.url, deps);
    if (!planned.ok) {
      throw new Error(planned.refusal.message);
    }
    expect(engine.render(planned.plan)).toContain(`drop column "is_spam"`);
    await admin.query(`alter table public.r_prune rename to r_prune_old`);
    await customerTable("public", "r_prune");
    const result = await engine.run(target("r_prune"), planned.plan, scratch.url, deps);
    // (The run hides the URL's password in a driver's error; this server's is "facetdb".)
    expect(JSON.stringify(result.stopped)).toContain(
      ".r_prune_answers no longer holds the answers of public.r_prune as the plan showed",
    );
    expect(
      await admin.query(
        `select 1 from information_schema.columns
          where table_schema = 'facetdb' and table_name = 'r_prune_answers' and column_name = 'is_spam'`,
      ),
    ).toHaveLength(1);
  });
});

describe("uninstall ties a side table to its source by its mark alone", () => {
  it("finds the side table by its mark, names it in the plan first, and removes it", async () => {
    await customerTable("public", "u_found");
    await install(target("u_found"));
    await admin.query(`insert into public.u_found (id, title) values (1, 'a')`);
    const printed = await uninstall(target("u_found"), ["facetdb.u_found_answers"]);
    expect(printed).toContain(`drop table "facetdb"."u_found_answers"`);
    expect(await present("facetdb", "u_found_answers")).toBe(false);
    expect(await present("public", "u_found_with_answers")).toBe(false);
    expect(await admin.query(`select id, title from public.u_found`)).toEqual([
      { id: 1, title: "a" },
    ]);
  });

  it("never takes a same-named table's side table in another schema for this one's", async () => {
    await customerTable("sa", "items");
    await customerTable("sb", "items");
    await install(target("items", { schema: "sa" }));
    // A side-table install of sb.items is refused: the side table's mark names sa.items.
    const refused = await engine.planInstall(target("items", { schema: "sb" }), scratch.url, {
      ...deps,
      workerPassword: PASSWORD,
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.refusal.message).toBe(
        `sb.items: facetdb.items_answers is FacetDB's side table, but its mark names another table (sa.items). Two tables of one name cannot both keep their answers there: keep storage "inline" for this one, or rename one of the tables.`,
      );
    }
    await install(target("items", { schema: "sb", storage: "inline" }));
    const printed = await uninstall(target("items", { schema: "sb", storage: "inline" }), []);
    expect(printed).not.toContain("items_answers");
    expect(await markOf("items_answers")).toBe(sideTableMark({ schema: "sa", table: "items" }));
    await uninstall(target("items", { schema: "sa" }), ["facetdb.items_answers"]);
    expect(await present("facetdb", "items_answers")).toBe(false);
  });

  it("never drops a customer's table in facetdb that has a look-alike comment or the mark without a side table's shape", async () => {
    await customerTable("public", "u_like");
    await install(target("u_like", { storage: "inline" }));
    // The customer's own table at the side table's name, its comment the mark unquoted.
    await admin.query(`create table facetdb.u_like_answers (id integer primary key, note text)`);
    await admin.query(
      `comment on table facetdb.u_like_answers is 'facetdb side table of public.u_like'`,
    );
    const looksAlike = await planUninstall(target("u_like", { storage: "inline" }));
    expect(looksAlike.ok).toBe(true);
    if (looksAlike.ok) {
      expect(engine.render(looksAlike.plan)).not.toContain("u_like_answers");
      expect(
        looksAlike.plan.notes.find((note) => note.includes("not made by this FacetDB")),
      ).toContain("facetdb.u_like_answers");
    }
    // The exact mark on a table without FacetDB's status column: still not taken.
    await admin.query(
      `comment on table facetdb.u_like_answers is ${`'${sideTableMark({ schema: "public", table: "u_like" }).replaceAll("'", "''")}'`}`,
    );
    const misshapen = await planUninstall(target("u_like", { storage: "inline" }));
    expect(misshapen.ok).toBe(true);
    if (misshapen.ok) {
      expect(engine.render(misshapen.plan)).not.toContain("u_like_answers");
      expect(misshapen.plan.notes.join("\n")).toContain(
        `left in place: "facetdb"."u_like_answers" carries this table's mark but not a side table's key and status columns. Drop it yourself when sure: drop table "facetdb"."u_like_answers";`,
      );
      await run(misshapen.plan, target("u_like", { storage: "inline" }));
    }
    expect(await present("facetdb", "u_like_answers")).toBe(true);
    await admin.query(`drop table facetdb.u_like_answers`);
  });

  it("names a dropped table's side table and drops nothing; under the new name nothing is found", async () => {
    await customerTable("public", "u_renamed");
    await install(target("u_renamed"));
    await admin.query(`alter table public.u_renamed rename to u_moved`);
    // Under its new name the table has no owner row: nothing is planned, nothing dropped.
    const moved = await planUninstall(target("u_moved"));
    expect(moved.ok).toBe(false);
    expect(await present("facetdb", "u_renamed_answers")).toBe(true);
    // Dropped (with cascade: its view and the side table's read policy go too), nothing names it.
    await admin.query(`drop table public.u_moved cascade`);
    const old = await planUninstall(target("u_renamed"));
    expect(old.ok ? "planned" : old.refusal.message).toBe(
      `public.u_renamed does not exist, but its side table facetdb.u_renamed_answers does. If the table was renamed, rename it back and run facetdb uninstall again; if it was dropped, drop the side table yourself: drop table "facetdb"."u_renamed_answers";`,
    );
    expect(await present("facetdb", "u_renamed_answers")).toBe(true);
    await admin.query(`drop table facetdb.u_renamed_answers`);
  });

  it("keeps hostile names exact: quotes, apostrophes, dots, upper case, the longest names", async () => {
    // Two dotted spellings of one path: their side tables share a name, never a mark.
    await customerTable("a.b", "c");
    await customerTable("a", "c");
    await install(target("c", { schema: "a.b" }));
    await install(target("c", { schema: "a", storage: "inline" }));
    // Uninstalling a.c never takes "a.b".c's side table.
    await uninstall(target("c", { schema: "a", storage: "inline" }), []);
    expect(await markOf("c_answers")).toBe('facetdb side table of "a.b"."c"');
    const hostile: readonly (readonly [schema: string, table: string])[] = [
      [`Sch."it's".a.b`, `T.b"c'd`],
      ["s".repeat(63), "t".repeat(50)],
    ];
    for (const [schema, table] of hostile) {
      await customerTable(schema, table);
      await install(target(table, { schema }));
    }
    for (const [schema, table] of [["a.b", "c"], ...hostile] as const) {
      expect(await markOf(`${table}_answers`), schema).toBe(sideTableMark({ schema, table }));
      await uninstall(target(table, { schema }), [`facetdb.${table}_answers`]);
      expect(await present("facetdb", `${table}_answers`), schema).toBe(false);
    }
  });
});

describe("an install from an earlier version (the foreign key, the bare mark)", () => {
  it("is refused by migrate, uninstall and prune, in words that say what to do; nothing is changed", async () => {
    await customerTable("public", "t_old");
    await install(target("t_old"));
    // What an earlier FacetDB left: a foreign key with cascade, the bare mark.
    await admin.query(
      `alter table facetdb.t_old_answers add constraint t_old_answers_key_fkey
         foreign key (id) references public.t_old (id) on delete cascade`,
    );
    await admin.query(`comment on table facetdb.t_old_answers is 'facetdb'`);
    const words =
      "public.t_old: facetdb.t_old_answers comes from a FacetDB before 0.1.0, which tied it to its table by a foreign key. Uninstall with that FacetDB, then run facetdb migrate with this one.";
    const migrate = await engine.planInstall(target("t_old"), scratch.url, {
      ...deps,
      workerPassword: PASSWORD,
    });
    expect(migrate.ok ? "planned" : migrate.refusal.message).toBe(words);
    const removal = await planUninstall(target("t_old"));
    expect(removal.ok ? "planned" : removal.refusal.message).toBe(words);
    const prune = await engine.planPrune(target("t_old"), scratch.url, deps);
    expect(prune.ok ? "planned" : prune.refusal.message).toBe(words);
    // Nothing changed: the key and the mark are as they were.
    expect(await constraints("public", "t_old")).toEqual([{ type: "f" }, { type: "p" }]);
    expect(await markOf("t_old_answers")).toBe("facetdb");
    // doctor's words for it are side-table-unbound.test.ts's (doctor wants the bare worker login).
  });

  it("lets the worker login, and a role with no right in facetdb, read a side table's mark", async () => {
    await customerTable("public", "t_read");
    await install(target("t_read"));
    // doctor's read: the catalog by name, no right on the relation needed.
    const read = `select obj_description(c.oid, 'pg_class') as mark
      from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
     where n.nspname = $1 and c.relname = $2`;
    const worker = connectPostgres(scratch.as(scratch.workerRole, PASSWORD));
    try {
      expect(await worker.query(read, ["facetdb", "t_read_answers"])).toEqual([
        { mark: sideTableMark({ schema: "public", table: "t_read" }) },
      ]);
    } finally {
      await worker.close();
    }
    await scratch.admin(`create role ${quoteIdent(`${appRole}_none`)} nologin`);
    try {
      const rows = await server.transaction(async (query) => {
        await query(`set local role ${quoteIdent(`${appRole}_none`)}`);
        return query(read, ["facetdb", "t_read_answers"]);
      });
      expect(rows).toEqual([{ mark: sideTableMark({ schema: "public", table: "t_read" }) }]);
    } finally {
      await scratch.admin(`drop role ${quoteIdent(`${appRole}_none`)}`);
    }
  });
});
