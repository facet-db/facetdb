import type { Answer, ModelProvider, ProviderRequest, ProviderResponse } from "@facetdb/core";
import { FakeClock } from "@facetdb/core/testing";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import {
  createMemoryBudget,
  createMemoryRuns,
  type PlaygroundBudget,
  type PlaygroundRuns,
} from "./limits.ts";
import {
  createPlaygroundService,
  PLAYGROUND_MODEL,
  type PlaygroundPartResult,
  type PlaygroundService,
} from "./service.ts";
import { importVisitorSecret } from "./visitor.ts";

/** An unkeyed SHA-256 in hex: what a reader of the table without the secret could compute. */
async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const SECRET = await importVisitorSecret(crypto.getRandomValues(new Uint8Array(32)));

/**
 * No record, question or answer is stored or logged. Every string a visitor gives, and every answer
 * the model gives back, carries a marker; on the success path and on every refusal and error path,
 * no line given to `log` or the console holds one, and what the two limits are handed holds only
 * days, visitors' hashes, run ids, counts, tokens and the run's salted question digest.
 */

const MARK = "ZQXMARK";
const marked = (what: string) => `${MARK}-${what}`;

const ADDRESS = "203.0.113.77";
const IPV6_ADDRESS = "2001:db8:77:1::5";
/** Every spelling of the two addresses that could leak who the visitor is. */
const ADDRESS_FORMS = ["203.0.113.77", "2001:db8:77:1", "2001:0db8:0077:0001"];

const noul = {
  type: "noul",
  instructions: marked("Is this a refund request?"),
  criteria: { true: marked("asks for money back"), false: marked("asks about something else") },
};
const choice = {
  type: "choice",
  instructions: marked("Which team?"),
  options: [
    { name: marked("billing"), description: marked("about a bill") },
    { name: marked("shipping"), description: marked("about a delivery") },
  ],
};
const score = {
  type: "score",
  instructions: marked("How urgent?"),
  levels: [
    { name: marked("low"), description: marked("can wait") },
    { name: marked("high"), description: marked("today") },
  ],
};

function records(count: number): (string | Record<string, string>)[] {
  return Array.from({ length: count }, (_, position) =>
    position % 2 === 0
      ? marked(`pasted line ${position}`)
      : { [marked("subject")]: marked(`row ${position}`), body: marked("please refund me") },
  );
}

/** Answers with the question's own (marked) option and level names; fails, if told, in marked words. */
class MarkedProvider implements ModelProvider {
  requests = 0;
  inputTokens = 12;
  /** The questions of the last request, as the service signed them into the run's digest. */
  questionsSent: string | undefined;
  failure: "throws" | "turned-away" | "another-model" | "malformed" | undefined;

  ask(request: ProviderRequest): Promise<ProviderResponse> {
    this.requests += 1;
    this.questionsSent = JSON.stringify(request.questions);
    if (this.failure === "throws" || this.failure === "turned-away") {
      // A provider's message can carry what it was sent: it must never reach a log line. A thrown
      // response the client could not read may have been billed; a rejection was not.
      const error = Object.assign(
        new Error(`422 ${marked("offending field")} ${JSON.stringify(request)}`),
        this.failure === "throws"
          ? { name: "ResponseShapeError" }
          : { name: "RequestRejectedError", status: 422 },
      );
      return Promise.reject(error);
    }
    const [question] = request.questions;
    let answer: Answer;
    switch (question?.type) {
      case "choice":
        answer = {
          type: "choice",
          top: question.options[1]?.name ?? "",
          probabilities: [0.1, 0.9],
        };
        break;
      case "score":
        answer = { type: "score", probabilities: [0.2, 0.8], confidence: 0.6, expected: 0.8 };
        break;
      default:
        answer = { type: "noul", probability: 0.9 };
    }
    if (this.failure === "malformed") {
      answer = { type: "choice", top: marked("no such option"), probabilities: [1] };
    }
    return Promise.resolve({
      model: this.failure === "another-model" ? marked("jev") : PLAYGROUND_MODEL,
      answers: { answer },
      usage: { inputTokens: this.inputTokens, outputTokens: 1 },
    });
  }
}

type Handed = { readonly method: string; readonly argument: unknown };

/** The two limits, recording every argument they are handed. */
function recordedLimits(handed: Handed[]): { runs: PlaygroundRuns; budget: PlaygroundBudget } {
  const runs = createMemoryRuns();
  const budget = createMemoryBudget();
  const heard =
    <Argument, Result>(method: string, call: (argument: Argument) => Result) =>
    (argument: Argument): Result => {
      handed.push({ method, argument });
      return call(argument);
    };
  return {
    runs: {
      open: heard("runs.open", (opening) => runs.open(opening)),
      take: heard("runs.take", (taking) => runs.take(taking)),
      giveBack: heard("runs.giveBack", (giving) => runs.giveBack(giving)),
      expire: heard("runs.expire", (now) => runs.expire(now)),
    },
    budget: {
      reserve: heard("budget.reserve", (reserving) => budget.reserve(reserving)),
      settle: heard("budget.settle", (settling) => budget.settle(settling)),
      giveBack: heard("budget.giveBack", (reservation: string) => budget.giveBack(reservation)),
    },
  };
}

