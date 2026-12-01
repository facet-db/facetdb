import type { Question, ThresholdOverride } from "@facetdb/core";
import {
  type ActionCall,
  type AlertsConfig,
  type CaptureMode,
  type ConnectorChoice,
  isEnvReference,
  type JsonValue,
  type OnCapReached,
  type PluginSettings,
  type ProjectConfig,
  type SourceCall,
  type SourceConfig,
  type StorageMode,
} from "./dsl.ts";
import { ConfigError, type ConfigIssue, parseProjectConfig } from "./schema.ts";

/**
 * The project JSON: what the dashboard reads and exports, and what imports back without loss. It
 * differs from the config file in the ways a file can not be shipped around: a connection string is
 * never in it (a source names the environment variable it comes from), and an action is its plugin
 * name and arguments, not a call.
 */

type QuestionJson = Omit<Question, "name">;

export type SourceJson = {
  readonly name: string;
  readonly api: boolean;
  readonly database?: { readonly env: string };
  readonly connector?: ConnectorChoice;
  readonly capture?: CaptureMode;
  readonly lastChanged?: string | false;
  /** A plugin source's plugin, source and settings, a variable as `{ "env": "NAME" }`. */
  readonly source?: SourceCall;
  readonly table?: string;
  readonly where?: string;
  readonly read: readonly string[];
  readonly storage: StorageMode;
  readonly onChange: SourceConfig["onChange"];
  readonly onOutage: SourceConfig["onOutage"];
  readonly maxStateTokens?: number;
  readonly questions: { readonly [name: string]: QuestionJson };
  readonly thresholds: { readonly [question: string]: ThresholdOverride };
  readonly actions: readonly ActionCall[];
  readonly model?: string;
};

export type ProjectJson = {
  readonly model: string;
  readonly modelUrl?: string;
  readonly provider?: string;
  readonly studioUrl?: string;
  readonly alerts?: AlertsConfig;
  readonly spendingCap?: number;
  readonly onCapReached: OnCapReached;
  /** Each plugin's settings as the file writes them, a variable as `{ "env": "NAME" }`, never its value. */
  readonly plugins?: { readonly [name: string]: PluginSettings };
  readonly sources: readonly SourceJson[];
};

function questionJson(question: Question): QuestionJson {
  const { name: _name, ...rest } = question;
  return rest;
}

function sourceJson(source: SourceConfig): SourceJson {
  if (source.database !== undefined && source.databaseEnv === undefined) {
    throw new Error(
      `Source "${source.name}" holds a connection string but not the environment variable it came from, and an export must never carry the string. Load the config with loadConfig, which records the variable.`,
    );
  }
  return {
    name: source.name,
    api: source.api,
    ...(source.databaseEnv === undefined ? {} : { database: { env: source.databaseEnv } }),
    ...(source.connector === undefined ? {} : { connector: source.connector }),
    ...(source.capture === undefined ? {} : { capture: source.capture }),
    ...(source.lastChanged === undefined ? {} : { lastChanged: source.lastChanged }),
    ...(source.source === undefined ? {} : { source: source.source }),
    ...(source.table === undefined ? {} : { table: source.table }),
    ...(source.where === undefined ? {} : { where: source.where }),
    read: source.read,
    storage: source.storage,
    onChange: source.onChange,
    onOutage: source.onOutage,
    ...(source.maxStateTokens === undefined ? {} : { maxStateTokens: source.maxStateTokens }),
    questions: Object.fromEntries(
      source.questions.map((question) => [question.name, questionJson(question)]),
    ),
    thresholds: source.thresholds,
    actions: source.actions,
    ...(source.model === undefined ? {} : { model: source.model }),
  };
}

