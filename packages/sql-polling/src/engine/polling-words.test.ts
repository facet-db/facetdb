import {
  type DoctorCheck,
  type DoctorDeps,
  type EnginePlan,
  EngineRefusal,
  type EngineTarget,
  type PlanResult,
  type QuestionSet,
  type StatementPurpose,
} from "@facetdb/core";
import { FakeClock } from "@facetdb/core/testing";
import { describe, expect, it } from "vitest";
import type { PollingConnect, PollingRow, SqlDialect } from "../dialect/index.ts";
import { cockroachDialect } from "../index.ts";
import { purposeWords } from "../install/index.ts";
import { oracleDialect } from "../oracle.ts";
import {
  PLAIN_COLUMNS,
  PLAIN_KEY,
  PLAIN_LOGIN,
  PLAIN_MARKS,
  plainDialect,
  type RecordingClient,
  recordingClient,
  recordingConnect,
} from "../testing/index.ts";
import { doctorChecksOf } from "./doctor.ts";
import { pollingEngine } from "./index.ts";

/**
 * The polling engine's words, on recording clients through the reference dialect and the
 * CockroachDB one: doctor's `grants` line where the dialect grants a table whole, every polling
 * refusal on the first doctor run, the install plan's note of a created or a found worker login and
 * the admin's statement that changes a found one's password (doctor's fix when the server refuses
 * it), and a stopped run naming its statement's purpose. None of them carries a password or a part
 * of a connection string. What the CockroachDB node does with the statement is
 * cockroach.db.test.ts's.
 */

/** Planted where a careless line would show them: the worker's password and the admin's. */
const PASSWORD = "Wk-planted-pw-280-QX7";
const ADMIN_PASSWORD = "Adm-planted-pw-280-ZR4";
const ADMIN = `plain://admin:${ADMIN_PASSWORD}@localhost/app`;
const WORKER_URL = `plain://facetdb_worker:${PASSWORD}@localhost/app`;
const COCKROACH_ADMIN = `cockroachdb://root:${ADMIN_PASSWORD}@127.0.0.1:26257/app`;
const COCKROACH_WORKER = `cockroachdb://facetdb_worker:${PASSWORD}@127.0.0.1:26257/app`;
const PLANTED = [PASSWORD, ADMIN_PASSWORD, ADMIN, WORKER_URL, COCKROACH_ADMIN, COCKROACH_WORKER];

const deps: DoctorDeps = { clock: new FakeClock(), allowInsecure: false, storeShared: false };

const tickets: QuestionSet = {
  questions: [
    { type: "noul", name: "not_priority", instructions: "Is this not a priority?", stakes: "low" },
  ],
  read: ["title", "body"],
  model: "jev-1.14.0",
  thresholds: {},
};

function target(overrides: Partial<EngineTarget> = {}): EngineTarget {
  return {
    project: { id: "proj_tickets", name: "Tickets" },
    source: "tickets",
    table: "tickets",
    storage: "inline",
    onChange: "reset",
    questionSet: tickets,
    urlVariable: "TICKETS_URL",
    ...overrides,
  };
}

type Column = {
  readonly name: string;
  readonly type?: string;
  readonly time?: boolean;
  readonly nullable?: boolean;
};

type Table = {
  readonly columns: readonly Column[];
  readonly marks?: ReadonlyMap<string, string>;
  /** Whether the worker login exists. */
  readonly login?: boolean;
};

const APP: readonly Column[] = [
  { name: "id", nullable: false },
  { name: "title" },
  { name: "body" },
  { name: "updated_at", time: true, nullable: false },
];

/** FacetDB's columns on `tickets`, each as the reference dialect types them. */
const OWNED: readonly Column[] = [
  { name: "not_priority", type: "boolean" },
  { name: "not_priority_probability", type: "real" },
  { name: "facetdb_status", type: "varchar(4000)" },
  { name: "facetdb_updated_at", type: "timestamp(3)", time: true },
  { name: "facetdb_reviewed", type: "boolean" },
  { name: "facetdb_state_hash", type: "varchar(64)" },
];

