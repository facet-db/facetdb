import {
  type Answer,
  askFor,
  CHARACTERS_PER_TOKEN,
  type Clock,
  choiceConfidence,
  decide,
  type ModelProvider,
  type ProviderRequest,
  type ProviderResponse,
  type Question,
  type QuestionSet,
  questionSetSchema,
  resolveThresholds,
  type StateValue,
} from "@facetdb/core";
import type { PlaygroundBudget, PlaygroundRuns } from "./limits.ts";
import {
  hexOf,
  hmacHex,
  secondsToMidnightUtc,
  utcDayOf,
  type VisitorSecret,
  visitorAddress,
  visitorKey,
} from "./visitor.ts";

/**
 * The public playground's service: a visitor with no account opens a run, then sends it in parts of
 * at most 10 records (a Worker on the Free plan makes 50 outgoing requests a request), each part
 * asking one question of every record on FacetDB's own key and `jev-1.14.0`, and deciding each
 * answer at the low-stakes defaults. It keeps nothing a visitor gave: the limits are handed days,
 * visitors' keys, run ids, counts, tokens and a keyed digest of the run's question; the log hears
 * only fixed words. It runs on Cloudflare: no Node module, no timer, no state outside a call.
 *
 * Not a bare SHA-256 of the address: the visitor's key and the question's digest are HMAC-SHA-256
 * under a secret of the deployment (`visitorSecret`), because a bare SHA-256 of an IPv4 address and
 * the day is reversed by hashing all 2^32 addresses, and a bare digest of a question by hashing
 * guesses.
 *
 * Every call that may have been billed counts as paid: a call that throws is charged at its own
 * reservation and keeps its record's room, unless its error proves the request was turned away
 * before TypeSafe worked on it (`unbilled`). So a part that fails on purpose cannot be sent again
 * and again for free.
 */

/** The model a visitor is answered by, pinned, never chosen by the visitor. */
export const PLAYGROUND_MODEL = "jev-1.14.0";
/** A2: 2 runs a UTC day for a visitor. */
export const PLAYGROUND_RUNS_PER_DAY = 2;
/** 50 records a run. */
export const PLAYGROUND_RECORDS_PER_RUN = 50;
/** m5-replan-3: a part fits the Free plan's 50 outgoing requests a request. */
export const PLAYGROUND_RECORDS_PER_PART = 10;
/** A run id serves its visitor for 10 minutes. */
export const PLAYGROUND_RUN_TTL_MS = 10 * 60 * 1000;
/** A2: the day's input tokens across all visitors when the deployment does not say otherwise. */
export const PLAYGROUND_DAILY_TOKENS = 500_000;
/** Requests in flight at once for one part. */
export const PLAYGROUND_IN_FLIGHT = 5;
/** A2: each record's field values cut to 2,000 characters in all (code points). */
export const PLAYGROUND_RECORD_CHARACTERS = 2_000;
/** A record's fields: a CSV row's columns, each named in at most 64 characters. */
export const PLAYGROUND_FIELDS_PER_RECORD = 30;
export const PLAYGROUND_FIELD_NAME_CHARACTERS = 64;
/** The question's size, so one part's estimate stays a small share of the day. */
export const PLAYGROUND_QUESTION_CHARACTERS = 500;
export const PLAYGROUND_CHOICE_OPTIONS = 20;
export const PLAYGROUND_NAME_CHARACTERS = 60;
export const PLAYGROUND_DESCRIPTION_CHARACTERS = 200;

/** The fixed name the visitor's question is asked under; the model never sees it as text. */
const QUESTION_NAME = "answer";
/** A pasted line is read as this one field. */
const TEXT_FIELD = "text";
/**
 * Names that would reach an object's prototype: a record's field merged, or an option or level that
 * becomes a key of the model's response (zod's record parser drops `__proto__`, so every response
 * to such a question would be malformed, and billed).
 */
const PROTOTYPE_NAMES = new Set(["__proto__", "constructor", "prototype"]);
/** TypeSafe's rejections of a request as written (`facetdb-model`): turned away, not worked on. */
const REJECTED_STATUSES = new Set([400, 401, 413, 415, 422]);
/** The question keys a visitor gives; the name, stakes, model and thresholds are FacetDB's. */
const QUESTION_KEYS = new Set(["type", "instructions", "criteria", "options", "levels"]);
const RUN_ID = /^(\d{4})(\d{2})(\d{2})-[0-9a-f]{32}$/;

