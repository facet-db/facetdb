import { createHash } from "node:crypto";
import {
  type DraftPlugins,
  judgeDraftProject,
  judgeDraftSource,
  type NewSourceSetup,
  type ProjectDraft,
  type SourceDraft,
} from "./draft.ts";
import type { ProjectConfig, SourceConfig } from "./dsl.ts";
import {
  applyEdits,
  callsIn,
  type Edit,
  holdsOwnText,
  insertAbove,
  insertBelow,
  type PlacedFile,
  type PlacedObject,
  type PlacedSource,
  placeBlocks,
  questionsHold,
  removeEntry,
  replaceEntry,
} from "./file-blocks.ts";
import {
  configFileSource,
  type FileBlock,
  IMPORTED_CALLS,
  projectBlocks,
  sourceBlocks,
  sourceElementSource,
  toProjectJson,
} from "./json.ts";
import type { ConfigIssue } from "./schema.ts";
import { unifiedDiff } from "./text-diff.ts";
import type { ConfigWarning } from "./warnings.ts";

/**
 * Apply: the studio edits `facetdb.config.ts` in place. A draft is judged within the project as the
 * file loads now, the whole project is rendered by the JSON-to-config exporter from that validated
 * JSON alone, and the file's diff is shown before anything is written. Nothing a draft carries
 * reaches the file as code: every value goes through `JSON.stringify`, a connection string is never
 * in it (only `env("<variable>")` of a variable the file already names), and an action is
 * `actionCall("<plugin>", "<action>", {...})`. The write goes beside the file and is renamed into
 * place, so a reader sees the old file or the new one.
 */

/** What git says of the config file: only `clean` lets Apply replace it without `force`. */
export type GitState =
  | { readonly kind: "clean" }
  | { readonly kind: "modified" }
  | { readonly kind: "untracked" }
  | { readonly kind: "ignored" }
  | { readonly kind: "no-repository" }
  | { readonly kind: "no-git" }
  | { readonly kind: "unreadable"; readonly reason: string };

/** Each state in which Apply replaces the file only with `force`; the studio words each its own way. */
export type UncommittedState = Exclude<GitState["kind"], "clean">;

/** Why the file is not replaced without `force`: the state, and the terminal's words with the fix. */
export type Uncommitted = {
  readonly state: UncommittedState;
  readonly message: string;
  readonly fix: string;
};

/** What is at the config file's path, never read through a symbolic link. */
export type ConfigFileRead =
  | { readonly kind: "file"; readonly text: string }
  | { readonly kind: "missing" }
  /** A link, a directory: Apply never writes through one, nor replaces it with a file. */
  | { readonly kind: "not-a-file" };

/**
 * The config file's door, wired by the composition root (`main.ts`): the disk and the `git` command
 * in the process, handwritten fakes in a test. Paths are relative to the project directory.
 */
export type ConfigFiles = {
  read(path: string): Promise<ConfigFileRead>;
  /** Writes `text` beside the file and renames it into place (export's `Workspace.writeParts`). */
  replace(path: string, text: string): Promise<void>;
  gitState(path: string): Promise<GitState>;
};

/** The change Apply would make, as shown before it is made. */
export type ApplyPlan = {
  readonly path: string;
  /** The file as it was read. */
  readonly before: string;
  /** The file the exporter renders from the project with the draft in place. */
  readonly after: string;
  /** `before` into `after`, unified; empty when nothing changes. */
  readonly diff: string;
  readonly changed: boolean;
  /**
   * Names this exact change (the path, the file before and after): the confirmation sends it back,
   * so what is written is what was shown, and a file or draft changed meanwhile is refused.
   */
  readonly id: string;
  /** The project as the written file loads. */
  readonly config: ProjectConfig;
  /** The wording warnings of the draft source; never a refusal; none for a project draft. */
  readonly warnings: readonly ConfigWarning[];
  /**
   * The exporter writes the whole file (only when the changed blocks could not be written in place
   * and checked), rather than only the blocks the draft changes.
   */
  readonly whole: boolean;
  /**
   * Text of the person's own is lost: written whole, the file holds lines the exporter would not
   * write for the project as it loads now (comments, code or a layout of their own); written in
   * place, a replaced or removed block held a comment or code the exporter writes otherwise.
   */
  readonly dropsOwnText: boolean;
};

