import { readFile } from "node:fs/promises";
import { facetdb, judgeDraftSource, noul, VERSION, wordingWarnings } from "facetdb";
import { loadPlugin, type PackDefinition, type Plugin } from "facetdb/plugin";
import { describe, expect, it } from "vitest";
import plugin, { leads } from "./index.ts";
import {
  contactProblems,
  readSample,
  type Sample,
  type SampleRecord,
  shapeProblems,
  sharedWording,
  textOf,
  wordingOf,
  wordRuns,
} from "./testing/index.ts";

/**
 * The lead qualification pack: it parses through the SDK's own checks with no wording warning, its
 * four questions are low stakes with no thresholds of their own, it reads `company`, `role` and
 * `message` and never a name or an email address, its level names describe content, its sample
 * holds 50 complete labelled enquiries spread over every answer with each kind of non-buyer and the
 * price questions its budget question names, and the registry entry names the three packs. Nothing
 * here calls a model: the live run is not built yet.
 */

const QUESTIONS = [
  ["buyer_inquiry", "noul"],
  ["buying_stage", "score"],
  ["decision_maker", "noul"],
  ["budget_stated", "noul"],
] as const;
const LEVELS = ["not_buying", "researching", "evaluating", "ready_to_buy"] as const;
const READS = ["company", "role", "message"] as const;

/** A name that says where an option sits rather than what it means (the `typesafe-ai` skill). */
const POSITIONAL =
  /^(?:[a-z]|\d+|(?:option|choice|answer|level)_?\d+|first|second|third|fourth|fifth|last|left|right|top|bottom|middle)$/;

/** A field that would carry who the sender is: the pack reads none. */
const PERSONAL_FIELD = /name|e-?mail|phone|address/i;
/** An email address anywhere in a text. */
const EMAIL_ADDRESS = /[^\s@]+@[^\s@]+/g;

/** The fewest enquiries per label: the spread the sample is held to. */
const AT_LEAST_LEVEL = 8;
const AT_LEAST_NOUL = { yes: 7, unsure: 5 } as const;

/**
 * Each kind of sender who will buy nothing, as buyer_inquiry's no side names them, with the
 * enquiries that are that kind and the words that show it.
 */
const NON_BUYERS: Readonly<
  Record<string, { readonly ids: readonly string[]; readonly shows: RegExp }>
> = {
  "a vendor pitching its own service": { ids: ["e02", "e42"], shows: /agency|we place/i },
  "a job applicant": { ids: ["e15", "e33"], shows: /joining|hiring/i },
  "a student": { ids: ["e08", "e21"], shows: /thesis|class project/i },
  spam: { ids: ["e05", "e27"], shows: /guaranteed|congratulations/i },
  "an existing customer's support question": {
    ids: ["e11", "e39"],
    shows: /used your software|locked out/i,
  },
};

/**
 * Enquiries that ask what the product costs: budget_stated's no side says that states no budget,
 * and buying_stage puts the cost under evaluating, never ready_to_buy.
 */
const PRICE_QUESTIONS = ["e10", "e17", "e26"] as const;

/** A reseller and a consultant buying for a client: buyer_inquiry's yes side names them. */
const FOR_CLIENTS = { reseller: "e12", consultant: "e31" } as const;

/** Someone looking on a manager's behalf: decision_maker's no side names the case. */
const ON_A_MANAGERS_BEHALF = "e06";

