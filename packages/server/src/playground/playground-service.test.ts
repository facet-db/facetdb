import type { Answer, ModelProvider, ProviderRequest, ProviderResponse } from "@facetdb/core";
import { FakeClock } from "@facetdb/core/testing";
import { describe, expect, it, vi } from "vitest";
import {
  createMemoryBudget,
  createMemoryRuns,
  type MemoryBudget,
  type PlaygroundRuns,
} from "./limits.ts";
import {
  createPlaygroundService,
  PLAYGROUND_LIMIT_WORDS,
  PLAYGROUND_MODEL,
  PLAYGROUND_WORDS,
  type PlaygroundPartResult,
  type PlaygroundRecord,
  type PlaygroundService,
  runFullWords,
  unbilled,
} from "./service.ts";
import {
  importVisitorSecret,
  secondsToMidnightUtc,
  utcDayOf,
  visitorAddress,
  visitorKey,
} from "./visitor.ts";

const NOON = Date.UTC(2026, 10, 20, 12, 0, 0);
const ADDRESS = "203.0.113.7";
const OTHER_ADDRESS = "198.51.100.9";

const noul = { type: "noul", instructions: "Is the customer asking for a refund?" };
const choice = {
  type: "choice",
  instructions: "Which team should read this?",
  options: [
    { name: "billing", description: "The message is about a bill" },
    { name: "shipping", description: "The message is about a delivery" },
  ],
};
const score = {
  type: "score",
  instructions: "How urgent is this message?",
  levels: [{ name: "low" }, { name: "medium" }, { name: "high" }],
};

/** A random secret for one test file, imported as the composition root imports the deployment's. */
const SECRET = await importVisitorSecret(crypto.getRandomValues(new Uint8Array(32)));

/**
 * The errors `@facetdb/model`'s client throws, by the shape the playground reads: a class name and,
 * for an HTTP answer, its status. The playground never imports `@facetdb/model`.
 */
class ModelError extends Error {
  readonly status: number | undefined;

  constructor(name: string, message: string, status?: number) {
    super(message);
    this.name = name;
    this.status = status;
  }
}

/** Turned away before TypeSafe worked on the request: never billed. */
const overloaded = () => new ModelError("RetryableError", "the model is overloaded (529)", 529);
const rateLimited = () =>
  new ModelError("RetryableError", "the model is rate limiting this project (429)", 429);
const rejectedAs = (status: number) => () =>
  new ModelError("RequestRejectedError", `rejected (${status})`, status);

/**
 * May have been billed: the client throws after a 200 it could not read (core's `parseAnswers`), or
 * after the request went out and the connection was lost, or on a gateway's own status.
 */
const unreadable = () =>
  new ModelError(
    "ResponseShapeError",
    "model response: answers.answer.probabilities.__proto__ is missing its probability",
  );
const connectionLost = () =>
  new ModelError("ModelUnreachableError", "the model could not be reached: socket hang up");
const gatewayStatus = () =>
  new ModelError("UnexpectedStatusError", "the model answered with status 502", 502);
const shapeless = () => new Error("something broke");

/** Answers every request from settable numbers, counts requests and how many were in flight at once. */
class ScriptedProvider implements ModelProvider {
  readonly requests: ProviderRequest[] = [];
  model = PLAYGROUND_MODEL;
  inputTokens = 10;
  noulProbability = 0.9;
  choiceProbabilities: readonly number[] = [0.9, 0.1];
  scoreProbabilities: readonly number[] = [0.1, 0.2, 0.7];
  scoreConfidence = 0.6;
  /** Fails every call from this request number on (1-based); undefined never fails. */
  failFrom: number | undefined;
  /** What a failing call throws; by default an overload, which TypeSafe never bills. */
  failure: () => Error = overloaded;
  /** Every call waits on this until it resolves. */
  gate: Promise<void> | undefined;
  /** Runs before every answer: a test moves its clock here. */
  beforeAnswer: () => void = () => undefined;
  /** Replaces the answer: a test hands back a malformed one. */
  answerFor: ((request: ProviderRequest) => Readonly<Record<string, Answer>>) | undefined;
  inFlight = 0;
  maxInFlight = 0;

  async ask(request: ProviderRequest): Promise<ProviderResponse> {
    this.requests.push(request);
    const number = this.requests.length;
    this.inFlight += 1;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      if (this.gate !== undefined) {
        await this.gate;
      }
      this.beforeAnswer();
      if (this.failFrom !== undefined && number >= this.failFrom) {
        throw this.failure();
      }
      return {
        model: this.model,
        answers: this.answerFor?.(request) ?? { answer: this.answerOf(request) },
        usage: { inputTokens: this.inputTokens, outputTokens: 3 },
      };
    } finally {
      this.inFlight -= 1;
    }
  }

  private answerOf(request: ProviderRequest): Answer {
    const [question] = request.questions;
    switch (question?.type) {
      case "choice": {
        // A question of other than two options gets its first option, certain.
        const probabilities =
          question.options.length === this.choiceProbabilities.length
            ? this.choiceProbabilities
            : question.options.map((_, position) => (position === 0 ? 1 : 0));
        const top = probabilities.indexOf(Math.max(...probabilities));
        return { type: "choice", top: question.options[top]?.name ?? "", probabilities };
      }
      case "score":
        return {
          type: "score",
          probabilities: this.scoreProbabilities,
          confidence: this.scoreConfidence,
          expected: 1.6,
        };
      default:
        return { type: "noul", probability: this.noulProbability };
    }
  }
}