/** What each argument the limits are handed may hold, by key: nothing else is allowed. */
const ALLOWED: Readonly<Record<string, (value: unknown) => boolean>> = {
  day: (value) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value),
  visitor: (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value),
  runId: (value) => typeof value === "string" && /^\d{8}-[0-9a-f]{32}$/.test(value),
  question: (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value),
  reservation: (value) => typeof value === "string" && /^reservation-\d+$/.test(value),
  records: Number.isInteger,
  room: Number.isInteger,
  runsPerDay: Number.isInteger,
  tokens: Number.isInteger,
  dailyTokens: Number.isInteger,
  inputTokens: Number.isInteger,
  nowMs: Number.isInteger,
  expiresAtMs: Number.isInteger,
};

function expectOnlyCountsAndHashes(handed: readonly Handed[]): void {
  for (const { method, argument } of handed) {
    const fields =
      typeof argument === "object" && argument !== null
        ? Object.entries(argument)
        : [["reservation", argument] as const];
    for (const [key, value] of fields) {
      expect(ALLOWED[key]?.(value), `${method} was handed ${key}`).toBe(true);
    }
  }
}

describe("the playground keeps nothing a visitor gave", () => {
  let handed: Handed[];
  let logs: string[];
  let provider: MarkedProvider;
  let clock: FakeClock;
  let service: PlaygroundService;
  let consoleSpies: MockInstance[];

  beforeEach(() => {
    handed = [];
    logs = [];
    provider = new MarkedProvider();
    clock = new FakeClock(Date.UTC(2026, 10, 20, 12, 0, 0));
    const { runs, budget } = recordedLimits(handed);
    service = createPlaygroundService({
      provider,
      clock,
      log: (line) => logs.push(line),
      runs,
      budget,
      dailyTokens: 100_000,
      visitorSecret: SECRET,
    });
    consoleSpies = (["error", "warn", "log", "info", "debug"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => undefined),
    );
  });

  afterEach(() => {
    // Whatever path the test took: no marker and no address in a log line, the console, or what
    // the limits were handed, and the limits were handed only counts, hashes, ids and days.
    const printed = consoleSpies.flatMap((spy) =>
      spy.mock.calls.map((call) => call.map(String).join(" ")),
    );
    const seen = JSON.stringify({ logs, printed, handed });
    expect(seen).not.toContain(MARK);
    for (const form of ADDRESS_FORMS) {
      expect(seen).not.toContain(form);
    }
    expectOnlyCountsAndHashes(handed);
    for (const spy of consoleSpies) {
      spy.mockRestore();
    }
  });

  async function openRun(address = ADDRESS): Promise<string> {
    const opened = await service.openRun(address);
    if (opened.kind !== "opened") {
      throw new Error(`the run did not open: ${opened.kind}`);
    }
    return opened.runId;
  }

  /** A refusal or failure carries its own words, never the visitor's. */
  function expectPlainWords(result: PlaygroundPartResult): void {
    expect(result.kind).not.toBe("answered");
    expect(JSON.stringify(result)).not.toContain(MARK);
  }

  it.each([
    ["a noul", noul],
    ["a choice", choice],
    ["a score", score],
  ])("on %s answered, from an IPv4 and an IPv6 address", async (_, question) => {
    for (const address of [ADDRESS, IPV6_ADDRESS]) {
      const runId = await openRun(address);
      const result = await service.answerPart({ address, runId, question, records: records(10) });
      expect(result.kind).toBe("answered");
    }
    expect(handed.map((one) => one.method)).toContain("budget.settle");
  });

  it("binds the question by a digest no table of questions reads, unlike in two runs", async () => {
    const first = await openRun();
    const second = await openRun();
    for (const runId of [first, second]) {
      await service.answerPart({ address: ADDRESS, runId, question: noul, records: records(1) });
    }
    const digests = handed
      .filter((one) => one.method === "runs.take")
      .map((one) => (one.argument as { question: string }).question);
    expect(digests).toHaveLength(2);
    expect(digests[0]).not.toBe(digests[1]);
    // Keyed by the deployment's secret: no unkeyed hash of a guess confirms it, the very text the
    // service signs included.
    const guesses = [JSON.stringify(noul), noul.instructions, provider.questionsSent ?? ""];
    for (const [position, runId] of [first, second].entries()) {
      guesses.push(`${runId}\n${provider.questionsSent ?? ""}`);
      expect(digests[position]).not.toBe(await sha256Hex(`${runId}\n${provider.questionsSent}`));
    }
    for (const guess of guesses) {
      expect(digests).not.toContain(await sha256Hex(guess));
    }
  });

  it("hands the limits a visitor's key no hash of an address and a day reads", async () => {
    await openRun();
    await openRun(IPV6_ADDRESS);
    const keys = handed
      .filter((one) => one.method === "runs.open")
      .map((one) => (one.argument as { visitor: string }).visitor);
    expect(keys).toHaveLength(2);
    for (const address of ["203.0.113.77", "2001:0db8:0077:0001::/64"]) {
      expect(keys).not.toContain(await sha256Hex(`${address} 2026-11-20`));
    }
  });

  it("on every refusal of a part", async () => {
    const runId = await openRun();
    const refusals = [
      // A malformed address, a part too large, records out of bounds.
      { address: marked("address"), runId, question: noul, records: records(1) },
      { address: ADDRESS, runId, question: noul, records: records(11) },
      {
        address: ADDRESS,
        runId,
        question: noul,
        records: [{ [marked("x".repeat(70))]: marked("v") }],
      },
      {
        address: ADDRESS,
        runId,
        question: noul,
        records: [JSON.parse(`{"__proto__": "${MARK}"}`)],
      },
      // Questions the schema or the playground's bounds refuse, each holding the marker.
      {
        address: ADDRESS,
        runId,
        question: { type: marked("type"), instructions: MARK },
        records: records(1),
      },
      {
        address: ADDRESS,
        runId,
        question: { ...noul, [marked("key")]: MARK },
        records: records(1),
      },
      {
        address: ADDRESS,
        runId,
        question: { ...noul, instructions: marked("q".repeat(600)) },
        records: records(1),
      },
      {
        address: ADDRESS,
        runId,
        question: { ...choice, options: [choice.options[0], choice.options[0]] },
        records: records(1),
      },
      { address: ADDRESS, runId, question: marked("a string"), records: records(1) },
      // A run id the visitor made up, or one holding the marker.
      { address: ADDRESS, runId: marked("run"), question: noul, records: records(1) },
      {
        address: ADDRESS,
        runId: `20261120-${"a".repeat(32)}`,
        question: noul,
        records: records(1),
      },
    ];
    for (const part of refusals) {
      expectPlainWords(await service.answerPart(part));
    }
    // The first part binds the question; a second question, then a run past its room.
    await service.answerPart({ address: ADDRESS, runId, question: noul, records: records(10) });
    expectPlainWords(
      await service.answerPart({ address: ADDRESS, runId, question: score, records: records(1) }),
    );
    for (let part = 0; part < 4; part += 1) {
      await service.answerPart({ address: ADDRESS, runId, question: noul, records: records(10) });
    }
    expectPlainWords(
      await service.answerPart({ address: ADDRESS, runId, question: noul, records: records(1) }),
    );
    // Another visitor's use, then the run past its 10 minutes.
    const fresh = await openRun("198.51.100.1");
    expectPlainWords(
      await service.answerPart({
        address: ADDRESS,
        runId: fresh,
        question: noul,
        records: records(1),
      }),
    );
    clock.advance(10 * 60 * 1000);
    expectPlainWords(
      await service.answerPart({
        address: "198.51.100.1",
        runId: fresh,
        question: noul,
        records: records(1),
      }),
    );
    expect(provider.requests).toBe(50);
  });

  it("on the two limits", async () => {
    await openRun();
    await openRun();
    expect(await service.openRun(ADDRESS)).toMatchObject({ kind: "limit", limit: "runs" });
    const runId = await openRun("198.51.100.2");
    for (let part = 0; part < 5; part += 1) {
      await service.answerPart({
        address: "198.51.100.2",
        runId,
        question: noul,
        records: records(10),
      });
    }
    const other = await openRun("198.51.100.3");
    // 100,000 tokens a day: a part the model counts at 50,000 tokens spends the rest of them.
    provider.inputTokens = 5_000;
    const parts: PlaygroundPartResult[] = [];
    for (let part = 0; part < 3; part += 1) {
      parts.push(
        await service.answerPart({
          address: "198.51.100.3",
          runId: other,
          question: noul,
          records: Array.from({ length: 10 }, () => marked("long ".repeat(400))),
        }),
      );
    }
    expect(parts.map((part) => part.kind)).toEqual(["answered", "answered", "limit"]);
    expect(parts[2]).toMatchObject({ limit: "tokens" });
  });

  it.each(["throws", "turned-away", "another-model", "malformed"] as const)(
    "on a model failure that %s",
    async (failure) => {
      provider.failure = failure;
      const runId = await openRun();
      const result = await service.answerPart({
        address: ADDRESS,
        runId,
        question: choice,
        records: records(10),
      });
      expect(result.kind).toBe("failed");
      expectPlainWords(result);
      expect(logs.length).toBeGreaterThan(0);
    },
  );
});
