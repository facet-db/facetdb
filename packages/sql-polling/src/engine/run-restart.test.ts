import type {
  EngineDeps,
  EnginePlan,
  EngineTarget,
  PlanResult,
  PlanStatement,
  QuestionSet,
} from "@facetdb/core";
import { FakeClock } from "@facetdb/core/testing";
import { describe, expect, it } from "vitest";
import { RESTART_RETRIES } from "../connector/index.ts";
import type { PollingClient, PollingRow } from "../dialect/index.ts";
import { cockroachDialect } from "../index.ts";
import { purposeWords } from "../install/index.ts";
import { pollingEngine } from "./index.ts";

/**
 * A CockroachDB migrate runs a group the node restarted (SQLSTATE 40001) again, whole, in a fresh
 * transaction, after the connector's backoff (25, 50, 100 ms by the given clock), up to
 * `RESTART_RETRIES` times for each group; never a statement outside a group, never a group whose
 * commit may have happened (an ambiguous result, a connection lost); and the run tells the claim by
 * the plan's flag, not by a purpose. On a handwritten client standing in for the node: each
 * transaction's statements, its commit or rollback, and which groups committed, so a test sees that
 * no group's statements were committed twice. What the node itself does is cockroach.db.test.ts's.
 */

const URL = "cockroachdb://root@127.0.0.1:26257/app";
const PASSWORD = "Wk-planted-pw-277-RT3";
const MINE = "facetdb:proj_listings";
const OTHER = "facetdb:proj_other";

const listings: QuestionSet = {
  questions: [
    { type: "noul", name: "is_scam", instructions: "Is this listing a scam?", stakes: "high" },
  ],
  read: ["title", "description"],
  model: "jev-1.14.0",
  thresholds: {},
};

const target: EngineTarget = {
  project: { id: "proj_listings", name: "Listings" },
  source: "listings",
  table: "listings",
  storage: "inline",
  onChange: "reset",
  questionSet: listings,
  urlVariable: "LISTINGS_URL",
};

/** The node's restart, with a key in its words as CockroachDB quotes one. */
function restart(): Error {
  return Object.assign(
    new Error(
      'restart transaction: TransactionRetryWithProtoRefreshError: WriteTooOldError: write for key /Table/104/1/"r1"/0 too old',
    ),
    { code: "40001" },
  );
}

/** The run's words for a statement the node restarted past the retries, the key cut. */
const RESTART_WORDS =
  "restart transaction: TransactionRetryWithProtoRefreshError: WriteTooOldError: write for key /Table/104/1/[…]/0 too old";

/** How one attempt of a group fails: at its statement, or at its commit. */
type Failure = { readonly at: "statement" | "commit"; readonly error: Error };

type NodeOptions = {
  /** The project mark on facetdb_state_hash when the run starts; absent, the column is not there. */
  readonly owner?: string;
  /** Whether the worker login exists. */
  readonly login?: boolean;
  /** How the `attempt`-th try (from 0) of the group sent as `text` fails; undefined, it commits. */
  readonly fail?: (text: string, attempt: number) => Failure | undefined;
  /** The error a statement sent outside any transaction fails with; undefined, it runs. */
  readonly failQuery?: (text: string) => Error | undefined;
  /** The mark the claim's commit leaves: another project's when it overwrote this one's at once. */
  readonly claimedBy?: string;
};

/**
 * A CockroachDB node as `run` sees it: the catalog of the listings table, the worker login, and
 * transactions that commit or roll back whole. `sent` is every statement and every transaction's
 * end in order (`[n] …` inside the n-th transaction), `committed` every statement a commit kept.
 */
function node(options: NodeOptions = {}) {
  let owner = options.owner;
  let transactions = 0;
  const sent: string[] = [];
  const committed: string[] = [];
  const tries = new Map<string, number>();

  const catalog = (text: string): readonly PollingRow[] => {
    if (text.includes(" as present")) {
      return [{ present: true }];
    }
    if (text.includes("format_type")) {
      const app = ["id", "title", "description", "updated_at"].map((name) => ({
        name,
        type: name === "updated_at" ? "timestamp with time zone" : "text",
        comment: null,
        time: name === "updated_at",
        nullable: name === "title" || name === "description",
        readable: true,
      }));
      return owner === undefined
        ? app
        : [
            ...app,
            {
              name: "facetdb_state_hash",
              type: "text",
              comment: owner,
              time: false,
              nullable: true,
              readable: true,
            },
          ];
    }
    if (text.includes("indisprimary")) {
      return [{ name: "id" }];
    }
    if (text.includes("pg_roles")) {
      return options.login === true ? [{ one: 1 }] : [];
    }
    return [];
  };

  const client: PollingClient = {
    query: (text) => {
      sent.push(text);
      const error = options.failQuery?.(text);
      return error === undefined ? Promise.resolve(catalog(text)) : Promise.reject(error);
    },
    async transaction(work) {
      transactions += 1;
      const id = transactions;
      const texts: string[] = [];
      let failure: Failure | undefined;
      try {
        const result = await work((text) => {
          texts.push(text);
          sent.push(`[${id}] ${text}`);
          const attempt = tries.get(text) ?? 0;
          tries.set(text, attempt + 1);
          failure = options.fail?.(text, attempt);
          return failure?.at === "statement" ? Promise.reject(failure.error) : Promise.resolve([]);
        });
        if (failure?.at === "commit") {
          throw failure.error;
        }
        sent.push(`[${id}] commit`);
        committed.push(...texts);
        if (texts.some((text) => text.includes(`add column "facetdb_state_hash"`))) {
          owner = options.claimedBy ?? MINE;
        }
        return result;
      } catch (error) {
        sent.push(`[${id}] rollback`);
        throw error;
      }
    },
    close: () => Promise.resolve(),
  };
  return { client, sent, committed };
}

