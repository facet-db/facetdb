import { readFile, writeFile } from "node:fs/promises";
import {
  type DatabaseEngine,
  type Decision,
  type EnginePlan,
  type EngineTarget,
  type OpenOptions,
  OWNED_MARK,
  type QuestionSet,
  type RecordDecision,
  STATE_HASH_COLUMN,
  stateHash,
} from "@facetdb/core";
import { FakeClock, SILENT_VOICE } from "@facetdb/core/testing";
import { describe, expect, it } from "vitest";
import { createPollingConnector } from "../connector/index.ts";
import type {
  ColumnFacts,
  ColumnKind,
  PollingRow,
  SqlDialect,
  TableFacts,
} from "../dialect/index.ts";
import { pollingEngine } from "../engine/index.ts";
import { ownedColumnNames, ownedKinds, projectMark, tableOf } from "../install/index.ts";
import { type RecordedStatement, recordingClient, recordingConnect } from "./recording-client.ts";

/**
 * The dialect conformance suite: the SQL text a dialect gives every operation of the polling engine
 * and connector for the listings example, snapshotted in a committed fixture and compared byte for
 * byte, plus what every dialect must keep (a name from the config is one identifier, a value is
 * always a bind parameter, placeholders count from 1, no trigger and no jobs table, uninstall takes
 * every column and the mark). The catalog's answers are scripted here, so the suite needs no
 * server; the dialect's own catalog queries are proven where they run, on PGlite for Postgres and
 * in each dialect's `*.db.test.ts`.
 *
 *   runDialectConformance({ dialect: oracleDialect, fixture: new URL("./oracle.dialect.sql", import.meta.url) });
 *
 * `UPDATE_FIXTURES=1` rewrites the fixture on purpose, and the diff is reviewed.
 */

export type DialectConformance = {
  readonly dialect: SqlDialect;
  /** The committed snapshot of every operation's SQL, compared byte for byte. */
  readonly fixture: URL;
};

/** The listings example: one noul question over title and description. */
const LISTINGS: QuestionSet = {
  questions: [
    { type: "noul", name: "is_scam", instructions: "Is this listing a scam?", stakes: "high" },
  ],
  read: ["title", "description"],
  model: "jev-1.14.0",
  thresholds: {},
};

/** The same source after its set changed: is_scam removed for is_spam, description no longer read. */
const LISTINGS_LATER: QuestionSet = {
  ...LISTINGS,
  questions: [
    { type: "noul", name: "is_spam", instructions: "Is this listing spam?", stakes: "low" },
  ],
  read: ["title"],
};

/**
 * The listings with a choice that stores its option probabilities: what `write` binds for
 * `category_probabilities`, through the dialect's `jsonBind`. Its option names hold a quote, a
 * backslash and non-ASCII letters, which travel inside the bound JSON text, never in the SQL.
 */
const LISTINGS_CATEGORY: QuestionSet = {
  ...LISTINGS,
  questions: [
    {
      type: "choice",
      name: "category",
      instructions: "Which kind of listing is this?",
      options: [
        { name: "vehicle", description: "A car, a bike or a boat" },
        { name: `O'Brien "home" \\ flat`, description: "A place to live" },
        { name: "équipement ✓", description: "Tools and equipment" },
      ],
      stakes: "low",
      storeProbabilities: true,
    },
  ],
};

const PROJECT = { id: "proj_listings", name: "Listings" };

function targetOf(questionSet: QuestionSet, table = "listings"): EngineTarget {
  return {
    project: PROJECT,
    source: "listings",
    table,
    storage: "inline",
    onChange: "reset",
    questionSet,
    urlVariable: "LISTINGS_URL",
  };
}

/** One of the application's columns, as the catalog shows it. */
function appColumn(
  name: string,
  options: { time?: boolean; nullable?: boolean } = {},
): ColumnFacts {
  return {
    name,
    type: options.time === true ? "timestamp" : "text",
    comment: null,
    time: options.time === true,
    nullable: options.nullable ?? true,
    readable: true,
  };
}

