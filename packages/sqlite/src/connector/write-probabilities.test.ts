import type { DatabaseSync } from "node:sqlite";
import {
  type Answer,
  type AnswerEntry,
  type ChoiceQuestion,
  createReviewService,
  type DatabaseEngine,
  type Decision,
  type EngineTarget,
  type NoulQuestion,
  type OpenConnector,
  type OpenOptions,
  type QuestionSet,
  type RecordDecision,
  reapplyThresholds,
  recordAnswer,
  restoreFromLog,
  reviewEntryOf,
} from "@facetdb/core";
import { FakeClock, FakeDecisionLog, FakeReviewQueue, SILENT_VOICE } from "@facetdb/core/testing";
import { createClient } from "@libsql/client";
import { afterEach, describe, expect, it } from "vitest";
import { createSqliteEngine } from "../engine/index.ts";
import { createLibsqlEngine, libsqlClient } from "../libsql/index.ts";
import { type TemporaryDatabase, temporaryDatabase } from "../testing/index.ts";
import { createSqliteConnector, openNodeSqlite, type SqliteClient } from "./index.ts";

/**
 * With `storeProbabilities` on, the SQLite connector writes a choice's option probabilities into
 * `<name>_probabilities` with its answer, as JSON text an application can `json_extract`, in the
 * question's option order; NULL whenever `_confidence` is NULL, and NULL when the answer the
 * decision rests on cannot be tied to the present options, so no write ever fails over the column.
 * Every case runs on both engines this package has: a SQLite file through node:sqlite, and the
 * libSQL engine through @libsql/client's own libSQL build on a local file (the same client adapter
 * the engine opens a server with; the sqld suite is libsql.db.test.ts).
 */

const START = Date.parse("2026-11-19T09:00:00.000Z");
const SOURCE = "proj_listings:listings";
const TURSO = "libsql://listings-acme.turso.io";
const ENV = { LISTINGS_URL_AUTH_TOKEN: "a-test-token" };

const scam: NoulQuestion = {
  type: "noul",
  name: "scam",
  instructions: "Is this a scam?",
  stakes: "low",
};

const teamWith = (names: readonly string[], storeProbabilities = true): ChoiceQuestion => ({
  type: "choice",
  name: "team",
  instructions: "Which team should handle this?",
  options: names.map((name) => ({ name, description: `The ${name} team` })),
  stakes: "low",
  storeProbabilities,
});

const setWith = (team: ChoiceQuestion): QuestionSet => ({
  questions: [scam, team],
  read: ["title", "body"],
  model: "jev-1.14.0",
  thresholds: {},
});

/**
 * Option names a JSON writer could get wrong: a dot, quotes, a backslash, a NUL and a tab, letters
 * outside ASCII, `__proto__`, and a number-like name last, which a JavaScript object lists first.
 */
const AWKWARD = [
  "sales.emea",
  `O'Brien "ops"`,
  "back\\slash",
  "nul\u0000tab\tend",
  "équipe ñ ✓ 日本",
  "__proto__",
  "42",
];

/** The object core hands the connector: keyed by option name, built in option order. */
const keyedBy = (names: readonly string[], numbers: readonly number[]) =>
  Object.fromEntries(names.map((name, index) => [name, numbers[index] ?? 0]));

const deps: OpenOptions = {
  clock: new FakeClock(START),
  allowInsecure: false,
  storeShared: false,
  ...SILENT_VOICE,
};

/** One of the package's two engines, over a temporary file. */
type Flavor = {
  readonly name: string;
  readonly make: (file: TemporaryDatabase) => { engine: DatabaseEngine; url: string };
};

const FLAVORS: readonly Flavor[] = [
  { name: "SQLite", make: (file) => ({ engine: createSqliteEngine(), url: file.path }) },
  {
    name: "libSQL",
    make: (file) => ({
      engine: createLibsqlEngine({
        env: ENV,
        open: (config) =>
          libsqlClient(createClient({ url: `file:${file.path}`, intMode: "number" }), config),
      }),
      url: TURSO,
    }),
  },
];

/** A file with the listings table, its engine, and what each test opened on it. */
class Sheet {
  readonly file = temporaryDatabase();
  readonly clock = new FakeClock(START);
  readonly engine: DatabaseEngine;
  readonly url: string;
  readonly app: DatabaseSync;
  readonly #connectors: OpenConnector[] = [];

