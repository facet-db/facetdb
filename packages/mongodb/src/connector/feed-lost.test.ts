import {
  type BackfillProgress,
  type CursorStore,
  type EngineTarget,
  type FeedLoss,
  lostRun,
  type QuestionSet,
  stateHash,
} from "@facetdb/core";
import { CONTRACT_QUESTIONS, FakeClock, SILENT_VOICE } from "@facetdb/core/testing";
import { afterEach, describe, expect, it } from "vitest";
import { createMongoEngine } from "../engine/index.ts";
import { FakeServerError, FakeWorkerMongo } from "../testing/index.ts";
import { createMongoConnector, type MongoConnector, stateOf, tokenRun } from "./index.ts";

/**
 * The end of a lost resume token's pass tells `feedLost` its figures, after the pass's `lost:` row
 * is saved, so the worker raises Change feed lost: counts only, never a document's key. The
 * callback is not awaited, and one that fails is said once in fixed words: the watch follows
 * changes all the same. Against the recording fake of the worker's connection.
 */

const START = Date.parse("2026-11-04T09:00:00.000Z");
const FIELDS = ["subject", "body"];
const PROJECT = { id: "proj_tickets", name: "Tickets" };
const URL = "mongodb://facetdb_worker:pw@127.0.0.1:27017/app";
const LOST = lostRun(PROJECT.id, "tickets");

const questionSet: QuestionSet = {
  questions: CONTRACT_QUESTIONS,
  read: FIELDS,
  model: "jev-1.14.0",
  thresholds: {},
};

const target: EngineTarget = {
  project: PROJECT,
  source: "tickets",
  table: "tickets",
  storage: "inline",
  onChange: "keep",
  questionSet,
  urlVariable: "TICKETS_URL",
};

type Doc = Record<string, unknown>;

/** The store's cursors as a map, each save noted in the fake's calls, so one order reads. */
class Cursors implements CursorStore {
  readonly saved = new Map<string, BackfillProgress>();
  readonly #fake: FakeWorkerMongo;
  constructor(fake: FakeWorkerMongo) {
    this.#fake = fake;
  }
  load(run: string): Promise<BackfillProgress | undefined> {
    return Promise.resolve(this.saved.get(run));
  }
  save(run: string, progress: BackfillProgress): Promise<void> {
    this.saved.set(run, progress);
    this.#fake.note(`save ${run}`);
    return Promise.resolve();
  }
}

const hashOf = (document: Doc) => stateHash(FIELDS, stateOf(document, FIELDS));

/** One answered document whose state moved, two never answered (secret-looking keys). */
function installed(): FakeWorkerMongo {
  const fake = new FakeWorkerMongo();
  fake.insert("facetdb_meta", {
    _id: "owner:tickets",
    project: PROJECT.id,
    source: "tickets",
    installedAt: new Date(START - 86_400_000),
  });
  fake.documents("facetdb_jobs");
  fake.insert(
    "tickets",
    {
      _id: "moved-key-1",
      subject: "edited",
      body: "b",
      facetdb: { status: "done", state_hash: hashOf({ subject: "then", body: "b" }) },
    },
    { _id: "customer-4411", subject: "never", body: "b" },
    { _id: "customer-4412", subject: "never", body: "b" },
  );
  return fake;
}

const opened: MongoConnector[] = [];
afterEach(async () => {
  for (const connector of opened.splice(0)) {
    await connector.close();
  }
});

async function open(fake: FakeWorkerMongo, feedLost?: (loss: FeedLoss) => Promise<void>) {
  const cursors = new Cursors(fake);
  cursors.saved.set(tokenRun(target), { cursor: '{"_data":"old"}', done: false });
  const warnings: string[] = [];
  const connector = await createMongoConnector(target, URL, {
    clock: new FakeClock(START),
    cursors,
    allowInsecure: false,
    warn: (line) => warnings.push(line),
    connect: fake.connect,
    workerId: "w1",
    scanPageSize: 2,
    ...(feedLost === undefined ? {} : { feedLost }),
  });
  opened.push(connector);
  return { connector, cursors, warnings };
}