/** The application's listings table: keyed by id, with the updated_at it bumps. */
const APP_COLUMNS: readonly ColumnFacts[] = [
  appColumn("id", { nullable: false }),
  appColumn("title"),
  appColumn("description"),
  appColumn("updated_at", { time: true, nullable: false }),
];

/** What the catalog shows of a table in one scene of the suite, the marks by column. */
type Scene = {
  readonly columns: readonly ColumnFacts[];
  readonly marks: ReadonlyMap<string, string>;
  readonly loginExists: boolean;
  readonly workerSelect?: readonly string[];
  readonly policies?: readonly string[];
};

/** FacetDB's columns of `questionSet` on the table, each with its mark, the state hash with `hashMark`. */
function installed(questionSet: QuestionSet, hashMark: string): Scene {
  const owned = ownedColumnNames(questionSet);
  return {
    columns: [...APP_COLUMNS, ...owned.map((name) => appColumn(name))],
    marks: new Map(owned.map((name) => [name, name === STATE_HASH_COLUMN ? hashMark : OWNED_MARK])),
    loginExists: true,
    policies: ["facetdb_reads", "facetdb_writes"],
  };
}

const FRESH: Scene = { columns: APP_COLUMNS, marks: new Map(), loginExists: false };

/** The kind of every column of FacetDB's the suite's scenes hold, by name. */
const OWNED_KINDS: ReadonlyMap<string, ColumnKind> = new Map(
  [LISTINGS, LISTINGS_LATER, LISTINGS_CATEGORY].flatMap(ownedKinds),
);

/**
 * `columns` with their types as the dialect writes them (`types.text`, `types.timestamp`), so a
 * dialect that reads only the types it knows as text (Oracle) reads the suite's; a column of
 * FacetDB's has the type its catalog reads back where the dialect says it, as the install made it.
 */
function inDialect(dialect: SqlDialect, columns: readonly ColumnFacts[]): readonly ColumnFacts[] {
  return columns.map((column) => {
    const kind = OWNED_KINDS.get(column.name);
    const owned = kind === undefined ? undefined : dialect.catalogTypes?.[kind];
    return {
      ...column,
      type: owned ?? (column.time ? dialect.types.timestamp : dialect.types.text),
    };
  });
}

/**
 * The dialect with its catalog reads answering `scene` (undefined: no such table): its marks as
 * comments where it has them, as its rows otherwise. Every piece of SQL text stays the dialect's.
 */
function scripted(dialect: SqlDialect, scene: Scene | undefined): SqlDialect {
  const { ownership } = dialect;
  const facts = (): TableFacts | undefined =>
    scene === undefined
      ? undefined
      : {
          columns: inDialect(dialect, scene.columns).map((column) => ({
            ...column,
            comment: ownership.kind === "comment" ? (scene.marks.get(column.name) ?? null) : null,
          })),
          key: ["id"],
          policies: scene.policies ?? [],
          triggers: [],
          workerSelect: scene.workerSelect ?? [],
        };
  return {
    ...dialect,
    table: () => Promise.resolve(facts()),
    ownership:
      ownership.kind === "comment"
        ? ownership
        : { ...ownership, marks: () => Promise.resolve(scene?.marks ?? new Map()) },
    ...(dialect.login === undefined
      ? {}
      : {
          login: { ...dialect.login, exists: () => Promise.resolve(scene?.loginExists === true) },
        }),
  };
}

/** The engine over the scripted dialect, on a recording client: nothing reaches a server. */
function engineFor(dialect: SqlDialect, scene: Scene | undefined): DatabaseEngine {
  return pollingEngine(scripted(dialect, scene), recordingConnect(recordingClient()), {
    cursors: undefined,
  });
}

const DEPS: OpenOptions = {
  clock: new FakeClock(),
  allowInsecure: true,
  storeShared: false,
  ...SILENT_VOICE,
};

