import type { DoctorCheck, EngineDeps, EngineTarget } from "@facetdb/core";
import { FakeClock } from "@facetdb/core/testing";
import { describe, expect, it } from "vitest";
import { createPostgresEngine } from "../engine/index.ts";
import { installSql, renderSql } from "../install/index.ts";
import type { SqlConnect } from "../sql/index.ts";
import {
  everyType,
  freshWorld,
  install,
  ownSession,
  project,
  q,
  runUninstall,
  sessionNumbers,
  useUninstallWorld,
  world,
} from "../testing/index.ts";
import {
  SIDE_MARK_REGEX,
  sideMarkNames,
  sideMarkProblem,
  sideMarkSql,
  sideTableMark,
} from "./side-mark.ts";
import { sideTableStatements } from "./side-table.ts";

/**
 * The side table holds no foreign key to the customer's table, and its mark (its comment, `facetdb
 * side table of "<schema>"."<table>"`) ties it to its source. The printed statements, the mark's
 * text for hostile names, its SQL twin and its pattern, doctor's words, and the log-only purge's
 * check, on PGlite. The catalog on a real server: side-table-unbound.db.test.ts.
 */

useUninstallWorld();

/** Names that a naive split, a missing quote or a lost case would get wrong. */
const HOSTILE: readonly (readonly [schema: string, table: string])[] = [
  ["public", "listings"],
  ["a.b", "c"],
  ["a", "b.c"],
  [`Sch."it's"`, `T.b"c'd`],
  ['"', '""."'],
  ["Upper", "MixedCase"],
  ["back\\slash", "new\nline"],
  ["s".repeat(63), "t".repeat(50)],
];

describe("what side-table mode prints", () => {
  it("puts no constraint on the customer's table, and marks the side table with the source's name", () => {
    const sql = renderSql(
      installSql(
        { table: "listings", key: "id", keyType: "integer", storage: "side-table" },
        everyType,
        project,
        { workerPassword: "a-long-random-password" },
      ),
    );
    const touching = sql
      .split("\n\n")
      .filter((statement) => /listings/.test(statement))
      .join("\n\n");
    expect(touching).not.toMatch(/foreign key|references|cascade|add constraint/i);
    expect(sql).not.toContain("pg_constraint where conname = 'listings_answers");
    expect(sql).toContain(
      `comment on table "facetdb"."listings_answers" is 'facetdb side table of "public"."listings"';`,
    );
  });

  it("writes the mark as a quoted literal: a quote or an apostrophe in a name ends nothing", () => {
    const statements = sideTableStatements(
      { schema: `Sch."it's"`, table: `T.b"c'd`, key: "id", keyType: "integer" },
      [["facetdb_status", "text"]],
    );
    // Written only when it differs: the statement sits in the block that checks that.
    expect(statements.join("\n")).toContain(
      `    comment on table "facetdb"."T.b""c'd_answers" is 'facetdb side table of "Sch.""it''s"""."T.b""c''d"';\n`,
    );
    expect(statements.join("\n")).not.toMatch(/foreign key|references/i);
  });
});

describe("the mark", () => {
  it("names each table whole, reads back exactly, and never confuses two dotted spellings", () => {
    expect(sideTableMark({ schema: "public", table: "listings" })).toBe(
      'facetdb side table of "public"."listings"',
    );
    expect(sideTableMark({ schema: "a.b", table: "c" })).toBe('facetdb side table of "a.b"."c"');
    expect(sideTableMark({ schema: "a", table: "b.c" })).toBe('facetdb side table of "a"."b.c"');
    const marks = new Set<string>();
    for (const [schema, table] of HOSTILE) {
      const mark = sideTableMark({ schema, table });
      marks.add(mark);
      expect(sideMarkNames(mark), mark).toEqual({ schema, table });
    }
    expect(marks.size).toBe(HOSTILE.length);
  });

  it("reads nothing from a comment that is not a whole mark", () => {
    for (const comment of [
      null,
      "facetdb",
      "facetdb side table of public.listings",
      'facetdb side table of "public"."listings" ',
      'facetdb side table of "public"."list"ings"',
      'facetdb side table of ""."listings"',
      'facetdb side table of "public"',
      'note: facetdb side table of "public"."listings"',
    ]) {
      expect(sideMarkNames(comment), String(comment)).toBeUndefined();
    }
  });

  it("is built the same in SQL, and Postgres's pattern agrees with the one that reads it", async () => {
    for (const [schema, table] of HOSTILE) {
      const rows = await q(
        `select ${sideMarkSql("$1::text", "$2::text")} as mark,
                (${sideMarkSql("$1::text", "$2::text")}) ~ $3 as matches`,
        [schema, table, SIDE_MARK_REGEX],
      );
      expect(rows, `${schema}.${table}`).toEqual([
        { mark: sideTableMark({ schema, table }), matches: true },
      ]);
    }
    for (const comment of ["facetdb", "facetdb side table of public.listings", 'x"."y"']) {
      expect(await q(`select $1 ~ $2 as matches`, [comment, SIDE_MARK_REGEX])).toEqual([
        { matches: false },
      ]);
    }
  });

  it("says why a relation at the side table's name is not a source's side table", () => {
    const source = { schema: "public", table: "listings" };
    const side = "facetdb.listings_answers";
    expect(sideMarkProblem(sideTableMark(source), source, side)).toBeUndefined();
    expect(sideMarkProblem("facetdb", source, side)).toBe(
      "facetdb.listings_answers comes from a FacetDB before 0.1.0, which tied it to its table by a foreign key",
    );
    expect(sideMarkProblem(sideTableMark({ schema: "b", table: "listings" }), source, side)).toBe(
      "facetdb.listings_answers is FacetDB's side table, but its mark names another table (b.listings)",
    );
    expect(sideMarkProblem(null, source, side)).toBe(
      "facetdb.listings_answers is not FacetDB's: it carries no mark of FacetDB's",
    );
  });
});

