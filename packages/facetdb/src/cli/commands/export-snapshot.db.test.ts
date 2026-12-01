import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeClock } from "@facetdb/core/testing";
import { connectPostgres, type SqlClient, type SqlConnect } from "@facetdb/postgres";
import { createScratchDatabase, type ScratchDatabase } from "@facetdb/postgres/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { env, facetdb, noul } from "../../config/index.ts";
import { sharePools } from "../pools.ts";
import { runInProcess } from "../program.ts";
import { createStore, sourceIdOf, TEST_SECRET } from "../testing.ts";
import { questionSetOf } from "./database.ts";
import { COMMANDS } from "./index.ts";

/**
 * `facetdb export` on a real store, as the CLI composes it: pools shared by URL (`sharePools` over
 * postgres.js), the store opened through the command's own connect. In process, 50,000 rows go out
 * page by page from one snapshot on one session of the export's own, with a row committed after the
 * first page (from a transaction opened before the export, so a lower id, and from one after it) in
 * neither this export nor its file, and in the next. As a process, `node main.ts export`, stopped
 * by Ctrl+C (SIGINT) during a page and between pages, and by a reader that goes (`| head`), leaves
 * no session of its own behind on the server: the process ends, its connection closes, and the
 * server ends the transaction (a page waiting on a lock ends when the lock is free, the server
 * sending its rows to no one).
 */

const PROJECT = "listings-app";
const LOG_ID = sourceIdOf(PROJECT, "listings");
const ROWS = 50_000;
const RUN = randomBytes(3).toString("hex");
const MAIN = fileURLToPath(new URL("../main.ts", import.meta.url));
const DSL = new URL("../../config/index.ts", import.meta.url).href;

const CONFIG = facetdb({
  model: "jev-1.14.0",
  sources: [
    {
      name: "listings",
      database: env("LISTINGS_URL"),
      table: "listings",
      read: ["id", "title"],
      questions: { is_scam: noul("Is this listing a scam?") },
    },
  ],
});

let scratch: ScratchDatabase;
/** Appends rows, holds a transaction open across an export. */
let worker: SqlClient;
/** Reads `pg_stat_activity`. */
let observer: SqlClient;
const clients: SqlClient[] = [];
const children = new Set<ChildProcess>();
let folder: string;

function named(url: string, app: string): string {
  const withApp = new URL(url);
  withApp.searchParams.set("application_name", app);
  return withApp.toString();
}

beforeAll(async () => {
  scratch = await createScratchDatabase();
  const store = await createStore({
    url: scratch.url,
    pgHost: undefined,
    secret: TEST_SECRET,
    clock: new FakeClock(0),
  });
  const [source] = CONFIG.sources;
  if (source === undefined) {
    throw new Error("the test config has no source");
  }
  await store.questionSets.record(LOG_ID, questionSetOf(CONFIG, source));
  await store.close();
  worker = connectPostgres(scratch.url);
  observer = connectPostgres(scratch.url);
  clients.push(worker, observer);
  folder = await mkdtemp(join(tmpdir(), "facetdb-export-snapshot-"));
});

afterAll(async () => {
  for (const child of children) {
    child.kill("SIGKILL");
  }
  for (const client of clients.splice(0)) {
    await client.close();
  }
  await rm(folder, { recursive: true, force: true });
  const check = connectPostgres(scratch.url);
  try {
    // A closed connection's server session ends a moment after its socket does.
    const left = await until(
      () =>
        check.query(
          "select application_name from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid()",
        ),
      (sessions) => sessions.length === 0,
      5000,
    );
    expect(left).toEqual([]);
  } finally {
    await check.close();
    await scratch.drop();
  }
});

/** Commits `count` rows `<prefix>1`… of `source` in one statement. */
async function seed(count: number, prefix: string, source = LOG_ID): Promise<void> {
  await worker.query(
    `insert into facetdb.decisions (source_id, record_key, kind, version, state_hash, model, answers, usage, at)
     select $1, $2 || n, 'answer', 1, 'hash-' || n, 'jev-1.14.0',
            '{"is_scam": {"type": "noul", "probability": 0.25}}'::jsonb,
            '{"inputTokens": 120, "outputTokens": 4}'::jsonb, now()
       from generate_series(1, $3::integer) n`,
    [source, prefix, count],
  );
}

/** One row, committed by `query` (the worker's connection, or its open transaction). */
function appendOne(query: SqlClient["query"], key: string): Promise<unknown> {
  return query(
    `insert into facetdb.decisions (source_id, record_key, kind, version, state_hash, model, answers, usage, at)
     values ($1, $2, 'answer', 1, 'hash', 'jev-1.14.0',
             '{"is_scam": {"type": "noul", "probability": 0.25}}'::jsonb,
             '{"inputTokens": 120, "outputTokens": 4}'::jsonb, now())`,
    [LOG_ID, key],
  );
}

