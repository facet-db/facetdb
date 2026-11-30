import { describe, expect, it } from "vitest";
import { LOST_RUN_PREFIX, lostPassProgress, lostRun, readLostPass } from "./lost-feed.ts";

/**
 * The row a lost change feed's pass leaves in the store's cursors, its key and its figures, and its
 * read back from the store (a boundary).
 */

const AT = Date.parse("2026-11-04T09:00:00.000Z");

describe("a lost feed's row", () => {
  it("is keyed lost:<project>:<source>, one per source, a project id with a colon kept whole", () => {
    expect(LOST_RUN_PREFIX).toBe("lost:");
    expect(lostRun("proj_tickets", "tickets")).toBe("lost:proj_tickets:tickets");
    expect(lostRun("acme:support", "orders")).toBe("lost:acme:support:orders");
    expect(lostRun("p", "a")).not.toBe(lostRun("p", "b"));
  });

  it("holds the time, the queued and the left as JSON, done, and reads back to the same pass", () => {
    const progress = lostPassProgress({ at: AT, queued: 3, left: 1200 });
    expect(progress).toEqual({
      cursor: '{"at":"2026-11-04T09:00:00.000Z","queued":3,"left":1200}',
      done: true,
    });
    expect(readLostPass("lost:p:s", progress)).toEqual({ at: AT, queued: 3, left: 1200 });
  });

  it("reads an absent row as none, and refuses anything else in words naming the row", () => {
    expect(readLostPass("lost:p:s", undefined)).toBeUndefined();
    for (const cursor of [
      null,
      "nonsense",
      "[]",
      '{"at":"never","queued":1,"left":1}',
      '{"at":"2026-11-04T09:00:00.000Z","queued":-1,"left":1}',
      '{"at":"2026-11-04T09:00:00.000Z","queued":1,"left":1.5}',
      '{"at":"2026-11-04T09:00:00.000Z","queued":1}',
    ]) {
      expect(() => readLostPass("lost:p:s", { cursor, done: true })).toThrow(
        `the store's cursor lost:p:s holds ${JSON.stringify(cursor)}, not a lost feed's pass`,
      );
    }
  });
});