const engineOn = (client: PollingClient) =>
  pollingEngine(cockroachDialect, () => client, { cursors: undefined });

function planned(result: PlanResult): EnginePlan {
  if (!result.ok) {
    throw new Error(`refused: ${result.refusal.code}: ${result.refusal.message}`);
  }
  return result.plan;
}

/** The install plan of a fresh table with the worker login missing: the claim, five groups, the login, the grants. */
async function freshPlan(): Promise<EnginePlan> {
  return planned(
    await engineOn(node().client).planInstall(target, URL, {
      clock: new FakeClock(),
      allowInsecure: false,
      storeShared: false,
      workerPassword: PASSWORD,
    }),
  );
}

/** What `run` sends for a group of the plan, in the client's own transaction. */
function innerOf(statement: PlanStatement | undefined): string {
  const inner = cockroachDialect.atomic?.inner(statement?.text ?? "");
  if (inner === undefined) {
    throw new Error("not a group");
  }
  return inner;
}

/** The plan's groups, as `run` sends them, in plan order. */
function groupsOf(plan: EnginePlan): readonly string[] {
  return plan.statements
    .filter((statement) => cockroachDialect.atomic?.inner(statement.text) !== undefined)
    .map(innerOf);
}

/** How each transaction that sent `inner` ended, in order. */
function endings(sent: readonly string[], inner: string): readonly string[] {
  const ids = sent.flatMap((line) => {
    const match = /^\[(\d+)\] ([\s\S]*)$/.exec(line);
    return match?.[2] === inner ? [match[1]] : [];
  });
  return ids.map((id) => {
    const end = sent.find((line) => line === `[${id}] commit` || line === `[${id}] rollback`);
    return end?.slice(end.indexOf(" ") + 1) ?? "open";
  });
}

/** The run's own reads of the table's mark, by the place of each one's first statement in `sent`. */
function markReads(sent: readonly string[]): readonly number[] {
  return sent.flatMap((line, index) => (line.includes(" as present") ? [index] : []));
}

function runOptions(clock: FakeClock): EngineDeps & { readonly workerPassword: string } {
  return { clock, allowInsecure: false, storeShared: false, workerPassword: PASSWORD };
}

