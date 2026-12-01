import {
  type ChoiceQuestion,
  type Decision,
  EngineRefusal,
  type EngineTarget,
  type QuestionSet,
  type RecordDecision,
  stateHash,
} from "@facetdb/core";
import { FakeClock, SILENT_VOICE } from "@facetdb/core/testing";
import { describe, expect, it } from "vitest";
import type { PollingRow } from "../dialect/index.ts";
import { pollingEngine } from "../engine/index.ts";
import {
  plainDialect,
  type RecordedStatement,
  type RecordingClient,
  recordingClient,
  recordingConnect,
} from "../testing/index.ts";
import { createPollingConnector, type PollingTarget } from "./index.ts";

/**
 * A choice's `<name>_probabilities` written by the polling connector, on a recording client through
 * the reference dialect: the object core keyed by option name goes as JSON text in the one
 * hash-guarded update that writes its `_confidence`, NULL exactly when `_confidence` is NULL or the
 * decision carries no object, and nothing at all for a choice that stores no list, a write the hash
 * refuses, or a status-only write. What each database does with the bind is proven on PGlite
 * (`@facetdb/postgres` polling.test.ts and engine.test.ts) and in `cockroach.db.test.ts` and
 * `oracle.db.test.ts`.
 */

const TEAM: ChoiceQuestion = {
  type: "choice",
  name: "team",
  instructions: "Which team should handle this?",
  options: [
    { name: "sales.emea", description: "Sales in Europe, the Middle East and Africa" },
    { name: `O'Brien "ops" \\ night`, description: "The operations team" },
    { name: "équipe ñ ✓", description: "The international team" },
    { name: "__proto__", description: "A name JavaScript objects treat apart" },
  ],
  stakes: "low",
  storeProbabilities: true,
};

const questionSetOf = (team: ChoiceQuestion): QuestionSet => ({
  questions: [team],
  read: ["title", "body"],
  model: "jev-1.14.0",
  thresholds: {},
});

const targetOf = (team: ChoiceQuestion): PollingTarget => ({
  project: { id: "proj_tickets", name: "Tickets" },
  table: "tickets",
  key: "id",
  onChange: "reset",
  questionSet: questionSetOf(team),
});

const STATE = { title: "Refund please", body: "I was charged twice" };
const HASH = stateHash(["title", "body"], STATE);

/** The state select's row of key 1 as the driver hands it back, stored at `HASH`. */
const ROW: PollingRow = {
  k: "1",
  s0: STATE.title,
  s1: STATE.body,
  h: HASH,
  x: false,
  c: "2026-11-19 09:00:00",
};

/** Unrounded numbers, as the model gives them: none may be cut to a fixed number of digits. */
const KEYED: Readonly<Record<string, number>> = Object.fromEntries([
  ["sales.emea", 0.7000000000000001],
  [`O'Brien "ops" \\ night`, 0.1 + 0.2],
  ["équipe ñ ✓", 1e-12],
  ["__proto__", 0.000123456789012345],
]);

const decidedTeam: Decision = {
  kind: "decided",
  value: "sales.emea",
  probabilityOrConfidence: 0.6,
  probabilities: KEYED,
};

function open(team: ChoiceQuestion = TEAM) {
  const client = recordingClient();
  const connector = createPollingConnector(plainDialect, client, targetOf(team), {
    lastChangedColumn: "updated_at",
    clock: new FakeClock(1_700_000_000_000),
    warn: () => undefined,
  });
  return { client, connector };
}

/** Writes `decision` for key 1 at `hash`, the stored row answering the hash check. */
async function write(
  client: RecordingClient,
  connector: ReturnType<typeof open>["connector"],
  decision: RecordDecision,
  hash = HASH,
) {
  client.answer([ROW]);
  const from = client.statements.length;
  const result = await connector.write("1", decision, hash);
  return { result, sent: client.statements.slice(from) };
}

