import type { EngineTarget, QuestionSet } from "@facetdb/core";
import { FakeClock } from "@facetdb/core/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPostgresEngine } from "../engine/index.ts";
import { installSql, migrate } from "../install/index.ts";
import { connectPostgres, type SqlClient } from "../sql/index.ts";
import { createScratchDatabase, type ScratchDatabase } from "../testing/index.ts";

/**
 * The worker only upserts the store's set in force (`question_sets_in_force`): every install
 * revokes its delete there, and a revoke takes back only grants made by the role running it, with
 * no error when it takes nothing (as the append-only logs). The script's check after the revoke
 * stops the migrate, naming the grantor, and rolls it back whole; a delete held through PUBLIC or a
 * role the worker is a member of stops it too, naming the revoke to run, and last the right itself
 * (a predefined role has no entry on the table). Migrate refuses any membership before anything
 * runs, so those branches are met by the printed script run by hand. Roles are cluster-wide, so
 * every role here carries the scratch database's name.
 */

const PASSWORD = "a-long-random-password-for-tests";
const TABLE = "facetdb.question_sets_in_force";
const SHORT = "question_sets_in_force";

const question = (name: string) =>
  ({ type: "noul", name, instructions: `Is it ${name}?`, stakes: "high" }) as const;

/** The listings example with one more question per name: a run that adds its column, or not. */
const questionSet = (...more: readonly string[]): QuestionSet => ({
  questions: [question("is_scam"), ...more.map(question)],
  read: ["title", "description"],
  model: "jev-1.14.0",
  thresholds: {},
});

let scratch: ScratchDatabase;
let admin: SqlClient;
/**
 * The server's superuser on the scratch database: the DBA's own session (`set role`) and a grant of
 * a predefined role, which only a superuser makes, are the world around FacetDB, never its steps.
 */
let server: SqlClient;
let owner: string;
let grantor: string;
const open: SqlClient[] = [];
/** Roles a test created besides FacetDB's, dropped once the scratch database is gone. */
const roles: string[] = [];

/** `facetdb migrate` again as the owner of the store's tables, with these questions. */
function again(...more: readonly string[]) {
  return migrate({
    adminUrl: scratch.url,
    print: () => undefined,
    plan: {
      source: { table: "listings" },
      questionSet: questionSet(...more),
      project: { id: "proj_listings", name: "Listings" },
      roleSuffix: scratch.roleSuffix,
    },
  });
}

/** One statement as the grantor (who holds delete on the table with grant option). */
function asGrantor(statement: string): Promise<void> {
  return server.transaction(async (query) => {
    await query(`set local role ${grantor}`);
    await query(statement);
  });
}

/** Every delete on the table but the owner's own and the grantor's: holder and grantor. */
function deletes(): Promise<readonly unknown[]> {
  return admin.query(
    `select coalesce(pg_catalog.pg_get_userbyid(nullif(x.grantee, 0::oid))::text, 'PUBLIC') as holder,
            pg_catalog.pg_get_userbyid(x.grantor)::text as grantor
       from pg_catalog.pg_class c cross join lateral pg_catalog.aclexplode(c.relacl) x
      where c.oid = $1::regclass and x.privilege_type = 'DELETE'
        and x.grantee <> c.relowner and x.grantee <> $2::regrole
      order by 1, 2`,
    [TABLE, grantor],
  );
}

/** The install script's own check on the set in force, as `facetdb migrate` prints it. */
function setInForceCheck(): string {
  const check = installSql(
    { table: "listings", key: "id" },
    questionSet(),
    { id: "proj_listings", name: "Listings" },
    { roleSuffix: scratch.roleSuffix },
  ).find((statement) => statement.text.includes("which no revoke from the worker takes back"));
  if (check === undefined) {
    throw new Error("the install script has no check on the set in force");
  }
  return check.text;
}

async function hasColumn(name: string): Promise<boolean> {
  const rows = await admin.query(
    `select 1 from information_schema.columns
      where table_schema = 'public' and table_name = 'listings' and column_name = $1`,
    [name],
  );
  return rows.length > 0;
}

