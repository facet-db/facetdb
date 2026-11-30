import { randomUUID } from "node:crypto";
import type { BackfillProgress, CursorStore } from "@facetdb/core";

/**
 * The mark a polling source's `enqueue` leaves in the store's cursors, so a worker already running
 * on the source finds what another process queued. `enqueue` writes the stored hash in capitals and
 * moves no last-changed value, so a running worker's poll, which reads only the rows at or after
 * its cursor, never sees those records; the mark tells it to read the table whole once. One row per
 * source, under `polling-queued:<project>:<source>` (`<project>:<source>` the store's source id),
 * each save replacing the last. The row is the source's: it goes with the source's uninstall, with
 * or without `--purge`, and it is never an unfinished backfill (`done` is true, and the store's
 * resume rows know the prefix).
 *
 * The value is compared for inequality only, never as a time: each save writes a new random token
 * (with its clock's time beside it, for a person reading the row), and a worker reads the table
 * whole when the value differs from the one it read before its last whole read. Two processes'
 * clocks (a terminal's and a worker's, perhaps on two machines) are never compared.
 */

/** How the run key of a polling source's queued mark begins. */
export const POLLING_QUEUED_PREFIX = "polling-queued:";

/** The run key of a source's queued mark: `polling-queued:<project>:<source>`. */
export function queuedMarkRun(project: string, source: string): string {
  return `${POLLING_QUEUED_PREFIX}${project}:${source}`;
}

/** Where a connector reads and saves its source's mark: the store's cursors, under the source's key. */
export type QueuedMark = {
  readonly cursors: CursorStore;
  readonly run: string;
};

/** A new mark: a value no earlier save wrote, with the time it was saved at. */
export function newQueuedMark(at: number): BackfillProgress {
  return {
    cursor: JSON.stringify({ at: new Date(at).toISOString(), token: randomUUID() }),
    done: true,
  };
}

/**
 * The mark as a poll compares it, from the row read back (a boundary): its text whole, or null when
 * the source has none. Any text is a mark: only whether it changed is ever read.
 */
export function markOf(progress: BackfillProgress | undefined): string | null {
  return progress?.cursor ?? null;
}
