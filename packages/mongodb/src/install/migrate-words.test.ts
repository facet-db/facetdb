import { type CursorStore, EngineRefusal, type PlanLock, type QuestionSet } from "@facetdb/core";
import { FakeClock } from "@facetdb/core/testing";
import { MongoClient, MongoNetworkTimeoutError, MongoServerSelectionError } from "mongodb";
import { describe, expect, it } from "vitest";
import { createMongoConnector } from "../connector/index.ts";
import { FakeServerError, FakeWorkerMongo } from "../testing/index.ts";
import { ADMIN_CONNECT_TIMEOUT_MS, adminClientOptions } from "./admin.ts";
import { planInstall, whereRefusal } from "./install.ts";
import {
  ADMIN,
  deps,
  foundLogin,
  freshServer,
  installedServer,
  installOptions,
  listings,
  PASSWORD,
  planOf,
  refusalOf,
  target,
} from "./install-world.ts";
import { parseLine } from "./mongosh.ts";
import { planPrune } from "./prune.ts";
import { runPlan } from "./run.ts";
import { planUninstall } from "./uninstall.ts";

/**
 * What `facetdb migrate` says on MongoDB before anything runs: what each plan locks
 * (EnginePlan.locks) — an install nothing on the collection, a prune each document holding a
 * removed field, with how many documents the collection holds as MongoDB estimates it — that a
 * worker login it finds keeps its password and how to change it, and that a `where` is refused in
 * the worker's own words. The admin connection waits 10 seconds for a server, not the driver's 30.
 */

/** The listings set, its question removed and another asked instead: what a prune drops. */
const renamed: QuestionSet = {
  ...listings,
  questions: [
    { type: "noul", name: "is_spam", instructions: "Is this listing spam?", stakes: "low" },
  ],
};

const STATUS = ["facetdb.reviewed", "facetdb.state_hash", "facetdb.status", "facetdb.updated_at"];

/** An installed collection whose documents still hold the removed question's fields. */
async function pruneable() {
  return (await installedServer()).fields("app", "listings", [
    "facetdb.is_scam",
    "facetdb.is_scam_probability",
    "facetdb.is_spam",
    ...STATUS,
  ]);
}

const pruneLock = (rows: PlanLock["rows"]): PlanLock => ({
  step: "prune",
  table: "app.listings",
  mode: "nothing",
  rows,
});

describe("the lock lines", () => {
  it("an install locks nothing on the collection, and a plan with nothing to run lists nothing", async () => {
    const server = freshServer();
    const plan = planOf(await planInstall(server.connect, target(), ADMIN, installOptions));
    expect(plan.statements.length).toBeGreaterThan(0);
    expect(plan.locks).toEqual({
      listed: [{ step: "install", table: "app.listings", mode: "nothing", rows: "none" }],
    });
    // The collection named as the plans and the engine's label name it: the config's database.
    const support = freshServer().collection("support", "listings");
    const elsewhere = planOf(
      await planInstall(support.connect, target({ schema: "support" }), ADMIN, installOptions),
    );
    expect(elsewhere.locks).toEqual({
      listed: [{ step: "install", table: "support.listings", mode: "nothing", rows: "none" }],
    });
    const again = planOf(
      await planInstall((await installedServer()).connect, target(), ADMIN, installOptions),
    );
    expect(again.statements).toEqual([]);
    expect(again.locks).toEqual({ listed: [] });
  });

  it("a prune names the collection it rewrites, with how many documents MongoDB estimates it holds", async () => {
    const server = (await pruneable()).size("app", "listings", 1_240);
    const plan = planOf(
      await planPrune(server.connect, target({ questionSet: renamed }), ADMIN, deps),
    );
    expect(plan.locks).toEqual({ listed: [pruneLock(1_240)] });
    // estimatedDocumentCount's command, once: the collection's metadata, no document read.
    expect(
      server.calls.filter((call) => call.kind === "command" && "count" in call.command),
    ).toEqual([{ kind: "command", database: "app", command: { count: "listings" } }]);
  });

  it("an empty collection holds no documents, a count the server refuses is not known, and neither stops the plan", async () => {
    const empty = await pruneable();
    expect(
      planOf(await planPrune(empty.connect, target({ questionSet: renamed }), ADMIN, deps)).locks,
    ).toEqual({ listed: [pruneLock(0)] });

    const refusing = (await pruneable()).fail(
      "count",
      new FakeServerError(13, "Unauthorized", "not authorized on app to execute command"),
    );
    const plan = planOf(
      await planPrune(refusing.connect, target({ questionSet: renamed }), ADMIN, deps),
    );
    expect(plan.statements).toHaveLength(1);
    expect(plan.locks).toEqual({ listed: [pruneLock("unknown")] });
  });

  it("a prune with nothing to drop lists nothing, and reads no count", async () => {
    const server = await installedServer();
    const plan = planOf(await planPrune(server.connect, target(), ADMIN, deps));
    expect(plan.statements).toEqual([]);
    expect(plan.locks).toEqual({ listed: [] });
    expect(server.commandNames().filter((name) => name.startsWith("count "))).toEqual([]);
  });
});

