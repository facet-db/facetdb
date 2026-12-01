import {
  type AnswerEntry,
  type Clock,
  type CurrentDecision,
  type DatabaseEngine,
  type DecisionWriter,
  type EnginePlan,
  type EngineTarget,
  followReview,
  type HumanEntry,
  type OpenConnector,
  type OpenOptions,
  type Question,
  type QuestionSet,
  type RecordDecision,
  recordAnswer,
  restoreFromLog,
  reviewsOf,
  writeAnswer,
} from "@facetdb/core";
import { SILENT_VOICE } from "@facetdb/core/testing";
import { pollingEngine, type SqlDialect } from "@facetdb/sql-polling";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPostgresEngine } from "../engine/index.ts";
import { postgresDialect } from "../polling/index.ts";
import { connectPostgres, type SqlClient, type SqlConnect, type SqlQuery } from "../sql/index.ts";
import { createStore, sourceIdOf } from "../store/index.ts";
import { createScratchDatabase, type ScratchDatabase, TEST_SECRET } from "../testing/index.ts";
import { installOwnedColumns, installOwnedColumnTypes } from "./sql.ts";

/**
 * On a real Postgres: a new install keeps an answer's numbers (a probability, a confidence, an
 * expected value) as `double precision`, trigger install (inline and side-table) and polling
 * install alike. `installOwnedColumnTypes` says each owned column's type exactly as
 * `information_schema.columns.data_type` prints it, so a second and a third migrate of a fresh
 * install, and one that adds a question, refuse nothing and change no column. A worker's write of
 * 0.02 reads back 0.02, and the worker binds a JavaScript number with no single-precision cast. An
 * install made before 0.1.0 (its numbers `real`) is refused in words that say what to do, never
 * altered in place nor left mixed, and that advice works: uninstall without `--purge` keeps the
 * decision log, migrate makes the install afresh, and `backfill --from-log` writes a model's and a
 * person's decision back with no model call. A column of FacetDB's own (the status, the time, the
 * state hash) of another type is refused as one to change back.
 *
 * The polling install runs here over the Postgres dialect without its login rule: that rule creates
 * the bare `facetdb_worker`, which a db test never touches; its columns, marks and catalog reads
 * are the dialect's own.
 */

const SCAM = {
  type: "noul",
  name: "is_scam",
  instructions: "Is this listing a scam?",
  stakes: "high",
} as const satisfies Question;
const CATEGORY = {
  type: "choice",
  name: "category",
  instructions: "Which category is it?",
  options: [
    { name: "car", description: "A car" },
    { name: "flat", description: "A flat" },
  ],
  stakes: "low",
  storeProbabilities: true,
} as const satisfies Question;
const QUALITY = {
  type: "score",
  name: "quality",
  instructions: "How good is the listing?",
  levels: [{ name: "poor" }, { name: "fine" }, { name: "great" }],
  stakes: "low",
} as const satisfies Question;
const VEHICLE = {
  type: "noul",
  name: "is_vehicle",
  instructions: "Is this a vehicle?",
  stakes: "low",
} as const satisfies Question;

/** Every question type, so every kind of answer column is installed: boolean, text, number, json. */
const EVERY_TYPE: QuestionSet = {
  questions: [SCAM, CATEGORY, QUALITY],
  read: ["title"],
  model: "jev-1.14.0",
  thresholds: {},
};
const ONE_MORE: QuestionSet = { ...EVERY_TYPE, questions: [SCAM, CATEGORY, QUALITY, VEHICLE] };

/** The number columns of EVERY_TYPE, in install order. */
const NUMBERS = [
  "is_scam_probability",
  "category_confidence",
  "quality_confidence",
  "quality_expected",
] as const;

const PROJECT = { id: "proj_double", name: "Double" } as const;
const PASSWORD = "a-long-random-password-for-double-columns";
const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};
const deps: OpenOptions = {
  clock: realClock,
  allowInsecure: false,
  storeShared: true,
  ...SILENT_VOICE,
};

/** The Postgres dialect without its login rule (see the header): columns, marks and reads only. */
const { login: _bareWorkerLogin, ...noLogin } = postgresDialect;
const pollingDialect: SqlDialect = noLogin;

