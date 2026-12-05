import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ModelProvider } from "@facetdb/core";
import { createFakeProvider } from "@facetdb/model";
import { TEST_SECRET } from "@facetdb/postgres/testing";
import {
  type CapturedRun,
  COMMANDS,
  EXAMPLE_ENGINES,
  processDeps,
  runInProcess,
} from "../cli/index.ts";

/**
 * The listings example run through the CLI as a user runs it: the shared world every engine's
 * example run builds on, each engine's file passing its own databases, seed and catalog reads.
 *
 * Every command goes through the program `main.ts` runs (`runProgram` over `processDeps`: the real
 * disk, the real drivers and engines, the real store door), in a temporary project of its own, with
 * argv in and the exit code, stdout and stderr out. What the composition root takes as its system
 * differs from a user's shell: the environment is the run's own record, the model is the scripted
 * fake provider (no `--fake-model` flag exists), and on a shared Postgres the install's role names
 * carry the scratch database's suffix.
 *
 * What is NOT the real path, in this process: the prompts are answered through an injected `io`
 * (`runInProcess`), so neither the hidden prompt at a terminal nor `main.ts`'s piped-stdin reader
 * runs; `main()`'s own wiring never runs (the closed-pipe guard, the stop signals, the exit code
 * set on the process, the forced exit after doctor); the worker's HTTP server is off
 * (`--no-http`); and a config file that reads `process.env` itself sees the test process's
 * environment, not the run's (the listings examples read `env("…")`, which the loader takes from
 * the run's). The process boundary, a built and installed `facetdb` run as a program, is
 * `fresh-install.e2e.test.ts`'s.
 *
 * The steps, each checked so that a step that silently did nothing fails:
 *
 *   1. `init --example listings --engine <engine>`: exit 0, the config and the quick seed copied.
 *      Where the example reads its source from another variable than the run's (the Postgres
 *      example's `DATABASE_URL`, with the store in a second database), that one line of the copied
 *      config is rewritten, and the run fails unless it is there exactly once.
 *   2. The example's `seed-quick` with the admin login, through the engine's own driver (`seed`).
 *   3. `migrate --yes`, the admin string typed at its hidden prompt (and the store owner's at
 *      `--store-admin-url`'s, for a store in a database of its own): exit 0, "Installed on".
 *   4. `doctor --json`: exit 1, every check ok but the worker's, which fails until the first
 *      heartbeat (cli/store-door.ts), and no warning.
 *   5. `backfill --source listings --yes --pace 500 --json`: exit 0, every seeded record queued
 *      (the rows predate the install, so nothing else queues them). The
 *      pace only keeps the run short: the default 50 a second would take two of its ten seconds.
 *   6. `worker --once --no-http`: exit 0, every seeded record answered once and none failed, and
 *      the source's status column (`statuses`, read by the engine's driver) has each of them done
 *      or needs_review. No HTTP: the engines' files run side by side, and each would bind 4040.
 *   7. `doctor --json`: exit 0, the same checks as the first doctor, every one ok, no warning.
 *   8. `explain listings <explainKey> --json` (1 unless the setup says): exit 0, a history, and the
 *      record's current status.
 *   9. `uninstall --purge`, the admin string at its prompt and the project's name typed back (it
 *      has no `--yes`): exit 0, then `leftovers` finds exactly `kept` in the databases: nothing,
 *      but what the uninstall keeps on purpose and says so (the store, for the project's usage).
 *
 * After each step: nothing the CLI printed holds a connection string of the run, whole, nor a
 * password: each of `secrets`, and each URL's password part, raw and percent-encoded, when it is
 * long enough to search for (`leakForms`). A failure
 * names the step, the command and its output, with every step's output before it; connection
 * strings and passwords are replaced by their names in it. The project's folder is removed
 * whatever happens; the databases are the caller's to drop, in its own `afterAll`.
 */