/**
 * What Apply places into the file: one source (the Questions page, the setup flow), or the
 * project's own settings (Settings' spending cap, the Alerts page's channels and the Plugins page's
 * settings), never both in one draft.
 */
export type ConfigDraft = { readonly source: SourceDraft } | { readonly project: ProjectDraft };

export type PlanResult =
  | { readonly ok: true; readonly plan: ApplyPlan }
  | { readonly ok: false; readonly issues: readonly ConfigIssue[] };

/**
 * The fields a draft never changes, because what they hold runs as the operator's own code: `where`
 * is SQL spliced into the source's queries and its trigger, and an action names a plugin and its
 * settings (a webhook's URL among them), which run with the record's state. A draft for a source
 * the file has must carry the file's own; a new source carries none.
 */
function operatorOnly(
  file: ProjectConfig,
  judged: ProjectConfig,
  name: string,
  setup: NewSourceSetup | undefined,
): ConfigIssue[] {
  const index = judged.sources.findIndex((source) => source.name === name);
  const drafted = judged.sources[index];
  if (drafted === undefined) {
    return [];
  }
  const before = file.sources.find((source) => source.name === name);
  const issues: ConfigIssue[] = [];
  // The operator's own setup of a source the file does not have yet may give it a where filter: the
  // setup shows it in the install SQL and in this diff, as typed, before anything runs. Actions
  // stay refused: the setup offers none.
  const operatorsNewSource = setup !== undefined && before === undefined;
  if (drafted.where !== before?.where && !operatorsNewSource) {
    issues.push({
      path: `sources[${index}].where`,
      message: `a draft cannot ${before === undefined ? "give a new source" : "change"} the where filter: it is SQL that runs in your database as written; edit the where filter in facetdb.config.ts by hand`,
    });
  }
  if (JSON.stringify(drafted.actions) !== JSON.stringify(before?.actions ?? [])) {
    issues.push({
      path: `sources[${index}].actions`,
      message: `a draft cannot ${before === undefined ? "give a new source" : "change"} actions: they run plugins with each record's state and the settings they name; edit the actions in facetdb.config.ts by hand`,
    });
  }
  // A plugin source names the plugin that reads every record and its settings, as an action does;
  // adding one from the studio is not offered.
  if (JSON.stringify(drafted.source) !== JSON.stringify(before?.source)) {
    issues.push({
      path: `sources[${index}].source`,
      message: `a draft cannot ${before === undefined ? "give a new source" : "change"} source: it names the plugin that reads every record and the settings it reads them with; edit source in facetdb.config.ts by hand`,
    });
  }
  return issues;
}

/** Whether the file's text reads `process.env.<name>` (or `process.env["<name>"]`). */
function namesVariable(text: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    `process\\.env(?:\\.${escaped}(?![A-Za-z0-9_$])|\\[\\s*["'\`]${escaped}["'\`]\\s*\\])`,
  ).test(text);
}

/**
 * The variable each source reads its connection from, as the file names it. A source written as
 * `env("X")` named it, and the loader marked the name as the file's own (`databaseEnvNamed`): it is
 * kept as it is. One written as `process.env.X` arrived as a string, and the loader recorded the
 * variable by the value it found (DATABASE_URL first), so where two variables hold the same string
 * on this machine it may name another one than the file does, and Apply would write that one: a
 * different database wherever they differ. The file's own name wins; where the file names more than
 * one of them, or none, Apply cannot tell and refuses. The mark decides, never the text: a file
 * holding `env("X")` for one source and `process.env.X` for another would otherwise confirm the
 * guess for the second by the first's name.
 */
