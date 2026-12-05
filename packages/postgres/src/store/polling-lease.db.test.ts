import type { QuestionSet } from "@facetdb/core";
import { type PollingLeases, pollingLeaseRun } from "@facetdb/sql-polling";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate, uninstall } from "../install/index.ts";
import { connectPostgres, type SqlClient } from "../sql/index.ts";
import { createScratchDatabase, type ScratchDatabase } from "../testing/index.ts";
import { createPollingLeases, TAKE_LEASE_SQL } from "./polling-lease.ts";
import { NOT_A_RESUME_ROW } from "./resume-rows.ts";

/**
 * The polling lease's statements against a real Postgres, as the worker login runs them: two takers
 * at one instant on separate connections end with one holder, an ended lease is taken, another
 * holder's take or release changes nothing (another worker's, or another connector's of the same
 * worker, as a reload makes), and the source's uninstall deletes its lease (never counted as an
 * unfinished backfill). PGlite runs one connection as a superuser and proves neither the race nor
 * the rights. Every time is the server's own.
 */

const PASSWORD = "a-long-random-password-for-tests";
const RUN = pollingLeaseRun("proj_listings", "listings");
const OTHER = pollingLeaseRun("proj_listings", "orders");
const MINUTE_AND_A_HALF = 90_000;
const listings: QuestionSet = {
  questions: [{ type: "noul", name: "is_scam", instructions: "A scam?", stakes: "high" }],
  read: ["title"],
  model: "jev-1.14.0",
  thresholds: {},
};

let scratch: ScratchDatabase;
const open: SqlClient[] = [];
let admin: SqlClient;
/** The server's superuser, which sees the worker login's waits (an admin that is not one sees none). */
let observer: SqlClient;

function workerLogin(): SqlClient {
  const client = connectPostgres(scratch.as(scratch.workerRole, PASSWORD), { max: 1 });
  open.push(client);
  return client;
}

/** One connector of `worker` takes `run` for `ms`: its holder is the worker's id and a part of its own. */
const take = (leases: PollingLeases, worker: string, ms = MINUTE_AND_A_HALF, run = RUN) =>
  leases.take(run, `${worker}/1`, worker, ms);

/** The lease row as the store holds it. */
async function rowOf(
  run: string,
): Promise<{ holder: string; worker: string; until: string } | undefined> {
  const [row] = await admin.query(
    `select cursor::jsonb ->> 'holder' as holder, cursor::jsonb ->> 'worker' as worker,
            cursor::jsonb ->> 'until' as until, done
       from facetdb.cursors where run = $1`,
    [run],
  );
  if (row === undefined) {
    return undefined;
  }
  expect(row["done"]).toBe(true);
  return {
    holder: String(row["holder"]),
    worker: String(row["worker"]),
    until: String(row["until"]),
  };
}

/** Waits, by round trips alone, until a session of the database waits on a lock. */
async function untilOneWaits(): Promise<void> {
  for (let attempt = 0; attempt < 2_000; attempt += 1) {
    const [row] = await observer.query(
      `select count(*)::int as n from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`,
    );
    if (row?.["n"] === 1) {
      return;
    }
  }
  throw new Error("no session waited on the lease's row");
}

beforeAll(async () => {
  scratch = await createScratchDatabase();
  admin = connectPostgres(scratch.url);
  open.push(admin);
  observer = connectPostgres(scratch.superuserUrl);
  open.push(observer);
  // Two sources of one project, so the store outlives the first's uninstall.
  for (const table of ["listings", "orders"]) {
    await admin.query(`create table public.${table} (id serial primary key, title text)`);
    const result = await migrate({
      adminUrl: scratch.url,
      print: () => undefined,
      plan: {
        source: { table },
        questionSet: listings,
        project: { id: "proj_listings", name: "Listings" },
        roleSuffix: scratch.roleSuffix,
        workerPassword: PASSWORD,
      },
    });
    if (!result.ok) {
      throw new Error(result.reason);
    }
  }
});

afterAll(async () => {
  const errors: unknown[] = [];
  for (const client of open.splice(0).reverse()) {
    await client.close().catch((error: unknown) => errors.push(error));
  }
  await scratch.drop().catch((error: unknown) => errors.push(error));
  if (errors.length > 0) {
    throw errors[0];
  }
});