/** The table installed for the project, with the worker login there. */
function installed(app: readonly Column[] = APP, owned: readonly Column[] = OWNED): Table {
  return {
    columns: [...app, ...owned],
    marks: new Map(
      owned.map(({ name }) => [
        name,
        name === "facetdb_state_hash" ? "facetdb:proj_tickets" : "facetdb",
      ]),
    ),
    login: true,
  };
}

/**
 * A recording client answering the reference dialect's catalog reads of `table` and its whoami,
 * every other statement with none; `fail` makes the statement it matches fail as the driver would.
 */
function plainWorld(
  table: Table,
  fail?: { readonly when: (text: string) => boolean; readonly error: Error },
): RecordingClient {
  return recordingClient((text): readonly PollingRow[] | undefined => {
    if (fail?.when(text) === true) {
      throw fail.error;
    }
    switch (text) {
      case PLAIN_COLUMNS:
        return table.columns.map((column) => ({
          name: column.name,
          type: column.type ?? "varchar",
          time: column.time === true,
          nullable: column.nullable ?? true,
          readable: true,
        }));
      case PLAIN_KEY:
        return [{ name: "id" }];
      case PLAIN_MARKS:
        return [...(table.marks ?? [])].map(([name, mark]) => ({ name, mark }));
      case PLAIN_LOGIN:
        return table.login === true ? [{ one: 1 }] : [];
      case plainDialect.login?.whoami:
        return [{ name: "facetdb_worker" }];
      default:
        return undefined;
    }
  });
}

function engineOver(dialect: SqlDialect, client: RecordingClient) {
  return pollingEngine(dialect, recordingConnect(client), { cursors: undefined });
}

function planned(result: PlanResult): EnginePlan {
  if (!result.ok) {
    throw new Error(`refused: ${result.refusal.code}: ${result.refusal.message}`);
  }
  return result.plan;
}

/** Every line as `facetdb doctor` prints it, plain: the detail and the fix. */
function printed(checks: readonly DoctorCheck[]): string {
  return checks
    .map(
      (check) =>
        `${check.name}: ${check.detail}${check.fix === undefined ? "" : ` Fix: ${check.fix}`}`,
    )
    .join("\n");
}

/** Fails when any planted secret or connection string, or any part of one, is in `text`. */
function expectNoSecret(text: string): void {
  for (const planted of PLANTED) {
    expect(text).not.toContain(planted);
  }
  expect(text).not.toContain("planted-pw");
}

/** The CockroachDB listings table, installed for the project, as its catalog answers doctor. */
const LISTINGS_OWNED = [
  "is_scam",
  "is_scam_probability",
  "facetdb_status",
  "facetdb_updated_at",
  "facetdb_reviewed",
  "facetdb_state_hash",
];

/** FacetDB's columns that are not text, as the node's catalog prints their types. */
const LISTINGS_TYPES: Readonly<Record<string, string>> = {
  is_scam: "boolean",
  is_scam_probability: "double precision",
  facetdb_updated_at: "timestamp with time zone",
  facetdb_reviewed: "boolean",
};

const listings: QuestionSet = {
  questions: [
    { type: "noul", name: "is_scam", instructions: "Is this listing a scam?", stakes: "high" },
  ],
  read: ["title", "description"],
  model: "jev-1.14.0",
  thresholds: {},
};

const listingsTarget = target({
  project: { id: "proj_listings", name: "Listings" },
  source: "listings",
  table: "listings",
  questionSet: listings,
  urlVariable: "LISTINGS_URL",
});

/**
 * A connect for the CockroachDB dialect: each connection a recording client of its own answering
 * the dialect's catalog reads (the table installed when `installedTable`, none at all when
 * `noTable`), whoami, the worker's rights on the table (`rights`, both held by default), and the
 * pooler probe with its own session, as a direct connection does; `login` is whether the worker
 * exists.
 */