/** Every statement text any connection of this file sent, for the write path's casts. */
const sent: string[] = [];

/** connectPostgres, recording each statement's text before it runs. */
const recording: SqlConnect = (url, options) => {
  const client = connectPostgres(url, options);
  const record =
    (query: SqlQuery): SqlQuery =>
    (text, params) => {
      sent.push(text);
      return query(text, params);
    };
  const listen = client.listen;
  return {
    query: record(client.query),
    transaction: (work) => client.transaction((query) => work(record(query))),
    pipeline: (text, paramSets) => {
      sent.push(text);
      return client.pipeline(text, paramSets);
    },
    ...(listen === undefined ? {} : { listen: (channel, onNotify) => listen(channel, onNotify) }),
    close: () => client.close(),
  };
};

let scratch: ScratchDatabase;
const scratches: ScratchDatabase[] = [];
let admin: SqlClient;
/** Every connection opened, closed in afterAll even when beforeAll stopped halfway. */
const clients: SqlClient[] = [];
let trigger: DatabaseEngine;
let polling: DatabaseEngine;
const connectors: OpenConnector[] = [];

type Mode = "inline" | "side-table" | "polling";

function target(table: string, mode: Mode, questionSet: QuestionSet): EngineTarget {
  return {
    project: PROJECT,
    source: table,
    table,
    storage: mode === "side-table" ? "side-table" : "inline",
    onChange: "reset",
    questionSet,
  };
}

function engineOf(mode: Mode): DatabaseEngine {
  return mode === "polling" ? polling : trigger;
}

/** The install plan, or the refusal's words. */
async function plan(table: string, mode: Mode, questionSet: QuestionSet) {
  return engineOf(mode).planInstall(target(table, mode, questionSet), scratch.url, {
    ...deps,
    workerPassword: PASSWORD,
  });
}

/** Runs a plan as planned; a stop is the test's failure. */
async function run(table: string, mode: Mode, questionSet: QuestionSet, planned: EnginePlan) {
  const result = await engineOf(mode).run(target(table, mode, questionSet), planned, scratch.url, {
    ...deps,
    workerPassword: PASSWORD,
  });
  expect(result.stopped, JSON.stringify(result.stopped)).toBeUndefined();
}

/** Plans and runs the install; a refusal is the test's failure. Returns the script it ran. */
async function install(table: string, mode: Mode, questionSet: QuestionSet): Promise<string> {
  const planned = await plan(table, mode, questionSet);
  if (!planned.ok) {
    throw new Error(`refused: ${planned.refusal.message}`);
  }
  await run(table, mode, questionSet, planned.plan);
  return engineOf(mode).render(planned.plan);
}

/**
 * The install as an earlier FacetDB made it: the same plan with every answer number column added as
 * `real` (the type `SQL_TYPES` and the dialect's `types` gave a number then).
 */
