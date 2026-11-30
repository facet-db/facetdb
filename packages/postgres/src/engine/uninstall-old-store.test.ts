import type { EngineDeps, EngineObject, EnginePlan, EngineTarget, PlanResult } from "@facetdb/core";
import { FakeClock } from "@facetdb/core/testing";
import { describe, expect, it } from "vitest";
import { SWEPT_FUNCTIONS, SWEPT_TABLES } from "../install/index.ts";
import {
  decisionLog,
  everyType,
  freshWorld,
  install,
  LOG_ID,
  project,
  q,
  registerSource,
  SOURCE_ID,
  useUninstallWorld,
  world,
} from "../testing/index.ts";
import { createPostgresEngine } from "./engine.ts";

/**
 * `facetdb uninstall` names every table and function of the FacetDB store its sweep drops from the
 * source's database, the store shared or not, an older store left there included, and nothing it
 * does not name goes. Every scenario reads the whole catalog before and after the real run and
 * holds the difference against the plan: each object dropped is a remove of the plan (or goes with
 * one it names: an index, a sequence, a column of a dropped table), each remove of the plan is
 * gone, and what stays of the `facetdb` schema is among the plan's keeps. A table, function, type,
 * sequence or view a later store migration adds and the sweep's lists miss fails these (`schema
 * stays`, `left unnamed`), whatever anyone remembers to write here.
 */

useUninstallWorld();

const ADMIN = "postgres://admin@localhost/app";
const shared: EngineDeps = { clock: new FakeClock(0), allowInsecure: false, storeShared: true };
const separate: EngineDeps = { ...shared, storeShared: false };
const engine = createPostgresEngine({
  connect: (url, options) => world.connect(url, options),
  pgHost: undefined,
});

const NOTHING_LEFT =
  "no project, source, credential, API key, installed table or pending delivery is left";
const OTHER_STORE = "a FacetDB store other than the one DATABASE_URL names left them here";
const OTHER_LOG = (names: readonly string[]) =>
  `uninstall deletes a decision log only in the store DATABASE_URL names, and these are another FacetDB store's (if no FacetDB store uses this database any more, drop them by hand: drop table ${names.join(", ")})`;

function target(overrides: Partial<EngineTarget> = {}): EngineTarget {
  return {
    project,
    source: SOURCE_ID,
    table: "listings",
    schema: "public",
    storage: "inline",
    onChange: "reset",
    questionSet: everyType,
    ...overrides,
  };
}

function planOf(result: PlanResult): EnginePlan {
  if (!result.ok) {
    throw new Error(`refused: ${result.refusal.code}: ${result.refusal.message}`);
  }
  return result.plan;
}

const planned = async (deps: EngineDeps, purge: boolean, on: EngineTarget = target()) =>
  planOf(await engine.planUninstall(on, ADMIN, { ...deps, purge, alsoUninstalling: [] }));

/** Every object of the user's schemas, by key, with the relation it goes with (its owner). */
type Catalog = ReadonlyMap<string, string | undefined>;

const USER_SCHEMA = `n.nspname not in ('pg_catalog', 'information_schema')
   and n.nspname not like 'pg_toast%' and n.nspname not like 'pg_temp%'`;