describe("the polling lease in the store, as the worker login", () => {
  it("gives one of two takers at one instant the lease: the second's statement waits on the first's row and then changes nothing", async () => {
    await admin.query("delete from facetdb.cursors");
    const one = workerLogin();
    const two = workerLogin();
    // The first take has written the row and not committed it when the second arrives.
    let inserted = (): void => undefined;
    const written = new Promise<void>((resolve) => {
      inserted = resolve;
    });
    let commit = (): void => undefined;
    const committing = new Promise<void>((resolve) => {
      commit = resolve;
    });
    const first = one.transaction(async (query) => {
      const rows = await query(TAKE_LEASE_SQL, [RUN, "worker-a/1", MINUTE_AND_A_HALF, "worker-a"]);
      inserted();
      await committing;
      return rows.length;
    });
    await written;
    const second = take(createPollingLeases(two), "worker-b");
    await untilOneWaits();
    commit();
    expect(await first).toBe(1);
    expect(await second).toEqual({
      held: false,
      by: { worker: "worker-a", until: expect.stringMatching(/Z$/) },
    });
    expect(await rowOf(RUN)).toMatchObject({ holder: "worker-a/1", worker: "worker-a" });
  });

  it("gives one of eight takers sent at once the lease, and names its worker to the seven others", async () => {
    await admin.query("delete from facetdb.cursors");
    const takers = Array.from({ length: 8 }, () => createPollingLeases(workerLogin()));
    const results = await Promise.all(
      takers.map((leases, index) => take(leases, `worker-${index}`)),
    );
    const winners = results.flatMap((result, index) => (result.held ? [`worker-${index}`] : []));
    expect(winners).toHaveLength(1);
    const row = await rowOf(RUN);
    expect(row?.worker).toBe(winners[0]);
    for (const result of results) {
      if (!result.held) {
        expect(result.by?.worker).toBe(row?.worker);
      }
    }
  });

  it("refuses another holder's take and keeps the row, renews the holder's own by the server's clock, and takes a lease that has ended", async () => {
    await admin.query("delete from facetdb.cursors");
    const a = createPollingLeases(workerLogin());
    const b = createPollingLeases(workerLogin());
    expect(await take(a, "worker-a")).toEqual({ held: true });
    const taken = await rowOf(RUN);
    const [now] = await admin.query(
      "select to_char(statement_timestamp() at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') as now",
    );
    const ahead = Date.parse(taken?.until ?? "") - Date.parse(String(now?.["now"]));
    expect(ahead).toBeGreaterThan(MINUTE_AND_A_HALF - 5_000);
    expect(ahead).toBeLessThanOrEqual(MINUTE_AND_A_HALF);

    // Another holder's take is no renewal of it.
    expect(await take(b, "worker-b")).toEqual({
      held: false,
      by: { worker: "worker-a", until: taken?.until },
    });
    expect(await rowOf(RUN)).toEqual(taken);

    // The holder's own renewal moves the end on.
    expect(await take(a, "worker-a")).toEqual({ held: true });
    const renewed = await rowOf(RUN);
    expect(Date.parse(renewed?.until ?? "")).toBeGreaterThanOrEqual(Date.parse(taken?.until ?? ""));

    // A lease of no length ends where it was written: the next statement finds it ended.
    expect(await take(a, "worker-a", 0)).toEqual({ held: true });
    expect(await take(b, "worker-b")).toEqual({ held: true });
    expect((await rowOf(RUN))?.worker).toBe("worker-b");
    // And the one that held it before is now the other's, which it is told.
    expect(await take(a, "worker-a")).toMatchObject({ held: false, by: { worker: "worker-b" } });
  });

  it("lets go of a lease only for its holder", async () => {
    await admin.query("delete from facetdb.cursors");
    const a = createPollingLeases(workerLogin());
    const b = createPollingLeases(workerLogin());
    await take(a, "worker-a");
    await b.release(RUN, "worker-a/2");
    await b.release(RUN, "worker-b/1");
    expect((await rowOf(RUN))?.holder).toBe("worker-a/1");
    await a.release(RUN, "worker-a/1");
    expect(await rowOf(RUN)).toBeUndefined();
    // Free at once: the next taker has it.
    expect(await take(b, "worker-b")).toEqual({ held: true });
  });

  it("keeps two connectors of one worker apart (a reload): the new one waits for the old one's lease, and the old one's late release leaves the row the new one took", async () => {
    await admin.query("delete from facetdb.cursors");
    const old = createPollingLeases(workerLogin());
    const fresh = createPollingLeases(workerLogin());
    expect(await old.take(RUN, "worker-a/old", "worker-a", 0)).toEqual({ held: true });
    // Ended (no length), so the new connector of the same worker takes it.
    expect(await fresh.take(RUN, "worker-a/new", "worker-a", MINUTE_AND_A_HALF)).toEqual({
      held: true,
    });
    // The old one's renewal is refused, naming its own worker.
    expect(await old.take(RUN, "worker-a/old", "worker-a", MINUTE_AND_A_HALF)).toMatchObject({
      held: false,
      by: { worker: "worker-a" },
    });
    await old.release(RUN, "worker-a/old");
    expect(await rowOf(RUN)).toMatchObject({ holder: "worker-a/new", worker: "worker-a" });
    // Its own release frees it at once.
    await fresh.release(RUN, "worker-a/new");
    expect(await rowOf(RUN)).toBeUndefined();
  });

  it("is never an unfinished backfill, and the source's uninstall deletes its lease and no other source's", async () => {
    await admin.query("delete from facetdb.cursors");
    const leases = createPollingLeases(workerLogin());
    await take(leases, "worker-a");
    await take(leases, "worker-a", MINUTE_AND_A_HALF, OTHER);
    // The sweep's view: neither row is any backfill's, finished or not.
    expect(await admin.query(`select run from facetdb.cursors where ${NOT_A_RESUME_ROW}`)).toEqual(
      [],
    );
    expect(
      await admin.query(`select run from facetdb.cursors where not done order by run`),
    ).toEqual([]);

    const result = await uninstall({
      adminUrl: scratch.url,
      source: { table: "listings", name: "listings", projectId: "proj_listings" },
      roleSuffix: scratch.roleSuffix,
      print: () => undefined,
      confirm: () => Promise.resolve("Listings"),
    });
    expect(result).toMatchObject({ ok: true, applied: true });
    expect(await rowOf(RUN)).toBeUndefined();
    expect((await rowOf(OTHER))?.worker).toBe("worker-a");
  });
});
