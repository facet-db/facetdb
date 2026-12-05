import type { PGlite } from "@electric-sql/pglite";
import {
  type AlertStore,
  type Clock,
  type CursorStore,
  type DecisionLog,
  type LostFeedRows,
  nextVersion,
  type QuestionSet,
  type QuestionSetVersion,
  type ReviewQueue,
  type UsageStore,
  type VersionModels,
} from "@facetdb/core";
import type { PollingLeases } from "@facetdb/sql-polling";
import { connectPostgres, pgliteClient, type SqlClient, type SqlConnect } from "../sql/index.ts";
import {
  createStoreConnector,
  type StoreConnector,
  type StoreConnectorOptions,
} from "./connector.ts";
import { createCrypto, newSalt, requireSecret } from "./crypto.ts";
import {
  createDecisionLog,
  type DecisionSearch,
  type DecisionSearchPage,
  searchDecisions,
} from "./decision-log.ts";
import { type LogSnapshot, readLogSnapshot } from "./log-snapshot.ts";
import { createAlertStore, createCursorStore, createUsageStore } from "./operations.ts";
import { createPollingLeases } from "./polling-lease.ts";
import {
  answerVersionModel,
  type QuestionSetInForce,
  type ReplacedInForce,
  readQuestionSetHistory,
  readQuestionSetInForce,
  readQuestionSets,
  readReplacedInForce,
  type StoredQuestionSetVersion,
  writeQuestionSetInForce,
} from "./question-sets.ts";
import { createReviewQueue } from "./reviews.ts";
import { integer, text, toMs } from "./rows.ts";
import { createRunStore, type RunStore } from "./runs.ts";
import { migrateStore } from "./schema.ts";
import {
  type ApiKeyStore,
  type CredentialStore,
  createApiKeyStore,
  createCredentialStore,
} from "./secrets.ts";
import { sourceIdOf } from "./source-id.ts";
import { createUsersStore, type UsersStore } from "./users.ts";
import {
  claimVersionProbe,
  clearVersionHold,
  readVersionHold,
  setVersionHold,
} from "./version-hold.ts";

export type StoreOptions = {
  /**
   * The value of `FACETDB_SECRET`. It comes from the environment, so it may be missing: the store
   * refuses to start without it, naming the variable.
   */
  readonly secret: string | undefined;
  readonly clock: Clock;
  /** Opens the driver for a `url`; defaults to postgres.js. Tests pass PGlite through the same type. */
  readonly connect?: SqlConnect;
  /**
   * The most connections the store's pool opens at once (the driver's default when unset). The
   * worker passes its in-flight limit plus two, so each lane has a connection when it needs one.
   */
  readonly maxConnections?: number;
  /**
   * Allows a connection without TLS to a host that is not on this machine. Off unless set, and the
   * composition root sets it only from an explicit flag of the operator's.
   */
  readonly allowInsecure?: boolean;
  /** Hears of a stored row the store cannot trust (a reviewer account's unreadable hash), once each. */
  readonly warn?: (message: string) => void;
  /**
   * How long opening a store that is behind waits for a store table before it stops as
   * `StoreBusyError` (`migrateStore`'s lock timeout, the install's ten seconds when unset); shorter
   * only in a test.
   */
  readonly migrateLockTimeout?: string;
} & (
  | {
      readonly url: string;
      /**
       * The environment's `PGHOST`, where the driver connects when the URL names no host
       * (`postgres:///db`); the composition root reads it, `undefined` when it is unset.
       */
      readonly pgHost: string | undefined;
      readonly pglite?: undefined;
    }
  | { readonly pglite: PGlite; readonly url?: undefined }
);

/**
 * A source's kind in `facetdb.sources`: `plugin` is a database table's source (the worker and the
 * backfill register one under the name, its log written under its id; the name is older than plugin
 * sources), `api` an API source, and `plugin-source` a source a plugin reads. Uninstall and purge
 * act on `plugin` alone: an API or plugin source keeps its records and log in the store and is
 * never a table to uninstall.
 */
export type SourceKind = "plugin" | "plugin-source" | "api";

