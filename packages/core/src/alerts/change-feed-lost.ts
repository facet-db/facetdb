import type { FeedLoss } from "../contracts/index.ts";
import { type AlertEvent, eventKey } from "./events.ts";

/**
 * Change feed lost: a source's change feed could not resume where it stopped (a MongoDB change
 * stream whose resume token the oplog no longer holds; SQL Server's Change Tracking past its
 * retention), and the pass that followed read every record once. A warning, one per source: its key
 * is the source's, so a second loss within 30 minutes is the same event, and two sources' losses
 * are two.
 *
 * It says what happened, what FacetDB did (the answered records whose state moved, queued; the
 * never-answered ones, left) and the fix, `facetdb backfill --source <name>`, by counts alone: never
 * a record's key or content. A source's name is the config's identifier (lowercase letters, digits
 * and `_`), so the command works in any shell as printed.
 *
 * Raised only when the pass left records unasked: from the connector's `feedLost` at the end of
 * the pass, and again at a loop's open from the pass's `lost:` row when no alert of the source is
 * open (a worker that stopped between saving the row and raising). A pass that left none raises
 * nothing (doctor says nothing of it either) and resolves an alert an earlier loss left open: it
 * read every record, and a record never answered and not in the queue would have been counted.
 *
 * Resolved when a whole-set backfill of the source finishes and removes the row it read at its
 * start, unchanged (`LostFeedRows.dropIf`); while the row says records were left, the run starts
 * from the top, whatever place an earlier run saved. A loss found while it ran writes a new row,
 * which it leaves, and the alert stays open. A loop's open that finds no row (or one that left
 * nothing) resolves an open alert (a backfill that removed the row and stopped before resolving),
 * and so does the load of a config the source is no longer in.
 */

const whole = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

/** The fix, the command as printed: the source's name needs no quoting (`[a-z][a-z0-9_]*`). */
export function changeFeedLostFix(source: string): string {
  return `facetdb backfill --source ${source}`;
}

/**
 * What happened, and what FacetDB did with the fix, in short sentences true for every count of
 * queued records and for one record left or more: a pass that left none raises no alert.
 */
export function changeFeedLostWords(loss: FeedLoss): {
  readonly what: string;
  readonly did: string;
} {
  const { queued, left } = loss;
  const fix = changeFeedLostFix(loss.source);
  const moved =
    queued === 0
      ? "No answered record had changed."
      : queued === 1
        ? "1 answered record had changed and is queued."
        : `${whole.format(queued)} answered records had changed and are queued.`;
  const never =
    left === 1
      ? `1 record was never answered. To ask it, run ${fix}.`
      : `${whole.format(left)} records were never answered. To ask them, run ${fix}.`;
  return {
    what: `The change feed of ${loss.source} could not resume where it stopped.`,
    did: `Read every record once. ${moved} ${never}`,
  };
}

/** The event of a loss in `project`, with its one link. */
export function changeFeedLostEvent(
  loss: FeedLoss,
  where: { readonly project: string; readonly link: string },
): AlertEvent {
  return {
    kind: "change_feed_lost",
    ...changeFeedLostWords(loss),
    project: where.project,
    source: loss.source,
    question: null,
    link: where.link,
  };
}

/** The key of a source's Change feed lost alert: one per source, whatever the loss. */
export function changeFeedLostKey(where: {
  readonly project: string;
  readonly source: string;
}): string {
  return eventKey({
    kind: "change_feed_lost",
    project: where.project,
    source: where.source,
    question: null,
  });
}
