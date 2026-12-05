import {
  answerColumns,
  type Capabilities,
  type Clock,
  type Connector,
  type CurrentDecision,
  EngineRefusal,
  type EngineTarget,
  parseCurrent,
  REVIEWED_COLUMN,
  type ReadResult,
  type ReadRow,
  type RecordDecision,
  type RecordKey,
  type ScanCursor,
  type ScanPage,
  STATE_HASH_COLUMN,
  STATUS_COLUMN,
  type StateValue,
  stateHash,
  UPDATED_AT_COLUMN,
  type WriteResult,
} from "@facetdb/core";
import type {
  ColumnFacts,
  PollingClient,
  PollingQuery,
  PollingRow,
  SqlDialect,
} from "../dialect/index.ts";
import {
  installStatements,
  labelOf,
  readTable,
  tableOf,
  uninstallStatements,
  unreadableStateRefusal,
} from "../install/index.ts";
import { booleanBind, booleanRead, currentColumns, currentRow } from "./current.ts";
import { createLeaseKeeper, LEASE_WAIT_MS, type PollingLeaseOptions } from "./polling-lease.ts";
import { markOf, newQueuedMark, type QueuedMark } from "./queued-mark.ts";

/**
 * The table a polling connector watches: the source's table and question set (core's
 * `EngineTarget`), with its single-column key, which the engine reads from the catalog.
 */
export type PollingTarget = Pick<
  EngineTarget,
  "project" | "table" | "schema" | "onChange" | "questionSet"
> & {
  readonly key: string;
};

export type PollingConnectorOptions = {
  /**
   * A column the application bumps on every change (`updated_at`), which the engine finds in the
   * catalog. Without one the connector reads the whole table once an hour and says so. It must
   * refuse NULL: a row whose value is NULL is never polled again after the first poll.
   */
  readonly lastChangedColumn?: string;
  /** How often `watch` polls with a last-changed column. Defaults to 10 seconds. */
  readonly intervalMs?: number;
  /** How often `watch` reads the whole table without one. Defaults to one hour. */
  readonly fullScanIntervalMs?: number;
  /**
   * The source's config chose the full scan (`lastChanged: false`): `watch` reads the whole table
   * as without a column, and does not warn of it.
   */
  readonly fullScanChosen?: boolean;
  /** Rows per database page, for polls and for `scan`. Defaults to 500. */
  readonly pageSize?: number;
  /**
   * The table's columns as the catalog read them (the engine's `open` passes them), so a state
   * field is read by its type where the dialect needs one (`SqlDialect.stateAsText`: Oracle's CLOB,
   * read whole) and refused where the dialect cannot read it (`SqlDialect.unreadableState`).
   * Without them the connector reads the catalog itself before its first read of the state, where
   * the dialect reads a type otherwise or refuses one, so a CLOB is read whole whichever door made
   * the connector; elsewhere every state field is read through `keyAsText`.
   */
  readonly columns?: readonly Pick<ColumnFacts, "name" | "type">[];
  /**
   * The store's cursors and the source's key there (`queuedMarkRun`), where `enqueue` leaves a mark
   * after its updates commit and `watch` reads it each poll, so a worker already running finds the
   * records another process (a terminal's `facetdb backfill`) queued. Only with a last-changed
   * column: without one every poll reads the table whole already, and neither reads nor saves a
   * mark. Absent (tools and tests that follow no backfill), nothing is read or saved.
   */
  readonly queuedMark?: QueuedMark;
  /**
   * The store's lease on the source, so one worker polls it at a time (`polling-lease.ts`): `watch`
   * takes it before its first poll and waits while another worker holds it, `claim` claims nothing
   * without it, and `holdsClaims` tells the worker to ask the model for nothing once it is no
   * longer certainly this worker's. Absent (tools and tests that run one connector, and `facetdb
   * backfill`'s, which only queues), no lease is taken.
   */
  readonly lease?: PollingLeaseOptions;
  readonly clock: Clock;
  /** Where the no-column warning goes; the composition root passes its logger. */
  readonly warn: (message: string) => void;
};

export type PollingConnector = Connector & {
  /** Lets go of the database connection. Nothing else holds one. */
  close(): Promise<void>;
};

/** Every 10 seconds by default. */
export const POLL_INTERVAL_MS = 10_000;

/** Without a last-changed column, a full scan every hour, with a warning. */
export const FULL_SCAN_INTERVAL_MS = 3_600_000;

const DEFAULT_PAGE_SIZE = 500;

/**
 * After a whole read of the table, the polls that follow read the queued mark but start no other
 * whole read for a new one before this many times the last one's length has passed, so whole reads
 * take at most a tenth of the watch's time on a large table (a backfill saves a mark about once a
 * second), up to `MARK_PASS_REST_MAX_MS`. A read that takes under a second waits no longer than the
 * poll interval does: the next poll after the mark reads the table whole.
 */
export const MARK_PASS_REST_FACTOR = 9;

/**
 * The longest that rest lasts, whatever the read's length: with no ceiling, a table whose whole
 * read takes 20 minutes made a terminal backfill's records wait three hours for the next one.
 */
export const MARK_PASS_REST_MAX_MS = 15 * 60_000;

