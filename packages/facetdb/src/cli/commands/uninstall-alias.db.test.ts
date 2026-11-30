import {
  connectPostgres,
  createPostgresEngine,
  migrate,
  type SqlClient,
  type SqlConnect,
} from "@facetdb/postgres";
import { createScratchDatabase, type ScratchDatabase } from "@facetdb/postgres/testing";
import { afterAll, describe, expect, it } from "vitest";
import { facetdb, noul, type ProjectConfig } from "../../config/index.ts";
import { lazyEngine } from "../engines.ts";
import { runInProcess } from "../program.ts";
import { askSameDatabase, MARK_SEEN } from "../store-door.ts";
import { sourceIdOf } from "../testing.ts";
import { COMMANDS } from "./index.ts";

/**
 * On a real Postgres: whether the source's database is the store DATABASE_URL names is shown by a
 * mark only one live database can see (a transaction-level advisory lock the source takes and the
 * store looks for), never read from the strings or from anything a copy carries. One database under
 * two strings (127.0.0.1 and localhost) sees the mark: the shared store's plan and words. Two
 * databases of one server do not, and neither does a copy made from the source's (`create database
 * … template …`: the same system identifier, the same content): the other store's plan, whose
 * `--purge` runs the store part where DATABASE_URL points. The mark is gone afterwards on every
 * path.
 */

const PASSWORD = "a-long-random-password-for-uninstall-alias";
const PROJECT_DIR = "/work/listings-market";
const PROJECT = { id: "listings-market", name: "listings-market" };
const LOG_ID = sourceIdOf(PROJECT.id, "listings");