/** What an engine's example-run file hands the world. */
export type ExampleRunSetup = {
  /** `--engine`'s name (cli/examples.ts). */
  readonly engine: string;
  /** The source's admin connection string: typed at migrate's and uninstall's prompt. */
  readonly adminUrl: string;
  /** The source's connection string as the worker logs in. */
  readonly sourceUrl: string;
  /** `DATABASE_URL`: the store's Postgres, as its login. The source's own string when the store is the source's database. */
  readonly storeUrl: string;
  /** The store owner's string, for a store in a database of its own (`--store-admin-url`). */
  readonly storeAdminUrl?: string;
  /**
   * The variable the source is read from. The example's own when absent; another one rewrites the
   * copied config's `database: env("<the example's>")` line to it.
   */
  readonly sourceVariable?: string;
  /**
   * Lines of the copied config written otherwise, each found there exactly once
   * (`rewriteConfigLine`): the Oracle example's `table: "APP.LISTINGS",` names the schema the seed
   * ran in.
   */
  readonly configLines?: readonly { readonly from: string; readonly to: string }[];
  /** More of the CLI's environment (an engine's auth token). */
  readonly env?: Readonly<Record<string, string>>;
  /** The Postgres install's role suffix, on a Postgres the run shares with other suites. */
  readonly roleSuffix?: string;
  /** The model; the scripted fake provider answering every question surely by default. */
  readonly provider?: ModelProvider;
  /** How many records the example's quick seed makes. */
  readonly records: number;
  /**
   * The record `explain` reads, as a user types its key: `1` when absent (an engine whose seed has
   * no numeric key passes its own, or reads one after the seed: CockroachDB's `unique_rowid()`).
   */
  readonly explainKey?: string | (() => Promise<string>);
  /** Runs the quick seed with the admin login through the engine's own driver. */
  readonly seed: (seed: { readonly file: string; readonly text: string }) => Promise<void>;
  /** The source's status column, counted by value, read through the engine's own driver. */
  readonly statuses: () => Promise<Readonly<Record<string, number>>>;
  /** What of FacetDB is left in every database the run touched, read from each one's catalog. */
  readonly leftovers: () => Promise<readonly string[]>;
  /**
   * Exactly what `leftovers` may still find after `uninstall --purge`, in its words: what the
   * uninstall keeps on purpose (a store's own tables, kept for the project's usage), each named
   * with why where it is written. Nothing when absent.
   */
  readonly kept?: readonly string[];
  /** The caller's own checks after a step (each database's catalog after migrate, say). */
  readonly after?: Partial<Record<StepName, () => Promise<void>>>;
  /** What must never be printed: every password of the run. */
  readonly secrets: readonly string[];
};

export type StepName =
  | "init"
  | "seed"
  | "migrate"
  | "doctor"
  | "backfill"
  | "worker"
  | "doctor again"
  | "explain"
  | "uninstall";

/** What a finished run hands back, for a caller's own assertions. */
export type ExampleRunResult = {
  /** The project's name: its folder's, as `projectRef` reads it. */
  readonly project: string;
  /** Each step's command and output, in order. */
  readonly steps: readonly { readonly name: StepName; readonly run: CapturedRun }[];
};

/** The package's own directory: the project's `node_modules/facetdb` points here, as an install's would. */
const PACKAGE_DIR = fileURLToPath(new URL("../../", import.meta.url));

/** Faster than the default 50 a second: the quick seed's 100 records in a fifth of a second. */
const BACKFILL_PACE = "500";

/** A doctor check as `--json` reports it. */
type Check = { readonly id: string; readonly status: string; readonly detail: string };

export function defaultExampleProvider(): ModelProvider {
  // A sure no to the scam question (0.02 against the high-stakes 0.90) and a sure first category.
  return createFakeProvider({ defaults: { noul: 0.02, choice: 0 } });
}

