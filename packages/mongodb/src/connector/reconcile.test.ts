import {
  type BackfillProgress,
  type CursorStore,
  type DoctorCheck,
  type EngineDeps,
  type EngineTarget,
  lostRun,
  type QuestionSet,
  type RecordDecision,
  stateHash,
} from "@facetdb/core";
import { CONTRACT_QUESTIONS, FakeClock } from "@facetdb/core/testing";
import { Timestamp } from "mongodb";
import { afterEach, describe, expect, it } from "vitest";
import { createMongoEngine, type ReadStoreCursor } from "../engine/index.ts";
import { FakeServerError, FakeWorkerMongo } from "../testing/index.ts";
import { createMongoConnector, type MongoConnector, stateOf, tokenRun } from "./index.ts";

/**
 * A lost change stream's pass queues only the documents FacetDB has answered. Answered means
 * FacetDB wrote a decision to the document: every write that lands (any status, the model's or a
 * person's) sets `facetdb.state_hash` to the hash of the state it was decided on, so a document is
 * answered exactly when that field holds text. Such a document whose state moved since is queued
 * (set pending under `onChange: "reset"`); one that has no stored hash is counted, left untouched,
 * for `facetdb backfill`; one already in the queue is not left. The pass writes its figures to the
 * store's cursors under `lost:<project>:<source>` once done, and doctor's oplog check says them
 * while documents were left. Against the recording fake of the worker's connection;
 * connector.db.test.ts runs the rule on a real replica set.
 */

const START = Date.parse("2026-11-04T09:00:00.000Z");
const INSTALLED = Date.parse("2026-11-03T18:30:12.345Z");
const FIELDS = ["subject", "body"];
const PROJECT = { id: "proj_tickets", name: "Tickets" };
const URL = "mongodb://facetdb_worker:pw@127.0.0.1:27017/app";
const LOST = "lost:proj_tickets:tickets";

const questionSet: QuestionSet = {
  questions: CONTRACT_QUESTIONS,
  read: FIELDS,
  model: "jev-1.14.0",
  thresholds: {},
};

function target(overrides: Partial<EngineTarget> = {}): EngineTarget {
  return {
    project: PROJECT,
    source: "tickets",
    table: "tickets",
    storage: "inline",
    onChange: "keep",
    questionSet,
    urlVariable: "TICKETS_URL",
    ...overrides,
  };
}

/** The store's cursors as a map, noting each save in the fake's calls so one order reads. */
class Cursors implements CursorStore {
  readonly saved = new Map<string, BackfillProgress>();
  private readonly fake: FakeWorkerMongo;

  constructor(fake: FakeWorkerMongo) {
    this.fake = fake;
  }

  load(run: string): Promise<BackfillProgress | undefined> {
    return Promise.resolve(this.saved.get(run));
  }

  save(run: string, progress: BackfillProgress): Promise<void> {
    this.saved.set(run, progress);
    this.fake.note(`save ${run}`);
    return Promise.resolve();
  }
}

type Doc = Record<string, unknown>;

const hashOf = (document: Doc) => stateHash(FIELDS, stateOf(document, FIELDS));

/** A document FacetDB answered at `answeredAt`'s state, holding `now` today. */
function answered(
  id: string,
  now: Doc,
  answeredAt: Doc = now,
  facetdb: Doc = { status: "done" },
): Doc {
  return { _id: id, ...now, facetdb: { ...facetdb, state_hash: hashOf(answeredAt) } };
}

/** A fake server with the install as the worker sees it, holding `documents`. */
function installed(...documents: Doc[]): FakeWorkerMongo {
  const fake = new FakeWorkerMongo();
  fake.insert("facetdb_meta", {
    _id: "owner:tickets",
    project: PROJECT.id,
    source: "tickets",
    installedAt: new Date(INSTALLED),
  });
  fake.documents("facetdb_jobs");
  fake.documents("tickets");
  fake.insert("tickets", ...documents);
  return fake;
}

const opened: MongoConnector[] = [];
afterEach(async () => {
  for (const connector of opened.splice(0)) {
    await connector.close();
  }
});