  constructor(flavor: Flavor) {
    ({ engine: this.engine, url: this.url } = flavor.make(this.file));
    this.app = this.file.open({ timeout: 5_000 });
    this.app.exec("create table listings (id text primary key, title text, body text)");
  }

  target(questionSet: QuestionSet): EngineTarget {
    return {
      project: { id: "proj_listings", name: "Listings" },
      source: "listings",
      table: "listings",
      storage: "inline",
      onChange: "keep",
      questionSet,
      urlVariable: "LISTINGS_URL",
    };
  }

  /** `facetdb migrate`: the install, or what it lacks. */
  async migrate(questionSet: QuestionSet): Promise<void> {
    const planned = await this.engine.planInstall(this.target(questionSet), this.url, deps);
    if (!planned.ok) {
      throw new Error(planned.refusal.message);
    }
    const ran = await this.engine.run(this.target(questionSet), planned.plan, this.url, deps);
    expect(ran.stopped).toBeUndefined();
  }

  async connector(questionSet: QuestionSet): Promise<OpenConnector> {
    const opened = await this.engine.open(this.target(questionSet), this.url, {
      ...deps,
      clock: this.clock,
    });
    this.#connectors.push(opened);
    return opened;
  }

  edit(key: string, title: string): void {
    this.app
      .prepare(
        `insert into listings (id, title, body) values (?, ?, 'its text')
          on conflict (id) do update set title = excluded.title`,
      )
      .run(key, title);
  }

  /** The team's columns as an application reads them, the JSON parsed. */
  row(key: string): { team: unknown; confidence: unknown; stored: unknown; status: unknown } {
    const found = this.app
      .prepare(
        `select team, team_confidence as confidence, team_probabilities as text,
                facetdb_status as status from listings where id = ?`,
      )
      .get(key);
    if (found === undefined) {
      throw new Error(`no row ${key}`);
    }
    const text = found["text"];
    return {
      team: found["team"],
      confidence: found["confidence"],
      stored: text === null ? null : JSON.parse(String(text)),
      status: found["status"],
    };
  }

  text(key: string): unknown {
    return this.app
      .prepare("select team_probabilities as text from listings where id = ?")
      .get(key)?.["text"];
  }

  async close(): Promise<void> {
    for (const opened of this.#connectors.splice(0)) {
      await opened.close();
    }
    this.file.remove();
  }
}

const sheets: Sheet[] = [];
afterEach(async () => {
  for (const made of sheets.splice(0)) {
    await made.close();
  }
});

function sheet(flavor: Flavor): Sheet {
  const made = new Sheet(flavor);
  sheets.push(made);
  return made;
}

/** One record of `questionSet`, installed and written once; its key and the hash it was read at. */
async function oneRecord(flavor: Flavor, questionSet: QuestionSet) {
  const made = sheet(flavor);
  await made.migrate(questionSet);
  const connector = await made.connector(questionSet);
  made.edit("r1", "a listing");
  const hash = (await connector.read(["r1"])).rows[0]?.hash ?? "";
  return { made, connector, hash };
}

const team = (decision: Decision, status: RecordDecision["status"]): RecordDecision => ({
  decisions: { team: decision },
  status,
});