const adminUrl = (dialect: SqlDialect) => `${dialect.schemes[0] ?? "sql"}://admin@localhost/app`;

function planned(result: Awaited<ReturnType<DatabaseEngine["planInstall"]>>): EnginePlan {
  if (!result.ok) {
    throw new Error(`the plan was refused: ${result.refusal.message}`);
  }
  return result.plan;
}

const FRESH_INSTALL = "install: a fresh table, the worker login missing";
const UNINSTALL = "uninstall";

/** The plan of the suite under `title`. */
async function planTitled(dialect: SqlDialect, title: string): Promise<EnginePlan> {
  const plan = (await plans(dialect)).find(([named]) => named === title)?.[1];
  if (plan === undefined) {
    throw new Error(`the suite has no plan titled "${title}"`);
  }
  return plan;
}

/** A plan as the engine prints it. */
function render(dialect: SqlDialect, plan: EnginePlan): string {
  return engineFor(dialect, FRESH).render(plan);
}

/** Every plan of the suite, by its section's title. */
async function plans(dialect: SqlDialect): Promise<readonly (readonly [string, EnginePlan])[]> {
  const url = adminUrl(dialect);
  const install = (scene: Scene, questionSet: QuestionSet = LISTINGS) =>
    engineFor(dialect, scene).planInstall(targetOf(questionSet), url, {
      ...DEPS,
      ...(scene.loginExists ? {} : { workerPassword: "a-long-random-password" }),
    });
  const noUpdatedAt: Scene = {
    ...FRESH,
    columns: APP_COLUMNS.filter((column) => column.name !== "updated_at"),
  };
  return [
    [FRESH_INSTALL, planned(await install(FRESH))],
    [
      "install: a table with no last-changed column",
      planned(await install({ ...noUpdatedAt, loginExists: true })),
    ],
    [
      "install: the table installed, the login there",
      planned(await install(installed(LISTINGS, projectMark(PROJECT.id)))),
    ],
    [
      "install: a polling table from an earlier version, its state hash with the bare mark",
      planned(await install(installed(LISTINGS, OWNED_MARK))),
    ],
    [
      UNINSTALL,
      planned(
        await engineFor(dialect, installed(LISTINGS, projectMark(PROJECT.id))).planUninstall(
          targetOf(LISTINGS),
          url,
          { ...DEPS, purge: false, alsoUninstalling: [] },
        ),
      ),
    ],
    [
      "prune: is_scam removed for is_spam, description no longer read",
      planned(
        await engineFor(dialect, {
          ...installed(LISTINGS, projectMark(PROJECT.id)),
          columns: [
            ...APP_COLUMNS,
            ...[...ownedColumnNames(LISTINGS), "is_spam", "is_spam_probability"].map((name) =>
              appColumn(name),
            ),
          ],
          marks: new Map(
            [...ownedColumnNames(LISTINGS), "is_spam", "is_spam_probability"].map((name) => [
              name,
              name === STATE_HASH_COLUMN ? projectMark(PROJECT.id) : OWNED_MARK,
            ]),
          ),
          workerSelect: ["id", "title", "description"],
        }).planPrune(targetOf(LISTINGS_LATER), url, DEPS),
      ),
    ],
  ];
}

/**
 * A row of the connector's state select, as the driver hands it back: `x` (inside the source's
 * filter) as the dialect stores a boolean, where it has no SQL boolean (Oracle's 0).
 */
function stateRow(
  dialect: SqlDialect,
  key: string,
  state: readonly [string, string],
  changed?: string,
): PollingRow {
  return {
    k: key,
    s0: state[0],
    s1: state[1],
    h: null,
    x: dialect.booleans === undefined ? false : dialect.booleans.bind(false),
    ...(changed === undefined ? {} : { c: changed }),
    // The poll's select reads the status too; read and scan ignore it.
    t: null,
  };
}