const historyLost = () =>
  new FakeServerError(
    286,
    "ChangeStreamHistoryLost",
    "Resume of change stream was not possible, as the resume point may no longer be in the oplog.",
  );

/** Waits until `done()` holds, turning the event loop. */
async function until(done: () => boolean): Promise<void> {
  while (!done()) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe("a lost token's pass tells feedLost", () => {
  it("tells the pass's figures once, after its row is saved, and never a document's key", async () => {
    const fake = installed();
    fake.feed({ error: historyLost() });
    const told: FeedLoss[] = [];
    const { connector, cursors } = await open(fake, (loss) => {
      fake.note("feedLost");
      told.push(loss);
      return Promise.resolve();
    });
    const changes = connector.watch()[Symbol.asyncIterator]();
    expect((await changes.next()).value).toEqual(["moved-key-1"]);
    void changes.next().catch(() => undefined);
    await until(() => told.length > 0);

    expect(told).toEqual([{ source: "tickets", at: START, queued: 1, left: 2 }]);
    expect(JSON.stringify(told)).not.toMatch(/customer-44|moved-key/);
    expect(cursors.saved.get(LOST)).toEqual({
      cursor: '{"at":"2026-11-04T09:00:00.000Z","queued":1,"left":2}',
      done: true,
    });
    // The row first, then the callback.
    expect(fake.callsOf("note").map((call) => call.what)).toEqual([`save ${LOST}`, "feedLost"]);
  });

  it("a callback that fails is said once, and the watch follows the next change", async () => {
    const fake = installed();
    fake.feed({ error: historyLost() });
    let calls = 0;
    const { connector, warnings } = await open(fake, () => {
      calls += 1;
      return Promise.reject(new Error("the store is down"));
    });
    const changes = connector.watch()[Symbol.asyncIterator]();
    expect((await changes.next()).value).toEqual(["moved-key-1"]);
    const next = changes.next();
    await until(() => warnings.some((line) => line.includes("Change feed lost")));
    fake.push({
      changes: [
        {
          _id: { _data: "t9" },
          operationType: "update",
          documentKey: { _id: "customer-4411" },
        },
      ],
    });
    expect((await next).value).toEqual(["customer-4411"]);
    expect(calls).toBe(1);
    expect(warnings.filter((line) => line.includes("Change feed lost"))).toEqual([
      "tickets: the Change feed lost alert could not be raised; the line before this one says what the pass did",
    ]);
  });

  it("the engine hands the worker's feedLost to the connector it opens", async () => {
    const fake = installed();
    fake.feed({ error: historyLost() });
    const cursors = new Cursors(fake);
    cursors.saved.set(tokenRun(target), { cursor: '{"_data":"old"}', done: false });
    const engine = createMongoEngine({
      worker: fake.connect,
      cursors: () => Promise.resolve({ cursors, close: () => Promise.resolve() }),
    });
    const told: FeedLoss[] = [];
    const connector = await engine.open(target, URL, {
      clock: new FakeClock(START),
      allowInsecure: false,
      storeShared: false,
      ...SILENT_VOICE,
      feedLost: (loss) => {
        told.push(loss);
        return Promise.resolve();
      },
    });
    try {
      const changes = connector.watch()[Symbol.asyncIterator]();
      expect((await changes.next()).value).toEqual(["moved-key-1"]);
      void changes.next().catch(() => undefined);
      await until(() => told.length > 0);
      expect(told).toEqual([{ source: "tickets", at: START, queued: 1, left: 2 }]);
    } finally {
      await connector.close();
    }
  });

  it("a connector opened without the callback runs the pass as before", async () => {
    const fake = installed();
    fake.feed({ error: historyLost() });
    const { connector, cursors, warnings } = await open(fake);
    const changes = connector.watch()[Symbol.asyncIterator]();
    expect((await changes.next()).value).toEqual(["moved-key-1"]);
    void changes.next().catch(() => undefined);
    await until(() => cursors.saved.has(LOST));
    expect(warnings).toHaveLength(2);
  });
});