describe.each(FLAVORS)("write-probabilities on $name", (flavor) => {
  describe("the column beside the decision", () => {
    const set = setWith(teamWith(AWKWARD));
    const keyed = keyedBy(AWKWARD, [0.4, 0.2, 0.1, 0.1, 0.1, 0.05, 0.05]);
    const decided: Decision = {
      kind: "decided",
      value: "sales.emea",
      probabilityOrConfidence: 0.3,
      probabilities: keyed,
    };

    it("a decided choice: JSON text in option order, every name kept, json_extract reading each number", async () => {
      const { made, connector, hash } = await oneRecord(flavor, set);

      expect(await connector.write("r1", team(decided, "done"), hash)).toEqual({ written: true });

      // The object core hands over lists "42" first; the text keeps the option order.
      expect(Object.keys(keyed)[0]).toBe("42");
      expect(made.text("r1")).toBe(
        `{"sales.emea":0.4,"O'Brien \\"ops\\"":0.2,"back\\\\slash":0.1,"nul\\u0000tab\\tend":0.1,"équipe ñ ✓ 日本":0.1,"__proto__":0.05,"42":0.05}`,
      );
      expect(made.row("r1")).toEqual({
        team: "sales.emea",
        confidence: 0.3,
        stored: keyed,
        status: "done",
      });
      // SQLite's own JSON functions read it: valid, an object, each key and number in order.
      expect(
        made.app
          .prepare(
            "select json_valid(team_probabilities) as valid, json_type(team_probabilities) as type from listings",
          )
          .get(),
      ).toEqual({ valid: 1, type: "object" });
      expect(
        made.app
          .prepare(
            "select e.key, e.value, e.type from listings, json_each(listings.team_probabilities) e",
          )
          .all(),
      ).toEqual(AWKWARD.map((name) => ({ key: name, value: keyed[name], type: "real" })));
      expect(
        made.app
          .prepare(
            `select json_extract(team_probabilities, '$."sales.emea"') as emea from listings`,
          )
          .get(),
      ).toEqual({ emea: 0.4 });
    });

    it("every number reads back as the double written, the tiny ones in exponent form too", async () => {
      const numbers = [
        1e-7,
        5e-324,
        2.2250738585072014e-308,
        1.2345678901234567e-12,
        0.1 + 0.2,
        1 / 3,
        1 - 2 ** -53,
        0.30000000000000004,
        0,
        1,
      ];
      // A fixed sweep over (0, 1): a linear congruential generator, so the run repeats exactly.
      let seed = 261;
      for (let index = 0; index < 400; index += 1) {
        seed = (seed * 1103515245 + 12345) % 2 ** 31;
        numbers.push((seed / 2 ** 31) ** (1 + (index % 9) * 4));
      }
      const names = numbers.map((_, index) => `option ${index}`);
      const { made, connector, hash } = await oneRecord(flavor, setWith(teamWith(names)));

      await connector.write(
        "r1",
        team(
          {
            kind: "decided",
            value: "option 0",
            probabilityOrConfidence: 0.1,
            probabilities: keyedBy(names, numbers),
          },
          "done",
        ),
        hash,
      );

      const read = made.app
        .prepare("select e.value from listings, json_each(listings.team_probabilities) e")
        .all()
        .map((one) => one["value"]);
      expect(read).toEqual(numbers);
      expect(String(made.text("r1"))).toContain('"option 0":1e-7');
      // And compared in SQL with the number bound as a real: equal, for every one.
      for (const [index, number] of numbers.entries()) {
        expect(
          made.app
            .prepare(
              "select json_extract(team_probabilities, ?) = ? as same from listings where id = 'r1'",
            )
            .get(`$."option ${index}"`, number),
        ).toEqual({ same: 1 });
      }
    });

    it("NULL in review, kept by a person, unchanged by a refused or a status-only write, NULL when untied", async () => {
      const { made, connector, hash } = await oneRecord(flavor, set);
      await connector.write("r1", team(decided, "done"), hash);

      await connector.write("r1", team({ kind: "needs_review" }, "needs_review"), hash);
      expect(made.row("r1")).toMatchObject({ team: null, confidence: null, stored: null });

      const byPerson: Decision = { ...decided, value: "42" };
      await connector.write("r1", { ...team(byPerson, "done"), reviewed: true }, hash);
      expect(made.row("r1")).toMatchObject({ team: "42", confidence: 0.3, stored: keyed });

      const other = keyedBy(AWKWARD, [0, 0, 0, 0, 0, 0, 1]);
      expect(
        await connector.write("r1", team({ ...decided, probabilities: other }, "done"), "stale"),
      ).toEqual({ written: false });
      expect(made.row("r1")).toMatchObject({ stored: keyed });
      expect(await connector.write("r1", { decisions: {}, status: "error" }, hash)).toEqual({
        written: true,
      });
      expect(made.row("r1")).toMatchObject({ confidence: 0.3, stored: keyed, status: "error" });

      const { probabilities: _dropped, ...untied } = decided;
      expect(await connector.write("r1", team(untied, "done"), hash)).toEqual({ written: true });
      expect(made.row("r1")).toMatchObject({ confidence: 0.3, stored: null });
    });

    it("a state changed under the write leaves the column as it was: the hash still decides", async () => {
      const { made, connector, hash } = await oneRecord(flavor, set);
      await connector.write("r1", team(decided, "done"), hash);
      made.edit("r1", "changed by the application");

      const other = keyedBy(AWKWARD, [0, 0, 0, 0, 0, 0, 1]);
      expect(
        await connector.write("r1", team({ ...decided, probabilities: other }, "done"), hash),
      ).toEqual({ written: false });
      expect(made.row("r1")).toMatchObject({ stored: keyed });
    });

    it("storeProbabilities off: no column is installed, and the write names none", async () => {
      const off = setWith(teamWith(AWKWARD, false));
      const { made, connector, hash } = await oneRecord(flavor, off);

      expect(await connector.write("r1", team(decided, "done"), hash)).toEqual({ written: true });

      const columns = made.app
        .prepare("select name from pragma_table_info('listings')")
        .all()
        .map((one) => one["name"]);
      expect(columns).toContain("team_confidence");
      expect(columns).not.toContain("team_probabilities");
      expect(made.app.prepare("select team from listings").get()).toEqual({ team: "sales.emea" });
    });

    it("an install made before the column existed: the write fails naming it, doctor says so, and migrate ends both", async () => {
      const made = sheet(flavor);
      await made.migrate(setWith(teamWith(AWKWARD, false)));
      // The config turns storeProbabilities on; migrate has not run.
      const connector = await made.connector(set);
      made.edit("r1", "a listing");
      const hash = (await connector.read(["r1"])).rows[0]?.hash ?? "";

      await expect(connector.write("r1", team(decided, "done"), hash)).rejects.toThrow(
        "team_probabilities",
      );
      const checks = await made.engine.doctor(made.target(set), made.url, deps);
      expect(checks.find((check) => check.name === "install")).toEqual({
        name: "install",
        status: "fail",
        detail: "listings has no column team_probabilities, which the question set needs",
        fix: "run facetdb migrate: it adds the columns the table lacks, each marked as FacetDB's",
      });

      await made.migrate(set);
      expect(await connector.write("r1", team(decided, "done"), hash)).toEqual({ written: true });
      expect(made.row("r1")).toMatchObject({ stored: keyed });
      expect(
        (await made.engine.doctor(made.target(set), made.url, deps)).find(
          (check) => check.name === "install",
        )?.status,
      ).toBe("ok");
    });
  });

  describe("an answer from before the options changed, through the real review service", () => {
    const V1 = ["billing", "bug", "sales"];

    function teamAnswer(probabilities: readonly number[], named: boolean): Answer {
      const top = V1[probabilities.indexOf(Math.max(...probabilities))] ?? "";
      return named
        ? { type: "choice", top, probabilities, options: V1 }
        : { type: "choice", top, probabilities };
    }

    /**
     * One record answered under version 1 (`answers`), written and queued for review as the worker
     * leaves it; the review service runs under version 2, whose team options are `present`.
     */
    async function reviewed(
      present: readonly string[],
      answers: Record<string, Answer>,
      version = 1,
    ) {
      const now = setWith(teamWith(present));
      const made = sheet(flavor);
      await made.migrate(now);
      const connector = await made.connector(now);
      made.edit("r1", "a listing");
      const hash = (await connector.read(["r1"])).rows[0]?.hash ?? "";
      const clock = new FakeClock(1_700_000_000_000);
      const log = new FakeDecisionLog();
      const queue = new FakeReviewQueue();
      const entry: AnswerEntry = {
        kind: "answer",
        key: "r1",
        version,
        model: "jev-1.14.0",
        stateHash: hash,
        answers,
        usage: { inputTokens: 100, outputTokens: 8 },
        at: new Date(clock.now()),
      };
      const writes: RecordDecision[] = [];
      await recordAnswer(entry, setWith(teamWith(V1)), log, (key, decision, expected) => {
        writes.push(decision);
        return connector.write(key, decision, expected);
      });
      const [written] = writes;
      if (written === undefined || written.status !== "needs_review") {
        throw new Error("the seed's answer did not leave the record for review");
      }
      await queue.upsert({
        source: SOURCE,
        ...reviewEntryOf({
          key: "r1",
          stateHash: hash,
          decisions: written.decisions,
          answers,
          since: entry.at,
        }),
      });
      clock.advance(1_000);
      const service = createReviewService({
        queue,
        log: new Map([[SOURCE, log]]),
        connectors: new Map([[SOURCE, connector]]),
        actions: new Map([[SOURCE, []]]),
        questionSets: new Map([[SOURCE, { questionSet: now, version: 2 }]]),
        clock,
      });
      const card = await service.open("alice", {});
      if (card === null) {
        throw new Error("the record's card did not open");
      }
      const ref = { source: card.source, key: card.key, stateHash: card.stateHash };
      return { service, ref, row: () => made.row("r1") };
    }

    it("an option added: a person's decision on the choice writes, the column NULL beside the confidence", async () => {
      const t = await reviewed([...V1, "legal"], {
        scam: { type: "noul", probability: 0.95 },
        team: teamAnswer([0.4, 0.35, 0.25], true),
      });

      expect(await t.service.decide("alice", t.ref, "team", "legal")).toMatchObject({
        kind: "decided",
        status: "done",
      });

      expect(t.row()).toMatchObject({ team: "legal", stored: null, status: "done" });
      expect(t.row().confidence).not.toBeNull();
    });

    it("an option added: a decision on another question of the card writes, and so does its undo", async () => {
      const t = await reviewed([...V1, "legal"], {
        scam: { type: "noul", probability: 0.5 },
        team: teamAnswer([0.8, 0.15, 0.05], true),
      });

      expect(await t.service.decide("alice", t.ref, "scam", false)).toMatchObject({
        kind: "decided",
        status: "done",
      });
      expect(t.row()).toMatchObject({ team: "billing", stored: null, status: "done" });

      expect(await t.service.undo("alice", t.ref, "scam")).toMatchObject({
        kind: "undone",
        status: "needs_review",
      });
      expect(t.row()).toMatchObject({ team: "billing", stored: null, status: "needs_review" });
    });

    it("options reordered, the answer naming its options: each option keeps its own number, in the present order", async () => {
      const t = await reviewed([...V1].reverse(), {
        scam: { type: "noul", probability: 0.95 },
        team: teamAnswer([0.4, 0.35, 0.25], true),
      });

      await t.service.decide("alice", t.ref, "team", "billing");

      expect(t.row().stored).toEqual({ sales: 0.25, bug: 0.35, billing: 0.4 });
      expect(Object.keys(t.row().stored as object)).toEqual(["sales", "bug", "billing"]);
    });

    it("an answer logged by an earlier version at an older version: NULL, never another option's number", async () => {
      const t = await reviewed([...V1].reverse(), {
        scam: { type: "noul", probability: 0.95 },
        team: teamAnswer([0.4, 0.35, 0.25], false),
      });

      await t.service.decide("alice", t.ref, "team", "billing");

      expect(t.row()).toMatchObject({ team: "billing", stored: null, status: "done" });
    });

    it("an answer logged by an earlier version at the version in force: its order is the present one", async () => {
      const t = await reviewed(
        V1,
        { scam: { type: "noul", probability: 0.95 }, team: teamAnswer([0.4, 0.35, 0.25], false) },
        2,
      );

      await t.service.decide("alice", t.ref, "team", "bug");

      expect(t.row().stored).toEqual({ billing: 0.4, bug: 0.35, sales: 0.25 });
    });

    it("a re-apply over answers from before and after the change finishes, by name where tied, NULL where not", async () => {
      const now = setWith(teamWith(["legal", "sales", "billing", "bug"]));
      const made = sheet(flavor);
      await made.migrate(now);
      const connector = await made.connector(now);
      const log = new FakeDecisionLog();
      const logged: [key: string, version: number, answer: Answer][] = [
        ["r1", 1, teamAnswer([0.4, 0.35, 0.25], true)],
        ["r2", 1, teamAnswer([0.4, 0.35, 0.25], false)],
        [
          "r3",
          2,
          {
            type: "choice",
            top: "bug",
            probabilities: [0.1, 0.2, 0.3, 0.4],
            options: ["sales", "legal", "billing", "bug"],
          },
        ],
      ];
      for (const [key, version, answer] of logged) {
        made.edit(key, key);
        const hash = (await connector.read([key])).rows[0]?.hash ?? "";
        await log.appendAnswer({
          kind: "answer",
          key,
          version,
          model: "jev-1.14.0",
          stateHash: hash,
          answers: { scam: { type: "noul", probability: 0.95 }, team: answer },
          usage: { inputTokens: 100, outputTokens: 8 },
          at: new Date(1_700_000_000_000),
        });
      }

      const report = await reapplyThresholds(
        now,
        { team: { confidenceAtLeast: 0.01 } },
        log,
        (key, decision, hash) => connector.write(key, decision, hash),
        2,
      );

      expect([...report.written].sort()).toEqual(["r1", "r2", "r3"]);
      expect(["r1", "r2", "r3"].map((key) => made.row(key).stored)).toEqual([
        null,
        null,
        { legal: 0.2, sales: 0.1, billing: 0.3, bug: 0.4 },
      ]);
      expect(made.text("r3")).toBe('{"legal":0.2,"sales":0.1,"billing":0.3,"bug":0.4}');
      expect(["r1", "r2", "r3"].map((key) => made.row(key).confidence === null)).toEqual([
        false,
        false,
        false,
      ]);
    });
  });

  it("a table rebuilt without FacetDB's columns: migrate adds them back, and backfill --from-log restores the list", async () => {
    const set = setWith(teamWith(["billing", "bug", "sales"]));
    const { made, connector, hash } = await oneRecord(flavor, set);
    const log = new FakeDecisionLog();
    await recordAnswer(
      {
        kind: "answer",
        key: "r1",
        version: 1,
        model: "jev-1.14.0",
        stateHash: hash,
        answers: {
          scam: { type: "noul", probability: 0.95 },
          team: {
            type: "choice",
            top: "bug",
            probabilities: [0.05, 0.9, 0.05],
            options: ["billing", "bug", "sales"],
          },
        },
        usage: { inputTokens: 100, outputTokens: 8 },
        at: new Date(START),
      },
      set,
      log,
      (key, decision, expected) => connector.write(key, decision, expected),
    );
    expect(made.row("r1").stored).toEqual({ billing: 0.05, bug: 0.9, sales: 0.05 });

    // An ORM migration that rebuilds the table from its own model, which lacks FacetDB's columns.
    made.app.exec(`create table listings_new (id text primary key, title text, body text);
      insert into listings_new select id, title, body from listings;
      drop table listings;
      alter table listings_new rename to listings;`);
    await made.migrate(set);
    expect(made.row("r1")).toMatchObject({ team: null, stored: null, status: "pending" });

    const restoring = await made.connector(set);
    const report = await restoreFromLog(
      { questionSet: set, log, connector: restoring, follow: async () => {}, clock: made.clock },
      { pace: 100, confirm: () => true },
    );

    expect(report.written).toEqual(["r1"]);
    expect(made.row("r1")).toEqual({
      team: "bug",
      confidence: expect.any(Number),
      stored: { billing: 0.05, bug: 0.9, sales: 0.05 },
      status: "done",
    });
  });
});

