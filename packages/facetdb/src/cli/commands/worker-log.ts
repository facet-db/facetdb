import type { EngineVoice } from "@facetdb/core";
import {
  type EngineLine,
  engineLineJson,
  engineLineText,
  engineVoice,
} from "../engine-warnings.ts";
import type { CommandContext } from "../program.ts";
import type { Hide } from "../secret-words.ts";

/**
 * The worker's log (`facetdb worker`, `facetdb studio` and `facetdb dev`): its lines in words on
 * the command's printer, or, under `--json`, every one a JSON line on stderr, so a log shipper
 * reads the whole stream and stdout keeps the run's one summary. A line of the worker's own is
 * `{"event":"log","message":"…"}`; an engine's warning is an event of its own, naming its source:
 * `{"event":"warning","source":"listings","message":"…"}` (`{"event":"note",…}` for SQL Server's
 * poller lines). Made from the context alone, so every door of one run makes the same log: under
 * `--json` it never writes through the context's `print`.
 */
export type WorkerLog = {
  /** One of the worker's own lines. */
  readonly print: (text: string) => void;
  /** The voice the worker hands an engine for `source` (`OpenOptions`), through `hide`. */
  readonly voice: (source: string, hide: Hide) => EngineVoice;
};

export function workerLog(
  context: Pick<CommandContext<unknown>, "deps" | "print"> & {
    readonly options: { readonly json: boolean };
  },
): WorkerLog {
  if (!context.options.json) {
    const { print } = context;
    return {
      print,
      voice: (source, hide) => engineVoice((line) => print(engineLineText(line)), source, hide),
    };
  }
  const write = (json: string) => context.deps.io.stderr(`${json}\n`);
  return {
    print: (text) => {
      write(
        JSON.stringify({ event: "log", message: text.endsWith("\n") ? text.slice(0, -1) : text }),
      );
    },
    voice: (source, hide) =>
      engineVoice((line: EngineLine) => write(engineLineJson(line)), source, hide),
  };
}
