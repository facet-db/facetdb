import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { installSql } from "../install/index.ts";
import { statementLocks } from "../sql/index.ts";
import { createPgliteWorld, type PgliteWorld, resetPgliteWorld } from "../testing/index.ts";
import {
  expectedStorePrivileges,
  listStorePrivileges,
  planStoreAdminStep,
  readStoreLoginRights,
  storeTableRights,
} from "./access.ts";
import { STORE_TABLES, tableOf } from "./schema.ts";
import { runStoreStep } from "./step.ts";

/**
 * The store's step under `--store-admin-url`, on PGlite (one connection, a superuser: the shape of
 * the step and of its grants, not the rights of two logins, which store-admin.db.test.ts proves on
 * a real Postgres). The step's script is read by the lock list statement for statement; it grants
 * DATABASE_URL's login exactly the list `expectedStorePrivileges` names, which is the shared-store
 * install's rights table for table; a second plan is empty.
 */

let world: PgliteWorld;

beforeAll(async () => {
  world = await createPgliteWorld();
});

afterEach(async () => {
  await world.client.query("drop schema if exists facetdb cascade");
  await world.client.query("drop role if exists facetdb_store_t");
  await resetPgliteWorld(world);
});

afterAll(async () => {
  await world.close();
});

const LOGIN = "facetdb_store_t";

describe("the store's step under --store-admin-url", () => {
  it("is read by the lock list statement for statement", async () => {
    await world.client.query(`create role ${LOGIN} login`);
    const step = await planStoreAdminStep(world.client.query, LOGIN);
    if (step.kind !== "ready") {
      throw new Error(`refused: ${JSON.stringify(step)}`);
    }
    const settings = new Map<string, string>();
    for (const statement of step.statements) {
      expect(() => statementLocks(statement, settings), statement.slice(0, 80)).not.toThrow();
    }
  });

  it("grants the login exactly what the worker uses, then plans nothing", async () => {
    await world.client.query(`create role ${LOGIN} login`);
    const step = await planStoreAdminStep(world.client.query, LOGIN);
    if (step.kind !== "ready") {
      throw new Error(`refused: ${JSON.stringify(step)}`);
    }
    expect(step).toMatchObject({ behind: true, grants: true, handOver: [] });
    await runStoreStep(world.client, step.statements);
    expect(await listStorePrivileges(world.client.query, LOGIN)).toEqual(expectedStorePrivileges());
    const again = await planStoreAdminStep(world.client.query, LOGIN);
    expect(again).toMatchObject({ kind: "ready", statements: [], behind: false, grants: false });
  });

  it("refuses the admin's own login and a superuser, before anything", async () => {
    expect(await planStoreAdminStep(world.client.query, "postgres")).toEqual({
      kind: "refused",
      refusal: { kind: "same-login", login: "postgres" },
    });
    await world.client.query(`create role ${LOGIN} login superuser`);
    expect(await planStoreAdminStep(world.client.query, LOGIN)).toEqual({
      kind: "refused",
      refusal: { kind: "superuser", login: LOGIN },
    });
  });

  it("gives every store table the shared-store install's rights, from the one definition", () => {
    const script = installSql(
      { table: "listings", key: "id" },
      {
        questions: [{ type: "noul", name: "is_scam", instructions: "Scam?", stakes: "low" }],
        read: ["title"],
        model: "jev-1.14.0",
        thresholds: {},
      },
      { id: "p", name: "p" },
    ).map((statement) => statement.text);
    for (const name of STORE_TABLES) {
      expect(script).toContain(
        `grant ${storeTableRights(name)} on "facetdb"."${name}" to "facetdb_worker"`,
      );
    }
    // One line per listed table and the version table: a table the migrations create and the list
    // misses gets no rights, which the facetdb package's store-admin.db.test.ts finds in the catalog.
    expect(expectedStorePrivileges().filter((line) => line.startsWith("table "))).toHaveLength(
      STORE_TABLES.length + 1,
    );
  });

  it("reads what the connection's own login may do in the store: here, a superuser", async () => {
    expect(await readStoreLoginRights(world.client.query)).toMatchObject({
      superuser: true,
      onDatabase: true,
    });
  });

  it("refuses a login with CREATEROLE or CREATEDB before anything, naming both", async () => {
    await world.client.query(`create role ${LOGIN} login createrole createdb`);
    const step = await planStoreAdminStep(world.client.query, LOGIN);
    expect(step).toMatchObject({ kind: "refused", refusal: { kind: "excess", attributes: true } });
    if (step.kind !== "refused" || step.refusal.kind !== "excess") {
      throw new Error("not refused");
    }
    expect(step.refusal.rights.map((right) => right.words).sort()).toEqual([
      `${LOGIN} has CREATEDB`,
      `${LOGIN} has CREATEROLE`,
    ]);
  });

  it("refuses a right held through PUBLIC, which no revoke from the login takes back, with its fix", async () => {
    await world.client.query(`create role ${LOGIN} login`);
    const first = await planStoreAdminStep(world.client.query, LOGIN);
    if (first.kind !== "ready") {
      throw new Error(`refused: ${JSON.stringify(first)}`);
    }
    await runStoreStep(world.client, first.statements);
    await world.client.query("grant update on facetdb.decisions to public");
    // The login's own list shows it, as the login may use it.
    expect(await listStorePrivileges(world.client.query, LOGIN)).toContain(
      "table decisions: INSERT, SELECT, UPDATE",
    );
    expect(await planStoreAdminStep(world.client.query, LOGIN)).toMatchObject({
      kind: "refused",
      refusal: {
        kind: "excess",
        attributes: false,
        rights: [
          {
            label: "table decisions",
            priv: "UPDATE",
            words: "UPDATE on facetdb.decisions, held by PUBLIC, granted by postgres",
            holders: "PUBLIC",
            fix: "revoke update on table facetdb.decisions from public",
          },
        ],
      },
    });
  });

  it("reads a quoted store table back bare, for store-busy's words", () => {
    expect(tableOf('alter table "facetdb"."decisions" owner to current_user')).toBe(
      "facetdb.decisions",
    );
    expect(tableOf('grant select on table\n  "facetdb"."users",\n  "facetdb"."runs"\n  to x')).toBe(
      "facetdb.users",
    );
    expect(tableOf("create index decisions_by_time on facetdb.decisions (source_id)")).toBe(
      "facetdb.decisions",
    );
    expect(tableOf("set local search_path = pg_catalog, pg_temp")).toBeUndefined();
  });
});
