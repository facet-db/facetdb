import {
  type DoctorCheck,
  type DoctorCheckName,
  FIX_CODES,
  type FixCode,
  OTHER_DOCS_PAGES,
  type Refusal,
} from "@facetdb/core";
import { describe, expect, expectTypeOf, it } from "vitest";
import { PluginHostError, type PluginRefusal } from "../plugin/index.ts";
import { DATABASES_PAGE } from "./engines.ts";
import { createLinks } from "./links.ts";
import {
  asCliError,
  CliError,
  DOCS_FIX_URL,
  docsLink,
  docsPage,
  EXIT_USAGE,
  formatError,
} from "./program.ts";

/**
 * Every code a docs link can print is typed as a code of the one table (core's
 * contracts/fix-pages.ts), so the typecheck finds a code the table lacks where it is written. The
 * scan of the sources (fix-pages-scan.test.ts) keeps the table and the code agreeing; this file
 * holds what the types alone promise, and the links they print, unchanged.
 */

const inTable = (code: string): boolean => Object.hasOwn(FIX_CODES, code);

/** Every `PluginRefusal`, once: an object literal of this type names each and no other. */
const PLUGIN_REFUSALS: Readonly<Record<PluginRefusal, true>> = {
  "plugin-not-installed": true,
  "plugin-invalid": true,
  "plugin-core-version": true,
  "plugin-named-twice": true,
  "plugin-secret-literal": true,
  "plugin-variable-unset": true,
  "plugin-settings": true,
  "plugin-no-channel": true,
  "channel-where": true,
  "channel-quiet-zone": true,
  "plugin-no-action": true,
  "action-settings": true,
  "plugin-no-source": true,
  "source-settings": true,
};

describe("every code a docs link prints is the table's", () => {
  it("links each alert with no studio to a fix page of the table", () => {
    const links = createLinks({ configured: undefined, served: () => undefined });
    const fallbacks = [
      links.worker(),
      links.model(),
      links.backfill(),
      links.access(),
      links.stopped(),
      links.feedLost(),
      links.gaveUp("action"),
      links.gaveUp("webhook"),
      links.credential(),
      links.alerts(),
      links.spendingCap(),
      links.questionSet("listings"),
    ];
    expect(fallbacks.filter((link) => !link.startsWith(DOCS_FIX_URL))).toEqual([]);
    expect(
      fallbacks.map((link) => link.slice(DOCS_FIX_URL.length)).filter((code) => !inTable(code)),
    ).toEqual([]);
    // A record's page and a filtered list have no docs page: absent with no studio.
    expect(links.record("listings", "1001")).toBeUndefined();
    expect(links.list("listings", "today")).toBeUndefined();
  });

  it("holds usage, unexpected and every PluginRefusal", () => {
    expect(inTable("usage")).toBe(true);
    expect(asCliError(new Error("boom")).code).toBe("unexpected");
    expect(inTable("unexpected")).toBe(true);
    expect(Object.keys(PLUGIN_REFUSALS).filter((code) => !inTable(code))).toEqual([]);
    expectTypeOf<PluginRefusal>().toExtend<FixCode>();
  });

  it("prints a CliError's page as https://docs.facetdb.dev/fix/<code>, as before", () => {
    const error = new CliError("worker-login", "the worker cannot log in", "set its password");
    expect(formatError(error)).toBe(
      "error: the worker cannot log in\nfix: set its password\nsee: https://docs.facetdb.dev/fix/worker-login\n",
    );
    expect(docsLink("usage")).toBe("https://docs.facetdb.dev/fix/usage");
    const name: DoctorCheckName = "grants";
    expect(docsLink(`doctor-${name}`)).toBe("https://docs.facetdb.dev/fix/doctor-grants");
  });

  it("builds the two other pages from the table's names, at the addresses they had", () => {
    expect(Object.keys(OTHER_DOCS_PAGES).sort()).toEqual(["config", "databases"]);
    expect(DATABASES_PAGE).toBe("https://docs.facetdb.dev/databases");
    expect(docsPage("config")).toBe("https://docs.facetdb.dev/config");
  });

  it("does not compile a code the table lacks, wherever a code is typed", () => {
    // Each line below is a type error the compiler must report: `tsc` fails on an unused
    // `@ts-expect-error`, so a type widened back to `string` fails the typecheck.
    // @ts-expect-error -- "no-such-page" is not a code of the table.
    const outside: FixCode = "no-such-page";
    // @ts-expect-error -- a CliError's code is the table's.
    const thrown = new CliError("no-such-page", "words", "fix", EXIT_USAGE);
    // @ts-expect-error -- docsLink takes only the table's codes.
    const link = docsLink("no-such-page");
    // @ts-expect-error -- docsPage takes only the table's other pages.
    const page = docsPage("no-such-page");
    // @ts-expect-error -- an engine's refusal carries a code of the table.
    const refusal: Refusal = { code: "no-such-page", message: "words", fix: "fix" };
    // @ts-expect-error -- a doctor check is named by the table, so `doctor-<name>` is its code.
    const check: DoctorCheck = { name: "no-such-check", status: "ok", detail: "words" };
    const unnamed: string = "no-such-check";
    // @ts-expect-error -- `doctor-${…}` of any string is no code of the table.
    const derived = docsLink(`doctor-${unnamed}`);
    // A PluginHostError's code is a PluginRefusal, each of them the table's (the `toExtend<FixCode>`
    // above, and `TableCodes` where the union is declared).
    // @ts-expect-error -- a plugin host's refusal outside the table does not compile.
    const plugin = new PluginHostError("no-such-page", "words", "fix");
    // The values exist at run time all the same; none of them is a code the table holds.
    expect(
      [outside, thrown.code, refusal.code, check.name, plugin.code].filter((code) => inTable(code)),
    ).toEqual([]);
    expect(link).toBe("https://docs.facetdb.dev/fix/no-such-page");
    expect(page).toBe("https://docs.facetdb.dev/no-such-page");
    expect(derived).toBe("https://docs.facetdb.dev/fix/doctor-no-such-check");
  });
});
