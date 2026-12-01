import type { PGlite } from "@electric-sql/pglite";
import type { AnswerEntry, QuestionSet } from "@facetdb/core";
import { FakeClock } from "@facetdb/core/testing";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { pgliteClient, type SqlClient, type SqlQuery } from "../sql/index.ts";
import { freshPglite, resetPglite } from "../testing/index.ts";
import { LogSnapshotClosedError, readLogSnapshot } from "./log-snapshot.ts";
import { createStore, type Store } from "./store.ts";

/**
 * A snapshot of the log on PGlite: the statements it sends and their order, the pages and question
 * sets it reads, and a snapshot used after its work. PGlite is one session, so what a second
 * connection sees beside it is export-snapshot.db.test.ts's, on a real server.
 */

const SECRET = "a-long-random-secret-for-tests-only";
const SOURCE = "proj_a:listings";

let pglite: PGlite;
const stores: Store[] = [];

beforeAll(async () => {
  pglite = await freshPglite();
});

afterEach(async () => {
  for (const store of stores.splice(0)) {
    await store.close();
  }
  await resetPglite(pglite);
});

afterAll(async () => {
  await pglite.close();
});

async function newStore(): Promise<Store> {
  const store = await createStore({ pglite, secret: SECRET, clock: new FakeClock(0) });
  stores.push(store);
  return store;
}

const answer = (key: string, version: number): AnswerEntry => ({
  kind: "answer",
  key,
  version,
  model: "jev-1.14.0",
  stateHash: `hash-${key}`,
  answers: { scam: { type: "noul", probability: 0.25 } },
  usage: { inputTokens: 120, outputTokens: 4 },
  at: new Date(Date.UTC(2026, 9, 31, 10, 0)),
});

const SET: QuestionSet = {
  questions: [{ type: "noul", name: "scam", instructions: "Is it a scam?", stakes: "low" }],
  read: ["title"],
  model: "jev-1.14.0",
  thresholds: {},
};

/**
 * The client over PGlite, every statement of its transactions kept in order, `begin` and `end`;
 * `inside.query` runs a statement of the test's own in the transaction open now.
 */
function recording(): {
  readonly client: SqlClient;
  readonly sent: string[];
  readonly inside: { query: SqlQuery };
} {
  const inner = pgliteClient(pglite);
  const sent: string[] = [];
  const inside = {
    query: (() => Promise.reject(new Error("no transaction is open"))) as SqlQuery,
  };
  return {
    sent,
    inside,
    client: {
      ...inner,
      transaction: async (work) => {
        sent.push("begin");
        try {
          return await inner.transaction((query) => {
            inside.query = query;
            return work((text, params) => {
              sent.push(text.replace(/\s+/g, " ").trim());
              return query(text, params);
            });
          });
        } finally {
          sent.push("end");
        }
      },
    },
  };
}