/** The two limits' words (A2), word for word. */
export const PLAYGROUND_LIMIT_WORDS = {
  runs: "You have used today's 2 runs. Come back tomorrow.",
  tokens: "The playground has answered all it can for today. It opens again at midnight UTC.",
} as const;

/** Every other refusal's words: plain, short, never a time, never what the visitor sent. */
export const PLAYGROUND_WORDS = {
  address: "Your address could not be read, so the playground cannot answer.",
  partSize: "Send 1 to 10 records at a time.",
  records: "Each record must be text, or a row of 1 to 30 fields with names of 1 to 64 characters.",
  question: "The question must be a noul, a choice or a score, with its text in instructions.",
  instructions: "The question's text must be 1 to 500 characters.",
  criteria: "A noul's yes and no descriptions must be 1 to 200 characters each.",
  options:
    "A choice needs 2 to 20 options, each a name of at most 60 characters and a description of at most 200, on one line, no name twice.",
  levels:
    "A score needs 2 to 10 levels, each a name of at most 60 characters on one line and an optional description of at most 200, no name twice.",
  secondQuestion: "A run asks one question. Open a new run to ask another.",
  expired: "This run has ended. Open a new run.",
  unknown: "This run is not open. Open a new run.",
  model: "The model could not answer this part. Try it again.",
} as const;

/** A part that would pass the run's 50 records: the room it has left, never a time. */
export function runFullWords(left: number): string {
  return `A run answers at most ${PLAYGROUND_RECORDS_PER_RUN} records, and this one has room for ${left} more.`;
}

/** A record as the page sends it: a pasted line, or a CSV row of string fields. */
export type PlaygroundRecord = string | Readonly<Record<string, string>>;

export type PlaygroundPart = {
  readonly address: string;
  readonly runId: string;
  /** Untrusted: checked here by core's `questionSetSchema`. */
  readonly question: unknown;
  readonly records: readonly PlaygroundRecord[];
};

/** A limit met: which, its words, and the seconds to midnight UTC the router sends as `retry-after`. */
export type PlaygroundLimit = {
  readonly kind: "limit";
  readonly limit: "runs" | "tokens";
  readonly message: string;
  readonly retryAfterSeconds: number;
};

export type PlaygroundRefusal = {
  readonly kind: "refused";
  readonly reason:
    | "address"
    | "part-size"
    | "records"
    | "question"
    | "run-full"
    | "second-question"
    | "run-expired"
    | "run-unknown";
  readonly message: string;
};

/** The model failed the part: an error, never an answer; the run's other parts are untouched. */
export type PlaygroundFailure = {
  readonly kind: "failed";
  readonly reason: "model";
  readonly message: string;
};

export type PlaygroundAnswer =
  | { readonly type: "noul"; readonly probability: number }
  | {
      readonly type: "choice" | "score";
      /** In the question's option or level order. */
      readonly probabilities: readonly { readonly name: string; readonly probability: number }[];
      /** The top option, or the most likely level. */
      readonly pick: string;
      readonly confidence: number;
    };

export type PlaygroundDecision =
  | { readonly kind: "yes" }
  | { readonly kind: "no" }
  | { readonly kind: "pick"; readonly value: string }
  | { readonly kind: "unsure" };

export type PlaygroundRow =
  | {
      /** The record's index in the run. */
      readonly index: number;
      readonly cut: boolean;
      readonly kind: "answered";
      readonly answer: PlaygroundAnswer;
      readonly decision: PlaygroundDecision;
    }
  /** Every field was blank: nothing to ask, so nothing was asked. */
  | { readonly index: number; readonly cut: boolean; readonly kind: "empty" };

export type PlaygroundOpenResult =
  | { readonly kind: "opened"; readonly runId: string; readonly room: number }
  | PlaygroundLimit
  | PlaygroundRefusal;

export type PlaygroundPartResult =
  | {
      readonly kind: "answered";
      readonly rows: readonly PlaygroundRow[];
      /** The billable input tokens the model counted for the part. */
      readonly inputTokens: number;
    }
  | PlaygroundLimit
  | PlaygroundRefusal
  | PlaygroundFailure;