function pinVariables(
  config: ProjectConfig,
  text: string,
  env: Readonly<Record<string, string | undefined>>,
):
  | { readonly ok: true; readonly config: ProjectConfig }
  | { readonly ok: false; readonly issues: ConfigIssue[] } {
  const issues: ConfigIssue[] = [];
  const sources = config.sources.map((source, index) => {
    const value = source.database;
    if (source.databaseEnv === undefined || value === undefined || source.databaseEnvNamed) {
      return source;
    }
    const holding = Object.keys(env)
      .filter((name) => env[name] === value)
      .sort();
    if (holding.length <= 1) {
      return source;
    }
    const used = holding.filter((name) => namesVariable(text, name));
    const [only] = used;
    if (used.length === 1 && only !== undefined) {
      return { ...source, databaseEnv: only };
    }
    // Only the names the file's own text holds are said back: which other variables exist where the
    // worker runs, and that they hold this string, is nothing a draft may learn.
    const which = used.length > 1 ? used.join(", ") : "Several variables";
    issues.push({
      path: `sources[${index}].database`,
      message: `${which} hold the same connection string where the worker runs, and Apply cannot tell from facetdb.config.ts which of them "${source.name}" reads, so it would not write the right one; give "${source.name}" a variable whose value no other variable shares, or edit facetdb.config.ts by hand`,
    });
    return source;
  });
  return issues.length > 0 ? { ok: false, issues } : { ok: true, config: { ...config, sources } };
}

/** The project with the draft in place, and the draft source's wording warnings (a project draft has none). */
function judgeDraft(
  file: ProjectConfig,
  draft: ConfigDraft,
  env: Readonly<Record<string, string | undefined>>,
  setup: NewSourceSetup | undefined,
  plugins: DraftPlugins | undefined,
):
  | {
      readonly ok: true;
      readonly config: ProjectConfig;
      readonly warnings: readonly ConfigWarning[];
    }
  | { readonly ok: false; readonly issues: readonly ConfigIssue[] } {
  if ("source" in draft) {
    return judgeDraftSource(file, draft.source, env, setup);
  }
  const judged = judgeDraftProject(file, draft.project, env, plugins);
  return judged.ok ? { ok: true, config: judged.config, warnings: [] } : judged;
}

/** The config file as Apply read it: its path, its text, and the project that text loads to. */
export type CurrentFile = {
  readonly path: string;
  readonly text: string;
  readonly config: ProjectConfig;
};

/** The draft judged within the file: the project as the file loads (variables pinned) and as it would be. */
type Judged =
  | {
      readonly ok: true;
      readonly file: ProjectConfig;
      readonly config: ProjectConfig;
      readonly warnings: readonly ConfigWarning[];
    }
  | { readonly ok: false; readonly issues: readonly ConfigIssue[] };

function judgeWithin(
  current: CurrentFile,
  draft: ConfigDraft,
  env: Readonly<Record<string, string | undefined>>,
  setup: NewSourceSetup | undefined,
  plugins: DraftPlugins | undefined,
): Judged {
  const pinned = pinVariables(current.config, current.text, env);
  if (!pinned.ok) {
    return pinned;
  }
  const file = pinned.config;
  // A project draft (Settings' spending cap, the channels, a plugin's settings) changes no source,
  // so it has no where filter or actions to guard and no wording to warn about; the whole file is
  // still rendered again, so the variables stay pinned above and the unset-variable check below
  // holds for it too.
  const judged = judgeDraft(file, draft, env, setup, plugins);
  if (!judged.ok) {
    return judged;
  }
  // The exporter writes `env("<variable>")` for each table source, the variable a name the schema
  // has judged (`databaseEnv`). One the loader could not record (its value unset where the worker
  // runs) would be written as DATABASE_URL: another connection than the one in force.
  const issues = judged.config.sources.flatMap((source, index): ConfigIssue[] =>
    source.api || source.source !== undefined || source.databaseEnv !== undefined
      ? []
      : [
          {
            path: `sources[${index}].database`,
            message: `the variable "${source.name}" reads its connection string from is not set where the worker runs, so Apply cannot write the source back; set it, restart facetdb worker, then apply again`,
          },
        ],
  );
  if ("source" in draft) {
    issues.push(...operatorOnly(file, judged.config, draft.source.name, setup));
  }
  if (issues.length > 0) {
    return { ok: false, issues };
  }
  return { ok: true, file, config: judged.config, warnings: judged.warnings };
}