/** The connector's statements, operation by operation, each with the binds it sent. */
async function connectorStatements(
  dialect: SqlDialect,
): Promise<readonly (readonly [string, readonly RecordedStatement[]])[]> {
  const row = (key: string, state: readonly [string, string], changed?: string) =>
    stateRow(dialect, key, state, changed);
  const open = (lastChangedColumn?: string, questionSet: QuestionSet = LISTINGS) => {
    const client = recordingClient();
    // The catalog's columns as the engine's `open` passes them: the connector reads none itself.
    const connector = createPollingConnector(
      dialect,
      client,
      { ...targetOf(questionSet), key: "id" },
      {
        ...(lastChangedColumn === undefined ? {} : { lastChangedColumn }),
        columns: inDialect(dialect, APP_COLUMNS),
        pageSize: 2,
        clock: new FakeClock(1_700_000_000_000),
        warn: () => undefined,
      },
    );
    return { client, connector };
  };
  const sections: [string, readonly RecordedStatement[]][] = [];
  const take = async (
    title: string,
    client: ReturnType<typeof recordingClient>,
    work: () => Promise<unknown>,
  ) => {
    const from = client.statements.length;
    await work();
    sections.push([title, client.statements.slice(from)]);
  };
  const first = "2026-11-03 10:00:00+00";
  const later = "2026-11-03 10:00:05+00";

  const polled = open("updated_at");
  const watch = polled.connector.watch()[Symbol.asyncIterator]();
  polled.client.answer([row("1", ["a", "b"], first), row("2", ["c", "d"], first)], [], []);
  await take("watch: the first poll by updated_at, over two pages", polled.client, () =>
    watch.next(),
  );
  polled.client.answer([row("3", ["e", "f"], later)], []);
  await take("watch: the next poll, from the last updated_at seen", polled.client, () =>
    watch.next(),
  );
  await watch.return?.();

  const scanned = open();
  const hourly = scanned.connector.watch()[Symbol.asyncIterator]();
  scanned.client.answer([row("1", ["a", "b"]), row("2", ["c", "d"])], [], []);
  await take("watch: the hourly full scan, without a last-changed column", scanned.client, () =>
    hourly.next(),
  );
  await hourly.return?.();

  // Decided records the application edited, one of them queued by a backfill (its old hash in
  // capitals): each pending only where the stored hash is still the one the poll read.
  const edited = open("updated_at");
  const before = stateHash(LISTINGS.read, { title: "a", description: "old" });
  const queuedBefore = stateHash(LISTINGS.read, { title: "c", description: "old" });
  const editedPoll = edited.connector.watch()[Symbol.asyncIterator]();
  edited.client.answer([
    { ...row("1", ["a", "b"], first), h: before, t: "done" },
    { ...row("2", ["c", "d"], first), h: queuedBefore.toUpperCase(), t: "needs_review" },
  ]);
  await take(
    "watch: decided records edited, each set pending under the stored hash the poll read",
    edited.client,
    () => editedPoll.next(),
  );
  await editedPoll.return?.();

  const { client, connector } = open("updated_at");
  await take("read", client, () => connector.read(["1", "2"]));
  const hash = stateHash(LISTINGS.read, { title: "a", description: "b" });
  client.answer([row("1", ["a", "b"], first)]);
  await take("write: the hash checked under a row lock, then the decision", client, () =>
    connector.write(
      "1",
      {
        decisions: {
          is_scam: { kind: "decided", value: true, probabilityOrConfidence: 0.93 },
        },
        status: "done",
        reviewed: true,
      },
      hash,
    ),
  );
  await take("current", client, () => connector.current(["1", "2"]));
  await take("scan: the first page, newest first", client, () => connector.scan(null));
  await take("scan: the page after a cursor", client, () => connector.scan("9"));
  await connector.close();

  // A choice's probabilities, JSON text in the same update as its confidence.
  const chosen = open("updated_at", LISTINGS_CATEGORY);
  const category = (decision: Decision, status: RecordDecision["status"]) =>
    chosen.connector.write("1", { decisions: { category: decision }, status }, hash);
  chosen.client.answer([row("1", ["a", "b"], first)]);
  await take(
    "write: a choice decided, its probabilities as JSON text beside its confidence",
    chosen.client,
    () =>
      category(
        {
          kind: "decided",
          value: "vehicle",
          probabilityOrConfidence: 0.85,
          probabilities: {
            vehicle: 0.9,
            [`O'Brien "home" \\ flat`]: 0.0625,
            "équipement ✓": 0.0375,
          },
        },
        "done",
      ),
  );
  chosen.client.answer([row("1", ["a", "b"], first)]);
  await take("write: the choice in review, its probabilities NULL", chosen.client, () =>
    category({ kind: "needs_review" }, "needs_review"),
  );
  await chosen.connector.close();
  return sections;
}

