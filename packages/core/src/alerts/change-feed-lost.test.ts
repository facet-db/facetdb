import {
  FakeAlertStore,
  FakeChannel,
  FakeClock,
  FakeConnector,
  FakeDatabase,
  FakeDecisionLog,
  FakeReviewQueue,
  freshHeldModel,
} from "@facetdb/core/testing";
import { describe, expect, it } from "vitest";
import {
  type BackfillProgress,
  type BackfillWorker,
  backfillRun,
  type CursorStore,
  createBackfill,
  type LostFeedRows,
  lostPassProgress,
  lostRun,
  readSavedPlace,
  savedPlaceText,
} from "../backfill/index.ts";
import type { FeedLoss, ProviderRequest, ProviderResponse, RecordKey } from "../contracts/index.ts";
import type { QuestionSet } from "../questions/index.ts";
import { reviewsOf } from "../review/index.ts";
import type { SpendingGate } from "../spending/index.ts";
import { type ActiveAlert, type AlertRecord, type BoundChannel, createAlerts } from "./alerts.ts";
import { changeFeedLostKey, changeFeedLostWords } from "./change-feed-lost.ts";
import {
  ALERT_KINDS,
  ALERT_SEVERITY,
  ALERT_TITLES,
  ALERT_WINDOW_MS,
  HELD_AFTER_RESOLVE_KINDS,
  RESOLVABLE_ALERT_KINDS,
} from "./events.ts";

/**
 * Change feed lost, a warning raised when a source's change feed could not resume and the pass that
 * followed ended (`AlertSignals.feedLost`), or at a loop's open from the pass's `lost:` row when no
 * alert of the source is open (`feedChecked`), and resolved only by a whole-set backfill of the
 * source that ran from the top to its end and removed the row it read at its start, unchanged.
 * Through the alerts' fakes and core's backfill engine over the fake connector.
 */

const MINUTE = 60_000;
const NOW = Date.parse("2026-11-19T10:00:00Z");
const PROJECT = "market";
const LINK = "https://studio.example.com/sources";
const PLACE = "Project market, source listings, all questions.";
const RESOLVED = "Every record the lost change feed of listings left is now queued or answered.";

const loss = (queued: number, left: number, source = "listings"): FeedLoss => ({
  source,
  at: NOW - 5 * MINUTE,
  queued,
  left,
});

function setup() {
  const clock = new FakeClock(NOW);
  const store = new FakeAlertStore(clock);
  const channel = new FakeChannel<null>();
  const channels: BoundChannel[] = [
    { name: "slack:#ops", deliver: (message) => channel.deliver(message, null) },
  ];
  const sent = () =>
    channel.delivered.map((delivery) => `${delivery.message.severity}: ${delivery.message.text}`);
  const open = () => createAlerts({ store, clock, channels });
  const alerts = open();
  const signals = (source = "listings") => alerts.signals({ project: PROJECT, source, link: LINK });
  return { clock, store, channel, sent, open, alerts, signals };
}

const KEY = changeFeedLostKey({ project: PROJECT, source: "listings" });

/** A store that refuses to record a Backfill finished line, and every other line as usual. */
class FinishedRefused extends FakeAlertStore {
  /** Set, a read of the Change feed lost alert fails as well: the store is gone by then. */
  readsFail = false;
  override getActive(key: string): Promise<ActiveAlert | undefined> {
    return this.readsFail && key === KEY
      ? Promise.reject(new Error("the store is gone"))
      : super.getActive(key);
  }
  override append(record: AlertRecord): Promise<string> {
    return record.event.kind === "backfill_finished"
      ? Promise.reject(new Error("the store refused the line"))
      : super.append(record);
  }
}

