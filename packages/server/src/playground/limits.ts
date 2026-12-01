/**
 * The playground's two limits behind small interfaces the caller gives the service: the visitors'
 * runs and the day's token budget. Each is handed only days, visitors' hashes, run ids, counts,
 * tokens and one opaque digest of the run's question (see `take`), never a record, a question or an
 * address. Every call that checks a limit also takes from it, in one step that cannot be
 * interleaved: the service never reads a count and writes it back across an `await`.
 *
 * The in-memory ones below serve the tests and `astro dev`; a D1 implementation keeps the same
 * promises, each method a single conditional statement (or one batch, which D1 runs as one
 * transaction).
 *
 * For a D1 implementation: the recipes below name a repeated parameter `?n`, `?q`, `?t`, `?r` for
 * reading only. D1 binds positional parameters, so a parameter used twice is written as a numbered
 * `?NNN` (`?1`, `?2`, ...) and bound once, never as a bare `?` repeated with its value bound twice.
 */

export type RunOpening = {
  readonly day: string;
  readonly visitor: string;
  readonly runId: string;
  readonly expiresAtMs: number;
  /** The records the run may answer in all. */
  readonly room: number;
  /** The runs a visitor may open in one UTC day. */
  readonly runsPerDay: number;
};

export type RunTaking = {
  readonly runId: string;
  readonly visitor: string;
  /**
   * The run's question as an HMAC under the deployment's secret over the run id and the question
   * (`questionDigest`): the first part binds it, a later part with another question is refused. It
   * dies with the run.
   */
  readonly question: string;
  readonly records: number;
  readonly nowMs: number;
};

export type RunTaken =
  /** `first` is the run's index of the part's first record; indexes are never handed out twice. */
  | { readonly kind: "taken"; readonly first: number }
  /** Taking `records` would pass the run's room: nothing was taken. */
  | { readonly kind: "full"; readonly left: number }
  | { readonly kind: "second-question" }
  /** The visitor's own run, past its expiry. */
  | { readonly kind: "expired" }
  /** No such run, or another visitor's: the two are one answer, so an id is never confirmed. */
  | { readonly kind: "unknown" };

export type PlaygroundRuns = {
  /**
   * Atomically counts the visitor's runs of the day and, below `runsPerDay`, records the new run
   * with its room and expiry. The count outlives the run's row: a run that expired still counts.
   * D1: `insert into visitor_days (day, visitor, runs) values (?, ?, 1) on conflict do update set
   * runs = runs + 1 where runs < ?max returning runs`; no row back is `limit`, a row back is the
   * count taken, and the run's row is inserted after it (not a limit, so it needs no condition).
   */
  open(opening: RunOpening): Promise<"opened" | "limit">;
  /**
   * Atomically takes `records` of the run's room for its visitor, binding the question on the first
   * take. D1: `update runs set used = used + ?n, taken = taken + ?n, question = coalesce(question,
   * ?q) where id = ? and visitor = ? and expires_at > ?now and used + ?n <= room and (question is
   * null or question = ?q) returning taken - ?n`; when no row comes back, a read says why.
   *
   * On D1 that read filters on the visitor too (`select … from runs where id = ? and visitor = ?`).
   * A lookup by id alone would answer `expired`, `full` or `second-question` for another visitor's
   * run and so confirm that the id exists; a run that is not this visitor's is `unknown`, whatever
   * its state.
   */
  take(taking: RunTaking): Promise<RunTaken>;
  /**
   * Gives back room a part took and the model was not paid for. The service calls it at most once
   * per take. D1: `update runs set used = used - ?n where id = ? and visitor = ? and used >= ?n`.
   */
  giveBack(giving: {
    readonly runId: string;
    readonly visitor: string;
    readonly records: number;
  }): Promise<void>;
  /** Forgets runs past their expiry, their question digest with them, and the counts of past days. */
  expire(now: { readonly nowMs: number; readonly day: string }): Promise<void>;
};

export type Reserved =
  | { readonly kind: "reserved"; readonly reservation: string }
  /** The day's total cannot hold the estimate: nothing was reserved. */
  | { readonly kind: "spent" };

