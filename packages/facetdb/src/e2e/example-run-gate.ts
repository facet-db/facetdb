/**
 * Whether an engine's example run (example-run.ts) runs here: an engine whose server is named by a
 * variable of its own (`MYSQL_URL`, `MONGODB_URL`, …) runs when that variable is set, and otherwise
 * says one SKIPPED line. Under `FACETDB_EVERY_ENGINE=1` an unset variable is an error of the
 * environment instead, so no example run drops out unseen.
 *
 * An engine's example test calls it at its file's top with the process's environment and
 * `console.log`, and `describe.skipIf(!gate.run)`. Postgres and the SQLite file need no such gate:
 * their runs need only `DATABASE_URL`, which every `*.db.test.ts` requires ("environment, not
 * code").
 */

export type EngineGate =
  | { readonly run: true; readonly url: string }
  | { readonly run: false; readonly skipped: string };

export function exampleRunGate(
  engine: string,
  variable: string,
  env: Readonly<Record<string, string | undefined>>,
  say: (line: string) => void,
): EngineGate {
  const url = env[variable];
  if (url !== undefined && url !== "") {
    return { run: true, url };
  }
  if (env["FACETDB_EVERY_ENGINE"] === "1") {
    throw new Error(
      `environment, not code: ${variable} is unset, and FACETDB_EVERY_ENGINE=1 runs the listings example on every engine; start the ${engine} server (scripts/test-databases.sh) and export ${variable}`,
    );
  }
  const skipped = `SKIPPED: the listings example on ${engine} (${variable} unset)`;
  say(skipped);
  return { run: false, skipped };
}
