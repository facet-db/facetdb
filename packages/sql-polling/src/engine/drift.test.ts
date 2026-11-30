import type { QuestionSet } from "@facetdb/core";
import { describe, expect, it } from "vitest";
import type { ColumnFacts, SqlDialect } from "../dialect/index.ts";
import { driftedColumns, ownedColumns } from "../install/index.ts";
import { plainDialect } from "../testing/index.ts";
import { typeDrift } from "./plans.ts";

/**
 * A polling install never adopts a column of FacetDB's that holds another type than the install
 * makes, since `add column if not exists` keeps it whatever its type and nothing changes a type in
 * place. Read where the dialect says how its catalog spells its types (`catalogTypes`), and worded
 * as the trigger install words it: an answer's numbers alone mean an install made before 0.1.0, a
 * question's other column a question whose type changed, and a column of FacetDB's own
 * (`format_type` prints a precision and a domain's name) one to change back. Proven on a real
 * Postgres in double-columns.db.test.ts (@facetdb/postgres).
 */

const LISTINGS: QuestionSet = {
  questions: [
    { type: "noul", name: "is_scam", instructions: "Scam?", stakes: "low" },
    {
      type: "score",
      name: "quality",
      instructions: "How good?",
      levels: [{ name: "poor" }, { name: "fine" }, { name: "great" }],
      stakes: "low",
    },
  ],
  read: ["title"],
  model: "jev-1.14.0",
  thresholds: {},
};

/** The reference dialect, its catalog spelling a time as Postgres's `format_type` does. */
const dialect: SqlDialect = {
  ...plainDialect,
  types: { ...plainDialect.types, real: "double precision" },
  catalogTypes: {
    boolean: "boolean",
    text: "text",
    real: "double precision",
    json: "jsonb",
    timestamp: "timestamp with time zone",
    hash: "text",
  },
};

function column(name: string, type: string): ColumnFacts {
  return { name, type, comment: null, time: false, nullable: true, readable: true };
}

/** The table as the install made it, each column's type replaced where `types` names it. */
function table(types: Readonly<Record<string, string>> = {}): readonly ColumnFacts[] {
  const install: Readonly<Record<string, string>> = {
    is_scam: "boolean",
    is_scam_probability: "double precision",
    quality: "text",
    quality_confidence: "double precision",
    quality_expected: "double precision",
    facetdb_status: "text",
    facetdb_updated_at: "timestamp with time zone",
    facetdb_reviewed: "boolean",
    facetdb_state_hash: "text",
  };
  return [
    column("id", "bigint"),
    column("title", "character varying(200)"),
    ...ownedColumns(dialect, LISTINGS).map(([name]) =>
      column(name, types[name] ?? install[name] ?? "missing"),
    ),
  ];
}

describe("a polling install's columns of another type", () => {
  it("finds none on a table as the install made it, nor where the dialect reads no types", () => {
    expect(driftedColumns(dialect, LISTINGS, table())).toEqual([]);
    expect(driftedColumns(plainDialect, LISTINGS, table({ is_scam_probability: "real" }))).toEqual(
      [],
    );
  });

  it("finds a column of FacetDB's of another type, and never the application's or a missing one", () => {
    const found = driftedColumns(
      dialect,
      LISTINGS,
      table({
        is_scam_probability: "real",
        facetdb_updated_at: "timestamp without time zone",
      }).filter((one) => one.name !== "quality_expected"),
    );
    expect(found).toEqual([
      { name: "is_scam_probability", type: "real", wanted: "double precision", part: "number" },
      {
        name: "facetdb_updated_at",
        type: "timestamp without time zone",
        wanted: "timestamp with time zone",
        part: "own",
      },
    ]);
  });

  it("words an answer's numbers alone as an install made before 0.1.0: uninstall keeping the log, migrate, write back", () => {
    const found = driftedColumns(
      dialect,
      LISTINGS,
      table({ is_scam_probability: "real", quality_expected: "real" }),
    );
    expect(typeDrift("public.listings", found)).toBe(
      "public.listings: is_scam_probability is real, quality_expected is real; FacetDB now installs an answer's numbers as double precision and never changes a column's type in place. These columns come from an install made before FacetDB 0.1.0: run facetdb uninstall without --purge, which keeps the decision log; then facetdb migrate; then facetdb backfill --from-log, which writes the logged decisions back.",
    );
  });

  it("words a question's other column as a question whose type changed, to prune and add back", () => {
    const found = driftedColumns(dialect, LISTINGS, table({ is_scam: "text" }));
    expect(typeDrift("public.listings", found)).toBe(
      "public.listings: is_scam is text and the question now needs boolean; a question's type cannot change in place. Remove the question (migrate --prune drops its columns), then add it back.",
    );
  });

  it("words a column of FacetDB's own, which no question owns, as one to change back: a precision or a domain", () => {
    const found = driftedColumns(
      dialect,
      LISTINGS,
      table({ facetdb_updated_at: "timestamp(3) with time zone", facetdb_state_hash: "hash_text" }),
    );
    expect(typeDrift("public.listings", found)).toBe(
      "public.listings: facetdb_updated_at is timestamp(3) with time zone and FacetDB needs timestamp with time zone; facetdb_state_hash is hash_text and FacetDB needs text; FacetDB never changes a column's type in place. Change it back, or run facetdb uninstall without --purge, which keeps the decision log; then facetdb migrate; then facetdb backfill --from-log, which writes the logged decisions back.",
    );
  });
});
