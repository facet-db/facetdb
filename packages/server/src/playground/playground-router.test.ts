import type { Answer, ModelProvider, ProviderRequest, ProviderResponse } from "@facetdb/core";
import { FakeClock } from "@facetdb/core/testing";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { folderImports } from "../testing/imports.ts";
import { createMemoryBudget, createMemoryRuns, type PlaygroundRuns } from "./limits.ts";
import { PLAYGROUND_BODY_MAX_BYTES, playgroundRouter } from "./router.ts";
import {
  createPlaygroundService,
  PLAYGROUND_LIMIT_WORDS,
  PLAYGROUND_MODEL,
  PLAYGROUND_RUN_TTL_MS,
  PLAYGROUND_WORDS,
  type PlaygroundService,
  runFullWords,
} from "./service.ts";
import { importVisitorSecret, secondsToMidnightUtc } from "./visitor.ts";

/**
 * The playground's two routes over its service, with a handwritten provider and the in-memory
 * limits. Every string a visitor gives (records, the question, header values) and every name the
 * model answers with carries a marker; after every test, on whatever path it took, no line given to
 * the log or the console holds a marker or the visitor's address.
 */

const NOON = Date.UTC(2026, 10, 20, 12, 0, 0);
const SECRET = await importVisitorSecret(crypto.getRandomValues(new Uint8Array(32)));

const MARK = "ZQXMARK";
const marked = (what: string) => `${MARK}-${what}`;

const ADDRESS = "203.0.113.7";
const OTHER_ADDRESS = "198.51.100.9";

const noul = {
  type: "noul",
  instructions: marked("Is the customer asking for a refund?"),
  criteria: { true: marked("asks for money back"), false: marked("asks about something else") },
};
const choice = {
  type: "choice",
  instructions: marked("Which team should read this?"),
  options: [
    { name: marked("billing"), description: marked("about a bill") },
    { name: marked("shipping"), description: marked("about a delivery") },
  ],
};

/** `count` records, pasted lines and CSV rows in turn. */
function records(count: number): (string | Record<string, string>)[] {
  return Array.from({ length: count }, (_, position) =>
    position % 2 === 0
      ? marked(`pasted line ${position}`)
      : { [marked("subject")]: marked(`row ${position}`), body: marked("please refund me") },
  );
}

/**
 * Answers every question with its own (marked) names; told to, it throws where the real client
 * throws (a 200 it could not read, whose message carries what it was sent) or names another model.
 */
class ScriptedProvider implements ModelProvider {
  requests = 0;
  failure: "throws" | "another-model" | undefined;

  ask(request: ProviderRequest): Promise<ProviderResponse> {
    this.requests += 1;
    if (this.failure === "throws") {
      return Promise.reject(
        Object.assign(new Error(`unreadable answer to ${JSON.stringify(request)}`), {
          name: "ResponseShapeError",
        }),
      );
    }
    const [question] = request.questions;
    const answer: Answer =
      question?.type === "choice"
        ? { type: "choice", top: question.options[1]?.name ?? "", probabilities: [0.05, 0.95] }
        : { type: "noul", probability: 0.95 };
    return Promise.resolve({
      model: this.failure === "another-model" ? marked("jev-0.1.0") : PLAYGROUND_MODEL,
      answers: { answer },
      usage: { inputTokens: 12, outputTokens: 1 },
    });
  }
}

type World = {
  readonly router: Hono;
  readonly clock: FakeClock;
  readonly provider: ScriptedProvider;
  /** The address the caller's `addressOf` gives for the next request; undefined is none. */
  readonly visitor: { address: string | undefined };
  /** The service calls the router made, by name. */
  readonly heard: string[];
};

let logs: string[];
let consoleSpies: MockInstance[];

beforeEach(() => {
  logs = [];
  consoleSpies = (["error", "warn", "log", "info", "debug"] as const).map((method) =>
    vi.spyOn(console, method).mockImplementation(() => undefined),
  );
});

afterEach(() => {
  // Whatever path the test took, the error path included: nothing of a request in a log line.
  const printed = consoleSpies.flatMap((spy) =>
    spy.mock.calls.map((call) => call.map(String).join(" ")),
  );
  const seen = JSON.stringify({ logs, printed });
  expect(seen).not.toContain(MARK);
  for (const address of [ADDRESS, OTHER_ADDRESS]) {
    expect(seen).not.toContain(address);
  }
  for (const spy of consoleSpies) {
    spy.mockRestore();
  }
});

