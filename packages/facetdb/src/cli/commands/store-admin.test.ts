import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { facetdb, noul, type ProjectConfig } from "../../config/index.ts";
import { type CapturedRun, CliError, runInProcess } from "../program.ts";
import {
  MARK_SEEN,
  MARK_TAKE,
  netStoreAdmin,
  openStore,
  STORE_RIGHTS_CHECK,
  storeRightsCheck,
} from "../store-door.ts";
import {
  CURRENT_STORE,
  createPgliteWorld,
  expectedStorePrivileges,
  listStorePrivileges,
  type PgliteWorld,
  postgresEngines,
  readingDatabaseUrl,
  resetPgliteWorld,
  type SqlConnect,
  StoreNotInstalledError,
  storeAtVersions,
} from "../testing.ts";
import { storeAdminUrl } from "./database.ts";
import { COMMANDS } from "./index.ts";

/**
 * The `--store-admin-url` flag without a real server (store-admin.db.test.ts has the two logins):
 * its help on both commands, the hidden ask, the strings refused before anything connects (another
 * kind of database, a password in the clear, a store shared with the source, another database), the
 * step and its grants as migrate prints them (PGlite, one superuser: the shape, not the rights),
 * the words without the flag, the worker's words for a store it may not bring up to date, doctor's
 * warning for each cause, and the net that keeps the string out of every error.
 */

const PROJECT_DIR = "/work/acme-store";
const LOGIN = "facetdb_store";
const PASSWORD = `Pl4nted'%@${"x".repeat(6)}`;
const STORE_URL = `postgres://${LOGIN}:store-login-pw@localhost:5432/store`;
const ADMIN_URL = `postgres://owner:${encodeURIComponent(PASSWORD)}@localhost:5432/store`;

const API_CONFIG: ProjectConfig = facetdb({
  model: "jev-1.14.0",
  sources: [{ name: "inbox", read: ["body"], questions: { spam: noul("Is it spam?") } }],
});

let world: PgliteWorld;

beforeAll(async () => {
  world = await createPgliteWorld();
});

afterEach(async () => {
  await world.client.query("drop schema if exists facetdb cascade");
  await world.client.query(`drop role if exists ${LOGIN}`);
  await resetPgliteWorld(world);
});

afterAll(async () => {
  await world.close();
});

/** Fails the test if anything connects: a refusal that must come first. */
const NO_CONNECT: SqlConnect = () => {
  throw new Error("nothing may connect before this refusal");
};

/**
 * PGlite behind both strings: the mark shows one database (`seen`) or two, and DATABASE_URL logs
 * in as `LOGIN`, while PGlite's one session is the admin's.
 */
function onPglite(seen: boolean): SqlConnect {
  return (url, options) => {
    const base = world.connect(url, options);
    const answer = (text: string) => {
      if (text === MARK_TAKE) {
        return Promise.resolve([{ taken: true }]);
      }
      if (text === MARK_SEEN) {
        return Promise.resolve([{ seen }]);
      }
      if (text === "select current_user::text as login" && url === STORE_URL) {
        return Promise.resolve([{ login: LOGIN }]);
      }
      return undefined;
    };
    return {
      ...base,
      query: (text, params) => answer(text) ?? base.query(text, params),
      transaction: (work) =>
        base.transaction((query) => work((text, params) => answer(text) ?? query(text, params))),
    };
  };
}

function run(
  argv: readonly string[],
  options: {
    readonly connect?: SqlConnect;
    readonly answers?: readonly string[];
    readonly config?: ProjectConfig;
    readonly env?: Readonly<Record<string, string>>;
  } = {},
): Promise<CapturedRun> {
  return runInProcess(
    argv,
    {
      projectDir: PROJECT_DIR,
      env: options.env ?? { DATABASE_URL: STORE_URL },
      loadConfig: () => Promise.resolve(options.config ?? API_CONFIG),
      engines: postgresEngines(world.connect),
      connect: options.connect ?? onPglite(true),
      random: () => 0.5,
      answers: options.answers ?? [],
    },
    COMMANDS,
  );
}