function cockroachConnect(options: {
  readonly installedTable: boolean;
  readonly login: boolean;
  readonly refuse?: Error;
  readonly noTable?: true;
  readonly rights?: { readonly select: boolean; readonly update: boolean };
}): PollingConnect & { readonly clients: RecordingClient[] } {
  const clients: RecordingClient[] = [];
  const connect = () => {
    const session = clients.length + 1;
    const client = recordingClient((text, params): readonly PollingRow[] | undefined => {
      if (options.refuse !== undefined && text.includes("current_user")) {
        throw options.refuse;
      }
      if (text === cockroachDialect.login?.wholeTable?.rights) {
        const rights = options.rights ?? { select: true, update: true };
        return [{ can_select: rights.select, can_update: rights.update }];
      }
      if (text.includes(" as present")) {
        return [{ present: options.noTable !== true }];
      }
      if (text.includes("format_type")) {
        const app = ["id", "title", "description", "updated_at"];
        return [...app, ...(options.installedTable ? LISTINGS_OWNED : [])].map((name) => ({
          name,
          type:
            LISTINGS_TYPES[name] ?? (name === "updated_at" ? "timestamp with time zone" : "text"),
          comment: app.includes(name)
            ? null
            : name === "facetdb_state_hash"
              ? "facetdb:proj_listings"
              : "facetdb",
          time: name === "updated_at",
          nullable: name !== "id" && name !== "updated_at",
          readable: true,
        }));
      }
      if (text.includes("indisprimary")) {
        return [{ name: "id" }];
      }
      if (text.includes("pg_roles")) {
        return options.login ? [{ one: 1 }] : [];
      }
      if (text.includes("current_user")) {
        return [{ name: "facetdb_worker" }];
      }
      if (text.includes("show session_id")) {
        return [{ pid: `session-${session}`, run: params[0] }];
      }
      return undefined;
    });
    clients.push(client);
    return client;
  };
  return Object.assign(connect, { clients });
}

