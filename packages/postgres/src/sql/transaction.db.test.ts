import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createScratchDatabase, type ScratchDatabase } from "../testing/index.ts";
import { connectPostgres, type SqlClient } from "./index.ts";

/**
 * `connectPostgres`'s transaction against errors whose SQLSTATE names a connection on a connection
 * that is alive: class 08 or 57P at severity ERROR, as a trigger raises when its dblink or
 * postgres_fdw remote is down, rolls back and reaches the caller like any error; only a connection
 * that is really gone (the driver's CONNECTION_* codes, a FATAL from the server) is held back from
 * a rollback it could not take (export-snapshot.db.test.ts proves that side).
 */

const RUN = randomBytes(3).toString("hex");

let scratch: ScratchDatabase;
let client: SqlClient;
let observer: SqlClient;

function named(url: string, app: string): string {
  const withApp = new URL(url);
  withApp.searchParams.set("application_name", app);
  return withApp.toString();
}

beforeAll(async () => {
  scratch = await createScratchDatabase();
  client = connectPostgres(named(scratch.url, `facetdb_tx_${RUN}`));
  observer = connectPostgres(scratch.url);
  await observer.query("create table public.listings (id integer primary key, title text)");
  await observer.query("insert into public.listings values (1, 'a car')");
  // What a customer's trigger does when the remote it reaches is down, by the SQLSTATE given.
  await observer.query(`create function public.remote_down() returns trigger language plpgsql as $$
begin
  raise exception 'the remote server is down' using errcode = tg_argv[0];
end $$`);
});

afterAll(async () => {
  await client.close();
  await observer.close();
  await scratch.drop();
});

describe("a transaction whose statement fails with a connection's SQLSTATE on a live connection", () => {
  for (const code of ["08006", "57P01"]) {
    it(`rolls back on ${code} at severity ERROR, the error reaching the caller, the row free and no session left in a transaction`, async () => {
      await observer.query(`drop trigger if exists remote on public.listings`);
      await observer.query(
        `create trigger remote before update on public.listings for each row execute function public.remote_down('${code}')`,
      );

      const started = Date.now();
      await expect(
        client.transaction(async (query) => {
          await query("update public.listings set title = $1 where id = $2", ["a boat", 1]);
        }),
      ).rejects.toMatchObject({ code, severity: "ERROR" });
      expect(Date.now() - started).toBeLessThan(5000);

      const inTransaction = await observer.query(
        `select state from pg_stat_activity
          where datname = current_database() and application_name = $1 and xact_start is not null`,
        [`facetdb_tx_${RUN}`],
      );
      expect(inTransaction).toEqual([]);
      // Nobody holds the row: another session takes it at once, and nothing was written.
      await observer.transaction(async (query) => {
        await query("set local lock_timeout = '1s'");
        expect(
          await query("select title from public.listings where id = 1 for update nowait"),
        ).toEqual([{ title: "a car" }]);
      });
      // The connection is the client's as before.
      expect(await client.query("select 1 as one")).toEqual([{ one: 1 }]);
    });
  }
});