export type Store = {
  readonly usage: UsageStore;
  readonly alerts: AlertStore;
  /** With the removal of a source's `lost:` row a finished whole-set backfill read. */
  readonly cursors: CursorStore & LostFeedRows;
  /** Each polling source's lease, a row of the same cursors: one worker polls it at a time. */
  readonly pollingLeases: PollingLeases;
  readonly credentials: CredentialStore;
  readonly apiKeys: ApiKeyStore;
  /** The review queue of every source: the worker keeps it, the review screens read it. */
  readonly reviews: ReviewQueue;
  /** The open-source studio's reviewer accounts (`facetdb users`; the worker login only reads them). */
  readonly users: UsersStore;
  /** The run log: the worker's rows and prune, and the page the dashboard reads. */
  readonly runs: RunStore;
  /** Registers a project; registering it again changes nothing. */
  ensureProject(project: { readonly id: string; readonly name: string }): Promise<void>;
  /**
   * What opening the store migrated and could not settle (store version 4's shared logs), for the
   * caller to print; empty when the store was already current.
   */
  readonly migrationNotes: readonly string[];
  /**
   * Registers a plugin or API source of a project under `sourceIdOf(projectId, name)`, the id its
   * log, versions and records are keyed by; registering it again changes nothing.
   */
  ensureSource(source: {
    readonly projectId: string;
    readonly name: string;
    readonly kind: SourceKind;
  }): Promise<void>;
  /** The decision log of one source. */
  log(sourceId: string): DecisionLog;
  /**
   * Runs `work` on one snapshot of a source's log, in one `repeatable read, read only` transaction
   * on one of the store's connections, ended when `work` settles (`readLogSnapshot`): `facetdb
   * export`. Inside `work`, read through the snapshot alone: a store opened on one connection
   * answers nothing else until it ends.
   */
  logSnapshot<T>(sourceId: string, work: (snapshot: LogSnapshot) => Promise<T>): Promise<T>;
  /**
   * Searches one source's log, newest first, over the time index: the Decisions page's filters,
   * each answer with the decision its version's thresholds made of it.
   */
  searchDecisions(search: DecisionSearch): Promise<DecisionSearchPage>;
  /**
   * The question-set versions of one source: `record` stores the set under the version it should
   * run under, which is the previous one when its content is unchanged and the next otherwise.
   * `versions` reads the saved sets of the given versions; one the store does not keep is absent.
   * `history` reads the newest `limit` versions, newest first, with their times and sets. `run`
   * writes the set the source's worker runs from now on, whole, under its version (store migration
   * 8; the worker calls it after `record` at every loop open), and `inForce` reads it: null until a
   * worker has recorded one. `record` alone writes no such row: `facetdb backfill` records a
   * version too, and must not pass for the worker. `run` answers the row it replaced, read under
   * the source's version lock, the one `record` takes: of two workers that open the same new
   * version at once, one is answered the old version and the other the new one, so the worker's
   * Question set changed alert is raised once. `answeredBy` is core's `VersionModels`: the model a
   * version is held to, set by its first answer; with `readHold`, `setHold`, `clearHold` and
   * `claimProbe`, the version's hold every worker of the store shares (store migration 12).
   */
  questionSets: VersionModels & {
    latest(sourceId: string): Promise<QuestionSetVersion | undefined>;
    history(sourceId: string, limit: number): Promise<readonly StoredQuestionSetVersion[]>;
    record(sourceId: string, questionSet: QuestionSet): Promise<QuestionSetVersion>;
    versions(
      sourceId: string,
      versions: readonly number[],
    ): Promise<ReadonlyMap<number, QuestionSet>>;
    inForce(sourceId: string): Promise<QuestionSetInForce | null>;
    run(
      sourceId: string,
      version: number,
      questionSet: QuestionSet,
    ): Promise<ReplacedInForce | null>;
  };
  /** The queue and records of one source, claimed with `skip locked`. */
  connector(options: StoreConnectorOptions): StoreConnector;
  /** Lets go of the connection (a PGlite handed in stays open: its owner closes it). */
  close(): Promise<void>;
};

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const TLS_MODES = new Set(["require", "verify-ca", "verify-full"]);
/** The modes that may send the password in the clear; they win over `ssl=true`. */
const PLAINTEXT_MODES = new Set(["disable", "allow", "prefer"]);

