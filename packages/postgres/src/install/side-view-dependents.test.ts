import type { EngineDeps, EngineTarget, PlanResult, QuestionSet } from "@facetdb/core";
import { FakeClock } from "@facetdb/core/testing";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createPostgresEngine } from "../engine/index.ts";
import { createPgliteWorld, type PgliteWorld, resetPgliteWorld } from "../testing/index.ts";

/**
 * A view of the customer's built on FacetDB's `<table>_with_answers`: migrate refuses only when it
 * would drop that view, which would take the customer's down with it (the same condition its script
 * drops the view under, read from the catalog as the plan is made). A migrate that leaves the view
 * as it is changes nothing the customer's view reads, and runs.
 */

const SCAM = {
  type: "noul",
  name: "is_scam",
  instructions: "Is this listing likely a scam?",
  stakes: "high",
} as const;
const VEHICLE = {
  type: "noul",
  name: "is_vehicle",
  instructions: "Is this listing a vehicle?",
  stakes: "low",
} as const;
const OLD: QuestionSet = {
  questions: [SCAM],
  read: ["title"],
  model: "jev-1.14.0",
  thresholds: {},
};
const NEW: QuestionSet = { ...OLD, questions: [SCAM, VEHICLE] };

const ADMIN = "postgres://admin@localhost/app";
const deps: EngineDeps = { clock: new FakeClock(0), allowInsecure: false, storeShared: true };
const options = { ...deps, workerPassword: "a-long-random-password" };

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

const engine = createPostgresEngine({
  connect: (url, more) => world.connect(url, more),
  pgHost: undefined,
});

function target(questionSet: QuestionSet): EngineTarget {
  return {
    project: { id: "proj_listings", name: "Listings" },
    source: "listings",
    table: "listings",
    storage: "side-table",
    onChange: "reset",
    questionSet,
  };
}

async function installed(questionSet: QuestionSet): Promise<void> {
  const planned = await engine.planInstall(target(questionSet), ADMIN, options);
  if (!planned.ok) {
    throw new Error(planned.refusal.message);
  }
  const result = await engine.run(target(questionSet), planned.plan, ADMIN, options);
  expect(result.stopped).toBeUndefined();
}

/** The customer's own view on FacetDB's, after an install of OLD. */
async function withCustomersView(): Promise<void> {
  await world.client.query(
    "create table public.listings (id serial primary key, title text, description text)",
  );
  await installed(OLD);
  await world.client.query(
    "create view public.scam_listings as select id, title from public.listings_with_answers where is_scam",
  );
}

const refusal = (planned: PlanResult) => (planned.ok ? undefined : planned.refusal.message);

describe("a view of the customer's on the answers view", () => {
  it("lets a migrate that leaves the view as it is run, the customer's view kept", async () => {
    await withCustomersView();
    const planned = await engine.planInstall(target(OLD), ADMIN, options);
    expect(refusal(planned)).toBeUndefined();
    await installed(OLD);
    expect(
      await world.client.query(
        "select to_regclass('public.scam_listings') is not null as kept, to_regclass('public.listings_with_answers') is not null as view",
      ),
    ).toEqual([{ kept: true, view: true }]);
  });

  it("refuses a migrate that would drop the view, in words that say so", async () => {
    await withCustomersView();
    expect(refusal(await engine.planInstall(target(NEW), ADMIN, options))).toBe(
      "public.listings: 1 view(s) or rule(s) of yours depend on listings_with_answers, which this migrate recreates. Drop them, run migrate, then create them again.",
    );
    // So does a column the customer added to the table: the view shows every column of it.
    await world.client.query("alter table public.listings add column price integer");
    expect(refusal(await engine.planInstall(target(OLD), ADMIN, options))).toContain(
      "which this migrate recreates",
    );
  });
});