/** The update a write sent, and the value it bound for each column it set. */
function updateOf(sent: readonly RecordedStatement[]) {
  const updates = sent.filter((statement) => statement.text.startsWith("update "));
  expect(updates).toHaveLength(1);
  const [update] = updates;
  if (update === undefined) {
    throw new Error("no update was sent");
  }
  const bound = new Map<string, unknown>();
  // Each `"column" = …:n`, the placeholder's colon after no digit (a time literal's `00:00` is not one).
  const setList = update.text.slice(
    update.text.indexOf(" set ") + 5,
    update.text.lastIndexOf(" where "),
  );
  for (const match of setList.matchAll(/"([a-z_]+)" = [^,]*?(?<![0-9]):([0-9]+)/g)) {
    const [, column = "", index = ""] = match;
    bound.set(column, update.params[Number(index) - 1]);
  }
  return { text: update.text, bound };
}

const team = (decision: Decision, status: RecordDecision["status"]): RecordDecision => ({
  decisions: { team: decision },
  status,
});

describe("the polling connector writes a choice's _probabilities", () => {
  it("binds the decided object as JSON text in the same guarded update as the confidence, status and hash, keys and numbers as they are", async () => {
    const { client, connector } = open();
    const { result, sent } = await write(client, connector, team(decidedTeam, "done"));
    expect(result).toEqual({ written: true });
    // The row-locked hash check, then one update, both inside one transaction.
    expect(sent.map((statement) => statement.inTransaction)).toEqual([true, true]);
    expect(sent[0]?.text).toMatch(/ for update$/);
    const { text, bound } = updateOf(sent);
    expect(text).toContain(`"team_probabilities" = :4`);
    expect([...bound.keys()]).toEqual([
      "team",
      "team_confidence",
      "team_probabilities",
      "facetdb_status",
      "facetdb_updated_at",
      "facetdb_state_hash",
    ]);
    expect(bound.get("team_confidence")).toBe(0.6);
    expect(bound.get("facetdb_state_hash")).toBe(HASH);
    const json = bound.get("team_probabilities");
    expect(typeof json).toBe("string");
    // Parsed back: every option by its own name, every number to the last digit, in option order.
    const parsed = JSON.parse(String(json)) as Record<string, number>;
    expect(Object.keys(parsed)).toEqual(TEAM.options.map((option) => option.name));
    expect(parsed).toEqual(KEYED);
    expect(parsed[`O'Brien "ops" \\ night`]).toBe(0.30000000000000004);
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
    // The option names travel inside the bound text, never in the statement.
    expect(text).not.toContain("O'Brien");
    expect(text).not.toContain("équipe");
  });

  it("binds NULL with the NULL confidence when the choice goes to review", async () => {
    const { client, connector } = open();
    const { result, sent } = await write(
      client,
      connector,
      team({ kind: "needs_review" }, "needs_review"),
    );
    expect(result).toEqual({ written: true });
    const { bound } = updateOf(sent);
    expect(bound.get("team_confidence")).toBeNull();
    expect(bound.has("team_probabilities")).toBe(true);
    expect(bound.get("team_probabilities")).toBeNull();
  });

  it("binds the model's object under a person's decision, as it keeps the model's confidence", async () => {
    const { client, connector } = open();
    const byPerson: Decision = { ...decidedTeam, value: "équipe ñ ✓" };
    const { sent } = await write(client, connector, { ...team(byPerson, "done"), reviewed: true });
    const { bound } = updateOf(sent);
    expect(bound.get("team")).toBe("équipe ñ ✓");
    expect(bound.get("facetdb_reviewed")).toBe(true);
    expect(JSON.parse(String(bound.get("team_probabilities")))).toEqual(KEYED);
  });

  it("binds NULL, and still writes, when core could not tie the answer to the present options", async () => {
    const { client, connector } = open();
    const untied: Decision = { kind: "decided", value: "sales.emea", probabilityOrConfidence: 0.6 };
    const { result, sent } = await write(client, connector, team(untied, "done"));
    expect(result).toEqual({ written: true });
    const { bound } = updateOf(sent);
    expect(bound.get("team_confidence")).toBe(0.6);
    expect(bound.has("team_probabilities")).toBe(true);
    expect(bound.get("team_probabilities")).toBeNull();
  });

  it("sends nothing for the column when the choice stores no list", async () => {
    const { client, connector } = open({ ...TEAM, storeProbabilities: false });
    const { sent } = await write(client, connector, team(decidedTeam, "done"));
    const { text, bound } = updateOf(sent);
    expect(text).not.toContain("_probabilities");
    expect(bound.get("team_confidence")).toBe(0.6);
  });

  it("leaves the column as it was on a write the hash refuses and on a status-only write", async () => {
    const { client, connector } = open();
    const refused = await write(client, connector, team(decidedTeam, "done"), "stale-hash");
    expect(refused.result).toEqual({ written: false });
    expect(refused.sent.some((statement) => statement.text.startsWith("update "))).toBe(false);

    const statusOnly = await write(client, connector, { decisions: {}, status: "error" });
    expect(statusOnly.result).toEqual({ written: true });
    const { text } = updateOf(statusOnly.sent);
    expect(text).not.toContain("_probabilities");
  });

  it("binds a list of 255 options past 32,767 bytes whole, as one parameter", async () => {
    const options = Array.from({ length: 255 }, (_, index) => ({
      name: `option ${index} "quoted" \\ ${"ü".repeat(100)}`,
      description: `Option ${index}`,
    }));
    const wide: ChoiceQuestion = { ...TEAM, options };
    const keyed = Object.fromEntries(
      options.map((option, index) => [option.name, 1 / (index + 3)]),
    );
    const { client, connector } = open(wide);
    const { sent } = await write(
      client,
      connector,
      team({ ...decidedTeam, value: options[0]?.name ?? "", probabilities: keyed }, "done"),
    );
    const json = String(updateOf(sent).bound.get("team_probabilities"));
    expect(Buffer.byteLength(json)).toBeGreaterThan(32_767);
    expect(JSON.parse(json)).toEqual(keyed);
  });

  it("never reads the column in the state select a poll and the write's hash check compare", async () => {
    const { client, connector } = open();
    client.answer([ROW]);
    await connector.read(["1"]);
    await write(client, connector, team(decidedTeam, "done"));
    for (const statement of client.statements.filter((one) => one.text.startsWith("select "))) {
      expect(statement.text).not.toContain("_probabilities");
    }
  });
});

