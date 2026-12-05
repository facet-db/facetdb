import type { QuestionSet } from "@facetdb/core";
import { describe, expect, it } from "vitest";
import type { ProjectConfig } from "../../config/index.ts";
import { installSql, pollingInstallSql } from "../testing.ts";
import { onEngine } from "./fixtures/engines.ts";
import { renderDeclaration, renderDrizzle, renderPrisma } from "./types.ts";

/**
 * A Postgres install keeps an answer's numbers (a probability, a confidence, an expected value) as
 * `double precision`, so `facetdb types` says so for a Postgres source: Prisma's `Float
 * @db.DoublePrecision`, Drizzle's `doublePrecision`, and the engine's words where a declaration
 * names the stored types (a polled Postgres table). Every Postgres answer column's type in the
 * snippets is the one the install's SQL gives it, trigger and polling install alike. CockroachDB's
 * Drizzle builder is Postgres's, so its output changes with it; its Prisma row is `Float
 * @db.Float8` and its words double precision, as its install writes them.
 */

const NUMBER_COLUMNS = [
  "urgency_confidence",
  "urgency_expected",
  "team_confidence",
  "wants_refund_probability",
] as const;

const ANSWER_COLUMNS = [
  "urgency",
  "urgency_confidence",
  "urgency_expected",
  "team",
  "team_confidence",
  "team_probabilities",
  "wants_refund",
  "wants_refund_probability",
] as const;

/** The Postgres type a Prisma field's native type (or its bare type, without one) stores in. */
const PRISMA_ON_POSTGRES: Readonly<Record<string, string>> = {
  Boolean: "boolean",
  String: "text",
  Json: "jsonb",
  "Float @db.DoublePrecision": "double precision",
  "Float @db.Real": "real",
};

/** The Postgres type each `drizzle-orm/pg-core` builder FacetDB uses creates. */
const DRIZZLE_ON_POSTGRES: Readonly<Record<string, string>> = {
  boolean: "boolean",
  text: "text",
  jsonb: "jsonb",
  doublePrecision: "double precision",
  real: "real",
};

/** The same source watched by polling (`connector: "polling"` on its Postgres URL). */
function polled(): ProjectConfig {
  const config = onEngine("postgres");
  return {
    ...config,
    sources: config.sources.map((source) => ({ ...source, connector: "polling" as const })),
  };
}

function questionSet(): QuestionSet {
  const config = onEngine("postgres");
  const [source] = config.sources;
  if (source === undefined) {
    throw new Error("the fixture has no source");
  }
  return {
    questions: source.questions,
    read: source.read,
    model: config.model,
    thresholds: source.thresholds,
  };
}

/** Each column's type in an install's SQL, by name, read from its `add column` statements. */
function addedTypes(sql: string): ReadonlyMap<string, string> {
  return new Map(
    [...sql.matchAll(/add column if not exists "([a-z_]+)" ([^,\n;]+)/g)].map(
      (match): [string, string] => [match[1] ?? "", (match[2] ?? "").trim()],
    ),
  );
}

/** The trigger install's columns for the source, with their types. */
function triggerInstallTypes(): ReadonlyMap<string, string> {
  return addedTypes(
    installSql({ table: "support_messages", key: "id" }, questionSet(), {
      id: "proj_support",
      name: "Support",
    })
      .map((statement) => statement.text)
      .join("\n"),
  );
}

/** The polling install's columns for the source (`connector: "polling"`), with their types. */
function pollingInstallTypes(): ReadonlyMap<string, string> {
  return addedTypes(
    pollingInstallSql({ table: "support_messages", key: "id" }, questionSet()).join("\n"),
  );
}

/** Each column's Postgres type as the Prisma snippet stores it, by column name. */
function prismaTypes(prisma: string): ReadonlyMap<string, string> {
  return new Map(
    [...prisma.matchAll(/^ {2}\w+ (\w+)\?? @map\("([a-z_]+)"\)(?: (@db\.\w+))?$/gm)].map(
      (match): [string, string] => {
        const native = match[3] === undefined ? match[1] : `${match[1]} ${match[3]}`;
        return [match[2] ?? "", PRISMA_ON_POSTGRES[native ?? ""] ?? `unknown ${native}`];
      },
    ),
  );
}

