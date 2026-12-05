import {
  BACKFILL_RUN_PREFIX,
  backfillRun,
  lostPassProgress,
  lostRun,
  readLostPass,
} from "@facetdb/core";
import { newQueuedMark, pollingLeaseRun, queuedMarkRun } from "@facetdb/sql-polling";
import { describe, expect, it } from "vitest";
import { pgliteClient } from "../sql/index.ts";
import { createCursorStore } from "./operations.ts";
import { readStoreLog, storePurgeRefusal, storePurgeStatements } from "./purge.ts";
import {
  deleteCursorsSql,
  NOT_A_RESUME_ROW,
  RESUME_RUN_PREFIXES,
  readResumeRows,
  resumeRowsStatements,
} from "./resume-rows.ts";
import { SCHEMA_VERSION, storeVersion } from "./schema.ts";
import { sourceIdOf } from "./source-id.ts";
import { newDb, newStore, useStoreWorld } from "./store-world.ts";

/**
 * The store's side of a purge with the store in another database, and the read-only version check
 * `facetdb doctor` makes of it: the CLI's store door prints these statements and runs them as
 * printed, after the engine's run on the source.
 */

useStoreWorld();

const PROJECT = "listings-market";
const ID = sourceIdOf(PROJECT, "listings");
const source = { id: ID, name: "listings", projectId: PROJECT };

async function seed(query: ReturnType<typeof pgliteClient>["query"]): Promise<void> {
  await query("insert into facetdb.projects (id, name) values ($1, $1)", [PROJECT]);
  await query(
    `insert into facetdb.sources (id, project_id, name, kind) values ($1, $2, 'listings', 'plugin')`,
    [ID, PROJECT],
  );
  for (const key of ["1", "2"]) {
    await query(
      `insert into facetdb.decisions (source_id, record_key, kind, version, state_hash, model, answers, usage, at)
       values ($1, $2, 'answer', 1, 'h', 'jev-1.14.0', '{}', '{}', now())`,
      [ID, key],
    );
  }
  await query(
    `insert into facetdb.question_set_versions (source_id, version, content_hash, question_set) values ($1, 1, 'h', '{}')`,
    [ID],
  );
}

async function runAll(
  client: ReturnType<typeof pgliteClient>,
  statements: readonly string[],
): Promise<void> {
  await client.transaction(async (query) => {
    for (const statement of statements) {
      await query(statement);
    }
  });
}

