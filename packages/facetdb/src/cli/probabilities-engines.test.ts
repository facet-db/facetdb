import type {
  BackfillProgress,
  ChoiceQuestion,
  CursorStore,
  EngineTarget,
  QuestionSet,
  RecordDecision,
} from "@facetdb/core";
import { FakeClock, SILENT_VOICE } from "@facetdb/core/testing";
import { createMongoConnector, optionOfField, probabilityField } from "@facetdb/mongodb";
import { FakeWorkerMongo } from "@facetdb/mongodb/testing";
import { createSqliteEngine } from "@facetdb/sqlite";
import { type TemporaryDatabase, temporaryDatabase } from "@facetdb/sqlite/testing";
import { afterEach, describe, expect, it } from "vitest";
import { choice, facetdb, noul } from "../config/index.ts";
import { ENGINE_URLS } from "./commands/fixtures/engines.ts";
import { probabilityKey, renderDeclaration } from "./commands/types.ts";
import { typesOf } from "./engines.ts";

/**
 * Across the engines: the JSON a SQLite column holds parses to the same object MongoDB's field
 * holds for the same decision, MongoDB's keys read back to option names by `optionOfField` (and
 * equal as stored wherever every name is a plain field name); and `facetdb types` declares the keys
 * each engine stores, MongoDB's escaped by the connector's own rule.
 */

const START = Date.parse("2026-11-19T09:00:00.000Z");
const ESCAPABLE = ["sales.emea", "$price", "50%", "nul\u0000end", "a%2Eb", "US$", "plain", "42"];

function teamWith(names: readonly string[]): ChoiceQuestion {
  return {
    type: "choice",
    name: "team",
    instructions: "Which team should handle this?",
    options: names.map((name) => ({ name, description: `The ${name} team` })),
    stakes: "low",
    storeProbabilities: true,
  };
}

function target(names: readonly string[]): EngineTarget {
  const questionSet: QuestionSet = {
    questions: [teamWith(names)],
    read: ["title"],
    model: "jev-1.14.0",
    thresholds: {},
  };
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

class NoCursors implements CursorStore {
  load(): Promise<BackfillProgress | undefined> {
    return Promise.resolve(undefined);
  }
  save(): Promise<void> {
    return Promise.resolve();
  }
}

const files: TemporaryDatabase[] = [];
const closing: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closing.splice(0)) {
    await close();
  }
  for (const file of files.splice(0)) {
    file.remove();
  }
});

/** One decision written by the SQLite connector: the column's text. */
async function onSqlite(names: readonly string[], decision: RecordDecision): Promise<string> {
  const file = temporaryDatabase();
  files.push(file);
  const app = file.open();
  app.exec("create table listings (id text primary key, title text)");
  app.prepare("insert into listings values ('r1', 'a listing')").run();
  const engine = createSqliteEngine();
  const deps = {
    clock: new FakeClock(START),
    allowInsecure: false,
    storeShared: false,
    ...SILENT_VOICE,
  };
  const planned = await engine.planInstall(target(names), file.path, deps);
  if (!planned.ok) {
    throw new Error(planned.refusal.message);
  }
  expect((await engine.run(target(names), planned.plan, file.path, deps)).stopped).toBeUndefined();
  const connector = await engine.open(target(names), file.path, deps);
  closing.push(() => connector.close());
  const hash = (await connector.read(["r1"])).rows[0]?.hash ?? "";
  expect(await connector.write("r1", decision, hash)).toEqual({ written: true });
  return String(app.prepare("select team_probabilities as text from listings").get()?.["text"]);
}