describe("a group the node restarts runs again", () => {
  it("runs a group restarted at a statement again, whole, in a fresh transaction after 25 ms, and the run goes on", async () => {
    const plan = await freshPlan();
    const at = plan.statements.findIndex((statement) =>
      statement.text.includes(`"is_scam" boolean`),
    );
    const inner = innerOf(plan.statements[at]);
    const world = node({
      fail: (text, attempt) =>
        text === inner && attempt === 0 ? { at: "statement", error: restart() } : undefined,
    });
    const clock = new FakeClock();
    const ran = await engineOn(world.client).run(target, plan, URL, runOptions(clock));
    expect(ran.stopped).toBeUndefined();
    expect(ran.ran).toEqual(plan.statements);
    expect(clock.sleeps).toEqual([25]);
    expect(endings(world.sent, inner)).toEqual(["rollback", "commit"]);
    // Every group committed once, in plan order: the restarted one too.
    expect(world.committed).toEqual(groupsOf(plan));
    // The group is sent as the plan prints it: its setting first, every statement of it again.
    expect(inner.startsWith("set local autocommit_before_ddl = off;\n")).toBe(true);
  });

  it("runs a group the node restarts at its commit again the same way: that commit kept nothing", async () => {
    const plan = await freshPlan();
    const inner = innerOf(
      plan.statements.find((statement) => statement.text.includes(`"facetdb_status" text`)),
    );
    const world = node({
      fail: (text, attempt) =>
        text === inner && attempt === 0 ? { at: "commit", error: restart() } : undefined,
    });
    const clock = new FakeClock();
    const ran = await engineOn(world.client).run(target, plan, URL, runOptions(clock));
    expect(ran.stopped).toBeUndefined();
    expect(clock.sleeps).toEqual([25]);
    expect(endings(world.sent, inner)).toEqual(["rollback", "commit"]);
    expect(world.committed).toEqual(groupsOf(plan));
  });

  it(`stops at the group past ${RESTART_RETRIES} retries, after 25, 50 and 100 ms, naming its purpose with the node's words cut, and runs nothing after it`, async () => {
    const plan = await freshPlan();
    const at = plan.statements.findIndex((statement) =>
      statement.text.includes(`"is_scam_probability" double precision`),
    );
    const inner = innerOf(plan.statements[at]);
    const world = node({
      fail: (text) => (text === inner ? { at: "statement", error: restart() } : undefined),
    });
    const clock = new FakeClock();
    const ran = await engineOn(world.client).run(target, plan, URL, runOptions(clock));
    expect(ran.stopped).toEqual({
      at,
      error: `the statement that changes FacetDB's columns failed: ${RESTART_WORDS}`,
    });
    expect(clock.sleeps).toEqual([25, 50, 100]);
    expect(endings(world.sent, inner)).toEqual(["rollback", "rollback", "rollback", "rollback"]);
    // What ran before it stays (the plan is not one transaction), each group once; nothing after.
    expect(ran.ran).toEqual(plan.statements.slice(0, at));
    expect(world.committed).toEqual(
      groupsOf({ ...plan, statements: plan.statements.slice(0, at) }),
    );
    expect(world.sent.some((text) => text.startsWith("create user"))).toBe(false);
    expect(JSON.stringify(ran)).not.toContain(PASSWORD);
    expect(JSON.stringify(ran)).not.toContain('"r1"');
  });

  it("counts the retries per group: every group restarted twice, the install completes, each group committed once", async () => {
    const plan = await freshPlan();
    const groups = groupsOf(plan);
    // The claim, then one group for each of the five other columns.
    expect(groups).toHaveLength(6);
    const world = node({
      fail: (_text, attempt) =>
        attempt < 2 ? { at: attempt === 0 ? "statement" : "commit", error: restart() } : undefined,
    });
    const clock = new FakeClock();
    const ran = await engineOn(world.client).run(target, plan, URL, runOptions(clock));
    expect(ran.stopped).toBeUndefined();
    expect(clock.sleeps).toEqual(groups.flatMap(() => [25, 50]));
    expect(world.committed).toEqual(groups);
    for (const inner of groups) {
      expect(endings(world.sent, inner)).toEqual(["rollback", "rollback", "commit"]);
    }
  });

  it("never runs again a group whose commit may have happened: an ambiguous result, a connection lost", async () => {
    const plan = await freshPlan();
    const at = plan.statements.findIndex((statement) =>
      statement.text.includes(`"is_scam" boolean`),
    );
    const inner = innerOf(plan.statements[at]);
    const ambiguous = Object.assign(
      new Error("result is ambiguous (error=failed to send RPC: sending to all replicas failed)"),
      { code: "40003" },
    );
    const lost = Object.assign(new Error("write CONNECTION_CLOSED 127.0.0.1:26257"), {
      code: "CONNECTION_CLOSED",
    });
    for (const [error, words] of [
      [ambiguous, "result is ambiguous […]"],
      [lost, "write CONNECTION_CLOSED 127.0.0.1:26257"],
    ] as const) {
      const world = node({
        fail: (text) => (text === inner ? { at: "commit", error } : undefined),
      });
      const clock = new FakeClock();
      const ran = await engineOn(world.client).run(target, plan, URL, runOptions(clock));
      expect(ran.stopped).toEqual({ at, error: `${purposeWords("columns")} failed: ${words}` });
      expect(clock.sleeps).toEqual([]);
      expect(endings(world.sent, inner)).toEqual(["rollback"]);
    }
  });

  it("never runs again a statement outside a group the node restarts: the login's password statement, after its one re-check, and a grant", async () => {
    const plan = await freshPlan();
    const secretAt = plan.statements.findIndex((statement) => statement.secret === true);
    const grantAt = plan.statements.findIndex((statement) => statement.purpose === "grants");
    for (const [at, starts, purpose] of [
      [secretAt, "create user", "login"],
      [grantAt, "grant usage", "grants"],
    ] as const) {
      const world = node({
        failQuery: (text) => (text.startsWith(starts) ? restart() : undefined),
      });
      const clock = new FakeClock();
      const ran = await engineOn(world.client).run(target, plan, URL, runOptions(clock));
      expect(ran.stopped).toEqual({
        at,
        error: `${purposeWords(purpose)} failed: ${RESTART_WORDS}`,
      });
      expect(clock.sleeps).toEqual([]);
      expect(world.sent.filter((text) => text.startsWith(starts))).toHaveLength(1);
      // The login was read once, just before its statement, and its password sent once at most.
      expect(world.sent.filter((text) => text.includes("pg_roles"))).toHaveLength(1);
      expect(world.sent.filter((text) => text.startsWith("create user"))).toHaveLength(1);
      expect(JSON.stringify(ran)).not.toContain(PASSWORD);
    }
  });
});

