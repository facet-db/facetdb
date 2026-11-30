import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  DOCTOR_CHECKS_BY_AREA,
  FIX_AREAS,
  FIX_CODES,
  FIX_CODES_BY_AREA,
  type FixArea,
  OTHER_DOCS_PAGES,
} from "../index.ts";

/**
 * The table of docs pages on its own, its shape and its data. The other half, the scan of the
 * CLI's, core's and each engine's sources that fails when one makes a code this table lacks (or the
 * table holds one nothing makes), lives in packages/facetdb/src/cli/fix-pages-scan.test.ts, the
 * package that depends on every scanned one, so a change to any of them runs it; core depends on
 * none.
 */

const tableCodes = Object.keys(FIX_CODES);
const areaOf = (code: string): FixArea | undefined =>
  (FIX_CODES as Readonly<Record<string, FixArea>>)[code];

describe("the table of docs pages (fix-pages.ts)", () => {
  it("holds each code once, and writes no doctor code but by its check's name", () => {
    const listed = [
      ...Object.values(DOCTOR_CHECKS_BY_AREA).flatMap((names) =>
        names.map((name) => `doctor-${name}`),
      ),
      ...Object.values(FIX_CODES_BY_AREA).flat(),
    ];
    expect(listed.filter((code, index) => listed.indexOf(code) !== index)).toEqual([]);
    expect(tableCodes).toHaveLength(listed.length);
    expect(
      Object.values(FIX_CODES_BY_AREA)
        .flat()
        .filter((code) => code.startsWith("doctor-")),
    ).toEqual([]);
  });

  it("spells each code as lower-case words joined by hyphens", () => {
    expect(tableCodes.filter((code) => !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(code))).toEqual([]);
  });

  it("puts each code and page in one of the sixteen areas, each with its number", () => {
    expect(Object.keys(FIX_AREAS)).toHaveLength(16);
    expect(Object.values(FIX_AREAS).every((n) => Number.isInteger(n) && n > 0)).toBe(true);
    const areas = Object.keys(FIX_AREAS);
    expect(
      [...Object.values(FIX_CODES), ...Object.values(OTHER_DOCS_PAGES)].filter(
        (area) => !areas.includes(area),
      ),
    ).toEqual([]);
  });

  it("derives doctor-<name> for every doctor check name, grants among them", () => {
    for (const [area, names] of Object.entries(DOCTOR_CHECKS_BY_AREA)) {
      for (const name of names) {
        expect(areaOf(`doctor-${name}`)).toBe(area);
      }
    }
    expect(areaOf("doctor-grants")).toBe("doctor");
  });

  it("holds the two other docs pages under engines and reference", () => {
    expect(OTHER_DOCS_PAGES).toEqual({ databases: "engines", config: "reference" });
  });

  it("holds no studio door's code", () => {
    expect(areaOf("config_unreadable")).toBeUndefined();
    expect(areaOf("nothing-to-install")).toBeUndefined();
  });

  it("is data with no import, exported through core's barrel", () => {
    const text = readFileSync(new URL("./fix-pages.ts", import.meta.url), "utf8");
    const file = ts.createSourceFile("fix-pages.ts", text, ts.ScriptTarget.Latest, true);
    const behaviour = file.statements.filter(
      (statement) =>
        ts.isImportDeclaration(statement) ||
        ts.isFunctionDeclaration(statement) ||
        ts.isClassDeclaration(statement),
    );
    expect(behaviour.map((statement) => statement.getText(file))).toEqual([]);
    for (const value of [
      FIX_AREAS,
      FIX_CODES,
      FIX_CODES_BY_AREA,
      DOCTOR_CHECKS_BY_AREA,
      OTHER_DOCS_PAGES,
    ]) {
      expect(typeof value).toBe("object");
      expect(Object.values(value).some((entry) => typeof entry === "function")).toBe(false);
    }
  });
});