describe("write-probabilities: one statement, bound, inside the hash-guarded transaction", () => {
  it("the decision and its list go in one update, the JSON a parameter and never part of the SQL", async () => {
    const made = sheet(FLAVORS[0] as Flavor);
    const set = setWith(teamWith(["sales.emea", `x'); drop table listings; --`]));
    await made.migrate(set);
    made.edit("r1", "a listing");
    const statements: { readonly sql: string; readonly params: readonly unknown[] }[] = [];
    let inTransaction = false;
    const recording = (path: string): SqliteClient => {
      const inner = openNodeSqlite(path);
      return {
        ...inner,
        transaction: (work) =>
          inner.transaction((tx) => {
            inTransaction = true;
            return work({
              ...tx,
              run: (sql, params = []) => {
                statements.push({ sql, params });
                return tx.run(sql, params);
              },
            }).finally(() => {
              inTransaction = false;
            });
          }),
        run: (sql, params = []) => {
          if (!inTransaction) {
            statements.push({ sql: `(outside) ${sql}`, params });
          }
          return inner.run(sql, params);
        },
      };
    };
    const connector = await createSqliteConnector(made.target(set), made.file.path, {
      clock: made.clock,
      open: recording,
      ...SILENT_VOICE,
    });
    try {
      const hash = (await connector.read(["r1"])).rows[0]?.hash ?? "";
      const keyed = { "sales.emea": 0.75, [`x'); drop table listings; --`]: 0.25 };

      await connector.write(
        "r1",
        team(
          {
            kind: "decided",
            value: "sales.emea",
            probabilityOrConfidence: 0.5,
            probabilities: keyed,
          },
          "done",
        ),
        hash,
      );

      expect(statements).toHaveLength(1);
      const [update] = statements;
      expect(update?.sql).toMatch(
        /^update "listings" set "team" = \?, "team_confidence" = \?, "team_probabilities" = \?, /,
      );
      expect(update?.sql).not.toContain("drop table");
      expect(update?.params).toContain(`{"sales.emea":0.75,"x'); drop table listings; --":0.25}`);
      expect(made.row("r1").stored).toEqual(keyed);
    } finally {
      await connector.close();
    }
  });
});