/** One statement as the snapshot shows it: its text, and the values it binds when it has any. */
function shown(statement: RecordedStatement): string {
  const binds =
    statement.params.length === 0 ? "" : `\n-- binds: ${JSON.stringify(statement.params)}`;
  return `${statement.text};${binds}`;
}

/** Every operation's SQL, as the fixture holds it. */
export async function conformanceScript(dialect: SqlDialect): Promise<string> {
  const parts = [
    `-- The ${dialect.name} dialect: every operation's SQL for the listings example (the conformance suite).`,
    ...(await plans(dialect)).map(([title, plan]) => {
      const script = render(dialect, plan);
      return `-- plan, ${title}\n${script === "" ? "-- (nothing to run)\n" : script}`;
    }),
    ...(await connectorStatements(dialect)).map(
      ([title, statements]) => `-- connector, ${title}\n${statements.map(shown).join("\n")}\n`,
    ),
  ];
  return parts.join("\n");
}

/** The placeholders a statement holds, by their place in the dialect's numbering. */
function placeholdersIn(dialect: SqlDialect, text: string, upTo: number): readonly number[] {
  return Array.from({ length: upTo }, (_, index) => index + 1).filter((index) =>
    new RegExp(`${literally(dialect.placeholder(index))}(?![0-9])`).test(text),
  );
}