export function toProjectJson(config: ProjectConfig): ProjectJson {
  return {
    model: config.model,
    ...(config.modelUrl === undefined ? {} : { modelUrl: config.modelUrl }),
    ...(config.provider === undefined ? {} : { provider: config.provider }),
    ...(config.studioUrl === undefined ? {} : { studioUrl: config.studioUrl }),
    ...(config.alerts === undefined ? {} : { alerts: alertsJson(config.alerts) }),
    ...(config.spendingCap === undefined ? {} : { spendingCap: config.spendingCap }),
    onCapReached: config.onCapReached,
    ...(config.plugins === undefined ? {} : { plugins: config.plugins }),
    sources: config.sources.map(sourceJson),
  };
}

/**
 * `alerts` as the export writes it, each channel in the form the file used (an address stays an
 * address), each key named here: nothing the config carries beside them is written.
 */
function alertsJson(alerts: AlertsConfig): AlertsConfig {
  return {
    channels: alerts.channels.map((channel) =>
      typeof channel === "string"
        ? channel
        : {
            to: channel.to,
            ...(channel.sends === undefined ? {} : { sends: channel.sends }),
            ...(channel.quiet === undefined
              ? {}
              : {
                  quiet: {
                    from: channel.quiet.from,
                    to: channel.quiet.to,
                    ...(channel.quiet.zone === undefined ? {} : { zone: channel.quiet.zone }),
                  },
                }),
          },
    ),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Turns the JSON's shape back into the config's, leaving every judgement to the schema. */
function sourceInput(
  raw: unknown,
  index: number,
  env: Readonly<Record<string, string | undefined>>,
  issues: ConfigIssue[],
): unknown {
  if (!isRecord(raw)) {
    return raw;
  }
  const { database, questions, ...rest } = raw;
  const converted: Record<string, unknown> = { ...rest };
  if (database !== undefined) {
    const variable = isRecord(database) ? database["env"] : undefined;
    if (typeof variable === "string" && Object.keys(database as object).length === 1) {
      converted["databaseEnv"] = variable;
      const value = env[variable];
      if (value !== undefined && value !== "") {
        converted["database"] = value;
      }
    } else {
      issues.push({
        path: `sources[${index}].database`,
        message:
          'a connection string never goes in the project JSON; write { "env": "DATABASE_URL" } and set the variable',
      });
    }
  }
  if (isRecord(questions)) {
    converted["questions"] = Object.entries(questions).map(([name, question]) =>
      isRecord(question) ? { ...question, name } : question,
    );
  } else {
    issues.push({
      path: `sources[${index}].questions`,
      message: "questions is an object of question name to question; add at least one question",
    });
  }
  return converted;
}

/**
 * Reads a project JSON into a project config, or throws a ConfigError naming every problem with its
 * path. A source's connection string is looked up in `env` by the variable the JSON names; a variable
 * that is not set leaves the source without a connection until one is.
 */
export function fromProjectJson(
  json: unknown,
  env: Readonly<Record<string, string | undefined>> = {},
): ProjectConfig {
  const issues: ConfigIssue[] = [];
  let input = json;
  const listed = isRecord(json) ? json["sources"] : undefined;
  if (isRecord(json) && Array.isArray(listed)) {
    input = {
      ...json,
      sources: listed.map((source, index) => sourceInput(source, index, env, issues)),
    };
  }
  const parsed = parseProjectConfig(input);
  if (issues.length > 0 || !parsed.ok) {
    throw new ConfigError([...issues, ...(parsed.ok ? [] : parsed.issues)], "The project JSON");
  }
  return parsed.config;
}

const text = (value: unknown): string => JSON.stringify(value);

function indent(block: string, spaces: number): string {
  const pad = " ".repeat(spaces);
  return block
    .split("\n")
    .map((line, i) => (i === 0 || line === "" ? line : pad + line))
    .join("\n");
}

function options(parts: readonly (string | undefined)[]): string {
  const present = parts.filter((part): part is string => part !== undefined);
  return present.length === 0 ? "" : `, { ${present.join(", ")} }`;
}

function questionSource(question: Question): string {
  const stakes = question.stakes === "low" ? undefined : `stakes: ${text(question.stakes)}`;
  if (question.type === "noul") {
    const criteria =
      question.criteria === undefined ? undefined : `criteria: ${text(question.criteria)}`;
    return `noul(${text(question.instructions)}${options([stakes, criteria])})`;
  }
  if (question.type === "choice") {
    const probabilities = question.storeProbabilities ? "storeProbabilities: true" : undefined;
    const listed = question.options.some((option) => /^\d+$/.test(option.name));
    const body = listed
      ? text(question.options)
      : `{ ${question.options.map((option) => `${text(option.name)}: ${text(option.description)}`).join(", ")} }`;
    return `choice(${text(question.instructions)}, ${body}${options([stakes, probabilities])})`;
  }
  const levels = question.levels.some((level) => level.description !== undefined)
    ? text(question.levels)
    : `[${question.levels.map((level) => text(level.name)).join(", ")}]`;
  return `score(${text(question.instructions)}, ${levels}${options([stakes])})`;
}

/**
 * One key of an object in the config file as the exporter writes it: the key, and its whole text
 * (`spendingCap: 1000000`), a line after the first indented from the key's own column, never the
 * comma after it. Apply writes one such block in place of the file's own.
 */
export type FileBlock = { readonly key: string; readonly text: string };

const block = (key: string, value: string): FileBlock => ({ key, text: `${key}: ${value}` });

/** The keys of one source as the config file writes them, in the file's order. */
export function sourceBlocks(source: SourceConfig): readonly FileBlock[] {
  const fields: FileBlock[] = [block("name", text(source.name))];
  if (source.source !== undefined) {
    // A plugin source: its call as written, each variable `env("NAME")`, no table.
    const { plugin, source: entry, settings } = source.source;
    fields.push(
      block("source", `sourceCall(${text(plugin)}, ${text(entry)}, ${settingSource(settings)})`),
    );
  } else if (source.api) {
    fields.push(block("api", "true"));
  } else {
    fields.push(block("database", `env(${text(source.databaseEnv ?? "DATABASE_URL")})`));
    if (source.connector !== undefined) fields.push(block("connector", text(source.connector)));
    if (source.capture !== undefined) fields.push(block("capture", text(source.capture)));
    fields.push(block("table", text(source.table)));
    if (source.lastChanged !== undefined) {
      fields.push(block("lastChanged", text(source.lastChanged)));
    }
  }
  if (source.where !== undefined) fields.push(block("where", text(source.where)));
  fields.push(block("read", text(source.read)));
  if (source.storage !== "inline") fields.push(block("storage", text(source.storage)));
  if (source.onChange !== "reset") fields.push(block("onChange", text(source.onChange)));
  if (source.onOutage !== "hold") fields.push(block("onOutage", text(source.onOutage)));
  if (source.maxStateTokens !== undefined) {
    fields.push(block("maxStateTokens", `${source.maxStateTokens}`));
  }
  if (source.model !== undefined) fields.push(block("model", text(source.model)));
  const questions = source.questions
    .map((question) => `${text(question.name)}: ${questionSource(question)},`)
    .join("\n");
  fields.push(block("questions", `{\n${indent(questions, 2).replace(/^/, "  ")}\n}`));
  if (Object.keys(source.thresholds).length > 0) {
    fields.push(block("thresholds", text(source.thresholds)));
  }
  if (source.actions.length > 0) {
    const calls = source.actions.map(
      (action) =>
        `actionCall(${text(action.plugin)}, ${text(action.action)}, ${text(action.config)}),`,
    );
    fields.push(block("actions", `[\n${indent(calls.join("\n"), 2).replace(/^/, "  ")}\n]`));
  }
  return fields;
}

/** One element of `sources` as the config file writes it, from `{` to `}`. */
export function sourceElementSource(source: SourceConfig): string {
  const fields = sourceBlocks(source);
  return `{\n${fields.map((field) => `  ${indent(field.text, 2)},`).join("\n")}\n}`;
}

/** A plugin setting as the file writes it: `env("NAME")` for a variable, JSON for the rest. */
function settingSource(value: JsonValue): string {
  if (isEnvReference(value)) {
    return `env(${text(value.env)})`;
  }
  if (Array.isArray(value)) {
    return `[${(value as readonly JsonValue[]).map(settingSource).join(", ")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const fields = Object.entries(value as { readonly [key: string]: JsonValue });
    return fields.length === 0
      ? "{}"
      : `{ ${fields.map(([key, item]) => `${text(key)}: ${settingSource(item)}`).join(", ")} }`;
  }
  return text(value);
}

/** Whether a setting names a variable anywhere inside it, so the file imports `env`. */
function readsVariable(value: JsonValue): boolean {
  if (isEnvReference(value)) {
    return true;
  }
  if (typeof value === "object" && value !== null) {
    return Object.values(value).some(readsVariable);
  }
  return false;
}

/** The `plugins` key: one line per plugin, in the file's order. */
function pluginsSource(plugins: { readonly [name: string]: PluginSettings }): string {
  const lines = Object.entries(plugins).map(
    ([name, settings]) => `  ${text(name)}: ${settingSource(settings)},`,
  );
  return lines.length === 0 ? "{}" : `{\n${lines.join("\n")}\n}`;
}

/** The project's own keys (every one but `sources`) as the config file writes them, in its order. */
export function projectBlocks(config: ProjectConfig): readonly FileBlock[] {
  const head: FileBlock[] = [block("model", text(config.model))];
  if (config.modelUrl !== undefined) head.push(block("modelUrl", text(config.modelUrl)));
  if (config.provider !== undefined) head.push(block("provider", text(config.provider)));
  if (config.studioUrl !== undefined) head.push(block("studioUrl", text(config.studioUrl)));
  if (config.alerts !== undefined) head.push(block("alerts", text(alertsJson(config.alerts))));
  if (config.spendingCap !== undefined) head.push(block("spendingCap", `${config.spendingCap}`));
  if (config.onCapReached !== "pause") {
    head.push(block("onCapReached", text(config.onCapReached)));
  }
  if (config.plugins !== undefined) head.push(block("plugins", pluginsSource(config.plugins)));
  return head;
}

/**
 * The names a block's text calls that the file imports from "facetdb" (`env`, `noul`, …), so a
 * block written into a file that does not import one yet can add it.
 */
export const IMPORTED_CALLS: ReadonlySet<string> = new Set([
  "actionCall",
  "choice",
  "env",
  "noul",
  "score",
  "sourceCall",
]);

/**
 * Writes the config file that loads to this project: what "export as a config file" hands a
 * developer. Actions come out as `actionCall("<plugin>", "<action>", {...})`, which needs no plugin
 * package to be installed to load; a plugin's settings come out as written, each variable as
 * `env("NAME")`.
 */
export function configFileSource(config: ProjectConfig): string {
  const used = new Set<string>(["facetdb"]);
  if (config.plugins !== undefined && Object.values(config.plugins).some(readsVariable)) {
    used.add("env");
  }
  for (const source of config.sources) {
    if (source.source !== undefined) {
      // A plugin source is its call; its settings import `env` only when they name a variable.
      used.add("sourceCall");
      if (readsVariable(source.source.settings)) used.add("env");
    } else if (!source.api) {
      // A table source names its variable with `env(...)`; the name, never the string, is in the file.
      used.add("env");
    }
    if (source.actions.length > 0) used.add("actionCall");
    for (const question of source.questions) used.add(question.type);
  }
  const head = projectBlocks(config).map((field) => field.text);
  const sources = config.sources.map((source) => `${indent(sourceElementSource(source), 2)},`);
  head.push(`sources: [\n${sources.map((source) => `  ${source}`).join("\n")}\n]`);
  return [
    `import { ${[...used].sort().join(", ")} } from "facetdb";`,
    "",
    "export default facetdb({",
    ...head.map((field) => `  ${indent(field, 2)},`),
    "});",
    "",
  ].join("\n");
}
