import type { AlertSignals } from "../alerts/index.ts";
import type {
  Clock,
  Connector,
  DecisionLog,
  ProviderRequest,
  ProviderResponse,
  ReadRow,
  RecordDecision,
  RecordKey,
  ScanCursor,
} from "../contracts/index.ts";
import {
  type AnswerEntry,
  answersCurrentFor,
  recordAnswer,
  withOptionNames,
} from "../log/index.ts";
import type { QuestionSet } from "../questions/index.ts";
import { type StateValue, shouldSkip } from "../records/index.ts";
import {
  buildRequest,
  CHARACTERS_PER_TOKEN,
  checkStateSize,
  estimateRequestTokens,
} from "../requests/index.ts";
import { followReview, type SourceReviews } from "../review/index.ts";
import { type ReservationId, SpendingAlertError, type SpendingGate } from "../spending/index.ts";
import {
  DEFAULT_MAX_IN_FLIGHT,
  errorCount,
  type HeldModel,
  type RunRecorder,
} from "../worker/index.ts";
import {
  type LostFeedRows,
  lostRowMark,
  lostRun,
  readLostPass,
  readSavedPlace,
  savedPlaceText,
} from "./lost-feed.ts";

/** Jev charges $0.042 per million input tokens and nothing for output. */
export const PRICE_PER_MILLION_INPUT_TOKENS = 0.042;

/** The timing target: 50 records per second per source. */
export const DEFAULT_BACKFILL_PACE = 50;

/** The pace is per second; the clock counts milliseconds. */
const MS_PER_SECOND = 1_000;

/** The estimate is made from this many states, not from the whole table. */
export const ESTIMATE_SAMPLE_SIZE = 100;

type State = Readonly<Record<string, StateValue>>;

/** Where a run stands, saved after every page so a restart resumes instead of starting over. */
export type BackfillProgress = {
  /** Where the next page starts; null at the very start or, with `done`, after the last page. */
  readonly cursor: ScanCursor | null;
  /** True once the last page was settled: the next run of the same kind starts from the top. */
  readonly done: boolean;
};

/**
 * Where backfill progress survives a restart. `run` names the source and the kind of run (the whole
 * set at one question-set version, or one set of added questions), so two sources, or two kinds of
 * run of one source, never share a cursor (`backfillRun`).
 */
export type CursorStore = {
  load(run: string): Promise<BackfillProgress | undefined>;
  save(run: string, progress: BackfillProgress): Promise<void>;
};

/**
 * The worker's side of a backfill: one model call for one record, under the worker's own in-flight
 * limit and backoff. It rejects on any failed call; a failed call is an error, never an answer.
 */
export type BackfillWorker = {
  ask(request: ProviderRequest): Promise<ProviderResponse>;
};

export type BackfillDeps = {
  /** The project the source belongs to: its id, part of the run's key in the cursor store. */
  readonly project: string;
  /** The source's name in the config, part of the run's key in the cursor store. */
  readonly source: string;
  readonly connector: Connector;
  readonly worker: BackfillWorker;
  readonly clock: Clock;
  readonly cursorStore: CursorStore;
  /** Every answer is logged before the row is written, exactly as the worker does it. */
  readonly log: DecisionLog;
  readonly questionSet: QuestionSet;
  /** The question-set version in force; every logged answer carries it. */
  readonly version: number;
  /**
   * The model `version` is held to, checked as the worker checks it. Required: a backfill built
   * without one would write an answer from any model.
   */
  readonly heldModel: HeldModel;
  /** The source's own refuse limit for a record's state; 32,000 when absent. */
  readonly maxStateTokens?: number;
  /** Told when a run finishes or stops. */
  readonly alerts?: AlertSignals;
  /**
   * The store's door to the source's `lost:` row. With it, a whole-set run reads the row first;
   * while it says records were left, the run starts from the top (`onFromTop`), and once it
   * finishes removes the row if it is unchanged, which resolves Change feed lost
   * (`AlertSignals.backfillFinished`). Absent (a dry run, which opens no store), no run reads,
   * removes or resolves anything of a lost feed.
   */
  readonly lostFeed?: LostFeedRows;
  /**
   * The project's spending cap. Every added-question call is admitted and counted through it, as
   * the worker's are. Required: a backfill built without one would run uncapped.
   */
  readonly spending: SpendingGate;
  /**
   * The run log: a row per page that queued or asked at least one record, named as a backfill page
   * of the source. Optional so a dry run, which opens no store, writes none.
   */
  readonly runs?: RunRecorder;
  /**
   * The source's review queue. An added question's write follows it as the worker's does
   * (`followReview`): a record left needs_review gets or refreshes its card with the added
   * question and the model's numbers, any other status takes the card out. A dry run, which writes
   * nothing, passes a queue that refuses every call.
   */
  readonly reviews: SourceReviews;
};

/** The states `estimate` reads, and how many records they stand for. */
export type BackfillSample = {
  /** Every record the run will visit. */
  readonly records: number;
  /** Up to 100 of their states. */
  readonly states: readonly State[];
};

