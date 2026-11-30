import {
  type Answer,
  type AnswerEntry,
  type BackfillProgress,
  type ChoiceQuestion,
  type CursorStore,
  createReviewService,
  type Decision,
  type EngineTarget,
  type NoulQuestion,
  type QuestionSet,
  type RecordDecision,
  reapplyThresholds,
  recordAnswer,
  reviewEntryOf,
} from "@facetdb/core";
import { FakeClock, FakeDecisionLog, FakeReviewQueue } from "@facetdb/core/testing";
import { BSON } from "mongodb";
import { afterEach, describe, expect, it } from "vitest";
import { FakeWorkerMongo } from "../testing/index.ts";
import {
  createMongoConnector,
  type MongoConnector,
  optionOfField,
  probabilitiesDocument,
  probabilityField,
} from "./index.ts";

/**
 * With `storeProbabilities` on, the MongoDB connector sets a choice's option probabilities under
 * `facetdb.<name>_probabilities` in the same `$set` as its answer: an embedded document keyed by
 * option name, each name that is not a plain field name written escaped (`probabilityField`: a `%`,
 * a `.`, a NUL and a leading `$`), in the question's option order; null whenever `_confidence` is
 * null, and null when the answer the decision rests on cannot be tied to the present options, so no
 * write ever fails over the field. Against the recording fake of the worker's connection, which
 * refuses the field names the driver or a supported server refuses inside an update's value, as
 * they do; connector.db.test.ts runs the contract's case on a real replica set.
 */

const START = Date.parse("2026-11-19T09:00:00.000Z");
const PROJECT = { id: "proj_listings", name: "Listings" };
const URL = "mongodb://facetdb_worker:pw@127.0.0.1:27017/app";
const SOURCE = "proj_listings:listings";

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
 * Option names a MongoDB field name cannot be as they are (a dot, a leading `$`, a NUL), names
 * that look like the escape itself, and names that need none: quotes, a backslash, letters
 * outside ASCII, `__proto__`, a `$` inside a name, and a number-like name last.
 */
const AWKWARD = [
  "sales.emea",
  "$price",
  "nul\u0000end",
  "50%",
  "a%2Eb",
  "a.b",
  `O'Brien "ops"`,
  "back\\slash",
  "équipe ñ ✓ 日本",
  "__proto__",
  "US$",
  "42",
];

const keyedBy = (names: readonly string[], numbers: readonly number[]) =>
  Object.fromEntries(names.map((name, index) => [name, numbers[index] ?? 0]));

/** A stored `_probabilities` document read back to option names, or null. */
function decoded(stored: unknown): Record<string, unknown> | null {
  if (stored === null || stored === undefined) {
    return null;
  }
  return Object.fromEntries(
    Object.entries(stored as Record<string, unknown>).map(([field, value]) => [
      optionOfField(field),
      value,
    ]),
  );
}

class NoCursors implements CursorStore {
  load(): Promise<BackfillProgress | undefined> {
    return Promise.resolve(undefined);
  }
  save(): Promise<void> {
    return Promise.resolve();
  }
}

function target(questionSet: QuestionSet): EngineTarget {
  return {
    project: PROJECT,
    source: "listings",
    table: "listings",
    storage: "inline",
    onChange: "keep",
    questionSet,
    urlVariable: "LISTINGS_URL",
  };
}

const opened: MongoConnector[] = [];
afterEach(async () => {
  for (const connector of opened.splice(0)) {
    await connector.close();
  }
});

/** A fake server with the install as the worker sees it, the given documents, and a connector. */
async function world(questionSet: QuestionSet, ids: readonly string[] = ["r1"]) {
  const fake = new FakeWorkerMongo();
  fake.insert("facetdb_meta", {
    _id: "owner:listings",
    project: PROJECT.id,
    source: "listings",
    installedAt: new Date(START - 60_000),
  });
  fake.documents("facetdb_jobs");
  for (const id of ids) {
    fake.insert("listings", { _id: id, title: id, body: "its text" });
  }
  const connector = await createMongoConnector(target(questionSet), URL, {
    clock: new FakeClock(START),
    cursors: new NoCursors(),
    allowInsecure: false,
    warn: () => {},
    connect: fake.connect,
    workerId: "w1",
  });
  opened.push(connector);
  const facetdb = (id: string): Record<string, unknown> => {
    const document = fake.documents("listings").find((one) => one["_id"] === id);
    return (document?.["facetdb"] ?? {}) as Record<string, unknown>;
  };
  const hashOf = async (id: string) => (await connector.read([id])).rows[0]?.hash ?? "";
  const row = (id: string) => {
    const sub = facetdb(id);
    return {
      team: sub["team"],
      confidence: sub["team_confidence"],
      stored: decoded(sub["team_probabilities"]),
      status: sub["status"],
    };
  };
  return { fake, connector, facetdb, hashOf, row };
}

