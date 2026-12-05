import { randomBytes } from "node:crypto";
import { scramVerifier } from "@facetdb/core";
import { enqueueRole, workerRole } from "../install/index.ts";
import { connectPostgres, quoteIdent, quoteLiteral } from "../sql/index.ts";

/**
 * A scratch database on the server `DATABASE_URL` names, for `*.db.test.ts`: created with a random
 * name, dropped (with force) when the test is done, so a database that holds a FacetDB install or
 * store is never touched. `DATABASE_URL` is a server, not a database; its role is the server's
 * administrator (the CI one and `facetdb-pg`'s are superusers). Missing, it is an environment
 * error, not a code one.
 *
 * Roles are cluster-wide, so each scratch database also has its own role suffix: a suite installs
 * with `roleSuffix` and logs in as `workerRole`, and `drop` removes exactly those two roles. Files
 * run in parallel, and two `test:db` runs share a server, without touching each other's logins.
 *
 * Two admins. By default `url` logs in as `DATABASE_URL`'s own role, the superuser. With `admin:
 * "createrole"` (or `FACETDB_TEST_ADMIN=createrole` in the environment, which runs every suite that
 * way) the server's superuser first makes an admin of this database's own: a login with CREATEROLE
 * and CREATEDB and nothing else (not a superuser, no BYPASSRLS, no REPLICATION, a member of no
 * role), which owns the database, as Supabase's and Neon's admins are not superusers (theirs are
 * members of the service's own roles too, which this one is not); `url` logs in as it, so
 * everything a suite does through `url` (install, migrate, prune, uninstall, the store's
 * migrations) runs with that admin's rights. `admin()` and `drop()` stay the server's superuser:
 * the world a test sets up around FacetDB (an application's role, a second database) and the
 * cleanup are the server's administration, not FacetDB's.
 */
export type ScratchDatabase = {
  /** The connection string of the scratch database, as its admin (`adminRole`). */
  readonly url: string;
  readonly name: string;
  /** The role `url` logs in as: `DATABASE_URL`'s, or this database's own CREATEROLE admin. */
  readonly adminRole: string;
  /** Which admin `url` logs in as. */
  readonly adminKind: ScratchAdmin;
  /**
   * The same database as the server's superuser (`url` itself by default): for what a test sets up
   * or watches around FacetDB that is the server's to do, never for a step of FacetDB's. Acting as
   * an application's role (`set role`), turning triggers off (`session_replication_role`), granting
   * a predefined role, reading another role's sessions in `pg_stat_activity` or ending one.
   */
  readonly superuserUrl: string;
  /** This database's role suffix (`_t` and 6 hex digits): pass it to `migrate`, `prune` and `uninstall`. */
  readonly roleSuffix: string;
  /** The worker login an install with `roleSuffix` creates. */
  readonly workerRole: string;
  /** The trigger functions' owner an install with `roleSuffix` creates. */
  readonly enqueueRole: string;
  /** The same database as another role (the worker login), for permission tests. */
  as(user: string, password: string): string;
  /** Runs one statement on the server's maintenance connection, as its superuser (role and database administration). */
  admin(text: string): Promise<void>;
  /**
   * Drops the database, then its two roles (`workerRole`, `enqueueRole`), then its own admin when
   * it has one: every step is tried, and the first error is thrown once all have been.
   */
  drop(): Promise<void>;
};

/**
 * Who administers a scratch database: `superuser`, the server URL's own role; `createrole`, a
 * login of the database's own with CREATEROLE and CREATEDB and no superuser (a managed service's
 * admin: Supabase's `postgres`, Neon's `neondb_owner`).
 */
export type ScratchAdmin = "superuser" | "createrole";

/** The environment variable that runs every db suite under the CREATEROLE admin. */
export const SCRATCH_ADMIN_VARIABLE = "FACETDB_TEST_ADMIN";

export type ScratchOptions = {
  /** The server, a superuser's URL; `DATABASE_URL` when absent. */
  readonly server?: string;
  /** The admin `url` logs in as; `FACETDB_TEST_ADMIN`'s, `superuser` when that is unset. */
  readonly admin?: ScratchAdmin;
  /**
   * The CREATEROLE admin's INHERIT attribute: true (Postgres's default) unless false is given.
   * Ignored for the superuser.
   */
  readonly inherit?: boolean;
  /**
   * Settings of the CREATEROLE admin's own (`alter role … set`), for every session it opens: a
   * role's setting, gone with the role, never the server's. Ignored for the superuser.
   */
  readonly settings?: Readonly<Record<string, string>>;
};

/** A setting's name, as `alter role … set` takes it unquoted. */
const SETTING_NAME = /^[a-z_]+$/;

export function serverUrl(): string {
  const url = process.env["DATABASE_URL"];
  if (url === undefined || url === "") {
    throw new Error(
      "environment, not code: DATABASE_URL is unset (point it at a Postgres 13+; the CI workflow starts one)",
    );
  }
  return url;
}

/** The admin the environment asks for: `FACETDB_TEST_ADMIN`, unset or empty for the superuser. */
export function scratchAdmin(): ScratchAdmin {
  const value = process.env[SCRATCH_ADMIN_VARIABLE];
  if (value === undefined || value === "" || value === "superuser") {
    return "superuser";
  }
  if (value === "createrole") {
    return "createrole";
  }
  throw new Error(
    `environment, not code: ${SCRATCH_ADMIN_VARIABLE} is ${JSON.stringify(value)}; it is createrole, superuser or unset`,
  );
}