async function installAsBefore(table: string, mode: Mode): Promise<void> {
  const planned = await plan(table, mode, EVERY_TYPE);
  if (!planned.ok) {
    throw new Error(`refused: ${planned.refusal.message}`);
  }
  const old: EnginePlan = {
    ...planned.plan,
    statements: planned.plan.statements.map((statement) => ({
      ...statement,
      text: statement.text.replaceAll('" double precision', '" real'),
    })),
  };
  // Every number column, and nothing else, was rewritten.
  const rendered = engineOf(mode).render(old);
  expect(rendered.match(/" real\b/g)?.length).toBe(NUMBERS.length);
  expect(rendered).not.toContain("double precision");
  await run(table, mode, EVERY_TYPE, old);
}

/** Where the answers live: the table, or its side table. */
function answersOf(table: string, mode: Mode): { schema: string; name: string } {
  return mode === "side-table"
    ? { schema: "facetdb", name: `${table}_answers` }
    : { schema: "public", name: table };
}

/** Each column's `data_type`, by name, of the relation that holds the answers. */
async function dataTypes(table: string, mode: Mode): Promise<Record<string, string>> {
  const { schema, name } = answersOf(table, mode);
  const rows = await admin.query(
    `select column_name, data_type from information_schema.columns
      where table_schema = $1 and table_name = $2 order by ordinal_position`,
    [schema, name],
  );
  return Object.fromEntries(
    rows.map((row) => [String(row["column_name"]), String(row["data_type"])]),
  );
}

/** What an install leaves, to compare two runs: every column (type, nullability, default, comment), triggers, the view. */
async function catalog(table: string, mode: Mode): Promise<unknown> {
  const { schema, name } = answersOf(table, mode);
  const columns = async (relSchema: string, relName: string) =>
    admin.query(
      `select a.attname::text as name, format_type(a.atttypid, a.atttypmod) as type,
              a.attnotnull as not_null, pg_get_expr(d.adbin, d.adrelid) as default,
              col_description(a.attrelid, a.attnum) as comment
         from pg_catalog.pg_attribute a
         left join pg_catalog.pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
        where a.attrelid = format('%I.%I', $1::text, $2::text)::regclass
          and a.attnum > 0 and not a.attisdropped
        order by a.attnum`,
      [relSchema, relName],
    );
  return {
    source: await columns("public", table),
    answers: await columns(schema, name),
    triggers: await admin.query(
      `select tgname::text as name, pg_get_triggerdef(oid) as definition from pg_catalog.pg_trigger
        where tgrelid = format('public.%I', $1::text)::regclass and not tgisinternal order by 1`,
      [table],
    ),
    view: await admin.query(
      `select pg_get_viewdef(format('public.%I', $1::text)::regclass) as definition
        where to_regclass(format('public.%I', $1::text)) is not null`,
      [`${table}_with_answers`],
    ),
  };
}

beforeAll(async () => {
  scratch = await createScratchDatabase();
  scratches.push(scratch);
  admin = connectPostgres(scratch.url);
  clients.push(admin);
  trigger = createPostgresEngine({
    connect: recording,
    pgHost: undefined,
    roleSuffix: scratch.roleSuffix,
  });
  polling = pollingEngine(pollingDialect, recording, { cursors: undefined });
  for (const statement of [
    // The keys' types FacetDB copies into a side table, beside the plain ones.
    "create table public.inline_listings (id bigint primary key, title text)",
    "create table public.side_listings (id varchar(40) primary key, title text)",
    "create table public.polled_listings (id bigint primary key, title text, updated_at timestamptz not null default now())",
    "create table public.old_inline (id bigint primary key, title text)",
    "create table public.old_side (id varchar(40) primary key, title text)",
    "create table public.old_polled (id bigint primary key, title text, updated_at timestamptz not null default now())",
  ]) {
    await admin.query(statement);
  }
});

afterAll(async () => {
  for (const connector of connectors.splice(0)) {
    await connector.close();
  }
  for (const client of clients.splice(0)) {
    await client.close();
  }
  for (const made of scratches.splice(0)) {
    await made.drop();
  }
});

const FRESH: readonly (readonly [string, Mode])[] = [
  ["inline_listings", "inline"],
  ["side_listings", "side-table"],
  ["polled_listings", "polling"],
];

describe("a new Postgres install's answer numbers are double precision", () => {
  it("creates every number column as double precision, trigger (inline, side-table) and polling", async () => {
    for (const [table, mode] of FRESH) {
      const script = await install(table, mode, EVERY_TYPE);
      expect(script, table).not.toMatch(/\breal\b|float4/);
      const types = await dataTypes(table, mode);
      for (const name of NUMBERS) {
        expect(types[name], `${table}.${name}`).toBe("double precision");
      }
    }
  });

  it("says each owned column's type exactly as data_type prints it, for every column it installs", async () => {
    for (const [table, mode] of FRESH.filter(([, mode]) => mode !== "polling")) {
      const types = await dataTypes(table, mode);
      const owned = installOwnedColumns(EVERY_TYPE);
      // Every kind of owned column is here: boolean, text, double precision, jsonb, the status's
      // text with its default, timestamptz, the reviewed boolean with its default.
      expect(owned.length).toBe(11);
      expect(Object.fromEntries(installOwnedColumnTypes(EVERY_TYPE))).toEqual(
        Object.fromEntries(owned.map((name) => [name, types[name]])),
      );
    }
    // The polling install compares the dialect's catalog spellings with format_type's.
    const facts = await postgresDialect.table(
      (text, params) => admin.query(text, params),
      { schema: "public", name: "polled_listings" },
      "",
    );
    const read = new Map(facts?.columns.map((column) => [column.name, column.type]));
    expect({
      is_scam: read.get("is_scam"),
      is_scam_probability: read.get("is_scam_probability"),
      category: read.get("category"),
      category_confidence: read.get("category_confidence"),
      category_probabilities: read.get("category_probabilities"),
      quality_expected: read.get("quality_expected"),
      facetdb_status: read.get("facetdb_status"),
      facetdb_updated_at: read.get("facetdb_updated_at"),
      facetdb_reviewed: read.get("facetdb_reviewed"),
      facetdb_state_hash: read.get("facetdb_state_hash"),
    }).toEqual({
      is_scam: postgresDialect.catalogTypes?.boolean,
      is_scam_probability: postgresDialect.catalogTypes?.real,
      category: postgresDialect.catalogTypes?.text,
      category_confidence: postgresDialect.catalogTypes?.real,
      category_probabilities: postgresDialect.catalogTypes?.json,
      quality_expected: "double precision",
      facetdb_status: postgresDialect.catalogTypes?.text,
      facetdb_updated_at: postgresDialect.catalogTypes?.timestamp,
      facetdb_reviewed: postgresDialect.catalogTypes?.boolean,
      facetdb_state_hash: postgresDialect.catalogTypes?.hash,
    });
  });

  it("refuses nothing and changes nothing on a second and a third migrate, in every mode", async () => {
    for (const [table, mode] of FRESH) {
      const before = await catalog(table, mode);
      for (const pass of ["second", "third"]) {
        const script = await install(table, mode, EVERY_TYPE);
        // No column changes type, and no column of FacetDB's is altered at all (the store's own
        // migrations alter a column of the outbox: that is not a source's column).
        expect(script, `${table}, ${pass}`).not.toMatch(/alter column[^\n;]*\btype\b/i);
        for (const name of installOwnedColumns(EVERY_TYPE)) {
          expect(script, `${table}, ${pass}`).not.toMatch(new RegExp(`alter column "?${name}\\b`));
        }
        expect(await catalog(table, mode), `${table}, ${pass}`).toEqual(before);
      }
    }
  });

  it("adds a question's number column as double precision beside the old ones, then refuses nothing again", async () => {
    for (const [table, mode] of FRESH) {
      await install(table, mode, ONE_MORE);
      const types = await dataTypes(table, mode);
      for (const name of [...NUMBERS, "is_vehicle_probability"]) {
        expect(types[name], `${table}.${name}`).toBe("double precision");
      }
      const before = await catalog(table, mode);
      await install(table, mode, ONE_MORE);
      expect(await catalog(table, mode), table).toEqual(before);
    }
  });

  it("reads a worker's 0.02 back as 0.02, through ::text and ::float8, the view's and explain's reads too", async () => {
    const values = [0.02, 0.1 + 0.2, 1e-7, 0, 1] as const;
    for (const [table, mode] of FRESH) {
      const isText = mode === "side-table";
      const keys = values.map((_, index) => (isText ? `r${index}` : String(index + 1)));
      for (const key of keys) {
        await admin.query(`insert into public.${table} (id, title) values ($1, $2)`, [key, key]);
      }
      const url = mode === "polling" ? scratch.url : scratch.as(scratch.workerRole, PASSWORD);
      const connector = await engineOf(mode).open(target(table, mode, ONE_MORE), url, {
        ...deps,
        workerId: `double-${mode}`,
      });
      connectors.push(connector);
      const writes = sent.length;
      const { rows } = await connector.read(keys);
      for (const [index, key] of keys.entries()) {
        const value = values[index] ?? Number.NaN;
        const hash = rows.find((row) => row.key === key)?.hash ?? "";
        expect((await connector.write(key, decided(value), hash)).written, `${table} ${key}`).toBe(
          true,
        );
      }
      // The worker's SQL binds the numbers as they are: no single-precision cast anywhere.
      const workerSql = sent.slice(writes).join("\n");
      expect(workerSql).toMatch(/is_scam_probability/);
      expect(workerSql).not.toMatch(/\breal\b|float4/i);

      // Side-table mode reads through its view, which the double columns leave valid.
      const relation = mode === "side-table" ? `public.${table}_with_answers` : `public.${table}`;
      const read = await admin.query(
        `select id::text as id,
                ${NUMBERS.map((name) => `${name}::text as ${name}_t, ${name}::float8 as ${name}_f`).join(", ")},
                is_vehicle_probability::text as is_vehicle_probability_t
           from ${relation} order by id`,
      );
      expect(read.length).toBe(values.length);
      for (const [index, key] of keys.entries()) {
        const value = values[index] ?? Number.NaN;
        const row = read.find((candidate) => candidate["id"] === key);
        for (const name of [...NUMBERS, "is_vehicle_probability"]) {
          const text = String(row?.[`${name}_t`]);
          expect(Number(text), `${table} ${key} ${name}`).toBe(value);
          if (name !== "is_vehicle_probability") {
            expect(row?.[`${name}_f`], `${table} ${key} ${name}`).toBe(value);
          }
        }
      }
      expect(read.find((row) => row["id"] === keys[0])?.["is_scam_probability_t"]).toBe("0.02");
      expect(read.find((row) => row["id"] === keys[1])?.["is_scam_probability_t"]).toBe(
        "0.30000000000000004",
      );

      // `facetdb explain` and a review card read the stored decision back as the same numbers.
      const current = await connector.current(keys);
      for (const [index, key] of keys.entries()) {
        const value = values[index] ?? Number.NaN;
        expect(current.get(key)?.decisions["is_scam"], `${table} ${key}`).toMatchObject({
          probabilityOrConfidence: value,
        });
        expect(current.get(key)?.decisions["quality"], `${table} ${key}`).toMatchObject({
          probabilityOrConfidence: value,
          expected: value,
        });
      }
    }
  });
});

/** Every question of ONE_MORE decided, each number `value`. */
function decided(value: number): RecordDecision {
  return {
    decisions: {
      is_scam: { kind: "decided", value: true, probabilityOrConfidence: value },
      category: {
        kind: "decided",
        value: "car",
        probabilityOrConfidence: value,
        probabilities: { car: value, flat: 1 - value },
      },
      quality: { kind: "decided", value: "fine", probabilityOrConfidence: value, expected: value },
      is_vehicle: { kind: "decided", value: false, probabilityOrConfidence: value },
    },
    status: "done",
  };
}

const OLD: readonly (readonly [string, Mode])[] = [
  ["old_inline", "inline"],
  ["old_side", "side-table"],
  ["old_polled", "polling"],
];

/** The words migrate gives an install made before 0.1.0, every number column `real`. */
function olderInstallWords(table: string): string {
  return `public.${table}: is_scam_probability is real, category_confidence is real, quality_confidence is real, quality_expected is real; FacetDB now installs an answer's numbers as double precision and never changes a column's type in place. These columns come from an install made before FacetDB 0.1.0: run facetdb uninstall without --purge, which keeps the decision log; then facetdb migrate; then facetdb backfill --from-log, which writes the logged decisions back.`;
}

/** A model answer to every question of EVERY_TYPE, each number exact in single precision too. */
function answerOf(key: string, hash: string, version: number, scam: number): AnswerEntry {
  return {
    kind: "answer",
    key,
    version,
    model: "jev-1.14.0",
    stateHash: hash,
    answers: {
      is_scam: { type: "noul", probability: scam },
      category: {
        type: "choice",
        top: "car",
        probabilities: [0.96875, 0.03125],
        options: ["car", "flat"],
      },
      quality: {
        type: "score",
        probabilities: [0.015625, 0.015625, 0.96875],
        confidence: 0.96875,
        expected: 1.953125,
      },
    },
    usage: { inputTokens: 40, outputTokens: 0, asked: ["is_scam", "category", "quality"] },
    at: new Date("2026-11-01T10:00:00Z"),
  };
}

/** What a record's columns hold, as `explain` reads them, without the time of the write. */
function held(decision: CurrentDecision | undefined) {
  return decision === undefined
    ? undefined
    : { decisions: decision.decisions, status: decision.status, reviewed: decision.reviewed };
}

describe("an install made before 0.1.0, its numbers real", () => {
  it("is refused in words that say what to do, and nothing is changed, a question added or not", async () => {
    for (const [table, mode] of OLD) {
      await installAsBefore(table, mode);
      const before = await catalog(table, mode);
      for (const questionSet of [EVERY_TYPE, ONE_MORE]) {
        const planned = await plan(table, mode, questionSet);
        expect(planned.ok, table).toBe(false);
        if (!planned.ok) {
          expect(planned.refusal.code).toBe("migrate-refused");
          expect(planned.refusal.message).toBe(olderInstallWords(table));
        }
      }
      // Never altered in place, never a column dropped, never a double column beside the reals.
      expect(await catalog(table, mode), table).toEqual(before);
      const types = await dataTypes(table, mode);
      for (const name of NUMBERS) {
        expect(types[name], `${table}.${name}`).toBe("real");
      }
      expect(types["is_vehicle_probability"]).toBeUndefined();
    }
  });

  it("gets back a model's and a person's decision as the words say: uninstall without --purge, migrate, backfill --from-log", async () => {
    const store = await createStore({
      url: scratch.url,
      pgHost: undefined,
      secret: TEST_SECRET,
      clock: realClock,
      allowInsecure: true,
    });
    try {
      await store.ensureProject(PROJECT);
      for (const [table, mode] of OLD) {
        const sourceId = sourceIdOf(PROJECT.id, table);
        const log = store.log(sourceId);
        const { version } = await store.questionSets.record(sourceId, EVERY_TYPE);
        const open = async () => {
          const url = mode === "polling" ? scratch.url : scratch.as(scratch.workerRole, PASSWORD);
          const opened = await engineOf(mode).open(target(table, mode, EVERY_TYPE), url, {
            ...deps,
            workerId: `restore-${mode}`,
          });
          connectors.push(opened);
          return opened;
        };
        // The old install at work: "11" answered by the model, "12" answered unsure and then
        // decided by a person, each logged and written by the worker's own path.
        for (const key of ["11", "12"]) {
          await admin.query(`insert into public.${table} (id, title) values ($1, $2)`, [key, key]);
        }
        const old = await open();
        const { rows } = await old.read(["11", "12"]);
        const hashOf = (key: string) => rows.find((row) => row.key === key)?.hash ?? "";
        const write: DecisionWriter = (key, decision, hash) => old.write(key, decision, hash);
        await recordAnswer(answerOf("11", hashOf("11"), version, 0.96875), EVERY_TYPE, log, write);
        const unsure = answerOf("12", hashOf("12"), version, 0.5);
        await recordAnswer(unsure, EVERY_TYPE, log, write);
        const person: HumanEntry = {
          kind: "human",
          key: "12",
          question: "is_scam",
          value: true,
          reviewer: "amara",
          stateHash: hashOf("12"),
          version,
          at: new Date("2026-11-01T11:00:00Z"),
        };
        await log.appendHuman(person);
        await writeAnswer(unsure, EVERY_TYPE, log, write, await log.history("12"));
        const before = await old.current(["11", "12"]);
        expect(held(before.get("12")), table).toMatchObject({ reviewed: true });
        expect(before.get("12")?.decisions["is_scam"], table).toMatchObject({ value: true });

        // 1. facetdb uninstall without --purge: the columns and every decision in them go.
        const removal = await engineOf(mode).planUninstall(
          target(table, mode, EVERY_TYPE),
          scratch.url,
          { ...deps, purge: false, alsoUninstalling: [] },
        );
        if (!removal.ok) {
          throw new Error(`uninstall refused: ${removal.refusal.message}`);
        }
        await run(table, mode, EVERY_TYPE, removal.plan);
        expect((await dataTypes(table, mode))["is_scam_probability"], table).toBeUndefined();

        // 2. facetdb migrate: a fresh install, its numbers double precision, its columns empty.
        await install(table, mode, EVERY_TYPE);
        const types = await dataTypes(table, mode);
        for (const name of NUMBERS) {
          expect(types[name], `${table}.${name}`).toBe("double precision");
        }
        expect((await plan(table, mode, EVERY_TYPE)).ok, table).toBe(true);
        const fresh = await open();
        const empty = await fresh.current(["11", "12"]);
        expect(empty.get("11")?.decisions ?? {}, table).toEqual({});

        // 3. facetdb backfill --from-log, as the command runs it (core's restoreFromLog over the
        // source's connector, the store's log and review queue): no provider is among its
        // dependencies, so nothing reaches a model.
        const report = await restoreFromLog(
          {
            questionSet: EVERY_TYPE,
            log,
            connector: fresh,
            follow: (record, decision, answer) =>
              followReview(reviewsOf(store.reviews, sourceId), record, decision, answer),
            clock: realClock,
          },
          { pace: 1_000, confirm: () => true },
        );
        expect(report, table).toMatchObject({
          status: "completed",
          examined: 2,
          written: ["11", "12"],
          current: [],
          changed: [],
          incomplete: [],
          kept: [],
          gone: [],
        });
        const after = await fresh.current(["11", "12"]);
        expect(held(after.get("11")), table).toEqual(held(before.get("11")));
        expect(held(after.get("12")), table).toEqual(held(before.get("12")));
        const flags = await admin.query(
          `select id::text as id, is_scam, facetdb_reviewed from ${
            mode === "side-table" ? `facetdb.${table}_answers` : `public.${table}`
          } where id::text in ('11', '12') order by 1`,
        );
        expect(flags, table).toEqual([
          { id: "11", is_scam: true, facetdb_reviewed: false },
          { id: "12", is_scam: true, facetdb_reviewed: true },
        ]);
      }
    } finally {
      await store.close();
    }
  });
});

describe("a column of FacetDB's own of another type", () => {
  /** The words for a column no question owns: change it back, or install afresh with the log. */
  const OWN_WORDS =
    "FacetDB never changes a column's type in place. Change it back, or run facetdb uninstall without --purge, which keeps the decision log; then facetdb migrate; then facetdb backfill --from-log, which writes the logged decisions back.";

  it("is refused as a column to change back, trigger and polling alike, and passes once it is", async () => {
    await admin.query("create table public.own_inline (id bigint primary key, title text)");
    await admin.query(
      "create table public.own_polled (id bigint primary key, title text, updated_at timestamptz not null default now())",
    );
    await admin.query("create domain public.hash_text as text");
    await install("own_inline", "inline", EVERY_TYPE);
    await install("own_polled", "polling", EVERY_TYPE);
    await admin.query("alter table public.own_inline alter column facetdb_status type varchar(20)");
    await admin.query(
      `alter table public.own_polled
         alter column facetdb_updated_at type timestamp(3) with time zone,
         alter column facetdb_state_hash type public.hash_text`,
    );
    const inline = await plan("own_inline", "inline", EVERY_TYPE);
    expect(inline.ok ? "" : inline.refusal.message).toBe(
      `public.own_inline: facetdb_status is character varying and FacetDB needs text; ${OWN_WORDS}`,
    );
    const polled = await plan("own_polled", "polling", EVERY_TYPE);
    expect(polled.ok ? "" : polled.refusal.message).toBe(
      `public.own_polled: facetdb_updated_at is timestamp(3) with time zone and FacetDB needs timestamp with time zone; facetdb_state_hash is hash_text and FacetDB needs text; ${OWN_WORDS}`,
    );
    // Changed back, as the words say: both installs plan again.
    await admin.query("alter table public.own_inline alter column facetdb_status type text");
    await admin.query(
      `alter table public.own_polled
         alter column facetdb_updated_at type timestamptz,
         alter column facetdb_state_hash type text`,
    );
    expect((await plan("own_inline", "inline", EVERY_TYPE)).ok).toBe(true);
    expect((await plan("own_polled", "polling", EVERY_TYPE)).ok).toBe(true);
  });
});