function planOf(
  current: CurrentFile,
  after: string,
  judged: Extract<Judged, { readonly ok: true }>,
  written: { readonly whole: boolean; readonly dropsOwnText: boolean },
): ApplyPlan {
  const id = createHash("sha256")
    .update(`${current.path}\u0000${current.text}\u0000${after}`)
    .digest("hex");
  return {
    path: current.path,
    before: current.text,
    after,
    diff: unifiedDiff(current.path, current.text, after),
    changed: after !== current.text,
    id,
    config: judged.config,
    warnings: judged.warnings,
    ...written,
  };
}

/** The whole file as the exporter writes the judged project: what Apply writes when no splice holds. */
function wholePlan(
  current: CurrentFile,
  judged: Extract<Judged, { readonly ok: true }>,
): ApplyPlan {
  const after = configFileSource(judged.config);
  // FacetDB's own lines are the ones the exporter writes for the project as it loads now: any other
  // line in the file (a comment, a helper, a layout of the person's own) is gone once it is rewritten.
  const own = new Set(configFileSource(judged.file).split("\n"));
  return planOf(current, after, judged, {
    whole: true,
    dropsOwnText: current.text.split("\n").some((line) => !own.has(line)),
  });
}

/**
 * Judges `draft` within the project as the file loads now (`current.config`), renders the whole
 * project through the exporter and diffs it against the file's text. `env` is the worker's: a draft
 * may name only the connection variables the file already names (`judgeDraftSource`). `setup` is
 * the studio's setup flow's alone: the operator on this machine adding a new source, which may name
 * its own variable and carry a where filter; a project draft never takes one. `plugins` is the
 * running worker's: a project draft's `alerts` and `plugins` are judged against the plugins it
 * loaded, and refused without them. Every door that writes the file plans with `planApplyInPlace`,
 * which falls back to this whole-file plan.
 */
export function planApply(
  current: CurrentFile,
  draft: ConfigDraft,
  env: Readonly<Record<string, string | undefined>>,
  setup?: NewSourceSetup,
  plugins?: DraftPlugins,
): PlanResult {
  const judged = judgeWithin(current, draft, env, setup, plugins);
  return judged.ok ? { ok: true, plan: wholePlan(current, judged) } : judged;
}

/**
 * Loads a config file's text as if it were the file at its path, without writing over the file
 * (the composition root's `loadConfigText`): what a splice's text is checked with.
 */
export type LoadText = (text: string) => Promise<ProjectConfig>;

/**
 * Plans the draft as `planApply` does, but writes only the blocks it changes (a top-level key, one
 * element of `sources`, one key inside it; the import from "facetdb" when a block calls a name it
 * does not import yet) and keeps every other byte of the file as written. The spliced text is
 * loaded (`loadText`) and must export exactly the judged project; when it does not, when it does
 * not load, or when the scanner cannot place a block, the plan is the whole-file one, as before.
 */
export async function planApplyInPlace(
  current: CurrentFile,
  draft: ConfigDraft,
  env: Readonly<Record<string, string | undefined>>,
  loadText: LoadText,
  setup?: NewSourceSetup,
  plugins?: DraftPlugins,
): Promise<PlanResult> {
  const judged = judgeWithin(current, draft, env, setup, plugins);
  if (!judged.ok) {
    return judged;
  }
  const spliced = await spliceInPlace(current, judged.file, judged.config, loadText);
  return {
    ok: true,
    plan:
      spliced === undefined
        ? wholePlan(current, judged)
        : planOf(current, spliced.after, judged, {
            whole: false,
            dropsOwnText: spliced.dropsOwnText,
          }),
  };
}

/**
 * Whether two projects export the same JSON, key for key and in the same order, and every source
 * reads the same connection string (the one thing the JSON names only by its variable).
 */
function sameProject(a: ProjectConfig, b: ProjectConfig): boolean {
  try {
    return (
      JSON.stringify(toProjectJson(a)) === JSON.stringify(toProjectJson(b)) &&
      a.sources.length === b.sources.length &&
      a.sources.every((source, index) => source.database === b.sources[index]?.database)
    );
  } catch {
    return false;
  }
}