describe("doctor's grants line, where the dialect grants a table whole", () => {
  it("is listed for doctor --dry-run on CockroachDB, after the install check, and not on the reference dialect or Oracle", () => {
    expect(doctorChecksOf(cockroachDialect).map((check) => check.name)).toEqual([
      "database",
      "pooler",
      "install",
      "grants",
      "worker",
    ]);
    expect(doctorChecksOf(cockroachDialect).find((check) => check.name === "grants")).toEqual({
      name: "grants",
      looksAt:
        "reads whether the worker login may read and update the table, which CockroachDB grants whole",
    });
    for (const dialect of [plainDialect, oracleDialect]) {
      expect(doctorChecksOf(dialect).map((check) => check.name)).not.toContain("grants");
    }
  });

  it("says on CockroachDB that the worker may read and update every column, and what FacetDB reads and writes", async () => {
    const connect = cockroachConnect({ installedTable: true, login: true });
    const engine = pollingEngine(cockroachDialect, connect, { cursors: undefined });
    const checks = await engine.doctor(listingsTarget, COCKROACH_WORKER, {
      ...deps,
      allowInsecure: true,
    });
    expect(checks.map((check) => [check.name, check.status])).toEqual([
      ["database", "ok"],
      ["pooler", "ok"],
      ["install", "ok"],
      ["grants", "ok"],
      ["worker", "skip"],
    ]);
    expect(checks.find((check) => check.name === "grants")).toEqual({
      name: "grants",
      status: "ok",
      detail:
        "facetdb_worker may read and update every column of public.listings, as CockroachDB grants a table whole; FacetDB reads only the key, the state fields, the column it polls by and its own columns, and writes only its own",
    });
    expectNoSecret(printed(checks));
    expectNoSecret(JSON.stringify(checks));
  });

  /** Doctor's lines on the CockroachDB fake. */
  async function cockroachDoctor(options: Parameters<typeof cockroachConnect>[0]) {
    const connect = cockroachConnect(options);
    const engine = pollingEngine(cockroachDialect, connect, { cursors: undefined });
    const checks = await engine.doctor(listingsTarget, COCKROACH_WORKER, {
      ...deps,
      allowInsecure: true,
    });
    return { checks, connect };
  }

  it("reads the worker's rights on the table as the node decides them, under the worker's own connection", async () => {
    const { connect } = await cockroachDoctor({ installedTable: true, login: true });
    const rights = cockroachDialect.login?.wholeTable?.rights;
    expect(rights).toBe(
      `select pg_catalog.has_table_privilege(to_regclass(format('%I.%I', $1::text, $2::text))::oid, 'SELECT') as can_select,
       pg_catalog.has_table_privilege(to_regclass(format('%I.%I', $1::text, $2::text))::oid, 'UPDATE') as can_update`,
    );
    const asked = connect.clients.flatMap((client) =>
      client.statements.filter((one) => one.text === rights),
    );
    expect(asked.map((one) => one.params)).toEqual([["public", "listings"]]);
  });

  it("fails when the worker may not update the table, naming what it lacks and migrate as the fix; never an ok line it did not read", async () => {
    const fix =
      "run facetdb migrate: it grants facetdb_worker its read and update of public.listings again";
    const update = await cockroachDoctor({
      installedTable: true,
      login: true,
      rights: { select: true, update: false },
    });
    expect(update.checks.find((check) => check.name === "grants")).toEqual({
      name: "grants",
      status: "fail",
      detail:
        "facetdb_worker may not update public.listings, so the worker cannot write its answers",
      fix,
    });
    const read = await cockroachDoctor({
      installedTable: true,
      login: true,
      rights: { select: false, update: true },
    });
    expect(read.checks.find((check) => check.name === "grants")?.detail).toBe(
      "facetdb_worker may not read public.listings, so the worker cannot poll it",
    );
    const neither = await cockroachDoctor({
      installedTable: true,
      login: true,
      rights: { select: false, update: false },
    });
    expect(neither.checks.find((check) => check.name === "grants")?.detail).toBe(
      "facetdb_worker may not read or update public.listings, so the worker can neither poll it nor write its answers",
    );
  });

  it("is read before the install too, and skipped only when there is no table to ask of", async () => {
    // Not installed yet, no grants: the install line and the grants line both send to migrate.
    const before = await cockroachDoctor({
      installedTable: false,
      login: true,
      rights: { select: false, update: false },
    });
    expect(before.checks.find((check) => check.name === "install")?.status).toBe("fail");
    expect(before.checks.find((check) => check.name === "grants")).toMatchObject({
      status: "fail",
      fix: "run facetdb migrate: it grants facetdb_worker its read and update of public.listings again",
    });
    const gone = await cockroachDoctor({ installedTable: false, login: true, noTable: true });
    expect(gone.checks.find((check) => check.name === "grants")).toEqual({
      name: "grants",
      status: "skip",
      detail: "not checked: the table could not be read",
    });
  });

  it("is no line of the reference dialect's doctor, which grants the columns it updates", async () => {
    const engine = engineOver(plainDialect, plainWorld(installed()));
    const checks = await engine.doctor(target(), WORKER_URL, deps);
    expect(checks.map((check) => check.name)).toEqual(["database", "install", "worker"]);
  });
});

/** The reference dialect reading a `blob` as nothing it can read as text, as Oracle reads a BLOB. */
const unreadable: SqlDialect = { ...plainDialect, unreadableState: (type) => type === "blob" };