const team = (decision: Decision, status: RecordDecision["status"]): RecordDecision => ({
  decisions: { team: decision },
  status,
});

describe("write-probabilities: the facetdb subdocument", () => {
  const set = setWith(teamWith(AWKWARD));
  const keyed = keyedBy(
    AWKWARD,
    [0.3, 0.1, 0.1, 0.1, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05],
  );
  const decided: Decision = {
    kind: "decided",
    value: "sales.emea",
    probabilityOrConfidence: 0.2,
    probabilities: keyed,
  };

  it("a decided choice: one field per option in the same $set, each key a plain field name, read back to its option", async () => {
    const t = await world(set);

    expect(await t.connector.write("r1", team(decided, "done"), await t.hashOf("r1"))).toEqual({
      written: true,
    });

    const stored = t.facetdb("r1")["team_probabilities"] as Record<string, unknown>;
    expect(stored).toEqual({
      "sales%2Eemea": 0.3,
      "%24price": 0.1,
      "nul%00end": 0.1,
      "50%25": 0.1,
      "a%252Eb": 0.05,
      "a%2Eb": 0.05,
      [`O'Brien "ops"`]: 0.05,
      "back\\slash": 0.05,
      "équipe ñ ✓ 日本": 0.05,
      ["__proto__"]: 0.05,
      US$: 0.05,
      "42": 0.05,
    });
    for (const field of Object.keys(stored)) {
      expect(field).not.toMatch(/^\$|\.|\0/);
    }
    expect(t.row("r1")).toEqual({
      team: "sales.emea",
      confidence: 0.2,
      stored: keyed,
      status: "done",
    });
  });

  it("sends the document in option order, which a plain object would not keep for a number-like name", () => {
    expect(Object.keys(keyed).at(0)).toBe("42");
    const sent = probabilitiesDocument(teamWith(AWKWARD), keyed);
    expect([...sent.keys()]).toEqual(AWKWARD.map(probabilityField));

    // The driver's own serializer writes the Map's fields in that order, inside an update's `$set`.
    const bytes = Buffer.from(
      BSON.serialize({ $set: { "facetdb.team_probabilities": sent, "facetdb.status": "done" } }),
    );
    const offsets = [...sent.keys()].map((field) =>
      bytes.indexOf(`\u0001${field}\u0000`, 0, "utf8"),
    );
    expect(offsets.every((offset) => offset > 0)).toBe(true);
    expect(offsets).toEqual([...offsets].sort((a, b) => a - b));
    // A plain object of the same entries puts "42" first.
    const plain = Buffer.from(BSON.serialize({ x: Object.fromEntries(sent) }));
    expect(plain.indexOf("\u000142\u0000", 0, "utf8")).toBeLessThan(
      plain.indexOf("\u0001sales%2Eemea\u0000", 0, "utf8"),
    );
  });

  it("the driver refuses a NUL in a field name outright: unescaped, the whole write would fail", () => {
    expect(() => BSON.serialize({ x: { "nul\u0000end": 0.1 } })).toThrow("null bytes");
    expect(() =>
      BSON.serialize({ x: probabilitiesDocument(teamWith(AWKWARD), keyed) }),
    ).not.toThrow();
  });

  it("the escape reads back to every name, and two names never share a key", () => {
    const names = [...AWKWARD, "%", "%25", "%%2E.", "$", "$$", ".$", "\u0000%00", "plain"];
    expect(names.map((name) => optionOfField(probabilityField(name)))).toEqual(names);
    expect(new Set(names.map(probabilityField)).size).toBe(names.length);
    expect(probabilityField("billing")).toBe("billing");
  });

  it("the fake refuses what the server and the driver refuse: an unescaped name would fail the write", async () => {
    const t = await world(set);
    const client = t.fake.connect(URL, "app", { forceTls: false, maxAwaitMs: 1_000 });
    for (const name of ["sales.emea", "$price", "nul\u0000end"]) {
      await expect(
        client.transaction((tx) =>
          tx.updateOne(
            "listings",
            { _id: "r1" },
            { $set: { "facetdb.status": "done", "facetdb.team_probabilities": { [name]: 1 } } },
          ),
        ),
      ).rejects.toThrow("is not valid for storage");
    }
    // Refused whole: not even the status was set.
    expect(t.facetdb("r1")).toEqual({});
  });

  it("null in review, kept by a person, unchanged by a refused or a status-only write, null when untied", async () => {
    const t = await world(set);
    const hash = await t.hashOf("r1");
    await t.connector.write("r1", team(decided, "done"), hash);

    await t.connector.write("r1", team({ kind: "needs_review" }, "needs_review"), hash);
    expect(t.row("r1")).toMatchObject({ team: null, confidence: null, stored: null });
    expect(t.facetdb("r1")["team_probabilities"]).toBeNull();

    await t.connector.write(
      "r1",
      { ...team({ ...decided, value: "42" }, "done"), reviewed: true },
      hash,
    );
    expect(t.row("r1")).toMatchObject({ team: "42", confidence: 0.2, stored: keyed });

    const other = keyedBy(AWKWARD, [1]);
    expect(
      await t.connector.write("r1", team({ ...decided, probabilities: other }, "done"), "stale"),
    ).toEqual({ written: false });
    expect(t.row("r1")).toMatchObject({ stored: keyed });
    expect(await t.connector.write("r1", { decisions: {}, status: "error" }, hash)).toEqual({
      written: true,
    });
    expect(t.row("r1")).toMatchObject({ confidence: 0.2, stored: keyed, status: "error" });

    const { probabilities: _dropped, ...untied } = decided;
    expect(await t.connector.write("r1", team(untied, "done"), hash)).toEqual({ written: true });
    expect(t.row("r1")).toMatchObject({ confidence: 0.2, stored: null });
  });

  it("storeProbabilities off: the field is never written", async () => {
    const t = await world(setWith(teamWith(AWKWARD, false)));

    expect(await t.connector.write("r1", team(decided, "done"), await t.hashOf("r1"))).toEqual({
      written: true,
    });

    expect(t.facetdb("r1")).toMatchObject({ team: "sales.emea", team_confidence: 0.2 });
    expect(Object.keys(t.facetdb("r1"))).not.toContain("team_probabilities");
  });
});