export type PlaygroundDeps = {
  /** FacetDB's own key behind it; retries, if any, are the provider's. */
  readonly provider: ModelProvider;
  readonly clock: Pick<Clock, "now">;
  /** Hears fixed words only: never a record, a question, an answer, an address or a provider's message. */
  readonly log: (line: string) => void;
  /** The day's input tokens across all visitors; absent, `PLAYGROUND_DAILY_TOKENS`. */
  readonly dailyTokens?: number;
  readonly runs: PlaygroundRuns;
  readonly budget: PlaygroundBudget;
  /**
   * The deployment's secret every visitor's key and question digest is signed with
   * (`importVisitorSecret`). Required, with no default: a playground without one would keep
   * reversible addresses.
   */
  readonly visitorSecret: VisitorSecret;
};

export type PlaygroundService = {
  openRun(address: string): Promise<PlaygroundOpenResult>;
  answerPart(part: PlaygroundPart): Promise<PlaygroundPartResult>;
};

function refused(reason: PlaygroundRefusal["reason"], message: string): PlaygroundRefusal {
  return { kind: "refused", reason, message };
}

function limitMet(limit: PlaygroundLimit["limit"], nowMs: number): PlaygroundLimit {
  return {
    kind: "limit",
    limit,
    message: PLAYGROUND_LIMIT_WORDS[limit],
    retryAfterSeconds: secondsToMidnightUtc(nowMs),
  };
}

/** An error's class name when it is a plain identifier; its message never reaches the log. */
function nameOf(error: unknown): string {
  return error instanceof Error && /^[A-Za-z][A-Za-z0-9]{0,40}$/.test(error.name)
    ? error.name
    : "an unnamed error";
}

/** The fields of a record, or undefined when it breaks the playground's bounds. */
function fieldsOf(record: PlaygroundRecord): readonly (readonly [string, string])[] | undefined {
  if (typeof record === "string") {
    return [[TEXT_FIELD, record]];
  }
  const fields = Object.entries(record);
  if (fields.length === 0 || fields.length > PLAYGROUND_FIELDS_PER_RECORD) {
    return undefined;
  }
  const fit = fields.every(
    ([name]) =>
      name.trim().length > 0 &&
      name.length <= PLAYGROUND_FIELD_NAME_CHARACTERS &&
      !PROTOTYPE_NAMES.has(name),
  );
  return fit ? fields : undefined;
}

/**
 * A2: the field values cut to 2,000 characters in all, counted in code points (a letter outside
 * the Basic Multilingual Plane is one, and a surrogate pair is never cut in two); the fields after
 * the cut stay, empty. Built with `Object.fromEntries`, so no field name reaches a prototype.
 *
 * Only the head of a long value is ever read: `left` code points take at most `2 * left` UTF-16
 * units, so a 150 KB value costs what 4,000 units cost. A slice can end inside a surrogate pair,
 * but that lone half is then past the `left` code points kept.
 */
function cutRecord(fields: readonly (readonly [string, string])[]): {
  readonly state: Readonly<Record<string, StateValue>>;
  readonly cut: boolean;
} {
  let left = PLAYGROUND_RECORD_CHARACTERS;
  let cut = false;
  const kept = fields.map(([name, value]): [string, string] => {
    // A text no longer in UTF-16 units than what is left is no longer in code points either.
    if (value.length <= left) {
      left -= Array.from(value).length;
      return [name, value];
    }
    const points = Array.from(value.slice(0, 2 * left));
    if (value.length <= 2 * left && points.length <= left) {
      left -= points.length;
      return [name, value];
    }
    cut = true;
    const head = points.slice(0, left).join("");
    left = 0;
    return [name, head];
  });
  return { state: Object.fromEntries(kept), cut };
}

/** The words for the first thing wrong with the question, never echoing what the visitor wrote. */
function questionWords(path: readonly PropertyKey[]): string {
  const field = path[0] === "questions" ? path[2] : undefined;
  switch (field) {
    case "instructions":
      return PLAYGROUND_WORDS.instructions;
    case "criteria":
      return PLAYGROUND_WORDS.criteria;
    case "options":
      return PLAYGROUND_WORDS.options;
    case "levels":
      return PLAYGROUND_WORDS.levels;
    default:
      return PLAYGROUND_WORDS.question;
  }
}