describe("the claim is the statement the plan flags", () => {
  it("flags the install's first statement on CockroachDB, and the run reads the mark right after it", async () => {
    const plan = await freshPlan();
    expect(plan.statements.flatMap((statement, index) => (statement.claim ? [index] : []))).toEqual(
      [0],
    );
    const world = node();
    const ran = await engineOn(world.client).run(target, plan, URL, runOptions(new FakeClock()));
    expect(ran.stopped).toBeUndefined();
    // Once before anything, once right after the claim committed, and never again.
    const reads = markReads(world.sent);
    expect(reads).toHaveLength(2);
    expect(reads[0]).toBeLessThan(world.sent.indexOf(`[1] ${innerOf(plan.statements[0])}`));
    expect(reads[1]).toBe(world.sent.indexOf("[1] commit") + 1);
  });

  it("reads the mark after the retried claim, not after the restarted attempt, and stops when another project's is there", async () => {
    const plan = await freshPlan();
    const inner = innerOf(plan.statements[0]);
    const world = node({
      fail: (text, attempt) =>
        text === inner && attempt === 0 ? { at: "commit", error: restart() } : undefined,
      claimedBy: OTHER,
    });
    const clock = new FakeClock();
    const ran = await engineOn(world.client).run(target, plan, URL, runOptions(clock));
    expect(ran.stopped).toEqual({
      at: 0,
      refusal: {
        code: "another-project",
        message:
          "public.listings already carries FacetDB columns from another project (proj_other); one table belongs to one project. Uninstall there first, or point this project at another table.",
        fix: "change the table or the config as the message says, then run the command again; nothing was changed",
      },
    });
    expect(clock.sleeps).toEqual([25]);
    expect(endings(world.sent, inner)).toEqual(["rollback", "commit"]);
    // The read after the claim follows the retried attempt's commit; no other group was sent.
    const reads = markReads(world.sent);
    expect(reads).toHaveLength(2);
    expect(world.sent[(reads[1] ?? 0) - 1]).toBe("[2] commit");
    expect(world.committed).toEqual([inner]);
  });

  it("reads the mark after a claim that failed past the retries, and stops at it in the mark's words when no other project's is there", async () => {
    const plan = await freshPlan();
    const inner = innerOf(plan.statements[0]);
    const world = node({
      fail: (text) => (text === inner ? { at: "statement", error: restart() } : undefined),
    });
    const clock = new FakeClock();
    const ran = await engineOn(world.client).run(target, plan, URL, runOptions(clock));
    expect(ran.stopped).toEqual({
      at: 0,
      error: `the statement that changes the table's project mark failed: ${RESTART_WORDS}`,
    });
    expect(clock.sleeps).toEqual([25, 50, 100]);
    const reads = markReads(world.sent);
    expect(reads).toHaveLength(2);
    expect(world.sent[(reads[1] ?? 0) - 1]).toBe("[4] rollback");
    expect(world.committed).toEqual([]);
  });

  it("reads no mark after a marker statement the plan does not flag, and after one it flags, whatever its purpose", async () => {
    const mark: PlanStatement = {
      database: "source",
      purpose: "marker",
      text: `comment on column "public"."listings"."facetdb_state_hash" is 'facetdb:proj_listings'`,
    };
    const unflagged = node({ owner: MINE, login: true });
    const plain = await engineOn(unflagged.client).run(
      target,
      { statements: [mark], transactional: false, removes: [], keeps: [], notes: [] },
      URL,
      runOptions(new FakeClock()),
    );
    expect(plain.stopped).toBeUndefined();
    // Only the run's own read before anything.
    expect(markReads(unflagged.sent)).toHaveLength(1);

    const flagged = node({ owner: MINE, login: true });
    const claimed = await engineOn(flagged.client).run(
      target,
      {
        statements: [{ ...mark, purpose: "columns", claim: true }],
        transactional: false,
        removes: [],
        keeps: [],
        notes: [],
      },
      URL,
      runOptions(new FakeClock()),
    );
    expect(claimed.stopped).toBeUndefined();
    expect(markReads(flagged.sent)).toHaveLength(2);
  });
});