describe("doctor's polling lines: every refusal on the first run", () => {
  const blobBody: readonly Column[] = APP.map((column) =>
    column.name === "body" ? { ...column, type: "blob" } : column,
  );

  it("shows two refusals at once, each with its own fix: the last-changed column's, then the state fields'", async () => {
    const engine = engineOver(unreadable, plainWorld(installed(blobBody)));
    const checks = await engine.doctor(target({ lastChanged: "changed_on" }), WORKER_URL, deps);
    expect(checks.filter((check) => check.name === "polling")).toEqual([
      {
        name: "polling",
        status: "fail",
        detail:
          "main.tickets has no column changed_on, which lastChanged names as the column FacetDB polls by",
        fix: "name a column of main.tickets that holds a time, NOT NULL, set by the application on every insert and every update, in lastChanged, or write lastChanged: false to read the whole table every hour on purpose",
      },
      {
        name: "polling",
        status: "fail",
        detail:
          "main.tickets's state field body (blob) holds nothing Plain SQL can read as text, so FacetDB can neither notice its changes nor ask a question about it",
        fix: "take body out of read, which names text, number and date columns; to ask about what it holds, keep a description in a text column and read that one",
      },
    ]);
    // The install is not what is wrong: its line passes, and says nothing of how it polls.
    expect(checks.find((check) => check.name === "install")).toEqual({
      name: "install",
      status: "ok",
      detail: "the answer columns and facetdb_state_hash are in place",
    });
  });

  it("shows one refusal exactly as before: one polling line, the refusal's own words and fix", async () => {
    const engine = engineOver(unreadable, plainWorld(installed(blobBody)));
    const checks = await engine.doctor(target(), WORKER_URL, deps);
    expect(checks.filter((check) => check.name === "polling")).toEqual([
      {
        name: "polling",
        status: "fail",
        detail:
          "main.tickets's state field body (blob) holds nothing Plain SQL can read as text, so FacetDB can neither notice its changes nor ask a question about it",
        fix: "take body out of read, which names text, number and date columns; to ask about what it holds, keep a description in a text column and read that one",
      },
    ]);
  });

  it("fails the install check on a column of FacetDB's of another type, in migrate's words, with the fix migrate gives", async () => {
    const typed: SqlDialect = { ...plainDialect, catalogTypes: plainDialect.types };
    const drifted = OWNED.map((column) =>
      column.name === "facetdb_status" ? { ...column, type: "integer" } : column,
    );
    const client = plainWorld(installed(APP, drifted));
    const engine = engineOver(typed, client);
    const checks = await engine.doctor(target(), WORKER_URL, deps);
    expect(checks.find((check) => check.name === "install")).toEqual({
      name: "install",
      status: "fail",
      detail:
        "tickets: main.tickets: facetdb_status is integer and FacetDB needs varchar(4000); FacetDB never changes a column's type in place",
      fix: "change it back, or run facetdb uninstall without --purge, which keeps the decision log; then facetdb migrate; then facetdb backfill --from-log, which writes the logged decisions back",
    });
    // Migrate refuses it in the same words, one message.
    const refused = await engine.planInstall(target(), ADMIN, deps);
    expect(refused.ok ? undefined : refused.refusal.message).toBe(
      "main.tickets: facetdb_status is integer and FacetDB needs varchar(4000); FacetDB never changes a column's type in place. Change it back, or run facetdb uninstall without --purge, which keeps the decision log; then facetdb migrate; then facetdb backfill --from-log, which writes the logged decisions back.",
    );
  });
});

