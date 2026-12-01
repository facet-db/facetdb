import { parseQuestionSet, type QuestionSet, type QuestionSetVersion } from "@facetdb/core";
import type { SqlQuery } from "../sql/index.ts";
import { fromMs, integer, text, toMs } from "./rows.ts";

/**
 * A version as the store keeps it: its number, hash and time, and the question set it was made
 * from; null, with the reason, when that set no longer parses (saved by an older FacetDB whose
 * rules this one does not share). A history is shown, never acted on, so such a row is said, not
 * guessed at, and does not take the other versions down with it.
 */
export type StoredQuestionSetVersion = QuestionSetVersion &
  (
    | { readonly questionSet: QuestionSet; readonly unreadable: null }
    | { readonly questionSet: null; readonly unreadable: string }
  );

/**
 * The set a source's worker runs, as its last loop open recorded it (store migration 8): the
 * version it runs under, the whole set (thresholds, where filter, stakes and order included, which
 * the version's content hash leaves out), and when it was recorded.
 */
export type QuestionSetInForce = {
  readonly version: number;
  readonly questionSet: QuestionSet;
  readonly recordedAt: Date;
};

function setText(raw: unknown, version: number, sourceId: string): string {
  if (typeof raw !== "string") {
    throw new Error(`question set v${version} of "${sourceId}" came back as ${typeof raw}`);
  }
  return raw;
}

function parsedSet(raw: unknown, version: number, sourceId: string): QuestionSet {
  const parsed = parseQuestionSet(JSON.parse(setText(raw, version, sourceId)));
  if (!parsed.ok) {
    throw new Error(
      `question set v${version} of "${sourceId}" in the FacetDB store cannot be read: ${parsed.errors.join("; ")}`,
    );
  }
  return parsed.questionSet;
}

/**
 * The newest `limit` versions of one source, newest first, each with the set it was made from (the
 * studio's version history). The row holds no more than that: who made a version is not kept, and a
 * version is made when a worker first runs a set whose content changed. A set that no longer parses
 * comes back as null with the parser's words.
 */
export async function readQuestionSetHistory(
  query: SqlQuery,
  sourceId: string,
  limit: number,
): Promise<readonly StoredQuestionSetVersion[]> {
  const rows = await query(
    `select version::text as version, content_hash, ${toMs("created_at", "created_ms")},
            question_set::text as question_set
       from facetdb.question_set_versions where source_id = $1
      order by version desc limit $2`,
    [sourceId, limit],
  );
  return rows.map((row): StoredQuestionSetVersion => {
    const version = integer(row, "version");
    const kept = {
      version,
      contentHash: text(row, "content_hash"),
      createdAt: new Date(integer(row, "created_ms")),
    };
    const parsed = parseQuestionSet(JSON.parse(setText(row["question_set"], version, sourceId)));
    return parsed.ok
      ? { ...kept, questionSet: parsed.questionSet, unreadable: null }
      : { ...kept, questionSet: null, unreadable: parsed.errors.join("; ") };
  });
}

/**
 * The question sets of the given versions of one source, as the store saved them: what the log's
 * entries were asked under (`facetdb explain`, the decision history). A version the store does not
 * keep is absent from the map. A saved set that no longer parses is a corrupt store, said with the
 * version and the source and never replaced by a guess.
 */
export async function readQuestionSets(
  query: SqlQuery,
  sourceId: string,
  versions: readonly number[],
): Promise<ReadonlyMap<number, QuestionSet>> {
  const kept = new Map<number, QuestionSet>();
  if (versions.length === 0) {
    return kept;
  }
  const rows = await query(
    `select version::text as version, question_set::text as question_set
       from facetdb.question_set_versions where source_id = $1 and version = any($2::int[])`,
    [sourceId, [...versions]],
  );
  for (const row of rows) {
    const version = integer(row, "version");
    kept.set(version, parsedSet(row["question_set"], version, sourceId));
  }
  return kept;
}

/** A saved version's set, or, when it no longer parses, the parser's words in its place. */
export type SavedQuestionSet =
  | { readonly questionSet: QuestionSet; readonly unreadable: null }
  | { readonly questionSet: null; readonly unreadable: string };

/**
 * `readQuestionSets` for a reader that says an unreadable set in its own words (`facetdb export`
 * through its snapshot of the log): a set that no longer parses comes back with the parser's words
 * instead of throwing. A version the store does not keep is absent from the map.
 */