describe("the Change feed lost kind", () => {
  it("comes after Source stopped, a warning titled Change feed lost, resolvable, not held after its resolve", () => {
    expect(ALERT_KINDS.indexOf("change_feed_lost")).toBeGreaterThan(
      ALERT_KINDS.indexOf("source_stopped"),
    );
    expect(ALERT_SEVERITY.change_feed_lost).toBe("warning");
    expect(ALERT_TITLES.change_feed_lost).toBe("Change feed lost");
    expect(RESOLVABLE_ALERT_KINDS).toContain("change_feed_lost");
    expect(HELD_AFTER_RESOLVE_KINDS).not.toContain("change_feed_lost");
  });

  it("says what happened, what FacetDB did and the fix, true for none, one and many queued, one and many left", () => {
    const what = "The change feed of listings could not resume where it stopped.";
    const fix = "facetdb backfill --source listings";
    expect(changeFeedLostWords(loss(3, 12))).toEqual({
      what,
      did: `Read every record once. 3 answered records had changed and are queued. 12 records were never answered. To ask them, run ${fix}.`,
    });
    expect(changeFeedLostWords(loss(1, 1)).did).toBe(
      `Read every record once. 1 answered record had changed and is queued. 1 record was never answered. To ask it, run ${fix}.`,
    );
    expect(changeFeedLostWords(loss(0, 3)).did).toBe(
      `Read every record once. No answered record had changed. 3 records were never answered. To ask them, run ${fix}.`,
    );
    expect(changeFeedLostWords(loss(12_345, 2)).did).toBe(
      `Read every record once. 12,345 answered records had changed and are queued. 2 records were never answered. To ask them, run ${fix}.`,
    );
  });

  it("names the source exactly as the config does, in a command that runs as printed", () => {
    // A source's name is the config's identifier, [a-z][a-z0-9_]*: nothing a shell reads apart.
    const { what, did } = changeFeedLostWords(loss(0, 2, "orders_eu2"));
    expect(what).toBe("The change feed of orders_eu2 could not resume where it stopped.");
    expect(did).toMatch(/run facetdb backfill --source orders_eu2\.$/);
  });
});

describe("one Change feed lost alert per source and loss", () => {
  it("is raised once with its figures and fix, and a second loss within 30 minutes is the same event @timing", async () => {
    const { clock, store, sent, signals, channel } = setup();

    await signals().feedLost(loss(3, 12));
    expect(sent()).toEqual([
      `warning: The change feed of listings could not resume where it stopped. ${PLACE} FacetDB: Read every record once. 3 answered records had changed and are queued. 12 records were never answered. To ask them, run facetdb backfill --source listings.`,
    ]);
    expect(channel.delivered[0]?.message.link).toBe(LINK);
    expect(store.active.get(KEY)?.event).toMatchObject({
      kind: "change_feed_lost",
      project: PROJECT,
      source: "listings",
      question: null,
    });

    clock.advance(10 * MINUTE);
    await signals().feedLost(loss(1, 2));
    expect(sent()).toHaveLength(1);
    expect(store.history.filter((line) => line.phase === "raised")).toHaveLength(1);

    // A loss more than 30 minutes after the last message is said again, with its own figures.
    clock.advance(ALERT_WINDOW_MS - 10 * MINUTE);
    await signals().feedLost(loss(0, 1));
    expect(sent()).toHaveLength(2);
    expect(sent()[1]).toContain("1 record was never answered.");
  });

  it("two sources losing their feeds are two events", async () => {
    const { sent, signals, store } = setup();
    await signals("listings").feedLost(loss(1, 1, "listings"));
    await signals("orders").feedLost(loss(1, 1, "orders"));
    expect(sent()).toHaveLength(2);
    expect(
      store.active.get(changeFeedLostKey({ project: PROJECT, source: "orders" })),
    ).toBeDefined();
    expect(store.active.get(KEY)).toBeDefined();
  });

  it("a worker that stopped between saving the row and raising raises it from the row at its next open; one that restarts after sends nothing again @timing", async () => {
    const { sent, open, store, clock } = setup();
    const row: FeedLoss = loss(2, 5);

    // The pass saved its row and the process died before `feedLost`: no alert yet.
    const restarted = open();
    await restarted.signals({ project: PROJECT, source: "listings", link: LINK }).feedChecked(row);
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toContain("5 records were never answered.");

    // Restarted again at once, and again hours later: the alert is open, nothing is sent.
    const again = open();
    await again.signals({ project: PROJECT, source: "listings", link: LINK }).feedChecked(row);
    clock.advance(5 * 60 * MINUTE);
    const later = open();
    await later.signals({ project: PROJECT, source: "listings", link: LINK }).feedChecked(row);
    expect(sent()).toHaveLength(1);
    expect(store.history.filter((line) => line.phase === "raised")).toHaveLength(1);
  });

  it("the pass's own raise and the open's check together send one message", async () => {
    const { sent, signals } = setup();
    await signals().feedLost(loss(2, 5));
    await signals().feedChecked(loss(2, 5));
    expect(sent()).toHaveLength(1);
  });

  it("a loop's open with no row resolves an open alert, and with none open does nothing", async () => {
    const { sent, signals, store } = setup();
    await signals().feedChecked(null);
    expect(sent()).toEqual([]);

    await signals().feedLost(loss(2, 5));
    // A backfill removed the row and stopped before resolving: the next open resolves it.
    await signals().feedChecked(null);
    expect(sent()).toHaveLength(2);
    expect(sent()[1]).toBe(`information: ${RESOLVED} ${PLACE}`);
    expect(store.active.get(KEY)).toBeUndefined();
  });

  it("a pass that left nothing raises nothing, and resolves the alert an earlier loss left open", async () => {
    const { sent, signals, store } = setup();
    await signals().feedLost(loss(3, 0));
    expect(sent()).toEqual([]);
    expect(store.history).toEqual([]);

    await signals().feedLost(loss(3, 12));
    expect(sent()).toHaveLength(1);
    // A later pass read every record and left none: what the earlier one left is queued or answered.
    await signals().feedLost(loss(1, 0));
    expect(sent()).toHaveLength(2);
    expect(sent()[1]).toBe(`information: ${RESOLVED} ${PLACE}`);
    expect(store.active.get(KEY)).toBeUndefined();
  });

  it("a loop's open reads a row whose pass left nothing as no row: it raises nothing, and resolves an open alert", async () => {
    const { sent, signals, store } = setup();
    await signals().feedChecked(loss(4, 0));
    expect(sent()).toEqual([]);

    await signals().feedLost(loss(2, 5));
    await signals().feedChecked(loss(4, 0));
    expect(sent()).toHaveLength(2);
    expect(sent()[1]).toBe(`information: ${RESOLVED} ${PLACE}`);
    expect(store.active.get(KEY)).toBeUndefined();
  });
});

