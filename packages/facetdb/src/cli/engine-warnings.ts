import type { EngineVoice } from "@facetdb/core";
import type { ProjectConfig } from "../config/index.ts";
import { createHide, type Hide, secretsOf } from "./secret-words.ts";

/**
 * An engine's words as lines of the command that opened it. No engine writes to the process's
 * stderr: every caller of `open` and `keyTextOf` hands it an `EngineVoice` for the source it opens,
 * made here, and the engine's warning (the polling engine's hourly scan, a lost change feed's pass,
 * a lock SQLite could not renew) becomes a line of that command's output: `warning: listings: …` in
 * words, a `{"event":"warning","source":"listings","message":"…"}` line in the worker's `--json`
 * log. The engine's words are kept as they are, but for three things done to every one: its secrets
 * hidden by the command's hide (an engine quotes its driver), its control, format and line
 * separator characters each run made one space (a line break or a terminal escape cannot forge a
 * line), and the source named once at its head.
 */

/** What an engine said, as the command's log takes it. */
export type EngineLine = {
  readonly kind: "warning" | "note";
  /** The source whose connector (or key type) said it. */
  readonly source: string;
  /** The engine's words on one line, its secrets hidden. */
  readonly message: string;
};

/** A run of control, format, line or paragraph separator characters (newlines, ANSI escapes). */
const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu;

/** An engine's words on one line, through `hide`. */
export function engineMessage(message: string, hide: Hide): string {
  return hide(message).replace(UNPRINTABLE, " ").trim();
}

/**
 * The line in words: `warning: <source>: <message>` for a warning, `<source>: <message>` for a
 * note. An engine that names the source at its head already (MongoDB's, SQL Server's) is not
 * named twice.
 */
export function engineLineText(line: EngineLine): string {
  const named = line.message.startsWith(`${line.source}: `)
    ? line.message
    : `${line.source}: ${line.message}`;
  return line.kind === "warning" ? `warning: ${named}` : named;
}

/** The line as one JSON line of the worker's `--json` log: its event, source and message. */
export function engineLineJson(line: EngineLine): string {
  return JSON.stringify({ event: line.kind, source: line.source, message: line.message });
}

/**
 * The voice a command hands an engine for `source`: each warning and note made an `EngineLine`
 * and handed to `say`. It never throws back into the engine, which may speak from a timer or from
 * its `close`, after the command has finished with its output: a line that cannot be written then
 * has nowhere left to go.
 */
export function engineVoice(
  say: (line: EngineLine) => void,
  source: string,
  hide: Hide,
): EngineVoice {
  const speak = (kind: EngineLine["kind"]) => (message: string) => {
    try {
      say({ kind, source, message: engineMessage(message, hide) });
    } catch {
      // Nowhere left to say it: the engine goes on.
    }
  };
  return { warn: speak("warning"), note: speak("note") };
}

/**
 * The voice of a command other than the worker (`backfill`, `explain`, `preview`, `review`, `test`)
 * for `source`: a line of its own printer (stdout, or stderr under `--json`, so its JSON result
 * stays the one thing on stdout), through the hide of every secret its config and environment hold
 * (`secretsOf`).
 */
export function commandVoice(
  print: (text: string) => void,
  source: string,
  from: ConfigSecrets,
): EngineVoice {
  return engineVoice((line) => print(engineLineText(line)), source, configHide(from));
}

/** Where a command's secrets are: its config and its environment. */
export type ConfigSecrets = {
  readonly config: ProjectConfig;
  readonly env: Readonly<Record<string, string | undefined>>;
};

/** The hide of every secret a config and its environment hold (`secretsOf`). */
export function configHide(from: ConfigSecrets): Hide {
  return createHide(() => secretsOf({ config: from.config, env: from.env, plugins: undefined }));
}