/** Each column's Postgres type as the Drizzle snippet builds it, by column name. */
function drizzleTypes(drizzle: string): ReadonlyMap<string, string> {
  return new Map(
    [...drizzle.matchAll(/^ {2}\w+: (\w+)\("([a-z_]+)"/gm)].map((match): [string, string] => [
      match[2] ?? "",
      DRIZZLE_ON_POSTGRES[match[1] ?? ""] ?? `unknown ${match[1]}`,
    ]),
  );
}

describe("facetdb types for a Postgres source: an answer's numbers are double precision", () => {
  it("writes Prisma's Float @db.DoublePrecision for every number column, and no @db.Real", () => {
    const prisma = renderPrisma(onEngine("postgres"));
    for (const name of NUMBER_COLUMNS) {
      expect(prisma).toContain(`Float? @map("${name}") @db.DoublePrecision\n`);
    }
    expect(prisma).not.toContain("@db.Real");
  });

  it("writes Drizzle's doublePrecision for every number column, imported, and no real", () => {
    const drizzle = renderDrizzle(onEngine("postgres"));
    expect(drizzle).toContain(
      'import { boolean, doublePrecision, jsonb, text, timestamp } from "drizzle-orm/pg-core";',
    );
    for (const name of NUMBER_COLUMNS) {
      expect(drizzle).toContain(`: doublePrecision("${name}"),\n`);
    }
    expect(drizzle).not.toMatch(/\breal\b/);
  });

  it("agrees with the trigger install's SQL on every answer column's type", () => {
    const installed = triggerInstallTypes();
    const prisma = prismaTypes(renderPrisma(onEngine("postgres")));
    const drizzle = drizzleTypes(renderDrizzle(onEngine("postgres")));
    for (const name of ANSWER_COLUMNS) {
      expect(prisma.get(name), name).toBe(installed.get(name));
      expect(drizzle.get(name), name).toBe(installed.get(name));
    }
    expect(installed.get("wants_refund_probability")).toBe("double precision");
  });

  it("agrees with the polling install's SQL, and its declaration names the type in words", () => {
    const installed = pollingInstallTypes();
    const prisma = prismaTypes(renderPrisma(polled()));
    const drizzle = drizzleTypes(renderDrizzle(polled()));
    for (const name of ANSWER_COLUMNS) {
      expect(prisma.get(name), name).toBe(installed.get(name));
      expect(drizzle.get(name), name).toBe(installed.get(name));
    }
    expect(renderDeclaration(polled())).toContain(
      "a probability, confidence or expected value is double precision;",
    );
  });

  it("types the numbers as number in the declaration, which names no type for a trigger install", () => {
    const declaration = renderDeclaration(onEngine("postgres"));
    for (const name of NUMBER_COLUMNS) {
      expect(declaration).toContain(`  ${name}: number | null;\n`);
    }
    expect(declaration).not.toMatch(/\breal\b|double precision/);
  });

  it("gives CockroachDB the same Drizzle builder, Prisma's Float @db.Float8 and the words double precision", () => {
    const drizzle = renderDrizzle(onEngine("cockroachdb"));
    for (const name of NUMBER_COLUMNS) {
      expect(drizzle).toContain(`: doublePrecision("${name}"),\n`);
    }
    expect(drizzle).not.toMatch(/\breal\b/);
    const prisma = renderPrisma(onEngine("cockroachdb"));
    for (const name of NUMBER_COLUMNS) {
      expect(prisma).toContain(`Float? @map("${name}") @db.Float8\n`);
    }
    expect(prisma).not.toContain("@db.Float4");
    expect(renderDeclaration(onEngine("cockroachdb"))).toContain(
      "a probability, confidence or expected value is double precision;",
    );
    // Postgres's own Prisma type is not CockroachDB's.
    expect(renderPrisma(onEngine("postgres"))).not.toContain("@db.Float8");
  });
});
