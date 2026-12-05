import type {
  Connector,
  EnginePlan,
  EngineTarget,
  OpenConnector,
  OpenOptions,
  PlanResult,
  QuestionSet,
  RecordDecision,
  RecordKey,
  StateValue,
} from "@facetdb/core";
import {
  CONTRACT_PROBABILITIES_QUESTION,
  CONTRACT_QUESTIONS,
  FakeClock,
  runConnectorContract,
} from "@facetdb/core/testing";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createPollingConnector, queuedMarkRun, RESTART_RETRIES } from "../connector/index.ts";
import type { PollingClient, PollingConnect, PollingQuery, SqlDialect } from "../dialect/index.ts";
import { pollingEngine } from "../engine/index.ts";
import { memoryCursors, plainDialect, serverUrl, skipUnless } from "../testing/index.ts";
import { cockroachDialect, connectCockroach, postgresWireEngine } from "./cockroach.ts";
import { securedNode } from "./cockroach-node.ts";

/**
 * The CockroachDB dialect on a real node: the CockroachDB 24.3 container of
 * scripts/test-databases.sh, started `--insecure`, with its default settings, in a scratch database
 * of this file's. The listings fixture is installed by the polling engine's plan as `facetdb
 * migrate` runs it, then the worker login's connector watches it, doctor checks it, uninstall
 * removes every column and the mark; the connector contract runs on a table of its own (no peer: a
 * polling queue is one worker's), and a `postgres://` URL to the same node is told apart by
 * version(). Every statement the engine sends is recorded: none of Postgres's own (`lock table`,
 * its `set local lock_timeout`, a `do` block, a column-level grant, the catalogs CockroachDB lacks)
 * reaches it; the groups' own `set local autocommit_before_ddl` is CockroachDB's.
 *
 * The node runs without TLS and without passwords, so the URLs are this machine's (the loopback
 * rule) and the calls pass `allowInsecure` as the CLI's --allow-insecure would; a login is made
 * without a password there, which the install's own login statement cannot do (it binds one). Where
 * COCKROACH_URL asks for TLS with a password (`securedNode`: a CockroachDB Cloud cluster), no call
 * passes `allowInsecure`, the install's own login statement makes the worker with its password, and
 * the worker connects over TLS with it; the insecure container keeps the path above.
 */

const SCRATCH = "facetdb_t076";
const PROJECT = { id: "proj_listings", name: "Listings" };
const PASSWORD = "facetdb-worker-test-password";
const START = Date.parse("2026-11-04T09:00:00.000Z");

const listings: QuestionSet = {
  questions: [
    { type: "noul", name: "is_scam", instructions: "Is this listing a scam?", stakes: "high" },
  ],
  read: ["title", "description"],
  model: "jev-1.14.0",
  thresholds: {},
};

const target: EngineTarget = {
  project: PROJECT,
  source: "listings",
  table: "listings",
  storage: "inline",
  onChange: "reset",
  questionSet: listings,
  urlVariable: "LISTINGS_URL",
};

const OWNED = [
  "is_scam",
  "is_scam_probability",
  "facetdb_status",
  "facetdb_updated_at",
  "facetdb_reviewed",
  "facetdb_state_hash",
];

/**
 * A fake clock whose sleep also lets the event loop turn, so a watch loop that "sleeps" between
 * polls cannot starve the I/O the test and the server wait on.
 */