/** One record the survey sampled: its key and the hash of its present state, with that state. */
export type SampledRecord = {
  readonly key: RecordKey;
  readonly hash: string;
  readonly state: State;
};

/** What the survey read: every record the run will visit, and up to 100 of them sampled. */
export type BackfillSurvey = {
  readonly records: number;
  readonly sampled: readonly SampledRecord[];
};

/**
 * What the source has already paid, set against the estimator: the input tokens billed for the
 * sampled records' latest answers at their present state, over what the estimator counts for those
 * answers' questions at that state. The estimator counts characters at four a token, which the
 * model's own count can pass many times over (2.7 times on a first real run).
 */
export type EstimateCalibration = {
  /** How many sampled records had a billed answer at their present state. */
  readonly records: number;
  /** Billed over estimated, never below 1: an estimator that counts high is left as it is. */
  readonly scale: number;
};

export type BackfillEstimate = {
  readonly records: number;
  /** How many states the average was taken over. */
  readonly sampled: number;
  /** The average input tokens one record costs; a record with nothing to ask costs none. */
  readonly tokensPerRecord: number;
  readonly tokens: number;
  readonly dollars: number;
  /**
   * The scale taken from billed answers, or null when no sampled record had one: the figures are
   * then the estimator's alone, a floor, and every place that prints them says "at least".
   */
  readonly calibration: EstimateCalibration | null;
};

export type BackfillOptions = {
  /** Records started per second. */
  readonly pace?: number;
  /** Ask only these questions and merge the decisions into the records' existing ones. */
  readonly onlyQuestions?: readonly string[];
  /**
   * Shows the cost before anything is asked. Returning false stops the run with no model call and
   * no change to the cursor.
   */
  readonly onEstimate: (estimate: BackfillEstimate) => boolean | Promise<boolean>;
  /** Called after each settled page, with the cursor just saved. */
  readonly onPage?: (page: PageProgress) => void;
  /** Model calls in flight at once; the worker's default of 8 when absent. */
  readonly maxInFlight?: number;
  /**
   * Stops the run from outside (the studio's stop, a reload that restarts the source, the worker
   * stopping). Aborted while a page is in hand, the page is settled and its cursor saved, and the
   * run reports `aborted`; aborted before the estimate is shown (the survey stops between its
   * pages) or before the first page, nothing is asked or queued and the cursor is left as it was.
   */
  readonly signal?: AbortSignal;
  /**
   * Called before the estimate when a whole-set run sets its saved place aside and starts from the
   * top, because the source's change feed was lost and left records unasked: the records it left
   * may lie on the pages before the saved place, which a resumed run never reads again.
   */
  readonly onFromTop?: () => void;
};

export type PageProgress = {
  readonly records: number;
  /** The saved cursor, or null after the last page. */
  readonly cursor: ScanCursor | null;
  /** The run's counts so far, this page included (the report's lists, counted). */
  readonly queued: number;
  readonly answered: number;
  readonly alreadyAnswered: number;
  readonly deferred: number;
};

/** Why a record was left for the worker's normal path instead of being asked by an added-question run. */
export type DeferredReason =
  /** Never answered: the worker will ask it with the whole set. */
  | "unanswered"
  /** Its state changed since it was last answered: the worker will ask it with the whole set. */
  | "stale"
  /** Another question has no stored answer to merge with. */
  | "incomplete"
  /** Already in the queue: a worker holds it or will, and asks it with the whole set. */
  | "queued";

export type BackfillFailure = { readonly key: RecordKey; readonly error: unknown };

export type BackfillReport = {
  /**
   * `completed`: every page settled. `declined`: the estimate was refused, nothing was asked.
   * `stopped`: a page had failures; the cursor stays at the start of that page, so the next run
   * resumes there and asks only what is still unanswered. `paused`: the spending cap was reached, so
   * the run made no further call; the cursor stays at the start of that page, as with `stopped`.
   * `aborted`: `options.signal` stopped it; the cursor is saved after the last settled page, so the
   * next run resumes after it (before the first page, nothing was asked or queued).
   */
  readonly status: "completed" | "declined" | "stopped" | "paused" | "aborted";
  readonly estimate: BackfillEstimate;
  /**
   * A whole-set run: records the queue holds, by the connector's own answer (`enqueue`'s return),
   * which the worker asks, skips or refuses each one of.
   */
  readonly enqueued: readonly RecordKey[];
  /**
   * A whole-set run: records handed to the queue that the connector did not queue: a plugin source
   * whose plugin no longer returns them on the read again. No worker asks them.
   */
  readonly notQueued: readonly RecordKey[];
  /** An added-question run: model calls made whose answers were logged and written. */
  readonly answered: readonly RecordKey[];
  /** Already answered at the same state (and version): not asked again. */
  readonly alreadyAnswered: readonly RecordKey[];
  /** The record changed while the model was answering: the answer is logged, the row untouched. */
  readonly discarded: readonly RecordKey[];
  /** An added-question run: state too large to send (the worker marks the record when it gets it). */
  readonly refused: readonly RecordKey[];
  readonly deferred: readonly { readonly key: RecordKey; readonly reason: DeferredReason }[];
  readonly failures: readonly BackfillFailure[];
  /** The cursor saved last, or null when none was saved or the run finished. */
  readonly cursor: ScanCursor | null;
};