describe("readLogSnapshot", () => {
  it("sets the transaction repeatable read and read only, takes the snapshot before the work runs, then reads its pages in it", async () => {
    const store = await newStore();
    await store.questionSets.record(SOURCE, SET);
    for (const key of ["a", "b", "c"]) {
      await store.log(SOURCE).appendAnswer(answer(key, 1));
    }
    const { client, sent } = recording();

    const read = await readLogSnapshot(client, SOURCE, async (snapshot) => {
      const opened = [...sent];
      const first = await snapshot.page(undefined, 2);
      const second = await snapshot.page(first.next, 2);
      const sets = await snapshot.questionSets([1, 7]);
      return { opened, keys: [...first.entries, ...second.entries].map((e) => e.key), sets };
    });

    expect(read.opened).toEqual([
      "begin",
      "set transaction isolation level repeatable read, read only",
      "savepoint facetdb_keepalives",
      "set local tcp_keepalives_idle = 60",
      "set local tcp_keepalives_interval = 10",
      "set local tcp_keepalives_count = 6",
      "release savepoint facetdb_keepalives",
      "select 1 as snapshot_taken",
    ]);
    expect(read.keys).toEqual(["a", "b", "c"]);
    expect([...read.sets.keys()]).toEqual([1]);
    expect(read.sets.get(1)).toMatchObject({ unreadable: null, questionSet: { read: ["title"] } });
    // One statement per page and one for the sets, then the end: nothing else was sent.
    expect(sent.slice(read.opened.length)).toHaveLength(3 + 1);
    expect(sent.at(-1)).toBe("end");
  });

  it("reads on when the server refuses the keepalive settings, rolled back to their savepoint", async () => {
    const store = await newStore();
    await store.log(SOURCE).appendAnswer(answer("a", 1));
    const { client, sent } = recording();
    // The first setting fails on the server, as one that refuses it would: the transaction is
    // aborted until the rollback to the savepoint.
    const refusing: SqlClient = {
      ...client,
      transaction: (work) =>
        client.transaction((query) =>
          work((text, params) =>
            text.startsWith("set local tcp_keepalives_idle")
              ? query("set local tcp_keepalives_idle = 'not a number'")
              : query(text, params),
          ),
        ),
    };

    const keys = await readLogSnapshot(refusing, SOURCE, async (snapshot) =>
      (await snapshot.page(undefined, 10)).entries.map((entry) => entry.key),
    );

    expect(keys).toEqual(["a"]);
    expect(sent).toContain("rollback to savepoint facetdb_keepalives");
    expect(sent).not.toContain("release savepoint facetdb_keepalives");
  });

  it("runs repeatable read and read only with no idle limit, its keepalives for this transaction alone", async () => {
    await newStore();
    const { client, inside } = recording();
    const settings =
      "select current_setting('transaction_isolation') as isolation, current_setting('transaction_read_only') as read_only, current_setting('idle_in_transaction_session_timeout') as idle";

    const within = await readLogSnapshot(client, SOURCE, async () => {
      const rows = await inside.query(settings);
      // A write is refused: the snapshot only reads, as a hot standby allows.
      await expect(
        inside.query("insert into facetdb.install (key, value) values ('x', 'y')"),
      ).rejects.toThrow(/read-only transaction/);
      return rows;
    });

    expect(within).toEqual([{ isolation: "repeatable read", read_only: "on", idle: "0" }]);
    const outside = (await pglite.query(settings)).rows;
    expect(outside).toEqual([{ isolation: "read committed", read_only: "off", idle: "0" }]);
  });

  it("says an unreadable saved set in the parser's words instead of throwing", async () => {
    await newStore();
    await pglite.query(
      `insert into facetdb.question_set_versions (source_id, version, content_hash, question_set, created_at)
       values ($1, 3, 'old', '{"questions": "none"}'::jsonb, now())`,
      [SOURCE],
    );
    const { client } = recording();

    const sets = await readLogSnapshot(client, SOURCE, (snapshot) => snapshot.questionSets([3]));

    expect(sets.get(3)?.questionSet).toBeNull();
    expect(sets.get(3)?.unreadable).toMatch(/questions/);
  });

  it("refuses a snapshot used after its work ended, and sends nothing for it", async () => {
    await newStore();
    const { client, sent } = recording();
    const kept = await readLogSnapshot(client, SOURCE, (snapshot) => Promise.resolve(snapshot));
    const before = sent.length;

    await expect(kept.page(undefined, 10)).rejects.toBeInstanceOf(LogSnapshotClosedError);
    await expect(kept.questionSets([1])).rejects.toBeInstanceOf(LogSnapshotClosedError);
    expect(sent).toHaveLength(before);
  });

  it("ends the transaction when the work throws, with the work's error", async () => {
    await newStore();
    const { client, sent } = recording();

    await expect(
      readLogSnapshot(client, SOURCE, async (snapshot) => {
        await snapshot.page(undefined, 10);
        throw new Error("ENOSPC: no space left on device, write");
      }),
    ).rejects.toThrow("ENOSPC");

    expect(sent.at(-1)).toBe("end");
    const [row] = (
      await pglite.query<{ isolation: string }>(
        "select current_setting('transaction_isolation') as isolation",
      )
    ).rows;
    expect(row?.isolation).toBe("read committed");
  });
});
