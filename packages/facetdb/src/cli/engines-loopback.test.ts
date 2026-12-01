import type { DatabaseEngine, EngineTarget } from "@facetdb/core";
import { FakeEngine } from "@facetdb/core/testing";
import { connectionOf, openLibsql } from "@facetdb/sqlite/libsql";
import { describe, expect, it } from "vitest";
import { DATABASES_PAGE, engineFor, lazyEngine, localLibsql } from "./engines.ts";
import { processDeps } from "./main.ts";
import { CliError, type EngineEntry } from "./program.ts";

/**
 * A plain `http:` or `https:` URL to this machine names no engine (the libSQL engine takes one only
 * with `turso.io` or `libsql` in the host), and is most likely a local libSQL server: the
 * unknown-scheme fix says how one is written, keeping the user's host and port and nothing else of
 * the string. Any other URL keeps today's words.
 */

const fake = (key: string, schemes: readonly string[]): EngineEntry =>
  lazyEngine(key, () => Promise.resolve<DatabaseEngine>(new FakeEngine({ name: key, schemes })));

const ENTRIES: readonly EngineEntry[] = [
  fake("postgres", ["postgres", "postgresql"]),
  fake("libsql", ["libsql"]),
];

/** Today's fix, word for word. */
const TODAY = `use a connection string one of those engines reads; the databases FacetDB connects to, and the scheme each one's string starts with, are at ${DATABASES_PAGE}`;

async function refusal(entries: readonly EngineEntry[], url: string): Promise<CliError> {
  const error = await engineFor(entries, url).then(
    () => undefined,
    (caught: unknown) => caught,
  );
  if (!(error instanceof CliError)) {
    throw new Error(`expected a CliError, got ${String(error)}`);
  }
  return error;
}

/** The source the libSQL engine is asked about. */
const TARGET: EngineTarget = {
  project: { id: "proj_listings", name: "Listings" },
  source: "listings",
  table: "listings",
  storage: "inline",
  onChange: "reset",
  questionSet: { questions: [], read: ["title"], model: "jev-1.14.0", thresholds: {} },
};

/**
 * Whether the libSQL engine takes a form as it would connect with it: FacetDB's own reading of the
 * URL (`connectionOf`), then the driver's (`openLibsql` hands it to @libsql/client, whose config
 * parser refuses a bad form when the client is made, before any request).
 */
async function engineTakes(form: string): Promise<void> {
  const connection = connectionOf(TARGET, form, {}, false);
  if ("code" in connection) {
    throw new Error(`refused (${connection.code}): ${connection.message}`);
  }
  await openLibsql({ url: connection.server.url }).close();
}

describe("an http: URL to this machine is told the libSQL form", () => {
  it.each([
    ["http://127.0.0.1:8080", "libsql://127.0.0.1:8080?tls=0"],
    ["http://localhost:9000", "libsql://localhost:9000?tls=0"],
    ["HTTP://LocalHost:9000/some/path", "libsql://localhost:9000?tls=0"],
    ["http://[::1]:8080", "libsql://[::1]:8080?tls=0"],
    // No port given: URL drops a default one, and the client needs it written with ?tls=0.
    ["http://[::1]", "libsql://[::1]:80?tls=0"],
    ["http://localhost", "libsql://localhost:80?tls=0"],
    ["http://127.0.0.1:80", "libsql://127.0.0.1:80?tls=0"],
    ["http://127.0.0.1:8080/", "libsql://127.0.0.1:8080?tls=0"],
    ["https://127.0.0.1:8443", "libsql://127.0.0.1:8443"],
    ["https://localhost", "libsql://localhost:443"],
    ["  http://127.0.0.1:8080  ", "libsql://127.0.0.1:8080?tls=0"],
  ])("%s: %s, a form the libSQL engine and its driver take", async (url, form) => {
    const error = await refusal(ENTRIES, url);
    expect(error.code).toBe("unknown-scheme");
    expect(error.fix).toBe(
      `a libSQL server on this machine is written ${form}; otherwise ${TODAY}`,
    );
    await engineTakes(form);
  });

  it("the driver's parser is the check: the form without a port is refused there", async () => {
    await expect(engineTakes("libsql://localhost?tls=0")).rejects.toThrow(/port/i);
  });

  it("never echoes a user, a password, a path or a token from the URL", async () => {
    const error = await refusal(
      ENTRIES,
      "http://admin:hunter2-password@127.0.0.1:8080/db-path?authToken=planted-token#frag",
    );
    expect(error.fix).toBe(
      `a libSQL server on this machine is written libsql://127.0.0.1:8080?tls=0; otherwise ${TODAY}`,
    );
    for (const secret of ["admin", "hunter2-password", "db-path", "planted-token", "frag"]) {
      expect(`${error.message} ${error.fix}`).not.toContain(secret);
    }
  });

  it("is said by the engines main.ts registers", async () => {
    const error = await refusal(processDeps().engines, "http://localhost:8080");
    expect(error.fix).toContain(
      "a libSQL server on this machine is written libsql://localhost:8080?tls=0",
    );
  });
});

describe("any other URL keeps today's words", () => {
  it.each([
    "http://example.com",
    "http://example.com:8080",
    "https://db.example.com",
    "http://127.0.0.1.evil.com:8080",
    "http://localhost.evil.com",
    "http://sqld.localhost:8080",
    "http://10.0.0.5:8080",
    "redis://127.0.0.1:6379",
  ])("%s", async (url) => {
    const error = await refusal(ENTRIES, url);
    expect(error.code).toBe("unknown-scheme");
    expect(error.fix).toBe(TODAY);
    expect(localLibsql(url)).toBeUndefined();
  });

  it("and so does a loopback URL where no libSQL engine is registered", async () => {
    const error = await refusal(ENTRIES.slice(0, 1), "http://127.0.0.1:8080");
    expect(error.fix).toBe(TODAY);
  });
});