/** At most `characters` code points; a text longer than twice that in UTF-16 units is never read. */
function within(text: string | undefined, characters: number): boolean {
  if (text === undefined || text.length <= characters) {
    return true;
  }
  return text.length <= 2 * characters && Array.from(text).length <= characters;
}

/** An option or level name that is not a prototype's key (`PROTOTYPE_NAMES`). */
function plainName(name: string): boolean {
  return !PROTOTYPE_NAMES.has(name);
}

/** The playground's own bounds on a question the schema accepted, or the words of the first broken. */
function questionBoundsWords(question: Question): string | undefined {
  if (!within(question.instructions, PLAYGROUND_QUESTION_CHARACTERS)) {
    return PLAYGROUND_WORDS.instructions;
  }
  switch (question.type) {
    case "noul":
      return within(question.criteria?.true, PLAYGROUND_DESCRIPTION_CHARACTERS) &&
        within(question.criteria?.false, PLAYGROUND_DESCRIPTION_CHARACTERS)
        ? undefined
        : PLAYGROUND_WORDS.criteria;
    case "choice":
      return question.options.length <= PLAYGROUND_CHOICE_OPTIONS &&
        question.options.every(
          (option) =>
            plainName(option.name) &&
            within(option.name, PLAYGROUND_NAME_CHARACTERS) &&
            within(option.description, PLAYGROUND_DESCRIPTION_CHARACTERS),
        )
        ? undefined
        : PLAYGROUND_WORDS.options;
    case "score":
      return question.levels.every(
        (level) =>
          plainName(level.name) &&
          within(level.name, PLAYGROUND_NAME_CHARACTERS) &&
          within(level.description, PLAYGROUND_DESCRIPTION_CHARACTERS),
      )
        ? undefined
        : PLAYGROUND_WORDS.levels;
  }
}

/**
 * The visitor's question as a one-question set under a fixed name, low stakes and the pinned model:
 * only the question's own keys are taken from the visitor, so the model, the base URL, thresholds,
 * actions and stakes are never theirs to choose.
 */
function parseQuestion(
  input: unknown,
):
  | { readonly ok: true; readonly set: QuestionSet; readonly question: Question }
  | { readonly ok: false; readonly words: string } {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { ok: false, words: PLAYGROUND_WORDS.question };
  }
  const given = Object.entries(input);
  if (!given.every(([key]) => QUESTION_KEYS.has(key))) {
    return { ok: false, words: PLAYGROUND_WORDS.question };
  }
  const parsed = questionSetSchema.safeParse({
    questions: [{ ...Object.fromEntries(given), name: QUESTION_NAME, stakes: "low" }],
    read: [TEXT_FIELD],
    model: PLAYGROUND_MODEL,
  });
  if (!parsed.success) {
    return { ok: false, words: questionWords(parsed.error.issues[0]?.path ?? []) };
  }
  const [question] = parsed.data.questions;
  if (question === undefined) {
    return { ok: false, words: PLAYGROUND_WORDS.question };
  }
  const words = questionBoundsWords(question);
  return words === undefined ? { ok: true, set: parsed.data, question } : { ok: false, words };
}

/**
 * The digest the run binds its question by: HMAC-SHA-256 under the deployment's secret over the run
 * id, a newline and the parsed question. Without the secret a reader of the table cannot confirm a
 * guessed question, and the run id makes one question's digest differ from run to run; it dies with
 * the run.
 */
export function questionDigest(
  secret: VisitorSecret,
  runId: string,
  set: QuestionSet,
): Promise<string> {
  return hmacHex(secret, `${runId}\n${JSON.stringify(set.questions)}`);
}

type Plan =
  | { readonly kind: "empty"; readonly cut: boolean }
  | {
      readonly kind: "ask";
      readonly cut: boolean;
      readonly request: ProviderRequest;
      /** What the day's total holds for this request until it is settled (`reservedTokens`). */
      readonly reservedTokens: number;
    };

