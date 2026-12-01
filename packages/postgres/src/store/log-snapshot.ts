import type { LogPage } from "@facetdb/core";
import type { SqlClient, SqlQuery } from "../sql/index.ts";
import { readLogPage } from "./decision-log.ts";
import { readSavedQuestionSets, type SavedQuestionSet } from "./question-sets.ts";

/**
 * One source's decision log read from one snapshot: what `facetdb export` writes. Paged statement
 * by statement, a log under a live worker loses rows: a row whose lower id commits after a later
 * page was read is on no page. Read here, every page sees the log exactly as it stood when the
 * snapshot was taken, and a row committed after that is in the next export, not this one.
 */
export type LogSnapshot = {
  /** `DecisionLog.page`, read from the snapshot: oldest first by id, `limit` entries at a time. */
  page(after: number | undefined, limit: number): Promise<LogPage>;
  /**
   * The saved question sets of `versions`, read from the snapshot; a version the store does not
   * keep is absent, a set that no longer parses comes back with the parser's words.
   */
  questionSets(versions: readonly number[]): Promise<ReadonlyMap<number, SavedQuestionSet>>;
};

/**
 * The server's TCP keepalive for the snapshot's session, for this transaction alone: probe after 60
 * seconds without traffic, every 10 seconds, give up after 6 probes, so a client that vanished
 * without closing its socket (a machine gone, a cut network) is noticed about two minutes after
 * its last word, and its transaction ended, instead of after the operating system's default of more
 * than two hours. A client that is alive answers the probes from its kernel however long it waits
 * (an export blocked behind a slow reader, or suspended with Ctrl+Z), so a live export is never
 * ended by them; it holds back vacuum for as long as it runs, as its help says.
 */
export const SNAPSHOT_KEEPALIVES: readonly (readonly [setting: string, value: number])[] = [
  ["tcp_keepalives_idle", 60],
  ["tcp_keepalives_interval", 10],
  ["tcp_keepalives_count", 6],
];

/** What a snapshot used after its work ended says: the transaction it read from is gone. */
export class LogSnapshotClosedError extends Error {
  constructor() {
    super(
      "this snapshot of the decision log has ended: read it only inside the work it was handed to",
    );
    this.name = "LogSnapshotClosedError";
  }
}

/**
 * Runs `work` on one snapshot of `sourceId`'s log, in one `repeatable read, read only` transaction
 * on one connection of `client`, and ends that transaction when `work` settles, whichever way: a
 * commit when it resolves (a read-only transaction commits nothing), a rollback when it throws, and
 * at once when the connection drops. The snapshot lives only inside `work`: one used after it is
 * refused (`LogSnapshotClosedError`), never read outside the transaction. A consumer that stops
 * reading early ends it by returning. No idle limit ends it: an export may wait on a slow reader
 * between two pages as long as the reader takes. A client that vanished without closing its socket
 * is noticed by the server's TCP keepalive (`SNAPSHOT_KEEPALIVES`), set in a savepoint so a server
 * that refuses them never fails the read. What they do not cover: over a Unix socket they read 0
 * and do nothing (a local client's socket closes with its process); through a pooler they guard the
 * pooler's connection to the server, and the pooler's own keepalive guards the client's.
 *
 * When the snapshot is taken: Postgres takes a transaction's snapshot at its first statement that
 * needs one, not at `begin` nor at a `set` or a `savepoint`. That statement is the `select` below,
 * run before `work` is called, so the snapshot is the log as committed at the moment this opened: a
 * row committed while `begin` was on its way is in it, one committed once `work` runs is not,
 * whatever `work` does before its first page.
 *
 * While it lasts it holds back vacuum on the store, and an access share lock on the log and the
 * question-set versions from its first read of each: the worker's appends do not wait for it, an
 * `alter table` of them does, and what is sent after the alter waits behind the alter; a store
 * migration (`facetdb migrate`'s step, `migrateStore` as a store opens) stops at its ten-second lock
 * timeout instead of waiting for the export to end.
 *
 * `client` is best a connection of the reader's own: while `work` runs, its transaction holds one of
 * the client's connections, and a client of one connection answers nothing else until it ends.
 */
export async function readLogSnapshot<T>(
  client: SqlClient,
  sourceId: string,
  work: (snapshot: LogSnapshot) => Promise<T>,
): Promise<T> {
  // Closed the moment `work` settles, before the commit or rollback is sent, so a page asked for
  // by a snapshot kept past its work never runs after the transaction, nor beside its end.
  const scope = { open: true };
  return client.transaction(async (query) => {
    try {
      // No snapshot yet: a `set transaction` must come before any statement that takes one.
      await query("set transaction isolation level repeatable read, read only");
      // Neither a savepoint nor a `set` takes the snapshot. A refused setting is rolled back to
      // the savepoint, and the read goes on without it.
      await query("savepoint facetdb_keepalives");
      try {
        for (const [setting, value] of SNAPSHOT_KEEPALIVES) {
          await query(`set local ${setting} = ${value}`);
        }
        await query("release savepoint facetdb_keepalives");
      } catch {
        await query("rollback to savepoint facetdb_keepalives");
      }
      // The first statement that takes one, so the snapshot is pinned here, before `work` runs.
      await query("select 1 as snapshot_taken");
      const read: SqlQuery = (text, params) =>
        scope.open ? query(text, params) : Promise.reject(new LogSnapshotClosedError());
      return await work({
        page: (after, limit) => readLogPage(read, sourceId, after, limit),
        questionSets: (versions) => readSavedQuestionSets(read, sourceId, versions),
      });
    } finally {
      scope.open = false;
    }
  });
}
