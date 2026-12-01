import { type Alerts, type CursorStore, type FeedLoss, lostRun, readLostPass } from "@facetdb/core";
import { alertScope } from "../links.ts";
import { type Hide, outsideWords } from "../secret-words.ts";

/**
 * The worker's side of Change feed lost: the `feedLost` each table source's connector is opened
 * with, and the look at a loop's open that makes the alert agree with the source's `lost:` row. The
 * pass saves the row, then tells `feedLost`; a worker that stops between the two raises the alert
 * at its next open from the row, and a backfill that removed the row and stopped before resolving
 * has the alert resolved there. A row whose alert is open sends nothing, so a restart never sends a
 * loss twice.
 *
 * Neither ever rejects: an alert the store or a channel could not take is one printed line, its
 * driver's words hidden, and the connector's watch and the loop's open go on. Both run off the path
 * that started them; `settled` waits for them at the worker's stop.
 */

export type FeedLostDeps = {
  readonly alerts: Pick<Alerts, "signals">;
  /** The store's cursors, where the pass left its row. */
  readonly cursors: Pick<CursorStore, "load">;
  readonly project: string;
  /** The alert's one link: Sources, else the docs fix page. */
  readonly link: () => string;
  readonly hide: Hide;
  readonly print: (line: string) => void;
};

export type FeedLostRaiser = {
  /** `OpenOptions.feedLost` for a source's connector: raises Change feed lost; never rejects. */
  told(source: string): (loss: FeedLoss) => Promise<void>;
  /** A table source's loop opened: the alert made to agree with its row, off the open's path. */
  opened(source: string): void;
  /** Waits for every raise and resolve still on its way; never rejects. */
  settled(): Promise<void>;
};

export function createFeedLostRaiser(deps: FeedLostDeps): FeedLostRaiser {
  const { alerts, cursors, project, link, hide, print } = deps;
  const inFlight = new Set<Promise<void>>();
  const signals = (source: string) => alerts.signals(alertScope(project, source, link));

  function track(source: string, what: string, work: () => Promise<void>): Promise<void> {
    const running: Promise<void> = Promise.resolve()
      .then(work)
      .catch((error: unknown) => {
        print(`${source}: ${what}: ${outsideWords(error, hide)}`);
      })
      .finally(() => inFlight.delete(running));
    inFlight.add(running);
    return running;
  }

  return {
    told: (source) => (loss) =>
      track(source, "the Change feed lost alert could not be saved", () =>
        signals(source).feedLost(loss),
      ),
    opened(source) {
      void track(source, "the Change feed lost alert could not be checked", async () => {
        const run = lostRun(project, source);
        const pass = readLostPass(run, await cursors.load(run));
        await signals(source).feedChecked(pass === undefined ? null : { source, ...pass });
      });
    },
    async settled() {
      while (inFlight.size > 0) {
        await Promise.all([...inFlight]);
      }
    },
  };
}