/** Text as a regular expression that matches it literally. */
function literally(text: string): string {
  return text.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function runDialectConformance({ dialect, fixture }: DialectConformance): void {
  describe(`the ${dialect.name} dialect's conformance`, () => {
    it("writes the committed SQL for every operation of the listings example, byte for byte", async () => {
      const script = await conformanceScript(dialect);
      if (process.env["UPDATE_FIXTURES"] === "1") {
        await writeFile(fixture, script);
      }
      expect(script).toBe(await readFile(fixture, "utf8"));
    });

    it("installs no trigger and no jobs table, and marks the table for its project", async () => {
      const script = render(dialect, await planTitled(dialect, FRESH_INSTALL));
      expect(script).not.toMatch(/\btrigger\b|\bjobs\b/i);
      expect(script).toContain(dialect.quoteLiteral(projectMark(PROJECT.id)));
      for (const name of ownedColumnNames(LISTINGS)) {
        expect(script).toContain(dialect.quoteIdent(name));
      }
    });

    it("flags as the claim exactly the install statements the run read the mark after when it went by purpose, and nothing of an uninstall or a prune", async () => {
      const lock = dialect.lock?.(tableOf(dialect, targetOf(LISTINGS)));
      for (const [title, plan] of await plans(dialect)) {
        const flagged = plan.statements.flatMap((statement, index) =>
          statement.claim === true ? [index] : [],
        );
        // As an earlier version went by purpose: every `marker` statement, where the dialect groups
        // DDL and no lock statement holds the table.
        const locks = plan.statements.some((statement) => statement.text === lock);
        const byPurpose =
          title.startsWith("install:") && dialect.atomic !== undefined && !locks
            ? plan.statements.flatMap((statement, index) =>
                statement.purpose === "marker" ? [index] : [],
              )
            : [];
        expect(flagged, title).toEqual(byPurpose);
      }
      // Where the dialect claims a table, a fresh install's first statement is the one claim.
      const fresh = await planTitled(dialect, FRESH_INSTALL);
      const claims = fresh.statements.filter((statement) => statement.claim === true);
      expect(claims).toEqual(
        dialect.atomic !== undefined && dialect.lock === undefined ? [fresh.statements[0]] : [],
      );
    });

    it("uninstalls every column the install added, and the table's mark with them", async () => {
      const uninstall = await planTitled(dialect, UNINSTALL);
      const removed = uninstall.removes
        .filter((one) => one.kind === "column")
        .map((one) => one.name);
      expect([...removed].sort()).toEqual([...ownedColumnNames(LISTINGS)].sort());
      // The mark goes with facetdb_state_hash where it is a comment, with its rows otherwise.
      expect(render(dialect, uninstall)).toContain(dialect.quoteIdent(STATE_HASH_COLUMN));
      if (dialect.ownership.kind === "table") {
        expect(uninstall.removes.some((one) => one.kind === "marker")).toBe(true);
      }
    });

    it("quotes a table name from the config as one identifier (or one literal), whatever it holds", async () => {
      const hostile = 'x"; drop table users; --';
      const planning = engineFor(dialect, FRESH).planInstall(
        targetOf(LISTINGS, hostile),
        adminUrl(dialect),
        {
          ...DEPS,
          workerPassword: "a-long-random-password",
        },
      );
      const { schema } = tableOf(dialect, { table: hostile });
      let quoted: string;
      try {
        quoted = dialect.quoteTable(schema, hostile);
      } catch (refused) {
        // A database whose names cannot hold a double quote (Oracle) has no such table: the name
        // is refused before any SQL is written, in the same words as quoting it.
        await expect(planning).rejects.toThrow((refused as Error).message);
        return;
      }
      const plan = planned(await planning);
      const script = render(dialect, plan);
      expect(script).toContain(quoted);
      // Outside its quoted forms (a dialect may also write the name as a literal: its marks' rows).
      const unquoted = script.replaceAll(quoted, "").replaceAll(dialect.quoteLiteral(hostile), "");
      expect(unquoted).not.toContain("drop table users");
    });

    it("splits an `in` list longer than the dialect allows into statements of at most its maximum", async () => {
      const client = recordingClient();
      const connector = createPollingConnector(
        dialect,
        client,
        { ...targetOf(LISTINGS), key: "id" },
        {
          columns: inDialect(dialect, APP_COLUMNS),
          clock: new FakeClock(),
          warn: () => undefined,
        },
      );
      const keys = Array.from({ length: dialect.maxInList + 1 }, (_, index) => `k${index}`);
      await connector.read(keys);
      await connector.current(keys);
      expect(client.statements.map((statement) => statement.params.length)).toEqual([
        dialect.maxInList,
        1,
        dialect.maxInList,
        1,
      ]);
      expect(client.statements[1]?.text).toContain(dialect.inList(1));
      await connector.close();
    });

    it("binds every key, state and decision: no value is written into a connector statement", async () => {
      for (const [, statements] of await connectorStatements(dialect)) {
        for (const statement of statements) {
          for (const value of statement.params) {
            if (typeof value === "string" && value.length > 2) {
              expect(statement.text).not.toContain(value);
            }
          }
        }
      }
    });

    it("numbers each connector statement's placeholders from 1, one per bind, with no gap", async () => {
      for (const [title, statements] of await connectorStatements(dialect)) {
        for (const statement of statements) {
          const count = statement.params.length;
          expect(placeholdersIn(dialect, statement.text, count + 1), title).toEqual(
            Array.from({ length: count }, (_, index) => index + 1),
          );
        }
      }
    });

    it("never prints the worker password: the plan holds a statement run binds it to", async () => {
      const fresh = await planTitled(dialect, FRESH_INSTALL);
      expect(render(dialect, fresh)).not.toContain("a-long-random-password");
      if (dialect.login !== undefined) {
        expect(fresh.statements.filter((statement) => statement.secret === true)).toHaveLength(1);
      }
    });
  });
}
