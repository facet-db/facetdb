import { transactionPooler } from "@facetdb/postgres";
import { fakePooler } from "@facetdb/sql-polling/testing";
import { describe, expect, it } from "vitest";
import { sharePools } from "./pools.ts";
import type { SqlClient, SqlConnect } from "./testing.ts";

/**
 * `sharePools`, the composition root's pools by URL, and the connection kept to its opener (`lend:
 * false`): doctor's pooler probe holds two at once, and two that shared one pool would read as one
 * server session answering both.
 */

const AT = "postgres://facetdb_worker:a-long-random-password@localhost:5432/app";

/** A driver whose every client is a new one, numbered, so a test sees which pool it was given. */
function numbered(): { readonly connect: SqlConnect; readonly made: number[] } {
  const made: number[] = [];
  const connect: SqlConnect = () => {
    const pool = made.length + 1;
    made.push(pool);
    const client: SqlClient = {
      query: () => Promise.resolve([{ pool }]),
      transaction: (work) => work(() => Promise.resolve([{ pool }])),
      pipeline: () => Promise.resolve(),
      close: () => Promise.resolve(),
    };
    return client;
  };
  return { connect, made };
}

const poolOf = async (client: SqlClient) => (await client.query("select 1"))[0]?.["pool"];

describe("sharePools", () => {
  it("lends a pool asked for with a size to every later connection to its URL", async () => {
    const driver = numbered();
    const connect = sharePools(driver.connect);
    const first = connect(AT, { max: 1 });
    const second = connect(AT, { max: 1 });
    expect(await poolOf(first)).toBe(1);
    expect(await poolOf(second)).toBe(1);
    expect(driver.made).toEqual([1]);
  });

  it("keeps a pool asked for with lend: false to its opener: two at once are two pools", async () => {
    const driver = numbered();
    const connect = sharePools(driver.connect);
    const first = connect(AT, { max: 1, lend: false });
    const second = connect(AT, { max: 1, lend: false });
    const later = connect(AT);
    expect(await poolOf(first)).toBe(1);
    expect(await poolOf(second)).toBe(2);
    // Neither was lent: a connection asked for after them is its own as well.
    expect(await poolOf(later)).toBe(3);
  });

  it("gives doctor's pooler probe two connections of its own: a direct database passes, as wired in main.ts", async () => {
    const pooler = fakePooler({ kind: "direct" });
    const direct: SqlConnect = (url, options) => ({
      ...pooler.connect(url, options),
      pipeline: () => Promise.resolve(),
    });
    // Two connections borrowing one pool of one connection would be one session answering both.
    expect(await transactionPooler(sharePools(direct), AT)).toBeUndefined();
    expect(pooler.connections).toEqual({ opened: 2, open: 0, mostOpen: 2 });
  });

  it("lets a connection asked for with lend: false borrow a pool already open for its URL", async () => {
    const driver = numbered();
    const connect = sharePools(driver.connect);
    const worker = connect(AT, { max: 8 });
    const probe = connect(AT, { max: 1, lend: false });
    expect(await poolOf(worker)).toBe(1);
    expect(await poolOf(probe)).toBe(1);
    expect(driver.made).toEqual([1]);
  });
});
