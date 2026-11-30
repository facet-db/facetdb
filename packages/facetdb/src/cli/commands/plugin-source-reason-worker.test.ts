import { createFakeProvider } from "@facetdb/model";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  actionCall,
  env,
  facetdb,
  noul,
  type ProjectConfig,
  type SourceConfig,
  sourceCall,
} from "../../config/index.ts";
import { VERSION } from "../../index.ts";
import {
  action,
  createPluginHost,
  createPluginSourceConnector,
  definePlugin,
  hostedSource,
  type Plugin,
  PluginSourceFailed,
  type RecordStore,
  SHOWN_WORDS_LENGTH,
  source,
  z,
} from "../../plugin/index.ts";
import { sharePools } from "../pools.ts";
import { type HttpHandler, runInProcess } from "../program.ts";
import { createHide, outsideWords, pluginHide, secretsOf } from "../secret-words.ts";
import {
  createPgliteWorld,
  createStore,
  type PgliteWorld,
  postgresEngines,
  resetPgliteWorld,
  SteppedClock,
  type Store,
  TEST_SECRET,
} from "../testing.ts";
import { failureWords } from "./config-reload.ts";
import { COMMANDS } from "./index.ts";

/**
 * In a running worker: a plugin source that fails says why at every place its words reach, with
 * every secret blanked. The worker's wiring of the hide (`pluginHide` over `secretsOf`: every
 * secret the process knows, and the plugin's own from its context), then each sink of the adapter's
 * words on a PGlite store: the printed line, the Sources page's pending message, Home, every table
 * of the store (the Source stopped alert among them), and a studio backfill's status and line. The
 * adapter's words themselves are `plugin/plugin-source-reason.test.ts`'s.
 */

const ABOUT = "the plugin @facetdb/tracker (source issues of issues)";
/** The tracker's token: a `/`, a `+` and a `=` make its URL-encoded form differ from it. */
const TOKEN = "trk_s3cr3t/T0ken+Value=9";
/** A second plugin's key, with a quote and a backslash that JSON escapes. */
const PAGER_KEY = 'pg"key\\Secret-0042';
const STORE_PASSWORD = "St0re-Pa55word";
const STORE_URL = `postgres://store_login:${STORE_PASSWORD}@db-store.example.com:5432/facetdb?sslmode=require`;
const MODEL_KEY = "tsKeyModel0042XYZ";
const PROJECT_DIR = "/work/tracker-app";

const ENV = {
  FACETDB_SECRET: TEST_SECRET,
  DATABASE_URL: STORE_URL,
  TYPESAFE_API_KEY: MODEL_KEY,
  TRACKER_TOKEN: TOKEN,
  PAGER_KEY,
};

const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

/** Every planted secret and form, and pieces of them: none may reach a reader or the store. */
const PLANTED = [
  TOKEN,
  encodeURIComponent(TOKEN),
  b64(TOKEN),
  b64(`octocat:${TOKEN}`),
  "s3cr3t",
  "T0ken",
  STORE_PASSWORD,
  "Pa55word",
  "store_login",
  "db-store.example.com",
  "Secret-0042",
  MODEL_KEY,
];

function expectNoSecret(text: string): void {
  for (const planted of PLANTED) {
    expect(text).not.toContain(planted);
  }
}

/** An HTTP client's error, as octokit's carries its status. */
class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

/** What the plugin throws, set by each test. */
let failure: () => unknown;
/** Whether the plugin's watch fails too, or waits for changes as a working one does. */
let watchFails: boolean;
let watchCalls: number;

const tracker: Plugin = definePlugin({
  name: "tracker",
  version: "1.0.0",
  facetdb: "*",
  config: z.object({ token: z.secret() }),
  sources: {
    issues: source({
      config: z.object({ project: z.string() }),
      watch: async function* (ctx) {
        watchCalls += 1;
        if (watchFails) {
          throw failure();
        }
        // A watch that works: it waits on the worker's clock for changes that never come.
        while (!ctx.signal.aborted) {
          await ctx.clock.sleep(5_000);
        }
        yield* [];
      },
      read: () => Promise.reject(failure()),
      scan: async function* () {
        yield* [];
        throw failure();
      },
    }),
  },
});