/** The names in backticks in a text: the state fields a question or a description refers to. */
function contentNames(text: string): string[] {
  return [...text.matchAll(/`([^`]+)`/g)].map((match) => match[1] ?? "");
}

function questionOf(name: string): PackDefinition["questions"][number] {
  const question = leads.questions.find((candidate) => candidate.name === name);
  if (question === undefined) {
    throw new Error(`the leads pack has no question ${name}`);
  }
  return question;
}

/** The pack applied as the studio's "Start from a pack" applies it: a source draft over its fields. */
function applied(pack: PackDefinition) {
  const config = facetdb({
    model: "jev-1.14.0",
    sources: [
      {
        name: "enquiries",
        api: true,
        read: [...READS],
        questions: { placeholder: noul("Is this an enquiry?") },
      },
    ],
  });
  const questions = Object.fromEntries(
    pack.questions.map(({ name, ...question }) => [name, question]),
  );
  return judgeDraftSource(
    config,
    { name: "enquiries", questions, thresholds: pack.thresholds },
    {},
  );
}

function installed(found: Plugin) {
  return async (specifier: string): Promise<unknown> => {
    if (specifier === "@facetdb/packs") {
      return { default: found };
    }
    throw Object.assign(new Error(`Cannot find package '${specifier}'`), {
      code: "ERR_MODULE_NOT_FOUND",
    });
  };
}

function sample() {
  return readSample(new URL("./leads.sample.json", import.meta.url));
}

function labelled(records: readonly SampleRecord[], question: string, label: string) {
  return records.filter((record) => record.expected[question] === label);
}

function recordOf(records: readonly SampleRecord[], id: string): SampleRecord {
  const record = records.find((candidate) => candidate.id === id);
  if (record === undefined) {
    throw new Error(`the sample has no enquiry ${id}`);
  }
  return record;
}

/** Every field that would carry who the sender is, and every email address in any field. */
function personalProblems(enquiries: Sample): string[] {
  const problems: string[] = [];
  for (const record of enquiries.records) {
    for (const key of Object.keys(record).filter((candidate) => PERSONAL_FIELD.test(candidate))) {
      problems.push(`${record.id}: a ${key} field`);
    }
    const fields = Object.keys(record).filter((key) => key !== "id" && key !== "expected");
    for (const [address] of textOf(record, fields).matchAll(EMAIL_ADDRESS)) {
      problems.push(`${record.id}: an email address (${address})`);
    }
  }
  return problems;
}

describe("the leads pack's questions", () => {
  it("are a buying-stage score and three yes-or-no questions, and parse as a source's question set with no wording warning", () => {
    expect(leads.questions.map((question) => [question.name, question.type])).toEqual(
      QUESTIONS.map(([name, type]) => [name, type]),
    );
    const stage = questionOf("buying_stage");
    expect(stage.type === "score" && stage.levels.map((level) => level.name)).toEqual([...LEVELS]);
    const judged = applied(leads);
    if (!judged.ok) {
      throw new Error(
        `the pack does not parse as a source's questions: ${JSON.stringify(judged.issues)}`,
      );
    }
    expect(judged.questionSet.questions.map((question) => question.name)).toEqual(
      QUESTIONS.map(([name]) => name),
    );
    // The real check the loader and the studio run, never a copy of its rules: no counting, no
    // date comparison, no double negative.
    expect(judged.warnings).toEqual([]);
    expect(wordingWarnings(judged.questionSet, 0)).toEqual([]);
  });

  it("would be warned on by that same check had one of them a double negative or a count", () => {
    // The check above is live: the same path flags questions written the way the pack avoids.
    const judged = applied({
      ...leads,
      questions: leads.questions.map((question) => {
        if (question.name === "budget_stated") {
          return {
            ...question,
            instructions: "Is it not true that the enquiry in `message` names no budget?",
          };
        }
        if (question.name === "decision_maker") {
          return {
            ...question,
            instructions: "How many people in `message` must approve the purchase?",
          };
        }
        return question;
      }),
    });
    expect(judged.ok && judged.warnings.map((warning) => warning.code).sort()).toEqual([
      "counting",
      "double-negative",
    ]);
  });

  it("are all low stakes and set no thresholds of their own", () => {
    expect(
      Object.fromEntries(leads.questions.map((question) => [question.name, question.stakes])),
    ).toEqual({
      buyer_inquiry: "low",
      buying_stage: "low",
      decision_maker: "low",
      budget_stated: "low",
    });
    expect(leads.thresholds).toEqual({});
  });

  it("read `company`, `role` and `message`, and never a name or an email address", () => {
    expect(leads.reads).toEqual([...READS]);
    expect((leads.reads ?? []).filter((field) => PERSONAL_FIELD.test(field))).toEqual([]);
    // Every field a question names is one the pack reads, and together they name all three.
    const named = leads.questions.map((question) => contentNames(wordingOf(question).join("\n")));
    for (const [index, names] of named.entries()) {
      expect(
        names.filter((name) => !(READS as readonly string[]).includes(name)),
        `${index}`,
      ).toEqual([]);
    }
    expect(new Set(named.flat())).toEqual(new Set(READS));
    // The description says what the pack reads and what it never reads, how its thresholds follow
    // from its stakes, what a project adds, and when buyer_inquiry turns high stakes.
    const description = leads.description ?? "";
    expect([...new Set(contentNames(description))]).toEqual([...READS]);
    for (const words of [
      "reads no name and no email address",
      "adds its own question",
      "low stakes",
      "0.70",
      "0.30",
      "0.50",
      "discards an enquiry on a buyer_inquiry no should set that question's stakes to high",
      "a project should name it in the questions",
    ]) {
      expect(description, words).toContain(words);
    }
  });

  it("name the cases their no sides turn on: a non-buyer of each kind, a manager's errand, a question about the price", () => {
    const sides = (name: string) => {
      const question = questionOf(name);
      return question.type === "noul" ? (question.criteria?.false ?? "") : "";
    };
    for (const kind of ["vendor", "job applicant", "student", "spam", "existing customer"]) {
      expect(sides("buyer_inquiry"), kind).toContain(kind);
    }
    expect(sides("decision_maker")).toContain("their manager asked them");
    expect(sides("budget_stated")).toContain("asks what the product costs");
    // A reseller and a consultant sit on buyer_inquiry's yes side, and the cost on evaluating alone.
    const buyer = questionOf("buyer_inquiry");
    const yes = buyer.type === "noul" ? (buyer.criteria?.true ?? "") : "";
    expect(yes).toContain("a reseller or a consultant");
    const stage = questionOf("buying_stage");
    const levels = stage.type === "score" ? stage.levels : [];
    expect(
      levels
        .filter((level) => /cost|price/.test(level.description ?? ""))
        .map((level) => level.name),
    ).toEqual(["evaluating"]);
  });

  it("name every level by what it means, never by where it sits, and keep each level's words its own", () => {
    const stage = questionOf("buying_stage");
    if (stage.type !== "score") {
      throw new Error("buying_stage is a score");
    }
    for (const level of stage.levels) {
      expect(level.name, level.name).not.toMatch(POSITIONAL);
    }
    // Wording two levels share pulls probability between them: no run of three words with a
    // content word in it appears in two descriptions.
    const runsOf = (text: string) =>
      new Set(wordRuns(text, 3).filter((run) => run.split(" ").some((word) => word.length >= 5)));
    const descriptions = stage.levels.map((level) => level.description ?? "");
    descriptions.forEach((description, index) => {
      for (const other of descriptions.slice(index + 1)) {
        const otherRuns = runsOf(other);
        expect([...runsOf(description)].filter((run) => otherRuns.has(run))).toEqual([]);
      }
    });
  });
});