function world(
  options: { readonly dailyTokens?: number; readonly runs?: PlaygroundRuns } = {},
): World {
  const clock = new FakeClock(NOON);
  const provider = new ScriptedProvider();
  const visitor: { address: string | undefined } = { address: ADDRESS };
  const heard: string[] = [];
  const service = createPlaygroundService({
    provider,
    clock,
    log: (line) => logs.push(line),
    runs: options.runs ?? createMemoryRuns(),
    budget: createMemoryBudget(),
    ...(options.dailyTokens === undefined ? {} : { dailyTokens: options.dailyTokens }),
    visitorSecret: SECRET,
  });
  const counted: PlaygroundService = {
    openRun: (address) => {
      heard.push("openRun");
      return service.openRun(address);
    },
    answerPart: (part) => {
      heard.push("answerPart");
      return service.answerPart(part);
    },
  };
  const router = playgroundRouter({
    service: counted,
    addressOf: () => visitor.address,
    log: (line) => logs.push(line),
  });
  return { router, clock, provider, visitor, heard };
}

type Sent = {
  readonly status: number;
  readonly retryAfter: string | null;
  readonly json: Record<string, unknown>;
};

/**
 * A request from the visitor's browser on the playground's page, with marked header values a log
 * must never hear. `contentType: null` sends none.
 */
