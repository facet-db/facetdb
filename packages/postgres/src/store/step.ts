import { LOCK_TIMEOUT, type SqlClient, type SqlQuery } from "../sql/index.ts";
import {
  LOCK_NOT_AVAILABLE,
  rekeyNotes,
  SCHEMA_VERSION,
  StoreBusyError,
  storeStepStatements,
  storeVersion,
  tableOf,
} from "./schema.ts";

/**
 * The store's step of `facetdb migrate`. It runs on its own, in its own transaction, before any
 * source's install, also when the store is the source's own database: a store migration that builds
 * an index on a large log then holds the store's tables while it builds, never a customer's table.
 * Planned by reading where the store stands (nothing is changed), printed as `storeScript`, and run
 * as printed, statement for statement.
 */

/** Where the store stands against this FacetDB, and what its step runs. */
export type StoreStep =
  /** Every migration this FacetDB knows is applied: the step runs nothing. */
  | { readonly kind: "current" }
  /** Written by a newer FacetDB: refused, never guessed at. */
  | { readonly kind: "newer"; readonly newest: number }
  | {
      /** Absent, or behind this FacetDB. */
      readonly kind: "behind";
      /** The step's statements (`storeStepStatements`), run in one transaction as printed. */
      readonly statements: readonly string[];
      /** What its migrations cannot settle (store version 4's shared logs), said before it runs. */
      readonly notes: readonly string[];
      /** Whether the login may create the store's tables, so the CLI refuses in words before a run. */
      readonly mayCreate: boolean;
    };

/**
 * Reads where the store stands and plans its step; nothing is changed. `lockTimeout` is the step's
 * lock timeout (`LOCK_TIMEOUT`, the install's ten seconds), shorter only in a test.
 */
export async function planStoreStep(
  query: SqlQuery,
  lockTimeout: string = LOCK_TIMEOUT,
): Promise<StoreStep> {
  const found = await storeVersion(query);
  if (found.kind === "found" && found.newest > SCHEMA_VERSION) {
    return { kind: "newer", newest: found.newest };
  }
  if (found.kind === "found" && found.current) {
    return { kind: "current" };
  }
  const may = await query(
    `select case when to_regnamespace('facetdb') is null
                 then has_database_privilege(current_database(), 'create')
                 else has_schema_privilege('facetdb', 'create') end as may`,
  );
  return {
    kind: "behind",
    statements: storeStepStatements(lockTimeout),
    notes: await rekeyNotes(query),
    mayCreate: may[0]?.["may"] === true,
  };
}

/** A store script as the engines print theirs: one transaction, a blank line between statements. */
export function storeScript(statements: readonly string[]): string {
  return `begin;\n\n${statements.join(";\n\n")};\n\ncommit;\n`;
}

// The store's migration at open (`migrateStore`) stops at the same lock timeout with the same
// error; the CLI words each for its own command (store-door.ts).
export { StoreBusyError };

/**
 * Runs the step's statements, exactly as given (the script shown), in one transaction: it commits
 * whole or not at all, so a crash leaves the store where it was and the next migrate shows the same
 * step again. A store a newer FacetDB wrote meanwhile fails with `STORE_NEWER_STATE`, rolled back; a
 * statement that waited past the lock timeout fails as `StoreBusyError`, naming the table, rolled back.
 */
export async function runStoreStep(
  client: SqlClient,
  statements: readonly string[],
): Promise<void> {
  let at: string | undefined;
  try {
    await client.transaction(async (query) => {
      for (const statement of statements) {
        at = statement;
        await query(statement);
      }
    });
  } catch (error) {
    // The driver's error is a boundary, read by its code.
    if (typeof error === "object" && error !== null && "code" in error) {
      if (error.code === LOCK_NOT_AVAILABLE) {
        // The store's advisory lock comes before the step's own lock timeout: it stops only under
        // a role's or database's, behind another FacetDB migrating the store.
        throw at?.startsWith("select pg_advisory_xact_lock(") === true
          ? new StoreBusyError(undefined, true)
          : new StoreBusyError(at === undefined ? undefined : tableOf(at));
      }
    }
    throw error;
  }
}