/**
 * SQLSTATE 40001, a serialization failure: CockroachDB's "restart transaction" (every transaction
 * there is serializable, so a `write` racing an application's update of the row can lose where
 * Postgres would wait on the row lock; seen on a 24.3 node as WriteTooOldError against a
 * `priority high` update), and Postgres's own under serializable isolation. The server rolled the
 * transaction back whole, so running it again is safe.
 */
const RESTART_STATE = "40001";

/**
 * How many times a transaction the server restarted runs again, after a wait that starts at
 * `RESTART_BACKOFF_MS` and doubles: 25, 50, 100 ms. Past them the restart is the caller's error.
 */
export const RESTART_RETRIES = 3;

export const RESTART_BACKOFF_MS = 25;

/** Whether the driver's error is the server's restart: postgres.js carries the SQLSTATE as `code`. */
export function isRestart(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && "code" in error && error.code === RESTART_STATE
  );
}

/**
 * What a polled database can do: the answers in the table's own columns, no push (the poll is the
 * wake-up), and one worker, because the claims are this process's own. The queue itself lives in
 * the table: a record waits while its stored `facetdb_state_hash` differs from the hash of its
 * state (`enqueue` writes it in capitals, the old hash still readable), so it outlives the process.
 */
export const POLLING_CAPABILITIES: Capabilities = {
  inlineColumns: true,
  pushWakeup: false,
  transactions: true,
  sideTable: false,
  multipleWorkers: false,
};

/** A row of the state select, after the boundary check. `changed` is the last-changed column as text. */
type Polled = ReadRow & { readonly stored: string | null; readonly changed: string | null };

/** A row of the poll's own select, which also reads `facetdb_status`. */
type PolledStatus = Polled & { readonly status: string | null };

/**
 * Polling with a state hash, through the dialect's SQL. No trigger and no jobs table; `watch` reads
 * rows changed since the last poll (or the whole table hourly), hashes their state fields with
 * core's `stateHash` and yields only the keys whose hash differs from the stored
 * `facetdb_state_hash`. `write` stores that hash with the decision, so a restart, an `updated_at`
 * bump or FacetDB's own status update never asks a row again for a state it already answered. The
 * stored hash is the queue's only durable memory: `enqueue` writes it in capitals, so a record
 * queued by a backfill is re-found at the first poll after a stop, a crash or a reload, as a
 * changed row is, while the old hash still tells a record edited meanwhile from one merely queued;
 * the in-process sets are a cache over it. The connector owns `client` from here on: `close` closes
 * it.
 */