/** The project keys in the order the exporter writes them; a new one goes after the last before it. */
const PROJECT_KEYS = [
  "model",
  "modelUrl",
  "provider",
  "studioUrl",
  "alerts",
  "spendingCap",
  "onCapReached",
  "plugins",
] as const;

/** A source's keys in the order the exporter writes them. */
const SOURCE_KEYS = [
  "name",
  "source",
  "api",
  "database",
  "connector",
  "capture",
  "table",
  "lastChanged",
  "where",
  "read",
  "storage",
  "onChange",
  "onOutage",
  "maxStateTokens",
  "model",
  "questions",
  "thresholds",
  "actions",
] as const;

/**
 * What runs as the operator's own code inside a source (`operatorOnly`): its text is kept as
 * written, helper calls and all, never rewritten. Were the judged project to differ there, nothing
 * is spliced and Apply writes the file whole, as before.
 */
const KEPT_SOURCE_KEYS: ReadonlySet<string> = new Set(["source", "actions"]);

/** The source keys the one-source form (`facetdb({ source: github.issues(…), read, … })`) writes. */
const ONE_SOURCE_KEYS: ReadonlySet<string> = new Set([
  "read",
  "onChange",
  "onOutage",
  "maxStateTokens",
  "questions",
  "thresholds",
]);

/** The order of the source's keys in the one-source form, where they sit beside the project's. */
const ONE_SOURCE_ORDER: readonly string[] = [
  "name",
  "source",
  "read",
  "onChange",
  "onOutage",
  "maxStateTokens",
  "questions",
  "thresholds",
  "actions",
];

/** The edits a splice makes, whether they lose text of the person's own, and the names they call. */
type Splice = { readonly edits: Edit[]; lost: boolean; readonly calls: Set<string> };

const asMap = (blocks: readonly FileBlock[]): Map<string, string> =>
  new Map(blocks.map((block) => [block.key, block.text]));

/** The top-level keys of the list form, and of the one-source form, the exporter knows. */
const LIST_FORM_KEYS: ReadonlySet<string> = new Set([...PROJECT_KEYS, "sources"]);
const ONE_SOURCE_FORM_KEYS: ReadonlySet<string> = new Set([...PROJECT_KEYS, ...ONE_SOURCE_ORDER]);
const SOURCE_KEY_SET: ReadonlySet<string> = new Set(SOURCE_KEYS);

/** What one object's edits may touch, and how. */
type ObjectRules = {
  /** The keys in the order the exporter writes them; a new one goes after the last before it. */
  readonly order: readonly string[];
  readonly editable: (key: string) => boolean;
  /**
   * Every key the DSL reads in this object. One it does not (a `databaseEnv` written by hand, a
   * misspelt key) is text the loader drops: an object holding one is never edited, so no edit
   * leaves a value beside it that reads as live and is not.
   */
  readonly known: ReadonlySet<string>;
  /**
   * Keys that are one value written in two places (a question's own `thresholds` and the
   * source's): when one is written, all are, so the file keeps one place for it.
   */
  readonly together?: readonly string[];
  /** The losing place may hold the value out of the scanner's sight: a change to it is refused. */
  readonly hidden?: boolean;
};

/**
 * The edits that make `object`'s keys write `now` where they wrote `was` (the exporter's text of
 * the file's project and of the judged one): a changed key replaced, a new one placed after the
 * last key before it in `order` (else above the first), a gone one removed. False when a change
 * cannot be placed or is not `editable`, or the object holds a key the DSL does not read.
 */
