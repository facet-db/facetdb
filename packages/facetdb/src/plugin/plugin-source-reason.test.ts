import { TEST_SECRET } from "@facetdb/postgres/testing";
import { hideSecrets, type SecretPart, secretParts, secretValueParts } from "@facetdb/server";
import { beforeEach, describe, expect, it } from "vitest";
import { actionCall, env, facetdb, noul, type ProjectConfig, sourceCall } from "../config/index.ts";
import { VERSION } from "../index.ts";
import {
  action,
  createPluginHost,
  createPluginSourceConnector,
  definePlugin,
  hostedSource,
  type Plugin,
  type PluginHost,
  PluginSourceFailed,
  READ_WORDS_LENGTH,
  type RecordStore,
  SHOWN_WORDS_LENGTH,
  SourceAccessLost,
  source,
  wordedByAdapter,
  z,
} from "./index.ts";

/**
 * A plugin source that fails says why, in its own words, with every secret blanked. The adapter's
 * words over the real plugin host and the hide (`hideSecrets` over the process's secrets in force,
 * with the plugin's own resolved secrets added, as the worker's `pluginHide` builds it): the forms
 * a secret takes in an error (as written, URL-encoded, base64 plain and in a Basic header, inside a
 * URL, inside JSON, split across the cut or by a line break), the error's own shape (a status of
 * any type, a hostile class name, escapes and line breaks, a thrown non-error, a message that
 * cannot be read, a cause never read), a 429 said as a rate limit, and a two-character secret. The
 * worker's wiring and every sink of these words (the printed line, the Sources page, Home, the
 * store, a studio backfill) are proven in `cli/commands/plugin-source-reason-worker.test.ts`.
 */

const ABOUT = "the plugin @facetdb/tracker (source issues of issues)";
/** The tracker's token: a `/`, a `+` and a `=` make its URL-encoded form differ from it. */
const TOKEN = "trk_s3cr3t/T0ken+Value=9";
/** A second plugin's key, with a quote and a backslash that JSON escapes. */
const PAGER_KEY = 'pg"key\\Secret-0042';
const STORE_PASSWORD = "St0re-Pa55word";
const STORE_URL = `postgres://store_login:${STORE_PASSWORD}@db-store.example.com:5432/facetdb?sslmode=require`;
const MODEL_KEY = "tsKeyModel0042XYZ";

const ENV = {
  FACETDB_SECRET: TEST_SECRET,
  DATABASE_URL: STORE_URL,
  TYPESAFE_API_KEY: MODEL_KEY,
  TRACKER_TOKEN: TOKEN,
  PAGER_KEY,
};

const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
const b64url = (text: string) => Buffer.from(text, "utf8").toString("base64url");

/**
 * The secrets in force the worker's hide holds for this config (`secretsOf`): the store's string
 * in parts, and the value of each secret variable (the session secret, the model key, both
 * plugins' secrets).
 */