const SET: QuestionSet = {
  questions: [
    { type: "noul", name: "scam", instructions: "A scam?", stakes: "low" },
    { type: "noul", name: "spam", instructions: "Spam?", stakes: "low" },
  ],
  read: ["body"],
  model: "jev-1.14.0",
  thresholds: {},
};

const UNLIMITED: SpendingGate = {
  allowsWork: () => Promise.resolve(true),
  admit: () => Promise.resolve("unlimited"),
  settle: () => Promise.resolve(),
  record: () => Promise.resolve(),
  finish: () => Promise.resolve(),
};

/** The store's cursors in memory, with the removal of a row only while it is as expected. */
class Cursors implements CursorStore, LostFeedRows {
  readonly rows = new Map<string, BackfillProgress>();
  /** Called after each load: a test saves a new pass's row while a run goes. */
  afterLoad: (run: string) => void = () => undefined;
  readonly dropped: string[] = [];

  load(run: string): Promise<BackfillProgress | undefined> {
    const row = this.rows.get(run);
    this.afterLoad(run);
    return Promise.resolve(row);
  }

  save(run: string, progress: BackfillProgress): Promise<void> {
    this.rows.set(run, progress);
    return Promise.resolve();
  }

  dropIf(run: string, expected: BackfillProgress): Promise<boolean> {
    const row = this.rows.get(run);
    if (row === undefined || row.cursor !== expected.cursor || row.done !== expected.done) {
      return Promise.resolve(false);
    }
    this.rows.delete(run);
    this.dropped.push(run);
    return Promise.resolve(true);
  }
}

/**
 * A whole-set run never asks the model, and an added-question run over records never answered
 * defers every one of them to the worker.
 */
class NeverAsked implements BackfillWorker {
  ask(_request: ProviderRequest): Promise<ProviderResponse> {
    return Promise.reject(new Error("the backfill asked the model"));
  }
}

/** A connector whose `enqueue` fails from the `failFrom`th call on; a test may mend it. */
class FailsToQueue extends FakeConnector {
  calls = 0;
  failFrom: number;
  constructor(db: FakeDatabase, failFrom: number) {
    super(db);
    this.failFrom = failFrom;
  }
  override async enqueue(keys: readonly RecordKey[]): Promise<readonly RecordKey[]> {
    this.calls += 1;
    if (this.calls >= this.failFrom) {
      throw new Error("the queue refused the chunk");
    }
    return super.enqueue(keys);
  }
}