function objectEdits(
  file: PlacedFile,
  object: PlacedObject,
  was: readonly FileBlock[],
  now: readonly FileBlock[],
  rules: ObjectRules,
  splice: Splice,
): boolean {
  const { order, editable } = rules;
  const before = asMap(was);
  const after = asMap(now);
  const rank = (key: string): number => order.indexOf(key);
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    if (rank(key) === -1) {
      return false;
    }
  }
  const together = rules.together ?? [];
  const changed = new Set(order.filter((key) => before.get(key) !== after.get(key)));
  if (together.some((key) => changed.has(key))) {
    if (rules.hidden === true) {
      return false;
    }
    for (const key of together) {
      changed.add(key);
    }
  }
  if (changed.size === 0) {
    return true;
  }
  if (object.properties.some((property) => !rules.known.has(property.key))) {
    return false;
  }
  for (const key of order) {
    const old = before.get(key);
    const block = after.get(key);
    if (!changed.has(key)) {
      continue;
    }
    if (!editable(key)) {
      return false;
    }
    const property = object.properties.find((candidate) => candidate.key === key);
    if (block === undefined && property === undefined) {
      continue;
    }
    if (block === undefined) {
      const edit = property === undefined ? undefined : removeEntry(property);
      if (property === undefined || edit === undefined) {
        return false;
      }
      splice.edits.push(edit);
      splice.lost ||=
        property.trailingComment ||
        holdsOwnText(file.text.slice(property.start, property.end), old);
      continue;
    }
    for (const name of callsIn(block)) {
      splice.calls.add(name);
    }
    if (property !== undefined) {
      splice.edits.push(replaceEntry(file, property, block));
      // A key the exporter leaves out (a default written anyway) holds nothing to compare with
      // but its comments.
      splice.lost ||= holdsOwnText(
        file.text.slice(property.start, property.end),
        old ?? file.text.slice(property.start, property.end),
      );
      continue;
    }
    const earlier = object.properties.filter(
      (candidate) => rank(candidate.key) !== -1 && rank(candidate.key) < rank(key),
    );
    const below = earlier[earlier.length - 1];
    const first = object.properties[0];
    const edits =
      below !== undefined
        ? insertBelow(file, below, block)
        : first === undefined
          ? undefined
          : [insertAbove(file, first, block)].filter((edit) => edit !== undefined);
    if (edits === undefined || edits.length === 0) {
      return false;
    }
    splice.edits.push(...edits);
  }
  return true;
}

/**
 * A question's own `thresholds` (`noul("…", { thresholds: … })`) is one value with the source's
 * `thresholds` entry, which wins at load. Written apart, the splice would leave the question's a
 * dead number beside the live one, so when a source's questions may hold one, the two keys are
 * written together: the questions without it, the source's `thresholds` with it, one place each.
 */
function thresholdsTogether(
  file: PlacedFile,
  object: PlacedObject,
): Pick<ObjectRules, "together" | "hidden"> {
  const questions = object.properties.find((property) => property.key === "questions");
  const held = questions === undefined ? "none" : questionsHold(file, questions, "thresholds");
  // One hidden behind a variable or a spread cannot be taken out of the questions by rewriting
  // them (the variable's own text would keep it): nothing is spliced there, Apply writes whole.
  return held === "none"
    ? {}
    : { together: ["questions", "thresholds"], hidden: held === "hidden" };
}

