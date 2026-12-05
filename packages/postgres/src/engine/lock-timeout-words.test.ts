import type {
  EngineDeps,
  EnginePlan,
  EngineTarget,
  FixCode,
  PlanResult,
  QuestionSet,
  RunResult,
} from "@facetdb/core";
import { FakeClock } from "@facetdb/core/testing";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { SqlConnect } from "../sql/index.ts";
import { createPgliteWorld, type PgliteWorld, resetPgliteWorld } from "../testing/index.ts";
import { createPostgresEngine } from "./engine.ts";
import { SIDE_LOCK_PAUSES_MS, SIDE_LOCK_RETRY_TABLE_WAIT_MAX_MS } from "./run.ts";

/**
 * The words of a busy table, from a fake driver error: the plan is the engine's own on PGlite, and
 * the driver fails the statements a test names with `lock_not_available` (55P03), as the server
 * says it for a `lock_timeout` passed and for a `nowait` lock refused. A stop at the customer's
 * table lock, the side table's or the view's names the table and what to do, under `table-busy`;
 * the server's "canceling statement due to lock timeout" is never the message there. A stop at the
 * side table's or the view's lock, and only there, is tried again, whole, in a fresh transaction
 * after each pause of `SIDE_LOCK_PAUSES_MS` (the fake clock's sleeps), each attempt said through
 * the run's `note`. The real waits and refusals are install/migrate-lock-order.db.test.ts's.
 */

const listings: QuestionSet = {
  questions: [
    {
      type: "noul",
      name: "is_scam",
      instructions: "Is this listing likely a scam?",
      stakes: "high",
    },
  ],
  read: ["title", "description"],
  model: "jev-1.14.0",
  thresholds: {},
};

const ADMIN = "postgres://admin@localhost/app";
const PASSWORD = "a-long-random-password";
const SERVER_WORDS = "canceling statement due to lock timeout";

let world: PgliteWorld;

beforeAll(async () => {
  world = await createPgliteWorld();
});

afterEach(async () => {
  await resetPgliteWorld(world);
});

afterAll(async () => {
  await world.close();
});

function target(storage: EngineTarget["storage"], schema?: string): EngineTarget {
  return {
    project: { id: "proj_listings", name: "Listings" },
    source: "listings",
    table: "listings",
    ...(schema === undefined ? {} : { schema }),
    storage,
    onChange: "reset",
    questionSet: listings,
  };
}

function planOf(result: PlanResult): EnginePlan {
  if (!result.ok) {
    throw new Error(`refused: ${result.refusal.code}: ${result.refusal.message}`);
  }
  return result.plan;
}

async function listingsTable(schema = "public"): Promise<void> {
  if (schema !== "public") {
    await world.client.query(`create schema ${schema}`);
  }
  await world.client.query(
    `create table ${schema}.listings (id serial primary key, title text, description text)`,
  );
}

async function planned(at: EngineTarget): Promise<EnginePlan> {
  const engine = createPostgresEngine({
    connect: (url, options) => world.connect(url, options),
    pgHost: undefined,
  });
  const deps: EngineDeps = { clock: new FakeClock(0), allowInsecure: false, storeShared: true };
  return planOf(await engine.planInstall(at, ADMIN, { ...deps, workerPassword: PASSWORD }));
}

/**
 * Runs `plan` on a driver whose statement fails as the server fails a lock it cannot have (55P03,
 * or `code`) when `failing` says so for that attempt (1, 2 …: each transaction is one). Returns the
 * result with the attempts made, the pauses slept and the lines said.
 */
async function run(
  at: EngineTarget,
  plan: EnginePlan,
  failing: (text: string, attempt: number) => boolean,
  code = "55P03",
  /** How long the customer's table lock takes to get on each attempt (the fake clock moves). */
  tableWait: (attempt: number) => number = () => 0,
) {
  let attempts = 0;
  const clock = new FakeClock(0);
  const connect: SqlConnect = () => ({
    ...world.client,
    transaction: (work) => {
      attempts += 1;
      const attempt = attempts;
      return world.client.transaction((query) =>
        work(async (text, params) => {
          if (text === TABLE_LOCK) {
            clock.advance(tableWait(attempt));
          }
          if (failing(text, attempt)) {
            throw Object.assign(new Error(SERVER_WORDS), { code });
          }
          return query(text, params);
        }),
      );
    },
  });
  const said: string[] = [];
  const result = await createPostgresEngine({ connect, pgHost: undefined }).run(at, plan, ADMIN, {
    clock,
    allowInsecure: false,
    storeShared: true,
    workerPassword: PASSWORD,
    note: (line) => said.push(line),
  });
  return { result, attempts, sleeps: clock.sleeps, said };
}