async function catalog(): Promise<Catalog> {
  const found = new Map<string, string | undefined>();
  const add = async (sql: string) => {
    for (const row of await q(sql)) {
      const owner = row["owner"];
      found.set(
        String(row["key"]),
        owner === null || owner === undefined ? undefined : String(owner),
      );
    }
  };
  await add(
    `select 'schema:' || n.nspname as key, null as owner from pg_namespace n where ${USER_SCHEMA}`,
  );
  // Tables, views, sequences, indexes, composite types: an index or an owned sequence goes with its table.
  await add(`select 'relation:' || n.nspname || '.' || c.relname as key,
       coalesce(
         (select tn.nspname || '.' || t.relname from pg_index i
            join pg_class t on t.oid = i.indrelid join pg_namespace tn on tn.oid = t.relnamespace
           where i.indexrelid = c.oid),
         (select tn.nspname || '.' || t.relname from pg_depend d
            join pg_class t on t.oid = d.refobjid join pg_namespace tn on tn.oid = t.relnamespace
           where d.classid = 'pg_class'::regclass and d.objid = c.oid
             and d.refclassid = 'pg_class'::regclass and d.deptype in ('a', 'i'))) as owner
     from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where ${USER_SCHEMA} and c.relkind in ('r', 'p', 'v', 'm', 'S', 'i', 'f', 'c')`);
  await add(`select 'column:' || n.nspname || '.' || c.relname || '.' || a.attname as key,
       n.nspname || '.' || c.relname as owner
     from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
    where ${USER_SCHEMA} and c.relkind in ('r', 'p') and a.attnum > 0 and not a.attisdropped`);
  await add(`select 'function:' || p.oid::regprocedure::text as key, null as owner
     from pg_proc p join pg_namespace n on n.oid = p.pronamespace where ${USER_SCHEMA}`);
  await add(`select 'type:' || n.nspname || '.' || t.typname as key, null as owner
     from pg_type t join pg_namespace n on n.oid = t.typnamespace
    where ${USER_SCHEMA} and t.typtype in ('e', 'd', 'r')`);
  await add(`select 'trigger:' || t.tgname || ' on ' || n.nspname || '.' || c.relname as key,
       n.nspname || '.' || c.relname as owner
     from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace
    where ${USER_SCHEMA} and not t.tgisinternal`);
  await add(`select 'policy:' || policyname || ' on ' || schemaname || '.' || tablename as key,
       schemaname || '.' || tablename as owner
     from pg_policies`);
  return found;
}

/**
 * The catalog key of an object of a plan, or none for what is not a catalog object of its own: a
 * table's queued jobs, a project's entry, a source's log entries or resume rows (rows), a grant, a
 * login (uninstall keeps every login).
 */
function keyOf(object: EngineObject): string | undefined {
  switch (object.kind) {
    case "column":
      return `column:${object.of}.${object.name}`;
    case "side-table":
    case "view":
      return `relation:${object.name}`;
    case "trigger":
      return `trigger:${object.name} on ${object.of}`;
    case "policy":
      return `policy:${object.name} on ${object.of}`;
    case "function":
      // The enqueue functions are named bare, the store's by signature; the catalog writes none
      // of the spaces.
      return `function:${(object.name.includes("(") ? object.name : `${object.name}()`).replaceAll(" ", "")}`;
    case "schema":
      return `schema:${object.name}`;
    case "jobs-table":
    case "marker":
    case "store-table":
    case "log":
      return object.of === undefined ? `relation:${object.name}` : undefined;
    default:
      return undefined;
  }
}

/** What every table's install shares in the source's database, the store's no part of it. */
const INSTALL_SHARED: ReadonlySet<string> = new Set([
  "relation:facetdb.jobs",
  "relation:facetdb.table_owners",
  "function:facetdb.enqueue()",
  "function:facetdb.enqueue_keep()",
  "function:facetdb.enqueue_side()",
]);

const keys = (objects: readonly EngineObject[]) =>
  new Set(objects.map(keyOf).filter((key): key is string => key !== undefined));

/**
 * Runs the plan as printed and holds the catalog's difference against it: each object gone is a
 * remove, or goes with a relation the plan removes; each remove is gone; each object left in the
 * `facetdb` schema is a keep, or goes with one. Returns what was dropped, for the case's own reads.
 */
