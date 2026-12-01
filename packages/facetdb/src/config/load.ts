import { createHash } from "node:crypto";
import { readFile, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { QuestionSet } from "@facetdb/core";
import { isEnvReference, type ProjectConfig } from "./dsl.ts";
import {
  ConfigError,
  type ConfigIssue,
  connectionIssues,
  duplicateTableIssues,
  parseProjectConfig,
} from "./schema.ts";
import { type ConfigWarning, formatWarnings, wordingWarnings } from "./warnings.ts";

/**
 * The loader: imports `facetdb.config.ts` through Node's type stripping, so there is no build step,
 * and judges what it exports with the schema. Evaluating a config runs the user's code, so the file
 * must live inside the project directory and is checked on its real path (a symlink or a `..` that
 * leads out is refused before anything is imported).
 */

export type LoadOptions = {
  /** The project directory; the config must be inside it. */
  readonly projectDir: string;
  /** The environment the config's `process.env` expressions were read from. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Where the wording warnings are printed, once per load: the process's stderr in a command. */
  readonly stderr: { write(text: string): unknown };
  /** `--quiet`: the warnings are still returned, never printed. */
  readonly quiet?: boolean;
  /**
   * The estimated state size in tokens of a typical record, per source name, for commands that have
   * looked at rows. A source without an entry has nothing measured and gets no size warning.
   */
  readonly stateEstimates?: Readonly<Record<string, number>>;
};

export type LoadedConfig = {
  readonly config: ProjectConfig;
  /** What the model tends to get wrong in the wording; a warning never refuses the config. */
  readonly warnings: readonly ConfigWarning[];
};

function warningsOf(config: ProjectConfig, options: LoadOptions): ConfigWarning[] {
  return config.sources.flatMap((source) => {
    const set: QuestionSet = {
      questions: source.questions,
      read: source.read,
      model: source.model ?? config.model,
      thresholds: source.thresholds,
      ...(source.where === undefined ? {} : { where: source.where }),
    };
    return wordingWarnings(set, options.stateEstimates?.[source.name] ?? 0).map((warning) => ({
      ...warning,
      source: source.name,
    }));
  });
}

function isInside(directory: string, file: string): boolean {
  const path = relative(directory, file);
  return path !== "" && !path.startsWith("..") && !isAbsolute(path);
}

async function realPathOf(path: string, what: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    throw new ConfigError([
      {
        path: "",
        message: `${what} ${path} does not exist; create it with facetdb init, or pass the path of your config file`,
      },
    ]);
  }
}

/** The environment variable a connection string was read from: DATABASE_URL first, then by name. */
function variableHolding(
  value: string,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const names = Object.keys(env)
    .filter((name) => env[name] === value)
    .sort((a, b) => (a === "DATABASE_URL" ? -1 : b === "DATABASE_URL" ? 1 : a.localeCompare(b)));
  return names[0];
}

/**
 * Records, for each source, the variable its connection string came from. A source written as
 * `env("X")` names it, and the string is read from `env` here, so the name is the file's own
 * (`databaseEnvNamed`, which Apply trusts). One written as `process.env.X` arrives as the string
 * alone, and the variable is found by its value: DATABASE_URL first, then by name, a guess where two
 * variables hold the same string. A string that no variable holds was typed into the file, and a
 * secret never lives there.
 */
function recordVariables(
  config: ProjectConfig,
  env: LoadOptions["env"],
): { config: ProjectConfig; issues: ConfigIssue[] } {
  const issues: ConfigIssue[] = [];
  const sources = config.sources.map((source, index) => {
    const path = `sources[${index}].database`;
    if (source.databaseEnv !== undefined) {
      const name = source.databaseEnv;
      const value = env[name];
      // A string beside the name that is not the variable's value was typed into the file: the
      // name alone would export, but the worker would reach the string, so the pair is refused.
      if (source.database !== undefined && source.database !== value) {
        issues.push({
          path,
          message: `this connection string is written in the config file beside env("${name}"), and secrets never live there; write database: env("${name}") alone and set ${name} to the connection string`,
        });
        return source;
      }
      if (value === undefined || value === "") {
        issues.push({
          path,
          message: `${name} is not set; set it to the source's connection string`,
        });
        return source;
      }
      return { ...source, database: value, databaseEnvNamed: true as const };
    }
    if (source.database === undefined) {
      return source;
    }
    const variable = variableHolding(source.database, env);
    if (variable === undefined) {
      issues.push({
        path,
        message:
          'this connection string is written in the config file, and secrets never live there; name the variable to read it from: database: env("DATABASE_URL")',
      });
      return source;
    }
    return { ...source, databaseEnv: variable };
  });
  // Two variables may hold one connection string: now that every value is read, one table under
  // two names is checked again by the value, where the schema could only go by the name.
  if (issues.length === 0) {
    issues.push(...duplicateTableIssues(sources));
  }
  // A source written env("X") reached the schema without its connection string: what only the
  // string decides (capture, lastChanged) is judged now that it is read.
  issues.push(...connectionIssues(sources));
  return { config: { ...config, sources }, issues };
}

