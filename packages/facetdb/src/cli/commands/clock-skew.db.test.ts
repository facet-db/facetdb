import { connectPostgres, type SqlClient } from "@facetdb/postgres";
import { createScratchDatabase, type ScratchDatabase } from "@facetdb/postgres/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readStoreClock } from "../clock-skew.ts";

/**
 * On a real Postgres: the statement a worker and doctor read the store's clock with is an instant
 * (milliseconds since the epoch) whatever the session's time zone, on every server version
 * (`extract(epoch …)` is numeric from Postgres 14, double before: its text reads the same), and it
 * is `clock_timestamp()`, which moves inside a transaction, never `now()`, which stands at its
 * start. The server runs on this machine, so its clock is this one's within a minute.
 */

let scratch: ScratchDatabase;
let client: SqlClient;

beforeAll(async () => {
  scratch = await createScratchDatabase();
  // One connection, so a session's time zone holds for the reads after it.
  client = connectPostgres(scratch.url, { max: 1 });
});

afterAll(async () => {
  await client.close();
  await scratch.drop();
});

describe("the store's clock on a real Postgres", () => {
  it("is the same instant in every session time zone", async () => {
    for (const zone of ["Pacific/Kiritimati", "Pacific/Pago_Pago", "UTC"]) {
      await client.query(`set time zone '${zone}'`);
      const machine = Date.now();
      const at = await readStoreClock(client);
      expect(Math.abs(at - machine)).toBeLessThan(60_000);
    }
  });

  it("moves inside a transaction where now() stands still", async () => {
    await client.transaction(async (query) => {
      const [began] = await query("select (extract(epoch from now()) * 1000)::text as at");
      await query("select pg_sleep(0.05)");
      const at = await readStoreClock({ query });
      expect(at - Number(began?.["at"])).toBeGreaterThanOrEqual(40);
    });
  });
});