/** A database name as SQL (the scratch names are this suite's own: letters, digits and `_`). */
const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`;

const scratches: ScratchDatabase[] = [];
const clients: SqlClient[] = [];
/** Databases made by `template` from a scratch one, dropped with it. */
const copies: { readonly of: ScratchDatabase; readonly name: string }[] = [];

afterAll(async () => {
  for (const client of clients) {
    await client.close();
  }
  for (const copy of copies) {
    await copy.of.admin(`drop database if exists ${quoteIdent(copy.name)} with (force)`);
  }
  for (const scratch of scratches) {
    await scratch.drop();
  }
});

function client(url: string): SqlClient {
  const opened = connectPostgres(url, { max: 1 });
  clients.push(opened);
  return opened;
}

/** A scratch database with the store and the listings install in it, as a shared-store migrate leaves them. */
async function installed(): Promise<ScratchDatabase> {
  const scratch = await createScratchDatabase();
  scratches.push(scratch);
  const admin = connectPostgres(scratch.url);
  try {
    await admin.query("create table public.listings (id text primary key, title text)");
  } finally {
    await admin.close();
  }
  const result = await migrate({
    adminUrl: scratch.url,
    print: () => undefined,
    plan: {
      source: { table: "listings" },
      questionSet: {
        questions: [
          { type: "noul", name: "is_scam", instructions: "Is it a scam?", stakes: "low" },
        ],
        read: ["title"],
        model: "jev-1.14.0",
        thresholds: {},
      },
      project: PROJECT,
      workerPassword: PASSWORD,
      roleSuffix: scratch.roleSuffix,
    },
  });
  if (!result.ok) {
    throw new Error(result.reason);
  }
  return scratch;
}

/** The string with another host that reaches the same server. */
function viaLocalhost(url: string): string {
  const other = new URL(url);
  expect(other.hostname).toBe("127.0.0.1");
  other.hostname = "localhost";
  return other.toString();
}

/** A string of the same server for another database. */
function withDatabase(url: string, name: string): string {
  const other = new URL(url);
  other.pathname = `/${name}`;
  return other.toString();
}

/** facetdb uninstall on the source `scratch`, with DATABASE_URL `storeUrl`. */
function run(
  scratch: ScratchDatabase,
  storeUrl: string,
  argv: readonly string[],
  answers: readonly string[] = [],
) {
  const made = facetdb({
    model: "jev-1.14.0",
    sources: [
      {
        name: "listings",
        database: scratch.as(scratch.workerRole, PASSWORD),
        table: "listings",
        read: ["title"],
        questions: { is_scam: noul("Is it a scam?") },
      },
    ],
  });
  // The source on its own variable, as the loader makes of `database: process.env.LISTINGS_URL`.
  const config: ProjectConfig = {
    ...made,
    sources: made.sources.map((source) => ({ ...source, databaseEnv: "LISTINGS_URL" })),
  };
  return runInProcess(
    [...argv, "--admin-url", scratch.url],
    {
      projectDir: PROJECT_DIR,
      env: { DATABASE_URL: storeUrl },
      loadConfig: () => Promise.resolve(config),
      engines: [
        lazyEngine("postgres", () =>
          Promise.resolve(
            createPostgresEngine({
              connect: connectPostgres,
              pgHost: undefined,
              roleSuffix: scratch.roleSuffix,
            }),
          ),
        ),
      ],
      connect: connectPostgres,
      random: Math.random,
      answers,
    },
    COMMANDS,
  );
}

/**
 * The advisory locks held in the scratch database now, anyone's (another suite's on the shared
 * server are in its own database): the mark must never outlive its ask.
 */
async function advisoryLocks(scratch: ScratchDatabase): Promise<number> {
  const rows = await client(scratch.url).query(
    `select count(*)::int as n from pg_catalog.pg_locks
      where locktype = 'advisory'
        and database = (select oid from pg_catalog.pg_database where datname = current_database())`,
  );
  return Number(rows[0]?.["n"]);
}

describe("one database under two connection strings", () => {
  it("sees the mark, and is planned and worded as the shared store", async () => {
    const scratch = await installed();
    const store = viaLocalhost(scratch.url);
    expect(await askSameDatabase(connectPostgres, Math.random, scratch.url, store)).toEqual({
      kind: "same",
    });
    const dry = await run(scratch, store, ["uninstall", "--dry-run"]);
    expect(dry.code, dry.stderr).toBe(0);
    // One script, the shared store's: no store part, no source header, no other store's words.
    expect(dry.stdout).not.toContain("-- store:");
    expect(dry.stdout).not.toContain("-- source listings:");
    expect(dry.stdout).not.toContain("other than the one DATABASE_URL names");
    expect(dry.stdout).not.toContain("drop them by hand");
    expect(dry.stdout).toContain(
      "the FacetDB store tables (no project, source, credential, API key, installed table or pending delivery is left): facetdb.api_keys,",
    );
    expect(dry.stdout).toMatch(/ and facetdb\.projects[.;]/);

    const real = await run(scratch, store, ["uninstall", "--purge"], [PROJECT.name]);
    expect(real.code, real.stderr).toBe(0);
    expect(real.stdout).not.toContain("other than the one DATABASE_URL names");
    expect(real.stdout).toContain("the facetdb schema, now empty");
    expect(
      await client(scratch.url).query("select to_regnamespace('facetdb') is null as gone"),
    ).toEqual([{ gone: true }]);
    expect(await advisoryLocks(scratch)).toBe(0);
  });
});

describe("two databases", () => {
  it("of one server with different names: the mark is not seen, and the plan is the other store's", async () => {
    const scratch = await installed();
    const elsewhere = await createScratchDatabase();
    scratches.push(elsewhere);
    expect(await askSameDatabase(connectPostgres, Math.random, scratch.url, elsewhere.url)).toEqual(
      { kind: "different" },
    );
    const dry = await run(scratch, elsewhere.url, ["uninstall", "--dry-run"]);
    expect(dry.code, dry.stderr).toBe(0);
    expect(dry.stdout).toContain(
      "the FacetDB store tables (a FacetDB store other than the one DATABASE_URL names left them here,",
    );
    expect(await advisoryLocks(scratch)).toBe(0);
  });

  it("a copy of the source's database (same system identifier, same content): not seen; --purge runs the store part where DATABASE_URL points", async () => {
    const scratch = await installed();
    // A logged source, registered: the store in the source's database is in use, so its tables stay.
    const admin = connectPostgres(scratch.url);
    try {
      await admin.query(
        "insert into facetdb.sources (id, project_id, name, kind) values ($1, $2, 'listings', 'plugin')",
        [LOG_ID, PROJECT.id],
      );
      for (const key of ["r1", "r2"]) {
        await admin.query(
          `insert into facetdb.decisions (source_id, record_key, kind, version, state_hash, model, answers, usage, at)
           values ($1, $2, 'answer', 1, 'h', 'jev-1.14.0', '{}', '{}', now())`,
          [LOG_ID, key],
        );
      }
    } finally {
      // A template may have no open connection while it is copied.
      await admin.close();
    }
    // The store moved by a copy: the closest one server gets to a restored base backup.
    const copyName = `${scratch.name}_copy`;
    await scratch.admin(
      `create database ${quoteIdent(copyName)} template ${quoteIdent(scratch.name)}`,
    );
    copies.push({ of: scratch, name: copyName });
    const copyUrl = withDatabase(scratch.url, copyName);
    // What the round-2 check read is one: the copy carries initdb's system identifier.
    const identity = async (url: string) =>
      (
        await client(url).query(
          "select (select system_identifier::text from pg_control_system()) as system",
        )
      )[0]?.["system"];
    expect(await identity(copyUrl)).toBe(await identity(scratch.url));
    expect(await askSameDatabase(connectPostgres, Math.random, scratch.url, copyUrl)).toEqual({
      kind: "different",
    });

    const purge = await run(scratch, copyUrl, ["uninstall", "--purge"], [PROJECT.name]);
    expect(purge.code, purge.stderr).toBe(0);
    // The other store's plan: the store part under its header, on DATABASE_URL's database.
    expect(purge.stdout).toContain(`-- store: 127.0.0.1:5432/${copyName}\n`);
    expect(purge.stdout).toContain("other than the one DATABASE_URL names");
    // The log it says it purged is the one DATABASE_URL's database held, counted there.
    expect(purge.stdout).toContain("the decision log of source listings (2 decisions");
    const decisions = async (url: string) =>
      Number(
        (
          await client(url).query(
            "select count(*)::int as n from facetdb.decisions where source_id = $1",
            [LOG_ID],
          )
        )[0]?.["n"],
      );
    // Purged where DATABASE_URL points, and only there: the source's copy of the old log stays,
    // as its plan said (kept, in use).
    expect(await decisions(copyUrl)).toBe(0);
    expect(await decisions(scratch.url)).toBe(2);
    expect(await advisoryLocks(scratch)).toBe(0);
  });
});

describe("the mark never outlives its ask", () => {
  it("is gone on every path: seen, not seen, the store's look failing, the store unreachable", async () => {
    const scratch = await installed();
    const elsewhere = await createScratchDatabase();
    scratches.push(elsewhere);
    // While the look runs, the source's mark is held, and the store sees it in pg_locks.
    let heldDuringLook = -1;
    const watching: SqlConnect = (url, options) => {
      const inner = connectPostgres(url, options);
      return {
        ...inner,
        query: async (text, params) => {
          if (text === MARK_SEEN) {
            heldDuringLook = await advisoryLocks(scratch);
          }
          return inner.query(text, params);
        },
      };
    };
    expect(
      await askSameDatabase(watching, Math.random, scratch.url, viaLocalhost(scratch.url)),
    ).toEqual({ kind: "same" });
    expect(heldDuringLook).toBe(1);
    expect(await advisoryLocks(scratch)).toBe(0);

    expect(await askSameDatabase(watching, Math.random, scratch.url, elsewhere.url)).toEqual({
      kind: "different",
    });
    expect(await advisoryLocks(scratch)).toBe(0);

    // The store's side throws while the mark is held.
    const failing: SqlConnect = (url, options) => {
      const inner = connectPostgres(url, options);
      return url !== elsewhere.url
        ? inner
        : {
            ...inner,
            query: (text, params) =>
              text === MARK_SEEN
                ? Promise.reject(
                    Object.assign(new Error("canceling statement due to statement timeout"), {
                      code: "57014",
                    }),
                  )
                : inner.query(text, params),
          };
    };
    const failed = await askSameDatabase(failing, Math.random, scratch.url, elsewhere.url);
    expect(failed).toEqual({
      kind: "unknown",
      why: expect.stringContaining(
        "could not be asked (canceling statement due to statement timeout)",
      ),
    });
    expect(await advisoryLocks(scratch)).toBe(0);

    // No server where DATABASE_URL points.
    const nowhere = new URL(scratch.url);
    nowhere.port = "1";
    const unreachable = await askSameDatabase(
      connectPostgres,
      Math.random,
      scratch.url,
      nowhere.toString(),
    );
    expect(unreachable).toEqual({
      kind: "unknown",
      why: "127.0.0.1:1/" + scratch.name + " could not be asked (it could not be reached)",
    });
    expect(await advisoryLocks(scratch)).toBe(0);
  });
});