type Session = { readonly pid: number; readonly state: string | null; readonly waiting: string };

async function sessionsOf(app: string): Promise<Session[]> {
  const rows = await observer.query(
    `select pid, state, coalesce(wait_event_type, '') as waiting
       from pg_stat_activity where datname = current_database() and application_name = $1`,
    [app],
  );
  return rows as unknown as Session[];
}

async function until<T>(read: () => Promise<T>, holds: (value: T) => boolean, ms = 15_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (holds(value)) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error(`the server never came to the state waited for: ${JSON.stringify(value)}`);
    }
    await new Promise((done) => setTimeout(done, 10));
  }
}

type Deferred = { readonly promise: Promise<void>; resolve(): void };

function deferred(): Deferred {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("facetdb export on a real store", () => {
  it("writes 50,000 rows page by page from one snapshot on one session of its own, leaving out what commits after its first page", async () => {
    await seed(3, "a");
    // A worker's transaction open before the export: its row takes the next id now, commits later.
    const inserted = deferred();
    const commit = deferred();
    const held = worker.transaction(async (query) => {
      await appendOne(query, "lower-id");
      inserted.resolve();
      await commit.promise;
    });
    await inserted.promise;
    await seed(ROWS, "r");
    const app = `facetdb_export_cli_${RUN}`;
    const url = named(scratch.url, app);
    const shared = sharePools(connectPostgres);
    const asked: Parameters<SqlConnect>[1][] = [];
    const connect: SqlConnect = (target, options) => {
      asked.push(options);
      return shared(target, options);
    };
    let parts = 0;
    let largest = 0;
    let total = 0;
    let lines = 0;
    const keys = new Set<string>();
    const pids = new Set<number>();
    const run = () =>
      runInProcess(
        ["export", "--source", "listings", "--out", "log.jsonl", "--force"],
        {
          projectDir: `/work/${PROJECT}`,
          env: { DATABASE_URL: url, FACETDB_SECRET: TEST_SECRET },
          loadConfig: () => Promise.resolve(CONFIG),
          connect,
          // main.ts's store door, over the same pools.
          store: (options) =>
            createStore({
              url,
              pgHost: undefined,
              secret: TEST_SECRET,
              clock: new FakeClock(0),
              connect: options?.connect ?? connect,
            }),
          // Keeps no text: counts the lines and the keys that matter as each part arrives.
          workspace: {
            exists: () => Promise.resolve(false),
            write: () => Promise.reject(new Error("export writes its file in parts")),
            writeParts: async (_path, written) => {
              for await (const part of written) {
                parts += 1;
                largest = Math.max(largest, part.length);
                total += part.length;
                for (const line of part.split("\n")) {
                  if (line === "") {
                    continue;
                  }
                  lines += 1;
                  const key = (JSON.parse(line) as { record_key: string }).record_key;
                  if (!/^[ar]\d+$/.test(key)) {
                    keys.add(key);
                  }
                }
                const sessions = await sessionsOf(app);
                // One session, in its transaction between two pages.
                expect(sessions).toHaveLength(1);
                expect(sessions[0]?.state).toBe("idle in transaction");
                pids.add(sessions[0]?.pid ?? 0);
                if (parts === 1) {
                  commit.resolve();
                  await held;
                  await appendOne(worker.query, "higher-id");
                }
              }
              return "written";
            },
            peek: () => Promise.reject(new Error("export reads no file")),
            lines: () => {
              throw new Error("export reads no file");
            },
            hasClaudeCommand: () => false,
          },
        },
        COMMANDS,
      );

    let result: Awaited<ReturnType<typeof run>>;
    try {
      result = await run();
    } finally {
      // Never left open for the tests after this one, whatever the run did.
      commit.resolve();
      await held;
    }

    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain(`Wrote ${(ROWS + 3).toLocaleString("en-US")} log rows`);
    expect(lines).toBe(ROWS + 3);
    expect([...keys]).toEqual([]);
    // 101 pages of at most 500 rows (the last one empty), each written as it was read.
    expect(parts).toBe(Math.ceil((ROWS + 3) / 500));
    expect(largest).toBeLessThan(total / 50);
    expect(pids.size).toBe(1);
    // The store's one connection, lent to no other connection to the store; nothing else opened.
    expect(asked).toEqual([{ max: 1, lend: false }]);
    // Ended and closed: no session of the export is left.
    expect(await sessionsOf(app)).toEqual([]);

    parts = 0;
    lines = 0;
    pids.clear();
    const next = await run();
    expect(next.code, next.stderr).toBe(0);
    expect(lines).toBe(ROWS + 5);
    expect([...keys].sort()).toEqual(["higher-id", "lower-id"]);
  });
});

describe("facetdb export as a process, stopped", () => {
  /** The project these processes export, its log long enough to be stopped part way. */
  const STOPPED = "stopped-app";

  beforeAll(async () => {
    await seed(ROWS, "r", sourceIdOf(STOPPED, "listings"));
  });

  let made = 0;

  /** A project folder holding the config file, importing the DSL from this checkout. */
  async function project(): Promise<string> {
    made += 1;
    const dir = join(folder, `${RUN}-${made}`, STOPPED);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "facetdb.config.ts"),
      `import { env, facetdb, noul } from ${JSON.stringify(DSL)};

export default facetdb({
  model: "jev-1.14.0",
  sources: [
    {
      name: "listings",
      database: env("LISTINGS_URL"),
      table: "listings",
      read: ["id", "title"],
      questions: { is_scam: noul("Is this listing a scam?") },
    },
  ],
});
`,
    );
    return dir;
  }

  /** `node main.ts export …` in `dir`, its store connections named `app`. */
  function exportProcess(dir: string, app: string, args: readonly string[]) {
    const child = spawn(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", MAIN, "export", "--source", "listings", ...args],
      {
        cwd: dir,
        env: {
          PATH: process.env["PATH"] ?? "",
          HOME: process.env["HOME"] ?? dir,
          DATABASE_URL: named(scratch.url, app),
          LISTINGS_URL: scratch.url,
          FACETDB_SECRET: TEST_SECRET,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    children.add(child);
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    const ended = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) => {
      child.on("exit", (code, signal) => {
        children.delete(child);
        done({ code, signal });
      });
    });
    return { child, ended, stderr: () => stderr };
  }

  it("ends on Ctrl+C during a page: the process goes at once, and its session once the lock its page waits on is free", async () => {
    const dir = await project();
    const app = `facetdb_export_page_${RUN}`;
    const holder = connectPostgres(scratch.url);
    clients.push(holder);
    const locked = deferred();
    const release = deferred();
    const holding = holder.transaction(async (query) => {
      await query("lock table facetdb.decisions in access exclusive mode");
      locked.resolve();
      await release.promise;
    });
    await locked.promise;
    const { child, ended, stderr } = exportProcess(dir, app, []);
    child.stdout.resume();

    await until(
      () => sessionsOf(app),
      (sessions) => sessions.some((session) => session.waiting === "Lock"),
    );
    const stopped = Date.now();
    child.kill("SIGINT");
    const exit = await ended;

    expect(exit, stderr()).toEqual({ code: null, signal: "SIGINT" });
    expect(Date.now() - stopped).toBeLessThan(5000);
    release.resolve();
    await holding;
    expect(
      await until(
        () => sessionsOf(app),
        (left) => left.length === 0,
      ),
    ).toEqual([]);
  });

  it("ends on Ctrl+C between pages: the session idle in its transaction goes with the process, and --out is not written", async () => {
    const dir = await project();
    const app = `facetdb_export_between_${RUN}`;
    const { child, ended, stderr } = exportProcess(dir, app, ["--out", "log.jsonl"]);
    const pid = child.pid ?? 0;

    // Stopped (as Ctrl+Z would) while its session sits in its transaction between two pages. A
    // stop that lands while a page is on its way leaves the server sending it (`ClientWrite`):
    // the process goes on and is stopped again, until a stop lands between two pages.
    let between: Session | undefined;
    for (let attempt = 0; between === undefined && attempt < 100; attempt += 1) {
      await until(
        () => sessionsOf(app),
        (sessions) => sessions.some((session) => session.state === "idle in transaction"),
      );
      process.kill(pid, "SIGSTOP");
      await new Promise((done) => setTimeout(done, 200));
      const [session, ...more] = await sessionsOf(app);
      if (session?.state === "idle in transaction" && more.length === 0) {
        between = session;
      } else {
        process.kill(pid, "SIGCONT");
      }
    }
    child.kill("SIGINT");
    process.kill(pid, "SIGCONT");
    const exit = await ended;

    expect(exit, stderr()).toEqual({ code: null, signal: "SIGINT" });
    expect(between?.state).toBe("idle in transaction");
    expect(
      await until(
        () => sessionsOf(app),
        (left) => left.length === 0,
      ),
    ).toEqual([]);
    // --out is untouched. (The hidden part file beside it is not removed when a signal ends the
    // process.)
    expect(await readdir(dir)).not.toContain("log.jsonl");
  });

  it("ends when its reader goes (a closed pipe): the process ends with 0 and leaves no session", async () => {
    const dir = await project();
    const app = `facetdb_export_pipe_${RUN}`;
    const { child, ended, stderr } = exportProcess(dir, app, []);
    await new Promise<void>((done) => {
      child.stdout.once("data", () => {
        child.stdout.destroy();
        done();
      });
    });

    const exit = await ended;

    expect(exit, stderr()).toEqual({ code: 0, signal: null });
    expect(
      await until(
        () => sessionsOf(app),
        (left) => left.length === 0,
      ),
    ).toEqual([]);
  });
});