describe("the store's purge of one source's log", () => {
  it("counts the log, then deletes its rows, versions and registration, and nothing else", async () => {
    const { db } = await newStore();
    const client = pgliteClient(db);
    await seed(client.query);
    const other = sourceIdOf("another-project", "listings");
    await client.query(
      `insert into facetdb.question_set_versions (source_id, version, content_hash, question_set) values ($1, 1, 'h', '{}')`,
      [other],
    );
    expect(await readStoreLog(client.query, ID)).toEqual({ decisions: 2, versions: 1, records: 0 });
    // The source's review cards go with its log; another source's stay.
    for (const owner of [ID, other]) {
      await client.query(
        `insert into facetdb.reviews (source_id, record_key, state_hash, open_questions, numbers, since)
         values ($1, '1', 'h', '["scam"]', '{"scam": 0.5}', now())`,
        [owner],
      );
      // Store migration 8: the set each source's worker runs goes with its versions.
      await client.query(
        `insert into facetdb.question_sets_in_force (source_id, version, question_set, recorded_at)
         values ($1, 1, '{}', now())`,
        [owner],
      );
    }

    await runAll(client, storePurgeStatements(source));

    expect(await readStoreLog(client.query, ID)).toEqual({ decisions: 0, versions: 0, records: 0 });
    expect(await client.query("select id from facetdb.sources")).toEqual([]);
    expect(await client.query("select source_id from facetdb.question_set_versions")).toEqual([
      { source_id: other },
    ]);
    expect(await client.query("select source_id from facetdb.reviews")).toEqual([
      { source_id: other },
    ]);
    expect(await client.query("select source_id from facetdb.question_sets_in_force")).toEqual([
      { source_id: other },
    ]);
  });

  it("refuses inside its transaction while a live store source writes the same log", async () => {
    const { db } = await newStore();
    const client = pgliteClient(db);
    await seed(client.query);
    await client.query(
      `insert into facetdb.records (source_id, record_key, state, hash, status)
       values ($1, 'r1', '{}', 'h', 'pending')`,
      [ID],
    );
    const refused = await runAll(client, storePurgeStatements(source)).catch(
      (error: unknown) => error,
    );
    expect(storePurgeRefusal(refused)).toBe(
      `the decision log of source "listings" is shared with the store source "listings" of project ${PROJECT}, which holds records and is live; nothing was changed.`,
    );
    expect(await readStoreLog(client.query, ID)).toEqual({ decisions: 2, versions: 1, records: 1 });
    expect(storePurgeRefusal(new Error("connection lost"))).toBeUndefined();
  });

  it("treats a plugin source's log as an API source's: never purged while it holds records, its registration never deleted", async () => {
    const { db } = await newStore();
    const client = pgliteClient(db);
    await client.query("insert into facetdb.projects (id, name) values ($1, $1)", [PROJECT]);
    await client.query(
      `insert into facetdb.sources (id, project_id, name, kind) values ($1, $2, 'listings', 'plugin-source')`,
      [ID, PROJECT],
    );
    // The statements take no kind but the table source's own: a registration of any other stays.
    const script = storePurgeStatements(source).join("\n");
    expect(script).toContain("and kind = 'plugin';");
    expect(script).not.toContain("plugin-source");

    // Before it holds a record: the purge runs, and the plugin source's registration stays.
    await runAll(client, storePurgeStatements(source));
    expect(await client.query("select kind from facetdb.sources")).toEqual([
      { kind: "plugin-source" },
    ]);

    // Once it holds records, as it does from its first change on, the guard refuses the purge.
    await client.query(
      `insert into facetdb.records (source_id, record_key, state, hash, status)
       values ($1, 'k1', '{}', 'h', 'done')`,
      [ID],
    );
    await client.query(
      `insert into facetdb.decisions (source_id, record_key, kind, version, state_hash, model, answers, usage, at)
       values ($1, 'k1', 'answer', 1, 'h', 'jev-1.14.0', '{}', '{}', now())`,
      [ID],
    );
    expect(await readStoreLog(client.query, ID)).toEqual({ decisions: 1, versions: 0, records: 1 });
    const refused = await runAll(client, storePurgeStatements(source)).catch(
      (error: unknown) => error,
    );
    expect(storePurgeRefusal(refused)).toContain("which holds records and is live");
    expect(await readStoreLog(client.query, ID)).toEqual({ decisions: 1, versions: 0, records: 1 });
    expect(await client.query("select kind from facetdb.sources")).toEqual([
      { kind: "plugin-source" },
    ]);
  });

  it("writes every value through a setting, so a quote in a name is data, not SQL", () => {
    const statements = storePurgeStatements({ ...source, projectId: "it's-mine" });
    expect(statements[0]).toContain("'it''s-mine'");
    expect(statements.slice(1).join("\n")).not.toContain("it's-mine");
  });

  it("reads a store with no log tables as an empty log, and purges it as one", async () => {
    const client = pgliteClient(await newDb());
    expect(await readStoreLog(client.query, ID)).toEqual({ decisions: 0, versions: 0, records: 0 });
    // Every delete is guarded by its table's presence: no facetdb.decisions is no error.
    await runAll(client, storePurgeStatements(source));
    await client.query("create schema facetdb");
    await runAll(client, storePurgeStatements(source));
    expect(await readStoreLog(client.query, ID)).toEqual({ decisions: 0, versions: 0, records: 0 });
  });
});