export type Backfill = {
  /**
   * What a run over `sample.records` records would cost: the average estimated input tokens of the
   * sampled states, times the records, scaled by `calibration` when there is one, at $0.042 per
   * million. `onlyQuestions` prices an added question alone, which is the state plus those
   * questions' words.
   */
  estimate(
    questionSet: QuestionSet,
    sample: BackfillSample,
    onlyQuestions?: readonly string[],
    calibration?: EstimateCalibration | null,
  ): BackfillEstimate;
  run(options: BackfillOptions): Promise<BackfillReport>;
};

/**
 * The paced, resumable, newest-first backfill. It shows its estimate first, then pages through
 * `scan`, starts records at the pace of the injected clock, and saves the cursor after every page.
 * Pure orchestration: every side effect enters through `deps`.
 */
/**
 * What a run over `sample.records` records would cost: the average estimated input tokens of the
 * sampled states, times the scale `calibration` carries (1 without one), times the records, at
 * $0.042 per million (`Backfill.estimate`). The studio's setup flow prices a source's first
 * backfill with it before the install, with no calibration: a source not installed has no answer.
 */
export function estimateBackfill(
  set: QuestionSet,
  sample: BackfillSample,
  onlyQuestions?: readonly string[],
  calibration: EstimateCalibration | null = null,
): BackfillEstimate {
  const questions = pickQuestions(set, onlyQuestions);
  const priced: QuestionSet = { ...set, questions };
  let tokens = 0;
  for (const state of sample.states) {
    tokens += recordTokens(priced, state);
  }
  const scale = calibration === null ? 1 : calibration.scale;
  const tokensPerRecord = sample.states.length === 0 ? 0 : (tokens / sample.states.length) * scale;
  const total = tokensPerRecord * sample.records;
  return {
    records: sample.records,
    sampled: sample.states.length,
    tokensPerRecord,
    tokens: total,
    dollars: (total * PRICE_PER_MILLION_INPUT_TOKENS) / 1_000_000,
    calibration,
  };
}

/**
 * What the sampled records' latest answers were billed, set against the estimator, in one read of
 * the log. An answer counts when:
 *  - it was given at the record's present state (the text the estimator reads now);
 *  - the model that answered is the set's present one (another version, a gateway or a compatible
 *    provider has its own prompt and its own count of tokens);
 *  - it was billed some input tokens (a provider that reports none says nothing of the cost);
 *  - it says which questions its call asked (`usage.asked`), each one still in the set. An answer
 *    logged by an earlier version does not say: an added-question run logs every question's answer for a
 *    call that paid for the added ones alone, and nothing in that one read tells such a merge from
 *    a whole call, so it is left out rather than read as a ratio far too low.
 * Its estimator count is that of the questions its call asked, at the record's state. The scale is
 * the billed tokens over the estimator's, each summed over the answers counted, never below 1. Null
 * when no sampled record has such an answer: the estimate is then a floor.
 */
export async function calibrateEstimate(
  set: QuestionSet,
  sampled: readonly SampledRecord[],
  log: Pick<DecisionLog, "latestAnswers">,
): Promise<EstimateCalibration | null> {
  if (sampled.length === 0) {
    return null;
  }
  const latest = await log.latestAnswers(sampled.map((record) => record.key));
  let billed = 0;
  let estimated = 0;
  let records = 0;
  for (const record of sampled) {
    const answer = latest.get(record.key);
    if (
      answer === undefined ||
      answer.stateHash !== record.hash ||
      answer.model !== set.model ||
      answer.usage.inputTokens <= 0
    ) {
      continue;
    }
    const asked = answer.usage.asked;
    if (asked === undefined) {
      continue;
    }
    const questions = set.questions.filter((question) => asked.includes(question.name));
    if (questions.length === 0 || questions.length !== asked.length) {
      continue;
    }
    const counted = recordTokens({ ...set, questions }, record.state);
    if (counted === 0) {
      continue;
    }
    billed += answer.usage.inputTokens;
    estimated += counted;
    records += 1;
  }
  return records === 0 ? null : { records, scale: Math.max(1, billed / estimated) };
}

/**
 * Walks the pages of `scan` from `from` to the end, counting records and keeping the first 100 with
 * their keys and the hashes of their states. No model call, and nothing is written. An aborted
 * `signal` stops it between pages, with what it counted so far.
 */