function deferred(): { readonly promise: Promise<void>; readonly release: () => void } {
  let release: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

type World = {
  readonly clock: FakeClock;
  readonly provider: ScriptedProvider;
  readonly runs: PlaygroundRuns;
  readonly budget: MemoryBudget;
  readonly logs: string[];
  readonly service: PlaygroundService;
  /** Every settle and give-back the budget heard, by reservation. */
  readonly endings: Map<string, number>;
  /** Every reserve the budget heard: its tokens. */
  readonly reserved: number[];
};

function world(
  options: { start?: number; dailyTokens?: number; runs?: PlaygroundRuns } = {},
): World {
  const clock = new FakeClock(options.start ?? NOON);
  const provider = new ScriptedProvider();
  const runs = options.runs ?? createMemoryRuns();
  const memory = createMemoryBudget();
  const endings = new Map<string, number>();
  const reserved: number[] = [];
  const end = (reservation: string) => {
    endings.set(reservation, (endings.get(reservation) ?? 0) + 1);
  };
  const budget: MemoryBudget = {
    reserve: (reserving) => {
      reserved.push(reserving.tokens);
      return memory.reserve(reserving);
    },
    settle: (settling) => {
      end(settling.reservation);
      return memory.settle(settling);
    },
    giveBack: (reservation) => {
      end(reservation);
      return memory.giveBack(reservation);
    },
    usedOn: (day) => memory.usedOn(day),
  };
  const logs: string[] = [];
  const service = createPlaygroundService({
    provider,
    clock,
    log: (line) => logs.push(line),
    runs,
    budget,
    visitorSecret: SECRET,
    ...(options.dailyTokens === undefined ? {} : { dailyTokens: options.dailyTokens }),
  });
  return { clock, provider, runs, budget, logs, service, endings, reserved };
}

function lines(count: number, prefix = "record"): string[] {
  return Array.from({ length: count }, (_, position) => `${prefix} ${position}`);
}

async function openedRun(service: PlaygroundService, address = ADDRESS): Promise<string> {
  const opened = await service.openRun(address);
  if (opened.kind !== "opened") {
    throw new Error(`the run did not open: ${opened.kind}`);
  }
  return opened.runId;
}

function answered(result: PlaygroundPartResult) {
  if (result.kind !== "answered") {
    throw new Error(`the part was not answered: ${JSON.stringify(result)}`);
  }
  return result;
}

describe("the playground opens runs", () => {
  it("answers a run id of 128 random bits after the day, with its room of 50", async () => {
    const { service } = world();
    const first = await service.openRun(ADDRESS);
    const second = await service.openRun(ADDRESS);
    expect(first).toMatchObject({ kind: "opened", room: 50 });
    expect(second).toMatchObject({ kind: "opened", room: 50 });
    if (first.kind !== "opened" || second.kind !== "opened") {
      throw new Error("both runs open");
    }
    expect(first.runId).toMatch(/^20261120-[0-9a-f]{32}$/);
    expect(first.runId).not.toBe(second.runId);
  });

  it("refuses the third run of a UTC day in the limit's words, and opens the first of the next day", async () => {
    const { service, clock } = world({ start: Date.UTC(2026, 10, 20, 23, 0, 0) });
    await openedRun(service);
    await openedRun(service);
    expect(await service.openRun(ADDRESS)).toEqual({
      kind: "limit",
      limit: "runs",
      message: "You have used today's 2 runs. Come back tomorrow.",
      retryAfterSeconds: 3600,
    });
    // Another visitor is not counted with this one.
    await openedRun(service, OTHER_ADDRESS);
    clock.advance(60 * 60 * 1000);
    expect(await service.openRun(ADDRESS)).toMatchObject({ kind: "opened" });
  });

  it("counts two IPv6 addresses of one /64 as one visitor, and another /64 apart", async () => {
    const { service } = world();
    await openedRun(service, "2001:db8:1:2::1");
    await openedRun(service, "[2001:DB8:1:2:ffff:ffff:ffff:9]:443");
    expect(await service.openRun("2001:db8:1:2:abcd::%eth0")).toMatchObject({
      kind: "limit",
      limit: "runs",
    });
    expect(await service.openRun("2001:db8:1:3::1")).toMatchObject({ kind: "opened" });
  });

  it("counts an IPv4-mapped IPv6 address as the IPv4 address it is", async () => {
    const { service } = world();
    await openedRun(service, "203.0.113.7:51000");
    await openedRun(service, "::ffff:203.0.113.7");
    expect(await service.openRun("[::FFFF:cb00:7107]:80")).toMatchObject({ kind: "limit" });
  });

  it("refuses a malformed address before any run is counted", async () => {
    const memory = createMemoryRuns();
    let opens = 0;
    const runs: PlaygroundRuns = {
      ...memory,
      open: (opening) => {
        opens += 1;
        return memory.open(opening);
      },
    };
    const { service } = world({ runs });
    expect(await service.openRun("not an address")).toEqual({
      kind: "refused",
      reason: "address",
      message: PLAYGROUND_WORDS.address,
    });
    expect(opens).toBe(0);
  });
});

describe("the visitor's address", () => {
  it.each([
    ["1.2.3.4", "1.2.3.4"],
    ["1.2.3.4:443", "1.2.3.4"],
    ["::ffff:1.2.3.4", "1.2.3.4"],
    ["[::ffff:1.2.3.4]:80", "1.2.3.4"],
    ["::FFFF:0102:0304", "1.2.3.4"],
    ["0:0:0:0:0:ffff:1.2.3.4", "1.2.3.4"],
    ["2001:DB8::1", "2001:0db8:0000:0000::/64"],
    ["2001:db8:0:0:1::2%eth0", "2001:0db8:0000:0000::/64"],
    ["[2001:db8::3]:8080", "2001:0db8:0000:0000::/64"],
    ["[2001:db8::3%25en0]", "2001:0db8:0000:0000::/64"],
    ["2001:0db8:0000:0000:0000:0000:0000:0004", "2001:0db8:0000:0000::/64"],
    ["::", "0000:0000:0000:0000::/64"],
    ["::1.2.3.4", "0000:0000:0000:0000::/64"],
    ["2001:db8:aa:bb:cc:dd:1.2.3.4", "2001:0db8:00aa:00bb::/64"],
  ])("reads %s as %s", (raw, canonical) => {
    expect(visitorAddress(raw)).toBe(canonical);
  });

  it.each([
    "",
    "1.2.3",
    "1.2.3.256",
    "01.2.3.4",
    "1.2.3.4.5",
    "1.2.3.4 ",
    " 1.2.3.4",
    "1.2.3.4:99999",
    "1.2.3.4:",
    "[1.2.3.4]",
    "::1::2",
    ":::",
    "2001:db8::1:",
    ":2001:db8::1",
    "gggg::1",
    "12345::1",
    "1:2:3:4:5:6:7:8:9",
    "1:2:3:4:5:6:7:1.2.3.4",
    "1:2:3:4:5:6:7::8",
    "1.2.3.4::1",
    "::ffff:1.2.3",
    "[::1]:x",
    "[::1",
    "::1%",
    "localhost",
    "a".repeat(101),
  ])("refuses %j", (raw) => {
    expect(visitorAddress(raw)).toBeUndefined();
  });
});

describe("the visitor's key", () => {
  it("is the same under one secret and differs under two, for one address and day", async () => {
    const other = await importVisitorSecret(crypto.getRandomValues(new Uint8Array(32)));
    const first = await visitorKey("203.0.113.7", "2026-11-20", SECRET);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(await visitorKey("203.0.113.7", "2026-11-20", SECRET)).toBe(first);
    expect(await visitorKey("203.0.113.7", "2026-11-20", other)).not.toBe(first);
    expect(await visitorKey("203.0.113.7", "2026-11-21", SECRET)).not.toBe(first);
  });

  it("is never the bare SHA-256 of the address and the day", async () => {
    const bare = new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode("203.0.113.7 2026-11-20")),
    );
    const bareHex = Array.from(bare, (byte) => byte.toString(16).padStart(2, "0")).join("");
    expect(await visitorKey("203.0.113.7", "2026-11-20", SECRET)).not.toBe(bareHex);
  });

  it("refuses a secret of fewer than 32 bytes", async () => {
    await expect(importVisitorSecret(new Uint8Array(31))).rejects.toThrow(
      "at least 32 random bytes",
    );
  });
});

