import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Asker, ConfigDraft, ReloadSummary } from "@facetdb/server";
import { afterEach, describe, expect, it } from "vitest";
import {
  type ConfigFiles,
  type DraftPlugins,
  loadConfig,
  loadConfigText,
  toProjectJson,
} from "../../config/index.ts";
import { configFileDoor } from "./config-reload.ts";

/**
 * The block splice through the studio's Apply door, wired as the worker wires it: the loader over
 * the file and the same loader over a text (`loadText`), the file read and replaced on a real
 * directory. The diff the person confirms is the diff of what is written, and that is only the
 * changed block.
 */

const here = dirname(fileURLToPath(import.meta.url));
const packageDir = join(here, "..", "..", "..");
const repository = join(packageDir, "..", "..");
const PATH = "facetdb.config.ts";
const ENV = { DATABASE_URL: "postgres://facetdb_worker:pw@localhost:5432/app" };
const OPERATOR: Asker = { operator: true };
const PLUGINS: DraftPlugins = { refusals: () => [], check: () => [] };
const RELOADED: ReloadSummary = { loaded: true, sources: [], notes: [] };

const scratch: string[] = [];

afterEach(async () => {
  await Promise.all(scratch.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function doorOver(text: string) {
  const dir = await mkdtemp(join(tmpdir(), "facetdb-door-"));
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
  const writes: string[] = [];
  const files: ConfigFiles = {
    read: async () => ({ kind: "file", text: await readFile(join(dir, PATH), "utf8") }),
    replace: async (_path, written) => {
      writes.push(written);
      await writeFile(join(dir, PATH), written);
    },
    gitState: () => Promise.resolve({ kind: "clean" }),
  };
  const options = { projectDir: dir, env: ENV, stderr: { write: () => true }, quiet: true };
  const door = configFileDoor({
    path: PATH,
    files,
    load: async () => (await loadConfig(PATH, options)).config,
    loadText: async (written) => (await loadConfigText(PATH, written, options)).config,
    env: ENV,
    spending: () => {
      throw new Error("the operator's draft is never held to the cap in force");
    },
    plugins: PLUGINS,
    reload: () => Promise.resolve(RELOADED),
  });
  return { dir, door, writes, options };
}

/** Shows the draft's diff, confirms it, and returns both. */
async function showAndApply(
  door: Awaited<ReturnType<typeof doorOver>>["door"],
  draft: ConfigDraft,
) {
  const shown = await door.diff(draft, OPERATOR);
  if (shown.kind !== "planned") {
    throw new Error(`not planned: ${JSON.stringify(shown)}`);
  }
  const applied = await door.apply(draft, { plan: shown.plan, force: false, by: "maya" }, OPERATOR);
  return { shown, applied };
}

describe("the studio's Apply door writes only the changed block", () => {
  it("shows and writes one line for a channel added on the Alerts page, the triage example's own text kept", async () => {
    const example = await readFile(
      join(packageDir, "examples", "github-triage", "facetdb.config.ts"),
      "utf8",
    );
    const { door, writes, dir } = await doorOver(example);
    const { shown, applied } = await showAndApply(door, {
      project: { alerts: { channels: ["slack:#triage"] } },
    });

    expect(shown).toMatchObject({ whole: false, dropsOwnText: false, changed: true });
    const expected = example.replace(
      '  model: "jev-1.14.0",\n',
      '  model: "jev-1.14.0",\n  alerts: {"channels":["slack:#triage"]},\n',
    );
    expect(shown.diff).toBe(
      [
        "--- a/facetdb.config.ts",
        "+++ b/facetdb.config.ts",
        "@@ -12,6 +12,7 @@",
        '   source: github.issues({ repo: "your-org/your-repo", include: ["issues", "pull_requests"] }),',
        '   read: ["title", "body", "labels", "changed_files"],',
        '   model: "jev-1.14.0",',
        '+  alerts: {"channels":["slack:#triage"]},',
        "   plugins: {",
        '     github: { token: env("GITHUB_TOKEN"), webhookSecret: env("GITHUB_WEBHOOK_SECRET") },',
        '     slack: { webhooks: { "#triage": env("SLACK_WEBHOOK_TRIAGE") } },',
        "",
      ].join("\n"),
    );
    expect(applied).toMatchObject({ kind: "applied", diff: shown.diff });
    // What was shown is what was written, and nothing else is left in the directory.
    expect(writes).toEqual([expected]);
    expect(await readFile(join(dir, PATH), "utf8")).toBe(expected);
    expect((await readdir(dir)).sort()).toEqual([PATH, "node_modules"]);
  });

  it("writes a question added on the Questions page into the questions block alone", async () => {
    const text = [
      'import { env, facetdb, noul } from "facetdb";',
      "",
      "export default facetdb({",
      '  model: "jev-1.14.0",',
      "  spendingCap: 1_000_000,",
      "  sources: [",
      "    {",
      '      name: "listings",',
      '      database: env("DATABASE_URL"),',
      '      table: "listings",',
      '      read: ["title"],',
      "      questions: {",
      '        "is_scam": noul("Is this listing a scam?"),',
      "      },",
      "    },",
      "  ],",
      "});",
      "",
    ].join("\n");
    const { door, writes, options } = await doorOver(text);
    const before = toProjectJson((await loadConfig(PATH, options)).config);
    const [source] = before.sources;
    if (source === undefined) {
      throw new Error("the file has its source");
    }
    const { shown, applied } = await showAndApply(door, {
      source: {
        name: "listings",
        questions: {
          ...source.questions,
          is_fake: { type: "noul", instructions: "Is the seller a fake account?", stakes: "low" },
        },
      },
    });

    expect(shown).toMatchObject({ whole: false, dropsOwnText: false });
    expect(applied).toMatchObject({ kind: "applied" });
    expect(writes).toEqual([
      text.replace(
        '        "is_scam": noul("Is this listing a scam?"),\n',
        '        "is_scam": noul("Is this listing a scam?"),\n        "is_fake": noul("Is the seller a fake account?"),\n',
      ),
    ]);
  });
});