/** A connection string `requireTls` refuses: the host it would reach in the clear, and how it got there. */
export class PlaintextUrlError extends Error {
  /** The host the driver would connect to (from the URL, or `PGHOST` when the URL names none). */
  readonly host: string;
  /** The URL names no host, so the driver takes `PGHOST`: the fix is there, or in the URL. */
  readonly viaPgHost: boolean;
  constructor(host: string, viaPgHost: boolean) {
    super(
      viaPgHost
        ? `the store URL names no host, so the driver connects to PGHOST (${host}) without TLS; add ?sslmode=require to the URL, point PGHOST at this machine or a socket directory, or set allowInsecure if that network is trusted`
        : `the store URL reaches ${host} without TLS; add ?sslmode=require to it, or set allowInsecure if that network is trusted`,
    );
    this.name = "PlaintextUrlError";
    this.host = host;
    this.viaPgHost = viaPgHost;
  }
}

/**
 * A connection string whose host two readers would read differently: more than one `@` before the
 * path. postgres.js takes the host list after the first `@`, the URL parser after the last, so
 * `postgres://x@evil.com,y@localhost/app` would pass the check as localhost and connect elsewhere.
 */
export class AmbiguousHostError extends Error {
  constructor() {
    super(
      "the store URL's host cannot be read unambiguously (more than one @ before the path); percent-encode @ in the user or password as %40",
    );
    this.name = "AmbiguousHostError";
  }
}

/** A host is this machine when it is a loopback name or address, or a Unix socket's directory. */
function onThisMachine(host: string): boolean {
  // postgres.js connects to every host of a comma-separated list in turn, each with an optional port.
  return (
    host.startsWith("/") ||
    host.split(",").every((one) => {
      const name = one.toLowerCase();
      return LOCAL_HOSTS.has(name) || LOCAL_HOSTS.has(name.replace(/:\d+$/, ""));
    })
  );
}

/**
 * Connections use TLS. A URL that reaches another machine must ask for it (`sslmode=require` or
 * stronger, or `ssl=true`); a local one need not. `allowInsecure` is the one explicit way out, for
 * a database on a private network the operator trusts. A URL with no host (`postgres:///db`) is
 * resolved as the driver resolves it: `PGHOST` (`pgHost`, read from the environment by the
 * composition root), else localhost; a `PGHOST` starting with `/` is a socket.
 */
