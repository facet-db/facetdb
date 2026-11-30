import { PRESET_KEYS } from "@facetdb/model";
import { hideSecrets, type SecretPart, secretParts, secretValueParts } from "@facetdb/server";
import { type ProjectConfig, pluginVariables } from "../config/index.ts";
import { type PluginHost, type PluginWordsHide, wordedByAdapter } from "../plugin/index.ts";
import { presetKeyOf } from "./commands/model-provider.ts";
import { CliError } from "./program.ts";
import { STORE_SECRET_VARIABLE, STORE_VARIABLE } from "./store-door.ts";

/**
 * The one hide of the worker's words. A driver's or a plugin's message can quote a connection
 * string, its password, its user and host, or a secret variable's value; every such word the worker
 * prints, logs, raises in an alert or serves the studio passes through the hide `createHide` builds
 * over `secretsOf`, and each secret becomes `[hidden]` with the rest of the sentence intact. The
 * host (with its port, when written `host:port`) and the user hide as whole words, as `secretParts`
 * hides them; a database's name and a driver's error code stay readable. Only an error's own
 * message is ever worded: its `cause` chain and an `AggregateError`'s errors never reach a reader.
 */

/** Words with every secret in force hidden. */
export type Hide = (text: string) => string;

/**
 * A part to hide, as `secretsOf` gives it: `netted: false` on a value only perhaps secret (a plugin
 * setting with no host to say which, a credential-named variable with no config), which outside
 * words hide and `hideAnywhere` leaves in FacetDB's own sentences.
 */
export type HiddenPart = SecretPart & { readonly netted?: false };

/**
 * An error's words for a reader. A `CliError` is FacetDB's own sentence and fix, which never quote
 * a secret (the outside words one carries are hidden when it is built), so it stays whole: a short
 * secret that is an ordinary word (`facetdb`, `postgres`) never eats "facetdb doctor". So does a
 * plugin source's failure its adapter worded (`wordedByAdapter`): FacetDB's sentence, the plugin's
 * words in it hidden when it was worded. Any other error's message is a driver's, an engine's, a
 * plugin's, the system's or the model provider's, and goes through `hide`. Only the message is
 * read: a `cause` or an `AggregateError`'s errors never reach a reader.
 */
export function outsideWords(error: unknown, hide: Hide): string {
  if (error instanceof CliError || wordedByAdapter(error)) {
    return (error as Error).message;
  }
  return hide(error instanceof Error ? error.message : String(error));
}

/** The model's key when the config names no preset: the built-in TypeSafe provider's. */
const MODEL_KEY_VARIABLE = "TYPESAFE_API_KEY";

/** A project's API key (`facetdb keys add`), which the SDK reads (sdk/client.ts). */
const API_KEY_VARIABLE = "FACETDB_API_KEY";

/** A variable's name that reads as a credential's, by the words a connection string's are judged by. */
const CREDENTIAL_NAME = /pass|secret|token|key|auth|credential|_url$/i;

/**
 * What must never be shown back, for one config: the parts of the store's connection string and of
 * every source's (written in the file, or in the variable its `env("…")` names), and the value of
 * every variable FacetDB or the config makes a secret: the store's own `FACETDB_SECRET`, the model
 * keys (TypeSafe's and every built-in preset's, whichever the config names), a project's
 * `FACETDB_API_KEY`, and each hosted plugin's secret settings (the built-in webhook's signing
 * secret among them). With no config (one that did not load) the environment's alone, each variable
 * whose name reads as a credential's among them; with no plugin host (one that failed to load its
 * plugins) every variable the config's plugin settings name, since which of them a plugin keeps
 * secret is unknown; those guesses hide only as words of their own. A SQLite source's plain file
 * path is no secret (`secretParts`, `plainPath`).
 */
export function secretsOf(from: {
  readonly config: ProjectConfig | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly plugins: Pick<PluginHost, "all"> | undefined;
}): readonly HiddenPart[] {
  const { config, env, plugins } = from;
  const sources = config?.sources ?? [];
  const strings = [
    env[STORE_VARIABLE],
    ...sources.map((source) => source.database),
    ...sources.map((source) =>
      source.databaseEnv === undefined ? undefined : env[source.databaseEnv],
    ),
  ];
  const pluginSecrets =
    plugins === undefined
      ? []
      : plugins
          .all()
          .flatMap((hosted) => hosted.variables.filter((named) => named.secret))
          .map((named) => named.variable);
  const variables = [
    STORE_SECRET_VARIABLE,
    MODEL_KEY_VARIABLE,
    API_KEY_VARIABLE,
    ...Object.values(PRESET_KEYS).map((preset) => preset.variable),
    config === undefined ? undefined : presetKeyOf(config)?.variable,
    ...pluginSecrets,
  ];
  // Variables that may hold a secret, unknown which: with no plugin host, every one the plugin
  // settings name (a repository or a channel among them); with no config, each whose name reads as
  // a credential's. Hidden in outside words as any secret is (one of 8 characters or more inside a
  // word too), but never by `hideAnywhere`'s net over FacetDB's own sentences.
  const unsure = [
    ...(plugins === undefined && config !== undefined
      ? pluginVariables(config).map((named) => named.variable)
      : []),
    ...(config === undefined ? Object.keys(env).filter((name) => CREDENTIAL_NAME.test(name)) : []),
  ];
  const valueParts = (variable: string | undefined) => {
    const value = variable === undefined ? undefined : env[variable];
    return value === undefined || value === "" ? [] : secretValueParts(value);
  };
  return [
    ...strings.flatMap((url) => (url === undefined || url === "" ? [] : secretParts(url))),
    ...variables.flatMap(valueParts),
    ...unsure.flatMap(valueParts).map((part): HiddenPart => ({ ...part, netted: false })),
  ];
}