export type PlaygroundBudget = {
  /**
   * Atomically reserves `tokens` of `day`'s total when what is spent and reserved plus `tokens`
   * stays within `dailyTokens`, else refuses. D1: `insert into days (day, used) values (?, ?t) on
   * conflict do update set used = used + ?t where used + ?t <= ?total returning used` (a first
   * reservation larger than the total is checked before it); no row back is `spent`, a row back
   * is the reservation taken, and its row (id, day, tokens) is inserted after it.
   */
  reserve(reserving: {
    readonly day: string;
    readonly tokens: number;
    readonly dailyTokens: number;
  }): Promise<Reserved>;
  /**
   * Replaces a reservation by the tokens the model counted, on the day it was reserved (a part that
   * starts before midnight is charged to that day), even when they pass the total: they were spent.
   * A second call for one reservation does nothing. D1, one batch: `update days set used = used -
   * (select tokens from reservations where id = ?r) + ?real where day = (select day from
   * reservations where id = ?r)`, then `delete from reservations where id = ?r`.
   */
  settle(settling: { readonly reservation: string; readonly inputTokens: number }): Promise<void>;
  /** Releases a reservation whose calls were never paid: `settle` with no tokens. Once only, too. */
  giveBack(reservation: string): Promise<void>;
};

type MemoryRun = {
  readonly visitor: string;
  readonly expiresAtMs: number;
  readonly room: number;
  /** Room in use: records taken, less the ones given back. */
  used: number;
  /** Records ever taken: the next part's first index. */
  taken: number;
  question: string | undefined;
};

/** The visitors' runs in this process's memory: one development server, or one test. */
export function createMemoryRuns(): PlaygroundRuns {
  const runs = new Map<string, MemoryRun>();
  /** `<day> <visitor>` → runs opened that day. */
  const opened = new Map<string, number>();

  return {
    open(opening) {
      const counted = `${opening.day} ${opening.visitor}`;
      const count = opened.get(counted) ?? 0;
      if (count >= opening.runsPerDay) {
        return Promise.resolve("limit");
      }
      opened.set(counted, count + 1);
      runs.set(opening.runId, {
        visitor: opening.visitor,
        expiresAtMs: opening.expiresAtMs,
        room: opening.room,
        used: 0,
        taken: 0,
        question: undefined,
      });
      return Promise.resolve("opened");
    },
    take(taking) {
      const run = runs.get(taking.runId);
      if (run?.visitor !== taking.visitor) {
        return Promise.resolve({ kind: "unknown" });
      }
      if (taking.nowMs >= run.expiresAtMs) {
        return Promise.resolve({ kind: "expired" });
      }
      if (run.question !== undefined && run.question !== taking.question) {
        return Promise.resolve({ kind: "second-question" });
      }
      if (run.used + taking.records > run.room) {
        return Promise.resolve({ kind: "full", left: run.room - run.used });
      }
      const first = run.taken;
      run.question = taking.question;
      run.used += taking.records;
      run.taken += taking.records;
      return Promise.resolve({ kind: "taken", first });
    },
    giveBack(giving) {
      const run = runs.get(giving.runId);
      if (run?.visitor !== giving.visitor) {
        return Promise.resolve();
      }
      if (giving.records > run.used) {
        return Promise.reject(new Error("a run cannot give back more room than it took"));
      }
      run.used -= giving.records;
      return Promise.resolve();
    },
    expire({ nowMs, day }) {
      for (const [runId, run] of runs) {
        if (nowMs >= run.expiresAtMs) {
          runs.delete(runId);
        }
      }
      for (const counted of opened.keys()) {
        if (counted.slice(0, day.length) < day) {
          opened.delete(counted);
        }
      }
      return Promise.resolve();
    },
  };
}

/** The in-memory budget, with what a day has used readable for tests and the development page. */
export type MemoryBudget = PlaygroundBudget & {
  /** Tokens spent and still reserved on `day`. */
  usedOn(day: string): number;
};

export function createMemoryBudget(): MemoryBudget {
  const used = new Map<string, number>();
  const reservations = new Map<string, { readonly day: string; readonly tokens: number }>();
  let issued = 0;

  function release(reservation: string, inputTokens: number): void {
    const held = reservations.get(reservation);
    if (held === undefined) {
      return;
    }
    reservations.delete(reservation);
    used.set(held.day, (used.get(held.day) ?? 0) - held.tokens + inputTokens);
  }

  return {
    reserve({ day, tokens, dailyTokens }) {
      const now = used.get(day) ?? 0;
      if (now + tokens > dailyTokens) {
        return Promise.resolve({ kind: "spent" });
      }
      used.set(day, now + tokens);
      issued += 1;
      const reservation = `reservation-${issued}`;
      reservations.set(reservation, { day, tokens });
      return Promise.resolve({ kind: "reserved", reservation });
    },
    settle({ reservation, inputTokens }) {
      release(reservation, inputTokens);
      return Promise.resolve();
    },
    giveBack(reservation) {
      release(reservation, 0);
      return Promise.resolve();
    },
    usedOn(day) {
      return used.get(day) ?? 0;
    },
  };
}