export async function surveyBackfill(
  connector: Pick<Connector, "scan">,
  from: ScanCursor | null,
  signal?: AbortSignal,
): Promise<BackfillSurvey> {
  const sampled: SampledRecord[] = [];
  let records = 0;
  let cursor = from;
  do {
    if (signal?.aborted === true) {
      break;
    }
    const page = await connector.scan(cursor);
    // A record the source's filter excludes is never asked, so it costs nothing.
    const included = page.rows.filter((row) => !row.excluded);
    records += included.length;
    for (const row of included) {
      if (sampled.length < ESTIMATE_SAMPLE_SIZE) {
        sampled.push({ key: row.key, hash: row.hash, state: row.state });
      }
    }
    cursor = page.next;
  } while (cursor !== null);
  return { records, sampled };
}

export function createBackfill(deps: BackfillDeps): Backfill {
  const { connector, worker, clock, cursorStore, log, questionSet, version, spending } = deps;
  const estimate = estimateBackfill;
  const survey = (from: ScanCursor | null, signal: AbortSignal | undefined) =>
    surveyBackfill(connector, from, signal);

  async function run(options: BackfillOptions): Promise<BackfillReport> {
    const aborted = (): boolean => options.signal?.aborted === true;
    const pace = options.pace ?? DEFAULT_BACKFILL_PACE;
    if (!Number.isFinite(pace) || pace <= 0) {
      throw new Error(`a backfill pace is a positive number of records per second, not ${pace}`);
    }
    const maxInFlight = options.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT;
    if (!Number.isInteger(maxInFlight) || maxInFlight < 1) {
      throw new Error(`a backfill keeps at least one request in flight, not ${maxInFlight}`);
    }
    const asked = pickQuestions(questionSet, options.onlyQuestions);
    const only = options.onlyQuestions === undefined ? undefined : new Set(options.onlyQuestions);
    const runKey = backfillRun(deps.project, deps.source, version, options.onlyQuestions);
    // The alert names the added questions when the run asks only those, else every question.
    const askedLabel =
      options.onlyQuestions === undefined ? null : options.onlyQuestions.join(", ");

    const saved = await cursorStore.load(runKey);
    const place =
      saved === undefined || saved.done || saved.cursor === null
        ? undefined
        : readSavedPlace(saved.cursor);
    // A lost change feed's row, read before the first page. While it says records were left, a
    // whole-set run reads every page after the row was saved: the records left may lie on the pages
    // before an earlier run's place (newest first), which a run resumed there never reads again;
    // records answered at their state cost no call, only their page. A place saved by a run that
    // itself started from the top under this same row is resumed (every page before it was read
    // after the row); a place saved before the row, or under another row (a second loss since), is
    // set aside and the run starts from the top. Each place the run saves keeps the row it runs
    // under (`savedPlaceText`), and its finish may remove the row: it answers for what the pass
    // left before this point.
    const lostKey = lostRun(deps.project, deps.source);
    const lostAtStart =
      deps.lostFeed !== undefined && options.onlyQuestions === undefined
        ? await cursorStore.load(lostKey)
        : undefined;
    const lostLeft = lostAtStart !== undefined && leftRecords(lostKey, lostAtStart);
    const under = lostLeft ? lostRowMark(lostAtStart) : undefined;
    const resumes = place !== undefined && (under === undefined || place.under === under);
    const start = resumes ? place.cursor : null;
    if (place !== undefined && !resumes) {
      options.onFromTop?.();
    }

    const surveyed = await survey(start, options.signal);
    const sample: BackfillSample = {
      records: surveyed.records,
      states: surveyed.sampled.map((record) => record.state),
    };
    // Stopped while counting: the estimate covers only what was read, so it is never shown, and
    // the log is not read for it.
    if (aborted()) {
      const report = newReport(estimate(questionSet, sample, options.onlyQuestions));
      report.status = "aborted";
      return report;
    }
    // Scaled by what the sampled records' answers were billed: the cost shown first is the model's
    // count, not the characters' alone.
    const calibration = await calibrateEstimate(questionSet, surveyed.sampled, log);
    const report = newReport(estimate(questionSet, sample, options.onlyQuestions, calibration));
    // The cost is shown before a single record is asked; a refusal leaves everything as it was.
    if (!(await options.onEstimate(report.estimate))) {
      report.status = "declined";
      return report;
    }
    // Stopped while the estimate was shown: a yes that arrives after the stop asks nothing.
    if (aborted()) {
      report.status = "aborted";
      return report;
    }

    const interval = MS_PER_SECOND / pace;
    // The pace is records per second. The queue takes the records whose slots fall within one
    // second of a chunk's first in one call (50 at the default pace), so a far database costs a
    // round trip per second of records, not one per record.
    const chunkSize = Math.ceil(pace);
    let nextStartAt = clock.now();
    /** When each of the last `chunkSize` records was started, oldest first. */
    const recentStarts: number[] = [];
    /**
     * `count` records (at most `chunkSize`) take the next `count` slots, one interval apart, however
     * many lanes run, and start together at the first of them. A start also waits until the record
     * `chunkSize` places before the chunk's last started a second ago, so no one-second window ever
     * holds more than `chunkSize` starts: the CLI promises "at most" the pace. Without it a page's
     * short last chunk let the next page's full chunk land in the same second (99 at the default).
     */
    async function waitForTurn(count: number): Promise<void> {
      let start = Math.max(nextStartAt, clock.now());
      const bound = recentStarts.length + count - 1 - chunkSize;
      const earlier = bound >= 0 ? recentStarts[bound] : undefined;
      if (earlier !== undefined) {
        start = Math.max(start, earlier + MS_PER_SECOND);
      }
      nextStartAt = start + count * interval;
      for (let n = 0; n < count; n += 1) {
        recentStarts.push(start);
      }
      recentStarts.splice(0, Math.max(0, recentStarts.length - chunkSize));
      const wait = start - clock.now();
      if (wait > 0) {
        await clock.sleep(wait);
      }
    }

    /**
     * The whole set: the page's records go into the worker's queue at the pace, a chunk per call,
     * and the worker asks, skips or refuses each one exactly as it does any change. The queue holds
     * one entry per record, so a record the worker is already asking is never answered twice. A
     * chunk the queue refuses fails every record in it: the page is not saved, and the next run
     * starts it again and queues what is still unanswered. Only the keys `enqueue` returns are
     * counted as queued; a key of the chunk it leaves out is reported apart.
     */
    async function enqueuePage(
      rows: readonly ReadRow[],
      priors: ReadonlyMap<RecordKey, AnswerEntry>,
    ): Promise<void> {
      const due: RecordKey[] = [];
      for (const row of rows) {
        if (
          answersCurrentFor(priors.get(row.key), {
            stateHash: row.hash,
            questions: asked,
            version,
          })
        ) {
          report.alreadyAnswered.push(row.key);
        } else {
          due.push(row.key);
        }
      }
      for (let from = 0; from < due.length; from += chunkSize) {
        const chunk = due.slice(from, from + chunkSize);
        try {
          await waitForTurn(chunk.length);
          const queued = new Set(await connector.enqueue(chunk));
          for (const key of chunk) {
            (queued.has(key) ? report.enqueued : report.notQueued).push(key);
          }
        } catch (error) {
          for (const key of chunk) {
            report.failures.push({ key, error });
          }
        }
      }
    }

    /** Set when the spending cap refuses a request: no record after it is asked, in this run. */
    // `as boolean`: the flag is set inside `settle`, a flow TypeScript does not follow, so a bare
    // `false` would be narrowed to the literal and every later read read as always false.
    let paused = false as boolean;

    /** Set when a response named another model than the version's: the run asks no more. */
    let modelChanged = false as boolean;

    /** The page in hand's input tokens and records written for review, for its run row. */
    let pageTokens = 0;
    let pageToReview = 0;

    /** One record of an added-question run; `prior` is its latest answer from the page's lookup. */
    async function settle(
      row: ReadRow,
      prior: AnswerEntry | undefined,
      only: ReadonlySet<string>,
    ): Promise<void> {
      if (paused || modelChanged) {
        return;
      }
      try {
        if (shouldSkip(questionSet.read, row.state, { filterExcluded: row.excluded }).skip) {
          return;
        }
        if (answersCurrentFor(prior, { stateHash: row.hash, questions: asked })) {
          report.alreadyAnswered.push(row.key);
          return;
        }
        const reason = deferral(prior, row, questionSet, only);
        if (reason !== undefined) {
          report.deferred.push({ key: row.key, reason });
          return;
        }
        const size = checkStateSize(
          recordTokens({ ...questionSet, questions: asked }, row.state),
          deps.maxStateTokens,
        );
        if (size.kind === "refuse") {
          report.refused.push(row.key);
          return;
        }
        await waitForTurn(1);
        // Held like a worker's claim while asking, so the worker never asks the record at once.
        if (!(await connector.claimKey(row.key))) {
          report.deferred.push({ key: row.key, reason: "queued" });
          return;
        }
        // Read again under the claim: the worker may have answered the record since the first read.
        const held = await log.latestAnswer(row.key);
        if (answersCurrentFor(held, { stateHash: row.hash, questions: asked })) {
          await connector.ack([row.key]);
          report.alreadyAnswered.push(row.key);
          return;
        }
        const late = deferral(held, row, questionSet, only);
        if (late !== undefined) {
          // The worker asks it whole: back to the queue, never acked away.
          await connector.release([row.key]);
          report.deferred.push({ key: row.key, reason: late });
          return;
        }
        await askAdded(row, held);
      } catch (error) {
        report.failures.push({ key: row.key, error });
      }
    }

    /** Asks the added questions alone for a record this run holds, then acks or releases its job. */
    /**
     * Counts one answer's input tokens. A failed count is reported and the answer is still written, since
     * it was paid for. A failed alert changes nothing: the count is stored, and the alert is raised again
     * at the next check that finds the same level.
     */
    async function countSpend(row: ReadRow, inputTokens: number): Promise<void> {
      try {
        await spending.record(inputTokens);
      } catch (error) {
        if (!(error instanceof SpendingAlertError)) {
          report.failures.push({ key: row.key, error });
        }
      }
    }

    /** Releases a request's reservation; a failure is reported, and never drops the answer. */
    async function releaseSpend(row: ReadRow, reservation: ReservationId): Promise<void> {
      try {
        await spending.settle(reservation);
      } catch (error) {
        report.failures.push({ key: row.key, error });
      }
    }

    /** Asks the added questions alone for a record this run holds, then acks or releases its job. */
    async function askAdded(row: ReadRow, prior: AnswerEntry | undefined): Promise<void> {
      let written = false;
      // How the claim ends: settled by what was written, unless the queue's follow fails.
      let endClaim = (): Promise<void> => settleClaim(row, written);
      try {
        const request: ProviderRequest = {
          model: questionSet.model,
          state: row.state,
          questions: asked,
        };
        // A source held by a changed model asks nothing but its loop's probe, and a backfill is no
        // probe: the record fails in Model changed's words with no model call.
        const holding = deps.heldModel.holding;
        if (holding !== undefined) {
          modelChanged = true;
          report.failures.push({ key: row.key, error: holding });
          return;
        }
        // Admitted before the call, as the worker admits each of its requests. A refused request is
        // not made, and the run pauses; the record goes back to the queue with its claim.
        const reservation = await spending.admit(estimateRequestTokens(request));
        if (reservation === undefined) {
          paused = true;
          return;
        }
        let response: ProviderResponse;
        try {
          response = await worker.ask(request);
          pageTokens += response.usage.inputTokens;
          await countSpend(row, response.usage.inputTokens);
        } finally {
          // Counted (or failed) by now: the reservation gives way to the count, or to nothing.
          await releaseSpend(row, reservation);
        }
        // Paid and counted above, and checked as the worker checks it. An answer from another model
        // than the one this version is held to is never logged or written: the record fails in
        // Model changed's words, the alert is raised, and the run asks no more.
        const changed = await deps.heldModel.check(response.model);
        if (changed !== undefined) {
          modelChanged = true;
          report.failures.push({ key: row.key, error: changed });
          await deps.alerts?.modelChecked(changed).catch((error: unknown) => {
            report.failures.push({ key: row.key, error });
          });
          return;
        }
        // Every other question keeps the answer it already has, so its decision is the one it had.
        // A kept choice answer logged without its option names is named here, while its own entry's
        // version still says which options it was given; once merged under this version, it no
        // longer could be (`withOptionNames`).
        const kept =
          prior === undefined ? {} : withOptionNames(prior, questionSet, version).answers;
        const entry: AnswerEntry = {
          kind: "answer",
          key: row.key,
          version,
          model: response.model,
          stateHash: row.hash,
          answers: {
            ...kept,
            ...answersFor(
              response,
              asked.map((q) => q.name),
            ),
          },
          // The answers hold every question; the tokens paid for the added ones alone.
          usage: { ...response.usage, asked: asked.map((question) => question.name) },
          at: new Date(clock.now()),
        };
        // Each write that lands is followed by the queue as the loop's write is, a card at the
        // record's state, before `recordAnswer` reads the log again (a person's decision logged
        // meanwhile is written, and followed, by a second write). `landed` holds what each landed
        // write carried, the last one last.
        const landed: RecordDecision[] = [];
        try {
          const result = await recordAnswer(
            entry,
            questionSet,
            log,
            async (key, decision, hash) => {
              const write = await connector.write(key, decision, hash);
              if (write.written) {
                landed.push(decision);
                await followReview(
                  deps.reviews,
                  { key: row.key, stateHash: row.hash },
                  decision,
                  entry,
                );
              }
              return write;
            },
          );
          written = result.written;
        } catch (error) {
          // A write landed and what follows it failed (the queue's follow, or the read after it):
          // the answer is logged and written, so it counts as answered, and the claim is released,
          // not acked (as the worker's is). The answer is current, so no later backfill follows
          // it; the worker's next pass over the queued job writes the decision again and follows,
          // without asking the model again.
          const last = landed.at(-1);
          if (last !== undefined) {
            report.answered.push(row.key);
            if (last.status === "needs_review") {
              pageToReview += 1;
            }
            endClaim = () => connector.release([row.key]);
          }
          throw error;
        }
        (written ? report.answered : report.discarded).push(row.key);
        // When the last write landed, it is the last of `landed`, and the row holds its decision.
        if (written && landed.at(-1)?.status === "needs_review") {
          pageToReview += 1;
        }
      } finally {
        await endClaim();
      }
    }

    /**
     * Done when written. Otherwise the job goes back to the queue only when the record changed, so
     * the worker asks it whole at its new state; an unchanged record is let go (the unsaved cursor
     * brings it back to the next run) instead of costing a whole-set call during an outage.
     */
    async function settleClaim(row: ReadRow, written: boolean): Promise<void> {
      if (written) {
        await connector.ack([row.key]);
        return;
      }
      const { rows } = await connector.read([row.key]);
      const unchanged = rows[0]?.hash === row.hash;
      await (unchanged ? connector.ack([row.key]) : connector.release([row.key]));
    }

    /**
     * Every record of the page is checked against its latest answer, read for the whole page in one
     * call before any record of it is queued or asked. A failed read fails every record of the
     * page, which then stops the run with its cursor unsaved.
     */
    async function lookUpPage(
      rows: readonly ReadRow[],
    ): Promise<ReadonlyMap<RecordKey, AnswerEntry> | undefined> {
      if (rows.length === 0) {
        return new Map();
      }
      try {
        return await log.latestAnswers(rows.map((row) => row.key));
      } catch (error) {
        for (const row of rows) {
          report.failures.push({ key: row.key, error });
        }
        return undefined;
      }
    }

    async function settlePage(
      rows: readonly ReadRow[],
      priors: ReadonlyMap<RecordKey, AnswerEntry>,
    ): Promise<void> {
      if (only === undefined) {
        await enqueuePage(rows, priors);
        return;
      }
      let next = 0;
      const lane = async (): Promise<void> => {
        while (next < rows.length) {
          const row = rows[next++];
          if (row !== undefined) {
            await settle(row, priors.get(row.key), only);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(maxInFlight, rows.length) }, lane));
    }

    /** Where the report's lists stood when a page began: what follows is that page's. */
    type PageMark = {
      readonly startedAtMs: number;
      readonly enqueued: number;
      readonly answered: number;
      readonly discarded: number;
      readonly failures: number;
    };

    /**
     * A page that queued or asked at least one record leaves a row in the run log, named as a
     * backfill page of the source. A whole-set page only queues: the worker's passes answer those
     * records and write their own rows. A run log that cannot be written fails the run before the
     * page's cursor is saved, so the next run takes the page again and skips what was answered.
     */
    async function logPage(recorder: RunRecorder, mark: PageMark): Promise<void> {
      const failures = report.failures.slice(mark.failures);
      const answered = report.answered.slice(mark.answered);
      const discarded = report.discarded.slice(mark.discarded);
      const claimed = new Set([
        ...report.enqueued.slice(mark.enqueued),
        ...answered,
        ...discarded,
        ...failures.map((failure) => failure.key),
      ]).size;
      if (claimed === 0) {
        return;
      }
      await recorder.log.record({
        source: recorder.source,
        kind: "backfill",
        startedAt: new Date(mark.startedAtMs),
        endedAt: new Date(clock.now()),
        claimed,
        answered: answered.length - pageToReview,
        toReview: pageToReview,
        errors: errorCount(failures, []),
        discarded: discarded.length,
        tokens: pageTokens,
      });
    }

    let cursor = start;
    do {
      const mark: PageMark = {
        startedAtMs: clock.now(),
        enqueued: report.enqueued.length,
        answered: report.answered.length,
        discarded: report.discarded.length,
        failures: report.failures.length,
      };
      pageTokens = 0;
      pageToReview = 0;
      const page = await connector.scan(cursor);
      const priors = await lookUpPage(page.rows);
      // A failed lookup is reported as the page's failure: nothing of it is queued or asked.
      if (priors !== undefined) {
        await settlePage(page.rows, priors);
      }
      if (deps.runs !== undefined) {
        await logPage(deps.runs, mark);
      }
      if (report.failures.length > 0) {
        // Not saved: the next run starts this page again and skips what was answered.
        report.status = "stopped";
        await deps.alerts?.backfillFailed({
          failed: report.failures.length,
          question: askedLabel,
        });
        return report;
      }
      if (paused) {
        // Not saved, as with a stopped run. The spending gate has already raised the pause alert.
        report.status = "paused";
        return report;
      }
      await cursorStore.save(runKey, {
        cursor: page.next === null ? null : savedPlaceText({ cursor: page.next, under }),
        done: page.next === null,
      });
      report.cursor = page.next;
      options.onPage?.({
        records: page.rows.length,
        cursor: page.next,
        queued: report.enqueued.length,
        answered: report.answered.length,
        alreadyAnswered: report.alreadyAnswered.length,
        deferred: report.deferred.length,
      });
      cursor = page.next;
      // The page in hand is settled and saved: a stop takes effect here, never inside a page, so
      // every claim of it is acked or released and the next run resumes after it.
      if (cursor !== null && aborted()) {
        report.status = "aborted";
        return report;
      }
    } while (cursor !== null);

    report.status = "completed";
    // The row read at the start, removed only if no pass replaced it while the run went (a loss
    // found meanwhile may have left records the run had already passed).
    const feedLostCleared =
      lostLeft && deps.lostFeed !== undefined && (await deps.lostFeed.dropIf(lostKey, lostAtStart));
    await deps.alerts?.backfillFinished({
      answered: report.answered.length,
      queued: report.enqueued.length,
      question: askedLabel,
      ...(feedLostCleared ? { feedLostCleared: true as const } : {}),
    });
    return report;
  }

  return { estimate, run };
}