export async function readSavedQuestionSets(
  query: SqlQuery,
  sourceId: string,
  versions: readonly number[],
): Promise<ReadonlyMap<number, SavedQuestionSet>> {
  const kept = new Map<number, SavedQuestionSet>();
  if (versions.length === 0) {
    return kept;
  }
  const rows = await query(
    `select version::text as version, question_set::text as question_set
       from facetdb.question_set_versions where source_id = $1 and version = any($2::int[])`,
    [sourceId, [...versions]],
  );
  for (const row of rows) {
    const version = integer(row, "version");
    const parsed = parseQuestionSet(JSON.parse(setText(row["question_set"], version, sourceId)));
    kept.set(
      version,
      parsed.ok
        ? { questionSet: parsed.questionSet, unreadable: null }
        : { questionSet: null, unreadable: parsed.errors.join("; ") },
    );
  }
  return kept;
}

/**
 * The set the source's worker runs, or null when no worker has recorded one (none has started
 * since the store reached version 8). A row that no longer parses is a corrupt store, said as
 * `readQuestionSets` says it.
 */
export async function readQuestionSetInForce(
  query: SqlQuery,
  sourceId: string,
): Promise<QuestionSetInForce | null> {
  const rows = await query(
    `select version::text as version, question_set::text as question_set,
            ${toMs("recorded_at", "recorded_ms")}
       from facetdb.question_sets_in_force where source_id = $1`,
    [sourceId],
  );
  const row = rows[0];
  if (row === undefined) {
    return null;
  }
  const version = integer(row, "version");
  return {
    version,
    questionSet: parsedSet(row["question_set"], version, sourceId),
    recordedAt: new Date(integer(row, "recorded_ms")),
  };
}

/**
 * The set a source ran before a loop open replaces it: its version, and its set, null when that set
 * no longer parses (an older FacetDB's rules), which an open must never fail on.
 */
export type ReplacedInForce = {
  readonly version: number;
  readonly questionSet: QuestionSet | null;
};

/**
 * The row in force, read by the open that replaces it: the same row `readQuestionSetInForce` reads,
 * with a set that no longer parses answered as null rather than thrown (the open writes the row
 * anew whatever the old one holds).
 */
export async function readReplacedInForce(
  query: SqlQuery,
  sourceId: string,
): Promise<ReplacedInForce | null> {
  const rows = await query(
    `select version::text as version, question_set::text as question_set
       from facetdb.question_sets_in_force where source_id = $1`,
    [sourceId],
  );
  const row = rows[0];
  if (row === undefined) {
    return null;
  }
  const version = integer(row, "version");
  let parsed: ReturnType<typeof parseQuestionSet>;
  try {
    parsed = parseQuestionSet(JSON.parse(setText(row["question_set"], version, sourceId)));
  } catch {
    return { version, questionSet: null };
  }
  return { version, questionSet: parsed.ok ? parsed.questionSet : null };
}

/** Writes the set the worker runs from now on: one row per source, replaced whole at each loop open. */
export async function writeQuestionSetInForce(
  query: SqlQuery,
  sourceId: string,
  version: number,
  questionSet: QuestionSet,
  nowMs: number,
): Promise<void> {
  await query(
    `insert into facetdb.question_sets_in_force (source_id, version, question_set, recorded_at)
     values ($1, $2, $3::jsonb, ${fromMs("$4")})
     on conflict (source_id) do update
       set version = excluded.version, question_set = excluded.question_set, recorded_at = excluded.recorded_at`,
    [sourceId, version, JSON.stringify(questionSet), nowMs],
  );
}

/**
 * The model `version` of a source is held to (store migration 11), answered after one read once an
 * answer has set it, with nothing written. Until then it is set to `named` by one statement:
 * Postgres re-reads a row another transaction updated before updating it, so of two first answers
 * the first write wins and both are answered its name. A version the store does not keep is an
 * error, never a name.
 */
export async function answerVersionModel(
  query: SqlQuery,
  sourceId: string,
  version: number,
  named: string,
): Promise<string> {
  const where = "where source_id = $1 and version = $2";
  const read = await query(`select answered_by from facetdb.question_set_versions ${where}`, [
    sourceId,
    version,
  ]);
  const set =
    read[0] === undefined || read[0]["answered_by"] !== null
      ? read
      : await query(
          `update facetdb.question_set_versions set answered_by = coalesce(answered_by, $3) ${where}
           returning answered_by`,
          [sourceId, version, named],
        );
  const row = set[0];
  if (row === undefined) {
    throw new Error(`the FacetDB store keeps no question-set version ${version} of "${sourceId}"`);
  }
  return text(row, "answered_by");
}