/**
 * The worker's hide over every config it loads: `loaded` takes the start's and each reload's as it
 * loads, and again once a reload puts its plugin settings in force, and the hide covers the secrets
 * of every one, never dropped. A source new in the file is hidden before it is in force, and one a
 * reload removed is still hidden in the words its closing loop leaves.
 */
export function hideOverLoads(from: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly plugins: Pick<PluginHost, "all">;
}): {
  readonly hide: Hide;
  /** What `hide` hides, asked afresh: for `pluginHide`. */
  readonly parts: () => readonly SecretPart[];
  readonly loaded: (config: ProjectConfig) => ProjectConfig;
} {
  // Keyed by the parts themselves, so a reload that changes nothing secret adds nothing.
  const seen = new Map<string, readonly SecretPart[]>();
  const everyLoad = () => [...seen.values()].flat();
  return {
    hide: createHide(everyLoad),
    parts: everyLoad,
    loaded: (config) => {
      const parts = secretsOf({ config, env: from.env, plugins: from.plugins });
      seen.set(JSON.stringify(parts), parts);
      return config;
    },
  };
}

/**
 * The hide of a plugin's own words, one hide over `parts` (the process's, as `hideOverLoads` or
 * `secretsOf` gives them: every connection string and secret variable in force) and the values of
 * `secrets`, the secrets the plugin host resolved for that plugin, as its context hands them to the
 * plugin. Nothing else of the environment is read for them. Its `reach` bounds the longest form any
 * of them takes (`FORM_GROWTH` per code unit, and room for an encoding's neighbours at its two
 * ends), for the adapter's cut before it hides (`boundedWords`).
 */
export function pluginHide(parts: () => readonly SecretPart[]): PluginWordsHide {
  const all = (secrets: Readonly<Record<string, string>>) => [
    ...parts(),
    ...Object.values(secrets).flatMap((value) => (value === "" ? [] : secretValueParts(value))),
  ];
  return {
    hide: (text, secrets) => createHide(() => all(secrets))(text),
    reach: (secrets) =>
      all(secrets).reduce((longest, part) => Math.max(longest, part.text.length), 0) * FORM_GROWTH +
      FORM_GROWTH,
  };
}

/**
 * The most code units a form of a secret takes for each of its own: a character of three UTF-8
 * bytes URL-encoded twice is 15 (`%25E2%2580%2599`), more than its `\u` JSON escape (6) or its
 * base64 (4); 16 leaves room.
 */
const FORM_GROWTH = 16;

/**
 * The hide over `parts`, which it asks at every call, so a secret a reload brought in force is
 * hidden from its first word. A part answered by several sources hides as the widest asks (inside
 * a word, when any one says so); the longest goes first, so a part inside another goes with it.
 */
export function createHide(parts: () => readonly SecretPart[]): Hide {
  return (text) => hideParts(text, parts());
}

/**
 * The hide of the parts that can never be an ordinary word, over a whole surface, FacetDB's own
 * sentences included (`facetdb doctor`'s report): each part hidden wherever it stands (a whole
 * connection string, a password or a key of 8 characters or more), never a user, a host or a short
 * secret, which hide only in outside words (`outsideWords`), so `facetdb doctor`,
 * `facetdb.config.ts` and `logged in as facetdb_worker` stay whole. A net under the outside words'
 * hide: a secret an engine's or a check's own sentence came to hold is still hidden.
 */
export function hideAnywhere(parts: () => readonly HiddenPart[]): Hide {
  return (text) =>
    hideParts(
      text,
      parts().filter((part) => !part.bounded && part.netted !== false),
    );
}

function hideParts(text: string, parts: readonly SecretPart[]): string {
  const anywhere = new Map<string, boolean>();
  for (const part of parts) {
    anywhere.set(part.text, anywhere.get(part.text) === true || !part.bounded);
  }
  const ordered = [...anywhere]
    .map(([partText, wide]) => ({ text: partText, bounded: !wide }))
    .sort((a, b) => b.text.length - a.text.length);
  return hideSecrets(text, ordered);
}