describe("the leads pack's sample", () => {
  it("holds 50 complete enquiries, each with its own id and an allowed label for every question", async () => {
    const enquiries = await sample();
    expect(enquiries.pack).toBe("leads");
    expect(enquiries.fields).toEqual([...READS]);
    expect(enquiries.records).toHaveLength(50);
    expect(new Set(enquiries.records.map((record) => record.id)).size).toBe(50);
    expect(shapeProblems(leads, enquiries)).toEqual([]);
  });

  it("holds no name or email field and no email address in any enquiry", async () => {
    const enquiries = await sample();
    for (const record of enquiries.records) {
      expect(Object.keys(record).sort(), record.id).toEqual([
        "company",
        "expected",
        "id",
        "message",
        "role",
      ]);
    }
    expect(personalProblems(enquiries)).toEqual([]);
  });

  it("would be refused by that check had an enquiry a name field or an email address", async () => {
    // The check above is live: a record carrying who the sender is fails it, by field and by text.
    const enquiries = await sample();
    const [first, second, ...rest] = enquiries.records;
    if (first === undefined || second === undefined) {
      throw new Error("the sample holds fewer than two enquiries");
    }
    const broken = {
      ...enquiries,
      records: [
        { ...first, full_name: "Someone Invented" },
        { ...second, message: `${String(second["message"])} Write to me at sam@quorrin.example.` },
        ...rest,
      ],
    };
    expect(personalProblems(broken)).toEqual([
      `${first.id}: a full_name field`,
      `${second.id}: an email address (sam@quorrin.example.)`,
    ]);
  });

  it("spreads every question over its answers: each buying stage, and yes and unsure on each yes-or-no question", async () => {
    const { records } = await sample();
    for (const level of LEVELS) {
      expect(labelled(records, "buying_stage", level).length, level).toBeGreaterThanOrEqual(
        AT_LEAST_LEVEL,
      );
    }
    for (const [question, type] of QUESTIONS) {
      if (type !== "noul") {
        continue;
      }
      for (const [answer, count] of Object.entries(AT_LEAST_NOUL)) {
        expect(
          labelled(records, question, answer).length,
          `${question}: ${answer}`,
        ).toBeGreaterThanOrEqual(count);
      }
    }
  });

  it("holds each kind of non-buyer, labelled no on buyer_inquiry and not_buying", async () => {
    const { records } = await sample();
    expect(Object.keys(NON_BUYERS)).toHaveLength(5);
    for (const [kind, { ids, shows }] of Object.entries(NON_BUYERS)) {
      expect(ids.length, kind).toBeGreaterThan(0);
      for (const id of ids) {
        const record = recordOf(records, id);
        expect(textOf(record, READS), `${kind}: ${id}`).toMatch(shows);
        expect(record.expected["buyer_inquiry"], `${kind}: ${id}`).toBe("no");
        expect(record.expected["buying_stage"], `${kind}: ${id}`).toBe("not_buying");
      }
    }
  });

  it("holds questions about the price labelled no on budget_stated and evaluating on buying_stage, and a manager's errand labelled no on decision_maker", async () => {
    const { records } = await sample();
    expect(PRICE_QUESTIONS.length).toBeGreaterThanOrEqual(2);
    for (const id of PRICE_QUESTIONS) {
      const record = recordOf(records, id);
      expect(textOf(record, ["message"]), id).toMatch(/cost|price|how much/i);
      expect(record.expected["budget_stated"], id).toBe("no");
      expect(record.expected["buying_stage"], id).toBe("evaluating");
    }
    const errand = recordOf(records, ON_A_MANAGERS_BEHALF);
    expect(textOf(errand, ["message"])).toMatch(/manager asked me/i);
    expect(errand.expected["decision_maker"]).toBe("no");
  });

  it("holds a reseller and a consultant buying for a client, labelled yes on buyer_inquiry", async () => {
    const { records } = await sample();
    for (const [kind, id] of Object.entries(FOR_CLIENTS)) {
      const record = recordOf(records, id);
      expect(textOf(record, READS).toLowerCase(), id).toContain(kind);
      expect(record.expected["buyer_inquiry"], id).toBe("yes");
    }
  });

  it("shares no quoted phrase and no run of four words with any question's wording", async () => {
    // Criteria that repeat the sample's own hard cases would test the sample against itself.
    expect(sharedWording(leads, await sample())).toEqual([]);
  });

  it("holds only invented contacts: .example domains and no phone number", async () => {
    expect(contactProblems(leads, await sample())).toEqual([]);
  });
});

describe("the packs plugin with the leads pack", () => {
  it("passes loadPlugin's checks with the three packs, and its registry entry and package name all three", async () => {
    const loaded = await loadPlugin("packs", {
      coreVersion: VERSION,
      importModule: installed(plugin),
    });
    expect(Object.keys(loaded.packs)).toEqual(["marketplace", "support", "leads"]);
    expect(loaded.packs["leads"]).toBe(leads);
    const entry = JSON.parse(
      await readFile(new URL("../../../registry/plugins/packs.json", import.meta.url), "utf8"),
    ) as { description: string };
    const manifest = JSON.parse(
      await readFile(new URL("../package.json", import.meta.url), "utf8"),
    ) as { description: string };
    for (const pack of [
      "marketplace trust and safety",
      "support inbox triage",
      "lead qualification",
    ]) {
      expect(entry.description, pack).toContain(pack);
    }
    expect(entry.description.length).toBeLessThanOrEqual(160);
    expect(manifest.description).toBe(entry.description);
  });
});
