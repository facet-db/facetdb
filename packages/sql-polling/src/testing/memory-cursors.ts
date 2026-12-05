import type { BackfillProgress, CursorStore } from "@facetdb/core";
import type { PollingLeases } from "../connector/index.ts";
import type { OpenCursors } from "../engine/index.ts";
import { memoryLeases } from "./memory-leases.ts";

/**
 * The store's cursors in memory, for the queued mark's tests: the rows by run key, the door an
 * engine opens them through (`open`), and the cursors themselves for a connector made by hand.
 * Every open, close, load and save is counted; a test can fail the next of each, and run a step of
 * its own just before a save applies (`beforeSave`), where another process's poll lands. The door
 * carries the store's polling leases too: `leases` when a test gives them (`memoryLeases` over its
 * own clock), else leases whose store clock stands still, so a lease once taken is ended only by
 * its holder's close.
 */
export type MemoryCursors = {
  readonly rows: Map<string, BackfillProgress>;
  readonly cursors: CursorStore;
  readonly leases: PollingLeases;
  readonly open: OpenCursors;
  readonly counts: { opens: number; closes: number; loads: number; saves: number };
  /** How many doors are open now: each open less each close. */
  readonly openNow: () => number;
  /** Makes the next open, load or save fail with `error`, as a store that is down would. */
  failNext(call: "open" | "load" | "save", error: Error): void;
  /** Runs once, after the next save is asked for and before its row is written. */
  beforeSave(step: () => Promise<void>): void;
};

export function memoryCursors(options: { readonly leases?: PollingLeases } = {}): MemoryCursors {
  const rows = new Map<string, BackfillProgress>();
  const counts = { opens: 0, closes: 0, loads: 0, saves: 0 };
  const failures = new Map<"open" | "load" | "save", Error>();
  const leases = options.leases ?? memoryLeases(() => 0);
  let pending: (() => Promise<void>) | undefined;

  const fail = (call: "open" | "load" | "save"): void => {
    const error = failures.get(call);
    if (error !== undefined) {
      failures.delete(call);
      throw error;
    }
  };

  const cursors: CursorStore = {
    load(run) {
      counts.loads += 1;
      try {
        fail("load");
      } catch (error) {
        return Promise.reject(error);
      }
      return Promise.resolve(rows.get(run));
    },
    async save(run, progress) {
      counts.saves += 1;
      fail("save");
      const step = pending;
      pending = undefined;
      await step?.();
      rows.set(run, progress);
    },
  };

  return {
    rows,
    cursors,
    leases,
    counts,
    openNow: () => counts.opens - counts.closes,
    open: () => {
      try {
        fail("open");
      } catch (error) {
        return Promise.reject(error);
      }
      counts.opens += 1;
      return Promise.resolve({
        cursors,
        leases,
        close: () => {
          counts.closes += 1;
          return Promise.resolve();
        },
      });
    },
    failNext(call, error) {
      failures.set(call, error);
    },
    beforeSave(step) {
      pending = step;
    },
  };
}