describe("the install plan's note on the worker login, created or found", () => {
  it("says a login the plan did not find is created with the password in the source's variable", async () => {
    const engine = engineOver(plainDialect, plainWorld({ columns: APP }));
    const plan = planned(
      await engine.planInstall(target(), ADMIN, { ...deps, workerPassword: PASSWORD }),
    );
    expect(plan.notes).toContain(
      "the worker login facetdb_worker does not exist yet: the install creates it with the password in TICKETS_URL",
    );
    expectNoSecret([...plan.notes, engine.render(plan)].join("\n"));
  });

  it("says a found login keeps its password, and gives the admin's statement that changes it, with no password in it", async () => {
    const engine = engineOver(plainDialect, plainWorld(installed()));
    const plan = planned(
      await engine.planInstall(target(), ADMIN, { ...deps, workerPassword: PASSWORD }),
    );
    expect(plan.statements.some((statement) => statement.purpose === "login")).toBe(false);
    expect(plan.notes).toContain(
      `the worker login facetdb_worker exists already and keeps its password; if TICKETS_URL has another one, run this as the admin with that password quoted in place of <…>: alter user "facetdb_worker" password <the password in TICKETS_URL>`,
    );
    expectNoSecret([...plan.notes, engine.render(plan)].join("\n"));
  });

  it("gives each dialect's own statement, naming the login the install makes, quoted as its creation quotes it", async () => {
    const engine = pollingEngine(
      cockroachDialect,
      cockroachConnect({ installedTable: true, login: true }),
      { cursors: undefined },
    );
    const plan = planned(
      await engine.planInstall(listingsTarget, COCKROACH_ADMIN, {
        ...deps,
        allowInsecure: true,
        workerPassword: PASSWORD,
      }),
    );
    expect(plan.notes).toContain(
      `the worker login facetdb_worker exists already and keeps its password; if LISTINGS_URL has another one, run this as the admin with that password quoted in place of <…>: alter user "facetdb_worker" with password <the password in LISTINGS_URL>`,
    );
    expectNoSecret(plan.notes.join("\n"));
    // Oracle's login is its upper-case name, quoted as `create user` quotes it at install; the
    // placeholder is bare, so the statement pasted as printed cannot run.
    expect(oracleDialect.login?.changePassword("<the password in LISTINGS_URL>")).toBe(
      `alter user "FACETDB_WORKER" identified by <the password in LISTINGS_URL>`,
    );
    expect(oracleDialect.login?.secret(PASSWORD).text).toContain(
      `create user "FACETDB_WORKER" identified by`,
    );
    expect(cockroachDialect.login?.secret(PASSWORD).text).toContain(
      `create user if not exists "facetdb_worker"`,
    );
  });

  it("names no variable it does not know: the placeholder says what goes there all the same", async () => {
    const engine = engineOver(plainDialect, plainWorld(installed()));
    const { project, source, table, storage, onChange, questionSet } = target();
    const bare: EngineTarget = { project, source, table, storage, onChange, questionSet };
    const plan = planned(await engine.planInstall(bare, ADMIN, deps));
    expect(plan.notes).toContain(
      `the worker login facetdb_worker exists already and keeps its password; if the source's connection string has another one, run this as the admin with that password quoted in place of <…>: alter user "facetdb_worker" password <the worker password>`,
    );
  });

  it("stops at the login's statement when the login was made after the plan was read, its password untouched: the note's 'creates' is never said of it", async () => {
    const plan = planned(
      await engineOver(plainDialect, plainWorld({ columns: APP })).planInstall(target(), ADMIN, {
        ...deps,
        workerPassword: PASSWORD,
      }),
    );
    const at = plan.statements.findIndex((statement) => statement.secret === true);
    // Made meanwhile: the run's own read at the login's statement finds it.
    const meanwhile = plainWorld({ columns: APP, login: true });
    const ran = await engineOver(plainDialect, meanwhile).run(target(), plan, ADMIN, {
      ...deps,
      workerPassword: PASSWORD,
    });
    expect(ran.stopped).toEqual({
      at,
      refusal: {
        code: "worker-login-created",
        message:
          "the worker login facetdb_worker was created after this plan was read; its password was left as it is",
        fix: "run facetdb migrate again: it keeps that login's password and finishes the install",
      },
    });
    // No password was sent: the creation never ran, nor anything after it.
    expect(meanwhile.statements.some((one) => one.params.includes(PASSWORD))).toBe(false);
    expect(meanwhile.statements.some((one) => one.text.startsWith("create user"))).toBe(false);
    expect(ran.ran).toEqual(plan.statements.slice(0, at));
    expectNoSecret(JSON.stringify(ran));

    // Where the plan is one transaction, it rolled back: nothing was changed, and it says so.
    const whole: SqlDialect = { ...plainDialect, transactionalDdl: true };
    const wholePlan = planned(
      await engineOver(whole, plainWorld({ columns: APP })).planInstall(target(), ADMIN, {
        ...deps,
        workerPassword: PASSWORD,
      }),
    );
    const rolled = await engineOver(whole, plainWorld({ columns: APP, login: true })).run(
      target(),
      wholePlan,
      ADMIN,
      { ...deps, workerPassword: PASSWORD },
    );
    expect(rolled.stopped).toMatchObject({
      refusal: {
        message:
          "the worker login facetdb_worker was created after this plan was read; its password was left as it is, and nothing was changed",
      },
    });
    expect(rolled.ran).toEqual([]);
  });

  it("creates the login when it is still missing at the run, as the note says", async () => {
    const plan = planned(
      await engineOver(plainDialect, plainWorld({ columns: APP })).planInstall(target(), ADMIN, {
        ...deps,
        workerPassword: PASSWORD,
      }),
    );
    const client = plainWorld({ columns: APP });
    const ran = await engineOver(plainDialect, client).run(target(), plan, ADMIN, {
      ...deps,
      workerPassword: PASSWORD,
    });
    expect(ran.stopped).toBeUndefined();
    expect(client.statements.find((one) => one.text.startsWith("create user"))).toMatchObject({
      params: [PASSWORD],
    });
  });
});