describe("the worker login migrate finds", () => {
  it("keeps its password, and the plan says how to set the one the connection string holds", async () => {
    const fresh = planOf(await planInstall(freshServer().connect, target(), ADMIN, installOptions));
    // A login the install creates: nothing said of a found one.
    expect(fresh.notes.filter((note) => note.startsWith("The worker login"))).toEqual([]);

    const server = await installedServer();
    const plan = planOf(await planInstall(server.connect, target(), ADMIN, installOptions));
    expect(plan.notes).toEqual([foundLogin()]);
    expect(foundLogin()).toBe(
      'The worker login facetdb_worker exists already and keeps its password; if LISTINGS_URL holds another one, run db.getSiblingDB("app").changeUserPassword("facetdb_worker", passwordPrompt()) in mongosh as the admin and type that password when it asks.',
    );
    // A second collection's install finds the login the first one made, and says the same.
    const second = planOf(
      await planInstall(
        server.collection("app", "orders").connect,
        target({ table: "orders", source: "orders" }),
        ADMIN,
        installOptions,
      ),
    );
    expect(second.notes).toContain(foundLogin());
  });

  it("names the login's own database, and Atlas's page where MongoDB's command is refused", async () => {
    const inAdmin = freshServer()
      .role("app", "facetdb_worker_listings", [])
      .user("admin", "facetdb_worker", []);
    const plan = planOf(await planInstall(inAdmin.connect, target(), ADMIN, installOptions));
    expect(plan.notes).toContain(foundLogin("admin"));

    const atlas = "mongodb+srv://admin:s3cret-admin@cluster0.abcde.mongodb.net/app";
    const onAtlas = freshServer().user("admin", "facetdb_worker", []);
    const notes = planOf(await planInstall(onAtlas.connect, target(), atlas, installOptions)).notes;
    expect(notes).toContain(
      "The worker login facetdb_worker exists already and keeps its password; if LISTINGS_URL holds another one, set it as facetdb_worker's password on Atlas's Database Access page (Edit, then Edit Password).",
    );
    // No word holds a password or a connection string.
    for (const note of notes) {
      expect(note).not.toContain("s3cret-admin");
      expect(note).not.toContain(PASSWORD);
      expect(note).not.toContain("mongodb+srv://admin");
    }
  });
});

describe("a where on a MongoDB source", () => {
  const filtered = target({ questionSet: { ...listings, where: "status = 'open'" } });

  it("is refused at install before anything connects, in the words the worker refuses it with", async () => {
    const server = freshServer();
    const refusal = refusalOf(await planInstall(server.connect, filtered, ADMIN, installOptions));
    expect(refusal).toEqual({
      code: "where-unsupported",
      message:
        "the source listings has a where filter, and a MongoDB source cannot apply one yet: it is SQL, which MongoDB does not run",
      fix: "remove where from the source in facetdb.config.ts, or keep the records it would leave out in another collection",
    });
    expect(server.calls).toEqual([]);

    // facetdb migrate and the worker agree: the worker's open refuses it with the same refusal.
    const worker = new FakeWorkerMongo();
    const cursors: CursorStore = {
      load: () => Promise.resolve(undefined),
      save: () => Promise.resolve(),
    };
    const opened = await createMongoConnector(
      filtered,
      "mongodb://facetdb_worker:pw@127.0.0.1:27017/app",
      {
        clock: new FakeClock(0),
        cursors,
        allowInsecure: false,
        warn: () => undefined,
        connect: worker.connect,
      },
    ).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(opened).toBeInstanceOf(EngineRefusal);
    expect((opened as EngineRefusal).refusal).toEqual(refusal);
    expect(refusal).toEqual(whereRefusal("listings"));
    expect(worker.callsOf("connect")).toEqual([]);
  });
});