describe("a part of a run", () => {
  it("answers a part of 10 and refuses one of 11 or of none without a model request", async () => {
    const { service, provider } = world();
    const runId = await openedRun(service);
    const ten = answered(
      await service.answerPart({ address: ADDRESS, runId, question: noul, records: lines(10) }),
    );
    expect(ten.rows.map((row) => row.index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(ten.inputTokens).toBe(100);
    expect(provider.requests).toHaveLength(10);
    for (const records of [lines(11), []]) {
      expect(
        await service.answerPart({ address: ADDRESS, runId, question: noul, records }),
      ).toEqual({
        kind: "refused",
        reason: "part-size",
        message: "Send 1 to 10 records at a time.",
      });
    }
    expect(provider.requests).toHaveLength(10);
  });

  it("answers a run's 50th record and refuses its 51st", async () => {
    const { service, provider } = world();
    const runId = await openedRun(service);
    for (let part = 0; part < 4; part += 1) {
      answered(
        await service.answerPart({ address: ADDRESS, runId, question: noul, records: lines(10) }),
      );
    }
    const last = answered(
      await service.answerPart({ address: ADDRESS, runId, question: noul, records: lines(10) }),
    );
    expect(last.rows.at(-1)?.index).toBe(49);
    expect(
      await service.answerPart({ address: ADDRESS, runId, question: noul, records: lines(1) }),
    ).toEqual({
      kind: "refused",
      reason: "run-full",
      message: "A run answers at most 50 records, and this one has room for 0 more.",
    });
    expect(provider.requests).toHaveLength(50);
  });

  it("takes a run's room at once: of two parts of 10 sent together at 40, one is refused whole", async () => {
    const { service, provider } = world();
    const runId = await openedRun(service);
    for (let part = 0; part < 4; part += 1) {
      answered(
        await service.answerPart({ address: ADDRESS, runId, question: noul, records: lines(10) }),
      );
    }
    const both = await Promise.all([
      service.answerPart({ address: ADDRESS, runId, question: noul, records: lines(10) }),
      service.answerPart({ address: ADDRESS, runId, question: noul, records: lines(10) }),
    ]);
    expect(both.filter((result) => result.kind === "answered")).toHaveLength(1);
    expect(both.filter((result) => result.kind === "refused")).toEqual([
      { kind: "refused", reason: "run-full", message: runFullWords(0) },
    ]);
    expect(provider.requests).toHaveLength(50);
  });

  it("refuses a part that would pass 50, saying the room left, and answers the part that fits", async () => {
    const { service } = world();
    const runId = await openedRun(service);
    for (let part = 0; part < 4; part += 1) {
      answered(
        await service.answerPart({ address: ADDRESS, runId, question: noul, records: lines(10) }),
      );
    }
    answered(
      await service.answerPart({ address: ADDRESS, runId, question: noul, records: lines(5) }),
    );
    expect(
      await service.answerPart({ address: ADDRESS, runId, question: noul, records: lines(10) }),
    ).toMatchObject({
      reason: "run-full",
      message: "A run answers at most 50 records, and this one has room for 5 more.",
    });
    const fits = answered(
      await service.answerPart({ address: ADDRESS, runId, question: noul, records: lines(5) }),
    );
    expect(fits.rows.map((row) => row.index)).toEqual([45, 46, 47, 48, 49]);
  });

  it("asks one question a run: a second is refused without a request, the first again is answered", async () => {
    const { service, provider } = world();
    const runId = await openedRun(service);
    answered(
      await service.answerPart({ address: ADDRESS, runId, question: noul, records: lines(2) }),
    );
    expect(
      await service.answerPart({ address: ADDRESS, runId, question: score, records: lines(2) }),
    ).toEqual({
      kind: "refused",
      reason: "second-question",
      message: "A run asks one question. Open a new run to ask another.",
    });
    expect(provider.requests).toHaveLength(2);
    // The same question with its keys in another order is the same question.
    const reordered = { instructions: noul.instructions, type: "noul" };
    answered(
      await service.answerPart({ address: ADDRESS, runId, question: reordered, records: lines(2) }),
    );
  });

  it("serves a run id for 10 minutes @timing", async () => {
    const { service, clock, provider } = world();
    const runId = await openedRun(service);
    clock.advance(10 * 60 * 1000 - 1);
    answered(
      await service.answerPart({ address: ADDRESS, runId, question: noul, records: lines(1) }),
    );
    clock.advance(1);
    expect(
      await service.answerPart({ address: ADDRESS, runId, question: noul, records: lines(1) }),
    ).toEqual({
      kind: "refused",
      reason: "run-expired",
      message: "This run has ended. Open a new run.",
    });
    expect(provider.requests).toHaveLength(1);
  });

  it("serves a run id only to its visitor, in words that never confirm it exists", async () => {
    const { service, clock, provider } = world();
    const runId = await openedRun(service);
    const unknown = {
      kind: "refused",
      reason: "run-unknown",
      message: "This run is not open. Open a new run.",
    };
    expect(
      await service.answerPart({
        address: OTHER_ADDRESS,
        runId,
        question: noul,
        records: lines(1),
      }),
    ).toEqual(unknown);
    const madeUp = `20261120-${"0".repeat(32)}`;
    expect(
      await service.answerPart({
        address: ADDRESS,
        runId: madeUp,
        question: noul,
        records: lines(1),
      }),
    ).toEqual(unknown);
    expect(
      await service.answerPart({ address: ADDRESS, runId: "1", question: noul, records: lines(1) }),
    ).toEqual(unknown);
    // Expired, it is still not the other visitor's to learn about.
    clock.advance(10 * 60 * 1000);
    expect(
      await service.answerPart({
        address: OTHER_ADDRESS,
        runId,
        question: noul,
        records: lines(1),
      }),
    ).toEqual(unknown);
    expect(provider.requests).toHaveLength(0);
  });

  it("answers a run opened at 23:59:59 in a part sent at 00:00:01, charged to the day it starts @timing", async () => {
    const { service, clock, budget } = world({ start: Date.UTC(2026, 10, 20, 23, 59, 59) });
    const runId = await openedRun(service);
    clock.advance(2000);
    answered(
      await service.answerPart({ address: ADDRESS, runId, question: noul, records: lines(2) }),
    );
    expect(budget.usedOn("2026-11-20")).toBe(0);
    expect(budget.usedOn("2026-11-21")).toBe(20);
  });

  it("settles a part that starts at 23:59:59 and ends at 00:00:01 on the day it started @timing", async () => {
    const { service, clock, provider, budget } = world({
      start: Date.UTC(2026, 10, 20, 23, 59, 58),
    });
    const runId = await openedRun(service);
    clock.advance(1000);
    provider.beforeAnswer = () => {
      if (utcDayOf(clock.now()) === "2026-11-20") {
        clock.advance(2000);
      }
    };
    answered(
      await service.answerPart({ address: ADDRESS, runId, question: noul, records: lines(3) }),
    );
    expect(utcDayOf(clock.now())).toBe("2026-11-21");
    expect(budget.usedOn("2026-11-20")).toBe(30);
    expect(budget.usedOn("2026-11-21")).toBe(0);
  });
});

describe("the day's total", () => {
  it("reserves each part's estimate before its requests, and refuses the part the total cannot hold", async () => {
    const probe = world();
    const probeRun = await openedRun(probe.service);
    answered(
      await probe.service.answerPart({
        address: ADDRESS,
        runId: probeRun,
        question: noul,
        records: lines(10),
      }),
    );
    const [estimate = 0] = probe.reserved;
    expect(estimate).toBeGreaterThan(0);

    // A total passed in other than the default: exactly two parts' estimates.
    const { service, provider, budget, clock } = world({ dailyTokens: 2 * estimate });
    // Ten records of one length estimate alike: the model counts exactly the estimate.
    provider.inputTokens = estimate / 10;
    expect(Number.isInteger(provider.inputTokens)).toBe(true);
    const runId = await openedRun(service);
    answered(
      await service.answerPart({ address: ADDRESS, runId, question: noul, records: lines(10) }),
    );
    answered(
      await service.answerPart({ address: ADDRESS, runId, question: noul, records: lines(10) }),
    );
    expect(budget.usedOn(utcDayOf(clock.now()))).toBe(2 * estimate);
    expect(
      await service.answerPart({ address: ADDRESS, runId, question: noul, records: lines(10) }),
    ).toEqual({
      kind: "limit",
      limit: "tokens",
      message: "The playground has answered all it can for today. It opens again at midnight UTC.",
      retryAfterSeconds: 12 * 60 * 60,
    });
    expect(provider.requests).toHaveLength(20);
  });

  it("refuses the day's total in the words given whole, at the seconds to midnight UTC", () => {
    expect(PLAYGROUND_LIMIT_WORDS).toEqual({
      runs: "You have used today's 2 runs. Come back tomorrow.",
      tokens: "The playground has answered all it can for today. It opens again at midnight UTC.",
    });
    expect(secondsToMidnightUtc(Date.UTC(2026, 10, 20, 23, 59, 59, 500))).toBe(1);
    expect(secondsToMidnightUtc(Date.UTC(2026, 10, 21))).toBe(86_400);
  });

  it("lets no two parts in flight together pass the total", async () => {
    const probe = world();
    const probeRun = await openedRun(probe.service);
    answered(
      await probe.service.answerPart({
        address: ADDRESS,
        runId: probeRun,
        question: noul,
        records: lines(10),
      }),
    );
    const [estimate = 0] = probe.reserved;

    const { service, provider, budget, clock } = world({ dailyTokens: 2 * estimate - 1 });
    const gate = deferred();
    provider.gate = gate.promise;
    const mine = await openedRun(service);
    const theirs = await openedRun(service, OTHER_ADDRESS);
    const parts = Promise.all([
      service.answerPart({ address: ADDRESS, runId: mine, question: noul, records: lines(10) }),
      service.answerPart({
        address: OTHER_ADDRESS,
        runId: theirs,
        question: noul,
        records: lines(10),
      }),
    ]);
    await vi.waitFor(() => {
      expect(provider.requests.length).toBeGreaterThanOrEqual(5);
    });
    gate.release();
    const results = await parts;
    expect(results.map((result) => result.kind).sort()).toEqual(["answered", "limit"]);
    expect(provider.requests).toHaveLength(10);
    expect(budget.usedOn(utcDayOf(clock.now()))).toBe(100);
  });

  it("counts real tokens past the estimate: the part is answered and the next refused", async () => {
    const { service, provider, budget, clock, reserved } = world({ dailyTokens: 5_000 });
    provider.inputTokens = 600;
    const runId = await openedRun(service);
    const part = answered(
      await service.answerPart({ address: ADDRESS, runId, question: noul, records: lines(10) }),
    );
    expect(part.inputTokens).toBe(6_000);
    expect(reserved[0]).toBeLessThan(6_000);
    expect(budget.usedOn(utcDayOf(clock.now()))).toBe(6_000);
    expect(
      await service.answerPart({ address: ADDRESS, runId, question: noul, records: lines(1) }),
    ).toMatchObject({
      kind: "limit",
      limit: "tokens",
    });
    expect(provider.requests).toHaveLength(10);
  });

  it("gives a refused part's room back, so the visitor loses no record to the total", async () => {
    const runs = createMemoryRuns();
    const spent = world({ runs, dailyTokens: 1 });
    const runId = await openedRun(spent.service);
    for (let part = 0; part < 5; part += 1) {
      expect(
        await spent.service.answerPart({
          address: ADDRESS,
          runId,
          question: noul,
          records: lines(10),
        }),
      ).toMatchObject({
        kind: "limit",
      });
    }
    // The same runs, a day's total with room: all 50 records are still the visitor's.
    const open = world({ runs });
    for (let part = 0; part < 5; part += 1) {
      answered(
        await open.service.answerPart({
          address: ADDRESS,
          runId,
          question: noul,
          records: lines(10),
        }),
      );
    }
    expect(spent.provider.requests).toHaveLength(0);
  });

  /** The part at every bound, each character `letter`, and what it reserves. */
  async function widestPartReserves(letter: string, nameLetters: number): Promise<number> {
    const { service, reserved } = world();
    const runId = await openedRun(service);
    const widest = {
      type: "choice",
      instructions: letter.repeat(500),
      options: Array.from({ length: 20 }, (_, position) => ({
        name: `${position}${letter.repeat(58)}`,
        description: letter.repeat(200),
      })),
    };
    const row = Object.fromEntries(
      Array.from({ length: 30 }, (_, position) => [
        `${position}`.padEnd(2, "k") + letter.repeat(nameLetters),
        letter.repeat(100),
      ]),
    );
    answered(
      await service.answerPart({
        address: ADDRESS,
        runId,
        question: widest,
        records: Array.from({ length: 10 }, () => row),
      }),
    );
    const [tokens = 0] = reserved;
    return tokens;
  }

  it("keeps a worst-case part's reservation within 6% of the default day in ASCII", async () => {
    expect(await widestPartReserves("q", 62)).toBeLessThanOrEqual(30_000);
  });

  it("keeps a worst-case part's reservation within 20% of the default day in emoji", async () => {
    // A field name is at most 64 UTF-16 units: 31 emoji after its two-letter prefix.
    expect(await widestPartReserves("😀", 31)).toBeLessThanOrEqual(100_000);
  });

  it("reserves a part of CJK text at least its UTF-8 bytes at four a token", async () => {
    const { service, reserved } = world();
    const runId = await openedRun(service);
    answered(
      await service.answerPart({
        address: ADDRESS,
        runId,
        question: noul,
        records: Array.from({ length: 10 }, () => "漢".repeat(2_000)),
      }),
    );
    // 2,000 characters of three UTF-8 bytes each, in each of ten records.
    expect(reserved[0]).toBeGreaterThanOrEqual(10 * Math.ceil((3 * 2_000) / 4));
  });
});

describe("in flight", () => {
  it("asks at most 5 requests at once", async () => {
    const { service, provider } = world();
    const gate = deferred();
    provider.gate = gate.promise;
    const runId = await openedRun(service);
    const part = service.answerPart({
      address: ADDRESS,
      runId,
      question: noul,
      records: lines(10),
    });
    await vi.waitFor(() => {
      expect(provider.requests).toHaveLength(5);
    });
    expect(provider.inFlight).toBe(5);
    gate.release();
    expect(answered(await part).rows).toHaveLength(10);
    expect(provider.maxInFlight).toBe(5);
  });
});

describe("a record", () => {
  async function stateOf(records: readonly PlaygroundRecord[]) {
    const { service, provider } = world();
    const runId = await openedRun(service);
    const part = answered(
      await service.answerPart({ address: ADDRESS, runId, question: noul, records }),
    );
    return { rows: part.rows, states: provider.requests.map((request) => request.state) };
  }

  it("is cut at 2,000 characters in all and marked cut", async () => {
    const { rows, states } = await stateOf([
      "a".repeat(2_000),
      "b".repeat(2_001),
      { first: "c".repeat(1_500), second: "d".repeat(1_000), third: "e" },
    ]);
    expect(rows.map((row) => row.cut)).toEqual([false, true, true]);
    expect(states[0]).toEqual({ text: "a".repeat(2_000) });
    expect(states[1]).toEqual({ text: "b".repeat(2_000) });
    expect(states[2]).toEqual({ first: "c".repeat(1_500), second: "d".repeat(500), third: "" });
  });

  it("counts code points and never cuts a surrogate pair in two", async () => {
    const { rows, states } = await stateOf([
      "😀".repeat(1_500),
      "😀".repeat(2_001),
      // The head read is 4,000 UTF-16 units, which end inside the 2,000th emoji.
      `x${"😀".repeat(2_000)}`,
      // 999 code points left: the head read is 1,998 units, which end inside the 999th emoji.
      { first: "x".repeat(1_001), second: `y${"😀".repeat(2_000)}` },
    ]);
    expect(rows.map((row) => row.cut)).toEqual([false, true, true, true]);
    const texts = states.flatMap((state) => Object.values(state).map((value) => value ?? ""));
    expect(texts.map((text) => Array.from(text).length)).toEqual([1_500, 2_000, 2_000, 1_001, 999]);
    expect(states[3]?.["second"]).toBe(`y${"😀".repeat(998)}`);
    for (const text of texts) {
      expect(text).not.toMatch(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
      );
    }
  });

  it("reads only the head of a 150 KB value", async () => {
    const { rows, states } = await stateOf(["a".repeat(150_000), "😀".repeat(75_000)]);
    expect(rows.map((row) => row.cut)).toEqual([true, true]);
    expect(states[0]).toEqual({ text: "a".repeat(2_000) });
    expect(states[1]).toEqual({ text: "😀".repeat(2_000) });
  });

  it("reads a pasted line as { text } and a row's fields as they are", async () => {
    const { states } = await stateOf(["a line", { subject: "Refund", body: "Please" }]);
    expect(states).toEqual([{ text: "a line" }, { subject: "Refund", body: "Please" }]);
  });

  it("asks nothing of a record whose every field is blank", async () => {
    const { rows, states } = await stateOf(["  ", { a: "", b: " " }, "asked"]);
    expect(rows.map((row) => row.kind)).toEqual(["empty", "empty", "answered"]);
    expect(states).toHaveLength(1);
  });

  it.each([
    ["no field", {}],
    [
      "31 fields",
      Object.fromEntries(Array.from({ length: 31 }, (_, position) => [`f${position}`, "x"])),
    ],
    ["a 65-character name", { ["k".repeat(65)]: "x" }],
    ["a blank name", { " ": "x" }],
    ["__proto__", JSON.parse('{"__proto__": "x"}') as Record<string, string>],
    ["constructor", { constructor: "x" }],
  ])("is refused with %s, before any request", async (_, record) => {
    const { service, provider } = world();
    const runId = await openedRun(service);
    expect(
      await service.answerPart({ address: ADDRESS, runId, question: noul, records: [record] }),
    ).toEqual({
      kind: "refused",
      reason: "records",
      message:
        "Each record must be text, or a row of 1 to 30 fields with names of 1 to 64 characters.",
    });
    expect(provider.requests).toHaveLength(0);
  });
});

describe("the question", () => {
  it("is asked under a fixed name, at low stakes, on jev-1.14.0", async () => {
    const { service, provider } = world();
    const runId = await openedRun(service);
    answered(
      await service.answerPart({ address: ADDRESS, runId, question: noul, records: lines(1) }),
    );
    expect(provider.requests[0]).toMatchObject({
      model: "jev-1.14.0",
      questions: [{ type: "noul", name: "answer", stakes: "low", instructions: noul.instructions }],
    });
  });

  it.each([
    ["the model", { ...noul, model: "jev-1.13.0" }, PLAYGROUND_WORDS.question],
    ["the stakes", { ...noul, stakes: "high" }, PLAYGROUND_WORDS.question],
    ["the name", { ...noul, name: "other" }, PLAYGROUND_WORDS.question],
    ["thresholds", { ...noul, thresholds: { yesAbove: 0.1 } }, PLAYGROUND_WORDS.question],
    ["a box", { type: "box", instructions: "Where?" }, PLAYGROUND_WORDS.question],
    ["a list", [noul], PLAYGROUND_WORDS.question],
    ["no text", { type: "noul", instructions: " " }, PLAYGROUND_WORDS.instructions],
    [
      "501 characters",
      { type: "noul", instructions: "q".repeat(501) },
      PLAYGROUND_WORDS.instructions,
    ],
    [
      "a long criterion",
      { ...noul, criteria: { true: "t".repeat(201) } },
      PLAYGROUND_WORDS.criteria,
    ],
    ["one option", { ...choice, options: choice.options.slice(0, 1) }, PLAYGROUND_WORDS.options],
    [
      "21 options",
      {
        ...choice,
        options: Array.from({ length: 21 }, (_, n) => ({ name: `o${n}`, description: "d" })),
      },
      PLAYGROUND_WORDS.options,
    ],
    [
      "an option twice",
      { ...choice, options: [choice.options[0], choice.options[0]] },
      PLAYGROUND_WORDS.options,
    ],
    [
      "a long level",
      { ...score, levels: [{ name: "l".repeat(61) }, { name: "b" }] },
      PLAYGROUND_WORDS.levels,
    ],
    ...["__proto__", "constructor", "prototype"].flatMap((name): [string, object, string][] => [
      [
        `an option named ${name}`,
        { ...choice, options: [{ name, description: "a key of every object" }, choice.options[1]] },
        PLAYGROUND_WORDS.options,
      ],
      [
        `a level named ${name}`,
        { ...score, levels: [{ name: "low" }, { name }] },
        PLAYGROUND_WORDS.levels,
      ],
    ]),
  ])("is refused when it sets %s, before any request", async (_, question, message) => {
    const { service, provider } = world();
    const runId = await openedRun(service);
    expect(
      await service.answerPart({ address: ADDRESS, runId, question, records: lines(1) }),
    ).toEqual({
      kind: "refused",
      reason: "question",
      message,
    });
    expect(provider.requests).toHaveLength(0);
  });

  it("takes 500 characters of text and 20 options", async () => {
    const { service } = world();
    const runId = await openedRun(service);
    const widest = {
      type: "choice",
      instructions: "q".repeat(500),
      options: Array.from({ length: 20 }, (_, n) => ({ name: `o${n}`, description: "d" })),
    };
    answered(
      await service.answerPart({ address: ADDRESS, runId, question: widest, records: lines(1) }),
    );
  });
});

describe("decisions at the low-stakes defaults", () => {
  async function decisionOf(question: object, tune: (provider: ScriptedProvider) => void) {
    const { service, provider } = world();
    tune(provider);
    const runId = await openedRun(service);
    const [row] = answered(
      await service.answerPart({ address: ADDRESS, runId, question, records: lines(1) }),
    ).rows;
    if (row?.kind !== "answered") {
      throw new Error("the record was answered");
    }
    return row;
  }

  it.each([
    [0.7, { kind: "yes" }],
    [0.69, { kind: "unsure" }],
    [0.31, { kind: "unsure" }],
    [0.3, { kind: "no" }],
  ])("decides a noul of %d as %j", async (probability, decision) => {
    const row = await decisionOf(noul, (provider) => {
      provider.noulProbability = probability;
    });
    expect(row.answer).toEqual({ type: "noul", probability });
    expect(row.decision).toEqual(decision);
  });

  it("decides a choice at confidence 0.50 and leaves it unsure below", async () => {
    const decided = await decisionOf(choice, (provider) => {
      provider.choiceProbabilities = [0.25, 0.75];
    });
    expect(decided.answer).toEqual({
      type: "choice",
      probabilities: [
        { name: "billing", probability: 0.25 },
        { name: "shipping", probability: 0.75 },
      ],
      pick: "shipping",
      confidence: 0.5,
    });
    expect(decided.decision).toEqual({ kind: "pick", value: "shipping" });
    const unsure = await decisionOf(choice, (provider) => {
      provider.choiceProbabilities = [0.74, 0.26];
    });
    expect(unsure.decision).toEqual({ kind: "unsure" });
  });

  it("decides a score's most likely level at confidence 0.50 and leaves it unsure below", async () => {
    const decided = await decisionOf(score, (provider) => {
      provider.scoreConfidence = 0.5;
    });
    expect(decided.answer).toMatchObject({ type: "score", pick: "high", confidence: 0.5 });
    expect(decided.decision).toEqual({ kind: "pick", value: "high" });
    const unsure = await decisionOf(score, (provider) => {
      provider.scoreConfidence = 0.49;
    });
    expect(unsure.decision).toEqual({ kind: "unsure" });
  });
});

describe("a failed model call", () => {
  const failed = {
    kind: "failed",
    reason: "model",
    message: "The model could not answer this part. Try it again.",
  };

  it("is an error for the part that gives its reservation back once, and its room", async () => {
    const runs = createMemoryRuns();
    const { service, provider, budget, clock, endings } = world({ runs });
    provider.failFrom = 1;
    const runId = await openedRun(service);
    for (let part = 0; part < 5; part += 1) {
      expect(
        await service.answerPart({ address: ADDRESS, runId, question: noul, records: lines(10) }),
      ).toEqual(failed);
    }
    expect(budget.usedOn(utcDayOf(clock.now()))).toBe(0);
    expect([...endings.values()]).toEqual([1, 1, 1, 1, 1]);
    // No request started after a part's first failure: at most the 5 already in flight.
    expect(provider.requests.length).toBeLessThanOrEqual(25);
    // The room came back: the same run still answers 50 records.
    const healthy = world({ runs });
    for (let part = 0; part < 5; part += 1) {
      answered(
        await healthy.service.answerPart({
          address: ADDRESS,
          runId,
          question: noul,
          records: lines(10),
        }),
      );
    }
  });

  it("settles the calls that were paid and keeps their room", async () => {
    const runs = createMemoryRuns();
    const { service, provider, budget, clock, endings } = world({ runs });
    provider.failFrom = 4;
    const runId = await openedRun(service);
    expect(
      await service.answerPart({ address: ADDRESS, runId, question: noul, records: lines(10) }),
    ).toEqual(failed);
    expect(budget.usedOn(utcDayOf(clock.now()))).toBe(30);
    expect([...endings.values()]).toEqual([1]);
    const healthy = world({ runs });
    for (let part = 0; part < 4; part += 1) {
      answered(
        await healthy.service.answerPart({
          address: ADDRESS,
          runId,
          question: noul,
          records: lines(10),
        }),
      );
    }
    expect(
      await healthy.service.answerPart({
        address: ADDRESS,
        runId,
        question: noul,
        records: lines(10),
      }),
    ).toMatchObject({
      reason: "run-full",
      message: runFullWords(7),
    });
  });

  it("refuses a response that names another model, and leaves the run's other parts answered", async () => {
    const { service, provider } = world();
    const runId = await openedRun(service);
    answered(
      await service.answerPart({ address: ADDRESS, runId, question: noul, records: lines(2) }),
    );
    provider.model = "jev-1.13.0";
    expect(
      await service.answerPart({ address: ADDRESS, runId, question: noul, records: lines(2) }),
    ).toEqual(failed);
    provider.model = PLAYGROUND_MODEL;
    const later = answered(
      await service.answerPart({ address: ADDRESS, runId, question: noul, records: lines(2) }),
    );
    expect(later.rows.map((row) => row.index)).toEqual([4, 5]);
  });

  it("refuses a parsed answer that does not fit the question, and counts what the model counted", async () => {
    const { service, provider, budget, clock } = world();
    // The client hands back only answers its parser read; one of another type still never reaches
    // a row (`rowOf`'s own check).
    provider.answerFor = () => ({ answer: { type: "noul", probability: 0.9 } });
    const runId = await openedRun(service);
    expect(
      await service.answerPart({ address: ADDRESS, runId, question: choice, records: lines(1) }),
    ).toEqual(failed);
    expect(budget.usedOn(utcDayOf(clock.now()))).toBe(10);
  });

  /** The tokens one record of `lines(10)` reserves: the ten records are of one length. */
  async function perRecordReservation(): Promise<number> {
    const probe = world();
    const runId = await openedRun(probe.service);
    answered(
      await probe.service.answerPart({
        address: ADDRESS,
        runId,
        question: noul,
        records: lines(10),
      }),
    );
    const [part = 0] = probe.reserved;
    expect(part % 10).toBe(0);
    return part / 10;
  }

  it.each([
    ["a response the client could not read (ResponseShapeError)", unreadable],
    ["a connection lost after the request went out (ModelUnreachableError)", connectionLost],
    ["a gateway's 502 (UnexpectedStatusError)", gatewayStatus],
    ["an error of no known shape", shapeless],
  ])(
    "counts a call that throws on %s as paid at its reservation, its room spent",
    async (_, failure) => {
      const perRecord = await perRecordReservation();
      const runs = createMemoryRuns();
      const { service, provider, budget, clock, endings } = world({ runs });
      provider.failFrom = 1;
      provider.failure = failure;
      const runId = await openedRun(service);
      expect(
        await service.answerPart({ address: ADDRESS, runId, question: noul, records: lines(10) }),
      ).toEqual(failed);
      // The five calls in flight threw; no sixth started. Each is charged what was reserved for it.
      expect(provider.requests).toHaveLength(5);
      expect(budget.usedOn(utcDayOf(clock.now()))).toBe(5 * perRecord);
      expect([...endings.values()]).toEqual([1]);
      // Their five records' room stays spent; the five never sent come back.
      const healthy = world({ runs });
      for (let part = 0; part < 4; part += 1) {
        answered(
          await healthy.service.answerPart({
            address: ADDRESS,
            runId,
            question: noul,
            records: lines(10),
          }),
        );
      }
      expect(
        await healthy.service.answerPart({
          address: ADDRESS,
          runId,
          question: noul,
          records: lines(10),
        }),
      ).toMatchObject({ reason: "run-full", message: runFullWords(5) });
    },
  );

  it("spends a part's worth on every resend of a part that fails after billing, then refuses it", async () => {
    const perRecord = await perRecordReservation();
    // Room for three parts' reservations: each failed attempt keeps five records' worth.
    const { service, provider, budget, clock } = world({ dailyTokens: 30 * perRecord });
    provider.failFrom = 1;
    provider.failure = unreadable;
    const runId = await openedRun(service);
    const day = utcDayOf(clock.now());
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      expect(
        await service.answerPart({ address: ADDRESS, runId, question: noul, records: lines(10) }),
      ).toEqual(failed);
      expect(budget.usedOn(day)).toBe(attempt * 5 * perRecord);
    }
    expect(
      await service.answerPart({ address: ADDRESS, runId, question: noul, records: lines(10) }),
    ).toMatchObject({ kind: "limit", limit: "tokens" });
    expect(provider.requests).toHaveLength(25);
  });

  it("refuses a run's resends of a billed failure once its room is spent", async () => {
    const { service, provider } = world();
    provider.failFrom = 1;
    provider.failure = unreadable;
    const runId = await openedRun(service);
    // Five records' room kept per attempt: nine attempts fill 45, the tenth part of 10 cannot fit.
    for (let attempt = 1; attempt <= 9; attempt += 1) {
      expect(
        await service.answerPart({ address: ADDRESS, runId, question: noul, records: lines(10) }),
      ).toEqual(failed);
    }
    expect(
      await service.answerPart({ address: ADDRESS, runId, question: noul, records: lines(10) }),
    ).toMatchObject({ reason: "run-full", message: runFullWords(5) });
  });

  it.each([
    ["a 429", rateLimited],
    ["a 529", overloaded],
    ["a 400 rejection", rejectedAs(400)],
    ["a 422 rejection", rejectedAs(422)],
  ])(
    "gives back the reservation and the room of a call turned away with %s",
    async (_, failure) => {
      const runs = createMemoryRuns();
      const { service, provider, budget, clock, endings } = world({ runs });
      provider.failFrom = 1;
      provider.failure = failure;
      const runId = await openedRun(service);
      expect(
        await service.answerPart({ address: ADDRESS, runId, question: noul, records: lines(10) }),
      ).toEqual(failed);
      expect(budget.usedOn(utcDayOf(clock.now()))).toBe(0);
      expect([...endings.values()]).toEqual([1]);
      const healthy = world({ runs });
      for (let part = 0; part < 5; part += 1) {
        answered(
          await healthy.service.answerPart({
            address: ADDRESS,
            runId,
            question: noul,
            records: lines(10),
          }),
        );
      }
    },
  );

  it.each([
    [overloaded(), true],
    [rateLimited(), true],
    [new ModelError("RetryableError", "", 503), false],
    [rejectedAs(400)(), true],
    [rejectedAs(401)(), true],
    [rejectedAs(413)(), true],
    [rejectedAs(415)(), true],
    [rejectedAs(422)(), true],
    [rejectedAs(500)(), false],
    [new ModelError("RequestRejectedError", "no status"), false],
    [gatewayStatus(), false],
    [new ModelError("UnexpectedStatusError", "", 429), false],
    [unreadable(), false],
    [connectionLost(), false],
    [shapeless(), false],
    [{ name: "RetryableError", status: 429 }, false],
    ["429", false],
  ])("judges %o unbilled: %s", (error, expected) => {
    expect(unbilled(error)).toBe(expected);
  });
});