/** The one statement of `plan` that `matches`, and its place. */
function only(plan: EnginePlan, matches: (text: string) => boolean): number {
  const found = plan.statements.flatMap((statement, index) =>
    matches(statement.text) ? [index] : [],
  );
  expect(found).toHaveLength(1);
  return found[0] as number;
}

function stopped(at: number, code: FixCode, message: string, fix: string): RunResult {
  return { ran: [], stopped: { at, refusal: { code, message, fix } }, removed: [], notes: [] };
}

const TABLE_LOCK = 'lock table "public"."listings" in access exclusive mode';
const SIDE_LOCK = 'lock table "facetdb"."listings_answers" in access exclusive mode nowait';
const VIEW_LOCK = 'lock table "public"."listings_with_answers" in access exclusive mode nowait';
const TABLE_FIX =
  "let that transaction finish, or find it in pg_stat_activity, then run facetdb migrate again";
const SIDE_FIX =
  "stop the FacetDB worker for this table, then run facetdb migrate again; if nothing of FacetDB is running, find the transaction in pg_stat_activity (an autovacuum of the side table also holds it)";

/** What a run says before each attempt after the first, for the side table or the view. */
function tryingAgain(name: string, upTo: number): string[] {
  return Array.from(
    { length: upTo - 1 },
    (_, index) =>
      `${name} is in use by another transaction; trying again (${index + 2} of ${SIDE_LOCK_PAUSES_MS.length + 1})`,
  );
}