describe("doctor's fix for a refused worker password", () => {
  const refusal = Object.assign(
    new Error(`password refused for facetdb_worker (password "${PASSWORD}")`),
    { code: "refused-password" },
  );

  it("names the admin's statement that gives the found login the password in the source's variable", async () => {
    const client = plainWorld(installed(), {
      when: (text) => text === plainDialect.login?.whoami,
      error: refusal,
    });
    const checks = await engineOver(plainDialect, client).doctor(target(), WORKER_URL, deps);
    expect(checks[0]).toMatchObject({
      name: "database",
      status: "fail",
      fix: `facetdb migrate keeps the password of a worker login it finds; if TICKETS_URL has another one, run this as the admin with that password quoted in place of <…>: alter user "facetdb_worker" password <the password in TICKETS_URL>`,
    });
    expectNoSecret(printed(checks));
    expectNoSecret(JSON.stringify(checks));
  });

  it("keeps the general fix for another login's refused password, and for any other error", async () => {
    const other = `plain://someone:${PASSWORD}@localhost/app`;
    const refused = plainWorld(installed(), {
      when: (text) => text === plainDialect.login?.whoami,
      error: refusal,
    });
    const general =
      "check the host, port, user and password in TICKETS_URL, and that the database accepts connections from this machine (a firewall or an allow-list)";
    expect((await engineOver(plainDialect, refused).doctor(target(), other, deps))[0]?.fix).toBe(
      general,
    );
    const down = plainWorld(installed(), {
      when: (text) => text === plainDialect.login?.whoami,
      error: new Error("connection refused"),
    });
    expect((await engineOver(plainDialect, down).doctor(target(), WORKER_URL, deps))[0]?.fix).toBe(
      general,
    );
  });

  it("reads each dialect's own refusal: CockroachDB's SQLSTATE 28P01, Oracle's ORA-01017", async () => {
    const refused = Object.assign(
      new Error("password authentication failed for user facetdb_worker"),
      { code: "28P01" },
    );
    const connect = cockroachConnect({ installedTable: true, login: true, refuse: refused });
    const engine = pollingEngine(cockroachDialect, connect, { cursors: undefined });
    const [database] = await engine.doctor(listingsTarget, COCKROACH_WORKER, {
      ...deps,
      allowInsecure: true,
    });
    expect(database?.fix).toBe(
      `facetdb migrate keeps the password of a worker login it finds; if LISTINGS_URL has another one, run this as the admin with that password quoted in place of <…>: alter user "facetdb_worker" with password <the password in LISTINGS_URL>`,
    );
    const oracleLogin = new EngineRefusal({
      code: "database-login",
      message: "Oracle refused the login of facetdb_worker on db:1521/FREEPDB1 (ORA-01017)",
      fix: "check the user and the password",
    });
    expect(oracleDialect.login?.refusedPassword(oracleLogin)).toBe(true);
    expect(oracleDialect.login?.refusedPassword(new Error("ORA-12541: no listener"))).toBe(false);
    expect(cockroachDialect.login?.refusedPassword(new Error("connection refused"))).toBe(false);
  });
});

