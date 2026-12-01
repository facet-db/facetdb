import type { BackfillProgress } from "./backfill.ts";

/**
 * What a lost change feed's pass left for `facetdb backfill`. When an engine's feed cannot go on
 * from its stored place (a MongoDB change stream whose resume token the oplog no longer holds; SQL
 * Server's Change Tracking past its retention), one pass over the source queues the records FacetDB
 * has answered whose state moved since, and only counts the records it never answered: asking those
 * is a backfill's, which paces and shows its estimate first ("show before doing"). The pass's
 * outcome stays in the store's cursors under `lost:<project>:<source>` (`<project>:<source>` the
 * store's source id), one row per source, each completed pass replacing the last, so doctor can say
 * what was left. The row is the source's: it goes with the source's uninstall, and it is never an
 * unfinished backfill (`done` is true, and the store's resume rows know the prefix).
 */

/**
 * The store's door to a source's lost-feed row for a backfill: the store's cursors, which can also
 * remove the row a whole-set run read at its start once it finished.
 */
export type LostFeedRows = {
  /**
   * Deletes the row under `run` (that key alone, compared whole) only while it still holds
   * `expected`, in one statement, and answers whether it did: a pass that saved a new row since
   * keeps it.
   */
  dropIf(run: string, expected: BackfillProgress): Promise<boolean>;
};

/** How the run key of a lost feed's row begins. */
export const LOST_RUN_PREFIX = "lost:";

/** The run key of a source's lost-feed row: `lost:<project>:<source>`. */
export function lostRun(project: string, source: string): string {
  return `${LOST_RUN_PREFIX}${project}:${source}`;
}

/** A completed pass: when the feed was found lost, how many records it queued, how many it left. */
export type LostPass = {
  /** When the pass began, the moment the feed was found lost, in the clock's milliseconds. */
  readonly at: number;
  /** Records FacetDB had answered whose state moved since, queued to be asked again. */
  readonly queued: number;
  /** Records FacetDB never answered, not in the queue: left for `facetdb backfill`. */
  readonly left: number;
};

/** The row a pass writes: its figures as JSON in `cursor`, and `done`, never a backfill's place. */
export function lostPassProgress(pass: LostPass): BackfillProgress {
  return {
    cursor: JSON.stringify({
      at: new Date(pass.at).toISOString(),
      queued: pass.queued,
      left: pass.left,
    }),
    done: true,
  };
}

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/**
 * A row read back from the store (a boundary): the pass, or undefined when the row is absent, and
 * an error naming the row when it holds anything else, since a guess would miscount what was left.
 */
export function readLostPass(
  run: string,
  progress: BackfillProgress | undefined,
): LostPass | undefined {
  if (progress === undefined) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = progress.cursor === null ? null : JSON.parse(progress.cursor);
  } catch {
    parsed = null;
  }
  const record =
    typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  const at = typeof record["at"] === "string" ? Date.parse(record["at"]) : Number.NaN;
  const { queued, left } = record;
  if (Number.isNaN(at) || !isCount(queued) || !isCount(left)) {
    throw new Error(
      `the store's cursor ${run} holds ${JSON.stringify(progress.cursor)}, not a lost feed's pass ({"at":"<time>","queued":<count>,"left":<count>})`,
    );
  }
  return { at, queued, left };
}

/**
 * What a lost feed's row is known by in a backfill's saved place: its own text as read (each pass
 * writes its time and figures, so a second loss writes other text).
 */
export function lostRowMark(row: BackfillProgress): string {
  return row.cursor ?? "";
}

/**
 * Begins a saved place that a whole-set run wrote while reading from the top under a lost feed's
 * row: the unit separator, which no engine's cursor (a number, a key, MongoDB's `_id` in JSON) and
 * no text a plugin returns as its cursor begins with in practice. A place without it was saved with
 * no row in force, or in an earlier version.
 */
const MARK = "\u001f";

/** A whole-set run's place as saved: the scan's cursor, with the row it read under when there is one. */
export type SavedPlace = {
  readonly cursor: string;
  /** `lostRowMark` of the row the run started under; undefined for a place saved under none. */
  readonly under: string | undefined;
};

/** The text a place is saved as: the cursor alone, or the mark, the row's text, the mark, the cursor. */
export function savedPlaceText(place: SavedPlace): string {
  return place.under === undefined ? place.cursor : `${MARK}${place.under}${MARK}${place.cursor}`;
}

/** A saved place read back; a text without the mark is a cursor saved under no row. */
export function readSavedPlace(text: string): SavedPlace {
  if (!text.startsWith(MARK)) {
    return { cursor: text, under: undefined };
  }
  const end = text.indexOf(MARK, MARK.length);
  return end < 0
    ? { cursor: text, under: undefined }
    : { cursor: text.slice(end + MARK.length), under: text.slice(MARK.length, end) };
}