beforeAll(async () => {
  scratch = await createScratchDatabase();
  admin = connectPostgres(scratch.url);
  open.push(admin);
  server = connectPostgres(scratch.superuserUrl);
  open.push(server);
  await admin.query(
    `create table public.listings (id serial primary key, title text, description text)`,
  );
  const installed = await migrate({
    adminUrl: scratch.url,
    print: () => undefined,
    plan: {
      source: { table: "listings" },
      questionSet: questionSet(),
      project: { id: "proj_listings", name: "Listings" },
      roleSuffix: scratch.roleSuffix,
      workerPassword: PASSWORD,
    },
  });
  if (!installed.ok) {
    throw new Error(installed.reason);
  }
  owner = String((await admin.query(`select current_user as name`))[0]?.["name"]);
  // A DBA who is not the owner of the store's tables, with delete there and the right to give it.
  grantor = `${scratch.name}_grantor`;
  roles.push(grantor);
  await admin.query(`create role ${grantor} nologin`);
  await admin.query(`grant usage on schema facetdb to ${grantor}`);
  await admin.query(`grant delete on ${TABLE} to ${grantor} with grant option`);
});

afterAll(async () => {
  // Every step is tried whatever the ones before it did, and the first error is thrown at the end:
  // no role stays on the shared server only because a close or the database's drop threw first.
  const errors: unknown[] = [];
  const attempt = async (step: () => Promise<void>) => {
    try {
      await step();
    } catch (error) {
      errors.push(error);
    }
  };
  for (const connection of open.splice(0).reverse()) {
    await attempt(() => connection.close());
  }
  await attempt(() => scratch.drop());
  for (const role of roles.splice(0).reverse()) {
    await attempt(() => scratch.admin(`drop role if exists ${role}`));
  }
  if (errors.length > 0) {
    throw errors[0];
  }
});