export async function runListingsExample(setup: ExampleRunSetup): Promise<ExampleRunResult> {
  const example = EXAMPLE_ENGINES.find((candidate) => candidate.name === setup.engine);
  if (example === undefined) {
    throw new Error(`no listings example for the engine ${setup.engine}`);
  }
  const variable = setup.sourceVariable ?? example.variable;
  if (variable === "DATABASE_URL" && setup.sourceUrl !== setup.storeUrl) {
    throw new Error("a source read from DATABASE_URL is the store's own database: one string");
  }
  const project = `listings-${setup.engine}`;
  const parent = await mkdtemp(join(tmpdir(), "facetdb-example-run-"));
  const projectDir = join(parent, project);
  const env: Record<string, string | undefined> = {
    DATABASE_URL: setup.storeUrl,
    [variable]: setup.sourceUrl,
    FACETDB_SECRET: TEST_SECRET,
    TYPESAFE_API_KEY: "ts-example-run-key",
    NO_COLOR: "1",
    ...setup.env,
  };
  const provider = setup.provider ?? defaultExampleProvider();
  const leaks = leakForms(setup);
  // Typed explicitly, so `record.fail` (never) narrows what follows it.
  const record: Transcript = new Transcript(leaks);
  const steps: { readonly name: StepName; readonly run: CapturedRun }[] = [];

  /** One command as a user types it, its prompts answered in order. */
  const cli = async (
    name: StepName,
    argv: readonly string[],
    answers: readonly string[] = [],
  ): Promise<CapturedRun> => {
    const controller = new AbortController();
    const deps = processDeps(
      {
        // Never written to: `runInProcess` captures the program's output in its own io.
        output: { stdout: () => undefined, stderr: () => undefined },
        stopSignal: () => controller.signal,
      },
      {
        env,
        cwd: projectDir,
        provider: () => provider,
        ...(setup.roleSuffix === undefined ? {} : { roleSuffix: setup.roleSuffix }),
      },
    );
    let run: CapturedRun;
    try {
      run = await runInProcess(argv, { ...deps, answers }, COMMANDS);
    } catch (error) {
      record.fail(
        name,
        argv,
        `it threw: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    record.add(name, argv, run);
    steps.push({ name, run });
    if (run.prompts.length !== answers.length) {
      record.fail(name, argv, `it asked ${run.prompts.length} questions, not ${answers.length}`);
    }
    const printed = `${run.stdout}\n${run.stderr}\n${run.prompts.join("\n")}`;
    const leaked = leaks.filter((leak) => printed.includes(leak.form));
    if (leaked.length > 0) {
      record.fail(
        name,
        argv,
        `it printed ${listed([...new Set(leaked.map((leak) => leak.name))])} of the run`,
      );
    }
    return run;
  };
  const expect = (name: StepName, argv: readonly string[], holds: boolean, why: string) => {
    if (!holds) {
      record.fail(name, argv, why);
    }
  };
  /** The caller's checks after a step, failing with the transcript like the world's own. */
  const after = async (name: StepName) => {
    await setup.after?.[name]?.().catch((error: unknown) =>
      record.fail(
        name,
        [],
        `the check after it failed: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
  };

  try {
    await mkdir(join(projectDir, "node_modules"), { recursive: true });
    await symlink(PACKAGE_DIR, join(projectDir, "node_modules", "facetdb"), "dir");

    // 1. init
    const initArgv = ["init", "--example", "listings", "--engine", setup.engine];
    const init = await cli("init", initArgv);
    expect("init", initArgv, init.code === 0, `it exited ${init.code}, not 0`);
    const copied = await readdir(projectDir);
    const seedFile = copied.find((file) => file.startsWith("seed-quick."));
    expect(
      "init",
      initArgv,
      copied.includes("facetdb.config.ts"),
      "no facetdb.config.ts was copied",
    );
    if (seedFile === undefined) {
      record.fail(
        "init",
        initArgv,
        `no seed-quick file was copied (the folder holds ${copied.join(", ")})`,
      );
    }
    if (variable !== example.variable) {
      await rewriteSourceVariable(projectDir, example.variable, variable).catch((error: unknown) =>
        record.fail("init", initArgv, error instanceof Error ? error.message : String(error)),
      );
    }
    for (const { from, to } of setup.configLines ?? []) {
      await rewriteConfigLine(projectDir, from, to).catch((error: unknown) =>
        record.fail("init", initArgv, error instanceof Error ? error.message : String(error)),
      );
    }
    await after("init");

    // 2. the seed, through the engine's own driver
    const seedText = await readFile(join(projectDir, seedFile), "utf8");
    await setup
      .seed({ file: seedFile, text: seedText })
      .catch((error: unknown) =>
        record.fail(
          "seed",
          [],
          `${seedFile} failed: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
    record.note("seed", `${seedFile} ran with the admin login`);
    await after("seed");

    // 3. migrate
    const storeAdmin = setup.storeAdminUrl === undefined ? [] : ["--store-admin-url"];
    const storeAnswer = setup.storeAdminUrl === undefined ? [] : [setup.storeAdminUrl];
    const migrateArgv = ["migrate", "--yes", ...storeAdmin];
    const migrate = await cli("migrate", migrateArgv, [setup.adminUrl, ...storeAnswer]);
    expect("migrate", migrateArgv, migrate.code === 0, `it exited ${migrate.code}, not 0`);
    expect(
      "migrate",
      migrateArgv,
      migrate.stdout.includes("Installed on "),
      "it installed nothing",
    );
    await after("migrate");

    // 4. doctor, before any heartbeat
    const doctorArgv = ["doctor", "--json"];
    const before = await cli("doctor", doctorArgv);
    const early = doctorReport(before);
    expect("doctor", doctorArgv, before.code === 1, `it exited ${before.code}, not 1`);
    expect("doctor", doctorArgv, early !== undefined, "its --json output did not parse");
    const notOk = early?.checks.filter((check) => check.status !== "ok") ?? [];
    expect(
      "doctor",
      doctorArgv,
      notOk.length > 0 && notOk.every((check) => check.id === "worker" && check.status === "fail"),
      `every check but the worker's should pass before the first heartbeat, and the worker's fail; not ok: ${listed(notOk.map((check) => `${check.id} (${check.status})`))}`,
    );
    expect("doctor", doctorArgv, early?.warnings.length === 0, "it warned");
    await after("doctor");

    // 5. backfill: the seeded rows predate the install, so this is what queues them
    const backfillArgv = [
      "backfill",
      "--source",
      "listings",
      "--yes",
      "--pace",
      BACKFILL_PACE,
      "--json",
    ];
    const backfill = await cli("backfill", backfillArgv);
    expect("backfill", backfillArgv, backfill.code === 0, `it exited ${backfill.code}, not 0`);
    const queued = jsonOf(backfill.stdout)?.["queued"];
    expect(
      "backfill",
      backfillArgv,
      queued === setup.records,
      `it queued ${String(queued)} records, not the ${setup.records} the seed made`,
    );
    await after("backfill");

    // 6. worker --once
    const workerArgv = ["worker", "--once", "--no-http"];
    const worker = await cli("worker", workerArgv);
    expect("worker", workerArgv, worker.code === 0, `it exited ${worker.code}, not 0`);
    const counts = workerCounts(worker.stdout);
    expect(
      "worker",
      workerArgv,
      counts !== undefined &&
        counts.answered === setup.records &&
        counts.keys === setup.records &&
        counts.failed === 0,
      `it should answer each of the ${setup.records} queued records once and fail none; it said ${JSON.stringify(counts)}`,
    );
    const statuses = await setup.statuses();
    const settled = (statuses["done"] ?? 0) + (statuses["needs_review"] ?? 0);
    expect(
      "worker",
      workerArgv,
      settled === setup.records && Object.values(statuses).reduce((a, b) => a + b, 0) === settled,
      `every record should be done or needs_review; the source's statuses: ${JSON.stringify(statuses)}`,
    );
    await after("worker");

    // 7. doctor, after the heartbeat
    const again = await cli("doctor again", doctorArgv);
    const late = doctorReport(again);
    expect("doctor again", doctorArgv, again.code === 0, `it exited ${again.code}, not 0`);
    expect("doctor again", doctorArgv, late !== undefined, "its --json output did not parse");
    // The same checks as before the heartbeat, every one ok: an empty or shorter list fails.
    const idsOf = (checks: readonly Check[] | undefined) =>
      (checks ?? []).map((check) => check.id).sort();
    const firstIds = idsOf(early?.checks);
    const lateIds = idsOf(late?.checks);
    expect(
      "doctor again",
      doctorArgv,
      lateIds.length === firstIds.length && lateIds.every((id, index) => id === firstIds[index]),
      `it ran the checks ${listed(lateIds)}, not the first doctor's ${listed(firstIds)}`,
    );
    const stillNotOk = late?.checks.filter((check) => check.status !== "ok") ?? [];
    expect(
      "doctor again",
      doctorArgv,
      stillNotOk.length === 0,
      `every check should pass; not ok: ${listed(stillNotOk.map((check) => `${check.id} (${check.status})`))}`,
    );
    expect("doctor again", doctorArgv, late?.warnings.length === 0, "it warned");
    await after("doctor again");

    // 8. explain one record
    const explainKey =
      typeof setup.explainKey === "function" ? await setup.explainKey() : (setup.explainKey ?? "1");
    const explainArgv = ["explain", "listings", explainKey, "--json"];
    const explain = await cli("explain", explainArgv);
    expect("explain", explainArgv, explain.code === 0, `it exited ${explain.code}, not 0`);
    const history = jsonOf(explain.stdout);
    const entries = history?.["entries"];
    const current = history?.["current"] as { readonly status?: unknown } | undefined;
    expect(
      "explain",
      explainArgv,
      Array.isArray(entries) && entries.length > 0,
      `it found no history of record ${explainKey}`,
    );
    expect(
      "explain",
      explainArgv,
      current?.status === "done" || current?.status === "needs_review",
      `record ${explainKey}'s current status is ${JSON.stringify(current?.status)}, not done or needs_review`,
    );
    await after("explain");

    // 9. uninstall --purge, the project's name typed back
    const uninstallArgv = ["uninstall", "--purge", ...storeAdmin];
    const uninstall = await cli("uninstall", uninstallArgv, [
      setup.adminUrl,
      ...storeAnswer,
      project,
    ]);
    expect("uninstall", uninstallArgv, uninstall.code === 0, `it exited ${uninstall.code}, not 0`);
    const left = [...(await setup.leftovers())].sort();
    const kept = [...(setup.kept ?? [])].sort();
    expect(
      "uninstall",
      uninstallArgv,
      left.length === kept.length && left.every((what, index) => what === kept[index]),
      `FacetDB left behind: ${listed(left)}; expected only: ${listed(kept)}`,
    );
    await after("uninstall");
    return { project, steps };
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
}

/**
 * The copied config's one `database: env("<from>")` line made `env("<to>")`: the Postgres example
 * reads its source from DATABASE_URL, the store's variable, and `init --example` takes no store
 * option (commands/init.ts), so a store in a second database needs the source on a variable of its
 * own. Anything but exactly one such line is an error: the example changed under this world.
 */
export async function rewriteSourceVariable(
  projectDir: string,
  from: string,
  to: string,
): Promise<void> {
  const file = join(projectDir, "facetdb.config.ts");
  const text = await readFile(file, "utf8");
  const line = `database: env(${JSON.stringify(from)}),`;
  const found = text.split(line).length - 1;
  if (found !== 1) {
    throw new Error(
      `the copied facetdb.config.ts holds the line ${line} ${found} times, not once, so the source cannot be moved to ${to}`,
    );
  }
  await writeFile(file, text.replace(line, `database: env(${JSON.stringify(to)}),`));
}

/**
 * The copied config's one occurrence of `from` written as `to`: anything but exactly one is an
 * error, the file left as it was, since the example changed under the engine's run.
 */
export async function rewriteConfigLine(
  projectDir: string,
  from: string,
  to: string,
): Promise<void> {
  const file = join(projectDir, "facetdb.config.ts");
  const text = await readFile(file, "utf8");
  const found = text.split(from).length - 1;
  if (found !== 1) {
    throw new Error(
      `the copied facetdb.config.ts holds ${from} ${found} times, not once, so it cannot be written as ${to}`,
    );
  }
  await writeFile(
    file,
    text.replace(from, () => to),
  );
}

/** A command's `--json` object, or undefined when stdout is not one JSON object. */
function jsonOf(stdout: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(stdout);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Doctor's checks and warnings from `--json`: the result when every check passed, the error's
 * details when one failed (program.ts `errorJson`).
 */
function doctorReport(
  run: CapturedRun,
): { readonly checks: readonly Check[]; readonly warnings: readonly Check[] } | undefined {
  const json = jsonOf(run.stdout);
  if (json === undefined) {
    return undefined;
  }
  const report = (json["ok"] === false ? json["details"] : json) as
    | { readonly checks?: unknown; readonly warnings?: unknown }
    | undefined;
  if (!Array.isArray(report?.checks) || !Array.isArray(report.warnings)) {
    return undefined;
  }
  return { checks: report.checks as Check[], warnings: report.warnings as Check[] };
}

/** Words for a list: its items, or "nothing". */
function listed(items: readonly string[]): string {
  return items.length === 0 ? "nothing" : items.join("; ");
}

/**
 * The worker's run as its last line for the source says it (`listings: answered 100, already
 * answered 0, failed 0`), and how many keys its `listings: answered <keys>` lines named; undefined
 * when there is no such last line.
 */
function workerCounts(
  stdout: string,
): { readonly answered: number; readonly failed: number; readonly keys: number } | undefined {
  const lines = stdout.split("\n");
  const summary = lines
    .map((line) => /^listings: answered (\d+), already answered \d+, failed (\d+)$/.exec(line))
    .find((match): match is RegExpExecArray => match !== null);
  if (summary === undefined) {
    return undefined;
  }
  const keys = new Set(
    lines
      .filter((line) => line.startsWith("listings: answered ") && !line.includes(", failed "))
      .flatMap((line) => line.slice("listings: answered ".length).split(", ")),
  );
  return { answered: Number(summary[1]), failed: Number(summary[2]), keys: keys.size };
}

/** A text that must never be printed, and the name a failure's message gives it in its place. */
type Leak = { readonly form: string; readonly name: string };

/**
 * The shortest password part of a connection string searched for alone. A shorter one may be a word
 * every line holds: the local test server's superuser's password is the literal `facetdb`, which is
 * the schema's name and the prefix of every column FacetDB adds, so it would be "found" in every
 * output. The whole connection string that holds it is still searched for, so a printed admin
 * string is caught all the same.
 */
const MIN_PASSWORD_SEARCHED = 8;

/**
 * Every form of a secret of the run, longest first (so a string that holds another is hidden
 * whole): each connection string as given (admin, source, store, store admin); each one's password
 * part as written in it, decoded and percent-encoded, when it is at least `MIN_PASSWORD_SEARCHED`
 * long; and each of `secrets`, raw and percent-encoded.
 */
function leakForms(
  setup: Pick<ExampleRunSetup, "adminUrl" | "sourceUrl" | "storeUrl" | "storeAdminUrl" | "secrets">,
): readonly Leak[] {
  const urls: Leak[] = [
    { form: setup.adminUrl, name: "the admin connection string" },
    { form: setup.sourceUrl, name: "the source's connection string" },
    { form: setup.storeUrl, name: "DATABASE_URL" },
    ...(setup.storeAdminUrl === undefined
      ? []
      : [{ form: setup.storeAdminUrl, name: "the store admin's connection string" }]),
  ];
  const passwords = urls.flatMap(({ form }): string[] => {
    let written: string;
    try {
      written = new URL(form).password;
    } catch {
      // A string `new URL` cannot read (a MongoDB replica set's): its whole form is searched.
      return [];
    }
    let decoded = written;
    try {
      decoded = decodeURIComponent(written);
    } catch {
      // A malformed escape: the password as written is searched.
    }
    return [written, decoded, encodeURIComponent(decoded)].filter(
      (form) => form.length >= MIN_PASSWORD_SEARCHED,
    );
  });
  const secrets = setup.secrets.flatMap((secret) => [secret, encodeURIComponent(secret)]);
  const forms: Leak[] = [
    ...urls,
    ...[...passwords, ...secrets].map((form) => ({ form, name: "a password" })),
  ];
  const seen = new Set<string>();
  return forms
    .filter(({ form }) => {
      if (form === "" || seen.has(form)) {
        return false;
      }
      seen.add(form);
      return true;
    })
    .sort((a, b) => b.form.length - a.form.length);
}

/**
 * Every step's command and output so far, for a failure's message: the run's connection strings
 * and passwords (`leakForms`) replaced by their names, so neither reaches a log.
 */
class Transcript {
  readonly #lines: string[] = [];
  readonly #hidden: readonly Leak[];

  constructor(hidden: readonly Leak[]) {
    this.#hidden = hidden;
  }

  #hide(text: string): string {
    return this.#hidden.reduce(
      (hidden, { form, name }) => hidden.replaceAll(form, `<${name}>`),
      text,
    );
  }

  add(name: StepName, argv: readonly string[], run: CapturedRun): void {
    this.#lines.push(
      `== ${name}: facetdb ${argv.join(" ")} (exit ${run.code})`,
      ...(run.prompts.length === 0 ? [] : [`-- asked: ${run.prompts.join(" | ")}`]),
      "-- stdout",
      run.stdout.trimEnd(),
      "-- stderr",
      run.stderr.trimEnd(),
    );
  }

  note(name: StepName, words: string): void {
    this.#lines.push(`== ${name}: ${words}`);
  }

  fail(name: StepName, argv: readonly string[], why: string): never {
    throw new Error(
      this.#hide(
        [
          `the listings example failed at the step "${name}"${argv.length === 0 ? "" : ` (facetdb ${argv.join(" ")})`}: ${why}`,
          "",
          "What every step printed, in order:",
          ...this.#lines,
        ].join("\n"),
      ),
    );
  }
}