/** One variable a plugin's settings read: the plugin's key in `plugins`, where it is written, its name. */
export type PluginVariable = {
  readonly plugin: string;
  /** The keys and positions inside the plugin's settings: `["token"]`, `["hooks", 0, "secret"]`. */
  readonly path: readonly (string | number)[];
  readonly variable: string;
};

function variablesIn(
  plugin: string,
  value: unknown,
  path: readonly (string | number)[],
): PluginVariable[] {
  if (isEnvReference(value)) {
    return [{ plugin, path, variable: value.env }];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => variablesIn(plugin, item, [...path, index]));
  }
  if (typeof value === "object" && value !== null) {
    return Object.entries(value).flatMap(([key, item]) =>
      variablesIn(plugin, item, [...path, key]),
    );
  }
  return [];
}

/**
 * Which variables the plugin settings read, as `databaseEnv` records a source's: every
 * `env("NAME")` in each plugin's settings, by the plugin and the path it is written at, in the
 * file's order. Only the names: the plugin host reads the values where the worker runs and refuses
 * one that is not set, so a command that runs no plugin (preview, migrate) needs no plugin's token,
 * and the loader never holds a plugin's secret.
 */
export function pluginVariables(config: ProjectConfig): readonly PluginVariable[] {
  return Object.entries(config.plugins ?? {}).flatMap(([plugin, settings]) =>
    settingsVariables(plugin, settings),
  );
}

/**
 * Every `env("NAME")` inside one plugin's settings as written, judged or not (a project draft's,
 * before the schema reads it): by the plugin's key and the path inside its settings.
 */
export function settingsVariables(plugin: string, settings: unknown): readonly PluginVariable[] {
  return variablesIn(plugin, settings, []);
}

export async function loadConfig(path: string, options: LoadOptions): Promise<LoadedConfig> {
  const projectDir = await realPathOf(resolve(options.projectDir), "The project directory");
  const file = await realPathOf(resolve(projectDir, path), "The config file");
  if (!isInside(projectDir, file)) {
    throw new ConfigError([
      {
        path: "",
        message: `${path} is outside the project directory ${projectDir}; FacetDB only runs a config that lives in the project, so move it there or run facetdb from the directory that holds it`,
      },
    ]);
  }
  // A digest of the text in the URL makes an edited file load afresh in a long-running process (the
  // worker's reload after Apply), even when two writes share a modification time, as they can
  // within a coarse filesystem's tick; an unchanged text reuses the module already loaded. In a
  // project whose package.json has no "type", Node warns here that it reparsed the file as an ES
  // module (MODULE_TYPELESS_PACKAGE_JSON); the composition root drops that one warning
  // (cli/warnings.ts), so no command's output starts with it.
  const digest = createHash("sha256")
    .update(await readFile(file))
    .digest("hex")
    .slice(0, 16);
  const loaded: unknown = await import(
    /* @vite-ignore */ `${pathToFileURL(file).href}?v=${digest}`
  );
  const exported = (loaded as { default?: unknown }).default;
  if (exported === undefined) {
    throw new ConfigError([
      {
        path: "",
        message: `${path} exports nothing; end it with export default facetdb({ ... })`,
      },
    ]);
  }
  const parsed = parseProjectConfig(exported);
  if (!parsed.ok) {
    throw new ConfigError(parsed.issues, path);
  }
  const { config, issues } = recordVariables(parsed.config, options.env);
  if (issues.length > 0) {
    throw new ConfigError(issues, path);
  }
  const warnings = warningsOf(config, options);
  if (warnings.length > 0 && options.quiet !== true) {
    options.stderr.write(formatWarnings(warnings));
  }
  return { config, warnings };
}

/**
 * Loads `text` as if it were the config file at `path`, without writing over the file (Apply checks
 * the text it would write before it writes it). The text goes to a hidden file beside the config,
 * so its relative imports and "facetdb" resolve as the config's do, named by its digest and created
 * exclusively (never through a link planted at that name), and is removed once loaded or refused,
 * whatever happens. A same text loads again from Node's module cache. A directory that refuses the
 * file is this call's error: the caller then does not trust the text.
 */
export async function loadConfigText(
  path: string,
  text: string,
  options: LoadOptions,
): Promise<LoadedConfig> {
  const projectDir = await realPathOf(resolve(options.projectDir), "The project directory");
  const file = resolve(projectDir, path);
  const extension = extname(file);
  const digest = createHash("sha256").update(text).digest("hex").slice(0, 16);
  const checked = join(
    dirname(file),
    `.${basename(file, extension)}.${digest}.apply-check${extension}`,
  );
  try {
    try {
      await writeFile(checked, text, { flag: "wx" });
    } catch (error) {
      // One left by a run that was killed between writing and removing it: the same text, by its
      // name, so it goes and is written afresh.
      if ((error as { readonly code?: unknown }).code !== "EEXIST") {
        throw error;
      }
      await rm(checked, { force: true });
      await writeFile(checked, text, { flag: "wx" });
    }
    return await loadConfig(relative(projectDir, checked), { ...options, quiet: true });
  } finally {
    await rm(checked, { force: true });
  }
}