async function runAndHold(plan: EnginePlan, on: EngineTarget, deps: EngineDeps) {
  const before = await catalog();
  const result = await engine.run(on, plan, ADMIN, deps);
  expect(result.stopped).toBeUndefined();
  expect(result.removed).toEqual(plan.removes);
  const after = await catalog();
  const removes = keys(plan.removes);
  const kept = keys(plan.keeps);
  const dropped = [...before.keys()].filter((key) => !after.has(key));
  const unnamed = dropped.filter((key) => {
    const owner = before.get(key);
    return !removes.has(key) && !(owner !== undefined && removes.has(`relation:${owner}`));
  });
  expect(unnamed, "dropped but not named among the plan's removes").toEqual([]);
  const promised = [...removes].filter((key) => !before.has(key) || after.has(key));
  expect(promised, "named among the removes but not dropped").toEqual([]);
  // The queue, the marks and the enqueue functions are the source's install, which other tables
  // still installed use (named as kept only once the marks go); what FacetDB did not make is named
  // by a note; everything else is a keep.
  const noted = (key: string) =>
    plan.notes.some(
      (note) =>
        note.startsWith("left in place: ") && note.includes(key.slice(key.indexOf(":") + 1)),
    );
  const allowed = (key: string) => kept.has(key) || INSTALL_SHARED.has(key) || noted(key);
  const left = [...after.entries()]
    .filter(([key]) => /^(relation|function|type):facetdb\./.test(key))
    .filter(
      ([key, owner]) => !allowed(key) && !(owner !== undefined && allowed(`relation:${owner}`)),
    )
    .map(([key]) => key);
  expect(left, "left in the facetdb schema but not named among the plan's keeps").toEqual([]);
  return { dropped: new Set(dropped), after };
}

const storeTableNames = (objects: readonly EngineObject[]) =>
  objects
    .filter((object) => object.kind === "store-table" && object.of === undefined)
    .map((object) => object.name);

const SWEPT = SWEPT_TABLES.map((name) => `facetdb.${name}`);
const LOG_KEYS = ["relation:facetdb.decisions", "relation:facetdb.question_set_versions"];