describe("lock-timeout-words: a busy table stops migrate in FacetDB's words", () => {
  for (const storage of ["inline", "side-table"] as const) {
    it(`names the customer's table when its lock waits past the script's lock timeout, and does not try again (${storage})`, async () => {
      await listingsTable();
      const plan = await planned(target(storage));
      const at = only(plan, (text) => text === TABLE_LOCK);
      const ran = await run(target(storage), plan, (text) => text === TABLE_LOCK);
      expect(ran.result).toEqual(
        stopped(
          at,
          "table-busy",
          "public.listings is held by another transaction, most likely your application's, and migrate waited 10 seconds for it; nothing was changed",
          TABLE_FIX,
        ),
      );
      expect(JSON.stringify(ran.result)).not.toContain(SERVER_WORDS);
      // Its wait already ran its course: one attempt, no pause, nothing said.
      expect([ran.attempts, ran.sleeps, ran.said]).toEqual([1, [], []]);
    });
  }

  it("names the side table, and the table migrate holds, when its lock is refused on every attempt", async () => {
    await listingsTable("shop");
    const plan = await planned(target("side-table", "shop"));
    // Right after the customer's table, before anything else of the script.
    const at = only(plan, (text) => text.includes(SIDE_LOCK));
    expect(plan.statements[at - 1]?.text).toBe(
      'lock table "shop"."listings" in access exclusive mode',
    );
    const ran = await run(target("side-table", "shop"), plan, (text) => text.includes(SIDE_LOCK));
    expect(ran.result).toEqual(
      stopped(
        at,
        "table-busy",
        "facetdb.listings_answers is in use by another transaction, and migrate does not wait for it while it holds shop.listings; it tried 5 times; nothing was changed",
        SIDE_FIX,
      ),
    );
    expect(ran.attempts).toBe(5);
    expect(ran.sleeps).toEqual([200, 400, 800, 1_600]);
    expect(ran.said).toEqual(tryingAgain("facetdb.listings_answers", 5));
  });

  it("names the view when its lock is refused on every attempt, and the queries on it in the fix", async () => {
    await listingsTable();
    const plan = await planned(target("side-table"));
    const at = only(plan, (text) => text.includes(VIEW_LOCK));
    expect(plan.statements[at - 2]?.text).toBe(TABLE_LOCK);
    const ran = await run(target("side-table"), plan, (text) => text.includes(VIEW_LOCK));
    expect(ran.result).toEqual(
      stopped(
        at,
        "table-busy",
        "public.listings_with_answers is in use by another transaction, and migrate does not wait for it while it holds public.listings; it tried 5 times; nothing was changed",
        "run facetdb migrate again when fewer queries read public.listings_with_answers, or find the one holding it in pg_stat_activity",
      ),
    );
    expect(ran.said).toEqual(tryingAgain("public.listings_with_answers", 5));
  });

  it("runs the whole plan again after a pause, and stops trying once an attempt goes through", async () => {
    await listingsTable();
    const plan = await planned(target("side-table"));
    // Refused on the first two attempts, at the side table, then at the view; free on the third.
    const ran = await run(
      target("side-table"),
      plan,
      (text, attempt) =>
        (attempt === 1 && text.includes(SIDE_LOCK)) || (attempt === 2 && text.includes(VIEW_LOCK)),
    );
    expect(ran.result.stopped).toBeUndefined();
    expect(ran.result.ran).toEqual(plan.statements);
    expect(ran.attempts).toBe(3);
    expect(ran.sleeps).toEqual([200, 400]);
    expect(ran.said).toEqual([
      "facetdb.listings_answers is in use by another transaction; trying again (2 of 5)",
      "public.listings_with_answers is in use by another transaction; trying again (3 of 5)",
    ]);
    // The install is there once: the refused attempts left nothing (each rolled back whole).
    const views = await world.client.query(
      "select count(*)::int as n from pg_catalog.pg_class where relname = 'listings_with_answers'",
    );
    expect(views).toEqual([{ n: 1 }]);
  });

  it("does not try again after an attempt whose table lock was slow to get, and says how many it made", async () => {
    await listingsTable();
    const plan = await planned(target("side-table"));
    const at = only(plan, (text) => text.includes(SIDE_LOCK));
    const side = (text: string) => text.includes(SIDE_LOCK);
    const slow = SIDE_LOCK_RETRY_TABLE_WAIT_MAX_MS + 1;
    // Slow on the first attempt: no retry, and the words say it tried once.
    const first = await run(target("side-table"), plan, side, "55P03", () => slow);
    expect(first.result).toEqual(
      stopped(
        at,
        "table-busy",
        "facetdb.listings_answers is in use by another transaction, and migrate does not wait for it while it holds public.listings; it tried once; nothing was changed",
        SIDE_FIX,
      ),
    );
    expect([first.attempts, first.sleeps, first.said]).toEqual([1, [], []]);
    // As long as the limit and no longer: tried again, as when the lock comes at once.
    const atLimit = await run(
      target("side-table"),
      plan,
      side,
      "55P03",
      () => SIDE_LOCK_RETRY_TABLE_WAIT_MAX_MS,
    );
    expect(atLimit.attempts).toBe(5);
    // Slow on the third attempt: it stops after three.
    const third = await run(target("side-table"), plan, side, "55P03", (attempt) =>
      attempt === 3 ? slow : 0,
    );
    expect(third.result.stopped).toMatchObject({
      at,
      refusal: {
        message:
          "facetdb.listings_answers is in use by another transaction, and migrate does not wait for it while it holds public.listings; it tried 3 times; nothing was changed",
      },
    });
    expect([third.attempts, third.sleeps]).toEqual([3, [200, 400]]);
    expect(third.said).toEqual(tryingAgain("facetdb.listings_answers", 3));
  });

  it("tries again only at those two locks: never on another error there, never on a lock elsewhere", async () => {
    await listingsTable();
    const plan = await planned(target("side-table"));
    // Another error at the side table's lock: the database's words, one attempt.
    const other = await run(
      target("side-table"),
      plan,
      (text) => text.includes(SIDE_LOCK),
      "57014",
    );
    expect(other.result.stopped).toEqual({
      at: only(plan, (text) => text.includes(SIDE_LOCK)),
      error: SERVER_WORDS,
    });
    expect([other.attempts, other.sleeps, other.said]).toEqual([1, [], []]);
    // A lock elsewhere, which only another FacetDB command holds: the database's words, one attempt.
    const grant = (text: string) => text.startsWith("grant usage on schema");
    const elsewhere = await run(target("side-table"), plan, grant);
    expect(elsewhere.result).toEqual({
      ran: [],
      stopped: {
        at: plan.statements.findIndex((statement) => grant(statement.text)),
        error: SERVER_WORDS,
      },
      removed: [],
      notes: [],
    });
    expect([elsewhere.attempts, elsewhere.sleeps, elsewhere.said]).toEqual([1, [], []]);
  });
});