type MutableReport = {
  -readonly [K in keyof BackfillReport]: BackfillReport[K] extends readonly (infer T)[]
    ? T[]
    : BackfillReport[K];
};

function newReport(estimated: BackfillEstimate): MutableReport {
  return {
    status: "completed",
    estimate: estimated,
    enqueued: [],
    notQueued: [],
    answered: [],
    alreadyAnswered: [],
    discarded: [],
    refused: [],
    deferred: [],
    failures: [],
    cursor: null,
  };
}

/**
 * How every backfill run key in the cursor store begins. The store's other rows of a source carry
 * their own prefix (`mongo:` for a change stream's resume token, `ct:` for Change Tracking's
 * version, `lost:` for what a lost feed's pass left), so uninstall tells a source's resume rows
 * from anything else by it.
 */
export const BACKFILL_RUN_PREFIX = "backfill:";

/**
 * What follows `backfill:<project>:<source>:` in a run key, whole, as a regular expression that
 * JavaScript and Postgres's `~` read alike: the whole set at a version, or a version and the added
 * questions' names (`QUESTION_NAME_PATTERN`'s letters, digits and `_`, joined by commas).
 */
export const BACKFILL_RUN_SUFFIX = "^(all@v[0-9]+|only@v[0-9]+:[a-z0-9_,]+)$";