describe("the store left in the source's database while DATABASE_URL names another", () => {
  it("names each of its tables and its function the sweep drops, drops nothing else, and keeps the log, saying how to remove it", async () => {
    await freshWorld();
    // The store in the source's database, as an early version's migrate installed it; DATABASE_URL
    // now elsewhere.
    await install();
    await decisionLog([
      [LOG_ID, "1"],
      [LOG_ID, "2"],
    ]);
    const plan = await planned(separate, false);
    const reason = `${OTHER_STORE}, and ${NOTHING_LEFT} in them`;
    const run = plan.removes.filter((object) => object.scope === "run");
    // Every table of the sweep's own list, in its order, each with why; its function; the register.
    expect(storeTableNames(run)).toEqual(SWEPT);
    expect(
      run
        .filter((object) => object.kind === "store-table")
        .every((object) => object.reason === reason),
    ).toBe(true);
    expect(run.filter((object) => object.kind === "function" && object.name.includes("("))).toEqual(
      SWEPT_FUNCTIONS.map((name) => ({
        kind: "function",
        name,
        scope: "run",
        reason: "the FacetDB store's own, dropped after its tables",
      })),
    );
    expect(run).toContainEqual({
      kind: "marker",
      name: "facetdb.projects",
      scope: "run",
      reason: NOTHING_LEFT,
    });
    // The decision log and its versions are never a remove: kept, with their rows and the drop by hand.
    expect(plan.removes.filter((object) => object.kind === "log")).toEqual([]);
    const names = ["facetdb.decisions", "facetdb.question_set_versions"];
    expect(plan.keeps.filter((object) => object.kind === "log")).toEqual([
      { kind: "log", name: names[0], scope: "run", count: 2, reason: OTHER_LOG(names) },
      { kind: "log", name: names[1], scope: "run", count: 0, reason: OTHER_LOG(names) },
    ]);
    // Every drop of the plan's script names a table or function the plan lists.
    const script = engine.render(plan);
    for (const name of SWEPT_TABLES) {
      expect(script).toContain(`'${name}'`);
    }

    const { dropped, after } = await runAndHold(plan, target(), separate);
    for (const name of SWEPT) {
      expect(dropped.has(`relation:${name}`), name).toBe(true);
    }
    for (const key of LOG_KEYS) {
      expect(after.has(key), key).toBe(true);
    }
    expect(await q("select count(*)::int as n from facetdb.decisions")).toEqual([{ n: 2 }]);
    // The drop the keep's words give works, and leaves nothing of the store.
    await q("drop table facetdb.decisions, facetdb.question_set_versions");
    expect(
      [...(await catalog()).keys()].filter((key) =>
        /^(relation|function|type):facetdb\./.test(key),
      ),
    ).toEqual([]);
  });

  it("with --purge still keeps the log here, and says the schema stays for it", async () => {
    await freshWorld();
    await install();
    await decisionLog([[LOG_ID, "1"]]);
    const plan = await planned(separate, true);
    // The purge is the store door's, in the store DATABASE_URL names: none of it is in this plan.
    expect(plan.statements.every((statement) => statement.database === "source")).toBe(true);
    expect(
      plan.removes.filter((object) => object.kind === "log" || object.kind === "schema"),
    ).toEqual([]);
    expect(storeTableNames(plan.removes)).toEqual(SWEPT);
    const { after } = await runAndHold(plan, target(), separate);
    expect(after.has("schema:facetdb")).toBe(true);
    expect(await q("select count(*)::int as n from facetdb.decisions")).toEqual([{ n: 1 }]);
  });

  it("an older store, from before later migrations: only the tables there are named, and only they go", async () => {
    await freshWorld();
    await install();
    // A store at migration 5: the tables of migrations 6 to 12 never made.
    await q(
      "drop table facetdb.reviews, facetdb.users, facetdb.runs, facetdb.question_sets_in_force, facetdb.worker_heartbeats",
    );
    await q("delete from facetdb.store_migrations where version >= 6");
    const plan = await planned(separate, false);
    const missing = ["reviews", "users", "runs", "question_sets_in_force", "worker_heartbeats"];
    expect(storeTableNames(plan.removes)).toEqual(
      SWEPT_TABLES.filter((name) => !missing.includes(name)).map((name) => `facetdb.${name}`),
    );
    await runAndHold(plan, target(), separate);
  });

  it("names facetdb.projects only when it is there, so the run never reports it removed when it was not", async () => {
    // A source-only install, as migrate makes one with the store elsewhere; its plain uninstall
    // sweeps the queue, the marks and the project register.
    await freshWorld();
    const options = { ...separate, workerPassword: "a-long-random-password" };
    const install = planOf(await engine.planInstall(target(), ADMIN, options));
    expect((await engine.run(target(), install, ADMIN, options)).stopped).toBeUndefined();
    const plain = await planned(separate, false);
    expect(plain.removes).toContainEqual({
      kind: "marker",
      name: "facetdb.projects",
      scope: "run",
      reason: NOTHING_LEFT,
    });
    await runAndHold(plain, target(), separate);
    expect((await q("select to_regclass('facetdb.projects') is null as gone"))[0]?.["gone"]).toBe(
      true,
    );
    // The later purge of its log (the store door's) finds no register here: it names none.
    const purge = await planned(separate, true);
    expect(purge.confirm).toEqual({ kind: "source", name: SOURCE_ID });
    expect(purge.removes.some((object) => object.name === "facetdb.projects")).toBe(false);
    await runAndHold(purge, target(), separate);
  });

  it("a table in a schema and with a name that need quoting, and side-table mode's side table and view", async () => {
    await freshWorld([]);
    await q(`create schema "My Schema"`);
    await q(
      `create table "My Schema"."Odd ""Listings""" (id serial primary key, title text, description text, secret text)`,
    );
    const odd = target({ schema: "My Schema", table: 'Odd "Listings"' });
    await install({ schema: "My Schema", table: 'Odd "Listings"' });
    const plan = await planned(separate, false, odd);
    expect(plan.removes).toContainEqual({
      kind: "trigger",
      name: 'facetdb_Odd "Listings"',
      of: 'My Schema.Odd "Listings"',
      scope: "source",
    });
    expect(storeTableNames(plan.removes)).toEqual(SWEPT);
    await runAndHold(plan, odd, separate);

    await world.client.query(
      "create table public.listings (id serial primary key, title text, description text, secret text)",
    );
    await install({ table: "listings", storage: "side-table" });
    const side = await planned(shared, false, target({ storage: "side-table" }));
    expect(
      side.removes.filter((object) => object.kind === "side-table" || object.kind === "view"),
    ).toEqual([
      {
        kind: "side-table",
        name: "facetdb.listings_answers",
        of: "public.listings",
        scope: "source",
      },
      {
        kind: "view",
        name: "public.listings_with_answers",
        of: "public.listings",
        scope: "source",
      },
    ]);
    await runAndHold(side, target({ storage: "side-table" }), shared);
  });
});