async function open(
  fake: FakeWorkerMongo,
  options: {
    readonly target?: EngineTarget;
    readonly token?: string;
    readonly cursors?: Cursors;
    readonly clock?: FakeClock;
  } = {},
) {
  const cursors = options.cursors ?? new Cursors(fake);
  const on = options.target ?? target();
  if (options.token !== undefined) {
    cursors.saved.set(tokenRun(on), { cursor: options.token, done: false });
  }
  const warnings: string[] = [];
  const connector = await createMongoConnector(on, URL, {
    clock: options.clock ?? new FakeClock(START),
    cursors,
    allowInsecure: false,
    warn: (line) => warnings.push(line),
    connect: fake.connect,
    workerId: "w1",
    scanPageSize: 2,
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

/** Every key `watch` yields until the pass is done (its closing warning), sorted. */
async function passOf(connector: MongoConnector, warnings: readonly string[]): Promise<string[]> {
  const changes = connector.watch()[Symbol.asyncIterator]();
  const keys: string[] = [];
  const closing = () => warnings.some((line) => line.includes("the pass over"));
  while (!closing()) {
    const next = changes.next();
    // The pass yields only when it queued something; once done it follows a quiet stream, so the
    // last page's settle is awaited by racing the closing line rather than the next batch.
    const batch = await Promise.race([
      next,
      new Promise<undefined>((resolve) => {
        const poll = () => (closing() ? resolve(undefined) : setImmediate(poll));
        poll();
      }),
    ]);
    if (batch !== undefined) {
      keys.push(...(batch.value ?? []));
    } else {
      void next.catch(() => undefined);
    }
  }
  return keys.sort();
}

const jobKeys = (fake: FakeWorkerMongo) =>
  fake
    .documents("facetdb_jobs")
    .map((job) => String(job["record_key"]))
    .sort();

/** The `_id`s every update sent to the application's collection names. */
const writtenIds = (fake: FakeWorkerMongo) =>
  fake
    .callsOf("bulkUpdate", "updateMany", "updateOne")
    .filter((call) => call.collection === "tickets")
    .flatMap((call) =>
      call.kind === "bulkUpdate"
        ? call.updates.map((update) => update.filter["_id"])
        : [call.filter["_id"]],
    );

const copyOf = (documents: readonly Doc[]) => JSON.parse(JSON.stringify(documents)) as Doc[];

describe("a lost resume token's pass", () => {
  it("queues an answered document whose state moved, not one unmoved, counts a never-answered one without queuing it, and records the figures", async () => {
    const fake = installed(
      answered("a0", { subject: "s0", body: "b" }),
      answered("a1", { subject: "s1 edited", body: "b" }, { subject: "s1", body: "b" }),
      { _id: "n0", subject: "never", body: "b" },
      // What a reset's change path leaves on a document never answered: a status, no hash.
      { _id: "n1", subject: "never", body: "b", facetdb: { status: "pending" } },
      // Never answered and in the queue already, its claim held: the worker asks it.
      { _id: "n2", subject: "queued", body: "b" },
    );
    fake.insert("facetdb_jobs", {
      collection: "tickets",
      record_key: "n2",
      claimed_at: new Date(START),
      claimed_by: "w9",
      claim_token: "held",
    });
    const neverAnswered = copyOf(
      fake.documents("tickets").filter((document) => String(document["_id"]).startsWith("n")),
    );
    fake.feed({ error: historyLost() });
    const { connector, cursors, warnings } = await open(fake, { token: '{"_data":"old"}' });

    expect(await passOf(connector, warnings)).toEqual(["a1"]);
    expect(warnings).toEqual([
      "tickets: the change stream cannot resume from its stored point (MongoDB: Resume of change stream was not possible, as the resume point may no longer be in the oplog.), so changes made while the worker was away may be missing. FacetDB reads every document of app.tickets once and queues each it has answered whose state changed since; the documents it never answered are counted and left for facetdb backfill, which shows its estimate first. Then it follows changes again from before that pass",
      "tickets: the pass over app.tickets is done: of 5 documents read, it queued 1 it had answered whose state changed, and left 2 it never answered for facetdb backfill --source tickets; following changes",
    ]);
    expect(jobKeys(fake)).toEqual(["a1", "n2"]);
    // The held claim on n2 is as it was.
    expect(fake.documents("facetdb_jobs").find((job) => job["record_key"] === "n2")).toMatchObject({
      claimed_by: "w9",
      claim_token: "held",
    });
    // Nothing was written to a document never answered (under keep, to none at all).
    expect(writtenIds(fake)).toEqual([]);
    expect(
      copyOf(
        fake.documents("tickets").filter((document) => String(document["_id"]).startsWith("n")),
      ),
    ).toEqual(neverAnswered);
    expect(cursors.saved.get(LOST)).toEqual({
      cursor: '{"at":"2026-11-04T09:00:00.000Z","queued":1,"left":2}',
      done: true,
    });
    // The row is written once, at the pass's end, before the stream's first token.
    expect(fake.callsOf("note").map((call) => call.what)).toEqual([`save ${LOST}`]);
  });

  it("every write FacetDB lands marks a document answered: each status, the model's or a person's", async () => {
    const statuses: readonly RecordDecision[] = [
      { decisions: {}, status: "done" },
      { decisions: {}, status: "needs_review" },
      { decisions: {}, status: "error" },
      { decisions: {}, status: "unchecked" },
      { decisions: {}, status: "skipped" },
      { decisions: {}, status: "done", reviewed: true },
    ];
    const fake = installed(
      ...statuses.map((_, index) => ({ _id: `d${index}`, subject: "before", body: "b" })),
    );
    const { connector, warnings } = await open(fake, { token: '{"_data":"old"}' });
    const { rows } = await connector.read(statuses.map((_, index) => `d${index}`));
    for (const [index, decision] of statuses.entries()) {
      const row = rows.find((one) => one.key === `d${index}`);
      expect(await connector.write(`d${index}`, decision, row?.hash ?? "")).toEqual({
        written: true,
      });
    }
    for (const document of fake.documents("tickets")) {
      document["subject"] = "after";
    }
    fake.feed({ error: historyLost() });
    expect(await passOf(connector, warnings)).toEqual(statuses.map((_, index) => `d${index}`));
    expect(warnings[1]).toContain("it queued 6 it had answered whose state changed, and left 0");
  });

  it('under onChange: "reset" sets pending only the documents it queued, each guarded by its stored hash', async () => {
    const fake = installed(
      answered("a0", { subject: "s0", body: "b" }),
      answered(
        "a1",
        { subject: "s1 edited", body: "b" },
        { subject: "s1", body: "b" },
        { status: "needs_review" },
      ),
      { _id: "n0", subject: "never", body: "b" },
      { _id: "n1", subject: "never", body: "b", facetdb: { status: "pending" } },
    );
    fake.feed({ error: historyLost() });
    const { connector, warnings } = await open(fake, {
      token: '{"_data":"old"}',
      target: target({ onChange: "reset" }),
    });
    expect(await passOf(connector, warnings)).toEqual(["a1"]);
    expect(writtenIds(fake)).toEqual(["a1"]);
    expect(
      fake
        .callsOf("bulkUpdate")
        .filter((call) => call.collection === "tickets")
        .flatMap((call) => call.updates),
    ).toEqual([
      {
        filter: { _id: "a1", "facetdb.state_hash": hashOf({ subject: "s1", body: "b" }) },
        update: { $set: { "facetdb.status": "pending" } },
        upsert: false,
      },
    ]);
    const statuses = fake
      .documents("tickets")
      .map((document) => [document["_id"], (document["facetdb"] as Doc | undefined)?.["status"]]);
    expect(statuses).toEqual([
      ["a0", "done"],
      ["a1", "pending"],
      ["n0", undefined],
      ["n1", "pending"],
    ]);
  });

  it("a first start whose history is gone follows the same rule, in its own words", async () => {
    const fake = installed(
      answered("a1", { subject: "moved", body: "b" }, { subject: "s1", body: "b" }),
      { _id: "n0", subject: "never", body: "b" },
    );
    fake.feed({
      error: new FakeServerError(286, "ChangeStreamHistoryLost", "the resume point is gone"),
    });
    const { connector, cursors, warnings } = await open(fake);
    expect(await passOf(connector, warnings)).toEqual(["a1"]);
    expect(fake.callsOf("watch")[0]?.start).toEqual({
      kind: "at",
      time: new Timestamp({ t: Math.floor(INSTALLED / 1000), i: 0 }),
    });
    expect(warnings[0]).toBe(
      "tickets: the oplog no longer reaches back to the install of app.tickets at 2026-11-03T18:30:12.345Z (MongoDB: the resume point is gone), so changes made before this first start may be missing. FacetDB reads every document of app.tickets once and queues each it has answered whose state changed since; the documents it never answered are counted and left for facetdb backfill, which shows its estimate first. Then it follows changes again from before that pass",
    );
    expect(jobKeys(fake)).toEqual(["a1"]);
    expect(cursors.saved.get(LOST)?.cursor).toBe(
      '{"at":"2026-11-04T09:00:00.000Z","queued":1,"left":1}',
    );
  });

  it("an unreadable stored point follows the same rule", async () => {
    const fake = installed(
      answered("a1", { subject: "moved", body: "b" }, { subject: "s1", body: "b" }),
      { _id: "n0", subject: "never", body: "b" },
    );
    const { connector, cursors, warnings } = await open(fake, { token: "not a token" });
    expect(await passOf(connector, warnings)).toEqual(["a1"]);
    expect(warnings[0]).toMatch(
      /^tickets: the stored resume point "not a token" is not a resume token\./,
    );
    expect(jobKeys(fake)).toEqual(["a1"]);
    expect(cursors.saved.get(LOST)?.cursor).toBe(
      '{"at":"2026-11-04T09:00:00.000Z","queued":1,"left":1}',
    );
  });

  it("a document answered, deleted and inserted again is never answered; one restored with its facetdb fields is answered", async () => {
    const fake = installed(
      // Inserted again by the application under the same _id: its old answer went with it.
      { _id: "again", subject: "s", body: "b" },
      // Restored from a backup with its facetdb fields: answered, its stored state as it was.
      answered("restored-moved", { subject: "since", body: "b" }, { subject: "then", body: "b" }),
      answered("restored-same", { subject: "s", body: "b" }),
    );
    fake.feed({ error: historyLost() });
    const { connector, cursors, warnings } = await open(fake, { token: '{"_data":"old"}' });
    expect(await passOf(connector, warnings)).toEqual(["restored-moved"]);
    expect(jobKeys(fake)).toEqual(["restored-moved"]);
    expect(cursors.saved.get(LOST)?.cursor).toBe(
      '{"at":"2026-11-04T09:00:00.000Z","queued":1,"left":1}',
    );
  });

  it("a stored hash that is not text, or a facetdb field that is not a subdocument, is never answered", async () => {
    const fake = installed(
      { _id: "x0", subject: "s", body: "b", facetdb: { status: "done", state_hash: null } },
      { _id: "x1", subject: "s", body: "b", facetdb: { state_hash: 42 } },
      { _id: "x2", subject: "s", body: "b", facetdb: "done" },
      { _id: "x3", subject: "s", body: "b", facetdb: { status: "done", reviewed: true } },
    );
    fake.feed({ error: historyLost() });
    const { connector, cursors, warnings } = await open(fake, {
      token: '{"_data":"old"}',
      target: target({ onChange: "reset" }),
    });
    expect(await passOf(connector, warnings)).toEqual([]);
    expect(jobKeys(fake)).toEqual([]);
    expect(writtenIds(fake)).toEqual([]);
    expect(cursors.saved.get(LOST)?.cursor).toBe(
      '{"at":"2026-11-04T09:00:00.000Z","queued":0,"left":4}',
    );
  });

  it("a pass stopped before its end writes no row and keeps the old token; the next start runs it again from the top, and its row replaces the last", async () => {
    // Pages of two, newest first: the first page yields, the pass is stopped there.
    const documents = [
      { _id: "k0", subject: "never", body: "b" },
      { _id: "k1", subject: "never", body: "b" },
      answered("k2", { subject: "moved", body: "b" }, { subject: "then", body: "b" }),
      { _id: "k3", subject: "never", body: "b" },
      answered("k4", { subject: "moved", body: "b" }, { subject: "then", body: "b" }),
    ];
    const fake = installed(...documents);
    const cursors = new Cursors(fake);
    cursors.saved.set(LOST, {
      cursor: '{"at":"2026-11-01T00:00:00.000Z","queued":9,"left":9}',
      done: true,
    });
    fake.feed({ error: historyLost() });
    const first = await open(fake, { token: '{"_data":"old"}', cursors });
    const changes = first.connector.watch()[Symbol.asyncIterator]();
    expect((await changes.next()).value).toEqual(["k4"]);
    await first.connector.close();
    expect(await changes.next()).toEqual({ done: true, value: undefined });
    expect(first.warnings).toHaveLength(1);
    expect(cursors.saved.get(tokenRun(target()))?.cursor).toBe('{"_data":"old"}');
    expect(cursors.saved.get(LOST)?.cursor).toBe(
      '{"at":"2026-11-01T00:00:00.000Z","queued":9,"left":9}',
    );
    // The probe for other `_id` types and the first page: the page after it was never read.
    expect(fake.callsOf("find").filter((call) => call.collection === "tickets")).toHaveLength(2);

    fake.feed({ error: historyLost() });
    const second = await open(fake, {
      cursors,
      clock: new FakeClock(START + 60_000),
    });
    expect(await passOf(second.connector, second.warnings)).toEqual(["k2", "k4"]);
    expect(cursors.saved.get(LOST)).toEqual({
      cursor: '{"at":"2026-11-04T09:01:00.000Z","queued":2,"left":3}',
      done: true,
    });
  });

  it("throws any other error of the stream, never reconciling on it, and writes no row", async () => {
    const fake = installed(
      answered("a1", { subject: "moved", body: "b" }, { subject: "s", body: "b" }),
    );
    const { connector, cursors, warnings } = await open(fake, { token: '{"_data":"old"}' });
    fake.feed({
      error: new FakeServerError(13, "Unauthorized", "not authorized on app to execute command"),
    });
    await expect(connector.watch()[Symbol.asyncIterator]().next()).rejects.toThrow(
      "not authorized on app to execute command",
    );
    expect(warnings).toEqual([]);
    expect(fake.callsOf("operationTime")).toEqual([]);
    expect(cursors.saved.has(LOST)).toBe(false);
  });

  it("two sources of one project each keep their own row, under a project id that holds a colon", async () => {
    const project = { id: "acme:support", name: "Support" };
    const fake = new FakeWorkerMongo();
    for (const collection of ["tickets", "orders"]) {
      fake.insert("facetdb_meta", {
        _id: `owner:${collection}`,
        project: project.id,
        installedAt: new Date(INSTALLED),
      });
    }
    fake.documents("facetdb_jobs");
    fake.insert(
      "tickets",
      answered("t1", { subject: "moved", body: "b" }, { subject: "then", body: "b" }),
    );
    fake.insert("orders", { _id: "o1", subject: "never", body: "b" });
    const cursors = new Cursors(fake);
    for (const source of ["tickets", "orders"]) {
      fake.feed({ error: historyLost() });
      const on = target({ project, source, table: source });
      const { connector, warnings } = await open(fake, {
        token: '{"_data":"old"}',
        target: on,
        cursors,
      });
      await passOf(connector, warnings);
      await connector.close();
    }
    expect(lostRun(project.id, "tickets")).toBe("lost:acme:support:tickets");
    expect(cursors.saved.get("lost:acme:support:tickets")?.cursor).toBe(
      '{"at":"2026-11-04T09:00:00.000Z","queued":1,"left":0}',
    );
    expect(cursors.saved.get("lost:acme:support:orders")?.cursor).toBe(
      '{"at":"2026-11-04T09:00:00.000Z","queued":0,"left":1}',
    );
  });
});

describe("doctor's word on a lost stream's pass", () => {
  const deps: EngineDeps = {
    clock: new FakeClock(START),
    allowInsecure: false,
    storeShared: false,
  };

  /** A replica set member with the install, under the worker login, for doctor's checks. */
  function doctorWorld(): FakeWorkerMongo {
    const fake = installed();
    fake.insert(
      "oplog.rs",
      { ts: new Timestamp({ t: 1_800_000_000, i: 1 }) },
      { ts: new Timestamp({ t: 1_800_000_000 + 30 * 3600, i: 4 }) },
    );
    fake.replies.set("connectionStatus", {
      authInfo: {
        authenticatedUsers: [{ user: "facetdb_worker", db: "app" }],
        authenticatedUserRoles: [{ role: "facetdb_worker_tickets", db: "app" }],
        authenticatedUserPrivileges: [],
      },
      ok: 1,
    });
    fake.replies.set("ping", { ok: 1 });
    fake.replies.set("buildInfo", { version: "7.0.45", ok: 1 });
    fake.replies.set("listIndexes facetdb_jobs", { cursor: { firstBatch: [], id: 0 }, ok: 1 });
    return fake;
  }

  /** The store's one row, as main.ts reads it; every read noted. */
  function storeWith(rows: Readonly<Record<string, BackfillProgress>>, reads: string[] = []) {
    const read: ReadStoreCursor = (run, options) => {
      reads.push(`${run} ${options.allowInsecure}`);
      return Promise.resolve(rows[run]);
    };
    return read;
  }

  async function oplogLines(
    read?: ReadStoreCursor,
    hide?: (text: string) => string,
  ): Promise<readonly DoctorCheck[]> {
    const engine = createMongoEngine({
      worker: doctorWorld().connect,
      ...(read === undefined ? {} : { storeCursor: read }),
    });
    const checks = await engine.doctor(target(), URL, {
      ...deps,
      ...(hide === undefined ? {} : { hide }),
    });
    return checks.filter((check) => check.name === "oplog");
  }

  const oplogOk = {
    name: "oplog",
    status: "ok",
    detail:
      "the oplog holds 30 hours of changes: a worker stopped longer than that resumes with one full pass over app.tickets, queuing each document it answered whose state changed since, and leaving the documents it never answered for facetdb backfill, which shows its estimate first",
  };

  it("warns under the oplog check while the row says documents were left: the time and the counts, nothing else", async () => {
    const reads: string[] = [];
    const lines = await oplogLines(
      storeWith(
        {
          [LOST]: {
            cursor: '{"at":"2026-11-04T09:00:00.000Z","queued":3,"left":1200}',
            done: true,
          },
        },
        reads,
      ),
    );
    expect(lines).toEqual([
      oplogOk,
      {
        name: "oplog",
        status: "warn",
        detail:
          "the change stream of app.tickets was lost at 2026-11-04T09:00:00.000Z: the pass that followed queued 3 documents FacetDB had answered whose state had changed, and left 1200 documents it never answered; facetdb backfill --source tickets asks them after its estimate",
      },
    ]);
    expect(reads).toEqual([`${LOST} false`]);
  });

  it("says one document as one", async () => {
    const lines = await oplogLines(
      storeWith({
        [LOST]: { cursor: '{"at":"2026-11-04T09:00:00.000Z","queued":1,"left":1}', done: true },
      }),
    );
    expect(lines[1]?.detail).toBe(
      "the change stream of app.tickets was lost at 2026-11-04T09:00:00.000Z: the pass that followed queued 1 document FacetDB had answered whose state had changed, and left 1 document it never answered; facetdb backfill --source tickets asks it after its estimate",
    );
  });

  it("says nothing without the row, when the pass left none, or when the engine has no store", async () => {
    expect(await oplogLines(storeWith({}))).toEqual([oplogOk]);
    expect(
      await oplogLines(
        storeWith({
          [LOST]: { cursor: '{"at":"2026-11-04T09:00:00.000Z","queued":5,"left":0}', done: true },
        }),
      ),
    ).toEqual([oplogOk]);
    expect(await oplogLines()).toEqual([oplogOk]);
  });

  it("says in words when the cursors cannot be read, or the row is not a pass's, and fails nothing", async () => {
    const down: ReadStoreCursor = () =>
      Promise.reject(
        new Error("DATABASE_URL is not set, so FacetDB has no database for its store"),
      );
    expect((await oplogLines(down))[1]).toEqual({
      name: "oplog",
      status: "warn",
      detail:
        "doctor could not read the store's cursors, so it cannot say whether a lost change stream of app.tickets left documents for facetdb backfill: DATABASE_URL is not set, so FacetDB has no database for its store",
    });
    const odd = await oplogLines(storeWith({ [LOST]: { cursor: "nonsense", done: true } }));
    expect(odd[1]).toEqual({
      name: "oplog",
      status: "warn",
      detail: `doctor could not read the store's cursors, so it cannot say whether a lost change stream of app.tickets left documents for facetdb backfill: the store's cursor ${LOST} holds […]`,
    });
  });

  it("words the store's error through doctor's hide and the cut", async () => {
    const down: ReadStoreCursor = () =>
      Promise.reject(new Error(`store-key-PLANTED-1 refused "row-PLANTED-2"`));
    const [, warning] = await oplogLines(down, (text) =>
      text.replaceAll("store-key-PLANTED-1", "[hidden]"),
    );
    expect(warning?.detail).toBe(
      "doctor could not read the store's cursors, so it cannot say whether a lost change stream of app.tickets left documents for facetdb backfill: [hidden] refused […]",
    );
  });
});