/** A second plugin with a secret of its own: the tracker must not show it either. */
const pager: Plugin = definePlugin({
  name: "pager",
  version: "1.0.0",
  facetdb: "*",
  config: z.object({ key: z.secret() }),
  actions: { page: action({ config: z.object({}), run: async () => undefined }) },
});

function project(): ProjectConfig {
  return facetdb({
    model: "jev-1.14.0",
    plugins: { tracker: { token: env("TRACKER_TOKEN") }, pager: { key: env("PAGER_KEY") } },
    sources: [
      {
        name: "issues",
        source: sourceCall("@facetdb/tracker", "issues", { project: "web" }),
        read: ["id", "title"],
        questions: { minor: noul("Is this issue minor?") },
        actions: [actionCall("@facetdb/pager", "page", {})],
      },
      { name: "support", api: true, read: ["id", "title"], questions: { minor: noul("Minor?") } },
    ],
  });
}

function hostOf(config: ProjectConfig) {
  return createPluginHost({
    config,
    env: ENV,
    projectDir: PROJECT_DIR,
    coreVersion: VERSION,
    importModule: (specifier) =>
      specifier === "@facetdb/tracker"
        ? Promise.resolve({ default: tracker })
        : specifier === "@facetdb/pager"
          ? Promise.resolve({ default: pager })
          : Promise.reject(new Error(`no package ${specifier} in these tests`)),
    builtins: {},
  });
}

const unused = () => Promise.reject(new Error("the store is not reached: the plugin fails first"));

/** A store the adapter never reaches: the plugin's watch fails before anything is stored. */
const NO_STORE: RecordStore = {
  capabilities: {
    inlineColumns: false,
    pushWakeup: false,
    transactions: true,
    sideTable: false,
    multipleWorkers: true,
  },
  install: () => Promise.resolve(),
  uninstall: () => Promise.resolve(),
  watch: async function* () {},
  read: unused,
  write: unused,
  current: unused,
  scan: unused,
  enqueue: unused,
  claim: unused,
  claimKey: unused,
  ack: unused,
  release: unused,
  upsertRecord: unused,
};

beforeEach(() => {
  watchFails = true;
  watchCalls = 0;
  failure = () => new Error("unset");
});

describe("the worker's hide of a plugin's words (plugin-source-reason)", () => {
  it("hides every secret the process knows and the plugin's own, whatever plugin quotes them", async () => {
    const config = project();
    const host = await hostOf(config);
    const own = host.contextFor("@facetdb/tracker", new AbortController().signal).secrets;
    // The tracker's context holds its own secret alone: the pager's is never handed to it.
    expect(own).toEqual({ token: TOKEN });
    const { hide } = pluginHide(() => secretsOf({ config, env: ENV, plugins: host }));
    expect(
      hide(
        `token ${TOKEN}; pager ${PAGER_KEY} as ${JSON.stringify(PAGER_KEY)}; store ${STORE_URL}; password ${STORE_PASSWORD}; model ${MODEL_KEY}; session ${TEST_SECRET}`,
        own,
      ),
    ).toBe(
      'token [hidden]; pager [hidden] as "[hidden]"; store [hidden]; password [hidden]; model [hidden]; session [hidden]',
    );
    // With nothing else in force, the secrets the context hands it are hidden in every form.
    const alone = pluginHide(() => []);
    expect(
      alone.hide(
        `token ${TOKEN}, Basic ${b64(`octocat:${TOKEN}`)}, ${encodeURIComponent(TOKEN)}`,
        own,
      ),
    ).toBe("token [hidden], Basic [hidden], [hidden]");
    // Its reach covers the longest form of the token, URL-encoded twice.
    expect(alone.reach(own)).toBeGreaterThanOrEqual(
      encodeURIComponent(encodeURIComponent(TOKEN)).length,
    );
  });

  it.each(["facetdb", "watch"])(
    "shows FacetDB's own sentence whole with a store password %s, the plugin's quoted secrets still hidden",
    async (password) => {
      const url = `postgres://store_login:${password}@db-store.example.com:5432/facetdb?sslmode=require`;
      const environment = { ...ENV, DATABASE_URL: url };
      const config = project();
      const host = await hostOf(config);
      const issues = config.sources[0] as SourceConfig;
      const parts = () => secretsOf({ config, env: environment, plugins: host });
      failure = () => new Error(`refused ${password} with ${TOKEN}`);
      const adapter = createPluginSourceConnector({
        store: NO_STORE,
        name: "issues",
        hosted: hostedSource(host, config, issues, environment),
        context: (signal) => host.contextFor("@facetdb/tracker", signal),
        fields: ["id", "title"],
        clock: { now: () => 0, sleep: () => Promise.resolve() },
        cursors: { load: () => Promise.resolve(undefined), save: () => Promise.resolve() },
        cursorRun: "plugin-source:test",
        note: () => undefined,
        hide: pluginHide(parts),
      });
      const failed = await adapter
        .watch()
        [Symbol.asyncIterator]()
        .next()
        .catch((error: unknown) => error);
      await adapter.close();
      const sentence = `${ABOUT} failed in watch (Error: refused [hidden] with [hidden])`;
      expect((failed as Error).message).toBe(sentence);
      const hide = createHide(parts);
      // The worker's line and the Sources page take it whole: FacetDB's own words stay.
      expect(outsideWords(failed, hide)).toBe(sentence);
      expect(failureWords(issues, failed, hide)).toBe(sentence);
      // Any other error's words are still hidden: the same text from elsewhere loses the password.
      expect(outsideWords(new Error(sentence), hide)).not.toBe(sentence);
      expect(outsideWords(new PluginSourceFailed(sentence), hide)).not.toBe(sentence);
    },
  );
});

