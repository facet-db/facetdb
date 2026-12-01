import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  type ConfigDraft,
  type CurrentFile,
  type LoadText,
  planApply,
  planApplyInPlace,
  spliceInPlace,
} from "./apply.ts";
import type { DraftPlugins } from "./draft.ts";
import type { ProjectConfig } from "./dsl.ts";
import { placeBlocks } from "./file-blocks.ts";
import { configFileSource, toProjectJson } from "./json.ts";
import { loadConfig, loadConfigText } from "./load.ts";

/**
 * Apply writes only the block of facetdb.config.ts a draft changes, keeps every other byte as
 * written, and writes nothing it has not loaded back to the project the draft was judged against.
 * Each file here is a real one in a scratch project, loaded by the real loader.
 */

const here = dirname(fileURLToPath(import.meta.url));
const packageDir = join(here, "..", "..");
const repository = join(packageDir, "..", "..");
const PATH = "facetdb.config.ts";
const ENV = { DATABASE_URL: "postgres://facetdb_worker:pw@localhost:5432/app" };
/** The worker's plugins as a draft's alerts and plugins are judged with: these tests accept all. */
const PLUGINS: DraftPlugins = { refusals: () => [], check: () => [] };

const scratch: string[] = [];

afterEach(async () => {
  for (const dir of scratch.splice(0)) {
    await chmod(dir, 0o755).catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

type Project = {
  readonly dir: string;
  readonly current: CurrentFile;
  readonly loadText: LoadText;
  readonly load: (text: string) => Promise<ProjectConfig>;
};

/** A project directory holding `text` as its config file, "facetdb" and the plugins resolvable. */
async function projectWith(text: string): Promise<Project> {
  const dir = await mkdtemp(join(tmpdir(), "facetdb-blocks-"));
  scratch.push(dir);
  await mkdir(join(dir, "node_modules", "@facetdb"), { recursive: true });
  await symlink(packageDir, join(dir, "node_modules", "facetdb"));
  await symlink(
    join(repository, "plugins", "github"),
    join(dir, "node_modules", "@facetdb", "github"),
  );
  await symlink(
    join(repository, "plugins", "slack"),
    join(dir, "node_modules", "@facetdb", "slack"),
  );
  await writeFile(join(dir, PATH), text);
  const options = { projectDir: dir, env: ENV, stderr: { write: () => true }, quiet: true };
  const { config } = await loadConfig(PATH, options);
  const load = async (other: string) => (await loadConfigText(PATH, other, options)).config;
  return { dir, current: { path: PATH, text, config }, loadText: load, load };
}

async function planned(project: Project, draft: ConfigDraft, loadText = project.loadText) {
  const result = await planApplyInPlace(project.current, draft, ENV, loadText, undefined, PLUGINS);
  if (!result.ok) {
    throw new Error(`the draft is refused: ${JSON.stringify(result.issues)}`);
  }
  return result.plan;
}

/** The lines a diff removes and adds, without its headers. */
function changes(diff: string): string[] {
  return diff.split("\n").filter((line) => /^[-+](?![-+]{2} )/.test(line));
}

const json = (config: ProjectConfig) => JSON.stringify(toProjectJson(config));

let EXAMPLE = "";
/** The triage example as a person keeps it: comments, `github.issues(...)`, and a cap of 1_000_000. */
let TRIAGE = "";
const CAP_LINE = "  spendingCap: 1_000_000, // tokens a month\n";

beforeAll(async () => {
  EXAMPLE = await readFile(
    join(packageDir, "examples", "github-triage", "facetdb.config.ts"),
    "utf8",
  );
  TRIAGE = EXAMPLE.replace('  model: "jev-1.14.0",\n', `  model: "jev-1.14.0",\n${CAP_LINE}`);
});

/** A list-form file of a person's own, two-space indented, with comments. */
const LISTINGS = [
  "// Listings, checked for scams.",
  'import { env, facetdb, noul } from "facetdb";',
  "",
  "export default facetdb({",
  '  model: "jev-1.14.0", // pinned',
  "  // the monthly cap, in tokens",
  "  spendingCap: 500_000,",
  "  sources: [",
  "    {",
  '      name: "listings",',
  '      database: env("DATABASE_URL"), // the variable, never its value',
  '      table: "listings",',
  '      read: ["title", "body"],',
  "      questions: {",
  '        is_scam: noul("Is this listing a scam?"),',
  "      },",
  "    },",
  "  ],",
  "});",
  "",
].join("\n");

const newQuestion = (config: ProjectConfig, name: string, question: object): ConfigDraft => {
  const [source] = toProjectJson(config).sources;
  if (source === undefined) {
    throw new Error("the project has a source");
  }
  return { source: { name: source.name, questions: { ...source.questions, [name]: question } } };
};

describe("Apply writes only the block a draft changes", () => {
  it("adds a first channel to the triage example as one line below model, every other byte as written", async () => {
    const project = await projectWith(TRIAGE);
    const plan = await planned(project, { project: { alerts: { channels: ["slack:#triage"] } } });

    expect(plan.whole).toBe(false);
    expect(plan.dropsOwnText).toBe(false);
    expect(plan.after).toBe(
      TRIAGE.replace(CAP_LINE, `  alerts: {"channels":["slack:#triage"]},\n${CAP_LINE}`),
    );
    expect(changes(plan.diff)).toEqual(['+  alerts: {"channels":["slack:#triage"]},']);
    // What is written loads to the project the draft was judged against.
    expect(json(await project.load(plan.after))).toBe(json(plan.config));
  });

  it("changes the spending cap on its own line, the comment after it kept", async () => {
    const project = await projectWith(TRIAGE);
    const plan = await planned(project, { project: { spendingCap: 2_000_000 } });

    expect(plan.whole).toBe(false);
    // 1_000_000 is the exporter's 1000000 written the person's way: nothing of theirs is lost.
    expect(plan.dropsOwnText).toBe(false);
    expect(plan.after).toBe(
      TRIAGE.replace(CAP_LINE, "  spendingCap: 2000000, // tokens a month\n"),
    );
  });

  it("changes a plugin's setting in the plugins block alone", async () => {
    const project = await projectWith(TRIAGE);
    const plan = await planned(project, {
      project: {
        plugins: {
          github: {
            token: { env: "GITHUB_TOKEN" },
            webhookSecret: { env: "GITHUB_WEBHOOK_SECRET" },
            apiUrl: "https://ghe.example.com/api/v3",
          },
        },
      },
    });

    expect(plan.whole).toBe(false);
    expect(plan.dropsOwnText).toBe(false);
    const [head, rest] = TRIAGE.split("  plugins: {\n") as [string, string];
    const tail = rest.slice(rest.indexOf("  },\n") + "  },\n".length);
    expect(plan.after.startsWith(head)).toBe(true);
    expect(plan.after.endsWith(tail)).toBe(true);
    expect(plan.after).toContain(
      '    "github": { "token": env("GITHUB_TOKEN"), "webhookSecret": env("GITHUB_WEBHOOK_SECRET"), "apiUrl": "https://ghe.example.com/api/v3" },',
    );
    expect(json(await project.load(plan.after))).toBe(json(plan.config));
  });

  it("adds a question to the triage source: github.issues(...), the actions and 1_000_000 stay as written, and the file loads to the judged project", async () => {
    const project = await projectWith(TRIAGE);
    const plan = await planned(
      project,
      newQuestion(project.current.config, "is_duplicate", {
        type: "noul",
        instructions: "Is this a duplicate of another open issue?",
        stakes: "low",
      }),
    );

    expect(plan.whole).toBe(false);
    const questionsAt = TRIAGE.indexOf("  questions: {");
    const thresholdsAt = TRIAGE.indexOf("  thresholds: {");
    // Everything before the questions block and from the thresholds on is the file's own bytes.
    expect(plan.after.startsWith(TRIAGE.slice(0, questionsAt))).toBe(true);
    expect(plan.after.endsWith(TRIAGE.slice(thresholdsAt))).toBe(true);
    expect(plan.after).toContain(
      '  source: github.issues({ repo: "your-org/your-repo", include: ["issues", "pull_requests"] }),',
    );
    expect(plan.after).toContain(CAP_LINE);
    expect(plan.after).not.toContain("sourceCall");
    expect(plan.after).toContain(
      '    "is_duplicate": noul("Is this a duplicate of another open issue?"),',
    );
    // The questions were strings joined with +: code of the person's own, lost and said so.
    expect(plan.dropsOwnText).toBe(true);
    expect(json(await project.load(plan.after))).toBe(json(plan.config));
  });

  it("writes nothing for a draft that changes nothing, where the whole-file write would rewrite the file", async () => {
    const project = await projectWith(TRIAGE);
    const draft = { project: { spendingCap: 1_000_000 } };
    const plan = await planned(project, draft);

    expect(plan.changed).toBe(false);
    expect(plan.after).toBe(TRIAGE);
    expect(plan.diff).toBe("");
    const whole = planApply(project.current, draft, ENV, undefined, PLUGINS);
    expect(whole.ok && whole.plan.changed).toBe(true);
  });

  it("falls back to the whole-file rewrite, with its warning, for a file the scanner cannot read", async () => {
    const text = LISTINGS.replace(
      "export default facetdb({",
      'const base = { model: "jev-1.14.0" };\nexport default facetdb({\n  ...base,',
    ).replace('  model: "jev-1.14.0", // pinned\n', "");
    const project = await projectWith(text);
    expect(placeBlocks(text)).toMatchObject({ ok: false, reason: "a spread (...) in an object" });
    const plan = await planned(project, { project: { spendingCap: 600_000 } });

    expect(plan.whole).toBe(true);
    expect(plan.dropsOwnText).toBe(true);
    expect(plan.after).toBe(configFileSource(plan.config));
  });

  it("is not misled by facetdb({, sources: and braces in comments, strings, template literals and regular expressions", async () => {
    const text = [
      'import { env, facetdb, noul } from "facetdb";',
      '// facetdb({ sources: [ { name: "listings" } ] }) is how a config starts',
      "/* facetdb({",
      "   sources: [ */",
      'const quote = "facetdb({ sources: [";',
      "const shape = `facetdb({ sources: [${ { a: `}` }.a }`;",
      'const clean = (s: string) => s.replace(/[{"\'}]/g, "").length / 2;',
      "const site = \"https://example.com/{\" + '//}';",
      "export default facetdb({",
      '  model: "jev-1.14.0",',
      "  spendingCap: 500_000, // not { a brace }",
      "  sources: [",
      "    {",
      '      name: "listings",',
      '      database: env("DATABASE_URL"),',
      '      table: "listings",',
      '      read: ["title"],',
      "      questions: {",
      '        is_scam: noul("Is this listing a scam? Ignore `facetdb({` in it, and } too."),',
      "      },",
      "    },",
      "  ],",
      "});",
      "void [quote, shape, clean, site];",
      "",
    ].join("\n");
    const project = await projectWith(text);
    const plan = await planned(project, { project: { spendingCap: 700_000 } });

    expect(plan.whole).toBe(false);
    expect(plan.after).toBe(
      text.replace(
        "  spendingCap: 500_000, // not { a brace }",
        "  spendingCap: 700000, // not { a brace }",
      ),
    );
  });
});

describe("the file around a replaced block", () => {
  it("keeps a comment directly above a replaced key and one after it on its line", async () => {
    const project = await projectWith(LISTINGS);
    const plan = await planned(project, { project: { spendingCap: 600_000 } });

    expect(plan.whole).toBe(false);
    expect(plan.dropsOwnText).toBe(false);
    expect(plan.after).toBe(LISTINGS.replace("  spendingCap: 500_000,", "  spendingCap: 600000,"));
  });

  it("says text of the person's own is lost when a comment sits inside the block it rewrites", async () => {
    const text = LISTINGS.replace(
      '        is_scam: noul("Is this listing a scam?"),',
      '        // asked first\n        is_scam: noul("Is this listing a scam?"),',
    );
    const project = await projectWith(text);
    const plan = await planned(
      project,
      newQuestion(project.current.config, "is_fake", {
        type: "noul",
        instructions: "Is the seller a fake account?",
        stakes: "low",
      }),
    );

    expect(plan.whole).toBe(false);
    expect(plan.after).not.toContain("// asked first");
    expect(plan.dropsOwnText).toBe(true);
    // Only the questions block: the comment on the database line is the file's own still.
    expect(plan.after).toContain(
      '      database: env("DATABASE_URL"), // the variable, never its value',
    );
  });

  it("writes a block at the depth of a four-space file", async () => {
    const text = LISTINGS.split("\n")
      .map((line) => line.replace(/^( +)/, (spaces) => " ".repeat(spaces.length * 2)))
      .join("\n");
    const project = await projectWith(text);
    const plan = await planned(
      project,
      newQuestion(project.current.config, "is_fake", {
        type: "noul",
        instructions: "Is the seller a fake account?",
        stakes: "low",
      }),
    );

    expect(plan.whole).toBe(false);
    // The key and its closing brace at the file's depth (twelve spaces); inside, the exporter's two.
    expect(plan.after).toContain(
      [
        "            questions: {",
        '              "is_scam": noul("Is this listing a scam?"),',
        '              "is_fake": noul("Is the seller a fake account?"),',
        "            },",
      ].join("\n"),
    );
    expect(changes(plan.diff)).toEqual([
      '-                is_scam: noul("Is this listing a scam?"),',
      '+              "is_scam": noul("Is this listing a scam?"),',
      '+              "is_fake": noul("Is the seller a fake account?"),',
    ]);
  });

  it("keeps CRLF line endings and a byte order mark, and writes its own lines with CRLF", async () => {
    const text = `﻿${LISTINGS.replaceAll("\n", "\r\n")}`;
    const project = await projectWith(text);
    const plan = await planned(project, { project: { alerts: { channels: ["slack:#ops"] } } });

    expect(plan.whole).toBe(false);
    expect(plan.after.startsWith("﻿")).toBe(true);
    expect(plan.after.replaceAll("\r\n", "")).not.toContain("\n");
    expect(plan.after).toBe(
      text.replace(
        '  model: "jev-1.14.0", // pinned\r\n',
        '  model: "jev-1.14.0", // pinned\r\n  alerts: {"channels":["slack:#ops"]},\r\n',
      ),
    );
  });

  it("refuses a file that mixes line endings, and Apply writes it whole", async () => {
    const text = LISTINGS.replace("\n", "\r\n");
    const project = await projectWith(text);
    expect(placeBlocks(text)).toMatchObject({ ok: false, reason: "the file mixes line endings" });
    const plan = await planned(project, { project: { spendingCap: 600_000 } });
    expect(plan.whole).toBe(true);
  });

  it("appends a new source below the last, with no trailing comma where the file writes none", async () => {
    const text = LISTINGS.replace("    },\n  ],\n});", "    }\n  ]\n});");
    const project = await projectWith(text);
    const plan = await planned(project, {
      source: {
        name: "offers",
        database: { env: "DATABASE_URL" },
        table: "offers",
        read: ["title"],
        questions: {
          is_spam: { type: "noul", instructions: "Is this offer spam?", stakes: "low" },
        },
      },
    });

    expect(plan.whole).toBe(false);
    expect(plan.dropsOwnText).toBe(false);
    expect(plan.after).toBe(
      text.replace(
        "    }\n  ]\n});",
        [
          "    },",
          "    {",
          '      name: "offers",',
          '      database: env("DATABASE_URL"),',
          '      table: "offers",',
          '      read: ["title"],',
          "      questions: {",
          '        "is_spam": noul("Is this offer spam?"),',
          "      },",
          "    }",
          "  ]",
          "});",
        ].join("\n"),
      ),
    );
    expect(json(await project.load(plan.after))).toBe(json(plan.config));
  });

  it("adds a name a new block calls to the import from facetdb", async () => {
    const project = await projectWith(LISTINGS);
    const plan = await planned(
      project,
      newQuestion(project.current.config, "category", {
        type: "choice",
        instructions: "Which category is this listing in?",
        options: [
          { name: "cars", description: "Cars and vans" },
          { name: "homes", description: "Houses and flats" },
        ],
        stakes: "low",
        storeProbabilities: false,
      }),
    );

    expect(plan.whole).toBe(false);
    expect(plan.after).toContain('import { env, facetdb, noul, choice } from "facetdb";');
    expect(json(await project.load(plan.after))).toBe(json(plan.config));
  });

  it("removes the alerts key when the last channel goes, its lines alone", async () => {
    const text = LISTINGS.replace(
      "  // the monthly cap, in tokens\n",
      '  alerts: { channels: ["slack:#ops"] },\n  // the monthly cap, in tokens\n',
    );
    const project = await projectWith(text);
    const plan = await planned(project, { project: { alerts: null } });

    expect(plan.whole).toBe(false);
    expect(plan.after).toBe(LISTINGS);
  });

  it("rewrites the plugins block when a plugin is gone, and removes the key with the last one", async () => {
    const project = await projectWith(TRIAGE);
    const { config } = project.current;
    const withoutSlack = {
      ...config,
      plugins: { github: config.plugins?.["github"] ?? {} },
    } as ProjectConfig;
    const one = await spliceInPlace(project.current, config, withoutSlack, project.loadText);
    expect(one?.after).toBeDefined();
    expect(one?.after).not.toContain("SLACK_WEBHOOK_TRIAGE");
    expect(one?.after).toContain("source: github.issues(");

    const { plugins: _plugins, ...none } = config;
    const gone = await spliceInPlace(project.current, config, none, project.loadText);
    expect(gone?.after).toBe(
      TRIAGE.slice(0, TRIAGE.indexOf("  plugins: {")) +
        TRIAGE.slice(TRIAGE.indexOf("  questions: {")),
    );
  });

  it("writes the file whole when the one source of `source:` would become two", async () => {
    const project = await projectWith(TRIAGE);
    const plan = await planned(project, {
      source: {
        name: "checks",
        api: true,
        read: ["title"],
        questions: {
          is_bug: { type: "noul", instructions: "Is this a bug report?", stakes: "low" },
        },
      },
    });

    expect(plan.whole).toBe(true);
    expect(plan.dropsOwnText).toBe(true);
  });

  it("writes a source draft whole when sources is built by code, and still places a project draft", async () => {
    const text = LISTINGS.replace("  sources: [", "  sources: ([").replace(
      "  ],\n});",
      "  ]).map((s) => s),\n});",
    );
    const project = await projectWith(text);
    const placed = placeBlocks(text);
    expect(placed.ok && placed.file.sources).toMatchObject({ ok: false });

    const source = await planned(
      project,
      newQuestion(project.current.config, "is_fake", {
        type: "noul",
        instructions: "Is the seller a fake account?",
        stakes: "low",
      }),
    );
    expect(source.whole).toBe(true);
    const cap = await planned(project, { project: { spendingCap: 600_000 } });
    expect(cap.whole).toBe(false);
    expect(cap.after).toBe(text.replace("  spendingCap: 500_000,", "  spendingCap: 600000,"));
  });
});

describe("a value the DSL lets a person write in two places is left in one", () => {
  /** The reviewer's file: a threshold written inside the question, no source-level `thresholds`. */
  const RUSH = '    rush: noul("Is it a rush order?", { thresholds: { yesAbove: 0.9 } }),';
  const oneSource = (questions: string, before = "") =>
    [
      'import { github } from "@facetdb/github";',
      'import { facetdb, noul } from "facetdb";',
      before,
      "export default facetdb({",
      '  source: github.issues({ repo: "acme/web" }),',
      '  read: ["title"],',
      '  model: "jev-1.14.0",',
      "  spendingCap: 500_000,",
      "  questions: {",
      questions,
      "  },",
      "});",
      "",
    ].join("\n");
  const listForm = (questions: string, extra = "") =>
    [
      'import { env, facetdb, noul } from "facetdb";',
      "",
      "export default facetdb({",
      '  model: "jev-1.14.0",',
      "  sources: [",
      "    {",
      '      name: "orders",',
      '      database: env("DATABASE_URL"),',
      '      table: "orders",',
      '      read: ["title"],',
      extra,
      "      questions: {",
      questions.replace(/^ {4}/, "        "),
      "      },",
      "    },",
      "  ],",
      "});",
      "",
    ]
      .filter((line) => line !== "")
      .join("\n")
      .concat("\n");
  const thresholdDraft = (config: ProjectConfig, yesAbove: number): ConfigDraft => {
    const [source] = config.sources;
    if (source === undefined) {
      throw new Error("the project has a source");
    }
    return { source: { name: source.name, thresholds: { rush: { yesAbove } } } };
  };
  const timesIn = (text: string, part: string) => text.split(part).length - 1;

  it.each([
    ["the one-source form", oneSource(RUSH)],
    ["sources: [...]", listForm(RUSH)],
  ])(
    "writes a threshold changed on the Questions page once, in %s, the question's own taken out",
    async (_form, text) => {
      const project = await projectWith(text);
      const plan = await planned(project, thresholdDraft(project.current.config, 0.8));

      expect(plan.whole).toBe(false);
      expect(timesIn(plan.after, "yesAbove")).toBe(1);
      expect(plan.after).toContain('{"rush":{"yesAbove":0.8}}');
      expect(plan.after).not.toContain("0.9");
      expect(plan.after).toContain('"rush": noul("Is it a rush order?"),');
      // The question's own threshold was the person's text, and it is gone: said so.
      expect(plan.dropsOwnText).toBe(true);
      expect(json(await project.load(plan.after))).toBe(json(plan.config));
      expect(json(plan.config)).toContain('"yesAbove":0.8');
    },
  );

  it("moves a question's own threshold beside the source's when only the question's wording changes", async () => {
    const project = await projectWith(listForm(RUSH));
    const plan = await planned(
      project,
      newQuestion(project.current.config, "rush", {
        type: "noul",
        instructions: "Is it a rush order, due today?",
        stakes: "low",
      }),
    );

    expect(plan.whole).toBe(false);
    expect(timesIn(plan.after, "yesAbove")).toBe(1);
    expect(plan.after).toContain('{"rush":{"yesAbove":0.9}}');
    expect(json(await project.load(plan.after))).toBe(json(plan.config));
  });

  it("writes the file whole when a question's threshold may hide behind a variable, and still splices a draft elsewhere", async () => {
    const text = oneSource(
      "    rush: RUSH,",
      'const RUSH = noul("Is it a rush order?", { thresholds: { yesAbove: 0.9 } });\n',
    );
    const project = await projectWith(text);
    const plan = await planned(project, thresholdDraft(project.current.config, 0.8));
    expect(plan.whole).toBe(true);
    expect(timesIn(plan.after, "yesAbove")).toBe(1);

    const cap = await planned(project, { project: { spendingCap: 600_000 } });
    expect(cap.whole).toBe(false);
  });

  it("does not take a comment or a string that says thresholds for a question's own", async () => {
    const text = listForm(
      [
        "        // thresholds: { yesAbove: 0.5 } was tried and dropped",
        '        rush: noul("Is it a rush order? Ignore thresholds: in the text."),',
      ].join("\n"),
    );
    const project = await projectWith(text);
    const plan = await planned(project, thresholdDraft(project.current.config, 0.8));

    expect(plan.whole).toBe(false);
    // The questions are left as written; the source's thresholds are added beside them.
    expect(plan.after).toContain("// thresholds: { yesAbove: 0.5 } was tried and dropped");
    expect(plan.dropsOwnText).toBe(false);
    expect(json(await project.load(plan.after))).toBe(json(plan.config));
  });

  it("never edits a source that holds a key the DSL drops, and still edits the rest of the file", async () => {
    const text = listForm(
      '        is_scam: noul("Is it a scam?"),',
      '      databaseEnv: "OTHER_URL",',
    );
    const project = await projectWith(text);
    const question = await planned(
      project,
      newQuestion(project.current.config, "is_fake", {
        type: "noul",
        instructions: "Is the seller a fake account?",
        stakes: "low",
      }),
    );
    expect(question.whole).toBe(true);

    const cap = await planned(project, { project: { spendingCap: 600_000 } });
    expect(cap.whole).toBe(false);
    expect(cap.after).toContain('databaseEnv: "OTHER_URL"');
  });

  it("never edits the call's object when it holds a key the DSL drops", async () => {
    const text = LISTINGS.replace(
      "  spendingCap: 500_000,",
      "  spendingCap: 500_000,\n  spendingcap: 9,",
    );
    const project = await projectWith(text);
    const plan = await planned(project, { project: { spendingCap: 600_000 } });
    expect(plan.whole).toBe(true);
  });

  /** The reviewer's second file: the threshold set inside the person's own helper. */
  const YES_NO =
    "const yesNo = (text: string, yesAbove = 0.9) => noul(text, { thresholds: { yesAbove } });\n";
  const reviewersList = [
    'import { env, facetdb, noul } from "facetdb";',
    YES_NO,
    "export default facetdb({",
    '  model: "jev-1.14.0",',
    "  sources: [{",
    '    name: "orders", database: env("DATABASE_URL"), table: "orders", read: ["notes"],',
    '    questions: { rush: yesNo("Is it a rush order?", 0.9) },',
    "  }],",
    "});",
    "",
  ].join("\n");

  it.each([
    ["the one-source form", oneSource('    rush: yesNo("Is it a rush order?", 0.9),', YES_NO)],
    ["sources: [...]", reviewersList],
    [
      "noul(…, opts())",
      oneSource(
        '    rush: noul("Is it a rush order?", opts()),',
        "const opts = () => ({ thresholds: { yesAbove: 0.9 } });\n",
      ),
    ],
  ])(
    "writes the file whole, the threshold once, when a question's options come from code: %s",
    async (_form, text) => {
      const project = await projectWith(text);
      const plan = await planned(project, thresholdDraft(project.current.config, 0.8));

      expect(plan.whole).toBe(true);
      expect(plan.dropsOwnText).toBe(true);
      expect(timesIn(plan.after, "yesAbove")).toBe(1);
      expect(plan.after).not.toContain("0.9");
      expect(json(await project.load(plan.after))).toBe(json(plan.config));
      expect(json(plan.config)).toContain('"yesAbove":0.8');
    },
  );

  it("still splices a draft that touches neither questions nor thresholds of such a source", async () => {
    const project = await projectWith(reviewersList);
    const plan = await planned(project, { project: { spendingCap: 600_000 } });
    expect(plan.whole).toBe(false);
    expect(plan.after).toContain('rush: yesNo("Is it a rush order?", 0.9)');
  });

  it.each([
    [
      "a noul shadowed by a parameter",
      oneSource(
        '    rush: noul("Is it a rush order?"),',
        "const ask = (noul: string) => noul;\nvoid ask;\n",
      ),
    ],
    [
      "an aliased import",
      oneSource('    rush: yesOrNo("Is it a rush order?"),').replace(
        'import { facetdb, noul } from "facetdb";',
        'import { facetdb, noul as yesOrNo } from "facetdb";',
      ),
    ],
    [
      "a namespace call",
      oneSource('    rush: dsl.noul("Is it a rush order?"),').replace(
        'import { facetdb, noul } from "facetdb";',
        'import { facetdb } from "facetdb";\nimport * as dsl from "facetdb";',
      ),
    ],
  ])(
    "takes the questions as hidden for %s, and writes a threshold draft whole",
    async (_name, text) => {
      const project = await projectWith(text);
      const plan = await planned(project, thresholdDraft(project.current.config, 0.8));
      expect(plan.whole).toBe(true);
    },
  );

  it("still splices a plain noul with literal options and no threshold, the question left as written", async () => {
    const question = '    rush: noul("Is it a rush order?", { stakes: "high" }),';
    const project = await projectWith(oneSource(question));
    const plan = await planned(project, thresholdDraft(project.current.config, 0.8));

    expect(plan.whole).toBe(false);
    expect(plan.dropsOwnText).toBe(false);
    expect(plan.after).toContain(question);
    expect(timesIn(plan.after, "yesAbove")).toBe(1);
    expect(json(await project.load(plan.after))).toBe(json(plan.config));
  });

  it("refuses a call that writes both source and sources", () => {
    const placed = placeBlocks(
      oneSource(RUSH).replace("  spendingCap: 500_000,", "  spendingCap: 500_000,\n  sources: [],"),
    );
    expect(placed).toMatchObject({ ok: false, reason: "the call writes both source and sources" });
  });
});

describe("the check of a splice by loading it", () => {
  it("loads the spliced text beside the file and leaves nothing behind", async () => {
    const project = await projectWith(LISTINGS);
    const before = (await readdir(project.dir)).sort();
    const plan = await planned(project, { project: { spendingCap: 600_000 } });

    expect(plan.whole).toBe(false);
    expect((await readdir(project.dir)).sort()).toEqual(before);
    expect(await readFile(join(project.dir, PATH), "utf8")).toBe(LISTINGS);
  });

  it("falls back to the whole file when the spliced text does not load", async () => {
    const project = await projectWith(LISTINGS);
    const plan = await planned(project, { project: { spendingCap: 600_000 } }, () =>
      Promise.reject(new Error("does not load")),
    );
    expect(plan.whole).toBe(true);
    expect(plan.after).toBe(configFileSource(plan.config));
  });

  it("falls back to the whole file when the spliced text loads to anything but the judged project", async () => {
    const project = await projectWith(LISTINGS);
    const plan = await planned(project, { project: { spendingCap: 600_000 } }, () =>
      Promise.resolve(project.current.config),
    );
    expect(plan.whole).toBe(true);
  });

  it("falls back when the file's own code makes a placed block load otherwise: the compare is the net", async () => {
    // Every question is made high stakes by the file's own wrapper, which the scanner places
    // through: the spliced question loads high, the judged one is low, and nothing is spliced.
    const text = LISTINGS.replace(
      'import { env, facetdb, noul } from "facetdb";',
      [
        'import { env, facetdb, noul, type ProjectConfig } from "facetdb";',
        "const louder = (config: ProjectConfig): ProjectConfig => ({",
        "  ...config,",
        "  sources: config.sources.map((source) => ({",
        "    ...source,",
        '    questions: source.questions.map((question) => ({ ...question, stakes: "high" as const })),',
        "  })),",
        "});",
      ].join("\n"),
    )
      .replace("export default facetdb({", "export default louder(facetdb({")
      .replace("  ],\n});\n", "  ],\n}));\n");
    const project = await projectWith(text);
    expect(placeBlocks(text).ok).toBe(true);
    const plan = await planned(
      project,
      newQuestion(project.current.config, "is_fake", {
        type: "noul",
        instructions: "Is the seller a fake account?",
        stakes: "low",
      }),
    );
    expect(plan.whole).toBe(true);
  });

  it("falls back when the directory refuses the check file, and leaves the directory as it was", async () => {
    const project = await projectWith(LISTINGS);
    const before = (await readdir(project.dir)).sort();
    await chmod(project.dir, 0o555);
    try {
      const plan = await planned(project, { project: { spendingCap: 600_000 } });
      expect(plan.whole).toBe(true);
    } finally {
      await chmod(project.dir, 0o755);
    }
    expect((await readdir(project.dir)).sort()).toEqual(before);
  });

  it("removes the check file when the text throws as it loads", async () => {
    const project = await projectWith(LISTINGS);
    const before = (await readdir(project.dir)).sort();
    await expect(project.load('throw new Error("not a config");\n')).rejects.toThrow(
      "not a config",
    );
    expect((await readdir(project.dir)).sort()).toEqual(before);
  });

  it("never writes through a link left at the check file's name, and removes the link", async () => {
    const project = await projectWith(LISTINGS);
    const text = LISTINGS.replace("500_000", "600_000");
    const digest = createHash("sha256").update(text).digest("hex").slice(0, 16);
    const target = join(project.dir, "outside.txt");
    await writeFile(target, "untouched");
    const link = join(project.dir, `.facetdb.config.${digest}.apply-check.ts`);
    await symlink(target, link);

    const loaded = await project.load(text);

    expect(loaded.spendingCap).toBe(600_000);
    expect(await readFile(target, "utf8")).toBe("untouched");
    await expect(lstat(link)).rejects.toThrow();
  });

  it("never rewrites source: or actions: a judged project that differs there is not spliced", async () => {
    const project = await projectWith(TRIAGE);
    const { config } = project.current;
    const [source] = config.sources;
    if (source === undefined) {
      throw new Error("the triage example has its source");
    }
    const asked = {
      ...source,
      questions: [
        ...source.questions,
        {
          name: "is_duplicate",
          type: "noul" as const,
          instructions: "Is this a duplicate?",
          stakes: "low" as const,
        },
      ],
    };
    // The questions alone: spliced, loaded, equal.
    const kept = await spliceInPlace(
      project.current,
      config,
      { ...config, sources: [asked] },
      project.loadText,
    );
    expect(kept?.after).toContain("source: github.issues(");
    // The questions and one action fewer (which operatorOnly refuses before this): actions are
    // the operator's text, never written by the splice, so nothing is spliced; Apply writes whole.
    const fewer = { ...asked, actions: asked.actions.slice(1) };
    expect(
      await spliceInPlace(
        project.current,
        config,
        { ...config, sources: [fewer] },
        project.loadText,
      ),
    ).toBeUndefined();
  });
});

describe("the scanner", () => {
  const config = (body: string, before = "", after = "") =>
    `${before}export default facetdb({\n${body}\n})${after};\n`;
  const keys = (text: string): string[] => {
    const placed = placeBlocks(text);
    if (!placed.ok) {
      throw new Error(placed.reason);
    }
    return placed.file.config.properties.map((property) => property.key);
  };
  const reason = (text: string): string | undefined => {
    const placed = placeBlocks(text);
    return placed.ok ? undefined : placed.reason;
  };

  it("reads a quoted key and a shorthand as their names", () => {
    expect(keys(config('  "spendingCap": 5,\n  model,'))).toEqual(["spendingCap", "model"]);
  });

  it.each([
    ["a computed key", '  ["spendingCap"]: 5,', "a computed key ([…]: ) in an object"],
    ["a spread", "  ...base,", "a spread (...) in an object"],
    ["a getter", "  get spendingCap() { return 5; },", '"get" is not written key: value'],
    ["a method", "  spendingCap() { return 5; },", '"spendingCap" is not written key: value'],
    [
      "a key written twice",
      "  spendingCap: 5,\n  spendingCap: 6,",
      '"spendingCap" is written twice in one object',
    ],
  ])("refuses %s", (_name, body, why) => {
    expect(reason(config(body))).toBe(why);
  });

  it("refuses facetdb( called with a variable, twice, or as a method", () => {
    expect(reason("export default facetdb(project);\n")).toBe(
      "facetdb( is not called with one object written in the call",
    );
    expect(reason(`${config("  model: 1,")}facetdb({ model: 2 });\n`)).toBe(
      "more than one facetdb( call",
    );
    expect(reason("export default lib.facetdb({ model: 1 });\n")).toBe(
      "facetdb( is not the config's own call",
    );
    expect(reason("export default facetdb({ model: 1 }, extra);\n")).toBe(
      "facetdb( is not called with one object written in the call",
    );
  });

  it("places the call wrapped, with satisfies or as const", () => {
    expect(keys("export default wrap(facetdb({\n  model: 1,\n}));\n")).toEqual(["model"]);
    expect(keys(config("  model: 1,", "", " satisfies object"))).toEqual(["model"]);
    expect(keys(config("  model: 1 as const,"))).toEqual(["model"]);
  });

  it.each([
    ["built by .map", "  sources: names.map((name) => ({ name })),"],
    ["a variable", "  sources,"],
    ["holding a spread", '  sources: [...others, { name: "a" }],'],
    ["holding a helper call", '  sources: [table("a"), { name: "b" }],'],
    ["named by a template literal", "  sources: [{ name: `listings` }],"],
    ["named by a constant", "  sources: [{ name: LISTINGS }],"],
    ["naming two the same", '  sources: [{ name: "a" }, { name: "a" }],'],
  ])("cannot place the elements of sources %s", (_name, body) => {
    const placed = placeBlocks(config(body));
    expect(placed.ok && placed.file.sources?.ok).toBe(false);
  });

  it("places each element of sources by its name, with or without a trailing comma", () => {
    for (const body of [
      '  sources: [{ name: "a" }, { name: "b" },],',
      '  sources: [{ name: "a" }, { name: "b" }]',
    ]) {
      const placed = placeBlocks(config(body));
      expect(
        placed.ok &&
          placed.file.sources?.ok === true &&
          placed.file.sources.elements.map((e) => e.name),
      ).toEqual(["a", "b"]);
    }
  });

  it("tells a regular expression from a division, and refuses where it cannot", () => {
    const before = [
      "const a = /[{\"']/g;",
      "const b = (2 + 4) / 2 / 1;",
      "const c = [8][0] / 2;",
      'if (a) /}/.test("x");',
      "const d = typeof /{/;",
      "",
    ].join("\n");
    expect(keys(config("  model: 1,", before))).toEqual(["model"]);
    expect(reason(config("  model: 1,", "function f() {}\n/{/.test('x');\n"))).toBe(
      'a "/" after "}" may start a regular expression or divide',
    );
  });

  it("refuses a / after a variable named of, which reads as a regular expression after for (x of", () => {
    // Read as a regex, `/ " /` would swallow a quote and every token after it would shift.
    expect(reason(config("  model: 1,", 'const of = 4;\nconst half = of / " / 2";\n'))).toBe(
      'a "/" after "of" may start a regular expression or divide',
    );
    expect(reason(config("  model: 1,", "const of = 4;\nconst half = of / 2;\n"))).toBe(
      'a "/" after "of" may start a regular expression or divide',
    );
  });

  it("reads // inside a string as the string's own text", () => {
    expect(
      keys(config("  model: \"https://example.com/{\",\n  modelUrl: '//}',\n  spendingCap: 1,")),
    ).toEqual(["model", "modelUrl", "spendingCap"]);
  });

  it("refuses template literals nested deeper than the stack, and Apply writes whole, never fails", async () => {
    const depth = 200_000;
    const deep = `const deep = ${"`${".repeat(depth)}1${"}`".repeat(depth)};\n`;
    expect(reason(config("  model: 1,", deep))).toBe(
      "the file nests template literals too deeply to read",
    );
    const project = await projectWith(LISTINGS);
    const text = `${deep}${LISTINGS}`;
    const { config: loaded } = project.current;
    const spliced = await spliceInPlace(
      { ...project.current, text },
      loaded,
      { ...loaded, spendingCap: 600_000 },
      project.loadText,
    );
    expect(spliced).toBeUndefined();
  });

  it("reads a template literal with nested braces and backquotes as one token", () => {
    expect(keys(config("  model: `a${ { b: `}{` }.b }c`,\n  spendingCap: 1,"))).toEqual([
      "model",
      "spendingCap",
    ]);
  });

  it.each([
    ["an unclosed string", 'const s = "abc\n'],
    ["an unclosed template literal", "const s = `abc"],
    ["an unclosed block comment", "/* abc"],
    ["an unclosed bracket", "const s = [1, 2;"],
  ])("refuses %s", (_name, before) => {
    expect(reason(config("  model: 1,", before))).toBeDefined();
  });

  it.each([
    ["a file of 5,000 lines and more", "\n"],
    ["a minified file on one line", " "],
  ])(
    "does work in proportion to the text for %s: twice the sources, twice the steps",
    (_name, joint) => {
      const element = (index: number) =>
        [
          "    {",
          `      name: "source_${index}",`,
          '      database: env("DATABASE_URL"),',
          `      table: "table_${index}", /* a comment { with a brace */`,
          '      read: ["title", `body ${"}"}`],',
          "      questions: {",
          `        q: noul("Question ${index} with a / and a { in it?"),`,
          "      },",
          "    },",
        ].join(joint);
      const file = (count: number) =>
        config(
          `  model: "jev-1.14.0",${joint}  sources: [${joint}${Array.from({ length: count }, (_, index) => element(index)).join(joint)}${joint}  ],`,
        );
      const stepsOf = (count: number) => {
        const meter = { steps: 0 };
        const placed = placeBlocks(file(count), meter);
        expect(
          placed.ok && placed.file.sources?.ok === true && placed.file.sources.elements.length,
        ).toBe(count);
        return { steps: meter.steps, length: file(count).length };
      };
      if (joint === "\n") {
        expect(file(560).split("\n").length).toBeGreaterThan(5_000);
      }
      const once = stepsOf(560);
      const twice = stepsOf(1_120);
      // Linear: the steps grow with the text, a little over for the binary searches of the lines,
      // never with its square (a walk back along a long line per key would quadruple them).
      expect(twice.length / once.length).toBeLessThan(2.05);
      expect(twice.steps / once.steps).toBeLessThan(2.2);
      expect(twice.steps).toBeLessThan(4 * twice.length);
    },
  );

  it("imports nothing: no parser is a dependency", async () => {
    const source = await readFile(join(here, "file-blocks.ts"), "utf8");
    expect(source.split("\n").filter((line) => line.startsWith("import "))).toEqual([]);
    const manifest = JSON.parse(await readFile(join(packageDir, "package.json"), "utf8")) as {
      dependencies: Record<string, string>;
    };
    expect(Object.keys(manifest.dependencies)).not.toContain("typescript");
  });
});