/** Nothing of the admin's password or string in what a run printed. */
function expectNoPassword(result: CapturedRun): void {
  const words = result.stdout + result.stderr;
  for (const form of [PASSWORD, encodeURIComponent(PASSWORD), ADMIN_URL, "Pl4nted"]) {
    expect(words).not.toContain(form);
  }
}

describe("--store-admin-url", () => {
  it("is on migrate's, uninstall's and users' help, with the hidden ask as the way to give it", async () => {
    for (const command of ["migrate", "uninstall"]) {
      const help = await run([command, "--help"]);
      const text = help.stdout.replace(/\s+/g, " ");
      expect(text).toContain("--store-admin-url [url]");
      expect(text).toContain(
        "for a store in a database of its own: its owner's connection string, which runs the store's SQL while DATABASE_URL's login keeps only the worker's rights. Give the flag alone to type it hidden (a value here stays in your shell history). Used once, never stored",
      );
    }
    const users = (await run(["users", "--help"])).stdout.replace(/\s+/g, " ");
    expect(users).toContain(
      "--store-admin-url [url] add, remove: the store owner's connection string, when DATABASE_URL's login only reads the accounts. Give the flag alone to type it hidden (a value here stays in your shell history). Used once, never stored",
    );
  });

  it("asks for the string with the input hidden when the flag is given alone or empty", async () => {
    for (const given of [true, "", "  "] as const) {
      const asked: { question: string; secret: boolean | undefined }[] = [];
      const url = await storeAdminUrl(
        {
          env: {},
          io: {
            stdout: () => undefined,
            stderr: () => undefined,
            answerable: () => Promise.resolve(true),
            prompt: (question, options) => {
              asked.push({ question, secret: options?.secret });
              return Promise.resolve(` ${ADMIN_URL} `);
            },
          },
        },
        given,
        false,
      );
      expect(url).toBe(ADMIN_URL);
      expect(asked).toEqual([
        {
          question: "Store admin connection string (used for this run only, never stored): ",
          secret: true,
        },
      ]);
    }
  });

  it("refuses an empty answer, another kind of database and a password in the clear before anything connects", async () => {
    const empty = await run(["migrate", "--store-admin-url"], {
      connect: NO_CONNECT,
      answers: [""],
    });
    expect(empty.code).toBe(1);
    expect(empty.stderr).toContain(
      "error: no store admin connection string was given; nothing was run\nfix: pass --store-admin-url alone and type the connection string of the store's owner when asked\nsee: https://docs.facetdb.dev/fix/store-admin-url",
    );

    const mysql = await run(["migrate", "--store-admin-url", "mysql://root:Pl4nted@db/store"], {
      connect: NO_CONNECT,
    });
    expect(mysql.code).toBe(1);
    expect(mysql.stderr).toContain(
      "error: the connection string given to --store-admin-url is not a Postgres one, and the FacetDB store is always a Postgres; nothing was connected",
    );
    expect(mysql.stderr).not.toContain("Pl4nted");

    const clear = `postgres://owner:${encodeURIComponent(PASSWORD)}@db.example.com:5432/store`;
    const plain = await run(["migrate", "--store-admin-url", clear], { connect: NO_CONNECT });
    expect(plain.code).toBe(1);
    expect(plain.stderr).toContain(
      "error: the connection string in --store-admin-url reaches db.example.com without TLS, so its password would travel in the clear; no connection was made",
    );
    expect(plain.stderr).toContain("https://docs.facetdb.dev/fix/admin-url-tls");
    expectNoPassword(plain);
  });

  it("refuses a store the source shares, before it asks for the string", async () => {
    const shared = facetdb({
      model: "jev-1.14.0",
      sources: [
        {
          name: "listings",
          database: "postgres://facetdb_worker:worker-pw@localhost:5432/app",
          table: "listings",
          read: ["title"],
          questions: { is_scam: noul("Is it a scam?") },
        },
      ],
    });
    const result = await run(
      [
        "migrate",
        "--admin-url",
        "postgres://admin:admin-pw@localhost:5432/app",
        "--store-admin-url",
      ],
      { config: readingDatabaseUrl(shared), env: {}, connect: NO_CONNECT },
    );
    expect(result.code).toBe(1);
    expect(result.prompts).toEqual([]);
    expect(result.stderr).toContain(
      "error: --store-admin-url is for a FacetDB store in a database of its own, and DATABASE_URL names the source's own database here, where the admin connection string runs the store's statements; nothing was run\nfix: run facetdb migrate without --store-admin-url",
    );
  });

  it("refuses a string that reaches another database than DATABASE_URL's, naming both and no password", async () => {
    const elsewhere = `postgres://owner:${encodeURIComponent(PASSWORD)}@127.0.0.1:5433/other`;
    const result = await run(["migrate", "--store-admin-url", elsewhere], {
      connect: onPglite(false),
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      "error: --store-admin-url reaches 127.0.0.1:5433/other, and DATABASE_URL names the FacetDB store on localhost:5432/store: two databases; nothing was run\nfix: give --store-admin-url a connection string to the database DATABASE_URL names, as a login that may create tables there (its owner)\nsee: https://docs.facetdb.dev/fix/store-admin-database",
    );
    expectNoPassword(result);
    expect(await world.client.query("select to_regnamespace('facetdb') is null as none")).toEqual([
      { none: true },
    ]);
  });

  it("prints the step with its grants before it runs, then grants exactly what the worker uses", async () => {
    await world.client.query(`create role ${LOGIN} login`);
    const dry = await run(["migrate", "--dry-run", "--store-admin-url"], { answers: [ADMIN_URL] });
    expect(dry.code, dry.stderr).toBe(0);
    expect(dry.stdout).toContain(
      "-- store: localhost:5432/store, as the --store-admin-url login\n",
    );
    for (const grant of [
      `revoke all on schema "facetdb" from "${LOGIN}"`,
      `grant usage on schema "facetdb" to "${LOGIN}"`,
      `grant select, insert on table\n  "facetdb"."question_set_versions",\n  "facetdb"."decisions"\n  to "${LOGIN}"`,
      `grant select, insert, update on table\n  "facetdb"."question_sets_in_force"\n  to "${LOGIN}"`,
      `grant select on table\n  "facetdb"."users",\n  "facetdb"."store_migrations"\n  to "${LOGIN}"`,
      `grant update ("answered_by") on table "facetdb"."question_set_versions" to "${LOGIN}"`,
      `grant update ("held_by", "probe_at") on table "facetdb"."question_set_versions" to "${LOGIN}"`,
      `grant usage, select on sequence "facetdb"."decisions_id_seq", "facetdb"."alert_history_id_seq", "facetdb"."webhook_outbox_id_seq", "facetdb"."runs_id_seq" to "${LOGIN}"`,
      `grant execute on function facetdb.reserve_usage(text, text, bigint, bigint, bigint, bigint) to "${LOGIN}"`,
      `revoke create on database "postgres" from "${LOGIN}"`,
    ]) {
      expect(dry.stdout).toContain(`${grant};\n`);
    }
    // The step's search path, pinned first, and the note, exactly true.
    expect(dry.stdout).toContain("begin;\n\nset local search_path = pg_catalog, pg_temp;\n\n");
    expect(dry.stdout).toContain(
      `note: after this step, DATABASE_URL's login (${LOGIN}) holds only the worker's rights in the store, and may create no table, schema, role or database (temporary tables aside)\n`,
    );
    expect(dry.stdout).toContain("Dry run: nothing was changed.");
    expectNoPassword(dry);

    const json = await run(["migrate", "--yes", "--json", "--store-admin-url", ADMIN_URL]);
    expect(json.code, json.stdout).toBe(0);
    expect(JSON.parse(json.stdout)).toMatchObject({
      ok: true,
      store: { applied: true, grantsTo: LOGIN, grants: true, handedOver: [] },
    });
    expectNoPassword(json);
    expect(await listStorePrivileges(world.client.query, LOGIN)).toEqual(expectedStorePrivileges());

    const again = await run(["migrate", "--yes", "--store-admin-url", ADMIN_URL]);
    expect(again.code, again.stderr).toBe(0);
    expect(again.stdout).toContain(
      `-- the FacetDB store is current, and DATABASE_URL's login (${LOGIN}) holds only the worker's rights in it: nothing to run\n`,
    );
  });

  it("without the flag, a login that may not create is told to use it", async () => {
    const behind = storeAtVersions(CURRENT_STORE.slice(0, -1), { mayCreate: false });
    const result = await run(["migrate", "--yes"], { connect: behind });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      "error: the login in DATABASE_URL may not create the store's tables in localhost:5432/store; nothing was run\nfix: run facetdb migrate --store-admin-url; DATABASE_URL's login needs no right to create\nsee: https://docs.facetdb.dev/fix/store-login",
    );
  });
});