/**
 * Runs statements in order on one connection to `url`, closed afterwards. Each runs whatever the
 * ones before it did, and the first error is thrown once all have run: a cleanup that fails
 * half-way still does all it can.
 */
async function run(url: string, ...texts: readonly string[]): Promise<void> {
  const client = connectPostgres(url);
  const errors: unknown[] = [];
  try {
    for (const text of texts) {
      try {
        await client.query(text);
      } catch (error) {
        errors.push(error);
      }
    }
  } finally {
    await client.close();
  }
  if (errors.length > 0) {
    throw errors[0];
  }
}

/** The URL of `database` on `server`, logged in as `user` when one is given. */
function databaseUrl(
  server: string,
  database: string,
  login?: { readonly user: string; readonly password: string },
): string {
  const url = new URL(server);
  url.pathname = `/${database}`;
  if (login !== undefined) {
    url.username = encodeURIComponent(login.user);
    url.password = encodeURIComponent(login.password);
  }
  return url.toString();
}

/**
 * Drops every role the CREATEROLE admin `admin` made, before the admin itself: on Postgres 16 and
 * later its maker holds each such role with ADMIN OPTION (a grant the bootstrap superuser records),
 * and a membership the admin granted in one of them makes the admin undroppable while it stands.
 * Those roles are this scratch database's (an application's role a suite made as its admin), so
 * none outlives it on the shared server. On Postgres 15 and earlier nothing is recorded, and
 * nothing is dropped here.
 */
function dropAdministered(admin: string): string {
  return `do $$
declare
  made text;
begin
  for made in
    select m.roleid::regrole::text from pg_catalog.pg_auth_members m
     where m.member = ${quoteLiteral(quoteIdent(admin))}::regrole and m.admin_option
       and m.roleid <> m.member
  loop
    execute 'drop role if exists ' || made;
  end loop;
end $$`;
}

export async function createScratchDatabase(
  options: ScratchOptions = {},
): Promise<ScratchDatabase> {
  const server = options.server ?? serverUrl();
  const adminKind = options.admin ?? scratchAdmin();
  const name = `facetdb_test_${randomBytes(6).toString("hex")}`;
  const roleSuffix = `_t${randomBytes(3).toString("hex")}`;
  const roles = [workerRole(roleSuffix), enqueueRole(roleSuffix)] as const;
  const admin = (text: string): Promise<void> => run(server, text);
  // The CREATEROLE admin: its own name (the suffix's, so a role left behind names its database),
  // a password nothing else knows, sent as a SCRAM verifier. Exactly CREATEROLE, CREATEDB and LOGIN:
  // the rest spelled out, so no server default can add to it.
  const own =
    adminKind === "createrole"
      ? { user: `facetdb_admin${roleSuffix}`, password: randomBytes(18).toString("hex") }
      : undefined;
  const settings = Object.entries(options.settings ?? {});
  for (const [setting] of settings) {
    if (!SETTING_NAME.test(setting)) {
      throw new Error(`a setting's name is lower-case letters and _ only, not ${setting}`);
    }
  }
  if (own !== undefined) {
    await admin(
      `create role ${quoteIdent(own.user)} login createrole createdb nosuperuser ${options.inherit === false ? "noinherit" : "inherit"} noreplication nobypassrls password ${quoteLiteral(scramVerifier(own.password))}`,
    );
  }
  try {
    if (own !== undefined) {
      for (const [setting, value] of settings) {
        await admin(`alter role ${quoteIdent(own.user)} set ${setting} = ${quoteLiteral(value)}`);
      }
    }
    await admin(
      `create database ${quoteIdent(name)}${own === undefined ? "" : ` owner ${quoteIdent(own.user)}`}`,
    );
  } catch (error) {
    if (own !== undefined) {
      await run(server, `drop role if exists ${quoteIdent(own.user)}`);
    }
    throw error;
  }
  const url = databaseUrl(server, name, own);
  const superuserUrl = databaseUrl(server, name);
  const adminRole = own?.user ?? decodeURIComponent(new URL(server).username);
  return {
    url,
    name,
    adminRole,
    adminKind,
    superuserUrl,
    roleSuffix,
    workerRole: roles[0],
    enqueueRole: roles[1],
    as(user, password) {
      const login = new URL(url);
      login.username = user;
      login.password = password;
      return login.toString();
    },
    admin,
    drop() {
      // Everything the two roles own or were granted is in this database, so dropping it (with
      // force: a connection left open is ended) leaves them nothing, and `drop role` succeeds.
      // `drop owned` inside the database would not: the trigger functions the enqueue role owns
      // are what the admin's triggers depend on. Only this database's roles, never another
      // file's or another run's; the admin last, once the roles it administered are gone. Each
      // step runs even when one before it failed (`run`): no login role stays on the shared
      // server only because an earlier statement threw.
      return run(
        server,
        `drop database if exists ${quoteIdent(name)} with (force)`,
        ...roles.map((role) => `drop role if exists ${quoteIdent(role)}`),
        ...(own === undefined
          ? []
          : [dropAdministered(own.user), `drop role if exists ${quoteIdent(own.user)}`]),
      );
    },
  };
}