describe("a run whose server does not answer", () => {
  /** The driver's error when its 10-second server selection ends (made as the driver makes it). */
  const selection = () =>
    new MongoServerSelectionError("Server selection timed out after 10000 ms", {} as never);

  it("stops with FacetDB's words and the command to run again, told by the driver's error class", async () => {
    const server = freshServer();
    const plan = planOf(await planInstall(server.connect, target(), ADMIN, installOptions));
    // The marker, the first command, never reached a server: nothing changed.
    server.fail("findAndModify", selection());
    const first = await runPlan(server.connect, target(), plan, ADMIN, {
      ...deps,
      workerPassword: PASSWORD,
    });
    expect(first.stopped).toEqual({
      at: 0,
      refusal: {
        code: "server-no-answer",
        message:
          "the MongoDB server at 127.0.0.1:27017 did not answer within 10 seconds; nothing was changed",
        fix: "a replica set may be choosing a primary: run facetdb migrate again",
      },
    });

    // A later command: what ran before it stays. A socket's connect timing out reads the same.
    const later = freshServer().fail(
      "createIndexes",
      new MongoNetworkTimeoutError("connection timed out"),
    );
    const stopped = await runPlan(later.connect, target(), plan, ADMIN, {
      ...deps,
      workerPassword: PASSWORD,
    });
    expect(stopped.stopped).toMatchObject({
      refusal: {
        code: "server-no-answer",
        message:
          "the MongoDB server at 127.0.0.1:27017 did not answer within 10 seconds; the commands before it ran and stay",
      },
    });
    expect(stopped.ran.length).toBeGreaterThan(0);
  });

  it("names the command that finishes a prune and an uninstall", async () => {
    const pruned = await pruneable();
    const prune = planOf(
      await planPrune(pruned.connect, target({ questionSet: renamed }), ADMIN, deps),
    );
    pruned.fail("update", selection());
    expect(
      (await runPlan(pruned.connect, target({ questionSet: renamed }), prune, ADMIN, deps)).stopped,
    ).toMatchObject({
      refusal: {
        fix: "a replica set may be choosing a primary: run facetdb migrate --prune again",
      },
    });

    const installed = await installedServer();
    const uninstall = planOf(
      await planUninstall(installed.connect, target(), ADMIN, {
        ...deps,
        purge: false,
        alsoUninstalling: [],
      }),
    );
    const [name = ""] = Object.keys(parseLine(uninstall.statements[0]?.text ?? "").command);
    installed.fail(name, selection());
    expect(
      (await runPlan(installed.connect, target(), uninstall, ADMIN, deps)).stopped,
    ).toMatchObject({
      refusal: { fix: "a replica set may be choosing a primary: run facetdb uninstall again" },
    });
  });

  it("keeps the driver's own words for any other error, whatever they say", async () => {
    const server = freshServer().fail(
      "findAndModify",
      new Error("Server selection timed out after 10000 ms"),
    );
    const plan = planOf(await planInstall(server.connect, target(), ADMIN, installOptions));
    const run = await runPlan(server.connect, target(), plan, ADMIN, {
      ...deps,
      workerPassword: PASSWORD,
    });
    expect(run.stopped).toEqual({ at: 0, error: "Server selection timed out after 10000 ms" });
  });
});

describe("the admin connection", () => {
  it("waits 10 seconds for a server and for each socket's connect, not the driver's 30", async () => {
    expect(ADMIN_CONNECT_TIMEOUT_MS).toBe(10_000);
    for (const forceTls of [false, true]) {
      // The driver's own reading of the options, with no connection made (it connects lazily).
      const client = new MongoClient(ADMIN, adminClientOptions(forceTls));
      try {
        expect(client.options.serverSelectionTimeoutMS).toBe(10_000);
        expect(client.options.connectTimeoutMS).toBe(10_000);
        expect(client.options.tls === true).toBe(forceTls);
      } finally {
        await client.close();
      }
    }
  });
});