export function createPollingConnector(
  dialect: SqlDialect,
  client: PollingClient,
  target: PollingTarget,
  options: PollingConnectorOptions,
): PollingConnector {
  const {
    lastChangedColumn,
    clock,
    warn,
    intervalMs = POLL_INTERVAL_MS,
    fullScanIntervalMs = FULL_SCAN_INTERVAL_MS,
    fullScanChosen = false,
    pageSize = DEFAULT_PAGE_SIZE,
  } = options;
  if (!Number.isInteger(pageSize) || pageSize < 1) {
    throw new Error(`a page holds at least one row, not ${pageSize}`);
  }
  const { questionSet, onChange } = target;
  const fields = questionSet.read;
  const ref = tableOf(dialect, target);
  const table = dialect.quoteTable(ref.schema, ref.name);
  const keyColumn = dialect.quoteIdent(target.key);
  const changedColumn =
    lastChangedColumn === undefined ? undefined : dialect.quoteIdent(lastChangedColumn);
  const placeholder = (index: number) => dialect.placeholder(index);

  // The in-process queue, a cache over the stored hash: one entry per record, waiting or claimed
  // by this worker.
  const waiting = new Set<RecordKey>();
  const claimed = new Set<RecordKey>();
  // Three marks, each dropped when its key settles, so none outgrows the queue:
  // - `enqueuing`: the keys an `enqueue` call is marking in the table, with how many calls hold
  //   each, dropped as each chunk's update returns or fails. No claim takes one meanwhile (as
  //   `skip locked` passes a job row the trigger engines' enqueue holds), so no write of this
  //   worker lands before the update to have its fresh hash put in capitals by it, and no key is
  //   queued again after its answer.
  // - `editedWhileClaimed`: a claimed key the poll saw changed, with the state hash it saw.
  // - `writtenWhileClaimed`: a claimed key's last landed `write`, with the hash it stored.
  //   Both dropped at `ack` or `release`: `ack` queues the key again when the poll saw a state its
  //   write did not answer, so an edit made after the write and before the ack is still asked.
  const enqueuing = new Map<RecordKey, number>();
  const editedWhileClaimed = new Map<RecordKey, string>();
  const writtenWhileClaimed = new Map<RecordKey, string>();
  // `close()` sets the flag while `watch` awaits; the loop reads it through a call because
  // TypeScript narrows a bare flag to `false` inside `while (!closing)` and would call the later
  // check dead.
  let closing = false;
  const isClosing = () => closing;
  // The queued mark, read and saved only where a poll reads part of the table (a last-changed
  // column); and how many of this connector's `watch` loops are running, since its own `enqueue`
  // puts each key in `waiting`, which that loop claims from: no mark is needed then.
  const queuedMark = changedColumn === undefined ? undefined : options.queuedMark;
  let watching = 0;
  // The source's lease in the store, with or without a last-changed column.
  const lease =
    options.lease === undefined
      ? undefined
      : createLeaseKeeper({ ...options.lease, clock, warn, label: labelOf(ref) });

  // Every column is read as the database's own text, so the hash is over that text; a state field
  // by its type where the dialect reads some types otherwise (an Oracle CLOB, whole).
  function selectList(columns: readonly Pick<ColumnFacts, "name" | "type">[]): string {
    const typeOf = new Map(columns.map((column) => [column.name, column.type]));
    const stateText = (field: string): string => {
      const type = typeOf.get(field);
      return type === undefined || dialect.stateAsText === undefined
        ? dialect.keyAsText(field)
        : dialect.stateAsText(field, type);
    };
    return [
      `${dialect.keyAsText(target.key)} as k`,
      ...fields.map((field, index) => `${stateText(field)} as s${index}`),
      `${dialect.quoteIdent(STATE_HASH_COLUMN)} as h`,
      `${dialect.excluded(questionSet.where)} as x`,
      ...(lastChangedColumn === undefined ? [] : [`${dialect.keyAsText(lastChangedColumn)} as c`]),
    ].join(", ");
  }

  // Whether a state field's type changes how it is read, or whether it can be: the catalog's
  // types are needed then, given (the engine's `open`) or read here once (any other door).
  const typed = dialect.stateAsText !== undefined || dialect.unreadableState !== undefined;
  // Columns given with a state field no poll can read: refused as the connector is made, and the
  // client it was handed (and owns) is let go of first, so a caller's refused open leaks none.
  const refusedColumns =
    options.columns === undefined || !typed
      ? undefined
      : unreadableStateRefusal(dialect, ref, options.columns, fields);
  if (refusedColumns !== undefined) {
    void client.close().catch(() => undefined);
    throw new EngineRefusal(refusedColumns);
  }
  let selecting: Promise<string> | undefined =
    options.columns === undefined || !typed
      ? undefined
      : Promise.resolve(selectList(options.columns));

  /** The select list for `columns`, or the refusal of a state field no poll can read. */
  function typedList(columns: readonly Pick<ColumnFacts, "name" | "type">[]): string {
    const refusal = unreadableStateRefusal(dialect, ref, columns, fields);
    if (refusal !== undefined) {
      throw new EngineRefusal(refusal);
    }
    return selectList(columns);
  }

  /** Reads the table's types from the catalog, as the engine's `open` does, with this connection's login. */
  async function catalogList(): Promise<string> {
    const facts = await dialect.table(client.query, ref, dialect.login?.name ?? "");
    if (facts === undefined) {
      // No such table (or none this login sees): the select says so in the driver's words, and
      // the next read asks the catalog again.
      selecting = undefined;
      return selectList([]);
    }
    return typedList(facts.columns);
  }

  /** The columns every state select reads: known at once, or after one catalog read. */
  function rowColumns(): Promise<string> {
    if (!typed) {
      return Promise.resolve(selectList([]));
    }
    if (selecting === undefined) {
      const pending = catalogList();
      selecting = pending;
      // A failed read (the connection, a refusal) is asked again next time, never kept.
      pending.catch(() => {
        if (selecting === pending) {
          selecting = undefined;
        }
      });
    }
    return selecting;
  }

  /**
   * One transaction through the client, run again up to `RESTART_RETRIES` times when the server
   * restarts it (SQLSTATE 40001): `work` reads what it checks inside the transaction, so each
   * attempt checks again (a state that moved meanwhile is `write`'s zero-row update, as without a
   * restart), and nothing of a restarted attempt was committed.
   */
  async function transaction<T>(work: (query: PollingQuery) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await client.transaction(work);
      } catch (error) {
        if (!isRestart(error) || attempt >= RESTART_RETRIES || isClosing()) {
          throw error;
        }
        await clock.sleep(RESTART_BACKOFF_MS * 2 ** attempt);
        // A `close()` during the wait: the client is closed, so no attempt goes to it.
        if (isClosing()) {
          throw error;
        }
      }
    }
  }

  /** The database boundary: a row from the driver becomes a `Polled`, or an error that names the column. */
  function parseRow(row: PollingRow): Polled {
    const state: Record<string, StateValue> = {};
    fields.forEach((field, index) => {
      state[field] = textOrNull(row[`s${index}`], field);
    });
    return {
      key: requireText(row["k"], target.key),
      state,
      hash: stateHash(fields, state),
      excluded: booleanRead(dialect, row["x"]),
      stored: textOrNull(row["h"], STATE_HASH_COLUMN),
      changed: lastChangedColumn === undefined ? null : textOrNull(row["c"], lastChangedColumn),
    };
  }

  /** Runs `work` as one transaction where the dialect's DDL is transactional, statement by statement otherwise. */
  function inTransaction<T>(work: (query: PollingQuery) => Promise<T>): Promise<T> {
    return dialect.transactionalDdl ? transaction(work) : work(client.query);
  }

  /**
   * One page of the table in the order the caller's keyset needs, `limit` rows at most, as the
   * driver returned it; `extra` adds columns after the state select's (the poll's status).
   */
  async function page(
    where: string,
    params: readonly unknown[],
    order: string,
    limit: number,
    extra = "",
  ): Promise<readonly PollingRow[]> {
    return client.query(
      `select ${await rowColumns()}${extra} from ${table}${where === "" ? "" : ` where ${where}`} order by ${order} ${dialect.limit(placeholder(params.length + 1))}`,
      [...params, limit],
    );
  }

  /**
   * Reads what changed since `cursor` (a last-changed value; null on the first poll and always
   * without a column), queues the keys whose hash differs from the stored one and returns them with
   * the new cursor. Rows at the cursor's own value are read again: the hash makes that harmless and
   * it catches a row committed late with the same timestamp.
   */
  async function detect(
    cursor: string | null,
  ): Promise<{ keys: RecordKey[]; cursor: string | null }> {
    const order = changedColumn === undefined ? keyColumn : `${changedColumn}, ${keyColumn}`;
    // The poll alone reads the status too, so it updates only a row whose status the change moves;
    // a waiting record polled again (each hourly scan, each row at the cursor) costs no statement
    // once it is pending for its state.
    const withStatus = `, ${dialect.quoteIdent(STATUS_COLUMN)} as t`;
    const pollPage = async (where: string, params: readonly unknown[]) =>
      (await page(where, params, order, pageSize, withStatus)).map(
        (row): PolledStatus => ({ ...parseRow(row), status: textOrNull(row["t"], STATUS_COLUMN) }),
      );
    let next = cursor;
    let after: Polled | undefined;
    const found: RecordKey[] = [];
    for (;;) {
      let batch: PolledStatus[];
      if (after === undefined) {
        batch =
          changedColumn !== undefined && cursor !== null
            ? await pollPage(`${changedColumn} >= ${placeholder(1)}`, [cursor])
            : await pollPage("", []);
      } else if (lastChangedColumn === undefined) {
        batch = await pollPage(`${keyColumn} > ${placeholder(1)}`, [after.key]);
      } else {
        // Keyset paging with the key as the tie-breaker: many rows may share one updated_at.
        batch = await pollPage(
          dialect.after([lastChangedColumn, target.key], [placeholder(1), placeholder(2)]),
          [after.changed, after.key],
        );
      }
      // A stored hash that differs from the state's is a change, and the source's `onChange`
      // applies; `enqueue` writes the stored hash in capitals, so the old hash still reads and a
      // record edited after it was queued is a change too. Not a change: a NULL hash (a record
      // never answered, marked pending only while it has no status) and a marked hash of the state
      // as it is (queued and unchanged: the record keeps its status and its answers until the new
      // answer lands).
      const changed: Polled[] = [];
      const unanswered: Polled[] = [];
      for (const row of batch) {
        if (row.stored === row.hash) {
          continue;
        }
        const queuedAsItIs = row.stored !== null && row.stored.toLowerCase() === row.hash;
        // Every row that differs is marked below, waiting and claimed keys too, as the trigger
        // engines' trigger sets a queued record pending (S:229). Queued here, before the update,
        // only a key neither waiting nor claimed: a claim taken meanwhile reads the row after this
        // poll did, and a write that lands first is what the update's guard keeps.
        if (claimed.has(row.key)) {
          // Its write may answer an older state, landed before the edit: `ack` asks it again.
          if (!queuedAsItIs) {
            editedWhileClaimed.set(row.key, row.hash);
          }
        } else if (!waiting.has(row.key)) {
          waiting.add(row.key);
          found.push(row.key);
        }
        if (row.stored === null) {
          if (row.status === null) {
            unanswered.push(row);
          }
        } else if (
          !queuedAsItIs &&
          (onChange === "reset" ? row.status !== "pending" : row.status === null)
        ) {
          changed.push(row);
        }
      }
      await markPending(changed, onChange);
      await markPending(unanswered, "keep");
      const last = batch.at(-1);
      if (last === undefined) {
        break;
      }
      next = last.changed ?? next;
      after = last;
      if (batch.length < pageSize) {
        break;
      }
    }
    return { keys: found, cursor: next };
  }

  /**
   * A changed record is pending until its new decision lands (`keep` leaves a decided one). Each
   * row's update is guarded, in its own `where`, by the stored hash as the poll read it (NULL, or
   * the hash whatever its case: `enqueue`'s capitals are no decision), so a decision written
   * between the poll's read and this statement, which stores another hash, is never set back to
   * pending; one statement per chunk, atomic per row, run again whole when the server restarts it
   * (CockroachDB's 40001), the guard checked anew.
   */
  async function markPending(
    rows: readonly Polled[],
    policy: PollingTarget["onChange"],
  ): Promise<void> {
    if (rows.length === 0) {
      return;
    }
    const status = dialect.quoteIdent(STATUS_COLUMN);
    const hash = dialect.quoteIdent(STATE_HASH_COLUMN);
    const pending = dialect.quoteLiteral("pending");
    const condition =
      policy === "reset" ? `(${status} is null or ${status} <> ${pending})` : `${status} is null`;
    for (const chunk of inChunks(rows, dialect.maxInList)) {
      // The `in` list's binds first, then each stored hash; a key's own placeholder again in its
      // guard (Oracle and the plain dialect bind by name, Postgres's `$n` repeats).
      const params: unknown[] = chunk.map((row) => row.key);
      const asRead = chunk.every((row) => row.stored === null)
        ? `${hash} is null`
        : `(${chunk
            .map((row, index) => {
              const key = `${keyColumn} = ${placeholder(index + 1)}`;
              if (row.stored === null) {
                return `(${key} and ${hash} is null)`;
              }
              params.push(row.stored.toUpperCase());
              return `(${key} and upper(${hash}) = ${placeholder(params.length)})`;
            })
            .join(" or ")})`;
      await transaction((query) =>
        query(
          `update ${table} set ${status} = ${pending} where ${keyColumn} ${dialect.inList(chunk.length)} and ${condition} and ${asRead}`,
          params,
        ),
      );
    }
  }

  /** What one turn of the watch leaves for the next (`turn`). */
  type Turn = {
    cursor: string | null;
    /**
     * The queued mark as read just before the last whole read of the table began (undefined before
     * the first, or without a mark to read), and when the next whole read a new mark asks for may
     * start, by this worker's own clock.
     */
    markSeen: string | null | undefined;
    restUntil: number;
    /**
     * The lease's take count the cursor was read under; another count means this worker took the
     * lease when it was not certainly its own, so the next poll reads the table whole.
     */
    leaseTaken: number;
  };

  /** A turn before any poll: its first poll reads the table whole. */
  const firstTurn = (): Turn => ({
    cursor: null,
    markSeen: undefined,
    restUntil: 0,
    leaseTaken: lease?.taken() ?? 0,
  });

  /**
   * One turn of the watch: the lease, then one poll, which queues here every key whose hash differs
   * from the stored one. The keys it queued, or undefined when another worker holds the lease and
   * nothing of the table was read. A store or a table that cannot be reached rejects. `once`: the
   * turn of `worker --once`, which says a lease it cannot take in words of its own.
   */
  async function turn(state: Turn, once = false): Promise<readonly RecordKey[] | undefined> {
    // No poll without the lease. A store that cannot be reached is a failed poll.
    if (lease !== undefined && !(await lease.hold({ once }))) {
      return undefined;
    }
    if (lease !== undefined && lease.taken() !== state.leaseTaken) {
      state.leaseTaken = lease.taken();
      state.cursor = null;
    }
    // One store read per poll, before the table's: a mark saved after an `enqueue`'s updates
    // committed is read here only by a poll whose whole read starts after it, so the whole read
    // sees those rows. A failed read is a failed poll, as a failed select is.
    const mark =
      queuedMark === undefined ? undefined : markOf(await queuedMark.cursors.load(queuedMark.run));
    const whole =
      state.cursor === null ||
      (mark !== undefined && mark !== state.markSeen && clock.now() >= state.restUntil);
    const began = clock.now();
    const polled = await detect(whole ? null : state.cursor);
    if (whole) {
      // The value read before this read began, never one read after: a mark saved while it ran
      // differs from it, and the next poll after the rest reads the table whole again.
      state.markSeen = mark;
      state.restUntil =
        clock.now() +
        Math.min(MARK_PASS_REST_FACTOR * (clock.now() - began), MARK_PASS_REST_MAX_MS);
    }
    state.cursor = polled.cursor;
    return polled.keys;
  }

  async function* watch(): AsyncGenerator<readonly RecordKey[], void, undefined> {
    if (changedColumn === undefined && !fullScanChosen) {
      warn(
        `${labelOf(ref)} has no last-changed column, so FacetDB reads the whole table every ${fullScanIntervalMs / 60_000} minutes; give it an updated_at the application sets on every insert and every update (NOT NULL) to notice changes within ${intervalMs / 1000} seconds`,
      );
    }
    const state = firstTurn();
    watching += 1;
    try {
      while (!isClosing()) {
        let found: readonly RecordKey[] | undefined;
        try {
          found = await turn(state);
        } catch (error) {
          if (isClosing()) {
            return;
          }
          throw error;
        }
        // Another worker holds the lease: ask again after a wait, reading nothing meanwhile.
        if (found === undefined) {
          await clock.sleep(LEASE_WAIT_MS);
          continue;
        }
        if (found.length > 0) {
          yield found;
        }
        await clock.sleep(changedColumn === undefined ? fullScanIntervalMs : intervalMs);
      }
    } finally {
      watching -= 1;
    }
  }

  async function read(keys: readonly RecordKey[]): Promise<ReadResult> {
    const wanted = [...new Set(keys)];
    if (wanted.length === 0) {
      return { rows: [], missing: [] };
    }
    const found = new Map<RecordKey, ReadRow>();
    const columns = await rowColumns();
    for (const chunk of inChunks(wanted, dialect.maxInList)) {
      const result = await client.query(
        `select ${columns} from ${table} where ${keyColumn} ${dialect.inList(chunk.length)}`,
        chunk,
      );
      for (const row of result.map(parseRow)) {
        found.set(row.key, toReadRow(row));
      }
    }
    const rows: ReadRow[] = [];
    const missing: RecordKey[] = [];
    for (const key of wanted) {
      const row = found.get(key);
      if (row === undefined) {
        missing.push(key);
      } else {
        rows.push(row);
      }
    }
    return { rows, missing };
  }

  async function write(
    key: RecordKey,
    decision: RecordDecision,
    expectedHash: string,
  ): Promise<WriteResult> {
    const columns = await rowColumns();
    // A restart (CockroachDB's 40001) runs the whole check again: never a failed write.
    const result = await transaction(async (query): Promise<WriteResult> => {
      // The row lock holds the state still between the hash check and the update.
      const current = await query(
        `select ${columns} from ${table} where ${keyColumn} = ${placeholder(1)} for update`,
        [key],
      );
      const row = current[0];
      if (row === undefined || parseRow(row).hash !== expectedHash) {
        return { written: false };
      }
      const assignments: string[] = [];
      const params: unknown[] = [key];
      const set = (column: string, value: unknown): void => {
        params.push(value);
        assignments.push(`${dialect.quoteIdent(column)} = ${placeholder(params.length)}`);
      };
      for (const [name, answer] of Object.entries(decision.decisions)) {
        const question = questionSet.questions.find((candidate) => candidate.name === name);
        if (question === undefined) {
          throw new Error(`a decision names "${name}", which is not a question of this source`);
        }
        for (const column of answerColumns(question)) {
          const decided = answer.kind === "decided";
          switch (column.role) {
            case "value":
              // A noul's answer is a boolean, bound as the dialect stores one (Oracle: 1 or 0).
              set(column.name, decided ? booleanBind(dialect, answer.value) : null);
              break;
            case "probability":
            case "confidence":
              set(column.name, decided ? answer.probabilityOrConfidence : null);
              break;
            case "expected":
              set(column.name, decided ? (answer.expected ?? null) : null);
              break;
            case "probabilities":
              // As the trigger connector: the object core keyed by option name, as JSON text
              // through the dialect's json bind. NULL when `_confidence` is NULL, and when the
              // answer behind the decision cannot be tied to the present options (core leaves
              // `probabilities` off): nothing a logged answer holds can fail this write. Never part
              // of the state select, so the hash a poll compares is the same after it.
              params.push(
                decided && answer.probabilities !== undefined
                  ? JSON.stringify(answer.probabilities)
                  : null,
              );
              assignments.push(
                `${dialect.quoteIdent(column.name)} = ${dialect.jsonBind(placeholder(params.length))}`,
              );
              break;
          }
        }
      }
      set(STATUS_COLUMN, decision.status);
      params.push(clock.now());
      assignments.push(
        `${dialect.quoteIdent(UPDATED_AT_COLUMN)} = ${dialect.timeFromMs(placeholder(params.length))}`,
      );
      if (decision.reviewed === true) {
        // Once a person decided any question the flag stays true; a write without it leaves it be.
        set(REVIEWED_COLUMN, booleanBind(dialect, true));
      }
      set(STATE_HASH_COLUMN, expectedHash);
      await query(
        `update ${table} set ${assignments.join(", ")} where ${keyColumn} = ${placeholder(1)}`,
        params,
      );
      return { written: true };
    });
    // What a held key's write answered, for `ack` to compare with what the poll saw.
    if (result.written && claimed.has(key)) {
      writtenWhileClaimed.set(key, expectedHash);
    }
    return result;
  }

  /** Drops a key's marks of its claim: it settled, back to `waiting` or out of the queue. */
  function unclaim(key: RecordKey): void {
    claimed.delete(key);
    editedWhileClaimed.delete(key);
    writtenWhileClaimed.delete(key);
  }

  /**
   * The keys of one `enqueue` are held from every claim until their chunk's update has returned (or
   * failed); a count, since two calls may hold one key.
   */
  function hold(keys: readonly RecordKey[]): void {
    for (const key of keys) {
      enqueuing.set(key, (enqueuing.get(key) ?? 0) + 1);
    }
  }

  function unhold(keys: readonly RecordKey[]): void {
    for (const key of keys) {
      const count = (enqueuing.get(key) ?? 0) - 1;
      if (count > 0) {
        enqueuing.set(key, count);
      } else {
        enqueuing.delete(key);
      }
    }
  }

  /** Whether this connector may keep keys in its own queue: it holds the lease, or has none. */
  const asksItself = (): boolean => lease === undefined || lease.holds();

  /** `enqueue`: the keys queued in the table, and here or for the lease's holder. */
  async function queue(keys: readonly RecordKey[]): Promise<readonly RecordKey[]> {
    // A key this worker holds is left whole, as a jobs table's `on conflict do nothing` leaves a
    // claimed job: the loop's write stores the hash it answered at.
    const wanted = [...new Set(keys)].filter((key) => !claimed.has(key));
    const hash = dialect.quoteIdent(STATE_HASH_COLUMN);
    // Every wanted key is held from a claim, at once, before the first await, and let go of chunk
    // by chunk as its update returns: no key of the call is claimed, written and acked while its
    // update runs (its fresh hash put in capitals after the write would have it asked again), so
    // each one goes to `waiting` after, and is asked once, for its state then.
    hold(wanted);
    let held = wanted;
    // Whether any chunk's update committed, and the failure that ended the call.
    let committed = false;
    let failure: { readonly error: unknown } | undefined;
    try {
      for (const chunk of inChunks(wanted, dialect.maxInList)) {
        // The stored hash is the queue's durable half: written in capitals (core's `stateHash`
        // is lowercase hex, so the mark differs from any hash the poll computes and the old hash
        // still reads), the record is re-found by the first poll of any later worker, as a
        // changed row is, and a change made meanwhile is still told from a record merely queued.
        // A NULL hash (never answered) stays NULL and is re-found as before. A failed update
        // queues nothing of its chunk, so a backfill reports it and leaves its page unsaved. No
        // status moves, then or after a restart: the poll marks pending only a change or a
        // record with no status.
        await transaction((query) =>
          query(
            `update ${table} set ${hash} = upper(${hash}) where ${keyColumn} ${dialect.inList(chunk.length)}`,
            chunk,
          ),
        );
        committed = true;
        held = held.slice(chunk.length);
        unhold(chunk);
        // Held since the call began, so none of the chunk is claimed: each one waits, here when
        // this connector asks itself, else for the connector that holds the lease.
        if (asksItself()) {
          for (const key of chunk) {
            waiting.add(key);
          }
        }
      }
    } catch (error) {
      failure = { error };
    } finally {
      // A failed chunk lets go of its keys and of every later chunk's: nothing stays held.
      unhold(held);
    }
    // Once per call, after every update that committed, a new mark tells a worker already running
    // on the source (another process: this connector's own running watch claims from `waiting`) to
    // read the table whole once. A call whose first update failed queued nothing and saves none;
    // one that failed after a chunk committed saves one for that chunk, then fails as it would
    // have. A mark that cannot be saved fails the call: the records are queued in the table, but a
    // running worker would not know, so the backfill reports the chunk and leaves its page unsaved,
    // and its next run queues it again and saves the mark. A mark too whenever this connector does
    // not certainly hold the lease, read after the updates committed, its own watch running or not:
    // the holder's next poll reads the table whole. A connector that still certainly holds it at
    // that moment needs none: no other can take the lease before its certainty ends, and the
    // takeover's first poll reads the table whole, after these updates.
    if (committed && queuedMark !== undefined && (watching === 0 || !asksItself())) {
      try {
        await queuedMark.cursors.save(queuedMark.run, newQueuedMark(clock.now()));
      } catch (error) {
        failure ??= { error };
      }
    }
    if (failure !== undefined) {
      throw failure.error;
    }
    // Every key: marked and waiting (here or for the lease's holder), or held by this worker,
    // which is asking it.
    return keys;
  }

  /**
   * The record's own columns; a row whose status FacetDB never set (it never saw it) is absent.
   * Keys compare as text, as `explain` does, so a key the column's type cannot hold is absent, not
   * an error.
   */
  async function current(
    keys: readonly RecordKey[],
  ): Promise<ReadonlyMap<RecordKey, CurrentDecision>> {
    const wanted = [...new Set(keys)];
    const found = new Map<RecordKey, CurrentDecision>();
    if (wanted.length === 0) {
      return found;
    }
    const keyText = dialect.keyAsText(target.key);
    for (const chunk of inChunks(wanted, dialect.maxInList)) {
      const rows = await client.query(
        `select ${keyText} as k, ${currentColumns(dialect, questionSet.questions)}
         from ${table} where ${keyText} ${dialect.inList(chunk.length)}`,
        chunk,
      );
      for (const row of rows) {
        const decision = parseCurrent(
          currentRow(dialect, row, questionSet.questions),
          questionSet.questions,
        );
        if (decision !== undefined) {
          found.set(requireText(row["k"], target.key), decision);
        }
      }
    }
    return found;
  }

  async function scan(cursor: ScanCursor | null): Promise<ScanPage> {
    // Keyset paging by key, newest (highest) first: rows added meanwhile never shift a page.
    const rows = (
      cursor === null
        ? await page("", [], `${keyColumn} desc`, pageSize + 1)
        : await page(
            `${keyColumn} < ${placeholder(1)}`,
            [cursor],
            `${keyColumn} desc`,
            pageSize + 1,
          )
    ).map(parseRow);
    const visible = rows.slice(0, pageSize);
    const last = visible.at(-1);
    return {
      rows: visible.map(toReadRow),
      next: rows.length > pageSize && last !== undefined ? last.key : null,
    };
  }

  return {
    capabilities: POLLING_CAPABILITIES,
    // Install and uninstall each run as one transaction where the dialect's DDL is transactional (a
    // failure midway leaves the table exactly as it was, never FacetDB columns without their mark,
    // which every later install would refuse as the application's); elsewhere each column is marked
    // as it is added, in one all-or-nothing group with it where the dialect has those (CockroachDB).
    // `facetdb migrate` runs the engine's plan instead, with the worker login too.
    install() {
      return inTransaction(async (query) => {
        const found = await readTable(dialect, query, target);
        if (found === undefined) {
          throw new Error(
            `install refused: ${labelOf(ref)} does not exist; FacetDB adds columns to a table, it does not create one`,
          );
        }
        // A column the application already owns is never adopted; the question or the column must
        // be renamed. FacetDB's own columns (marked at a previous install) pass.
        if (found.collisions.length > 0) {
          throw new Error(
            `install refused: ${table} already has ${found.collisions
              .map((name) => `"${name}"`)
              .join(", ")}, which FacetDB did not create; rename the question or the column`,
          );
        }
        if (found.project !== undefined && found.project !== target.project.id) {
          throw new Error(
            `install refused: ${labelOf(ref)} is marked as project ${found.project}'s; one table belongs to one project`,
          );
        }
        // A state field no poll can read (an Oracle BLOB): migrate's and `open`'s words.
        if (found.stateRefusal !== undefined) {
          throw new EngineRefusal(found.stateRefusal);
        }
        const present = new Set(found.facts.columns.map((column) => column.name));
        for (const statement of installStatements(
          dialect,
          ref,
          questionSet,
          present,
          target.project.id,
        )) {
          // A group of the dialect's runs all or nothing in the client's own transaction.
          const inner = dialect.atomic?.inner(statement.text);
          await (inner === undefined
            ? query(statement.text)
            : transaction((grouped) => grouped(inner)));
        }
      });
    },
    async uninstall() {
      await inTransaction(async (query) => {
        // Only the columns that carry FacetDB's mark: a same-named column of the app's survives.
        const found = await readTable(dialect, query, target);
        for (const statement of uninstallStatements(dialect, ref, found?.owned ?? [], undefined)) {
          await query(statement.text);
        }
      });
      // After the commit: a failed uninstall keeps the queue, so a running watch loses nothing.
      waiting.clear();
      claimed.clear();
      editedWhileClaimed.clear();
      writtenWhileClaimed.clear();
    },
    watch,
    read,
    write,
    current,
    scan,
    enqueue: queue,
    async claim(limit) {
      // Nothing is claimed without the lease. The in-process queue goes to the table: every key in
      // it (a release or an ack of a claim this connector held, a key its own `enqueue` put there
      // while it held the lease) is queued in the table and the mark saved, so the connector that
      // holds the lease asks it, whatever its stored hash says. Back in the in-process queue if
      // that fails, for the next claim.
      if (lease !== undefined && !(await lease.hold())) {
        const orphans = [...waiting];
        waiting.clear();
        if (orphans.length > 0) {
          try {
            await queue(orphans);
          } catch (error) {
            for (const key of orphans) {
              waiting.add(key);
            }
            throw error;
          }
        }
        return [];
      }
      // A key an `enqueue` holds is passed over and stays waiting, for a later claim.
      const taken: RecordKey[] = [];
      for (const key of waiting) {
        if (taken.length >= limit) {
          break;
        }
        if (!enqueuing.has(key)) {
          taken.push(key);
        }
      }
      for (const key of taken) {
        waiting.delete(key);
        claimed.add(key);
      }
      return taken;
    },
    // Read by the worker before each model request, with no trip to the store.
    ...(lease === undefined ? {} : { holdsClaims: () => lease.holds() }),
    // `worker --once` starts no watch, and `claim` takes only what a poll queued here: the watch's
    // first turn, alone (the lease taken or found held, then one whole read). The lease, once
    // taken, is renewed on its unref'd beat while the run asks, and let go at `close`.
    async poll() {
      if (isClosing()) {
        return false;
      }
      return (await turn(firstTurn(), true)) !== undefined;
    },
    claimKey(key) {
      if (waiting.has(key) || claimed.has(key) || enqueuing.has(key)) {
        return Promise.resolve(false);
      }
      claimed.add(key);
      return Promise.resolve(true);
    },
    ack(keys) {
      for (const key of keys) {
        const edited = editedWhileClaimed.get(key);
        const written = writtenWhileClaimed.get(key);
        const held = claimed.has(key);
        unclaim(key);
        // The poll saw a state the claim's write did not answer (the write landed before the edit,
        // or there was none): the record is asked again, for its state now.
        if (held && edited !== undefined && edited !== written) {
          waiting.add(key);
        }
      }
      return Promise.resolve();
    },
    release(keys) {
      const back = new Set(keys.filter((key) => claimed.has(key)));
      if (back.size === 0) {
        return Promise.resolve();
      }
      for (const key of back) {
        unclaim(key);
      }
      // First in the queue, as a jobs table's next claim takes a released job again, so a record
      // whose model call failed is asked again in the next pass on every engine (`worker --once`
      // included), never only once the whole queue has been asked.
      const rest = [...waiting].filter((key) => !back.has(key));
      waiting.clear();
      for (const key of [...back, ...rest]) {
        waiting.add(key);
      }
      return Promise.resolve();
    },
    async close() {
      // A running `watch` ends at its next turn instead of polling a closed connection.
      closing = true;
      // A clean stop lets go of the lease at once, so a waiting worker takes it at its next ask. A
      // release that fails is said, never thrown: the lease then ends unrenewed.
      const released = (lease?.release() ?? Promise.resolve()).catch((error: unknown) => {
        warn(
          `the polling lease on ${labelOf(ref)} could not be let go of (${error instanceof Error ? error.message : String(error)}); another worker takes over within 2 minutes instead of at once`,
        );
      });
      try {
        await client.close();
      } finally {
        await released;
      }
    },
  };
}

function toReadRow(row: Polled): ReadRow {
  return { key: row.key, state: row.state, hash: row.hash, excluded: row.excluded };
}

/**
 * `items` in runs of at most `size`, each one `in` list: a list never outgrows what the dialect
 * allows (Oracle: 1000), and the statements a driver prepares come in `size` lengths at most.
 */
function inChunks<T>(items: readonly T[], size: number): readonly (readonly T[])[] {
  const chunks: (readonly T[])[] = [];
  for (let start = 0; start < items.length; start += size) {
    chunks.push(items.slice(start, start + size));
  }
  return chunks;
}

function textOrNull(value: unknown, column: string): string | null {
  if (value === null) {
    return null;
  }
  return requireText(value, column);
}

function requireText(value: unknown, column: string): string {
  if (typeof value !== "string") {
    throw new Error(`column "${column}" came back as ${typeof value}, expected text`);
  }
  return value;
}