/** The edits for the sources: each changed key of a source the file has, each new source appended. */
function sourceEdits(
  file: PlacedFile,
  was: ProjectConfig,
  now: ProjectConfig,
  splice: Splice,
): boolean {
  const changed = now.sources.some(
    (source, index) =>
      was.sources[index] === undefined ||
      sourceElementSource(source) !== sourceElementSource(was.sources[index] as SourceConfig),
  );
  if (!changed && now.sources.length === was.sources.length) {
    return true;
  }
  // The file's sources first, in its order, then any new ones: never one removed or moved.
  if (was.sources.some((source, index) => now.sources[index]?.name !== source.name)) {
    return false;
  }
  const oneSource = file.config.properties.some((property) => property.key === "source");
  if (oneSource) {
    const [before] = was.sources;
    const [after] = now.sources;
    if (before === undefined || after === undefined || now.sources.length !== 1) {
      return false;
    }
    // The one-source form's `model` is the project's: a source's own model has no key there.
    if (before.model !== after.model) {
      return false;
    }
    const sourceOnly = (source: SourceConfig) =>
      sourceBlocks(source).filter((block) => block.key !== "model");
    return objectEdits(
      file,
      file.config,
      sourceOnly(before),
      sourceOnly(after),
      {
        order: ONE_SOURCE_ORDER,
        editable: (key) => ONE_SOURCE_KEYS.has(key),
        known: ONE_SOURCE_FORM_KEYS,
        ...thresholdsTogether(file, file.config),
      },
      splice,
    );
  }
  const placed = file.sources;
  if (placed === undefined || !placed.ok) {
    return false;
  }
  // What the scanner read must be what the file loads to: the same names, in the same order.
  if (
    placed.elements.length !== was.sources.length ||
    placed.elements.some((element, index) => element.name !== was.sources[index]?.name)
  ) {
    return false;
  }
  for (const [index, before] of was.sources.entries()) {
    const after = now.sources[index] as SourceConfig;
    const element = placed.elements[index] as PlacedSource;
    if (
      !objectEdits(
        file,
        element.object,
        sourceBlocks(before),
        sourceBlocks(after),
        {
          order: SOURCE_KEYS,
          editable: (key) => !KEPT_SOURCE_KEYS.has(key),
          known: SOURCE_KEY_SET,
          ...thresholdsTogether(file, element.object),
        },
        splice,
      )
    ) {
      return false;
    }
  }
  const last = placed.elements[placed.elements.length - 1];
  for (const added of now.sources.slice(was.sources.length)) {
    const element = sourceElementSource(added);
    const edits = last === undefined ? undefined : insertBelow(file, last, element);
    if (edits === undefined) {
      return false;
    }
    for (const name of callsIn(element)) {
      splice.calls.add(name);
    }
    splice.edits.push(...edits);
  }
  return true;
}

/**
 * The file's text with only the blocks the judged project changes written, and whether text of the
 * person's own inside them is lost; undefined when the scanner cannot place a block, or the text
 * does not load to exactly `judged`. `file` is the project as the file loads with its variables
 * pinned (what the blocks are compared from); `current.config` is what the file's text loads to.
 */
export async function spliceInPlace(
  current: CurrentFile,
  file: ProjectConfig,
  judged: ProjectConfig,
  loadText: LoadText,
): Promise<{ readonly after: string; readonly dropsOwnText: boolean } | undefined> {
  let spliced: string | undefined;
  let lost = false;
  try {
    const made = spliceText(current.text, file, judged);
    if (made === undefined) {
      return undefined;
    }
    spliced = made.after;
    lost = made.lost;
  } catch {
    // Anything the scanner or the edits throw (a stack too deep for nested literals) is a block
    // that cannot be placed: the whole-file write, never a failed Apply.
    return undefined;
  }
  return checked(current, judged, spliced, lost, loadText);
}

/** The spliced text and whether it loses text of the person's own; undefined when not placed. */
function spliceText(
  text: string,
  file: ProjectConfig,
  judged: ProjectConfig,
): { readonly after: string; readonly lost: boolean } | undefined {
  const placed = placeBlocks(text);
  if (!placed.ok) {
    return undefined;
  }
  const blocks = placed.file;
  const splice: Splice = { edits: [], lost: false, calls: new Set() };
  const oneSource = blocks.config.properties.some((property) => property.key === "source");
  if (
    !objectEdits(
      blocks,
      blocks.config,
      projectBlocks(file),
      projectBlocks(judged),
      {
        order: PROJECT_KEYS,
        editable: () => true,
        known: oneSource ? ONE_SOURCE_FORM_KEYS : LIST_FORM_KEYS,
      },
      splice,
    ) ||
    !sourceEdits(blocks, file, judged, splice)
  ) {
    return undefined;
  }
  // A block that calls a name the file does not import from "facetdb" yet (a first `choice`, an
  // `env` in a plugin's settings) adds it to the one plain import there is.
  const bound = new Set(blocks.imports.flatMap((placedImport) => [...placedImport.bound]));
  const missing = [...splice.calls].filter((name) => IMPORTED_CALLS.has(name) && !bound.has(name));
  if (missing.length > 0) {
    const [only] = blocks.imports;
    if (only === undefined || blocks.imports.length !== 1 || only.addAt === undefined) {
      return undefined;
    }
    splice.edits.push({
      start: only.addAt,
      end: only.addAt,
      text: `, ${missing.sort().join(", ")}`,
    });
  }
  const after = applyEdits(text, splice.edits);
  return after === undefined ? undefined : { after, lost: splice.lost };
}

