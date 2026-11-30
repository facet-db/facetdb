import type { EngineTarget } from "@facetdb/core";
import { FakeClock } from "@facetdb/core/testing";
import { MOVED_SESSION, SHARED_SESSION } from "@facetdb/sql-polling/pooler";
import { type FakePooler, fakePooler, type PoolerModel } from "@facetdb/sql-polling/testing";
import { describe, expect, it } from "vitest";
import type { SqlClient, SqlConnect } from "../sql/index.ts";
import { DOCTOR_CONNECT_TIMEOUT_S, transactionPooler } from "./doctor.ts";
import { createPostgresEngine } from "./engine.ts";

/**
 * Doctor's pooler probe, the one every pooler check asks, against a handwritten model of a direct
 * connection, a session pooler and a transaction pooler (`fakePooler`, sql-polling's testing
 * module). The model hands out server sessions by PgBouncer's two documented orders; these tests
 * prove the probe's reasoning against those rules, never what a real PgBouncer, Supavisor or Neon's
 * pooler does: that needs the real pooler, which no test here has.
 */

const PROBE_URL = "postgres://facetdb_worker:a-long-random-password@db.example.com:5432/app";

/** The model's client as the Postgres engine's driver type: the probe never pipelines. */
function connectOf(pooler: FakePooler): SqlConnect {
  return (url, options) => {
    const client = pooler.connect(url, options);
    const driver: SqlClient = {
      ...client,
      pipeline: () => Promise.reject(new Error("the pooler probe never pipelines")),
    };
    return driver;
  };
}

/** The earlier probe: one prepared statement run twice on one client connection. */
async function oneConnectionProbe(connect: SqlConnect): Promise<string | undefined> {
  const client = connect(PROBE_URL, { max: 1 });
  try {
    const first = await client.query("select pg_backend_pid() as pid, $1::int as run", [1]);
    const second = await client.query("select pg_backend_pid() as pid, $1::int as run", [2]);
    return first[0]?.["pid"] === second[0]?.["pid"] ? undefined : MOVED_SESSION;
  } finally {
    await client.close();
  }
}

/** What the probe found on `model`, and what it left open. */
async function probe(model: PoolerModel) {
  const pooler = fakePooler(model);
  const why = await transactionPooler(connectOf(pooler), PROBE_URL);
  return { why, pooler };
}

/**
 * Every probe opens two connections, holds them at once, and leaves nothing open; it never opens a
 * transaction (the model refuses one), so it holds no server session between its statements.
 */
function expectTidy(pooler: FakePooler): void {
  expect(pooler.connections).toEqual({ opened: 2, open: 0, mostOpen: 2 });
}

describe("the pooler probe against a transaction-mode pooler", () => {
  it("fails an idle pool of one server session, which today's one-connection probe passes", async () => {
    const idle: PoolerModel = { kind: "transaction", sessions: 1, order: "newest" };
    expect(await oneConnectionProbe(connectOf(fakePooler(idle)))).toBeUndefined();
    const { why, pooler } = await probe(idle);
    expect(why).toBe(SHARED_SESSION);
    expect(why).toBe("two connections open at once were answered by one server session");
    // A, then B, both on session 101, the pool's one: it stops there.
    expect(pooler.ran.map(({ client, session }) => [client, session])).toEqual([
      [1, 101],
      [2, 101],
    ]);
    expectTidy(pooler);
  });

  it.each([2, 3, 10, 50])(
    "fails an idle pool of %i sessions handed out newest first (PgBouncer's default), which today's probe passes",
    async (sessions) => {
      const model: PoolerModel = { kind: "transaction", sessions, order: "newest" };
      expect(await oneConnectionProbe(connectOf(fakePooler(model)))).toBeUndefined();
      const { why, pooler } = await probe(model);
      // The session A gave back is the next one handed out: B's.
      expect(why).toBe(SHARED_SESSION);
      expectTidy(pooler);
    },
  );

  it.each([
    [2, SHARED_SESSION],
    [3, MOVED_SESSION],
    [10, MOVED_SESSION],
    [50, MOVED_SESSION],
  ])(
    "fails an idle pool of %i sessions handed out oldest first (server_round_robin = 1)",
    async (sessions, expected) => {
      const { why, pooler } = await probe({ kind: "transaction", sessions, order: "oldest" });
      // Two sessions: B's first run gets the other, its second A's. More: B's second run gets
      // another session than its first.
      expect(why).toBe(expected);
      expectTidy(pooler);
    },
  );

  it.each([
    [3, "newest"],
    [10, "newest"],
    [3, "oldest"],
    [10, "oldest"],
  ] as const)(
    "fails a busy pool of %i sessions handed out %s first, where another client takes each session given back",
    async (sessions, order) => {
      const { why, pooler } = await probe({ kind: "transaction", sessions, order, busy: true });
      expect([SHARED_SESSION, MOVED_SESSION]).toContain(why);
      expectTidy(pooler);
    },
  );

  it("fails a pooler that forwards named prepared statements, by the statement gone (SQLSTATE 26000)", async () => {
    const { why, pooler } = await probe({
      kind: "transaction",
      sessions: 3,
      order: "oldest",
      goneOnMove: true,
    });
    expect(why).toBe(
      "a prepared statement was gone on its second run (SQLSTATE 26000, prepared statement does not exist)",
    );
    expectTidy(pooler);
  });

  it("fails Supabase's port 6543 by name, opening no connection", async () => {
    for (const host of ["aws-0-eu-west-1.pooler.supabase.com", "db.abcdefghijkl.supabase.co"]) {
      const pooler = fakePooler({ kind: "direct" });
      const why = await transactionPooler(
        connectOf(pooler),
        `postgres://facetdb_worker:a-long-random-password@${host}:6543/postgres?sslmode=require`,
      );
      expect(why).toBe("port 6543 of a Supabase host is its transaction-mode pooler");
      expect(pooler.connections.opened).toBe(0);
    }
  });
});

