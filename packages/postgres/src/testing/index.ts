import type { PGlite } from "@electric-sql/pglite";
import type { Clock } from "@facetdb/core";
import { createStore, type Store } from "../store/index.ts";

// The cases under a CREATEROLE admin that is not a superuser, on a given server.
export {
  type AdminShape,
  leastPrivilegeLife,
  leastPrivilegeStore,
  leastPrivilegeStoreHandOver,
  noInheritUpgrade,
  type Storage,
} from "./least-privilege.ts";
export {
  createPgliteWorld,
  freshPglite,
  type PgliteWorld,
  resetPglite,
  resetPgliteWorld,
} from "./pglite.ts";
// A polling install as it was before the install marked a table's project (the pinned fixture's).
export { pollingInstallSql } from "./polling.ts";
export {
  createScratchDatabase,
  SCRATCH_ADMIN_VARIABLE,
  type ScratchAdmin,
  type ScratchDatabase,
  type ScratchOptions,
  scratchAdmin,
  serverUrl,
} from "./postgres.ts";
// A client answering doctor's pooler probe from a session of its own, as on a server.
export { ownSession, sessionNumbers } from "./sessions.ts";
// The world the uninstall and prune tests (install/) and the engine's tests (engine/) share.
export {
  APP_COLUMNS,
  columns,
  count,
  decisionLog,
  everyType,
  freshWorld,
  install,
  LOG_ID,
  logOf,
  present,
  project,
  q,
  recording,
  registerSource,
  runUninstall,
  SOURCE_ID,
  snapshot,
  useUninstallWorld,
  withoutCategory,
  world,
} from "./uninstall-world.ts";

/** The secret every test store is made with; it protects nothing. */
export const TEST_SECRET = "a-long-random-secret-for-tests-only";

/** The engine type, for tests of packages that use PGlite through these helpers only (the server). */
export type { PGlite } from "@electric-sql/pglite";

/**
 * The real FacetDB store over the test file's in-memory PGlite, for tests of packages that use the
 * store but do not depend on PGlite themselves (the check API). The file boots the engine once
 * (`freshPglite` in `beforeAll`) and resets it after each test; `close` lets go of the store and
 * leaves the engine to the file.
 */
export async function createMemoryStore(
  clock: Clock,
  pglite: PGlite,
): Promise<{ readonly store: Store; close(): Promise<void> }> {
  const store = await createStore({ pglite, secret: TEST_SECRET, clock });
  return { store, close: () => store.close() };
}