/** The spliced text, kept only when it loads to exactly the judged project. */
async function checked(
  current: CurrentFile,
  judged: ProjectConfig,
  after: string,
  lost: boolean,
  loadText: LoadText,
): Promise<{ readonly after: string; readonly dropsOwnText: boolean } | undefined> {
  if (after === current.text) {
    // Nothing to write: the file already loads to the judged project, or Apply rewrites it whole.
    return sameProject(current.config, judged) ? { after, dropsOwnText: false } : undefined;
  }
  let loaded: ProjectConfig;
  try {
    loaded = await loadText(after);
  } catch {
    return undefined;
  }
  return sameProject(loaded, judged) ? { after, dropsOwnText: lost } : undefined;
}

/** Why the file is not replaced without `force`, in words with the fix; undefined when git keeps it. */
export function uncommittedWords(state: GitState, path: string): Uncommitted | undefined {
  if (state.kind === "clean") {
    return undefined;
  }
  return { state: state.kind, ...terminalWords(state, path) };
}

/** The terminal's words for a file git keeps no copy of, with the fix (`force` or a commit). */
function terminalWords(
  state: Exclude<GitState, { readonly kind: "clean" }>,
  path: string,
): { readonly message: string; readonly fix: string } {
  const commit = `git add ${path} && git commit`;
  const force = 'apply again with force ("force": true)';
  switch (state.kind) {
    case "modified":
      return {
        message: `${path} has changes git has not committed, and Apply would replace them`,
        fix: `commit them (${commit}), or ${force} to replace them`,
      };
    case "untracked":
      return {
        message: `${path} has never been committed to git, so nothing could bring back what it holds now once Apply replaced it`,
        fix: `commit it first (${commit}), or ${force} to replace it`,
      };
    case "ignored":
      return {
        message: `${path} is ignored by git, so git keeps no copy of it to bring back once Apply replaced it`,
        fix: `${force} to replace it (copy it aside first to keep this version), or stop ignoring it and commit it`,
      };
    case "no-repository":
      return {
        message: `${path} is not in a git repository, so Apply cannot tell whether it holds changes kept nowhere else`,
        fix: `${force} to replace it, or put the project under git (git init, then ${commit}) so Apply can check`,
      };
    case "no-git":
      return {
        message: `git is not installed here, so Apply cannot tell whether ${path} has changes that are not committed`,
        fix: `${force} to replace it, or install git so Apply can check`,
      };
    case "unreadable":
      return {
        message: `git could not say whether ${path} has changes that are not committed (${state.reason})`,
        fix: `run git status in the project to see why, or ${force} to replace it`,
      };
  }
}

export type ApplyResult =
  | { readonly kind: "written" }
  /** The plan changes nothing: nothing was written. */
  | { readonly kind: "unchanged" }
  /** The file is no longer the one the plan was made from: nothing was written. */
  | { readonly kind: "moved" }
  | { readonly kind: "not-a-file" }
  | ({ readonly kind: "uncommitted" } & Uncommitted);

/**
 * Writes the plan's file, aside and renamed into place, unless git shows the file holds changes it
 * could not bring back (anything but a committed, unmodified file) and `force` was not given. The
 * file is read again first: one changed since the plan was made is never replaced.
 */
export async function apply(
  plan: ApplyPlan,
  options: { readonly force: boolean; readonly files: ConfigFiles },
): Promise<ApplyResult> {
  const { files } = options;
  const now = await files.read(plan.path);
  if (now.kind !== "file") {
    return { kind: "not-a-file" };
  }
  if (now.text !== plan.before) {
    return { kind: "moved" };
  }
  if (!plan.changed) {
    return { kind: "unchanged" };
  }
  if (!options.force) {
    const refusal = uncommittedWords(await files.gitState(plan.path), plan.path);
    if (refusal !== undefined) {
      return { kind: "uncommitted", ...refusal };
    }
  }
  await files.replace(plan.path, plan.after);
  return { kind: "written" };
}