/** The same decision written by the MongoDB connector: the stored embedded document. */
async function onMongo(names: readonly string[], decision: RecordDecision): Promise<unknown> {
  const fake = new FakeWorkerMongo();
  fake.insert("facetdb_meta", {
    _id: "owner:listings",
    project: "proj_listings",
    source: "listings",
    installedAt: new Date(START),
  });
  fake.documents("facetdb_jobs");
  fake.insert("listings", { _id: "r1", title: "a listing" });
  const connector = await createMongoConnector(
    target(names),
    "mongodb://facetdb_worker:pw@127.0.0.1:27017/app",
    {
      clock: new FakeClock(START),
      cursors: new NoCursors(),
      allowInsecure: false,
      warn: () => {},
      connect: fake.connect,
    },
  );
  closing.push(() => connector.close());
  const hash = (await connector.read(["r1"])).rows[0]?.hash ?? "";
  expect(await connector.write("r1", decision, hash)).toEqual({ written: true });
  const sub = fake.documents("listings")[0]?.["facetdb"] as Record<string, unknown>;
  return sub["team_probabilities"];
}

function decided(names: readonly string[]): RecordDecision {
  return {
    decisions: {
      team: {
        kind: "decided",
        value: names[0] ?? "",
        probabilityOrConfidence: 0.4,
        probabilities: Object.fromEntries(names.map((name, index) => [name, (index + 1) / 36])),
      },
    },
    status: "done",
  };
}

describe("probabilities across the engines", () => {
  it("plain option names: the SQLite JSON parses to the very object MongoDB stores", async () => {
    const names = ["billing", "bug", "équipe ñ ✓", `O'Brien "ops"`, "__proto__", "42"];
    const text = await onSqlite(names, decided(names));
    const stored = await onMongo(names, decided(names));

    expect(JSON.parse(text)).toEqual(stored);
  });

  it("names MongoDB keys escaped: the same object once its keys are read back to option names", async () => {
    const text = await onSqlite(ESCAPABLE, decided(ESCAPABLE));
    const stored = (await onMongo(ESCAPABLE, decided(ESCAPABLE))) as Record<string, number>;

    const named = Object.fromEntries(
      Object.entries(stored).map(([field, value]) => [optionOfField(field), value]),
    );
    expect(JSON.parse(text)).toEqual(named);
    expect(Object.keys(stored)).toEqual(expect.arrayContaining(ESCAPABLE.map(probabilityField)));
  });

  it("facetdb types spells MongoDB's key rule as the connector does, and every other engine's keys as the names", () => {
    const mongo = typesOf(ENGINE_URLS.mongodb)?.types;
    const sqlite = typesOf(ENGINE_URLS.sqlite)?.types;
    if (mongo === undefined || sqlite === undefined) {
      throw new Error("the scheme table reads no MongoDB or SQLite URL");
    }
    const names = [...ESCAPABLE, "%", "%25", "$", "$$", ".", "a..b", "\u0000", "trailing$"];
    expect(names.map((name) => probabilityKey(name, mongo))).toEqual(names.map(probabilityField));
    expect(names.map((name) => probabilityKey(name, sqlite))).toEqual(names);
  });

  it("the declaration types each engine's keys, and says MongoDB's escape where a name needs it", () => {
    const config = (database: string) =>
      facetdb({
        model: "jev-1.14.0",
        sources: [
          {
            name: "listings",
            database,
            table: "listings",
            read: ["title"],
            questions: {
              team: choice(
                "Which team should handle this?",
                { "sales.emea": "Sales in Europe", $price: "Pricing", billing: "Billing" },
                { storeProbabilities: true },
              ),
              scam: noul("Is this a scam?"),
            },
          },
        ],
      });

    const onMongoDb = renderDeclaration(config(ENGINE_URLS.mongodb));
    expect(onMongoDb).toContain(
      'team_probabilities?: { "sales%2Eemea": number; "%24price": number; billing: number } | null;',
    );
    expect(onMongoDb).toContain(
      '// In a choice\'s probabilities, an option name with a ".", a "%", a NUL or a leading "$" is keyed with each written %2E, %25, %00 or %24: "sales.emea" is "sales%2Eemea".',
    );
    const onSqliteFile = renderDeclaration(config(ENGINE_URLS.sqlite));
    expect(onSqliteFile).not.toContain("%2E");
    expect(onSqliteFile).not.toContain("is keyed with each written");
  });
});