async function send(
  router: Hono,
  path: string,
  options: {
    readonly method?: string;
    readonly body?: string | Uint8Array | ReadableStream<Uint8Array> | null;
    readonly contentType?: string | null;
    readonly headers?: Readonly<Record<string, string>>;
  } = {},
): Promise<Sent> {
  const method = options.method ?? "POST";
  const headers: Record<string, string> = {
    "user-agent": marked("browser"),
    "x-forwarded-for": ADDRESS,
    ...options.headers,
  };
  const contentType = options.contentType === undefined ? "application/json" : options.contentType;
  if (contentType !== null) {
    headers["content-type"] = contentType;
  }
  const body =
    method === "GET" || method === "HEAD"
      ? undefined
      : options.body === undefined
        ? "{}"
        : options.body;
  const response = await router.request(
    new Request(`https://facetdb.example${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body }),
      ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
    } as RequestInit),
  );
  // Same origin: no response ever carries a CORS header.
  expect([...response.headers.keys()].filter((name) => name.startsWith("access-control-"))).toEqual(
    [],
  );
  return {
    status: response.status,
    retryAfter: response.headers.get("retry-after"),
    json: (await response.json()) as Record<string, unknown>,
  };
}

/**
 * A refusal in the one shape, `{ error: { code, message, fix } }` and nothing else, never echoing a
 * marker, and with `retry-after` exactly when it is a limit's 429.
 */
function expectRefusal(sent: Sent, status: number, code: string, message?: string): void {
  expect(sent.status).toBe(status);
  expect(Object.keys(sent.json)).toEqual(["error"]);
  const { error } = sent.json as {
    readonly error: { readonly code: unknown; readonly message: unknown; readonly fix: unknown };
  };
  expect(Object.keys(error).sort()).toEqual(["code", "fix", "message"]);
  expect(error.code).toBe(code);
  expect(typeof error.message).toBe("string");
  expect(typeof error.fix).toBe("string");
  if (message !== undefined) {
    expect(error.message).toBe(message);
  }
  expect(JSON.stringify(sent.json)).not.toContain(MARK);
  if (status === 429) {
    expect(sent.retryAfter).toMatch(/^[1-9]\d*$/);
  } else {
    expect(sent.retryAfter).toBeNull();
  }
}

async function openRun(router: Hono): Promise<string> {
  const sent = await send(router, "/runs");
  expect(sent.status).toBe(201);
  return (sent.json as { id: string }).id;
}

function partJson(part: unknown): string {
  return JSON.stringify(part);
}

const sendPart = (router: Hono, runId: string, part: unknown) =>
  send(router, `/runs/${runId}/parts`, { body: partJson(part) });

/** A body of `size` bytes delivered `chunk` bytes a read; `pulls` and `cancelled` show how far it was read. */
function streamed(
  bytes: Uint8Array,
  chunk: number,
  options: { readonly slow?: boolean } = {},
): { readonly stream: ReadableStream<Uint8Array>; pulls(): number; cancelled(): boolean } {
  let at = 0;
  let pulls = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        pulls += 1;
        if (options.slow === true) {
          // A visitor sending a byte at a time: each chunk waits for the event loop to come round.
          await new Promise((resolve) => setImmediate(resolve));
        }
        if (at >= bytes.byteLength) {
          controller.close();
          return;
        }
        controller.enqueue(bytes.slice(at, at + chunk));
        at += chunk;
      },
      cancel() {
        cancelled = true;
      },
    },
    // Nothing is pulled before the router reads.
    { highWaterMark: 0 },
  );
  return { stream, pulls: () => pulls, cancelled: () => cancelled };
}

/** A valid part of `count` records, padded with JSON whitespace to exactly `size` bytes. */
function partOfSize(size: number, count = 1): Uint8Array {
  const json = partJson({ question: noul, records: records(count) });
  const bytes = new TextEncoder().encode(json);
  expect(bytes.byteLength).toBeLessThan(size);
  const padded = new Uint8Array(size).fill(0x20);
  padded.set(bytes);
  return padded;
}

describe("POST /runs and POST /runs/<id>/parts (playground-router)", () => {
  it("opens a run with its id and room, and answers each part's rows", async () => {
    const w = world();
    const opened = await send(w.router, "/runs");
    expect(opened.status).toBe(201);
    expect(opened.json).toEqual({ id: expect.stringMatching(/^20261120-[0-9a-f]{32}$/), room: 50 });
    const runId = (opened.json as { id: string }).id;

    const first = await sendPart(w.router, runId, { question: noul, records: records(2) });
    expect(first).toMatchObject({ status: 200, retryAfter: null });
    expect(first.json).toEqual({
      rows: [0, 1].map((index) => ({
        index,
        cut: false,
        kind: "answered",
        answer: { type: "noul", probability: 0.95 },
        decision: { kind: "yes" },
      })),
    });

    const second = await sendPart(w.router, runId, { question: noul, records: ["", "a line"] });
    expect(second.json).toEqual({
      rows: [
        { index: 2, cut: false, kind: "empty" },
        expect.objectContaining({ index: 3, kind: "answered" }),
      ],
    });
  });

  it("answers a choice with the probabilities and pick in the question's names", async () => {
    const w = world();
    const runId = await openRun(w.router);
    const sent = await sendPart(w.router, runId, { question: choice, records: records(1) });
    expect(sent.json).toEqual({
      rows: [
        {
          index: 0,
          cut: false,
          kind: "answered",
          answer: {
            type: "choice",
            probabilities: [
              { name: marked("billing"), probability: 0.05 },
              { name: marked("shipping"), probability: 0.95 },
            ],
            pick: marked("shipping"),
            confidence: expect.any(Number),
          },
          decision: { kind: "pick", value: marked("shipping") },
        },
      ],
    });
  });

  it("takes a run's body, if any, without reading it as anything", async () => {
    const w = world();
    expect((await send(w.router, "/runs", { body: "not json at all" })).status).toBe(201);
    expect((await send(w.router, "/runs", { body: null })).status).toBe(201);
  });
});

describe("a body past 150 KB", () => {
  it("is taken at exactly 150 KB, declared or not", async () => {
    const w = world();
    const runId = await openRun(w.router);
    const atCap = partOfSize(PLAYGROUND_BODY_MAX_BYTES);
    const declared = await send(w.router, `/runs/${runId}/parts`, {
      body: atCap,
      headers: { "content-length": String(PLAYGROUND_BODY_MAX_BYTES) },
    });
    expect(declared.status).toBe(200);
    const growing = streamed(atCap, 16 * 1024);
    expect((await send(w.router, `/runs/${runId}/parts`, { body: growing.stream })).status).toBe(
      200,
    );
  });

  it("is refused 413 by its declared length, before a byte is read, on both routes", async () => {
    const w = world();
    const runId = await openRun(w.router);
    for (const path of ["/runs", `/runs/${runId}/parts`]) {
      const body = streamed(partOfSize(PLAYGROUND_BODY_MAX_BYTES + 1), 16 * 1024);
      const sent = await send(w.router, path, {
        body: body.stream,
        headers: { "content-length": String(PLAYGROUND_BODY_MAX_BYTES + 1) },
      });
      expectRefusal(sent, 413, "body_too_large");
      expect(body.pulls(), path).toBe(0);
    }
    expect(w.heard).toEqual(["openRun"]);
    expect(w.provider.requests).toBe(0);
  });

  it("is refused 413 one byte over with no length declared, and never parsed", async () => {
    const w = world();
    const runId = await openRun(w.router);
    for (const path of ["/runs", `/runs/${runId}/parts`]) {
      const body = streamed(partOfSize(PLAYGROUND_BODY_MAX_BYTES + 1), 16 * 1024);
      expectRefusal(await send(w.router, path, { body: body.stream }), 413, "body_too_large");
    }
    expect(w.heard).toEqual(["openRun"]);
  });

  it("is refused 413 as it grows past the cap, its stream cancelled there, on both routes", async () => {
    const w = world();
    const runId = await openRun(w.router);
    const endless = new Uint8Array(4 * 1024 * 1024).fill(0x20);
    for (const path of ["/runs", `/runs/${runId}/parts`]) {
      const body = streamed(endless, 16 * 1024);
      expectRefusal(await send(w.router, path, { body: body.stream }), 413, "body_too_large");
      // 150 KB is 9.4 chunks of 16 KB: the tenth passes the cap and nothing after it is pulled.
      expect(body.pulls(), path).toBe(10);
      expect(body.cancelled(), path).toBe(true);
    }
    expect(w.heard).toEqual(["openRun"]);
  });

  it("is refused 413 when its declared length understates it", async () => {
    const w = world();
    const runId = await openRun(w.router);
    const body = streamed(new Uint8Array(1024 * 1024).fill(0x20), 16 * 1024);
    const sent = await send(w.router, `/runs/${runId}/parts`, {
      body: body.stream,
      headers: { "content-length": "100" },
    });
    expectRefusal(sent, 413, "body_too_large");
    expect(body.pulls()).toBe(10);
    expect(w.heard).toEqual(["openRun"]);
  });

  it("is refused 413 when it arrives slowly, at the chunk that passes the cap", async () => {
    const w = world();
    const runId = await openRun(w.router);
    const body = streamed(new Uint8Array(1024 * 1024).fill(0x20), 4 * 1024, { slow: true });
    expectRefusal(
      await send(w.router, `/runs/${runId}/parts`, { body: body.stream }),
      413,
      "body_too_large",
    );
    // 150 KB is 37.5 chunks of 4 KB: the 38th passes the cap.
    expect(body.pulls()).toBe(38);
    expect(body.cancelled()).toBe(true);
    expect(w.heard).toEqual(["openRun"]);
  });
});

describe("every refusal, in the error shape and the playground's words", () => {
  it("refuses a part of 11 records, or of none, 400 with the service's words", async () => {
    const w = world();
    const runId = await openRun(w.router);
    for (const count of [11, 0]) {
      expectRefusal(
        await sendPart(w.router, runId, { question: noul, records: records(count) }),
        400,
        "part_size",
        PLAYGROUND_WORDS.partSize,
      );
    }
    expect(w.provider.requests).toBe(0);
  });

  it("refuses the 51st record of a run 409, and says the room left", async () => {
    const w = world();
    const runId = await openRun(w.router);
    for (let part = 0; part < 5; part += 1) {
      expect(
        (await sendPart(w.router, runId, { question: noul, records: records(10) })).status,
      ).toBe(200);
    }
    expectRefusal(
      await sendPart(w.router, runId, { question: noul, records: records(1) }),
      409,
      "run_full",
      runFullWords(0),
    );
  });

  it("refuses a second question in a run 409, and two questions in a body 400", async () => {
    const w = world();
    const runId = await openRun(w.router);
    expect((await sendPart(w.router, runId, { question: noul, records: records(1) })).status).toBe(
      200,
    );
    expectRefusal(
      await sendPart(w.router, runId, { question: choice, records: records(1) }),
      409,
      "second_question",
      PLAYGROUND_WORDS.secondQuestion,
    );
    expectRefusal(
      await sendPart(w.router, runId, { questions: [noul, choice], records: records(1) }),
      400,
      "invalid_body",
    );
    expectRefusal(
      await sendPart(w.router, runId, { question: [noul, choice], records: records(1) }),
      400,
      "invalid_question",
      PLAYGROUND_WORDS.question,
    );
  });

  it("refuses a malformed body 400, a body not declared JSON 415, and another site's page 403", async () => {
    const w = world();
    const runId = await openRun(w.router);
    const path = `/runs/${runId}/parts`;
    for (const body of [
      marked("not json"),
      `{"question": ${JSON.stringify(noul)}, "records": [`,
      "[]",
      "null",
      partJson({ question: noul, records: records(1), model: marked("jev-2") }),
      partJson({ question: noul }),
      partJson({ question: noul, records: marked("a line") }),
    ]) {
      expectRefusal(await send(w.router, path, { body }), 400, "invalid_body");
    }
    // Not UTF-8.
    expectRefusal(
      await send(w.router, path, { body: new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]) }),
      400,
      "invalid_body",
    );
    for (const bad of [[{ [marked("subject")]: 7 }], [null], [[marked("nested")]]]) {
      expectRefusal(
        await sendPart(w.router, runId, { question: noul, records: bad }),
        400,
        "invalid_records",
        PLAYGROUND_WORDS.records,
      );
    }
    expectRefusal(
      await sendPart(w.router, runId, {
        question: { type: "noul", instructions: marked("x".repeat(600)) },
        records: records(1),
      }),
      400,
      "invalid_question",
      PLAYGROUND_WORDS.instructions,
    );

    for (const route of ["/runs", path]) {
      const body = partJson({ question: noul, records: records(1) });
      for (const contentType of [null, "text/plain", "application/x-www-form-urlencoded"]) {
        expectRefusal(
          await send(w.router, route, { body: new TextEncoder().encode(body), contentType }),
          415,
          "json_only",
        );
      }
      for (const site of ["cross-site", "same-site"]) {
        expectRefusal(
          await send(w.router, route, { body, headers: { "sec-fetch-site": site } }),
          403,
          "other_site",
        );
      }
      // The page itself, and the address bar, are let through.
      expect(
        (await send(w.router, route, { body, headers: { "sec-fetch-site": "same-origin" } }))
          .status,
      ).not.toBe(403);
    }
    expect(w.provider.requests).toBe(1);
  });

  it("refuses the third run of a day 429 with the service's sentence and the seconds to midnight UTC", async () => {
    const w = world();
    await openRun(w.router);
    await openRun(w.router);
    const third = await send(w.router, "/runs");
    expectRefusal(third, 429, "runs_used", PLAYGROUND_LIMIT_WORDS.runs);
    expect(third.retryAfter).toBe(String(secondsToMidnightUtc(NOON)));
    expect(third.retryAfter).toBe("43200");

    // Another visitor still opens theirs.
    w.visitor.address = OTHER_ADDRESS;
    expect((await send(w.router, "/runs")).status).toBe(201);
  });

  it("refuses a part past the day's total 429 with the service's sentence and the seconds to midnight UTC", async () => {
    const w = world({ dailyTokens: 10 });
    const runId = await openRun(w.router);
    // Five minutes on, inside the run's ten: the seconds are counted from the part, not the run.
    w.clock.advance(5 * 60 * 1000);
    const sent = await sendPart(w.router, runId, { question: noul, records: records(1) });
    expectRefusal(sent, 429, "day_spent", PLAYGROUND_LIMIT_WORDS.tokens);
    expect(sent.retryAfter).toBe(String(secondsToMidnightUtc(NOON + 5 * 60 * 1000)));
    expect(sent.retryAfter).toBe("42900");
    expect(w.provider.requests).toBe(0);
  });

  it("refuses an expired run 410, and another visitor's run or no such run 404 alike", async () => {
    const w = world();
    const runId = await openRun(w.router);

    w.visitor.address = OTHER_ADDRESS;
    const foreign = await sendPart(w.router, runId, { question: noul, records: records(1) });
    expectRefusal(foreign, 404, "run_unknown", PLAYGROUND_WORDS.unknown);
    const none = await sendPart(w.router, `20261120-${"0".repeat(32)}`, {
      question: noul,
      records: records(1),
    });
    expect(none.json).toEqual(foreign.json);
    expectRefusal(
      await sendPart(w.router, marked("run"), { question: noul, records: records(1) }),
      404,
      "run_unknown",
    );

    w.visitor.address = ADDRESS;
    w.clock.advance(PLAYGROUND_RUN_TTL_MS);
    expectRefusal(
      await sendPart(w.router, runId, { question: noul, records: records(1) }),
      410,
      "run_expired",
      PLAYGROUND_WORDS.expired,
    );
    expect(w.provider.requests).toBe(0);
  });

  it("refuses a request with no address 400 on both routes", async () => {
    const w = world();
    const runId = await openRun(w.router);
    w.visitor.address = undefined;
    expectRefusal(await send(w.router, "/runs"), 400, "no_address", PLAYGROUND_WORDS.address);
    expectRefusal(
      await sendPart(w.router, runId, { question: noul, records: records(1) }),
      400,
      "no_address",
      PLAYGROUND_WORDS.address,
    );
  });

  it("answers a failed model call, and another model's name, 502, and the run's other parts are still answered", async () => {
    const w = world();
    const runId = await openRun(w.router);
    expect((await sendPart(w.router, runId, { question: noul, records: records(10) })).status).toBe(
      200,
    );

    w.provider.failure = "throws";
    expectRefusal(
      await sendPart(w.router, runId, { question: noul, records: records(10) }),
      502,
      "model_failed",
      PLAYGROUND_WORDS.model,
    );
    w.provider.failure = "another-model";
    expectRefusal(
      await sendPart(w.router, runId, { question: noul, records: records(2) }),
      502,
      "model_failed",
      PLAYGROUND_WORDS.model,
    );

    w.provider.failure = undefined;
    const after = await sendPart(w.router, runId, { question: noul, records: records(3) });
    expect(after.status).toBe(200);
    expect((after.json as { rows: unknown[] }).rows).toHaveLength(3);
    expect(logs.some((line) => line.includes("ResponseShapeError"))).toBe(true);
  });

  it("answers a failure on our side 500 in fixed words, and logs only the error's class name", async () => {
    const inner = createMemoryRuns();
    const runs: PlaygroundRuns = {
      open: (opening) => inner.open(opening),
      take: () => Promise.reject(new TypeError(marked(`the store could not take ${ADDRESS}`))),
      giveBack: (giving) => inner.giveBack(giving),
      expire: (now) => inner.expire(now),
    };
    const w = world({ runs });
    const runId = await openRun(w.router);
    expectRefusal(
      await sendPart(w.router, runId, { question: noul, records: records(1) }),
      500,
      "internal_error",
    );
    expect(logs).toEqual(["playground: a request failed (TypeError)"]);
  });

  it("answers any other method or path 404 in the shape, a preflight with no CORS header", async () => {
    const w = world();
    const runId = await openRun(w.router);
    for (const [method, path] of [
      ["GET", "/runs"],
      ["OPTIONS", "/runs"],
      ["OPTIONS", `/runs/${runId}/parts`],
      ["PUT", `/runs/${runId}/parts`],
      ["POST", `/runs/${runId}`],
      ["POST", "/"],
    ] as const) {
      expectRefusal(
        await send(w.router, path, {
          method,
          headers: { origin: "https://elsewhere.example", "access-control-request-method": "POST" },
        }),
        404,
        "not_found",
      );
    }
  });

  it("keeps its answers, refusals and error path when mounted under /api/playground", async () => {
    const inner = createMemoryRuns();
    const w = world({
      runs: {
        open: (opening) => inner.open(opening),
        take: () => Promise.reject(new Error(marked("down"))),
        giveBack: (giving) => inner.giveBack(giving),
        expire: (now) => inner.expire(now),
      },
    });
    const site = new Hono();
    site.route("/api/playground", w.router);
    const opened = await send(site, "/api/playground/runs");
    expect(opened.status).toBe(201);
    const runId = (opened.json as { id: string }).id;
    expectRefusal(
      await send(site, `/api/playground/runs/${runId}/parts`, {
        body: partJson({ question: noul, records: records(1) }),
      }),
      500,
      "internal_error",
    );
    expectRefusal(await send(site, "/api/playground/elsewhere"), 404, "not_found");
  });
});

describe("the playground's module on Cloudflare's runtime", () => {
  it("imports nothing of Node's file system, network or processes, nor Postgres, in any file", () => {
    const { direct, reached } = folderImports(new URL("./", import.meta.url));
    const forbidden = (specifier: string) =>
      /^(node:)?(fs|net|tls|child_process)(\/|$)/.test(specifier) ||
      specifier.startsWith("@facetdb/postgres") ||
      specifier.startsWith("@hono/node-server");
    expect(direct.filter(({ specifier }) => forbidden(specifier))).toEqual([]);
    // What the Worker loads through `@facetdb/server/playground`, following every relative import.
    expect(reached).toEqual(["@facetdb/core", "hono", "zod"]);
  });
});