function processParts(environment: Readonly<Record<string, string>>): readonly SecretPart[] {
  const values = ["FACETDB_SECRET", "TYPESAFE_API_KEY", "TRACKER_TOKEN", "PAGER_KEY"].map(
    (variable) => environment[variable] ?? "",
  );
  return [
    ...secretParts(environment["DATABASE_URL"] ?? ""),
    ...values.flatMap((value) => secretValueParts(value)),
  ];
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

/** What the plugin's read throws, set by each test. */
let failure: () => unknown;
/** Whether the plugin's watch throws `failure()` before it hands back its iterator. */
let watchThrows: boolean;

const tracker: Plugin = definePlugin({
  name: "tracker",
  version: "1.0.0",
  facetdb: "*",
  config: z.object({ token: z.secret() }),
  sources: {
    issues: source({
      config: z.object({ project: z.string() }),
      // Not a generator: a plain function, so it can throw before any iterator exists.
      watch: () => {
        if (watchThrows) {
          throw failure();
        }
        return (async function* () {})();
      },
      read: () => Promise.reject(failure()),
      scan: async function* () {},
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

const PROJECT_DIR = "/work/tracker-app";

function hostOf(config: ProjectConfig, environment: Readonly<Record<string, string>>) {
  return createPluginHost({
    config,
    env: environment,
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

const unused = () => Promise.reject(new Error("the store is not reached: the read fails first"));

/** A store the adapter never reaches: every test's read fails before anything is stored. */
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

/** The reach `pluginHide` gives: 16 code units for each of the longest secret's, and 16 more. */
const reachOf = (parts: readonly SecretPart[]) =>
  parts.reduce((longest, part) => Math.max(longest, part.text.length), 0) * 16 + 16;

/**
 * The adapter over the real host, worded through the hide over `processParts` (or `parts` when
 * given) with the secrets the adapter hands it added, as `pluginHide` does; `seen` keeps the
 * secrets each wording was handed, `read` the length of each text the hide was given. `gone`: the
 * host no longer has the plugin, as after a reload that took it out.
 */
async function adapterOf(
  given: {
    readonly env?: Readonly<Record<string, string>>;
    readonly parts?: readonly SecretPart[];
    readonly gone?: boolean;
  } = {},
) {
  const environment = given.env ?? ENV;
  const config = project();
  const host: PluginHost = await hostOf(config, environment);
  const issues = config.sources[0];
  if (issues === undefined) {
    throw new Error("the test config has the issues source");
  }
  const parts = given.parts ?? processParts(environment);
  const all = (secrets: Readonly<Record<string, string>>) => [
    ...parts,
    ...Object.values(secrets).flatMap((value) => secretValueParts(value)),
  ];
  const seen: Readonly<Record<string, string>>[] = [];
  const read: number[] = [];
  let contexts = 0;
  const adapter = createPluginSourceConnector({
    store: NO_STORE,
    name: "issues",
    hosted: hostedSource(host, config, issues, environment),
    // Gone: the read itself was handed its context, and the plugin was taken out while it ran.
    context: (signal) => {
      contexts += 1;
      return given.gone === true && contexts > 1
        ? host.contextFor("@facetdb/taken-out", signal)
        : host.contextFor("@facetdb/tracker", signal);
    },
    fields: ["id", "title"],
    clock: { now: () => 0, sleep: () => Promise.resolve() },
    cursors: { load: () => Promise.resolve(undefined), save: () => Promise.resolve() },
    cursorRun: "plugin-source:test",
    note: () => undefined,
    hide: {
      hide: (text, secrets) => {
        seen.push(secrets);
        read.push(text.length);
        return hideSecrets(text, all(secrets));
      },
      reach: (secrets) => reachOf(all(secrets)),
    },
  });
  return {
    adapter,
    seen,
    read,
    host,
    // What the adapter's own wording asks for: the tracker's context holds its token alone.
    reach: reachOf(all(host.contextFor("@facetdb/tracker", new AbortController().signal).secrets)),
  };
}

/** The words of a read that failed with `thrown`. */
async function wordsFor(thrown: unknown, given?: Parameters<typeof adapterOf>[0]) {
  failure = () => thrown;
  const { adapter } = await adapterOf(given);
  const failed = await adapter.intake(["k1"]).catch((error: unknown) => error);
  await adapter.close();
  expect(failed).toBeInstanceOf(Error);
  return failed as Error;
}

/** The plugin's own words as the adapter quotes them, after `failed in read (`. */
async function quoted(thrown: unknown, given?: Parameters<typeof adapterOf>[0]) {
  const { message } = await wordsFor(thrown, given);
  const opening = `${ABOUT} failed in read (`;
  expect(message.startsWith(opening), message).toBe(true);
  expect(message.endsWith(")"), message).toBe(true);
  return message.slice(opening.length, -1);
}

beforeEach(() => {
  failure = () => new Error("unset");
  watchThrows = false;
});

describe("a plugin's own words, every secret hidden (plugin-source-reason)", () => {
  it.each([
    ["as written", TOKEN],
    ["URL-encoded", encodeURIComponent(TOKEN)],
    [
      "URL-encoded with lower-case escapes",
      encodeURIComponent(TOKEN).replace(/%[0-9A-F]{2}/g, (hex) => hex.toLowerCase()),
    ],
    ["form-encoded", new URLSearchParams([["", TOKEN]]).toString().slice(1)],
    ["URL-encoded twice", encodeURIComponent(encodeURIComponent(TOKEN))],
    ["in base64", b64(TOKEN)],
    ["in base64url", b64url(TOKEN)],
    ["in a Basic header's base64 of user:token", b64(`octocat:${TOKEN}`)],
    ["in base64 after one byte", b64(`x${TOKEN}`)],
    ["in base64 after two bytes", b64(`xy${TOKEN}`)],
    [
      "with a zero-width character inside it",
      `${TOKEN.slice(0, 9)}${String.fromCodePoint(0x200b)}${TOKEN.slice(9)}`,
    ],
  ])("hides the plugin's token %s, the rest of its words kept", async (_form, written) => {
    const words = await quoted(new Error(`token ${written} rejected today`));
    expect(words).toBe("Error: token [hidden] rejected today");
  });

  it("hides the token inside an address, inside JSON the plugin quotes, and in a JWT's payload", async () => {
    const url = `https://api.tracker.dev/v1/issues?access_token=${encodeURIComponent(TOKEN)}&page=2`;
    expect(await quoted(new Error(`GET ${url} failed`))).toBe(
      "Error: GET https://api.tracker.dev/v1/issues?access_token=[hidden]&page=2 failed",
    );
    const body = JSON.stringify({ message: "Server Error", request: { url, key: PAGER_KEY } });
    expect(await quoted(new Error(body))).toBe(
      'Error: {"message":"Server Error","request":{"url":"https://api.tracker.dev/v1/issues?access_token=[hidden]&page=2","key":"[hidden]"}}',
    );
    const header = b64url(JSON.stringify({ alg: "none" }));
    const payload = b64url(JSON.stringify({ sub: "octocat", tok: TOKEN }));
    expect(await quoted(new Error(`bearer ${header}.${payload}.sig refused`))).toBe(
      `Error: bearer ${header}.[hidden].sig refused`,
    );
    // An encoding inside an address's path: the run of address characters that holds it goes.
    expect(await quoted(new Error(`GET /v1/keys/${b64url(`k:${TOKEN}`)} failed`))).toBe(
      "Error: GET [hidden] failed",
    );
  });

  it("hides every secret the process knows: a second plugin's key, the store's string, the model key", async () => {
    const said = await quoted(
      new Error(
        `pager ${PAGER_KEY}; store ${STORE_URL}; password ${STORE_PASSWORD}; model ${MODEL_KEY}`,
      ),
    );
    expect(said).toBe("Error: pager [hidden]; store [hidden]; password [hidden]; model [hidden]");
  });

  it("reads the plugin's own secrets from its context alone: exactly the ones the host resolved for it", async () => {
    failure = () => new Error(`token ${TOKEN}`);
    const { adapter, seen, host } = await adapterOf();
    await adapter.intake(["k1"]).catch(() => undefined);
    await adapter.close();
    expect(seen.length).toBeGreaterThan(0);
    for (const secrets of seen) {
      // The tracker's own: never the pager's, never anything else of the environment.
      expect(secrets).toEqual({ token: TOKEN });
      expect(secrets).toEqual(
        host.contextFor("@facetdb/tracker", new AbortController().signal).secrets,
      );
    }
    // With no other secret in force, the context's own still hides the token.
    expect(
      await quoted(new Error(`token ${b64(`octocat:${TOKEN}`)} ${TOKEN}`), { parts: [] }),
    ).toBe("Error: token [hidden] [hidden]");
  });

  it("hides before it cuts: a token the bound falls inside leaks no half of it", async () => {
    const before = SHOWN_WORDS_LENGTH - 10;
    const words = await quoted(new Error(`${"x".repeat(before)}${TOKEN} and more words after it`));
    // Cut first, the first ten characters of the token would have stood at the end.
    expect(words).not.toContain(TOKEN.slice(0, 10));
    expect(words).not.toContain(TOKEN.slice(0, 4));
    expect(words).toBe(
      `Error: ${"x".repeat(before)}[hidden] a… (cut at ${SHOWN_WORDS_LENGTH} characters)`,
    );
  });

  it("bounds the words before any hide: a megabyte of them is worded in four hides of bounded text", async () => {
    failure = () => new Error("/".repeat(1_048_576));
    const { adapter, read, reach } = await adapterOf();
    const failed = await adapter.intake(["k1"]).catch((error: unknown) => error);
    await adapter.close();
    // The class name, the words, the words on one line, and the words without their spaces.
    expect(read.length).toBeLessThanOrEqual(4);
    for (const length of read) {
      expect(length).toBeLessThanOrEqual(READ_WORDS_LENGTH + reach);
    }
    expect((failed as Error).message).toBe(
      `${ABOUT} failed in read (Error: ${"/".repeat(SHOWN_WORDS_LENGTH)}… (cut at ${SHOWN_WORDS_LENGTH} characters))`,
    );
  });

  it("leaves no part of a secret the first cut falls inside, however the words pad it", async () => {
    const { reach } = await adapterOf();
    const limit = READ_WORDS_LENGTH + reach;
    const cut = `… (cut at ${SHOWN_WORDS_LENGTH} characters)`;
    // Spaces collapse to nothing on one line, so whatever the first cut kept would be shown.
    const spaced = `${" ".repeat(limit - 10)}${TOKEN} and more words after it`;
    expect(await quoted(new Error(spaced))).toBe(`Error: ${cut}`);
    // The head of the token padded with format characters across the cut, as a hostile service
    // could write it: the characters that are taken out count for nothing in the tail let go.
    const padded = `${" ".repeat(limit - 200)}${TOKEN.slice(0, 5)}${String.fromCodePoint(0x200b).repeat(400)}${TOKEN.slice(5)}`;
    expect(await quoted(new Error(padded))).toBe(`Error: ${cut}`);
    // Words before the secret are kept past the tail let go (`reach` characters shown), the head
    // of the secret is not.
    const worded = `${"w ".repeat(reach + 200)}${" ".repeat(limit - 10 - 2 * (reach + 200))}${TOKEN}`;
    const words = await quoted(new Error(worded));
    expect(words).toBe(`Error: ${"w ".repeat(150)}${cut}`);
    expect(words).not.toContain(TOKEN.slice(0, 4));
  });

  it("words a watch that throws before it hands back its iterator", async () => {
    failure = () => new Error(`no iterator for ${TOKEN}\nsecond line`);
    watchThrows = true;
    const { adapter } = await adapterOf();
    const failed = await adapter
      .watch()
      [Symbol.asyncIterator]()
      .next()
      .catch((error: unknown) => error);
    await adapter.close();
    expect(failed).toBeInstanceOf(PluginSourceFailed);
    expect(wordedByAdapter(failed)).toBe(true);
    expect((failed as Error).message).toBe(
      `${ABOUT} failed in watch (Error: no iterator for [hidden] second line)`,
    );
  });

  it("hides with the process's secrets alone when the host no longer has the plugin", async () => {
    failure = () => new Error(`token ${TOKEN} refused`);
    const failed = await wordsFor(failure(), { gone: true });
    expect(failed.message).toBe(`${ABOUT} failed in read (Error: token [hidden] refused)`);
  });

  it("withholds words that split a secret with a line break or a space", async () => {
    for (const split of [
      `${TOKEN.slice(0, 9)}\n${TOKEN.slice(9)}`,
      `${TOKEN.slice(0, 9)} ${TOKEN.slice(9)}`,
    ]) {
      const words = await quoted(new Error(`token ${split} refused`));
      expect(words).toBe(
        "Error: its words are not shown, as a secret in them is split by a space or a line break",
      );
    }
    // Base64 wrapped as a mail body wraps it, at 16 characters here.
    const wrapped = b64(`octocat:${TOKEN}`).replace(/.{16}/g, "$&\r\n");
    expect(await quoted(new Error(`Basic ${wrapped}`))).toBe(
      "Error: its words are not shown, as a secret in them is split by a space or a line break",
    );
  });

  it("says a 429 as a rate limit, any other status beside the failure, and a 401 apart from lost access", async () => {
    expect((await wordsFor(new HttpError(429, "API rate limit exceeded"))).message).toBe(
      `${ABOUT} is rate limited: the service it reads answered HTTP 429 in read (HttpError: API rate limit exceeded)`,
    );
    expect((await wordsFor(new HttpError(500, "Server Error"))).message).toBe(
      `${ABOUT} failed in read with HTTP 500 (HttpError: Server Error)`,
    );
    const coded = Object.assign(new Error("Service Unavailable"), { statusCode: 503 });
    expect((await wordsFor(coded)).message).toBe(
      `${ABOUT} failed in read with HTTP 503 (Error: Service Unavailable)`,
    );
    const unauthorized = await wordsFor(new HttpError(401, "Bad credentials"));
    expect(unauthorized).toBeInstanceOf(PluginSourceFailed);
    expect(unauthorized.message).toBe(
      `${ABOUT} failed in read with HTTP 401 (HttpError: Bad credentials)`,
    );
    expect((await wordsFor(new HttpError(403, "secondary rate limit"))).message).toBe(
      `${ABOUT} failed in read with HTTP 403 (HttpError: secondary rate limit)`,
    );
    // A refused credential the plugin says as one keeps FacetDB's words, its own never shown.
    const lost = await wordsFor(
      Object.assign(new SourceAccessLost(`token ${TOKEN} revoked`), { status: 401 }),
    );
    expect(lost.name).toBe("SourceAccessLost");
    expect(lost.message).toBe(
      `${ABOUT} lost access: the service it reads refused its credential in read; check the variable TRACKER_TOKEN and the rights granted to it`,
    );
  });

  it("shows a status only when it is a whole number from 100 to 599, and survives one that throws", async () => {
    for (const status of ["429", 429.5, Number.NaN, 99, 600, { valueOf: () => 429 }, null]) {
      const words = await wordsFor(Object.assign(new Error("slow down"), { status }));
      expect(words.message).toBe(`${ABOUT} failed in read (Error: slow down)`);
    }
    const throwing = new Error("slow down");
    Object.defineProperty(throwing, "status", {
      get() {
        throw new Error(`status getter quoting ${TOKEN}`);
      },
    });
    expect((await wordsFor(throwing)).message).toBe(`${ABOUT} failed in read (Error: slow down)`);
  });

  it("names a class only when it is an identifier no secret is in, at most 64 characters", async () => {
    const named = (name: string) => Object.assign(new Error("slow down"), { name });
    expect(await quoted(named("Http\nError\u001b[2J"))).toBe("slow down");
    expect(await quoted(named(MODEL_KEY))).toBe("slow down");
    expect(await quoted(named("A".repeat(65)))).toBe("slow down");
    expect(await quoted(named("A".repeat(64)))).toBe(`${"A".repeat(64)}: slow down`);
    class RateLimited extends Error {}
    expect(await quoted(new RateLimited("slow down"))).toBe("RateLimited: slow down");
    class Renamed extends Error {}
    Object.defineProperty(Renamed, "name", { value: `bad name ${TOKEN}` });
    expect(await quoted(new Renamed("slow down"))).toBe("Error: slow down");
  });

  it("puts the words on one line: no escape, control, format or line-break character", async () => {
    const [esc, bell, nul, override, lineSeparator] = [0x1b, 0x07, 0x00, 0x202e, 0x2028].map(
      (code) => String.fromCodePoint(code),
    );
    const words = await quoted(
      new Error(
        `${esc}[31mred${esc}[0m\nsecond line\r\n${override}evil${lineSeparator}after${esc}]0;title${bell} end${nul}`,
      ),
    );
    expect(words).toBe("Error: red second line evil after end");
    expect(await quoted(new Error(`a lone ${String.fromCharCode(0xd800)} surrogate`))).toBe(
      `Error: a lone ${String.fromCodePoint(0xfffd)} surrogate`,
    );
  });

  it("words a thrown value that is not an error, and an error whose message cannot be read", async () => {
    expect(await quoted(`boom ${TOKEN}`)).toBe("boom [hidden]");
    expect(await quoted("")).toBe("it threw an empty text");
    expect(await quoted(42)).toBe("it threw 42, not an error");
    expect(await quoted(undefined)).toBe("it threw undefined, not an error");
    expect(await quoted(null)).toBe("it threw null, not an error");
    expect(await quoted(Symbol("s"))).toBe("it threw a symbol, not an error");
    expect(await quoted({ nothing: TOKEN })).toBe(
      "it threw an object that is not an error, with no message",
    );
    expect((await wordsFor({ status: 503, message: `busy ${TOKEN}` })).message).toBe(
      `${ABOUT} failed in read with HTTP 503 (busy [hidden])`,
    );
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error(`trap quoting ${TOKEN}`);
        },
        getPrototypeOf() {
          throw new Error(`trap quoting ${TOKEN}`);
        },
      },
    );
    expect(await quoted(hostile)).toBe("it threw an object that is not an error, with no message");
    const unreadable = Object.assign(new Error("unused"), { name: "FetchError" });
    Object.defineProperty(unreadable, "message", {
      get() {
        throw new Error(`getter quoting ${TOKEN}`);
      },
    });
    expect(await quoted(unreadable)).toBe("FetchError, with no message");
    expect(await quoted(Object.assign(new Error(""), { name: "FetchError" }))).toBe(
      "FetchError, with no message",
    );
  });

  it("never reads a cause or an AggregateError's errors", async () => {
    const caused = new Error("outer words", { cause: new Error("CAUSE-MARK in the cause") });
    expect(await quoted(caused)).toBe("Error: outer words");
    const several = new AggregateError([new Error("AGG-MARK in a member")], "several failed");
    expect(await quoted(several)).toBe("AggregateError: several failed");
  });

  it("hides a two-character secret only where it stands as a word of its own, so other words stay", async () => {
    const short = { ...ENV, TRACKER_TOKEN: "ab" };
    expect(
      await quoted(new Error("token ab refused; about abc and dab, (ab)"), { env: short }),
    ).toBe("Error: token [hidden] refused; about abc and dab, ([hidden])");
    // In a Basic header too, where the encoding of the whole header is read.
    expect(await quoted(new Error(`Basic ${b64("octocat:ab")} refused`), { env: short })).toBe(
      "Error: Basic [hidden] refused",
    );
  });
});