/**
 * The tokens reserved for one request: core's estimate (four characters a token, counted in code
 * points), or the request's UTF-8 bytes at four a token when that is larger, as it is for any text
 * outside ASCII. Four code points a token is no ceiling for CJK, emoji or rare scripts, which
 * tokenize far denser than English; bytes keep parts in flight together nearer the truth, and the
 * settlement gives back whatever the model did not count.
 */
export function reservedTokens(request: ProviderRequest, requestTokens: number): number {
  const bytes = new TextEncoder().encode(JSON.stringify(request)).byteLength;
  return Math.max(requestTokens, Math.ceil(bytes / CHARACTERS_PER_TOKEN));
}

/** What one record asks, with core's preview pieces: its request and estimate, or nothing at all. */
function planFor(set: QuestionSet, fields: readonly (readonly [string, string])[]): Plan {
  const { state, cut } = cutRecord(fields);
  const plan = askFor(
    { ...set, read: fields.map(([name]) => name) },
    { key: "", state, hash: "", excluded: false },
    undefined,
  );
  if (plan.kind === "ask") {
    return {
      kind: "ask",
      cut,
      request: plan.request,
      reservedTokens: reservedTokens(plan.request, plan.requestTokens),
    };
  }
  if (plan.reason === "empty-state") {
    return { kind: "empty", cut };
  }
  // A record of at most 2,000 characters and 30 short names stays far below core's state limit,
  // and the playground sets no `where`.
  throw new Error(`a playground record was skipped as ${plan.reason}, which its bounds rule out`);
}

type Answered = { readonly answer: PlaygroundAnswer; readonly decision: PlaygroundDecision };

/** The answer as the visitor sees it and its decision, or undefined when it does not fit the question. */
function rowOf(question: Question, answer: Answer | undefined): Answered | undefined {
  if (answer?.type !== question.type) {
    return undefined;
  }
  const names =
    question.type === "choice"
      ? question.options.map((option) => option.name)
      : question.type === "score"
        ? question.levels.map((level) => level.name)
        : [];
  if (answer.type !== "noul" && answer.probabilities.length !== names.length) {
    return undefined;
  }
  if (answer.type === "choice" && !names.includes(answer.top)) {
    return undefined;
  }
  const decision = decide(question, resolveThresholds(question, undefined), answer);
  const decided: PlaygroundDecision =
    decision.kind === "needs_review"
      ? { kind: "unsure" }
      : typeof decision.value === "boolean"
        ? { kind: decision.value ? "yes" : "no" }
        : { kind: "pick", value: decision.value };
  if (answer.type === "noul") {
    return { answer: { type: "noul", probability: answer.probability }, decision: decided };
  }
  const probabilities = names.map((name, position) => ({
    name,
    probability: answer.probabilities[position] ?? 0,
  }));
  if (answer.type === "choice") {
    return {
      answer: {
        type: "choice",
        probabilities,
        pick: answer.top,
        confidence: choiceConfidence(answer.probabilities),
      },
      decision: decided,
    };
  }
  const top = answer.probabilities.indexOf(Math.max(...answer.probabilities));
  return {
    answer: {
      type: "score",
      probabilities,
      pick: names[top] ?? "",
      confidence: answer.confidence,
    },
    decision: decided,
  };
}

/**
 * Whether a failed call's error proves TypeSafe turned the request away before working on it, so
 * nothing was billed (`facetdb-model`: 429 and 529 are a rate limit and an overload; 400, 401, 413,
 * 415 and 422 reject the request as written). Read from the error's own `name` and `status`, the
 * fields `@facetdb/model`'s `RetryableError` and `RequestRejectedError` carry, without importing it.
 * Everything else may have been billed and counts as paid: a response the client could not parse
 * (`ResponseShapeError`, after a 200), a lost or timed-out connection (`ModelUnreachableError`: the
 * request may have reached the model), a gateway's other status (`UnexpectedStatusError`), and any
 * error of unknown shape.
 */
export function unbilled(error: unknown): boolean {
  if (!(error instanceof Error) || !("status" in error)) {
    return false;
  }
  const { status } = error;
  switch (error.name) {
    case "RetryableError":
      return status === 429 || status === 529;
    case "RequestRejectedError":
      return typeof status === "number" && REJECTED_STATUSES.has(status);
    default:
      return false;
  }
}

