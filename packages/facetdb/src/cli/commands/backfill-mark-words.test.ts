import { lazyCursors, queuedMarkRun } from "@facetdb/sql-polling";
import { memoryCursors } from "@facetdb/sql-polling/testing";
import { describe, expect, it } from "vitest";
import { facetdb, noul } from "../../config/index.ts";
import { refusalOf } from "./alert-raisers.ts";
import { failureWords } from "./config-reload.ts";
import { installMissing } from "./worker.ts";

/**
 * A polling source's watch reads the queued mark from the store each poll, and its enqueue saves
 * it. A store that fails there stops the source alone, as a failed select does, but in words that
 * name the store: the store's own code (53300, too many connections; 42501, a right refused) is
 * never read as the source's database out of connections for the worker login, nor as a right of
 * the worker login taken away, and the source's fix is never given. What the worker prints is
 * `failureWords` over `installMissing`, as its loop's failure (`whyOf`).
 */

const [source] = facetdb({
  model: "jev-1.14.0",
  sources: [
    {
      name: "listings",
      database: "cockroachdb://facetdb_worker@db.example.com:26257/app",
      table: "listings",
      read: ["title"],
      questions: { is_scam: noul("Is this listing a scam?") },
    },
  ],
}).sources;

const RUN = queuedMarkRun("proj_listings", "listings");
const hide = (text: string): string => text;

/** What the store's driver throws: postgres.js carries the SQLSTATE as `code`. */
const storeFailure = (message: string, code: string) => Object.assign(new Error(message), { code });

/** The line the worker prints for a loop that failed with `error`. */
function printed(error: unknown): string {
  if (source === undefined) {
    throw new Error("the fixture has a source");
  }
  return failureWords(source, installMissing(source.name, "facetdb.config.ts", error, hide), hide);
}

async function rejection(work: Promise<unknown>): Promise<unknown> {
  return work.then(
    () => undefined,
    (error: unknown) => error,
  );
}

describe("a store failure at the backfill mark is said as the store's, never the source's", () => {
  it.each([
    [
      "53300",
      "sorry, too many clients already",
      "the store did not answer a read of the backfill mark: sorry, too many clients already",
    ],
    [
      "42501",
      'permission denied for table "cursors"',
      "the store did not answer a read of the backfill mark: permission denied for table […]",
    ],
  ])(
    "a store error %s on the mark's read prints words that name the store and no fix of the source's",
    async (code, message, words) => {
      const store = memoryCursors();
      const door = lazyCursors(store.open, false);
      const failure = storeFailure(message, code);
      // Unwrapped, the driver's error would read as the source's own.
      expect(printed(failure)).not.toContain("the store");
      store.failNext("load", failure);
      const error = await rejection(door.cursors.load(RUN));
      expect(printed(error)).toBe(words);
      expect(printed(error)).not.toMatch(/worker login|--connections|facetdb migrate/);
      expect(refusalOf(error)).toBeUndefined();
      await door.close();
    },
  );

  it("a store error on the mark's save prints words that name the store and no fix of the source's", async () => {
    const store = memoryCursors();
    const door = lazyCursors(store.open, false);
    store.failNext("save", storeFailure("sorry, too many clients already", "53300"));
    const error = await rejection(door.cursors.save(RUN, { cursor: "token", done: true }));
    expect(printed(error)).toBe(
      "the store did not save the backfill mark: sorry, too many clients already",
    );
    expect(printed(error)).not.toMatch(/worker login|--connections|facetdb migrate/);
    expect(refusalOf(error)).toBeUndefined();
    await door.close();
  });
});