describe("the sinks of a plugin's words in a running worker (plugin-source-reason)", () => {
  let world: PgliteWorld;
  let store: Store;
  let clock: SteppedClock;
  let served: HttpHandler[];

  beforeAll(async () => {
    world = await createPgliteWorld();
  });

  afterAll(async () => {
    await world.close();
  });

  beforeEach(async () => {
    served = [];
    clock = new SteppedClock(1_700_000_000_000);
    store = await createStore({ pglite: world.db, secret: TEST_SECRET, clock });
  });

  afterEach(async () => {
    await store.close();
    await resetPgliteWorld(world);
  });

  function run(stop: AbortSignal) {
    const connect = sharePools((url, options) => world.connect(url, options));
    return runInProcess(
      ["worker"],
      {
        projectDir: PROJECT_DIR,
        env: ENV,
        osUser: () => "alex",
        loadConfig: () => Promise.resolve(project()),
        engines: postgresEngines(connect),
        connect,
        store: () => Promise.resolve({ ...store, close: () => Promise.resolve() }),
        provider: () =>
          createFakeProvider({ keyField: "id", answers: {}, defaults: { noul: 0.01 } }),
        clock,
        random: () => 0.5,
        webhookFetch: () => Promise.reject(new Error("no webhook is queued in these tests")),
        abortAfter: () => new AbortController().signal,
        pluginHost: (loaded) => hostOf(loaded),
        serve: (handler, port) => {
          served.push(handler);
          return Promise.resolve({ port, close: () => Promise.resolve() });
        },
        stopSignal: () => stop,
      },
      COMMANDS,
    );
  }

  /** Waits for the worker to serve; one that ended first fails with its own words. */
  async function serving(running: ReturnType<typeof run>): Promise<void> {
    const ended = running.then((result) => {
      throw new Error(
        `the worker ended before it served (${result.code}): ${result.stderr}${result.stdout}`,
      );
    });
    ended.catch(() => undefined);
    await Promise.race([
      vi.waitFor(() => expect(served).toHaveLength(1), { timeout: 10_000 }),
      ended,
    ]);
  }

  async function call(method: "GET" | "POST", path: string, body?: unknown) {
    const response = await served[0]?.(
      new Request(`http://127.0.0.1:4040${path}`, {
        method,
        ...(body === undefined
          ? {}
          : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      }),
      { remoteAddress: "127.0.0.1" },
    );
    return (await response?.json()) as Record<string, unknown>;
  }

  /** Moves the worker's clock until `check` holds: its loops and the plugin's waits are on it. */
  async function until(check: () => Promise<void> | void): Promise<void> {
    await vi.waitFor(
      async () => {
        clock.advance(1_000);
        await check();
      },
      { timeout: 10_000, interval: 5 },
    );
  }

  /** Every row of every table of the store, as text. */
  async function storeText(): Promise<string> {
    const tables = await world.client.query(
      "select table_name from information_schema.tables where table_schema = 'facetdb' and table_type = 'BASE TABLE' order by 1",
    );
    const rows: string[] = [];
    for (const table of tables) {
      const found = await world.client.query(
        `select t::text as row from facetdb."${String(table["table_name"])}" t`,
      );
      rows.push(...found.map((row) => `${String(table["table_name"])}: ${String(row["row"])}`));
    }
    return rows.join("\n");
  }

  const longWords = `${"x".repeat(SHOWN_WORDS_LENGTH - 10)}${TOKEN} and more words after it`;

  it.each([
    {
      case: "a 429",
      thrown: () =>
        new HttpError(
          429,
          `API rate limit exceeded for ${TOKEN} (${encodeURIComponent(TOKEN)}); Authorization: Basic ${b64(`octocat:${TOKEN}`)}; store ${STORE_URL}; pager ${PAGER_KEY}; model ${MODEL_KEY}`,
        ),
      said: `${ABOUT} is rate limited: the service it reads answered HTTP 429 in watch (HttpError: API rate limit exceeded for [hidden] ([hidden]); Authorization: Basic [hidden]; store [hidden]; pager [hidden]; model [hidden])`,
    },
    {
      case: "a 500",
      thrown: () =>
        new HttpError(
          500,
          JSON.stringify({
            message: "Server Error",
            url: `https://api.tracker.dev/v1/issues?access_token=${encodeURIComponent(TOKEN)}`,
            key: PAGER_KEY,
          }),
        ),
      said: `${ABOUT} failed in watch with HTTP 500 (HttpError: {"message":"Server Error","url":"https://api.tracker.dev/v1/issues?access_token=[hidden]","key":"[hidden]"})`,
    },
    {
      case: "a plain throw",
      thrown: () =>
        new TypeError(`Cannot read properties of undefined (reading 'items') with ${TOKEN}`),
      said: `${ABOUT} failed in watch (TypeError: Cannot read properties of undefined (reading 'items') with [hidden])`,
    },
    {
      case: "a cut message",
      thrown: () => new Error(longWords),
      said: `${ABOUT} failed in watch (Error: ${"x".repeat(SHOWN_WORDS_LENGTH - 10)}[hidden] a… (cut at ${SHOWN_WORDS_LENGTH} characters))`,
    },
  ])(
    "@timing $case: the line, the Sources page and Home say why; nothing secret reaches them or the store",
    async ({ thrown, said }) => {
      failure = thrown;
      const stop = new AbortController();
      const running = run(stop.signal);
      await serving(running);

      let pending = "";
      await until(async () => {
        pending = JSON.stringify(
          ((await call("GET", "/v1/config")) as { pending: unknown }).pending,
        );
        expect(pending).toContain(JSON.stringify(said).slice(1, -1));
      });
      const home = JSON.stringify(await call("GET", "/v1/home"));
      expect(home).toContain(JSON.stringify(said).slice(1, -1));

      stop.abort();
      const result = await running;
      expect(result.code, result.stderr).toBe(0);
      expect(result.stdout).toContain(`issues stopped: ${said}. The other sources keep running`);
      expect(watchCalls).toBeGreaterThan(0);
      const stored = await storeText();
      // The Source stopped alert is in the store, quoting the reason.
      expect(stored).toMatch(/alerts: .*source_stopped/);
      for (const text of [pending, home, result.stdout, result.stderr, stored]) {
        expectNoSecret(text);
      }
    },
  );

  it("@timing a studio backfill whose scan fails says why in its status and line, nothing secret", async () => {
    failure = () => new HttpError(429, `slow down, ${TOKEN}`);
    watchFails = false;
    const stop = new AbortController();
    const running = run(stop.signal);
    await serving(running);

    await call("POST", "/v1/sources/issues/backfill/estimate", {});
    let status = "";
    await until(async () => {
      status = JSON.stringify(await call("GET", "/v1/sources/issues/backfill"));
      expect(status).toContain('"state":"failed"');
    });
    const said = `${ABOUT} is rate limited: the service it reads answered HTTP 429 in scan (HttpError: slow down, [hidden])`;
    expect(status).toContain(said);

    stop.abort();
    const result = await running;
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain(said);
    for (const text of [status, result.stdout, result.stderr, await storeText()]) {
      expectNoSecret(text);
    }
  });
});