/**
 * A run's identity in the cursor store: the project and the source (the store keeps one table of
 * cursors for every source of every project), then the whole set at one version or one group of
 * added questions: `backfill:<project>:<source>:all@v<version>` or
 * `backfill:<project>:<source>:only@v<version>:<names>`. The `<project>:<source>` part is the
 * store's source id (`sourceIdOf` in the Postgres store), whose uninstall deletes these rows. A
 * project id is a directory's name and may hold anything, `:all@v` included, so one source's key
 * can begin another's (project `p` source `a` against project `p:a:all@v2` source `x`): a key is
 * told as a source's only when what follows `backfill:<project>:<source>:` is a whole
 * `BACKFILL_RUN_SUFFIX`, never by its start alone. A key written by an earlier version (`all@v1`,
 * with no source) is never read again: the run it named starts from the top under its new key.
 */
export function backfillRun(
  project: string,
  source: string,
  version: number,
  onlyQuestions: readonly string[] | undefined,
): string {
  const scope = `${BACKFILL_RUN_PREFIX}${project}:${source}:`;
  return onlyQuestions === undefined
    ? `${scope}all@v${version}`
    : `${scope}only@v${version}:${[...onlyQuestions].sort().join(",")}`;
}

/**
 * Whether a lost feed's row says records were left. A row that cannot be read is taken as one that
 * did: the run then reads from the top, which costs pages, never an answer missed.
 */