const ROW = lostPassProgress({ at: NOW - 5 * MINUTE, queued: 2, left: 5 });
const LOST = lostRun(PROJECT, "listings");
const ALL_V1 = backfillRun(PROJECT, "listings", 1, undefined);

async function world(options: { readonly failFrom?: number } = {}) {
  // 6 records, pages of 2.
  const db = new FakeDatabase({ fields: ["body"], pageSize: 2 });
  for (let n = 1; n <= 6; n += 1) {
    db.edit(`k${n}`, { body: `row-${n}` });
  }
  const connector =
    options.failFrom === undefined ? new FakeConnector(db) : new FailsToQueue(db, options.failFrom);
  await connector.install();
  const rig = setup();
  const cursors = new Cursors();
  cursors.rows.set(LOST, ROW);
  await rig.signals().feedLost(loss(2, 5));
  const backfill = (source = "listings", door: "store" | "none" = "store") => {
    const lostFeed: LostFeedRows | undefined = door === "store" ? cursors : undefined;
    return createBackfill({
      project: PROJECT,
      source,
      connector,
      worker: new NeverAsked(),
      clock: rig.clock,
      cursorStore: cursors,
      ...(lostFeed === undefined ? {} : { lostFeed }),
      log: new FakeDecisionLog(),
      reviews: reviewsOf(new FakeReviewQueue(), source),
      questionSet: SET,
      version: 1,
      heldModel: freshHeldModel(),
      spending: UNLIMITED,
      alerts: rig.alerts.signals({ project: PROJECT, source, link: LINK }),
    });
  };
  const isOpen = () => rig.store.active.get(KEY) !== undefined;
  /** Runs one whole set to its first page's end, then stops it: a place is saved there. */
  const stoppedAfterOnePage = async () => {
    const halt = new AbortController();
    const report = await backfill().run({
      onEstimate: yes,
      signal: halt.signal,
      onPage: () => halt.abort(),
    });
    expect(report.status).toBe("aborted");
  };
  return { ...rig, db, connector, cursors, backfill, isOpen, stoppedAfterOnePage };
}

const yes = () => true;