export function createPlaygroundService(deps: PlaygroundDeps): PlaygroundService {
  const { provider, clock, log, runs, budget, visitorSecret } = deps;
  const dailyTokens = deps.dailyTokens ?? PLAYGROUND_DAILY_TOKENS;

  async function openRun(address: string): Promise<PlaygroundOpenResult> {
    const visitor = visitorAddress(address);
    if (visitor === undefined) {
      return refused("address", PLAYGROUND_WORDS.address);
    }
    const nowMs = clock.now();
    const day = utcDayOf(nowMs);
    await runs.expire({ nowMs, day });
    // Unguessable: 128 bits from Web Crypto, after the day the run was opened on, which names the
    // visitor's key the run is held by when a part arrives after midnight.
    const runId = `${day.replaceAll("-", "")}-${hexOf(crypto.getRandomValues(new Uint8Array(16)))}`;
    const opened = await runs.open({
      day,
      visitor: await visitorKey(visitor, day, visitorSecret),
      runId,
      expiresAtMs: nowMs + PLAYGROUND_RUN_TTL_MS,
      room: PLAYGROUND_RECORDS_PER_RUN,
      runsPerDay: PLAYGROUND_RUNS_PER_DAY,
    });
    if (opened === "limit") {
      return limitMet("runs", nowMs);
    }
    return { kind: "opened", runId, room: PLAYGROUND_RECORDS_PER_RUN };
  }

  /**
   * Asks every planned record, at most `PLAYGROUND_IN_FLIGHT` at once. After the first failure no
   * further request starts (the part is an error anyway); the ones in flight finish and count.
   */
  async function askAll(
    set: QuestionSet,
    question: Question,
    plans: readonly Plan[],
  ): Promise<{
    /** By the plan's position; a record not asked, or not answered, has none. */
    readonly rows: readonly (Answered | undefined)[];
    /** Calls that answered, or threw an error that does not prove them unbilled (`unbilled`). */
    readonly paid: number;
    /** What the model counted for the answered calls, plus each such thrown call's reservation. */
    readonly inputTokens: number;
    readonly failed: boolean;
  }> {
    const rows: (Answered | undefined)[] = plans.map(() => undefined);
    let next = 0;
    let paid = 0;
    let inputTokens = 0;
    let failed = false;

    async function lane(): Promise<void> {
      while (!failed && next < plans.length) {
        const position = next;
        next += 1;
        const plan = plans[position];
        if (plan?.kind !== "ask") {
          continue;
        }
        let response: ProviderResponse;
        try {
          response = await provider.ask(plan.request);
        } catch (error) {
          failed = true;
          if (unbilled(error)) {
            log(`playground: a part failed, its model call was turned away (${nameOf(error)})`);
            continue;
          }
          // TypeSafe may have counted it (a response the client could not read, a connection lost
          // after the request went out): paid at what was reserved for it, its record's room spent.
          paid += 1;
          inputTokens += plan.reservedTokens;
          log(`playground: a part failed, its model call may have been billed (${nameOf(error)})`);
          continue;
        }
        paid += 1;
        inputTokens += response.usage.inputTokens;
        if (response.model !== set.model) {
          failed = true;
          log("playground: a part failed, the response named another model");
          continue;
        }
        // The model's response is a boundary: an answer the decision rule cannot read (a number the
        // provider let through that picks no level) is a malformed answer, never a thrown part
        // that would leave its reservation and room behind.
        let row: Answered | undefined;
        try {
          row = rowOf(question, response.answers[QUESTION_NAME]);
        } catch {
          row = undefined;
        }
        if (row === undefined) {
          failed = true;
          log("playground: a part failed, the response's answer did not fit the question");
          continue;
        }
        rows[position] = row;
      }
    }

    await Promise.all(
      Array.from({ length: Math.min(PLAYGROUND_IN_FLIGHT, plans.length) }, () => lane()),
    );
    return { rows, paid, inputTokens, failed };
  }

  async function answerPart(part: PlaygroundPart): Promise<PlaygroundPartResult> {
    const address = visitorAddress(part.address);
    if (address === undefined) {
      return refused("address", PLAYGROUND_WORDS.address);
    }
    const { records } = part;
    if (records.length === 0 || records.length > PLAYGROUND_RECORDS_PER_PART) {
      return refused("part-size", PLAYGROUND_WORDS.partSize);
    }
    const fields: (readonly (readonly [string, string])[])[] = [];
    for (const record of records) {
      const one = fieldsOf(record);
      if (one === undefined) {
        return refused("records", PLAYGROUND_WORDS.records);
      }
      fields.push(one);
    }
    const parsed = parseQuestion(part.question);
    if (!parsed.ok) {
      return refused("question", parsed.words);
    }
    const { set, question } = parsed;
    const runDay = RUN_ID.exec(part.runId);
    if (runDay === null) {
      return refused("run-unknown", PLAYGROUND_WORDS.unknown);
    }
    const plans = fields.map((one) => planFor(set, one));
    const estimate = plans.reduce(
      (sum, plan) => sum + (plan.kind === "ask" ? plan.reservedTokens : 0),
      0,
    );

    const nowMs = clock.now();
    const [, year, month, date] = runDay;
    const visitor = await visitorKey(address, `${year}-${month}-${date}`, visitorSecret);
    const taken = await runs.take({
      runId: part.runId,
      visitor,
      question: await questionDigest(visitorSecret, part.runId, set),
      records: records.length,
      nowMs,
    });
    switch (taken.kind) {
      case "unknown":
        return refused("run-unknown", PLAYGROUND_WORDS.unknown);
      case "expired":
        return refused("run-expired", PLAYGROUND_WORDS.expired);
      case "second-question":
        return refused("second-question", PLAYGROUND_WORDS.secondQuestion);
      case "full":
        // Refused whole, never answered in part: the visitor sends fewer.
        return refused("run-full", runFullWords(taken.left));
      case "taken":
        break;
    }
    const giveBackRoom = async (records: number): Promise<void> => {
      if (records === 0) {
        return;
      }
      try {
        await runs.giveBack({ runId: part.runId, visitor, records });
      } catch (error) {
        log(`playground: a part's room could not be given back (${nameOf(error)})`);
      }
    };

    // The part's whole estimate is reserved before any request is sent, so parts in flight together
    // cannot pass the day's total; it is charged to the day the part started on.
    let reservation: string | undefined;
    if (estimate > 0) {
      let reserved: Awaited<ReturnType<PlaygroundBudget["reserve"]>>;
      try {
        reserved = await budget.reserve({ day: utcDayOf(nowMs), tokens: estimate, dailyTokens });
      } catch (error) {
        await giveBackRoom(records.length);
        throw error;
      }
      if (reserved.kind === "spent") {
        // Nothing was sent: the visitor keeps the part's room.
        await giveBackRoom(records.length);
        return limitMet("tokens", nowMs);
      }
      reservation = reserved.reservation;
    }

    const outcome = await askAll(set, question, plans);
    if (reservation !== undefined) {
      try {
        // A reservation ends once: settled with what the model counted (and, for a call that threw
        // and may have been billed, what was reserved for it), even past the estimate, or given back
        // whole when no call was paid.
        await (outcome.paid === 0
          ? budget.giveBack(reservation)
          : budget.settle({ reservation, inputTokens: outcome.inputTokens }));
      } catch (error) {
        log(`playground: a part's tokens could not be settled (${nameOf(error)})`);
      }
    }
    if (outcome.failed) {
      // The room of a record the model was paid for stays spent, so a part that fails on purpose
      // cannot be sent again and again for free; the rest is the visitor's again.
      await giveBackRoom(records.length - outcome.paid);
      return { kind: "failed", reason: "model", message: PLAYGROUND_WORDS.model };
    }
    const rows = plans.map((plan, position): PlaygroundRow => {
      const index = taken.first + position;
      if (plan.kind === "empty") {
        return { index, cut: plan.cut, kind: "empty" };
      }
      const row = outcome.rows[position];
      if (row === undefined) {
        throw new Error("a part that did not fail left a record unanswered");
      }
      return { index, cut: plan.cut, kind: "answered", ...row };
    });
    return { kind: "answered", rows, inputTokens: outcome.inputTokens };
  }

  return { openRun, answerPart };
}
