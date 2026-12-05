// The public playground: the service a visitor's runs and parts go through, its two limits behind
// interfaces with in-memory ones for the tests and `astro dev`, and the visitor's key; and its two
// routes. Never mounted by `facetdb worker`: the site's Worker loads it as
// `@facetdb/server/playground`, without the package's root, which needs Postgres.
export type {
  MemoryBudget,
  PlaygroundBudget,
  PlaygroundRuns,
  Reserved,
  RunOpening,
  RunTaken,
  RunTaking,
} from "./limits.ts";
export { createMemoryBudget, createMemoryRuns } from "./limits.ts";
export type { PlaygroundRouterDeps } from "./router.ts";
export { PLAYGROUND_BODY_MAX_BYTES, playgroundRouter } from "./router.ts";
export type {
  PlaygroundAnswer,
  PlaygroundDecision,
  PlaygroundDeps,
  PlaygroundFailure,
  PlaygroundLimit,
  PlaygroundOpenResult,
  PlaygroundPart,
  PlaygroundPartResult,
  PlaygroundRecord,
  PlaygroundRefusal,
  PlaygroundRow,
  PlaygroundService,
} from "./service.ts";
export {
  createPlaygroundService,
  PLAYGROUND_CHOICE_OPTIONS,
  PLAYGROUND_DAILY_TOKENS,
  PLAYGROUND_DESCRIPTION_CHARACTERS,
  PLAYGROUND_FIELD_NAME_CHARACTERS,
  PLAYGROUND_FIELDS_PER_RECORD,
  PLAYGROUND_IN_FLIGHT,
  PLAYGROUND_LIMIT_WORDS,
  PLAYGROUND_MODEL,
  PLAYGROUND_NAME_CHARACTERS,
  PLAYGROUND_QUESTION_CHARACTERS,
  PLAYGROUND_RECORD_CHARACTERS,
  PLAYGROUND_RECORDS_PER_PART,
  PLAYGROUND_RECORDS_PER_RUN,
  PLAYGROUND_RUN_TTL_MS,
  PLAYGROUND_RUNS_PER_DAY,
  PLAYGROUND_WORDS,
  questionDigest,
  runFullWords,
} from "./service.ts";
export type { VisitorSecret } from "./visitor.ts";
export {
  importVisitorSecret,
  secondsToMidnightUtc,
  utcDayOf,
  VISITOR_SECRET_MIN_BYTES,
  visitorAddress,
  visitorKey,
} from "./visitor.ts";