describe("a store this login may not bring up to date", () => {
  it("stops every command that opens it with the migrate to run, never an unexpected error", async () => {
    const opened = openStore(
      () => Promise.reject(new StoreNotInstalledError(11)),
      "db.example.com/store",
    );
    await expect(opened).rejects.toThrow(CliError);
    const error = await opened.catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      code: "store-not-current",
      message:
        "the FacetDB store on db.example.com/store is at schema version 11, behind this FacetDB (12), and the login in DATABASE_URL may not create tables to bring it up to date; nothing was changed",
      fix: "run facetdb migrate as the store's owner (with --store-admin-url when the store has a database of its own), then run this command again",
    });
    await expect(
      openStore(() => Promise.reject(new StoreNotInstalledError(0)), "db/store"),
    ).rejects.toMatchObject({
      message:
        "the FacetDB store on db/store is not installed, and the login in DATABASE_URL may not create tables to bring it up to date; nothing was changed",
    });
  });
});

describe("doctor's store rights", () => {
  /** One right beyond the worker's, as the catalog query answers it. */
  const excess = (label: string, priv: string, holders: string | null = "facetdb_store") => ({
    label,
    priv,
    words: `${priv} on ${label}, held by ${holders ?? "a role it is a member of"}`,
    holders,
    fix: `revoke ${priv} on ${label} from ${holders ?? ""}`,
  });
  /** A store whose catalog says these of the login: its role, then what it may do beyond. */
  function rights(
    base: Record<string, unknown>,
    beyond: readonly ReturnType<typeof excess>[] = [],
  ): SqlConnect {
    return () => ({
      query: (text) =>
        Promise.resolve(
          text.includes("pg_catalog.aclexplode(")
            ? [...beyond]
            : [{ superuser: false, database: "store", owns_database: false, ...base }],
        ),
      transaction: () => Promise.reject(new Error("no transaction")),
      pipeline: () => Promise.reject(new Error("no pipeline")),
      close: () => Promise.resolve(),
    });
  }
  const check = (connect: SqlConnect) =>
    storeRightsCheck(connect, STORE_URL, { DATABASE_URL: STORE_URL }, (text) => text);
  const STORE_FIX = "run facetdb migrate --store-admin-url; it takes these back or says who must";
  const OWN_LOGIN =
    "give the worker its own login in DATABASE_URL, then run facetdb migrate --store-admin-url";
  const warned = (detail: string, fix: string) => ({
    name: STORE_RIGHTS_CHECK,
    status: "warn",
    detail,
    fix,
  });

  it("says nothing for a login that only uses the tables", async () => {
    expect(await check(rights({}))).toBeUndefined();
  });

  it("warns, never fails, for each cause, with what to run", async () => {
    expect(await check(rights({}, [excess("database", "CREATE")]))).toEqual(
      warned(
        "DATABASE_URL's login may create schemas in store; the worker needs only the store's tables",
        STORE_FIX,
      ),
    );
    // Before Postgres 15 PUBLIC may create in `public`: said, with no promise the step fixes it.
    expect(
      await check(
        rights({}, [
          excess("schema public", "CREATE", "PUBLIC"),
          excess("schema facetdb", "CREATE"),
        ]),
      ),
    ).toEqual(
      warned(
        "DATABASE_URL's login may create tables in schemas facetdb and public; the worker needs only the store's tables",
        STORE_FIX,
      ),
    );
    expect(
      (
        await check(
          rights({}, [
            excess("table decisions", "OWNER"),
            excess("table runs", "OWNER"),
            excess("table decisions", "TRUNCATE"),
          ]),
        )
      )?.detail,
    ).toBe(
      "DATABASE_URL's login owns 2 of the store's objects; the worker needs only the store's tables",
    );
    expect(
      (await check(rights({}, [excess("table decisions", "TRUNCATE", "reporting")])))?.detail,
    ).toBe(
      "DATABASE_URL's login holds 1 right the worker does not use; the worker needs only the store's tables",
    );
    expect(
      await check(
        rights({}, [
          excess("role", "CREATEROLE"),
          excess("role", "CREATEDB"),
          excess("role", "REPLICATION"),
        ]),
      ),
    ).toEqual(
      warned(
        "DATABASE_URL's login may create roles, may create databases and may replicate the database; the worker needs only the store's tables",
        OWN_LOGIN,
      ),
    );
    expect(await check(rights({ superuser: true }))).toEqual(
      warned("DATABASE_URL's login is a superuser, far more than the worker needs", OWN_LOGIN),
    );
    expect(await check(rights({}, [excess("role", "SUPERUSER", "postgres")]))).toEqual(
      warned("DATABASE_URL's login is a superuser, far more than the worker needs", OWN_LOGIN),
    );
    expect(await check(rights({ owns_database: true }, [excess("database", "CREATE")]))).toEqual(
      warned(
        "DATABASE_URL's login owns the database store; the worker needs only the store's tables",
        OWN_LOGIN,
      ),
    );
  });

  it("says it could not tell when the catalog cannot be read, with no secret in the words", async () => {
    const failing: SqlConnect = () => ({
      query: () => Promise.reject(new Error(`permission denied: ${STORE_URL}`)),
      transaction: () => Promise.reject(new Error("no transaction")),
      pipeline: () => Promise.reject(new Error("no pipeline")),
      close: () => Promise.resolve(),
    });
    const result = await check(failing);
    expect(result).toMatchObject({ name: STORE_RIGHTS_CHECK, status: "warn" });
    expect(result?.detail).toContain(
      "could not tell what DATABASE_URL's login may do: permission denied:",
    );
    expect(result?.detail).not.toContain("store-login-pw");
  });
});

describe("the net over a run given --store-admin-url", () => {
  it("hides the string and its password in every form, from FacetDB's words and a driver's", () => {
    const quoting = [ADMIN_URL, PASSWORD, encodeURIComponent(PASSWORD), JSON.stringify(PASSWORD)];
    const own = netStoreAdmin(
      new CliError("store-admin-url", `said ${quoting.join(" ")}`, `fix ${PASSWORD}`),
      ADMIN_URL,
    );
    expect(own).toBeInstanceOf(CliError);
    const raw = netStoreAdmin(new Error(`driver ${quoting.join(" ")}`), ADMIN_URL);
    for (const error of [own, raw]) {
      const words = `${(error as Error).message} ${error instanceof CliError ? error.fix : ""}`;
      expect(words).not.toContain("Pl4nted");
      expect(words).toContain("[hidden]");
    }
    expect((own as CliError).code).toBe("store-admin-url");
  });
});
