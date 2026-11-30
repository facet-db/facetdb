/**
 * @facetdb/sql-polling/pooler: doctor's probe for a transaction-mode pooler, one for the
 * Postgres engine, the CLI's store door and this package's polling engine. A subpath of its own
 * because it imports types alone: `@facetdb/postgres` uses it without loading the polling engine.
 */
export { MOVED_SESSION, probePooler, SHARED_SESSION } from "./engine/pooler.ts";