export function requireTls(url: string, allowInsecure: boolean, pgHost: string | undefined): void {
  if (allowInsecure) {
    return;
  }
  const scheme = url.indexOf("://");
  const authority = scheme === -1 ? "" : (url.slice(scheme + 3).split(/[/?#]/)[0] ?? "");
  if (authority.split("@").length > 2) {
    throw new AmbiguousHostError();
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch (cause) {
    throw new Error("the store URL is not a connection string (postgres://user:password@host/db)", {
      cause,
    });
  }
  // An empty PGHOST is unset to the driver (`env.PGHOST || 'localhost'`).
  const fromEnv = pgHost === undefined || pgHost === "" ? undefined : pgHost;
  const viaPgHost = parsed.hostname === "" && fromEnv !== undefined;
  const host = parsed.hostname === "" ? (fromEnv ?? "localhost") : parsed.hostname;
  if (onThisMachine(host)) {
    return;
  }
  // The driver lets a later `sslmode` (or `ssl`) replace an earlier one, so the last one counts.
  const mode = parsed.searchParams.getAll("sslmode").at(-1);
  const ssl = parsed.searchParams.getAll("ssl").at(-1);
  const tls =
    mode !== undefined && PLAINTEXT_MODES.has(mode)
      ? false
      : (mode !== undefined && TLS_MODES.has(mode)) || ssl === "true";
  if (!tls) {
    throw new PlaintextUrlError(host, viaPgHost);
  }
}

/**
 * The FacetDB store: Postgres in both editions, PGlite for `facetdb dev`. It refuses to start
 * without `FACETDB_SECRET`, without TLS to a remote host, or with a schema newer than this FacetDB;
 * it creates or updates its own tables, then derives the encryption key from the secret and this
 * install's salt.
 */
export async function createStore(options: StoreOptions): Promise<Store> {
  const secret = requireSecret(options.secret);
  const { clock } = options;
  let client: SqlClient;
  if (options.pglite !== undefined) {
    client = pgliteClient(options.pglite);
  } else {
    requireTls(options.url, options.allowInsecure ?? false, options.pgHost);
    client = (options.connect ?? connectPostgres)(
      options.url,
      options.maxConnections === undefined ? undefined : { max: options.maxConnections },
    );
  }

  let closed = false;
  try {
    const migrationNotes = await migrateStore(client, options.migrateLockTimeout);
    const crypto = createCrypto(secret, await installSalt(client));

    return {
      migrationNotes,
      usage: createUsageStore(client),
      alerts: createAlertStore(client),
      cursors: createCursorStore(client),
      pollingLeases: createPollingLeases(client),
      credentials: createCredentialStore(client, crypto),
      apiKeys: createApiKeyStore(client),
      reviews: createReviewQueue(client),
      users: createUsersStore(client, options.warn),
      runs: createRunStore(client),

      async ensureProject(project) {
        await client.query(
          "insert into facetdb.projects (id, name) values ($1, $2) on conflict (id) do nothing",
          [project.id, project.name],
        );
      },

      async ensureSource(source) {
        await client.query(
          `insert into facetdb.sources (id, project_id, name, kind) values ($1, $2, $3, $4)
           on conflict (id) do nothing`,
          [sourceIdOf(source.projectId, source.name), source.projectId, source.name, source.kind],
        );
      },

      log: (sourceId) => createDecisionLog(client, sourceId),

      logSnapshot: (sourceId, work) => readLogSnapshot(client, sourceId, work),

      searchDecisions: (search) => searchDecisions(client.query, search),

      questionSets: {
        latest: (sourceId) => latestVersion(client.query, sourceId),
        history: (sourceId, limit) => readQuestionSetHistory(client.query, sourceId, limit),
        versions: (sourceId, versions) => readQuestionSets(client.query, sourceId, versions),
        inForce: (sourceId) => readQuestionSetInForce(client.query, sourceId),
        answeredBy: (sourceId, version, named) =>
          answerVersionModel(client.query, sourceId, version, named),
        readHold: (sourceId, version) => readVersionHold(client.query, sourceId, version),
        setHold: (sourceId, version, named, probeAt) =>
          setVersionHold(client.query, sourceId, version, named, probeAt),
        clearHold: (sourceId, version) => clearVersionHold(client.query, sourceId, version),
        claimProbe: (sourceId, version, now, next) =>
          claimVersionProbe(client.query, sourceId, version, now, next),
        run: (sourceId, version, questionSet) =>
          client.transaction(async (query) => {
            await query("select pg_advisory_xact_lock(hashtext($1))", [`question_set:${sourceId}`]);
            const replaced = await readReplacedInForce(query, sourceId);
            await writeQuestionSetInForce(query, sourceId, version, questionSet, clock.now());
            return replaced;
          }),
        async record(sourceId, questionSet) {
          return client.transaction(async (query) => {
            await query("select pg_advisory_xact_lock(hashtext($1))", [`question_set:${sourceId}`]);
            const previous = await latestVersion(query, sourceId);
            const version = nextVersion(previous, questionSet, {
              now: () => new Date(clock.now()),
            });
            if (version !== previous) {
              await query(
                `insert into facetdb.question_set_versions (source_id, version, content_hash, question_set, created_at)
                 values ($1, $2, $3, $4::jsonb, to_timestamp($5::double precision / 1000))`,
                [
                  sourceId,
                  version.version,
                  version.contentHash,
                  JSON.stringify(questionSet),
                  version.createdAt.getTime(),
                ],
              );
            }
            return version;
          });
        },
      },

      connector: (connectorOptions) =>
        createStoreConnector(client, clock, () => closed, connectorOptions),

      async close() {
        closed = true;
        await client.close();
      },
    };
  } catch (error) {
    await client.close();
    throw error;
  }
}

/** This install's key-derivation salt: made on the first start, read on every later one. */
async function installSalt(client: SqlClient): Promise<string> {
  await client.query(
    "insert into facetdb.install (key, value) values ('salt', $1) on conflict (key) do nothing",
    [newSalt()],
  );
  const rows = await client.query("select value from facetdb.install where key = 'salt'");
  const row = rows[0];
  if (row === undefined) {
    throw new Error("the store has no install salt after creating it");
  }
  return text(row, "value");
}

async function latestVersion(
  query: SqlClient["query"],
  sourceId: string,
): Promise<QuestionSetVersion | undefined> {
  const rows = await query(
    `select version::text as version, content_hash, ${toMs("created_at", "created_ms")}
       from facetdb.question_set_versions where source_id = $1 order by version desc limit 1`,
    [sourceId],
  );
  const row = rows[0];
  return row === undefined
    ? undefined
    : {
        version: integer(row, "version"),
        contentHash: text(row, "content_hash"),
        createdAt: new Date(integer(row, "created_ms")),
      };
}