describe("resolved only by a whole-set backfill's finish", () => {
  it("a whole-set run from the top that finishes removes the row it read and resolves the alert", async () => {
    const { backfill, cursors, isOpen, sent } = await world();
    const report = await backfill().run({ onEstimate: yes });
    expect(report.status).toBe("completed");
    expect(cursors.rows.has(LOST)).toBe(false);
    expect(cursors.dropped).toEqual([LOST]);
    expect(isOpen()).toBe(false);
    expect(sent().at(-1)).toBe(`information: ${RESOLVED} ${PLACE}`);
  });

  it("an added-question run (--question) leaves the row and the alert", async () => {
    const { backfill, cursors, isOpen } = await world();
    const report = await backfill().run({ onEstimate: yes, onlyQuestions: ["spam"] });
    expect(report.status).toBe("completed");
    expect(cursors.rows.get(LOST)).toEqual(ROW);
    expect(isOpen()).toBe(true);
  });

  it("a declined estimate (as a dry run's) leaves the row and the alert", async () => {
    const { backfill, cursors, isOpen } = await world();
    const report = await backfill().run({ onEstimate: () => false });
    expect(report.status).toBe("declined");
    expect(cursors.rows.get(LOST)).toEqual(ROW);
    expect(isOpen()).toBe(true);
  });

  it("a run that stops on a failed page leaves the row and the alert", async () => {
    const { backfill, cursors, isOpen } = await world({ failFrom: 2 });
    const report = await backfill().run({ onEstimate: yes });
    expect(report.status).toBe("stopped");
    expect(cursors.rows.get(LOST)).toEqual(ROW);
    expect(isOpen()).toBe(true);
  });

  it("a place saved before the loss is set aside: the next run starts from the top, says so, queues the newest records and resolves it", async () => {
    const { backfill, cursors, isOpen, db, stoppedAfterOnePage } = await world();
    // A run stopped before the feed was lost: its place names no row.
    cursors.rows.delete(LOST);
    await stoppedAfterOnePage();
    expect(cursors.rows.get(ALL_V1)).toEqual({ cursor: "5", done: false });
    cursors.rows.set(LOST, ROW);

    // Inserted while the feed was down: newest first, above the saved place.
    db.edit("k7", { body: "row-7" });
    db.edit("k8", { body: "row-8" });
    let fromTop = 0;
    const second = await backfill().run({ onEstimate: yes, onFromTop: () => (fromTop += 1) });

    expect(second.status).toBe("completed");
    expect(fromTop).toBe(1);
    expect(second.enqueued.slice(0, 2)).toEqual(["k8", "k7"]);
    expect(cursors.rows.has(LOST)).toBe(false);
    expect(isOpen()).toBe(false);
  });

  it("a from-the-top run stopped midway resumes under the same row: the pages it read are not read again, and its end removes the row and resolves the alert", async () => {
    const { backfill, cursors, isOpen, stoppedAfterOnePage } = await world();
    await stoppedAfterOnePage();
    // The place keeps the row it was saved under.
    const place = cursors.rows.get(ALL_V1);
    expect(place?.done).toBe(false);
    expect(readSavedPlace(place?.cursor ?? "")).toEqual({ cursor: "5", under: ROW.cursor });
    expect(isOpen()).toBe(true);

    let fromTop = 0;
    const resumed = await backfill().run({ onEstimate: yes, onFromTop: () => (fromTop += 1) });

    expect(resumed.status).toBe("completed");
    expect(fromTop).toBe(0);
    // From the saved place: the first page's k6 and k5 are not read again.
    expect(resumed.estimate.records).toBe(4);
    expect(resumed.enqueued).toEqual(["k4", "k3", "k2", "k1"]);
    expect(cursors.rows.has(LOST)).toBe(false);
    expect(isOpen()).toBe(false);
  });

  it("a from-the-top run stopped on a failed page resumes there under the same row, as its hint says", async () => {
    const { backfill, cursors, isOpen, connector } = await world({ failFrom: 2 });
    const stopped = await backfill().run({ onEstimate: yes });
    expect(stopped.status).toBe("stopped");
    expect(readSavedPlace(cursors.rows.get(ALL_V1)?.cursor ?? "").cursor).toBe("5");

    (connector as FailsToQueue).failFrom = Number.POSITIVE_INFINITY;
    let fromTop = 0;
    const resumed = await backfill().run({ onEstimate: yes, onFromTop: () => (fromTop += 1) });

    expect(resumed.status).toBe("completed");
    expect(fromTop).toBe(0);
    expect(resumed.enqueued).toEqual(["k4", "k3", "k2", "k1"]);
    expect(cursors.rows.has(LOST)).toBe(false);
    expect(isOpen()).toBe(false);
  });

  it("a second loss while a from-the-top run is stopped writes a new row: the next run starts from the top again, says so, and resolves it", async () => {
    const { backfill, cursors, isOpen, signals, stoppedAfterOnePage } = await world();
    await stoppedAfterOnePage();
    const second = lostPassProgress({ at: NOW, queued: 1, left: 2 });
    cursors.rows.set(LOST, second);
    await signals().feedLost(loss(1, 2));

    let fromTop = 0;
    const run = await backfill().run({ onEstimate: yes, onFromTop: () => (fromTop += 1) });

    expect(run.status).toBe("completed");
    expect(fromTop).toBe(1);
    expect(run.estimate.records).toBe(6);
    expect(run.enqueued.slice(0, 2)).toEqual(["k6", "k5"]);
    expect(cursors.dropped).toEqual([LOST]);
    expect(isOpen()).toBe(false);
  });

  it("reads a place saved by an earlier version as a cursor under no row, and writes one under a row so it reads back", () => {
    expect(readSavedPlace("5")).toEqual({ cursor: "5", under: undefined });
    expect(readSavedPlace('{"_id":"65f1"}')).toEqual({
      cursor: '{"_id":"65f1"}',
      under: undefined,
    });
    const text = savedPlaceText({ cursor: '{"_id":"65f1"}', under: ROW.cursor ?? "" });
    expect(readSavedPlace(text)).toEqual({ cursor: '{"_id":"65f1"}', under: ROW.cursor });
    expect(savedPlaceText({ cursor: "5", under: undefined })).toBe("5");
  });

  it("a saved place with no lost row, or one whose pass left nothing, still resumes as before", async () => {
    for (const lost of [undefined, lostPassProgress({ at: NOW, queued: 4, left: 0 })]) {
      const { backfill, cursors, db, stoppedAfterOnePage } = await world();
      if (lost === undefined) {
        cursors.rows.delete(LOST);
      } else {
        cursors.rows.set(LOST, lost);
      }
      await stoppedAfterOnePage();
      db.edit("k7", { body: "row-7" });
      let fromTop = 0;
      const resumed = await backfill().run({ onEstimate: yes, onFromTop: () => (fromTop += 1) });

      expect(resumed.status).toBe("completed");
      expect(fromTop).toBe(0);
      // From the saved place: k7 above it, and the first page's k6 and k5, are not read again.
      expect(resumed.enqueued).toEqual(["k4", "k3", "k2", "k1"]);
      expect(cursors.rows.get(LOST)).toEqual(lost);
    }
  });

  it("another source's finish leaves this source's row and alert", async () => {
    const { backfill, cursors, isOpen } = await world();
    const report = await backfill("listings_eu").run({ onEstimate: yes });
    expect(report.status).toBe("completed");
    expect(cursors.rows.get(LOST)).toEqual(ROW);
    expect(isOpen()).toBe(true);
  });

  it("a loss found while the run went leaves its new row, and the alert stays open", async () => {
    const { backfill, cursors, isOpen } = await world();
    const later = lostPassProgress({ at: NOW, queued: 0, left: 1 });
    // The run read the row at its start; a pass then saved a new one before the run's end.
    cursors.afterLoad = (run) => {
      if (run === LOST) {
        cursors.rows.set(LOST, later);
      }
    };
    const report = await backfill().run({ onEstimate: yes });
    expect(report.status).toBe("completed");
    expect(cursors.rows.get(LOST)).toEqual(later);
    expect(isOpen()).toBe(true);
  });

  it("a run with no door to the row (a dry run's wiring) neither reads, removes nor resolves", async () => {
    const { backfill, cursors, isOpen } = await world();
    const loads: string[] = [];
    cursors.afterLoad = (run) => loads.push(run);
    const report = await backfill("listings", "none").run({ onEstimate: yes });
    expect(report.status).toBe("completed");
    expect(loads).not.toContain(LOST);
    expect(cursors.rows.get(LOST)).toEqual(ROW);
    expect(isOpen()).toBe(true);
  });

  it("a finish told of a removed row for an added-question run resolves nothing", async () => {
    const { signals, store } = setup();
    await signals().feedLost(loss(2, 5));
    await signals().backfillFinished({
      answered: 3,
      queued: 0,
      question: "spam",
      feedLostCleared: true,
    });
    expect(store.active.get(KEY)).toBeDefined();
  });

  it("resolves after a removed row even when the Backfill finished raise fails, then says that failure", async () => {
    const clock = new FakeClock(NOW);
    const store = new FinishedRefused(clock);
    const alerts = createAlerts({ store, clock, channels: [] });
    const signals = alerts.signals({ project: PROJECT, source: "listings", link: LINK });
    await signals.feedLost(loss(2, 5));
    expect(store.active.get(KEY)).toBeDefined();

    await expect(
      signals.backfillFinished({ answered: 0, queued: 6, question: null, feedLostCleared: true }),
    ).rejects.toThrow("the store refused the line");
    expect(store.active.get(KEY)).toBeUndefined();
  });

  it("keeps both failures when the Backfill finished raise and the resolve after it both fail", async () => {
    const clock = new FakeClock(NOW);
    const store = new FinishedRefused(clock);
    const alerts = createAlerts({ store, clock, channels: [] });
    const signals = alerts.signals({ project: PROJECT, source: "listings", link: LINK });
    await signals.feedLost(loss(2, 5));
    store.readsFail = true;

    const failed = await signals
      .backfillFinished({ answered: 0, queued: 6, question: null, feedLostCleared: true })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(failed).toBeInstanceOf(AggregateError);
    expect((failed as AggregateError).message).toBe(
      "the store refused the line; resolving Change feed lost failed too: the store is gone",
    );
    expect((failed as AggregateError).errors.map((error: Error) => error.message)).toEqual([
      "the store refused the line",
      "the store is gone",
    ]);
  });
});
