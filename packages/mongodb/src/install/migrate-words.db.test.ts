import type { DoctorDeps, EngineTarget, QuestionSet } from "@facetdb/core";
import { CONTRACT_QUESTIONS, FakeClock } from "@facetdb/core/testing";
import { type Db, MongoClient } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMongoEngine } from "../engine/index.ts";
import { serverUrl, skipUnless } from "../testing/index.ts";
import { connectAdmin, planInstall, planPrune, runPlan, WORKER_USER } from "./index.ts";

/**
 * On a real MongoDB replica set: what migrate says before it runs, read from the server itself —
 * the prune's document count is MongoDB's own estimate of the collection, a second install finds
 * the worker login and says how to change its password, and doctor's fix for a refused worker
 * password is read from the driver's real error. Doctor's connection gives up on a server that does
 * not answer within its bound, not the driver's 30 seconds. Everything it makes lives in a database
 * of its own, dropped with its users and roles at the end.
 */

const PASSWORD = "facetdb-worker-test-password";
const PROJECT = { id: "proj_listings", name: "Listings" };

const asked: QuestionSet = {
  questions: CONTRACT_QUESTIONS,
  read: ["title"],
  model: "jev-1.14.0",
  thresholds: {},
};

/** The same source with none of its questions left but the first: the others' fields are pruned. */
const fewer: QuestionSet = { ...asked, questions: CONTRACT_QUESTIONS.slice(0, 1) };

function target(collection: string, questionSet: QuestionSet = asked): EngineTarget {
  return {
    project: PROJECT,
    source: collection,
    table: collection,
    storage: "inline",
    onChange: "keep",
    questionSet,
    urlVariable: "LISTINGS_URL",
  };
}

describe.skipIf(skipUnless("MONGODB_URL"))("migrate's words on MongoDB", () => {
  const deps: DoctorDeps = {
    clock: new FakeClock(Date.parse("2026-11-20T09:00:00.000Z")),
    allowInsecure: false,
    storeShared: false,
  };
  const name = `facetdb_t267_${process.pid}`;
  const urls = { admin: "", worker: "", wrong: "" };
  let root: MongoClient;
  let db: Db;

  beforeAll(async () => {
    const admin = new URL(serverUrl("MONGODB_URL"));
    admin.pathname = `/${name}`;
    const worker = new URL(admin);
    worker.username = WORKER_USER;
    worker.password = PASSWORD;
    const wrong = new URL(worker);
    wrong.password = "not-the-worker-password";
    urls.admin = admin.toString();
    urls.worker = worker.toString();
    urls.wrong = wrong.toString();
    root = new MongoClient(serverUrl("MONGODB_URL"));
    db = root.db(name);
    await drop();
  });

  afterAll(async () => {
    try {
      await drop();
    } finally {
      await root.close();
    }
  });

  async function drop(): Promise<void> {
    await db.command({ dropAllUsersFromDatabase: 1 });
    await db.command({ dropAllRolesFromDatabase: 1 });
    await db.dropDatabase();
  }

  const options = () => ({ ...deps, workerPassword: PASSWORD });

  async function install(collection: string) {
    const planned = await planInstall(connectAdmin, target(collection), urls.admin, options());
    if (!planned.ok) {
      throw new Error(`install refused: ${planned.refusal.message}`);
    }
    const ran = await runPlan(
      connectAdmin,
      target(collection),
      planned.plan,
      urls.admin,
      options(),
    );
    if (ran.stopped !== undefined) {
      throw new Error(`install stopped: ${JSON.stringify(ran.stopped)}`);
    }
    return planned.plan;
  }

  it("lists an install as locking nothing, and a prune with MongoDB's own count of the collection", async () => {
    const collection = "listings";
    // Three documents answered by every question of the set, before the install (no marker yet,
    // so their `facetdb` field is put there after it).
    const answers = Object.fromEntries(CONTRACT_QUESTIONS.map((each) => [each.name, true]));
    await db.collection(collection).insertMany([1, 2, 3].map((n) => ({ title: `listing ${n}` })));
    const first = await install(collection);
    await db.collection(collection).updateMany({}, { $set: { facetdb: answers } });
    expect(first.locks).toEqual({
      listed: [{ step: "install", table: `${name}.${collection}`, mode: "nothing", rows: "none" }],
    });

    const pruned = await planPrune(connectAdmin, target(collection, fewer), urls.admin, deps);
    if (!pruned.ok) {
      throw new Error(`prune refused: ${pruned.refusal.message}`);
    }
    expect(pruned.plan.statements).toHaveLength(1);
    expect(pruned.plan.locks).toEqual({
      listed: [
        {
          step: "prune",
          table: `${name}.${collection}`,
          mode: "nothing",
          rows: 3,
        },
      ],
    });
  });

  it("finds the worker login on a second install, and its note's command is the server's", async () => {
    const collection = "orders";
    await db.collection(collection).insertOne({ title: "an order" });
    const plan = await install(collection);
    const note = `The worker login facetdb_worker exists already and keeps its password; if LISTINGS_URL holds another one, run db.getSiblingDB("${name}").changeUserPassword("facetdb_worker", passwordPrompt()) in mongosh as the admin and type that password when it asks.`;
    expect(plan.notes).toContain(note);
    for (const each of plan.notes) {
      expect(each).not.toContain(PASSWORD);
    }
    // mongosh's changeUserPassword is updateUser with the new password: the login is in that
    // database, and the admin may set it (to the same password, so the worker's string still works).
    await expect(db.command({ updateUser: WORKER_USER, pwd: PASSWORD })).resolves.toMatchObject({
      ok: 1,
    });
  });

  it("fixes a refused worker password as migrate says it, from the driver's own error", async () => {
    const engine = createMongoEngine();
    const passing = await engine.doctor(target("listings"), urls.worker, deps);
    expect(passing[0]).toMatchObject({ name: "database", status: "ok" });

    const refused = await engine.doctor(target("listings"), urls.wrong, deps);
    expect(refused[0]).toMatchObject({
      name: "database",
      status: "fail",
      fix: `check the worker password in LISTINGS_URL, and its authSource if facetdb_worker is a user of another database; if facetdb_worker does not exist yet, run facetdb migrate; to give facetdb_worker the password in LISTINGS_URL instead, run db.getSiblingDB("${name}").changeUserPassword("facetdb_worker", passwordPrompt()) in mongosh as the admin and type that password when it asks; every other source that logs in as facetdb_worker of ${name} then needs that password in its connection string`,
    });
    expect(JSON.stringify(refused)).not.toContain("not-the-worker-password");
  });

  it("gives up on a server that does not answer within its bound, not the driver's 30 seconds", async () => {
    // Nothing listens on port 1: the driver retries until its server selection ends.
    const nowhere = `mongodb://${WORKER_USER}:${PASSWORD}@127.0.0.1:1/${name}`;
    const started = performance.now();
    const checks = await createMongoEngine().doctor(target("listings"), nowhere, {
      ...deps,
      connectTimeoutSeconds: 1,
    });
    const took = performance.now() - started;
    expect(checks[0]).toMatchObject({ name: "database", status: "fail", unreachable: true });
    // One second of selection, and a wide margin for a loaded machine: far below 30.
    expect(took).toBeLessThan(10_000);
    expect(JSON.stringify(checks)).not.toContain(PASSWORD);
  });
});