describe("the store in the source's database, DATABASE_URL naming it", () => {
  it("names each table, the function and the projects; the log tables stay without --purge", async () => {
    await freshWorld();
    await install();
    const plan = await planned(shared, false);
    expect(storeTableNames(plan.removes.filter((object) => object.scope === "run"))).toEqual([
      ...SWEPT,
      "facetdb.projects",
    ]);
    expect(plan.keeps.filter((object) => object.kind === "log")).toEqual(
      ["facetdb.decisions", "facetdb.question_set_versions"].map((name) => ({
        kind: "log",
        name,
        scope: "source",
        reason: "only --purge deletes a log",
      })),
    );
    const { after } = await runAndHold(plan, target(), shared);
    for (const key of LOG_KEYS) {
      expect(after.has(key), key).toBe(true);
    }
  });

  it("with --purge drops the emptied log tables and the schema too, each named: nothing of the store's migrations is left", async () => {
    await freshWorld();
    await install();
    await registerSource();
    await decisionLog([[LOG_ID, "1"]]);
    const plan = await planned(shared, true);
    expect(plan.notes).toEqual([
      `purge: will delete 1 decision(s) and 0 question-set version(s) of source "${SOURCE_ID}".`,
    ]);
    expect(
      plan.removes.filter(
        (object) => object.scope === "run" && (object.kind === "log" || object.kind === "schema"),
      ),
    ).toEqual([
      { kind: "log", name: "facetdb.decisions", scope: "run", reason: "now empty" },
      { kind: "log", name: "facetdb.question_set_versions", scope: "run", reason: "now empty" },
      { kind: "schema", name: "facetdb", scope: "run", reason: "now empty" },
    ]);
    const { after } = await runAndHold(plan, target(), shared);
    // A table, function, type, sequence or view a migration adds that the sweep does not drop
    // would keep the schema here.
    expect([...after.keys()].filter((key) => key.includes("facetdb"))).toEqual([]);
  });

  it("what the sweep's lists do not know (a newer migration's, or the customer's) is never dropped, and is named with the schema it keeps", async () => {
    await freshWorld();
    await install();
    await q("create table facetdb.future_rows (id bigserial primary key)");
    await q(
      "create function facetdb.future_count() returns bigint language sql as 'select 1::bigint'",
    );
    await q("create type facetdb.future_kind as enum ('a', 'b')");
    await q("create view facetdb.future_view as select 1 as one");
    const plan = await planned(shared, true);
    expect(plan.removes.some((object) => object.kind === "schema")).toBe(false);
    expect(plan.removes.some((object) => object.name.includes("future"))).toBe(false);
    expect(plan.notes).toContain(
      "left in place: facetdb.future_count(), facetdb.future_kind, facetdb.future_rows, facetdb.future_view, in the facetdb schema but not made by this FacetDB (yours, or a newer FacetDB's); uninstall drops only what it made, so the facetdb schema stays with them.",
    );
    const { after } = await runAndHold(plan, target(), shared);
    for (const key of [
      "relation:facetdb.future_rows",
      "relation:facetdb.future_rows_id_seq",
      "function:facetdb.future_count()",
      "type:facetdb.future_kind",
      "relation:facetdb.future_view",
      "schema:facetdb",
    ]) {
      expect(after.has(key), key).toBe(true);
    }
  });
});

