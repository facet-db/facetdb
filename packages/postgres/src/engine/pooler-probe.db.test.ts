import { describe, expect, it } from "vitest";
import { connectPostgres } from "../sql/index.ts";
import { serverUrl } from "../testing/index.ts";
import { transactionPooler } from "./doctor.ts";

/**
 * Doctor's pooler probe on a real Postgres reached directly, through the driver the CLI uses
 * (postgres.js, a named prepared statement): two connections open at once are two server processes,
 * and each keeps its own, so a direct connection passes every time. The probe opens and closes its
 * own two connections, and creates nothing, so it runs on the server itself. A real
 * transaction-mode pooler is not here: what it does is only proven against the handwritten model in
 * pooler-probe.test.ts.
 */

describe("the pooler probe on a real Postgres, directly", () => {
  it("passes a direct connection, every time it is asked", async () => {
    for (let run = 0; run < 5; run += 1) {
      expect(await transactionPooler(connectPostgres, serverUrl())).toBeUndefined();
    }
  });
});
