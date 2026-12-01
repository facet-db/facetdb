import { lostPassProgress, lostRun, readLostPass } from "@facetdb/core";
import { describe, expect, it } from "vitest";
import { pgliteClient } from "../sql/index.ts";
import { readResumeRows } from "./resume-rows.ts";
import { sourceIdOf } from "./source-id.ts";
import { newStore, useStoreWorld } from "./store-world.ts";

/**
 * A whole-set backfill that finished removes the source's `lost:` row it read at its start
 * (`LostFeedRows.dropIf` on the store's cursors), and only that row, only while it is as it was
 * read: a pass that saved a new row since keeps it, and so do every other source's rows, a project
 * id holding a colon and a source whose name begins another's among them.
 */

useStoreWorld();

const PASS = lostPassProgress({ at: Date.parse("2026-11-19T10:00:00Z"), queued: 2, left: 5 });

describe("the store's removal of a lost feed's row", () => {
  it("removes that source's row alone, as it was read, and reads as no row after", async () => {
    const { store, db } = await newStore();
    const mine = lostRun("p", "listings");
    const others = [
      lostRun("p", "list"),
      lostRun("p", "listings_eu"),
      lostRun("p:a", "listings"),
      lostRun("q", "listings"),
      // Project `p:listings`'s source `x` begins with this source's key and a colon.
      lostRun("p:listings", "x"),
    ];
    for (const run of [mine, ...others]) {
      await store.cursors.save(run, PASS);
    }
    // The source's other rows: its stream's token and a backfill's place.
    await store.cursors.save("mongo:p:listings", { cursor: '{"_data":"t"}', done: false });
    await store.cursors.save("backfill:p:listings:all@v1", { cursor: null, done: true });

    expect(await store.cursors.dropIf(mine, PASS)).toBe(true);

    expect(await store.cursors.load(mine)).toBeUndefined();
    // What reads the row afterwards (doctor's oplog check) finds no pass and says nothing of it.
    expect(readLostPass(mine, await store.cursors.load(mine))).toBeUndefined();
    for (const run of others) {
      expect(await store.cursors.load(run)).toEqual(PASS);
    }
    expect(await store.cursors.load("mongo:p:listings")).toEqual({
      cursor: '{"_data":"t"}',
      done: false,
    });
    // Uninstall's reading of the source's resume rows: the two left, the lost row gone.
    expect(
      [...(await readResumeRows(pgliteClient(db).query, sourceIdOf("p", "listings")))].sort(),
    ).toEqual(["backfill:p:listings:all@v1", "mongo:p:listings"]);
    // A second removal finds nothing.
    expect(await store.cursors.dropIf(mine, PASS)).toBe(false);
  });

  it("keeps a row a later pass saved after the backfill read it", async () => {
    const { store } = await newStore();
    const run = lostRun("p", "listings");
    await store.cursors.save(run, PASS);
    const later = lostPassProgress({ at: Date.parse("2026-11-19T11:00:00Z"), queued: 0, left: 1 });
    await store.cursors.save(run, later);

    expect(await store.cursors.dropIf(run, PASS)).toBe(false);
    expect(await store.cursors.load(run)).toEqual(later);
  });
});