class TurningClock extends FakeClock {
  override async sleep(ms: number): Promise<void> {
    await super.sleep(ms);
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

/**
 * The server's URL with the scratch database as its path, as the given login, with `password` in
 * place of the server's where one is given (the worker's, on a secure node).
 */
function urlOf(server: string, login?: string, scheme = "cockroachdb", password?: string): string {
  const url = new URL(server);
  url.pathname = `/${SCRATCH}`;
  if (login !== undefined) {
    url.username = login;
  }
  if (password !== undefined) {
    url.password = password;
  }
  return `${scheme}:${url.toString().slice(url.protocol.length)}`;
}

/** Every statement the engine's connections send, in order, around the real connect. */
function recorded(connect: PollingConnect): { connect: PollingConnect; sent: string[] } {
  const sent: string[] = [];
  return {
    sent,
    connect: (url, options) => {
      const client = connect(url, options);
      return {
        query: (text, params) => {
          sent.push(text);
          return client.query(text, params);
        },
        transaction: (work) =>
          client.transaction((query) =>
            work((text, params) => {
              sent.push(text);
              return query(text, params);
            }),
          ),
        close: () => client.close(),
      };
    },
  };
}

/** What Postgres has and CockroachDB does not parse or have: none of it may reach the node. */
const POSTGRES_ONLY =
  /\block table\b|\bset local (lock_timeout|standard_conforming_strings)\b|\bdo \$\$|grant (select|update) \(|aclexplode|pg_policies|pg_trigger|create policy/i;

function planned(result: PlanResult): EnginePlan {
  if (!result.ok) {
    throw new Error(`refused: ${result.refusal.code}: ${result.refusal.message}`);
  }
  return result.plan;
}

type Next = Promise<IteratorResult<readonly RecordKey[], void>>;

/** Waits until the pending watch step yields, or `polls` more polls go by without one ("quiet"). */
async function yieldedWithin(pending: Next, clock: FakeClock, polls: number) {
  const start = clock.sleeps.length;
  let result: IteratorResult<readonly RecordKey[], void> | undefined;
  void pending.then((value) => {
    result = value;
  });
  while (result === undefined && clock.sleeps.length < start + polls) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return result?.done === false ? result.value : "quiet";
}

const decided: RecordDecision = {
  decisions: { is_scam: { kind: "decided", value: true, probabilityOrConfidence: 0.93 } },
  status: "done",
};

/** Reads a key, writes a decision at the hash it read, and acks: what a worker pass does. */
async function answer(connector: Connector, key: RecordKey): Promise<void> {
  const [claimed] = await connector.claim(1);
  expect(claimed).toBe(key);
  const { rows } = await connector.read([key]);
  expect(await connector.write(key, decided, rows[0]?.hash ?? "")).toEqual({ written: true });
  await connector.ack([key]);
}

describe.skipIf(skipUnless("COCKROACH_URL"))("the CockroachDB dialect on COCKROACH_URL", () => {
  let server: string;
  let root: PollingClient;
  let admin: PollingClient;
  let adminUrl: string;
  let workerUrl: string;
  const warnings: string[] = [];
  const recording = recorded(connectCockroach);
  // The store's cursors as the composition root hands them over: rows in memory, each open and
  // close counted, since the store is always a Postgres and this suite proves the node.
  const store = memoryCursors();
  const engine = pollingEngine(cockroachDialect, recording.connect, {
    cursors: store.open,
  });
  const clock = new TurningClock(START);
  // Whether COCKROACH_URL asks for TLS with a password, read before any case runs.
  let secure = false;
  // The engine warns through `open`'s warn, never one of its own.
  let deps: OpenOptions;
  const opened: OpenConnector[] = [];

  /**
   * What `facetdb migrate` is given: on a secure node the worker's password too, which the
   * install's own login statement creates the login with when it is missing.
   */
  const withPassword = (): OpenOptions & { readonly workerPassword?: string } =>
    secure ? { ...deps, workerPassword: PASSWORD } : deps;

  /** The worker login an --insecure node can hold, made by hand; on a secure node the install makes it. */
  async function ensureLogin(): Promise<void> {
    if (!secure) {
      await root.query("create user if not exists facetdb_worker");
    }
  }

  beforeAll(async () => {
    server = serverUrl("COCKROACH_URL");
    secure = securedNode(server);
    deps = {
      clock,
      allowInsecure: !secure,
      storeShared: false,
      warn: (message) => {
        warnings.push(message);
      },
      note: () => undefined,
    };
    adminUrl = urlOf(server);
    workerUrl = secure
      ? urlOf(server, "facetdb_worker", "cockroachdb", PASSWORD)
      : urlOf(server, "facetdb_worker");
    root = connectCockroach(server);
    // A run that stopped half-way leaves its database; the login goes once nothing grants to it.
    await root.query(`drop database if exists ${SCRATCH} cascade`);
    await root.query("drop user if exists facetdb_worker");
    await root.query(`create database ${SCRATCH}`);
    admin = connectCockroach(adminUrl);
  });

  afterEach(async () => {
    for (const connector of opened.splice(0)) {
      await connector.close();
    }
    warnings.splice(0);
    await admin.query("drop table if exists listings");
    await admin.query("drop table if exists tickets");
  });

  afterAll(async () => {
    await admin.close();
    await root.query(`drop database if exists ${SCRATCH} cascade`);
    await root.query("drop user if exists facetdb_worker");
    await root.close();
    expect(recording.sent.filter((text) => POSTGRES_ONLY.test(text))).toEqual([]);
  });

  /** The application's listings table: keyed by id, with the updated_at it bumps, or without one. */
  async function createListings(updatedAt: "not null" | "none" = "not null") {
    const column = updatedAt === "none" ? "" : ", updated_at timestamptz not null default now()";
    await admin.query(
      `create table listings (id text primary key, title text, description text${column})`,
    );
  }

  async function columns(name = "listings"): Promise<string[]> {
    const rows = await admin.query(
      "select column_name from information_schema.columns where table_schema = 'public' and table_name = $1 and is_hidden = 'NO' order by ordinal_position",
      [name],
    );
    return rows.map((row) => String(row["column_name"]));
  }

  /** Every comment on the table's columns, by column. */
  async function marks(): Promise<Record<string, string>> {
    const rows = await admin.query(
      `select a.attname::text as name, col_description(a.attrelid, a.attnum) as mark
         from pg_attribute a where a.attrelid = 'public.listings'::regclass and a.attnum > 0`,
    );
    return Object.fromEntries(
      rows
        .filter((row) => row["mark"] !== null)
        .map((row) => [String(row["name"]), String(row["mark"])]),
    );
  }

  /** The worker login's rights on the table, as CockroachDB lists them. */
  async function workerRights(): Promise<string[]> {
    const rows = await admin.query(
      "select privilege_type from [show grants on table listings for facetdb_worker] order by 1",
    );
    return rows.map((row) => String(row["privilege_type"]));
  }

  /** `facetdb migrate`'s two calls, the worker login already there (or made by them, on a secure node). */
  async function migrate(at: EngineTarget = target): Promise<EnginePlan> {
    const plan = planned(await engine.planInstall(at, adminUrl, withPassword()));
    const ran = await engine.run(at, plan, adminUrl, withPassword());
    expect(ran.stopped).toBeUndefined();
    return plan;
  }

  /** The listings fixture installed as migrate installs it, with the login an --insecure node can hold. */
  async function installListings(updatedAt: "not null" | "none" = "not null") {
    await createListings(updatedAt);
    await ensureLogin();
    return migrate();
  }

  /** The application's write as the worker's own login cannot make it: by the admin. */
  async function edit(key: string, title: string, at: number) {
    await admin.query(
      `insert into listings (id, title, description, updated_at) values ($1, $2, 'd', to_timestamp($3::float8))
       on conflict (id) do update set title = excluded.title, updated_at = excluded.updated_at`,
      [key, title, at],
    );
  }

  async function workerConnector(at: EngineTarget = target): Promise<OpenConnector> {
    const connector = await engine.open(at, workerUrl, deps);
    opened.push(connector);
    return connector;
  }

  /**
   * A choice's stored `<question>_probabilities`, read as the jsonb's own text and parsed: NULL is
   * null, and a value stored as a JSON string (the text encoded twice) fails.
   */
  async function probabilitiesOf(
    table: string,
    question: string,
    key: RecordKey,
  ): Promise<Readonly<Record<string, number>> | null> {
    const [row] = await admin.query(
      `select jsonb_typeof("${question}_probabilities") as kind, "${question}_probabilities"::text as text from ${table} where id = $1`,
      [key],
    );
    if (row === undefined || row["text"] === null) {
      return null;
    }
    if (row["kind"] !== "object") {
      throw new Error(
        `${question}_probabilities holds a JSON ${String(row["kind"])}, not an object`,
      );
    }
    return JSON.parse(String(row["text"])) as Readonly<Record<string, number>>;
  }

  it("writes a choice's probabilities as the worker login: 255 options past 32,767 bytes read back keyed and unrounded, NULL in review, and the next poll finds nothing changed", async () => {
    const options = Array.from({ length: 255 }, (_, index) => ({
      name: `option ${index} O'Brien "q" \\ ${"é".repeat(60)} ✓`,
      description: `Option ${index}`,
    }));
    const kinds: EngineTarget = {
      ...target,
      questionSet: {
        ...listings,
        questions: [
          {
            type: "choice",
            name: "kind",
            instructions: "Which kind of listing is this?",
            options,
            stakes: "low",
            storeProbabilities: true,
          },
        ],
      },
    };
    const keyed = Object.fromEntries(
      options.map((option, index) => [option.name, 1 / (index + 3)]),
    );
    expect(Buffer.byteLength(JSON.stringify(keyed))).toBeGreaterThan(32_767);
    await createListings();
    // The worker login this case needs is its own: made here and removed in the `finally`, so a
    // case after it (the first install's, which needs the login missing) finds the node as before.
    const loginWasThere =
      (await root.query("select 1 from [show users] where username = 'facetdb_worker'")).length > 0;
    await ensureLogin();
    try {
      await answerWithProbabilities(kinds, options, keyed);
    } finally {
      for (const connector of opened.splice(0)) {
        await connector.close();
      }
      if (!loginWasThere) {
        // Its rights first: CockroachDB drops no user that still holds a grant.
        await admin.query("drop table if exists listings");
        await admin.query("revoke usage on schema public from facetdb_worker");
        await root.query("drop user if exists facetdb_worker");
      }
    }
    expect(
      (await root.query("select 1 from [show users] where username = 'facetdb_worker'")).length > 0,
    ).toBe(loginWasThere);
  });

  /** As the worker login: install, poll, answer with the list, poll again, review. */
  async function answerWithProbabilities(
    kinds: EngineTarget,
    options: readonly { readonly name: string }[],
    keyed: Readonly<Record<string, number>>,
  ): Promise<void> {
    const plan = planned(await engine.planInstall(kinds, adminUrl, withPassword()));
    expect((await engine.run(kinds, plan, adminUrl, withPassword())).stopped).toBeUndefined();
    await edit("1", "Puppy for sale", 1_700_000_001);

    const connector = await workerConnector(kinds);
    const iterator = connector.watch()[Symbol.asyncIterator]();
    expect(await yieldedWithin(iterator.next(), clock, 1)).toEqual(["1"]);
    const [claimed] = await connector.claim(1);
    expect(claimed).toBe("1");
    const hash = (await connector.read(["1"])).rows[0]?.hash ?? "";
    const chosen: RecordDecision = {
      decisions: {
        kind: {
          kind: "decided",
          value: options[0]?.name ?? "",
          probabilityOrConfidence: 0.6,
          probabilities: keyed,
        },
      },
      status: "done",
    };
    expect(await connector.write("1", chosen, hash)).toEqual({ written: true });
    await connector.ack(["1"]);
    expect(await probabilitiesOf("listings", "kind", "1")).toEqual(keyed);

    // The column is not part of the state: the row hashes as before, and no poll asks it again.
    expect((await connector.read(["1"])).rows[0]?.hash).toBe(hash);
    expect(await yieldedWithin(iterator.next(), clock, 3)).toBe("quiet");

    const review: RecordDecision = {
      decisions: { kind: { kind: "needs_review" } },
      status: "needs_review",
    };
    expect(await connector.write("1", review, hash)).toEqual({ written: true });
    const [row] = await admin.query("select kind_confidence from listings where id = '1'");
    expect(row?.["kind_confidence"]).toBeNull();
    expect(await probabilitiesOf("listings", "kind", "1")).toBeNull();
  }

  it("refuses the admin's statement a found login's note gives as a syntax error when pasted as printed, and with a quoted password in place of the placeholder it names the install's own login, the --insecure node refusing only the password", async () => {
    // The login is this case's own: beforeAll and the case before it leave none, and the
    // `finally` removes it, so the first install's case after it finds the node as before.
    const users = () => root.query("select 1 from [show users] where username = 'facetdb_worker'");
    expect(await users()).toHaveLength(0);
    await createListings();
    await root.query("create user facetdb_worker");
    let quoted: string;
    try {
      const plan = planned(await engine.planInstall(target, adminUrl, deps));
      const note = plan.notes.find((one) => one.startsWith("the worker login facetdb_worker"));
      const lead = "in place of <…>: ";
      const printed = note?.slice(note.indexOf(lead) + lead.length) ?? "";
      expect(printed).toBe(
        `alter user "facetdb_worker" with password <the password in LISTINGS_URL>`,
      );
      // As printed it cannot run: the placeholder is never set as the password.
      await expect(root.query(printed)).rejects.toMatchObject({ code: "42601" });
      // With a quoted password in its place it parses and finds the login: only the password is
      // refused, as an --insecure node refuses every one (an unknown login would be 42704); a
      // secure node sets it.
      quoted = printed.replace("<the password in LISTINGS_URL>", "'a-long-random-password'");
      if (secure) {
        await root.query(quoted);
      } else {
        await expect(root.query(quoted)).rejects.toMatchObject({
          code: "28P01",
          message: "setting or updating a password is not supported in insecure mode",
        });
      }
    } finally {
      await root.query("drop user if exists facetdb_worker");
    }
    // Gone, the node names the very login the statement quotes.
    await expect(root.query(quoted)).rejects.toMatchObject({
      code: "42704",
      message: 'role/user "facetdb_worker" does not exist',
    });
    expect(await users()).toHaveLength(0);
  });

  it("installs the listings fixture by the polling engine's plan: on the --insecure node the login's statement is refused for its password after the columns ran, and a fresh plan, once the login is made by hand, completes it; on a secure node the install makes the login", async () => {
    await createListings();
    const plan = planned(
      await engine.planInstall(target, adminUrl, { ...deps, workerPassword: PASSWORD }),
    );
    expect(plan.transactional).toBe(false);
    expect(plan.statements.filter((statement) => statement.secret === true)).toHaveLength(1);
    expect(plan.notes).toContain(
      "the worker login facetdb_worker does not exist yet: the install creates it with the password in LISTINGS_URL",
    );
    const stopped = await engine.run(target, plan, adminUrl, { ...deps, workerPassword: PASSWORD });
    const at = plan.statements.findIndex((statement) => statement.secret === true);
    if (secure) {
      // A secure node takes the password: the install's own statement made the login, and the
      // worker connects over TLS with it.
      expect(stopped.stopped).toBeUndefined();
      expect(JSON.stringify(stopped)).not.toContain(PASSWORD);
      const worker = await workerConnector();
      expect(await worker.read(["none"])).toMatchObject({ rows: [] });
      const fresh = planned(await engine.planInstall(target, adminUrl, deps));
      expect(fresh.statements.some((statement) => statement.purpose === "login")).toBe(false);
      const before = { columns: await columns(), marks: await marks() };
      await migrate();
      expect({ columns: await columns(), marks: await marks() }).toEqual(before);
      expect(await workerRights()).toEqual(["SELECT", "UPDATE"]);
      return;
    }
    // The statement's purpose in plain words, then the node's.
    expect(stopped.stopped).toEqual({
      at,
      error:
        "the statement that creates the worker login failed: setting or updating a password is not supported in insecure mode",
    });
    expect(JSON.stringify(stopped)).not.toContain(PASSWORD);
    // Each column's group committed with its mark: what stays is marked, the claim first; the
    // login does not stay.
    expect(stopped.ran).toEqual(plan.statements.slice(0, at));
    expect(await columns()).toEqual([
      "id",
      "title",
      "description",
      "updated_at",
      "facetdb_state_hash",
      ...OWNED.filter((name) => name !== "facetdb_state_hash"),
    ]);
    expect(await marks()).toEqual({
      ...Object.fromEntries(OWNED.map((name) => [name, "facetdb"])),
      facetdb_state_hash: "facetdb:proj_listings",
    });

    await root.query("create user facetdb_worker");
    const fresh = planned(await engine.planInstall(target, adminUrl, deps));
    expect(fresh.statements.some((statement) => statement.purpose === "login")).toBe(false);
    expect(fresh.notes).toEqual([
      "FacetDB polls public.listings every 10 seconds by updated_at: the application must set updated_at on every insert and every update, or a change it makes is never noticed",
      `the worker login facetdb_worker exists already and keeps its password; if LISTINGS_URL has another one, run this as the admin with that password quoted in place of <…>: alter user "facetdb_worker" with password <the password in LISTINGS_URL>`,
      "CockroachDB has no column-level grants, so the worker login facetdb_worker may read and update every column of public.listings, not only its key, the state fields and FacetDB's own columns (FacetDB reads and writes only those); keep a column the worker must never read in another table",
    ]);
    const ran = await engine.run(target, fresh, adminUrl, deps);
    expect(ran.stopped).toBeUndefined();
    expect(await marks()).toEqual({
      ...Object.fromEntries(OWNED.map((name) => [name, "facetdb"])),
      facetdb_state_hash: "facetdb:proj_listings",
    });
    expect(await workerRights()).toEqual(["SELECT", "UPDATE"]);

    // Idempotent: the next migrate runs and changes nothing.
    const before = { columns: await columns(), marks: await marks() };
    await migrate();
    expect({ columns: await columns(), marks: await marks() }).toEqual(before);
  });

  it("lets one of two projects' installs claim a table: the second, planned before the first ran, stops at its claim with the ownership refusal, and its plan and its worker are refused after", async () => {
    await createListings();
    await ensureLogin();
    const other: EngineTarget = { ...target, project: { id: "proj_other", name: "Other" } };
    // Both plans read the table before either ran: neither sees a mark.
    const second = planned(await engine.planInstall(other, adminUrl, withPassword()));
    await migrate();
    const lost = await engine.run(other, second, adminUrl, withPassword());
    expect(lost.stopped).toEqual({
      at: 0,
      refusal: {
        code: "another-project",
        message:
          "public.listings already carries FacetDB columns from another project (proj_listings); one table belongs to one project. Uninstall there first, or point this project at another table.",
        fix: "change the table or the config as the message says, then run the command again; nothing was changed",
      },
    });
    expect(lost.ran).toEqual([]);
    expect((await marks())["facetdb_state_hash"]).toBe("facetdb:proj_listings");

    const again = await engine.planInstall(other, adminUrl, deps);
    expect(again.ok === false && again.refusal.code).toBe("migrate-refused");
    await expect(engine.open(other, workerUrl, deps)).rejects.toMatchObject({
      refusal: { code: "another-project" },
    });
  });

  /** FacetDB's columns of the listings with their types, as the node's catalog has them. */
  async function ownedTypes(): Promise<Record<string, string>> {
    const rows = await admin.query(
      `select column_name, data_type, crdb_sql_type from information_schema.columns
        where table_schema = 'public' and table_name = 'listings' order by ordinal_position`,
    );
    return Object.fromEntries(
      rows
        .filter((row) => OWNED.includes(String(row["column_name"])))
        .map((row) => [
          String(row["column_name"]),
          `${String(row["data_type"])} (${String(row["crdb_sql_type"])})`,
        ]),
    );
  }

  /** What a new install's columns are on the node (the numbers 8-byte floats). */
  const NEW_TYPES = {
    facetdb_state_hash: "text (STRING)",
    is_scam: "boolean (BOOL)",
    is_scam_probability: "double precision (FLOAT8)",
    facetdb_status: "text (STRING)",
    facetdb_updated_at: "timestamp with time zone (TIMESTAMPTZ)",
    facetdb_reviewed: "boolean (BOOL)",
  };

  it("makes a new install's answer numbers 8-byte floats: FLOAT8 on the node, a written 0.02 reads back 0.02, and a second and a third migrate refuse nothing and change nothing", async () => {
    await installListings();
    expect(await ownedTypes()).toEqual(NEW_TYPES);
    await edit("r1", "one", 1_700_000_000);
    const connector = await workerConnector();
    const iterator = connector.watch()[Symbol.asyncIterator]();
    expect(await yieldedWithin(iterator.next(), clock, 1)).toEqual(["r1"]);
    const [claimed] = await connector.claim(1);
    expect(claimed).toBe("r1");
    const { rows } = await connector.read(["r1"]);
    const low: RecordDecision = {
      decisions: { is_scam: { kind: "decided", value: false, probabilityOrConfidence: 0.02 } },
      status: "done",
    };
    expect(await connector.write("r1", low, rows[0]?.hash ?? "")).toEqual({ written: true });
    await connector.ack(["r1"]);
    // As the node keeps it: the double 0.02 itself, which a `real` would not equal.
    const [stored] = await admin.query(
      "select is_scam_probability::text as text, is_scam_probability = 0.02::float8 as exact from listings where id = 'r1'",
    );
    expect(stored).toEqual({ text: "0.02", exact: true });
    expect((await connector.current(["r1"])).get("r1")).toMatchObject({
      decisions: { is_scam: { kind: "decided", value: false, probabilityOrConfidence: 0.02 } },
    });

    // The catalog's spelling of each type is the one the install's check expects: no drift seen.
    const before = { columns: await columns(), marks: await marks(), types: await ownedTypes() };
    for (const _ of [2, 3]) {
      const plan = await migrate();
      expect(plan.statements.filter((statement) => /\badd column\b/.test(statement.text))).toEqual(
        [],
      );
      expect({ columns: await columns(), marks: await marks(), types: await ownedTypes() }).toEqual(
        before,
      );
    }
    const checks = await engine.doctor(target, workerUrl, deps);
    expect(checks.find((check) => check.name === "install")?.status).toBe("ok");
  });

  it("refuses an install whose answer numbers are real (FLOAT4, made by an earlier version) in Postgres's words and fix, changing nothing; uninstall without --purge, then migrate, makes them 8-byte", async () => {
    await createListings();
    await ensureLogin();
    // The install as it was in an earlier version: the same plan, its numbers `real`.
    const before277: SqlDialect = {
      ...cockroachDialect,
      types: { ...cockroachDialect.types, real: "real" },
    };
    const old = pollingEngine(before277, recording.connect, { cursors: undefined });
    const oldPlan = planned(await old.planInstall(target, adminUrl, withPassword()));
    expect((await old.run(target, oldPlan, adminUrl, withPassword())).stopped).toBeUndefined();
    const installed = { columns: await columns(), marks: await marks(), types: await ownedTypes() };
    expect(installed.types).toEqual({ ...NEW_TYPES, is_scam_probability: "real (FLOAT4)" });

    const refused = await engine.planInstall(target, adminUrl, withPassword());
    expect(refused).toEqual({
      ok: false,
      refusal: {
        code: "migrate-refused",
        message:
          "public.listings: is_scam_probability is real; FacetDB now installs an answer's numbers as double precision and never changes a column's type in place. These columns come from an install made before FacetDB 0.1.0: run facetdb uninstall without --purge, which keeps the decision log; then facetdb migrate; then facetdb backfill --from-log, which writes the logged decisions back.",
        fix: "change the table or the config as the message says, then run the command again; nothing was changed",
      },
    });
    const checks = await engine.doctor(target, workerUrl, deps);
    expect(checks.find((check) => check.name === "install")).toMatchObject({
      status: "fail",
      fix: "run facetdb uninstall without --purge, which keeps the decision log; then facetdb migrate; then facetdb backfill --from-log, which writes the logged decisions back",
    });
    expect(checks.find((check) => check.name === "install")?.detail).toContain(
      "public.listings: is_scam_probability is real; FacetDB now installs an answer's numbers as double precision and never changes a column's type in place",
    );
    expect({ columns: await columns(), marks: await marks(), types: await ownedTypes() }).toEqual(
      installed,
    );

    // The fix's first two steps (the third is the store's): no column of FacetDB's left, then a
    // new install's.
    const uninstall = planned(
      await engine.planUninstall(target, adminUrl, { ...deps, purge: false, alsoUninstalling: [] }),
    );
    expect((await engine.run(target, uninstall, adminUrl, deps)).stopped).toBeUndefined();
    expect(await ownedTypes()).toEqual({});
    await migrate();
    expect(await ownedTypes()).toEqual(NEW_TYPES);
  });

  /**
   * The engine on a connect whose transactions, once each, ask the node to restart right after the
   * statement `restarts` matches ran in them (`crdb_internal.force_retry`: SQLSTATE 40001 while
   * the transaction is younger than the interval; asked after a statement whose results the client
   * already has, so the node cannot retry it on its own), counting each 40001 the run met.
   */
  function restartingEngine(restarts: (text: string) => boolean) {
    const forced = new Set<string>();
    const met = { count: 0 };
    const connect: PollingConnect = (url, options) => {
      const client = recording.connect(url, options);
      return {
        query: client.query,
        transaction: (work) =>
          client
            .transaction((query) =>
              work(async (text, params) => {
                const rows = await query(text, params);
                if (restarts(text) && !forced.has(text)) {
                  forced.add(text);
                  await query("select crdb_internal.force_retry('5s'::interval)");
                }
                return rows;
              }),
            )
            .catch((error: unknown) => {
              if ((error as { code?: unknown }).code === "40001") {
                met.count += 1;
              }
              throw error;
            }),
        close: () => client.close(),
      };
    };
    return {
      engine: pollingEngine(cockroachDialect, connect, { cursors: undefined }),
      met,
    };
  }

  it("runs again, on the node, a group it restarted, the claim's and a column's: the install is whole, each column added once with its mark", async () => {
    await createListings();
    await ensureLogin();
    const { engine: restarting, met } = restartingEngine(
      (text) =>
        text.includes(`add column "facetdb_state_hash"`) ||
        text.includes(`add column if not exists "is_scam_probability"`),
    );
    const sleeps = clock.sleeps.length;
    const plan = planned(await restarting.planInstall(target, adminUrl, withPassword()));
    const ran = await restarting.run(target, plan, adminUrl, withPassword());
    expect(ran.stopped).toBeUndefined();
    expect(met.count).toBe(2);
    expect(clock.sleeps.slice(sleeps)).toEqual([25, 25]);
    expect(await ownedTypes()).toEqual(NEW_TYPES);
    expect(await marks()).toEqual({
      ...Object.fromEntries(OWNED.map((name) => [name, "facetdb"])),
      facetdb_state_hash: "facetdb:proj_listings",
    });
    expect(await workerRights()).toEqual(["SELECT", "UPDATE"]);
    // The next migrate finds the install whole.
    const before = { columns: await columns(), marks: await marks() };
    await migrate();
    expect({ columns: await columns(), marks: await marks() }).toEqual(before);
  });

  it(`polls by the column lastChanged names whatever its case: modified_at finds one created as "Modified_At", quoted as the catalog spells it in every poll; with both, the exact spelling`, async () => {
    await admin.query(
      `create table listings (id text primary key, title text, description text, "Modified_At" timestamptz not null default now())`,
    );
    await ensureLogin();
    const named: EngineTarget = { ...target, lastChanged: "modified_at" };
    const plan = await migrate(named);
    expect(plan.notes[0]).toBe(
      "FacetDB polls public.listings every 10 seconds by Modified_At, the column lastChanged names: the application must set Modified_At on every insert and every update, or a change it makes is never noticed",
    );
    const from = recording.sent.length;
    await admin.query(
      `insert into listings (id, title, description, "Modified_At") values ('r1', 'one', 'd', to_timestamp(1700000000::float8))`,
    );
    const connector = await workerConnector(named);
    const iterator = connector.watch()[Symbol.asyncIterator]();
    expect(await yieldedWithin(iterator.next(), clock, 1)).toEqual(["r1"]);
    await answer(connector, "r1");
    await admin.query(
      `update listings set title = 'two', "Modified_At" = to_timestamp(1700000100::float8) where id = 'r1'`,
    );
    expect(await yieldedWithin(iterator.next(), clock, 3)).toEqual(["r1"]);
    // Every poll names the column as the catalog has it, quoted; never the config's spelling.
    const polls = recording.sent
      .slice(from)
      .filter((text) => text.includes(" as h, ") && text.includes(" as x"));
    expect(polls.length).toBeGreaterThan(0);
    for (const text of polls) {
      expect(text).toContain(`"Modified_At"::text as c`);
      expect(text).not.toContain(`"modified_at"`);
    }

    // Both spellings on the table: the exact one is the column lastChanged names.
    await admin.query(
      "alter table listings add column modified_at timestamptz not null default now()",
    );
    const exact = planned(await engine.planInstall(named, adminUrl, withPassword()));
    expect(exact.notes[0]).toBe(
      "FacetDB polls public.listings every 10 seconds by modified_at, the column lastChanged names: the application must set modified_at on every insert and every update, or a change it makes is never noticed",
    );
  });

  it("refuses a table whose only key is CockroachDB's hidden rowid, as one with no primary key", async () => {
    await admin.query("create table listings (title text, description text)");
    const result = await engine.planInstall(target, adminUrl, {
      ...deps,
      workerPassword: PASSWORD,
    });
    expect(result.ok === false && result.refusal.message).toBe(
      "public.listings needs a single-column primary key, and has none; FacetDB keys its answers by it.",
    );
  });

  it("watches under the worker login: a new row is asked, an updated_at bump that changes no state field never, a state change once", async () => {
    await installListings();
    await edit("r1", "one", 1_700_000_000);
    const connector = await workerConnector();
    const iterator = connector.watch()[Symbol.asyncIterator]();
    expect(await yieldedWithin(iterator.next(), clock, 1)).toEqual(["r1"]);
    await answer(connector, "r1");

    // The application's own trigger or ORM bumps updated_at on an update of no state field.
    await admin.query(
      "update listings set updated_at = to_timestamp(1700000100::float8), description = description where id = 'r1'",
    );
    const quiet = iterator.next();
    expect(await yieldedWithin(quiet, clock, 4)).toBe("quiet");

    await edit("r1", "two", 1_700_000_200);
    expect(await quiet).toEqual({ done: false, value: ["r1"] });
    const status = await admin.query("select facetdb_status from listings where id = 'r1'");
    expect(status[0]?.["facetdb_status"]).toBe("pending");
    await answer(connector, "r1");
    expect(await yieldedWithin(iterator.next(), clock, 4)).toBe("quiet");
    const current = await connector.current(["r1"]);
    expect(current.get("r1")).toMatchObject({ status: "done", decisions: decided.decisions });
    // The step still waiting ends when afterEach closes the connector (a `return` would queue behind it).
  });

  it("reads every row of a poll across pages when many share one updated_at to the microsecond", async () => {
    await installListings();
    for (const key of ["a", "b", "c", "d", "e"]) {
      await edit(key, key, 1_700_000_000.123456);
    }
    const connector = createPollingConnector(
      cockroachDialect,
      connectCockroach(workerUrl),
      {
        ...target,
        key: "id",
      },
      { lastChangedColumn: "updated_at", pageSize: 2, clock, warn: () => undefined },
    );
    opened.push(connector);
    const iterator = connector.watch()[Symbol.asyncIterator]();
    const first = await yieldedWithin(iterator.next(), clock, 1);
    expect(first === "quiet" ? [] : [...first].sort()).toEqual(["a", "b", "c", "d", "e"]);
    expect(await yieldedWithin(iterator.next(), clock, 3)).toBe("quiet");
  });

  /**
   * The worker's connector on a client that pauses each `write` right after its row lock (its
   * `select … for update`) to let `during` run, once, and counts the transactions the node
   * restarted (SQLSTATE 40001) before the connector ran them again.
   */
  function racingConnector(during: () => Promise<void>) {
    const client = connectCockroach(workerUrl);
    let pending: (() => Promise<void>) | undefined = during;
    const restarts = { count: 0 };
    const racing: PollingClient = {
      query: (text, params) => client.query(text, params),
      transaction: (work) =>
        client
          .transaction((query) =>
            work(async (text, params) => {
              const rows = await query(text, params);
              const now = pending;
              if (now !== undefined && text.endsWith(" for update")) {
                pending = undefined;
                await now();
              }
              return rows;
            }),
          )
          .catch((error: unknown) => {
            if ((error as { code?: unknown }).code === "40001") {
              restarts.count += 1;
            }
            throw error;
          }),
      close: () => client.close(),
    };
    const connector = createPollingConnector(
      cockroachDialect,
      racing,
      { ...target, key: "id" },
      { lastChangedColumn: "updated_at", clock, warn: () => undefined },
    );
    opened.push(connector);
    return { connector, restarts };
  }

  /**
   * Resolves once a transaction waits on a lock of `table` in the scratch database, as the node's
   * lock view (`crdb_internal.cluster_locks`) shows a waiter: a request not granted. Asked every
   * 10 ms; a waiter that never shows within 10 seconds fails the case rather than hang it.
   */
  async function waiterOn(table: string): Promise<void> {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const waiting = await root.query(
        "select 1 from crdb_internal.cluster_locks where database_name = $1 and table_name = $2 and not granted",
        [SCRATCH, table],
      );
      if (waiting.length > 0) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`no transaction waited on a lock of ${table} within 10 seconds`);
  }

  /** The application's update of r1's state, in a transaction of its own. */
  function applicationUpdate(priority: "high" | "normal"): Promise<void> {
    return admin.transaction(async (query) => {
      await query(`set transaction priority ${priority}`);
      await query(
        "update listings set title = 'changed by the app', updated_at = now() where id = 'r1'",
      );
    });
  }

  async function stored(): Promise<Record<string, unknown> | undefined> {
    const [row] = await admin.query(
      "select title, facetdb_status, facetdb_state_hash from listings where id = 'r1'",
    );
    return row;
  }

  it("ends a write the node restarts for an application's update of its row as the hash check: zero rows written, never a failed write", async () => {
    await installListings();
    await edit("r1", "one", 1_700_000_000);
    // A `priority high` update pushes the write's transaction past the row it holds: the node
    // restarts the write (WriteTooOldError, SQLSTATE 40001) where Postgres would have waited.
    const { connector, restarts } = racingConnector(() => applicationUpdate("high"));
    const { rows } = await connector.read(["r1"]);
    const result = await connector.write("r1", decided, rows[0]?.hash ?? "");
    expect(restarts.count).toBeGreaterThanOrEqual(1);
    // The retry read the application's state, whose hash is not the one asked about.
    expect(result).toEqual({ written: false });
    expect(await stored()).toEqual({
      title: "changed by the app",
      facetdb_status: null,
      facetdb_state_hash: null,
    });
  });

  it("writes when the application's update waits on the write's row lock, and the next poll asks the changed row again", async () => {
    await installListings();
    await edit("r1", "one", 1_700_000_000);
    let waiting: Promise<void> = Promise.resolve();
    const { connector, restarts } = racingConnector(async () => {
      waiting = applicationUpdate("normal");
      // Until the update has reached the row and waits behind the write's lock (the node's lock
      // view, where a fixed 200 ms guessed it).
      await waiterOn("listings");
    });
    const { rows } = await connector.read(["r1"]);
    const hash = rows[0]?.hash ?? "";
    expect(await connector.write("r1", decided, hash)).toEqual({ written: true });
    await waiting;
    expect(restarts.count).toBe(0);
    expect(await stored()).toEqual({
      title: "changed by the app",
      facetdb_status: "done",
      facetdb_state_hash: hash,
    });
    const iterator = connector.watch()[Symbol.asyncIterator]();
    expect(await yieldedWithin(iterator.next(), clock, 1)).toEqual(["r1"]);
  });

  it("sets a record a backfill queued pending at the next poll when the application edits it, and asks it for its new state", async () => {
    await installListings();
    await edit("r1", "one", 1_700_000_000);
    const connector = await workerConnector();
    const iterator = connector.watch()[Symbol.asyncIterator]();
    expect(await yieldedWithin(iterator.next(), clock, 1)).toEqual(["r1"]);
    await answer(connector, "r1");
    // A backfill queues the decided record: waiting, its hash in capitals, still done.
    expect(await connector.enqueue(["r1"])).toEqual(["r1"]);
    expect(await stored()).toMatchObject({ title: "one", facetdb_status: "done" });

    await edit("r1", "two", 1_700_000_200);
    // Already waiting, so the poll yields nothing new; the status moves all the same.
    const quiet = iterator.next();
    expect(await yieldedWithin(quiet, clock, 3)).toBe("quiet");
    expect(await stored()).toMatchObject({ title: "two", facetdb_status: "pending" });

    await answer(connector, "r1");
    const { rows } = await connector.read(["r1"]);
    expect(await stored()).toEqual({
      title: "two",
      facetdb_status: "done",
      facetdb_state_hash: rows[0]?.hash,
    });
    expect(await connector.claim(10)).toEqual([]);
  });

  it("never sets back to pending a decision written between the poll's read and its update: the update's guard is the stored hash the poll read", async () => {
    await installListings();
    await edit("r1", "one", 1_700_000_000);
    // Another connection of the worker login: the loop's write, or a person's at review.
    const writer = createPollingConnector(
      cockroachDialect,
      connectCockroach(workerUrl),
      { ...target, key: "id" },
      { lastChangedColumn: "updated_at", clock, warn: () => undefined },
    );
    opened.push(writer);
    const first = await writer.read(["r1"]);
    expect(await writer.write("r1", decided, first.rows[0]?.hash ?? "")).toEqual({
      written: true,
    });
    await edit("r1", "two", 1_700_000_200);

    // The poll's connection lets the decision for the state it read land just before its update.
    const client = connectCockroach(workerUrl);
    let landed: string | undefined;
    const restarts = { count: 0 };
    const beforeMark =
      (query: PollingQuery): PollingQuery =>
      async (text, params) => {
        if (landed === undefined && text.includes(`set "facetdb_status" = 'pending'`)) {
          const now = await writer.read(["r1"]);
          landed = now.rows[0]?.hash ?? "";
          expect(await writer.write("r1", decided, landed)).toEqual({ written: true });
        }
        return query(text, params);
      };
    const pausing: PollingClient = {
      query: beforeMark(client.query),
      transaction: (work) =>
        client
          .transaction((query) => work(beforeMark(query)))
          .catch((error: unknown) => {
            if ((error as { code?: unknown }).code === "40001") {
              restarts.count += 1;
            }
            throw error;
          }),
      close: () => client.close(),
    };
    const connector = createPollingConnector(
      cockroachDialect,
      pausing,
      { ...target, key: "id" },
      { lastChangedColumn: "updated_at", clock, warn: () => undefined },
    );
    opened.push(connector);
    const iterator = connector.watch()[Symbol.asyncIterator]();
    expect(await yieldedWithin(iterator.next(), clock, 1)).toEqual(["r1"]);
    expect(landed).toBeDefined();
    // Whether the node restarted the update or not, its guard found another hash: zero rows.
    expect(restarts.count).toBeLessThanOrEqual(RESTART_RETRIES);
    expect(await stored()).toEqual({
      title: "two",
      facetdb_status: "done",
      facetdb_state_hash: landed,
    });
    // Answered at its state: the next polls find nothing, and the status stays.
    expect(await yieldedWithin(iterator.next(), clock, 3)).toBe("quiet");
    expect(await stored()).toMatchObject({ facetdb_status: "done" });
  });

  it("yields at the running worker's next poll a record a second connector queued (a terminal's backfill, its clock an hour behind), by the queued mark in the store's cursors, opened only when needed and closed with each connector", async () => {
    await installListings();
    await edit("r1", "one", 1_700_000_000);
    await edit("r2", "two", 1_700_000_100);
    const opens = store.counts.opens;
    const closes = store.counts.closes;
    const running = await workerConnector();
    expect(store.counts.opens).toBe(opens);
    const iterator = running.watch()[Symbol.asyncIterator]();
    expect(await yieldedWithin(iterator.next(), clock, 1)).toEqual(["r1", "r2"]);
    await answer(running, "r1");
    await answer(running, "r2");
    // By the cursor, a poll reads r2 alone: nothing to yield.
    const next = iterator.next();
    expect(await yieldedWithin(next, clock, 2)).toBe("quiet");

    const terminal = await engine.open(target, workerUrl, {
      ...deps,
      clock: new FakeClock(START - 3_600_000),
    });
    expect(await terminal.enqueue(["r1"])).toEqual(["r1"]);
    await terminal.close();
    expect(store.rows.get(queuedMarkRun(PROJECT.id, "listings"))).toMatchObject({ done: true });
    expect(store.counts.opens - opens).toBe(2);
    expect(store.counts.closes - closes).toBe(1);

    expect(await yieldedWithin(next, clock, 3)).toEqual(["r1"]);
    // Asked for its state as it is, written, and settled: the next polls find nothing.
    await answer(running, "r1");
    expect(await stored()).toMatchObject({ title: "one", facetdb_status: "done" });
    expect(await yieldedWithin(iterator.next(), clock, 3)).toBe("quiet");
  });

  it("passes doctor under the worker login: the login, the pooler, the install that polls every 10 seconds, and the whole-table grants it says", async () => {
    await installListings();
    const checks = await engine.doctor(target, workerUrl, deps);
    expect(checks.map((check) => [check.name, check.status])).toEqual([
      ["database", "ok"],
      ["pooler", "ok"],
      ["install", "ok"],
      ["grants", "ok"],
      ["worker", "skip"],
    ]);
    expect(checks[2]?.detail).toBe(
      "the answer columns and facetdb_state_hash are in place; FacetDB polls public.listings every 10 seconds by updated_at; no trigger",
    );
    // True of the node: the worker holds select and update on the table, not on columns.
    expect(await workerRights()).toEqual(["SELECT", "UPDATE"]);
    expect(checks[3]?.detail).toBe(
      "facetdb_worker may read and update every column of public.listings, as CockroachDB grants a table whole; FacetDB reads only the key, the state fields, the column it polls by and its own columns, and writes only its own",
    );
  });

  it("fails doctor's grants line when an admin revoked the worker's UPDATE, as the node itself answers it, and the next migrate grants it again", async () => {
    await installListings();
    await admin.query("revoke update on table listings from facetdb_worker");
    try {
      expect(await workerRights()).toEqual(["SELECT"]);
      const checks = await engine.doctor(target, workerUrl, deps);
      expect(checks.find((check) => check.name === "install")?.status).toBe("ok");
      expect(checks.find((check) => check.name === "grants")).toEqual({
        name: "grants",
        status: "fail",
        detail:
          "facetdb_worker may not update public.listings, so the worker cannot write its answers",
        fix: "run facetdb migrate: it grants facetdb_worker its read and update of public.listings again",
      });
      // The fix it names: migrate's plan holds the grants every time, and puts the right back.
      await migrate();
      expect(await workerRights()).toEqual(["SELECT", "UPDATE"]);
      const again = await engine.doctor(target, workerUrl, deps);
      expect(again.find((check) => check.name === "grants")?.status).toBe("ok");
    } finally {
      // The right back whatever happened above; afterEach drops the table and its grants.
      await admin.query("grant update on table listings to facetdb_worker");
    }
  });

  it("warns of the hourly full scan on a table without a last-changed column: in the plan, in doctor and in the worker's log", async () => {
    const plan = await installListings("none");
    expect(plan.notes[0]).toBe(
      "public.listings has no last-changed column (an updated_at or modified_at holding a time, NOT NULL), so FacetDB reads the whole table every hour; give public.listings an updated_at, NOT NULL, that the application sets on every insert and every update; FacetDB then polls it every 10 seconds",
    );
    const checks = await engine.doctor(target, workerUrl, deps);
    expect(checks.find((check) => check.name === "polling")).toMatchObject({ status: "warn" });
    await admin.query("insert into listings (id, title, description) values ('r1', 't', 'd')");
    const connector = await workerConnector();
    const iterator = connector.watch()[Symbol.asyncIterator]();
    expect(await yieldedWithin(iterator.next(), clock, 1)).toEqual(["r1"]);
    expect(warnings).toEqual([
      "public.listings has no last-changed column, so FacetDB reads the whole table every 60 minutes; give it an updated_at the application sets on every insert and every update (NOT NULL) to notice changes within 10 seconds",
    ]);
    // The next read is an hour away, and finds nothing new.
    expect(await yieldedWithin(iterator.next(), clock, 1)).toBe("quiet");
    expect(clock.sleeps.at(-1)).toBe(3_600_000);
  });

  it("uninstalls every column and the mark with them, takes back the worker's rights, and keeps the login, saying why", async () => {
    await installListings();
    await edit("r1", "keep me", 1_700_000_000);
    const plan = planned(
      await engine.planUninstall(target, adminUrl, { ...deps, purge: false, alsoUninstalling: [] }),
    );
    // In table order: the claim's facetdb_state_hash was added first.
    expect(plan.removes.filter((one) => one.kind === "column").map((one) => one.name)).toEqual([
      "facetdb_state_hash",
      ...OWNED.filter((name) => name !== "facetdb_state_hash"),
    ]);
    expect(plan.keeps.map((one) => one.kind)).toEqual(["grant", "login"]);
    const ran = await engine.run(target, plan, adminUrl, deps);
    expect(ran.stopped).toBeUndefined();
    expect(await columns()).toEqual(["id", "title", "description", "updated_at"]);
    expect(await marks()).toEqual({});
    expect(await workerRights()).toEqual([]);
    const login = await admin.query("select 1 from pg_roles where rolname = 'facetdb_worker'");
    expect(login).toHaveLength(1);
    const kept = await admin.query("select title from listings where id = 'r1'");
    expect(kept[0]?.["title"]).toBe("keep me");
    const again = await engine.planUninstall(target, adminUrl, {
      ...deps,
      purge: false,
      alsoUninstalling: [],
    });
    expect(again.ok === false && again.refusal.code).toBe("uninstall-refused");
  });

  it("tells CockroachDB behind a postgres:// URL by version(), says so on doctor's first line, and checks it with the CockroachDB dialect", async () => {
    await installListings();
    // The composition root's Postgres dialect, stood in for by one with Postgres's schemes and a
    // loopback rule: this package cannot load @facetdb/postgres, which loads it.
    // On a secure node it reads sslmode as Postgres's own rule does (libpq's), as CockroachDB's.
    const postgresStandIn: SqlDialect = {
      ...plainDialect,
      name: "Postgres",
      schemes: ["postgres", "postgresql"],
      ...(secure ? { tls: cockroachDialect.tls } : {}),
    };
    const wire = postgresWireEngine({
      postgres: postgresStandIn,
      connect: recording.connect,
      cursors: undefined,
    });
    const url = secure
      ? urlOf(server, "facetdb_worker", "postgres", PASSWORD)
      : urlOf(server, "facetdb_worker", "postgres");
    const checks = await wire.doctor(target, url, deps);
    const host = new URL(server).host.replaceAll(".", "\\.");
    expect(checks[0]).toEqual({
      name: "dialect",
      status: "ok",
      detail: expect.stringMatching(
        new RegExp(
          `^"listings" on ${host}/facetdb_t076 answers version\\(\\) as CockroachDB \\S+ v\\d+\\.\\d+\\.\\d+, so FacetDB polls it with the CockroachDB dialect$`,
        ),
      ),
    });
    expect(checks.slice(1).map((check) => [check.name, check.status])).toEqual([
      ["database", "ok"],
      ["pooler", "ok"],
      ["install", "ok"],
      ["grants", "ok"],
      ["worker", "skip"],
    ]);
  });

  describe("the connector contract, on a table of its own", () => {
    let tick = 1_700_000_000;
    runConnectorContract(async () => {
      await admin.query(
        "create table tickets (id text primary key, subject text, body text, updated_at timestamptz not null default now())",
      );
      const contractClock = new TurningClock(START);
      // The admin's connection: the suite installs and uninstalls through the connector itself. The
      // peer is the worker that starts after it, on a connection of its own.
      const make = () =>
        createPollingConnector(
          cockroachDialect,
          connectCockroach(adminUrl),
          {
            project: { id: "proj_tickets", name: "Tickets" },
            table: "tickets",
            key: "id",
            onChange: "keep",
            questionSet: {
              questions: [...CONTRACT_QUESTIONS, CONTRACT_PROBABILITIES_QUESTION],
              read: ["subject", "body"],
              model: "jev-1.14.0",
              thresholds: {},
            },
          },
          {
            lastChangedColumn: "updated_at",
            pageSize: 10,
            clock: contractClock,
            warn: () => undefined,
          },
        );
      const connector = make();
      const peer = make();
      return {
        connector,
        peer,
        fields: ["subject", "body"],
        edit: async (key: RecordKey, state: Readonly<Record<string, StateValue>>) => {
          tick += 1;
          await admin.query(
            `insert into tickets (id, subject, body, updated_at) values ($1, $2, $3, to_timestamp($4::float8))
             on conflict (id) do update set subject = excluded.subject, body = excluded.body, updated_at = excluded.updated_at`,
            [key, state["subject"], state["body"], tick],
          );
        },
        probabilities: "written",
        probabilitiesOf: (key: RecordKey) => probabilitiesOf("tickets", "team", key),
        decisionOf: async (key: RecordKey): Promise<RecordDecision | null> => {
          const [row] = await admin.query(
            `select facetdb_status as status, not_priority as value, not_priority_probability::text as probability,
                    facetdb_reviewed as reviewed from tickets where id = $1`,
            [key],
          );
          if (row === undefined || row["status"] === null) {
            return null;
          }
          return {
            decisions:
              row["value"] === null || row["probability"] === null
                ? {}
                : {
                    not_priority: {
                      kind: "decided",
                      value: row["value"] === true,
                      probabilityOrConfidence: Number(row["probability"]),
                    },
                  },
            status: String(row["status"]) as RecordDecision["status"],
            ...(row["reviewed"] === true ? { reviewed: true as const } : {}),
          };
        },
        clock: contractClock,
        close: async () => {
          await connector.close();
          await peer.close();
          await admin.query("drop table if exists tickets");
        },
      };
    });
  });
});
