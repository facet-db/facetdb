import type {
  EnginePlan,
  EngineTarget,
  OpenOptions,
  PlanResult,
  QuestionSet,
  RecordDecision,
} from "@facetdb/core";
import {
  CONTRACT_PROBABILITIES_QUESTION,
  CONTRACT_QUESTIONS,
  FakeClock,
  runConnectorContract,
  SILENT_VOICE,
  type StoredProbabilities,
} from "@facetdb/core/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createSqliteConnector,
  LIBSQL_POLL_MS,
  LOCK_HEARTBEAT_MS,
  type SqliteClient,
  sharedClients,
} from "../connector/index.ts";
import { createSqliteEngine } from "../engine/index.ts";
import { JOURNAL_MODE } from "../install/index.ts";
import { FakeRepeat, FakeTime, serverUrl, temporaryDatabase } from "../testing/index.ts";
import { createLibsqlEngine, openLibsql, SERVER_JOURNAL } from "./index.ts";

/**
 * The libSQL engine on a real sqld: the listings installed through @libsql/client with the SQLite
 * engine's SQL (the file's plan less its journal mode), the trigger re-queueing a claimed key after
 * an application write from a second client, the connector contract (one worker, its peer over the
 * same client), and uninstall leaving nothing. The server has one database and no scratch ones:
 * every test drops the fixture's tables and FacetDB's own before it starts, and the suite drops
 * them again at the end.
 *
 * Point LIBSQL_URL at a database of its own, kept for this suite: it drops every table named in
 * LEFT_BEHIND and FacetDB's, whoever made them. With LIBSQL_AUTH_TOKEN set (a Turso database) every
 * client and engine here sends it; a local sqld needs none.
 */

// The package's one server: unset, the file fails as it loads, never skips.
const url = serverUrl("LIBSQL_URL");
/** The server's token, when it asks for one (Turso); read, never set. */
const token = process.env["LIBSQL_AUTH_TOKEN"];
const auth = token === undefined || token === "" ? {} : { authToken: token };
/** A client of the server under test, with its token when there is one. */
const client = () => openLibsql({ url, ...auth });

const START = Date.parse("2026-11-04T09:00:00.000Z");
/** The source's connection-string variable; the loopback test server needs no token. */
const VARIABLE = "LISTINGS_URL";

/** The listings, as the SQLite tests have them. */
const LISTINGS =
  "create table listings (id integer primary key, title text, description text, price real)";

function listingsTarget(): EngineTarget {
  return {
    project: { id: "proj_listings", name: "Listings" },
    source: "listings",
    table: "listings",
    storage: "inline",
    onChange: "reset",
    questionSet: {
      questions: [
        { type: "noul", name: "is_scam", instructions: "Is this listing a scam?", stakes: "high" },
      ],
      read: ["title", "description"],
      model: "jev-1.14.0",
      thresholds: {},
    },
  };
}

/** Everything a test here may leave on the server: the fixtures' tables and FacetDB's. */
const LEFT_BEHIND = [
  "listings",
  "new_listings",
  "offers",
  "tickets",
  "owner_writes",
  "facetdb_jobs",
  "facetdb_table_owners",
  "facetdb_guard",
] as const;

function planned(result: PlanResult): EnginePlan {
  if (!result.ok) {
    throw new Error(`refused (${result.refusal.code}): ${result.refusal.message}`);
  }
  return result.plan;
}