describe("a stopped run names its statement's purpose", () => {
  it("has plain words for each purpose a polling plan tags", () => {
    const tagged: readonly StatementPurpose[] = [
      "settings",
      "columns",
      "marker",
      "login",
      "grants",
    ];
    const words = tagged.map(purposeWords);
    expect(words).toEqual([
      "the statement that sets up the run",
      "the statement that changes FacetDB's columns",
      "the statement that changes the table's project mark",
      "the statement that creates the worker login",
      "the statement that changes the worker login's rights",
    ]);
    expect(new Set(words).size).toBe(tagged.length);
  });

  it("says which statement stopped the run, and the driver's words cut to their fixed words, with no secret", async () => {
    const plan = planned(
      await engineOver(plainDialect, plainWorld({ columns: APP })).planInstall(target(), ADMIN, {
        ...deps,
        workerPassword: PASSWORD,
      }),
    );
    const at = plan.statements.findIndex((statement) => statement.purpose === "grants");
    const grant = plan.statements[at]?.text ?? "";
    // The driver quotes a value and both URLs' secrets, as a careless driver might.
    const failing = plainWorld(
      { columns: APP },
      {
        when: (text) => text === grant,
        error: new Error(
          `permission denied for "main"."tickets" (${ADMIN} ${PASSWORD}) at 'record 7: Puppy for sale'`,
        ),
      },
    );
    const ran = await engineOver(plainDialect, failing).run(target(), plan, ADMIN, {
      ...deps,
      workerPassword: PASSWORD,
    });
    expect(ran.stopped).toEqual({
      at,
      error:
        "the statement that changes the worker login's rights failed: permission denied for […]",
    });
    expectNoSecret(JSON.stringify(ran));
  });

  it("names the purpose of a column's statement and of the table's mark, and none for the run's own read", async () => {
    const plan = planned(
      await engineOver(plainDialect, plainWorld({ columns: APP })).planInstall(target(), ADMIN, {
        ...deps,
        workerPassword: PASSWORD,
      }),
    );
    for (const purpose of ["columns", "marker"] as const) {
      const at = plan.statements.findIndex((statement) => statement.purpose === purpose);
      const text = plan.statements[at]?.text ?? "";
      const ran = await engineOver(
        plainDialect,
        plainWorld(
          { columns: APP },
          { when: (sent) => sent === text, error: new Error("disk full") },
        ),
      ).run(target(), plan, ADMIN, { ...deps, workerPassword: PASSWORD });
      expect(ran.stopped).toEqual({ at, error: `${purposeWords(purpose)} failed: disk full` });
    }
    // The run's own read of the table's mark, before any statement: no statement to name.
    const reading = plainWorld(
      { columns: APP },
      { when: (text) => text === PLAIN_COLUMNS, error: new Error("connection lost") },
    );
    const ran = await engineOver(plainDialect, reading).run(target(), plan, ADMIN, {
      ...deps,
      workerPassword: PASSWORD,
    });
    expect(ran.stopped).toEqual({ at: 0, error: "connection lost" });
  });
});