describe("while anything uses the store, the sweep does not run, and the plan says why", () => {
  const other = { id: "proj_other", name: "Other" };
  const cases: readonly (readonly [string, () => Promise<void>, string])[] = [
    [
      "a source",
      async () => {
        await q("insert into facetdb.projects (id, name) values ($1, $2)", [other.id, other.name]);
        await q(
          "insert into facetdb.sources (id, project_id, name, kind) values ('s', $1, 's', 'api')",
          [other.id],
        );
      },
      "this database's facetdb.sources, facetdb.credentials or facetdb.api_keys still holds a row",
    ],
    [
      "a credential",
      async () => {
        await q("insert into facetdb.projects (id, name) values ($1, $2)", [other.id, other.name]);
        await q(
          "insert into facetdb.credentials (project_id, name, ciphertext) values ($1, 'c', 'x')",
          [other.id],
        );
      },
      "this database's facetdb.sources, facetdb.credentials or facetdb.api_keys still holds a row",
    ],
    [
      "an API key",
      async () => {
        await q("insert into facetdb.projects (id, name) values ($1, $2)", [other.id, other.name]);
        await q(
          "insert into facetdb.api_keys (id, project_id, name, key_hash) values ('k', $1, 'k', 'h')",
          [other.id],
        );
      },
      "this database's facetdb.sources, facetdb.credentials or facetdb.api_keys still holds a row",
    ],
    [
      "another installed table",
      async () => {
        await q(
          "create table public.orders (id serial primary key, title text, description text, secret text)",
        );
        await install({ table: "orders" }, everyType, other);
      },
      "public.orders is still installed and project proj_other remains",
    ],
    [
      "another project",
      () =>
        q("insert into facetdb.projects (id, name) values ($1, $2)", [other.id, other.name]).then(
          () => undefined,
        ),
      "project proj_other remains",
    ],
    [
      "a pending webhook",
      async () => {
        await q(
          `insert into facetdb.webhook_outbox (project_id, endpoint, payload, created_at, next_attempt_at)
           values ($1, 'https://hooks.example.com/f', '{}', 1, 1)`,
          [project.id],
        );
      },
      "project proj_listings still has 1 pending webhook delivery",
    ],
  ];

  it.each(cases)(
    "%s keeps every table of the store, named as kept with why",
    async (_name, use, why) => {
      await freshWorld();
      await install();
      await use();
      for (const [deps, reason] of [
        [separate, `${OTHER_STORE}, and ${why}`],
        [
          shared,
          why.replace(
            "this database's facetdb.sources, facetdb.credentials or facetdb.api_keys still holds a row",
            "the FacetDB store still registers a source, a credential or an API key",
          ),
        ],
      ] as const) {
        const plan = await planned(deps, false);
        expect(storeTableNames(plan.removes)).toEqual([]);
        expect(plan.removes.some((object) => object.name.startsWith("facetdb.reserve_usage"))).toBe(
          false,
        );
        const keptTables = plan.keeps.filter((object) => object.kind === "store-table");
        expect(keptTables.map((object) => object.name)).toEqual(
          deps.storeShared ? [...SWEPT, "facetdb.projects"] : SWEPT,
        );
        for (const object of keptTables) {
          expect(object.reason).toContain(reason);
        }
      }
      const plan = await planned(separate, false);
      const { after } = await runAndHold(plan, target(), separate);
      for (const name of SWEPT) {
        expect(after.has(`relation:${name}`), name).toBe(true);
      }
    },
  );
});

describe("a drop the database refuses: one transaction, nothing half-dropped, and what blocked it", () => {
  it("a customer's view on a store table stops the whole script, naming the view", async () => {
    await freshWorld();
    await install();
    await q("create view public.usage_report as select project_id from facetdb.usage");
    const plan = await planned(separate, false);
    expect(storeTableNames(plan.removes)).toContain("facetdb.usage");
    const before = await catalog();
    const result = await engine.run(target(), plan, ADMIN, separate);
    expect(result).toEqual({
      ran: [],
      stopped: {
        at: expect.any(Number),
        refusal: {
          code: "uninstall-refused",
          message:
            "facetdb.usage was not dropped, because another object depends on it (view usage_report depends on table facetdb.usage): drop or change that object, then run facetdb uninstall again; nothing was changed",
          fix: "change the table or the config as the message says, then run the command again; nothing was changed",
        },
      },
      removed: [],
      notes: [],
    });
    // Rolled back whole: the table's own columns and trigger are there too.
    expect(await catalog()).toEqual(before);
  });
});