describe("a source's resume rows in the store's cursors", () => {
  /** The keys each writer makes: core's backfill, the MongoDB stream, SQL Server Change Tracking. */
  const OWN = [
    backfillRun(PROJECT, "listings", 1, undefined),
    backfillRun(PROJECT, "listings", 3, ["spam", "category"]),
    `ct:${ID}`,
    `mongo:${ID}`,
    // What a lost feed's pass left for a backfill.
    lostRun(PROJECT, "listings"),
    // A polling source's queued mark.
    queuedMarkRun(PROJECT, "listings"),
    // A polling source's lease.
    pollingLeaseRun(PROJECT, "listings"),
  ];
  /** Another source of the project, another project, a project whose id holds a colon, an old key. */
  const OTHERS = [
    backfillRun(PROJECT, "orders", 1, undefined),
    backfillRun("another-project", "listings", 1, undefined),
    backfillRun(`${PROJECT}:listings`, "all", 1, undefined),
    // Project `listings-market:listings:all@v2`'s source `x`: its key begins with this source's
    // `backfill:<id>:all@v`.
    backfillRun(`${PROJECT}:listings:all@v2`, "x", 1, undefined),
    `mongo:${ID}_old`,
    // The project's other source, another project's, and project `listings-market:listings`'s
    // source `x`, whose key begins with this source's own.
    lostRun(PROJECT, "orders"),
    lostRun("another-project", "listings"),
    lostRun(`${PROJECT}:listings`, "x"),
    // Likewise for the queued mark, and the lost feed's key of the same source.
    queuedMarkRun(PROJECT, "orders"),
    queuedMarkRun("another-project", "listings"),
    queuedMarkRun(`${PROJECT}:listings`, "x"),
    // Likewise for the lease.
    pollingLeaseRun(PROJECT, "orders"),
    pollingLeaseRun("another-project", "listings"),
    pollingLeaseRun(`${PROJECT}:listings`, "x"),
    "all@v1",
  ];

  it("never takes the key of a project whose id holds `:all@v`, which begins with the source's own", async () => {
    const { db } = await newStore();
    const client = pgliteClient(db);
    // Project `p` source `a`, and project `p:a:all@v2` source `x`: the pair the review named.
    const mine = backfillRun("p", "a", 2, undefined);
    const theirs = backfillRun("p:a:all@v2", "x", 1, undefined);
    expect(theirs).toBe("backfill:p:a:all@v2:x:all@v1");
    expect(theirs.startsWith(mine)).toBe(true);
    for (const run of [mine, theirs]) {
      await client.query(
        `insert into facetdb.cursors (run, cursor, done) values ($1, 'k', false)`,
        [run],
      );
    }
    expect(await readResumeRows(client.query, sourceIdOf("p", "a"))).toEqual([mine]);
    expect(deleteCursorsSql(await readResumeRows(client.query, sourceIdOf("p", "a")))).toBe(
      `delete from facetdb.cursors where run in ('${mine}');`,
    );
    await runAll(client, resumeRowsStatements(sourceIdOf("p", "a")));
    expect(await client.query("select run from facetdb.cursors")).toEqual([{ run: theirs }]);
    // And the other way round: uninstalling theirs leaves mine.
    await client.query(`insert into facetdb.cursors (run, cursor, done) values ($1, 'k', false)`, [
      mine,
    ]);
    await runAll(client, resumeRowsStatements(sourceIdOf("p:a:all@v2", "x")));
    expect(await client.query("select run from facetdb.cursors")).toEqual([{ run: mine }]);
  });

  it("reads and deletes exactly the source's rows, through a setting, as printed", async () => {
    const { db } = await newStore();
    const client = pgliteClient(db);
    for (const run of [...OWN, ...OTHERS]) {
      await client.query(
        `insert into facetdb.cursors (run, cursor, done) values ($1, 'k', false)`,
        [run],
      );
    }
    expect([...(await readResumeRows(client.query, ID))].sort()).toEqual([...OWN].sort());
    const statements = resumeRowsStatements(ID);
    expect(statements[0]).toBe(`select set_config('facetdb.resume_source', '${ID}', true)`);
    expect(statements[1]).not.toContain(ID);
    await runAll(client, statements);
    expect(
      (await client.query("select run from facetdb.cursors"))
        .map((row) => String(row["run"]))
        .sort(),
    ).toEqual([...OTHERS].sort());
    expect(await readResumeRows(client.query, ID)).toEqual([]);
    // A second run finds nothing and changes nothing.
    await runAll(client, statements);
    expect(await client.query("select count(*)::int as n from facetdb.cursors")).toEqual([
      { n: OTHERS.length },
    ]);
  });

  it("tells every resume row from an old backfill's, the only kind still unfinished for uninstall", async () => {
    const { db } = await newStore();
    const client = pgliteClient(db);
    for (const run of [...OWN, ...OTHERS]) {
      await client.query(
        `insert into facetdb.cursors (run, cursor, done) values ($1, 'k', false)`,
        [run],
      );
    }
    expect(RESUME_RUN_PREFIXES).toEqual([
      BACKFILL_RUN_PREFIX,
      "mongo:",
      "ct:",
      "lost:",
      "polling-queued:",
      "polling-lease:",
    ]);
    expect(await client.query(`select run from facetdb.cursors where ${NOT_A_RESUME_ROW}`)).toEqual(
      [{ run: "all@v1" }],
    );
  });

  it("keeps one lost-feed row per source through the store's cursors, each pass replacing the last, and the source's uninstall takes it", async () => {
    const { db } = await newStore();
    const client = pgliteClient(db);
    const cursors = createCursorStore(client);
    const mine = lostRun(PROJECT, "listings");
    const other = lostRun(PROJECT, "orders");
    await cursors.save(
      mine,
      lostPassProgress({ at: Date.UTC(2026, 10, 19, 9), queued: 3, left: 2 }),
    );
    await cursors.save(other, lostPassProgress({ at: Date.UTC(2026, 10, 18), queued: 0, left: 7 }));
    await cursors.save(
      mine,
      lostPassProgress({ at: Date.UTC(2026, 10, 19, 10), queued: 1, left: 0 }),
    );
    expect(
      await client.query("select run, cursor, done from facetdb.cursors order by run"),
    ).toEqual([
      {
        run: `lost:${ID}`,
        cursor: '{"at":"2026-11-19T10:00:00.000Z","queued":1,"left":0}',
        done: true,
      },
      {
        run: `lost:${PROJECT}:orders`,
        cursor: '{"at":"2026-11-18T00:00:00.000Z","queued":0,"left":7}',
        done: true,
      },
    ]);
    expect(readLostPass(mine, await cursors.load(mine))).toEqual({
      at: Date.UTC(2026, 10, 19, 10),
      queued: 1,
      left: 0,
    });
    expect(await readResumeRows(client.query, ID)).toEqual([mine]);
    await runAll(client, resumeRowsStatements(ID));
    expect(await client.query("select run from facetdb.cursors")).toEqual([{ run: other }]);
  });

  it("keeps one queued mark per polling source, never an unfinished backfill, each save replacing the last, and the source's uninstall takes it", async () => {
    const { db } = await newStore();
    const client = pgliteClient(db);
    const cursors = createCursorStore(client);
    const mine = queuedMarkRun(PROJECT, "listings");
    const other = queuedMarkRun(PROJECT, "orders");
    expect(mine).toBe(`polling-queued:${ID}`);
    await cursors.save(mine, newQueuedMark(Date.UTC(2026, 10, 19, 9)));
    await cursors.save(other, newQueuedMark(Date.UTC(2026, 10, 19, 9)));
    const first = await cursors.load(mine);
    await cursors.save(mine, newQueuedMark(Date.UTC(2026, 10, 19, 9)));
    const second = await cursors.load(mine);
    // Saved at the same moment, each save is a value of its own: a poll tells them apart.
    expect(second).toMatchObject({ done: true });
    expect(second?.cursor).not.toBe(first?.cursor);
    expect(
      await client.query("select count(*)::int as n from facetdb.cursors where run = $1", [mine]),
    ).toEqual([{ n: 1 }]);
    // Done, and of a kind the store knows: never an unfinished backfill that keeps the tables.
    expect(
      await client.query(`select run from facetdb.cursors where not done or ${NOT_A_RESUME_ROW}`),
    ).toEqual([]);
    expect(await readResumeRows(client.query, ID)).toEqual([mine]);
    // The statements every uninstall of the source runs, with --purge or without.
    await runAll(client, resumeRowsStatements(ID));
    expect(await client.query("select run from facetdb.cursors")).toEqual([{ run: other }]);
  });

  it("reads a store with no cursors as none, and deletes from it as from an empty one", async () => {
    const db = await newDb();
    const client = pgliteClient(db);
    await client.query("create schema facetdb");
    expect(await readResumeRows(client.query, ID)).toEqual([]);
    await runAll(client, resumeRowsStatements(ID));
  });

  it("writes the source's id through the setting, so a quote in it is data, not SQL", () => {
    const [setting, remove] = resumeRowsStatements("it's:a'b");
    expect(setting).toBe("select set_config('facetdb.resume_source', 'it''s:a''b', true)");
    expect(remove).not.toContain("it''s");
    expect(deleteCursorsSql(["mongo:it's:a"])).toBe(
      "delete from facetdb.cursors where run in ('mongo:it''s:a');",
    );
  });
});

describe("the store's version, read only", () => {
  it("is absent before the first migration, and current after the store opens", async () => {
    const client = pgliteClient(await newDb());
    expect(await storeVersion(client.query)).toEqual({ kind: "absent" });
    await newStore();
    expect(await storeVersion(client.query)).toEqual({
      kind: "found",
      newest: SCHEMA_VERSION,
      current: true,
    });
    await client.query("delete from facetdb.store_migrations where version = $1", [SCHEMA_VERSION]);
    expect(await storeVersion(client.query)).toEqual({
      kind: "found",
      newest: SCHEMA_VERSION - 1,
      current: false,
    });
  });
});
