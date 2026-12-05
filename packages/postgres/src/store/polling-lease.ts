import type { LeaseHolder, PollingLeases } from "@facetdb/sql-polling";
import type { SqlClient } from "../sql/index.ts";
import { text } from "./rows.ts";

/**
 * The polling leases of `@facetdb/sql-polling` in the store, one row of `facetdb.cursors` per
 * source under `polling-lease:<project>:<source>` (`pollingLeaseRun`), its `cursor` JSON text
 * naming the holder (one connector: its worker's id and a random part, `<worker id>/<uuid>`), the
 * holder's worker (for the other workers' words) and the lease's end; `done` true so no uninstall
 * ever reads it as an unfinished backfill. No migration: the worker login already holds select,
 * insert, update and delete on the cursors (`storeTableRights`).
 *
 * Every time is the store's own: the end is written as `statement_timestamp()` plus the lease's
 * length, and compared with `statement_timestamp()`, so the workers' clocks are never compared with
 * each other or with the store's. The end is written in UTC with microseconds, the same whatever
 * the session's time zone, and read back by `::timestamptz`.
 *
 * Two takers at the same instant meet in one statement: an `insert … on conflict (run) do update …
 * where` inserts the row when there is none, or updates it only when it has no holder, is the
 * taker's own, or has ended. The first to write the row wins; the other's `on conflict` waits on
 * that row, then checks its `where` against the row as the winner wrote it (Postgres's read
 * committed `on conflict`), finds another holder's lease that has not ended, and changes nothing:
 * no row comes back, and the taker reads who holds it. A release deletes only the row its own
 * holder wrote, so a connector that let its lease lapse never deletes the one a successor took.
 */

/** The take or renewal: one atomic statement; a row back means the lease is the taker's. */
export const TAKE_LEASE_SQL = `insert into facetdb.cursors as lease (run, cursor, done)
values ($1, json_build_object(
          'holder', $2::text,
          'worker', $4::text,
          'until', to_char((statement_timestamp() + $3::integer * interval '1 millisecond') at time zone 'UTC',
                           'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))::text,
        true)
on conflict (run) do update set cursor = excluded.cursor, done = true
 where lease.cursor is null
    or lease.cursor::jsonb ->> 'holder' = $2::text
    or (lease.cursor::jsonb ->> 'until')::timestamptz <= statement_timestamp()
returning run`;

/** Whose a lease that has not ended is, read after a take that found it another's. */
export const READ_LEASE_SQL = `select coalesce(cursor::jsonb ->> 'worker', cursor::jsonb ->> 'holder') as worker,
       cursor::jsonb ->> 'until' as until
  from facetdb.cursors
 where run = $1 and (cursor::jsonb ->> 'until')::timestamptz > statement_timestamp()`;

/** Lets go of a lease, only the holder's own. */
export const RELEASE_LEASE_SQL = `delete from facetdb.cursors
 where run = $1 and cursor::jsonb ->> 'holder' = $2::text`;

export function createPollingLeases(client: SqlClient): PollingLeases {
  return {
    async take(run, holder, worker, ms) {
      if (!Number.isSafeInteger(ms) || ms < 0 || ms > 2_147_483_647) {
        throw new Error(`a lease lasts a whole number of milliseconds, not ${ms}`);
      }
      const taken = await client.query(TAKE_LEASE_SQL, [run, holder, ms, worker]);
      if (taken.length > 0) {
        return { held: true };
      }
      // Informative only: the take above decided. A lease let go of in between reads as none.
      const [row] = await client.query(READ_LEASE_SQL, [run]);
      const by: LeaseHolder | undefined =
        row === undefined ? undefined : { worker: text(row, "worker"), until: text(row, "until") };
      return { held: false, by };
    },

    async release(run, holder) {
      await client.query(RELEASE_LEASE_SQL, [run, holder]);
    },
  };
}