describe("the worker's delete on the store's set in force, after the install's revoke", () => {
  it("a plain install passes, and the worker login cannot delete there", async () => {
    expect(await again()).toMatchObject({ ok: true, applied: true });
    expect(await deletes()).toEqual([]);
    const worker = connectPostgres(scratch.as(scratch.workerRole, PASSWORD));
    open.push(worker);
    const refused = await worker.query(`delete from ${TABLE}`).then(
      () => "",
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
    expect(refused).toContain("permission denied");
  });

  it("a delete the owner granted (the first install of store migration 8) is taken back", async () => {
    await admin.query(`grant delete on ${TABLE} to ${scratch.workerRole}`);
    expect(await deletes()).toEqual([{ holder: scratch.workerRole, grantor: owner }]);
    expect(await again()).toMatchObject({ ok: true, applied: true });
    expect(await deletes()).toEqual([]);
  });

  it("a delete another role granted stops facetdb migrate, naming that role, and changes nothing; the owner's run passes once it is revoked", async () => {
    await asGrantor(`grant delete on ${TABLE} to ${scratch.workerRole}`);
    // Through the CLI's own path: the engine's run reports the script's refusal by its code.
    const engine = createPostgresEngine({
      connect: connectPostgres,
      pgHost: undefined,
      roleSuffix: scratch.roleSuffix,
    });
    const deps = { clock: new FakeClock(0), allowInsecure: false, storeShared: true } as const;
    const target: EngineTarget = {
      project: { id: "proj_listings", name: "Listings" },
      source: "listings",
      table: "listings",
      storage: "inline",
      onChange: "reset",
      questionSet: questionSet("is_direct"),
    };
    const planned = await engine.planInstall(target, scratch.url, deps);
    if (!planned.ok) {
      throw new Error(planned.refusal.message);
    }
    const ran = await engine.run(target, planned.plan, scratch.url, deps);
    expect(ran.stopped).toMatchObject({
      refusal: {
        code: "migrate-refused",
        message: `the worker login still holds DELETE on ${SHORT}, granted by ${grantor}, after the revoke; Postgres takes back only grants made by the role that runs it. Run as ${grantor}: revoke delete on ${TABLE} from ${scratch.workerRole}; then run facetdb migrate again; nothing was changed.`,
      },
    });
    expect(await hasColumn("is_direct")).toBe(false);
    expect(await deletes()).toEqual([{ holder: scratch.workerRole, grantor }]);

    await asGrantor(`revoke delete on ${TABLE} from ${scratch.workerRole}`);
    expect(await again("is_direct")).toMatchObject({ ok: true, applied: true });
    expect(await hasColumn("is_direct")).toBe(true);
    expect(await deletes()).toEqual([]);
  });

  it("a delete granted with grant option stops it the same way", async () => {
    await asGrantor(`grant delete on ${TABLE} to ${scratch.workerRole} with grant option`);
    const refused = await again("is_optioned");
    expect(refused).toMatchObject({ ok: false });
    if (!refused.ok) {
      expect(refused.reason).toContain(`DELETE on ${SHORT}, granted by ${grantor}, after`);
      expect(refused.reason).toContain(
        `Run as ${grantor}: revoke delete on ${TABLE} from ${scratch.workerRole}; then run facetdb migrate again`,
      );
    }
    expect(await hasColumn("is_optioned")).toBe(false);

    await asGrantor(`revoke delete on ${TABLE} from ${scratch.workerRole}`);
    expect(await again("is_optioned")).toMatchObject({ ok: true, applied: true });
    expect(await hasColumn("is_optioned")).toBe(true);
  });

  it("a delete held through PUBLIC stops it, naming the revoke the grantor runs", async () => {
    await asGrantor(`grant delete on ${TABLE} to public`);
    const refused = await again("is_public");
    expect(refused).toMatchObject({
      ok: false,
      reason: `the worker login holds DELETE on ${SHORT} through PUBLIC, granted by ${grantor}, which no revoke from the worker takes back. Run as ${grantor}: revoke delete on ${TABLE} from public; then run facetdb migrate again; nothing was changed.`,
    });
    expect(await hasColumn("is_public")).toBe(false);
    expect(await deletes()).toEqual([{ holder: "PUBLIC", grantor }]);

    await asGrantor(`revoke delete on ${TABLE} from public`);
    expect(await again("is_public")).toMatchObject({ ok: true, applied: true });
    expect(await hasColumn("is_public")).toBe(true);
  });

  it("a delete held through a role the worker is a member of stops it, naming that role", async () => {
    const group = `${scratch.name}_group`;
    roles.push(group);
    await admin.query(`create role ${group} nologin`);
    await admin.query(`grant ${group} to ${scratch.workerRole}`);
    await asGrantor(`grant delete on ${TABLE} to ${group}`);
    try {
      // facetdb migrate refuses any membership before anything runs (least privilege)...
      const refused = await again("is_grouped");
      expect(refused).toMatchObject({ ok: false });
      if (!refused.ok) {
        expect(refused.reason).toContain(`is a member of ${group}`);
      }
      expect(await hasColumn("is_grouped")).toBe(false);
      // ...so the script's own check meets it when the printed script runs by hand.
      const raised = await admin.query(setInForceCheck()).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(raised).toMatchObject({
        code: "FD052",
        message: `FacetDB: the worker login holds DELETE on ${SHORT} through ${group}, granted by ${grantor}, which no revoke from the worker takes back. Run as ${grantor}: revoke delete on ${TABLE} from ${group}; then run facetdb migrate again; nothing was changed.`,
      });
      await asGrantor(`revoke delete on ${TABLE} from ${group}`);
      await admin.query(setInForceCheck());
    } finally {
      await admin.query(`revoke ${group} from ${scratch.workerRole}`);
    }
    expect(await again("is_grouped")).toMatchObject({ ok: true, applied: true });
    expect(await hasColumn("is_grouped")).toBe(true);
  });

  it("a delete held through a predefined role, with no grant on the table, stops it by the right itself", async () => {
    await server.query(`grant pg_write_all_data to ${scratch.workerRole}`);
    try {
      // facetdb migrate refuses the membership before anything runs...
      const refused = await again("is_predefined");
      expect(refused).toMatchObject({ ok: false });
      if (!refused.ok) {
        expect(refused.reason).toContain("is a member of pg_write_all_data");
      }
      expect(await hasColumn("is_predefined")).toBe(false);
      // ...and the printed script run by hand: no access list names it, the right itself does.
      expect(await deletes()).toEqual([]);
      const raised = await admin.query(setInForceCheck()).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(raised).toMatchObject({
        code: "FD052",
        message: `FacetDB: the worker login can still delete from ${SHORT} (it owns the table, is a superuser, or holds the right through a role it is a member of); give the table back to the store's owner, or take the superuser or that membership from the worker, then run facetdb migrate again; nothing was changed.`,
      });
    } finally {
      await server.query(`revoke pg_write_all_data from ${scratch.workerRole}`);
    }
    await admin.query(setInForceCheck());
    expect(await again("is_predefined")).toMatchObject({ ok: true, applied: true });
    expect(await hasColumn("is_predefined")).toBe(true);
  });
});
