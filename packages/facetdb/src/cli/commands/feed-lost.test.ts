import {
  type ActiveAlert,
  type BackfillProgress,
  type BoundChannel,
  createAlerts,
  lostPassProgress,
  lostRun,
} from "@facetdb/core";
import { FakeAlertStore, FakeChannel, FakeClock } from "@facetdb/core/testing";
import { describe, expect, it } from "vitest";
import { createFeedLostRaiser } from "./feed-lost.ts";

/**
 * The worker's side of Change feed lost. The `feedLost` a table source's connector is opened with
 * raises the alert and never rejects: a store that is down is one printed line, its driver's words
 * hidden, and the connector's watch goes on. At a loop's open the source's `lost:` row is read and
 * the alert made to agree with it: a row with no open alert raises it (a worker that stopped
 * between saving the row and raising), none resolves an open one.
 */

const NOW = Date.parse("2026-11-19T10:00:00Z");
const SECRET = "hunter2";
const LOSS = { source: "listings", at: NOW - 60_000, queued: 2, left: 5 };

/** The alert store as a store that is down answers: every read of an active alert fails. */
class DownStore extends FakeAlertStore {
  override getActive(_key: string): Promise<ActiveAlert | undefined> {
    return Promise.reject(
      new Error(`connect ECONNREFUSED postgres://facetdb:${SECRET}@db.internal/store`),
    );
  }
}

function rig(options: { readonly down?: boolean } = {}) {
  const clock = new FakeClock(NOW);
  const store = options.down === true ? new DownStore(clock) : new FakeAlertStore(clock);
  const channel = new FakeChannel<null>();
  const channels: BoundChannel[] = [
    { name: "slack:#ops", deliver: (message) => channel.deliver(message, null) },
  ];
  const rows = new Map<string, BackfillProgress>();
  const printed: string[] = [];
  const raiser = createFeedLostRaiser({
    alerts: createAlerts({ store, clock, channels }),
    cursors: { load: (run) => Promise.resolve(rows.get(run)) },
    project: "market",
    link: () => "https://studio.example.com/sources",
    hide: (text) => text.replaceAll(SECRET, "[hidden]"),
    print: (line) => printed.push(line),
  });
  const texts = () => channel.delivered.map((delivery) => delivery.message.text);
  return { raiser, rows, printed, texts, store };
}

describe("the worker's Change feed lost", () => {
  it("raises the alert from the connector's figures", async () => {
    const { raiser, texts } = rig();
    await raiser.told("listings")(LOSS);
    expect(texts()).toEqual([
      "The change feed of listings could not resume where it stopped. Project market, source listings, all questions. FacetDB: Read every record once. 2 answered records had changed and are queued. 5 records were never answered. To ask them, run facetdb backfill --source listings.",
    ]);
  });

  it("never rejects when the store is down: one line, the driver's words hidden", async () => {
    const { raiser, printed, texts } = rig({ down: true });
    await expect(raiser.told("listings")(LOSS)).resolves.toBeUndefined();
    expect(texts()).toEqual([]);
    expect(printed).toEqual([
      "listings: the Change feed lost alert could not be saved: connect ECONNREFUSED postgres://facetdb:[hidden]@db.internal/store",
    ]);
  });

  it("at a loop's open raises it from the row when no alert is open, and only once", async () => {
    const { raiser, rows, texts } = rig();
    rows.set(lostRun("market", "listings"), lostPassProgress(LOSS));
    raiser.opened("listings");
    await raiser.settled();
    expect(texts()).toHaveLength(1);
    expect(texts()[0]).toContain("5 records were never answered.");
    // Another open (a reload, a restart right after): the alert is open, nothing is sent.
    raiser.opened("listings");
    await raiser.settled();
    expect(texts()).toHaveLength(1);
  });

  it("at a loop's open with no row resolves an open alert", async () => {
    const { raiser, texts, store } = rig();
    await raiser.told("listings")(LOSS);
    raiser.opened("listings");
    await raiser.settled();
    expect(texts()).toHaveLength(2);
    expect(texts()[1]).toBe(
      "Every record the lost change feed of listings left is now queued or answered. Project market, source listings, all questions.",
    );
    expect(store.active.size).toBe(0);
  });

  it("raises nothing for a pass, or a row, that left no record unasked", async () => {
    const { raiser, rows, texts } = rig();
    await raiser.told("listings")({ ...LOSS, left: 0 });
    rows.set(lostRun("market", "listings"), lostPassProgress({ ...LOSS, left: 0 }));
    raiser.opened("listings");
    await raiser.settled();
    expect(texts()).toEqual([]);
  });

  it("says once, and stops nothing, when the row cannot be read", async () => {
    const { raiser, rows, printed, texts } = rig();
    rows.set(lostRun("market", "listings"), { cursor: "not a pass", done: true });
    raiser.opened("listings");
    await raiser.settled();
    expect(texts()).toEqual([]);
    expect(printed).toHaveLength(1);
    expect(printed[0]).toMatch(
      /^listings: the Change feed lost alert could not be checked: the store's cursor lost:market:listings holds/,
    );
  });
});