describe("write-probabilities: an answer from before the options changed, through the real review service", () => {
  const V1 = ["billing", "bug", "sales"];

  function teamAnswer(probabilities: readonly number[], named: boolean): Answer {
    const top = V1[probabilities.indexOf(Math.max(...probabilities))] ?? "";
    return named
      ? { type: "choice", top, probabilities, options: V1 }
      : { type: "choice", top, probabilities };
  }

  async function reviewed(
    present: readonly string[],
    answers: Record<string, Answer>,
    version = 1,
  ) {
    const now = setWith(teamWith(present));
    const t = await world(now);
    const hash = await t.hashOf("r1");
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
      return t.connector.write(key, decision, expected);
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
      connectors: new Map([[SOURCE, t.connector]]),
      actions: new Map([[SOURCE, []]]),
      questionSets: new Map([[SOURCE, { questionSet: now, version: 2 }]]),
      clock,
    });
    const card = await service.open("alice", {});
    if (card === null) {
      throw new Error("the record's card did not open");
    }
    const ref = { source: card.source, key: card.key, stateHash: card.stateHash };
    return { service, ref, row: () => t.row("r1"), facetdb: () => t.facetdb("r1") };
  }

  it("an option added: a person's decision on the choice writes, the field null beside the confidence", async () => {
    const t = await reviewed([...V1, "legal"], {
      scam: { type: "noul", probability: 0.95 },
      team: teamAnswer([0.4, 0.35, 0.25], true),
    });

    expect(await t.service.decide("alice", t.ref, "team", "legal")).toMatchObject({
      kind: "decided",
      status: "done",
    });

    expect(t.row()).toMatchObject({ team: "legal", stored: null, status: "done" });
    expect(t.facetdb()["team_probabilities"]).toBeNull();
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

  it("options reordered, the answer naming its options: each option keeps its own number", async () => {
    const t = await reviewed([...V1].reverse(), {
      scam: { type: "noul", probability: 0.95 },
      team: teamAnswer([0.4, 0.35, 0.25], true),
    });

    await t.service.decide("alice", t.ref, "team", "billing");

    expect(t.row().stored).toEqual({ sales: 0.25, bug: 0.35, billing: 0.4 });
  });

  it("an answer logged by an earlier version at an older version: null, never another option's number", async () => {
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

  it("a re-apply over answers from before and after the change finishes, by name where tied, null where not", async () => {
    const now = setWith(teamWith(["legal", "sales", "billing", "bug"]));
    const t = await world(now, ["r1", "r2", "r3"]);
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
      await log.appendAnswer({
        kind: "answer",
        key,
        version,
        model: "jev-1.14.0",
        stateHash: await t.hashOf(key),
        answers: { scam: { type: "noul", probability: 0.95 }, team: answer },
        usage: { inputTokens: 100, outputTokens: 8 },
        at: new Date(1_700_000_000_000),
      });
    }

    const report = await reapplyThresholds(
      now,
      { team: { confidenceAtLeast: 0.01 } },
      log,
      (key, decision, hash) => t.connector.write(key, decision, hash),
      2,
    );

    expect([...report.written].sort()).toEqual(["r1", "r2", "r3"]);
    expect(["r1", "r2", "r3"].map((key) => t.row(key).stored)).toEqual([
      null,
      null,
      { legal: 0.2, sales: 0.1, billing: 0.3, bug: 0.4 },
    ]);
    expect(["r1", "r2", "r3"].map((key) => t.row(key).confidence === null)).toEqual([
      false,
      false,
      false,
    ]);
  });
});