function leftRecords(run: string, row: BackfillProgress): boolean {
  try {
    return (readLostPass(run, row)?.left ?? 0) > 0;
  } catch {
    return true;
  }
}

/** The questions a run asks; a name the set does not have is a caller's mistake, said plainly. */
function pickQuestions(
  set: QuestionSet,
  names: readonly string[] | undefined,
): QuestionSet["questions"] {
  if (names === undefined) {
    return set.questions;
  }
  if (names.length === 0) {
    throw new Error("a backfill of added questions names at least one question");
  }
  const unknown = names.filter((name) => !set.questions.some((q) => q.name === name));
  if (unknown.length > 0) {
    throw new Error(
      `the question set has no question named ${unknown.map((n) => `"${n}"`).join(", ")}`,
    );
  }
  return set.questions.filter((question) => names.includes(question.name));
}

/** Input tokens one record costs: what the request holds, at 4 characters a token, rounded up. */
function recordTokens(set: QuestionSet, state: State): number {
  if (shouldSkip(set.read, state, { filterExcluded: false }).skip) {
    return 0;
  }
  const characters = Array.from(JSON.stringify(buildRequest(set, state))).length;
  return Math.ceil(characters / CHARACTERS_PER_TOKEN);
}

/** Why an added-question run cannot merge into this record, or undefined when it can. */
function deferral(
  prior: AnswerEntry | undefined,
  row: ReadRow,
  set: QuestionSet,
  only: ReadonlySet<string>,
): DeferredReason | undefined {
  if (prior === undefined) {
    return "unanswered";
  }
  if (prior.stateHash !== row.hash) {
    return "stale";
  }
  const others = set.questions.filter((question) => !only.has(question.name));
  return others.every((question) => prior.answers[question.name] !== undefined)
    ? undefined
    : "incomplete";
}

/** The answer to each asked question; a response that lacks one is a failed call, not a partial answer. */
function answersFor(
  response: ProviderResponse,
  names: readonly string[],
): ProviderResponse["answers"] {
  const answers: Record<string, ProviderResponse["answers"][string]> = {};
  for (const name of names) {
    const answer = response.answers[name];
    if (answer === undefined) {
      throw new Error(`the model's response has no answer for "${name}"`);
    }
    answers[name] = answer;
  }
  return answers;
}