describe("a polling source in side-table mode with storeProbabilities", () => {
  const sideTable: EngineTarget = {
    project: { id: "proj_tickets", name: "Tickets" },
    source: "tickets",
    table: "tickets",
    storage: "side-table",
    onChange: "reset",
    questionSet: questionSetOf(TEAM),
    urlVariable: "TICKETS_URL",
  };
  const deps = {
    clock: new FakeClock(),
    allowInsecure: false,
    storeShared: false,
    ...SILENT_VOICE,
  } as const;

  it("is refused at migrate, at the worker URL's check and at open, before anything is written anywhere", async () => {
    const client = recordingClient();
    const engine = pollingEngine(plainDialect, recordingConnect(client), {
      cursors: undefined,
    });
    const plan = await engine.planInstall(sideTable, "plain://admin@localhost/app", {
      ...deps,
      workerPassword: "a-long-random-password",
    });
    expect(plan.ok === false && plan.refusal.code).toBe("polling-side-table");
    const worker = "plain://facetdb_worker:a-long-random-password@localhost/app";
    expect(engine.checkUrl(sideTable, worker, deps)?.code).toBe("polling-side-table");
    await expect(engine.open(sideTable, worker, deps)).rejects.toBeInstanceOf(EngineRefusal);
    expect(client.statements.filter((statement) => !statement.text.startsWith("select"))).toEqual(
      [],
    );
  });
});