describe("the pooler probe against a connection that keeps its session", () => {
  it.each<[string, PoolerModel]>([
    ["a direct connection", { kind: "direct" }],
    ["a session pooler of two sessions", { kind: "session", sessions: 2 }],
    ["a session pooler of ten sessions", { kind: "session", sessions: 10 }],
  ])("passes %s, every statement on its own connection's session", async (_name, model) => {
    const { why, pooler } = await probe(model);
    expect(why).toBeUndefined();
    // A once, held open and idle, then B three times.
    expect(pooler.ran.map(({ client }) => client)).toEqual([1, 2, 2, 2]);
    const sessionsOf = (client: number) =>
      new Set(pooler.ran.filter((one) => one.client === client).map((one) => one.session));
    expect(sessionsOf(1).size).toBe(1);
    expect(sessionsOf(2).size).toBe(1);
    expect([...sessionsOf(1)][0]).not.toBe([...sessionsOf(2)][0]);
    expectTidy(pooler);
  });

  it("passes the Supabase database itself on 5432, by asking it", async () => {
    const pooler = fakePooler({ kind: "direct" });
    const why = await transactionPooler(
      connectOf(pooler),
      "postgres://facetdb_worker:a-long-random-password@db.abcdefghijkl.supabase.co:5432/postgres?sslmode=require",
    );
    expect(why).toBeUndefined();
    expectTidy(pooler);
  });

  it("opens each of its two connections alone, of one connection, within doctor's connect timeout", async () => {
    const pooler = fakePooler({ kind: "direct" });
    await transactionPooler(connectOf(pooler), PROBE_URL);
    expect(DOCTOR_CONNECT_TIMEOUT_S).toBe(10);
    expect(pooler.asked).toEqual([
      { max: 1, lend: false, connectTimeoutSeconds: 10 },
      { max: 1, lend: false, connectTimeoutSeconds: 10 },
    ]);
    const timed = fakePooler({ kind: "direct" });
    await transactionPooler(connectOf(timed), PROBE_URL, 2.5);
    expect(timed.asked).toEqual([
      { max: 1, lend: false, connectTimeoutSeconds: 2.5 },
      { max: 1, lend: false, connectTimeoutSeconds: 2.5 },
    ]);
  });
});

describe("a probe that throws", () => {
  const target: EngineTarget = {
    project: { id: "proj_listings", name: "Listings" },
    source: "listings",
    table: "listings",
    storage: "inline",
    onChange: "reset",
    questionSet: {
      questions: [{ type: "noul", name: "is_scam", instructions: "Scam?", stakes: "high" }],
      read: ["title"],
      model: "jev-1.14.0",
      thresholds: {},
    },
  };

  it("is the pooler check's failure, as before, with both connections closed", async () => {
    let opened = 0;
    let closed = 0;
    const lost = new Error("server closed the connection unexpectedly");
    // The worker login answers the database check (the first connection); the probe's first
    // connection answers, and its second fails, as a dropped one would.
    const connect: SqlConnect = () => {
      opened += 1;
      const me = opened;
      const query = async (text: string) => {
        if (text.startsWith("select current_user")) {
          return [{ name: "facetdb_worker" }];
        }
        if (text.includes("pg_backend_pid()")) {
          if (me === 2) {
            return [{ pid: 7, run: 1 }];
          }
          throw lost;
        }
        return [];
      };
      return {
        query: (text) => query(text),
        transaction: (work) => work((text) => query(text)),
        pipeline: () => Promise.resolve(),
        close: () => {
          closed += 1;
          return Promise.resolve();
        },
      };
    };
    const engine = createPostgresEngine({ connect, pgHost: undefined });
    const checks = await engine.doctor(target, PROBE_URL, {
      clock: new FakeClock(),
      // The URL has no sslmode; the TLS rule is not what this test is about.
      allowInsecure: true,
      storeShared: false,
    });
    expect(checks[0]).toMatchObject({ name: "database", status: "ok" });
    expect(checks.find((check) => check.name === "pooler")).toEqual({
      name: "pooler",
      status: "fail",
      detail: `"listings" on db.example.com:5432/app: a prepared statement could not be run: server closed the connection unexpectedly`,
      fix: "use the session pooler (port 5432) or a direct connection in the source's connection string; the worker prepares each statement once per connection",
    });
    // Every connection doctor opened is closed: the probe's two among them.
    expect(closed).toBe(opened);
  });

  it("rejects from the probe itself, after closing both connections", async () => {
    const pooler = fakePooler({ kind: "direct" });
    const failing: SqlConnect = (url, options) => {
      const client = connectOf(pooler)(url, options);
      return pooler.connections.opened === 2
        ? { ...client, query: () => Promise.reject(new Error("the server went away")) }
        : client;
    };
    await expect(transactionPooler(failing, PROBE_URL)).rejects.toThrow("the server went away");
    expect(pooler.connections).toEqual({ opened: 2, open: 0, mostOpen: 2 });
  });
});