describe("the libSQL engine on sqld", () => {
  const env = {
    [VARIABLE]: url,
    ...(auth.authToken === undefined ? {} : { LIBSQL_AUTH_TOKEN: auth.authToken }),
  };
  const engine = createLibsqlEngine({ env });
  const clock = new FakeClock(START);
  const deps: OpenOptions = { clock, allowInsecure: false, storeShared: false, ...SILENT_VOICE };
  /** The application: a second client of its own, as an app beside the worker holds one. */
  let app: SqliteClient;

  /** Drops what a test may have left; a table's triggers go with it. */
  async function wipe(): Promise<void> {
    for (const table of LEFT_BEHIND) {
      await app.exec(`drop table if exists "${table}"`);
    }
  }

  beforeAll(() => {
    app = client();
  });

  afterAll(async () => {
    await wipe();
    await app.close();
  });

  async function rows(sql: string): Promise<readonly Record<string, unknown>[]> {
    return app.all(sql);
  }

  async function install(source: EngineTarget): Promise<EnginePlan> {
    const plan = planned(await engine.planInstall(source, url, deps));
    const result = await engine.run(source, plan, url, deps);
    expect(result.stopped).toBeUndefined();
    return plan;
  }

  async function uninstall(source: EngineTarget): Promise<void> {
    const plan = planned(
      await engine.planUninstall(source, url, { ...deps, purge: false, alsoUninstalling: [] }),
    );
    const result = await engine.run(source, plan, url, deps);
    expect(result.stopped).toBeUndefined();
  }

  describe("the listings fixture", () => {
    const listings = { ...listingsTarget(), urlVariable: VARIABLE };

    it("installs with the file's SQL less its journal mode, through the client, and again changes nothing", async () => {
      await wipe();
      await app.exec(LISTINGS);

      // The same statements a SQLite file of the same table is given, but for the pragma.
      const file = temporaryDatabase();
      let filePlan: EnginePlan;
      try {
        const db = file.open();
        db.exec(LISTINGS);
        db.close();
        filePlan = planned(await createSqliteEngine().planInstall(listings, file.path, deps));
      } finally {
        file.remove();
      }
      const plan = await install(listings);
      expect(plan.statements).toEqual(
        filePlan.statements.filter((statement) => statement.text !== JOURNAL_MODE.text),
      );
      expect(plan.notes).toContain(SERVER_JOURNAL);
      expect(engine.render(plan)).toMatch(/^begin immediate;\n\n/);

      const columns = (
        await rows("select name from pragma_table_info('listings') order by cid")
      ).map((row) => row["name"]);
      expect(columns).toEqual([
        "id",
        "title",
        "description",
        "price",
        "is_scam",
        "is_scam_probability",
        "facetdb_status",
        "facetdb_updated_at",
        "facetdb_reviewed",
      ]);

      // Idempotent: the second plan adds no column, and its run leaves the schema as it was.
      const schema = await rows("select type, name, sql from sqlite_master order by type, name");
      const again = await install(listings);
      expect(again.statements.some((statement) => statement.purpose === "columns")).toBe(false);
      expect(await rows("select type, name, sql from sqlite_master order by type, name")).toEqual(
        schema,
      );

      const checks = await engine.doctor(listings, url, deps);
      expect(checks.map((check) => [check.name, check.status])).toEqual([
        ["server", "ok"],
        ["token", "ok"],
        ["sqlite", "ok"],
        ["capture", "ok"],
        ["install", "ok"],
        ["marks", "ok"],
        ["lock", "ok"],
      ]);
    });

    it("says what migrate locks: the database at its host, reads going on under the server's WAL, the round trips made, and a prune's rewrites at most the span of the rowids", async () => {
      await wipe();
      await app.exec(LISTINGS);
      const database = `the libSQL database at ${new URL(url).host}`;
      const wide = {
        ...listings,
        questionSet: {
          ...listings.questionSet,
          questions: [
            ...listings.questionSet.questions,
            {
              type: "noul" as const,
              name: "is_spam",
              instructions: "Is this listing spam?",
              stakes: "low" as const,
            },
          ],
        },
      };
      const first = await install(wide);
      // A first install: the owner check reads one table that is not there yet, then the script.
      expect(first.locks).toEqual({
        listed: [
          {
            step: "install",
            table: database,
            mode: "no writes",
            rows: "none",
            database: { readsGoOn: true, roundTrips: 1 + first.statements.length },
          },
        ],
      });
      // Rows 1 to 4, the third deleted: the span says at most 4, where a count would read 3.
      await app.exec(
        "insert into listings (id, title) values (1, 'a'), (2, 'b'), (3, 'c'), (4, 'd')",
      );
      await app.exec("delete from listings where id = 3");
      const prune = planned(await engine.planPrune(listings, url, deps));
      const whole = {
        step: "prune",
        table: database,
        mode: "no writes",
        rows: "none",
        database: { readsGoOn: true, roundTrips: 2 + prune.statements.length },
      };
      // is_spam's two columns: the table is rewritten twice.
      expect(prune.locks).toEqual({
        listed: [
          whole,
          {
            step: "prune",
            table: "listings",
            mode: "no writes",
            rows: 4,
            ceiling: true,
            rewrites: 2,
          },
        ],
      });
      // A rowid past 2^53, which the client cannot read as a number: not known, and no throw.
      await app.exec(`insert into listings (id, title) values (${2n ** 62n}, 'far')`);
      const far = planned(await engine.planPrune(listings, url, deps));
      expect(far.locks).toEqual({
        listed: [
          whole,
          { step: "prune", table: "listings", mode: "no writes", rows: "unknown", rewrites: 2 },
        ],
      });
      await app.exec(`delete from listings where id = ${2n ** 62n}`);
      expect((await engine.run(listings, prune, url, deps)).stopped).toBeUndefined();
    });

    it("after an ORM rebuild on the server: migrate names the case and the recovery, doctor fails marks, uninstall keeps the copies, and the recovery as printed runs", async () => {
      await wipe();
      await app.exec(LISTINGS);
      await install(listings);
      await app.exec("insert into listings (id, title, description) values (1, 'bike', 'red')");
      await app.exec(
        "update listings set is_scam = 1, facetdb_status = 'done', facetdb_updated_at = '2026-11-04T09:00:00.000Z' where id = 1",
      );
      await app.exec("delete from facetdb_jobs");
      for (const statement of [
        `create table new_listings (id integer primary key, title text, description text, price real,
           is_scam integer, is_scam_probability real, facetdb_status text not null default 'pending',
           facetdb_updated_at text, facetdb_reviewed integer not null default 0)`,
        "insert into new_listings select * from listings",
        "drop table listings",
        "alter table new_listings rename to listings",
      ]) {
        await app.exec(statement);
      }

      const refused = await engine.planInstall(listings, url, deps);
      expect(refused).toMatchObject({
        ok: false,
        refusal: {
          code: "migrate-refused",
          message: expect.stringMatching(
            /^listings has columns named is_scam, .* but without FacetDB's mark .*the table was rebuilt since/,
          ),
        },
      });
      if (refused.ok) {
        return;
      }
      const checks = await engine.doctor(listings, url, deps);
      const marks = checks.find((check) => check.name === "marks");
      expect(marks).toEqual({
        name: "marks",
        status: "fail",
        detail: refused.refusal.message,
        fix: refused.refusal.fix,
      });
      const uninstall = planned(
        await engine.planUninstall(listings, url, { ...deps, purge: false, alsoUninstalling: [] }),
      );
      expect(
        uninstall.keeps.filter((kept) => kept.kind === "column").map((kept) => kept.name),
      ).toEqual([
        "is_scam",
        "is_scam_probability",
        "facetdb_status",
        "facetdb_updated_at",
        "facetdb_reviewed",
      ]);

      // The recovery as printed, run through a client, then migrate: the columns come back marked.
      // It queues nothing: `facetdb backfill --from-log` writes the answered records back after
      // migrate, with no action, where the worker's write-back of a queued one would run its
      // actions again.
      const script = refused.refusal.fix
        .split("\n")
        .filter((line) => line.startsWith("  "))
        .join("\n");
      await app.exec(script);
      expect(await rows("select record_key from facetdb_jobs")).toEqual([]);
      expect(
        (await rows("select name from pragma_table_info('listings') order by cid")).map(
          (row) => row["name"],
        ),
      ).toEqual(["id", "title", "description", "price"]);
      await install(listings);
      const after = await engine.doctor(listings, url, deps);
      expect(after.find((check) => check.name === "marks")?.status).toBe("ok");
    });

    it("an application write from a second client re-queues a claimed key, and write refuses the stale answer", async () => {
      await wipe();
      await app.exec(LISTINGS);
      await install(listings);
      await app.run("insert into listings (id, title, description, price) values (?, ?, ?, ?)", [
        1,
        "A red car",
        "Barely used",
        1500,
      ]);
      expect(await rows("select record_key, claimed_by from facetdb_jobs")).toEqual([
        { record_key: "1", claimed_by: null },
      ]);

      const connector = await engine.open(listings, url, { ...deps, workerId: "w1" });
      try {
        expect(await connector.claim(10)).toEqual(["1"]);
        const sent = (await connector.read(["1"])).rows[0]?.hash ?? "";

        await app.run("update listings set description = ? where id = ?", ["Wire the deposit", 1]);
        // The trigger cleared the claim and reset the record to pending.
        expect(await rows("select record_key, claimed_by, claimed_at from facetdb_jobs")).toEqual([
          { record_key: "1", claimed_by: null, claimed_at: null },
        ]);

        const decided: RecordDecision = {
          decisions: { is_scam: { kind: "decided", value: true, probabilityOrConfidence: 0.93 } },
          status: "done",
        };
        expect(await connector.write("1", decided, sent)).toEqual({ written: false });
        await connector.ack(["1"]);
        expect(await connector.claim(10)).toEqual(["1"]);
        const fresh = (await connector.read(["1"])).rows[0]?.hash ?? "";
        expect(fresh).not.toBe(sent);
        expect(await connector.write("1", decided, fresh)).toEqual({ written: true });
        await connector.ack(["1"]);
        expect(await rows("select count(*) as n from facetdb_jobs")).toEqual([{ n: 0 }]);
        expect(
          await rows(
            "select is_scam, is_scam_probability, facetdb_status from listings where id = 1",
          ),
        ).toEqual([{ is_scam: 1, is_scam_probability: 0.93, facetdb_status: "done" }]);

        // One worker: a second one is refused while the first one's lock on the server is fresh.
        const second = await engine.open(listings, url, { ...deps, workerId: "w2" });
        try {
          await expect(second.claim(1)).rejects.toThrow(/SQLite allows one worker/);
        } finally {
          await second.close();
        }
      } finally {
        await connector.close();
      }
    });

    it("uninstall keeps the shared tables while another table uses them, and then leaves nothing of FacetDB's", async () => {
      const offers = { ...listings, source: "offers", table: "offers" };
      await wipe();
      await app.exec(LISTINGS);
      await app.exec(LISTINGS.replace("listings", "offers"));
      await install(listings);
      await install(offers);
      const facetdb = async () =>
        (
          await rows(
            "select name from sqlite_master where substr(name, 1, 8) = 'facetdb_' order by name",
          )
        ).map((row) => row["name"]);

      // Run by hand (the script as printed), the guard stops the drop of the queue offers still
      // uses, and nothing of the script stays: the guard table lives in main, never in temp.
      const plan = planned(
        await engine.planUninstall(listings, url, { ...deps, purge: false, alsoUninstalling: [] }),
      );
      const script = engine.render(plan);
      expect(script).not.toMatch(/\btemp\b/);
      const before = await rows("select type, name, sql from sqlite_master order by type, name");
      await expect(app.exec(script)).rejects.toThrow(/another table of this file still uses it/);
      expect(await rows("select type, name, sql from sqlite_master order by type, name")).toEqual(
        before,
      );

      // Run by the engine, the guard skips the shared drops, and the last table's run makes them.
      await uninstall(listings);
      expect(await facetdb()).toEqual([
        "facetdb_jobs",
        "facetdb_jobs_queue",
        "facetdb_offers_ins",
        "facetdb_offers_upd",
        "facetdb_table_owners",
      ]);
      await uninstall(offers);
      expect(await facetdb()).toEqual([]);
      await app.exec('drop table "offers"');
      expect(
        (await rows("select name from pragma_table_info('listings') order by cid")).map(
          (row) => row["name"],
        ),
      ).toEqual(["id", "title", "description", "price"]);
    });
  });

  describe("one worker on the server", () => {
    const tickets: EngineTarget = {
      ...listingsTarget(),
      source: "tickets",
      table: "tickets",
      onChange: "keep",
      urlVariable: VARIABLE,
      questionSet: { ...listingsTarget().questionSet, read: ["subject"] },
    };

    async function workers() {
      await wipe();
      await app.exec("create table tickets (id text primary key, subject text)");
      await install(tickets);
      const fixtureClock = new FakeClock(START);
      const beats = new FakeRepeat(fixtureClock);
      const open = (workerId: string) =>
        createSqliteConnector(tickets, url, {
          clock: fixtureClock,
          repeat: beats.repeat,
          workerId,
          ...SILENT_VOICE,
          open: client,
          label: "the libSQL database under test",
        });
      return { beats, first: await open("w1"), second: await open("w2") };
    }

    async function lock(): Promise<readonly Record<string, unknown>[]> {
      return rows(
        "select worker_id, heartbeat_at from facetdb_table_owners where table_name = 'tickets'",
      );
    }

    const iso = (ms: number) => new Date(ms).toISOString();

    it("a worker whose pass waits 3 minutes keeps its lock on its heartbeat, and the second is told when it frees", async () => {
      const { beats, first, second } = await workers();
      try {
        await app.run("insert into tickets (id, subject) values (?, ?)", ["t1", "Refund"]);
        expect(await first.claim(10)).toEqual(["t1"]);
        await beats.advance(3 * 60_000);
        expect(await lock()).toEqual([{ worker_id: "w1", heartbeat_at: iso(START + 3 * 60_000) }]);
        await expect(second.claim(10)).rejects.toThrow(
          `SQLite allows one worker, and worker w1 holds the lock on tickets in the libSQL database under test: it last renewed it at ${iso(START + 3 * 60_000)}, and the lock frees at ${iso(START + 5 * 60_000)} unless it is renewed before then`,
        );
        await first.ack(["t1"]);
      } finally {
        await first.close();
        await second.close();
      }
      expect(await lock()).toEqual([{ worker_id: null, heartbeat_at: null }]);
    });

    it("a worker killed without close keeps its lock until the time the refusal names, then the next takes it", async () => {
      const { beats, first, second } = await workers();
      try {
        expect(await first.claim(10)).toEqual([]);
        await beats.advance(30_000);
        beats.kill();
        const frees = iso(START + 30_000 + 2 * 60_000);
        await beats.advance(2 * 60_000 - 1);
        await expect(second.claim(10)).rejects.toThrow(`the lock frees at ${frees}`);
        await beats.advance(1);
        expect(await second.claim(10)).toEqual([]);
        expect(await lock()).toEqual([{ worker_id: "w2", heartbeat_at: frees }]);
      } finally {
        await second.close();
        await first.close();
      }
    });
  });

  describe("an idle worker on the server", () => {
    const tickets: EngineTarget = {
      ...listingsTarget(),
      source: "tickets",
      table: "tickets",
      onChange: "keep",
      urlVariable: VARIABLE,
      questionSet: { ...listingsTarget().questionSet, read: ["subject"] },
    };
    const iso = (ms: number) => new Date(ms).toISOString();

    it("@timing polls every 5 seconds with reads outside any transaction, writes the owners row only when it takes the lock and on its beat, reads on while the application holds the write lock, and announces a key queued meanwhile", async () => {
      await wipe();
      await app.exec("create table tickets (id text primary key, subject text)");
      await install(tickets);
      // Every write of the owners row, counted by the server itself.
      await app.exec("create table owner_writes (worker_id text, heartbeat_at text)");
      await app.exec(
        `create trigger owner_writes_log after update on facetdb_table_owners
           begin insert into owner_writes values (new.worker_id, new.heartbeat_at); end`,
      );
      const writes = () => rows("select worker_id, heartbeat_at from owner_writes order by rowid");

      // The engine as `facetdb worker` opens it, on a clock that moves when the test says, each
      // transaction the connector opens written down.
      const time = new FakeTime(START, "park");
      const transactions: number[] = [];
      const idleEngine = createLibsqlEngine({
        env,
        open: (config) => {
          const client = openLibsql(config);
          return {
            ...client,
            transaction: (work) => {
              transactions.push(time.now());
              return client.transaction(work);
            },
          };
        },
        repeat: time.repeat,
      });
      const connector = await idleEngine.open(tickets, url, {
        ...deps,
        clock: time,
        workerId: "w1",
      });
      try {
        const announced: { readonly at: number; readonly keys: readonly string[] }[] = [];
        let failed: unknown;
        const firstPass = time.parked();
        void (async () => {
          try {
            for await (const keys of connector.watch()) {
              announced.push({ at: time.now(), keys });
            }
          } catch (error) {
            failed = error;
          }
        })();
        await firstPass;

        // Six polls and one beat: the lock taken at the start, renewed at 30 seconds, and nothing
        // else written.
        await time.advance(LOCK_HEARTBEAT_MS);
        expect(time.sleeps).toEqual(Array.from({ length: 7 }, () => LIBSQL_POLL_MS));
        expect(transactions).toEqual([START]);
        expect(await writes()).toEqual([
          { worker_id: "w1", heartbeat_at: iso(START) },
          { worker_id: "w1", heartbeat_at: iso(START + LOCK_HEARTBEAT_MS) },
        ]);

        // The application holds the server's write lock: a poll reads on, without waiting on it,
        // and sees nothing uncommitted. A poll in `begin immediate`, as in an earlier version,
        // waits here until sqld times the application's transaction out (TRANSACTION_TIMEOUT, 5 s).
        await app.transaction(async (tx) => {
          await tx.run("insert into tickets (id, subject) values (?, ?)", ["t1", "Refund"]);
          await time.advance(LIBSQL_POLL_MS);
        });
        expect(announced).toEqual([]);
        // Committed, the key is announced on the next poll, 5 seconds on.
        await time.advance(LIBSQL_POLL_MS);
        expect(announced).toEqual([
          { at: START + LOCK_HEARTBEAT_MS + 2 * LIBSQL_POLL_MS, keys: ["t1"] },
        ]);
        expect(failed).toBeUndefined();
        expect(transactions).toEqual([START]);
        expect(await writes()).toHaveLength(2);
        expect(await rows("select record_key, claimed_by from facetdb_jobs")).toEqual([
          { record_key: "t1", claimed_by: null },
        ]);
      } finally {
        await connector.close();
      }
      expect(time.pending).toBe(0);
      expect(time.running).toBe(0);
      expect(
        await rows(
          "select worker_id, heartbeat_at from facetdb_table_owners where table_name = 'tickets'",
        ),
      ).toEqual([{ worker_id: null, heartbeat_at: null }]);
    });
  });

  describe("connector contract", () => {
    const FIELDS = ["subject", "body"] as const;
    const questionSet: QuestionSet = {
      questions: [...CONTRACT_QUESTIONS, CONTRACT_PROBABILITIES_QUESTION],
      read: [...FIELDS],
      model: "jev-1.14.0",
      thresholds: {},
    };
    const tickets: EngineTarget = {
      project: { id: "proj_tickets", name: "Tickets" },
      source: "tickets",
      table: "tickets",
      storage: "inline",
      onChange: "keep",
      questionSet,
      urlVariable: VARIABLE,
    };

    runConnectorContract(async () => {
      await wipe();
      await app.exec("create table tickets (id text primary key, subject text, body text)");
      const fixtureClock = new FakeClock(START);
      // The worker and the peer that starts after it share one client, as the engine's connectors do.
      const open = sharedClients(client, () => url);
      const make = (workerId: string) =>
        createSqliteConnector(tickets, url, {
          clock: fixtureClock,
          workerId,
          ...SILENT_VOICE,
          open,
          label: "the libSQL database under test",
          // Pages of 10, so the 25 seeded records cross page boundaries.
          scanPageSize: 10,
          installer: {
            install: async () => {
              await install(tickets);
            },
            uninstall: async () => {
              if (
                (await rows("select 1 from sqlite_master where name = 'facetdb_table_owners'"))
                  .length > 0
              ) {
                await uninstall(tickets);
              }
            },
          },
        });
      const connector = await make("w1");
      const peer = await make("w2");
      return {
        connector,
        peer,
        fields: [...FIELDS],
        clock: fixtureClock,
        edit: async (key, state) => {
          await app.run(
            `insert into tickets (id, subject, body) values (?, ?, ?)
              on conflict (id) do update set subject = excluded.subject, body = excluded.body`,
            [key, state["subject"] ?? null, state["body"] ?? null],
          );
        },
        probabilities: "written",
        probabilitiesOf: async (key) => {
          const [row] = await app.all(
            "select team_probabilities as stored, json_valid(team_probabilities) as valid from tickets where id = ?",
            [key],
          );
          const stored = row?.["stored"];
          if (stored === null || stored === undefined) {
            return null;
          }
          // JSON text the server itself reads as JSON, as an application's json_extract would.
          expect(row?.["valid"]).toBe(1);
          return JSON.parse(String(stored)) as StoredProbabilities;
        },
        decisionOf: async (key) => {
          const [row] = await app.all(
            `select facetdb_status as status, facetdb_updated_at as written, not_priority as value,
                    not_priority_probability as probability, facetdb_reviewed as reviewed
               from tickets where id = ?`,
            [key],
          );
          if (row === undefined || row["written"] === null) {
            return null;
          }
          return {
            decisions:
              row["value"] === null || row["probability"] === null
                ? {}
                : {
                    not_priority: {
                      kind: "decided",
                      value: row["value"] === 1,
                      probabilityOrConfidence: Number(row["probability"]),
                    },
                  },
            status: String(row["status"]) as RecordDecision["status"],
            ...(row["reviewed"] === 1 ? { reviewed: true as const } : {}),
          };
        },
        close: async () => {
          await connector.close();
          await peer.close();
        },
      };
    });
  });
});
