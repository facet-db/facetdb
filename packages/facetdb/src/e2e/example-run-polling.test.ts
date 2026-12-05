import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { cockroachStatements, oracleStatements } from "./example-run-polling.ts";

/**
 * How the example runs on the polled engines send a seed: one statement per call, as the shell
 * tools of each engine split it. The CockroachDB split meets a node in example-polling.db.test.ts;
 * the Oracle split meets no server here, so its shape is pinned on the shipped seed instead.
 */

const shipped = (example: string) =>
  readFile(new URL(`../../examples/${example}/seed-quick.sql`, import.meta.url), "utf8");

describe("cockroachStatements", () => {
  it("splits the CockroachDB quick seed into its create and its insert, comments dropped", async () => {
    const statements = cockroachStatements(await shipped("listings-cockroachdb"));
    expect(statements).toHaveLength(2);
    expect(statements[0]).toMatch(/^create table if not exists listings \(/);
    expect(statements[1]).toMatch(/^insert into listings \(title, description\)/);
    expect(statements[1]).toMatch(/from generate_series\(1, 100\) as g\(n\)$/);
  });
});

describe("oracleStatements", () => {
  it("splits the Oracle quick seed as sqlplus does: the table, the trigger whole, the insert, the commit", async () => {
    const statements = oracleStatements(await shipped("listings-oracle"));
    expect(statements.map((statement) => statement.split("\n")[0])).toEqual([
      "create table listings (",
      "create or replace trigger listings_updated_at",
      "insert into listings (title, description)",
      "commit",
    ]);
    // A SQL statement goes without its `;`, a PL/SQL unit with its `end;`.
    expect(statements[0]?.endsWith(")")).toBe(true);
    expect(statements[1]?.endsWith("end;")).toBe(true);
    expect(statements[2]?.endsWith("order by n")).toBe(true);
  });

  it("refuses a seed that ends inside a statement", () => {
    expect(() => oracleStatements("create table t (\n  id number\n)\n")).toThrow(
      "the seed ends inside a statement: create table t (",
    );
  });
});