const deps: EngineDeps = {
  clock: new FakeClock(10_000_000),
  allowInsecure: false,
  storeShared: false,
};
const session = sessionNumbers();

/** The worker login's connection, as doctor-capture.test.ts makes it: every statement as facetdb_worker. */
const asWorker: SqlConnect = () =>
  ownSession(
    {
      query: async (text, params) => {
        await world.client.query("set role facetdb_worker");
        try {
          return await world.client.query(text, params);
        } finally {
          await world.client.query("reset role");
        }
      },
      transaction: (work) => world.client.transaction(work),
      pipeline: (text, paramSets) => world.client.pipeline(text, paramSets),
      close: () => Promise.resolve(),
    },
    session(),
  );

const sideTarget: EngineTarget = {
  project,
  source: "listings",
  table: "listings",
  storage: "side-table",
  onChange: "reset",
  questionSet: everyType,
};

async function installCheck(): Promise<DoctorCheck | undefined> {
  const worker = createPostgresEngine({ connect: asWorker, pgHost: undefined });
  const checks = await worker.doctor(
    sideTarget,
    "postgres://facetdb_worker:a-long-random-password@localhost/app",
    deps,
  );
  return checks.find((check) => check.name === "install");
}

describe("doctor reads the side table's mark", () => {
  it("passes a side table whose mark names the table, and fails one from before 0.1.0 or another table's", async () => {
    await freshWorld();
    await install({ table: "listings", storage: "side-table" });
    expect(await installCheck()).toMatchObject({ status: "ok" });
    await q(`comment on table facetdb.listings_answers is 'facetdb'`);
    expect(await installCheck()).toEqual({
      name: "install",
      status: "fail",
      detail:
        "listings: facetdb.listings_answers comes from a FacetDB before 0.1.0, which tied it to its table by a foreign key",
      // migrate refuses it: the fix is the refusal's own sentence, never "run facetdb migrate".
      fix: "Uninstall with that FacetDB, then run facetdb migrate with this one.",
    });
    await q(`comment on table facetdb.listings_answers is 'facetdb side table of "b"."listings"'`);
    expect(await installCheck()).toMatchObject({
      detail:
        "listings: facetdb.listings_answers is FacetDB's side table, but its mark names another table (b.listings)",
      fix: "b.listings no longer exists: if this table was b.listings, rename it back, or run facetdb uninstall under that name.",
    });
    await q(`create schema b`);
    await q(`create table b.listings (id integer primary key)`);
    expect((await installCheck())?.fix).toBe(
      `Two tables of one name cannot both keep their answers there: keep storage "inline" for this one, or rename one of the tables.`,
    );
  });
});

describe("the log-only purge reads the side table's mark", () => {
  it("counts a side table whose mark names the table as an install left on it, and another table's as none", async () => {
    await freshWorld();
    await install({ table: "listings", storage: "side-table" });
    // The owner row and the triggers went by hand: only the side table is left of the install.
    await q(`delete from facetdb.table_owners`);
    for (const trigger of ["", "_ins", "_del", "_trn", "_key"]) {
      await q(`drop trigger facetdb_listings${trigger} on public.listings`);
    }
    // Not a log-only purge: the table still carries its side table, so the uninstall says so.
    const own = await runUninstall({ purge: true });
    expect(own.result).toEqual({
      ok: false,
      reason:
        "FacetDB is not installed on public.listings (facetdb.table_owners has no row for it); run migrate first, or check the source's schema and table.",
    });
    await q(`comment on table facetdb.listings_answers is 'facetdb side table of "b"."listings"'`);
    // Nothing of an install is on the table now: the log-only purge looks for the source's log.
    const other = await runUninstall({ purge: true });
    expect(other.result.ok ? "planned" : other.result.reason).toContain(
      "the FacetDB store registers no source named",
    );
  });
});
