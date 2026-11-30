import { describe, expect, it } from "vitest";
import { CUT_WORDS, driverWords } from "./driver-words.ts";

/**
 * `driverWords`: a driver's message keeps the words that say what went wrong and loses what it
 * quotes, whatever the server, the language or the value; the hide runs first. The value is never
 * known to the cut, so each case plants one (`V-41`) the rule has never seen, and every printed
 * line is checked to hold none of it.
 */

const V = "V-41";

/** [what it is, what the driver says, what doctor prints]. */
type Case = readonly [what: string, said: string, printed: string];

const DRIVERS: readonly Case[] = [
  ["Postgres, a role", `role "${V}" does not exist`, `role ${CUT_WORDS} does not exist`],
  [
    "Postgres, a database",
    `database "${V}" does not exist`,
    `database ${CUT_WORDS} does not exist`,
  ],
  [
    "Postgres, a relation",
    `relation "public.${V}" does not exist`,
    `relation ${CUT_WORDS} does not exist`,
  ],
  [
    "Postgres, pg_hba: the fix (SSL off) stays",
    `no pg_hba.conf entry for host "10.0.0.${V}", user "${V}", database "${V}", SSL off`,
    `no pg_hba.conf entry for host ${CUT_WORDS}, SSL off`,
  ],
  [
    "Postgres, a cast error on a state column",
    `invalid input syntax for type integer: "${V}"`,
    `invalid input syntax for type integer: ${CUT_WORDS}`,
  ],
  [
    "Postgres, a unique violation with its DETAIL folded in",
    `duplicate key value violates unique constraint "listings_pkey"\nDETAIL: Key (id)=(${V}) already exists.`,
    `duplicate key value violates unique constraint ${CUT_WORDS}`,
  ],
  [
    "Postgres, a refused password",
    `password authentication failed for user "${V}"`,
    `password authentication failed for user ${CUT_WORDS}`,
  ],
  ["MySQL, a table", `Table 'shop.${V}' doesn't exist`, `Table ${CUT_WORDS} doesn't exist`],
  [
    "MySQL, a duplicate key",
    `Duplicate entry '${V}' for key 'orders.PRIMARY'`,
    `Duplicate entry ${CUT_WORDS}`,
  ],
  [
    "MySQL, an unreachable server",
    `Can't connect to MySQL server on '${V}' (111)`,
    `Can't connect to MySQL server on ${CUT_WORDS}`,
  ],
  [
    "SQL Server, a duplicate key in parentheses",
    `Violation of PRIMARY KEY constraint 'PK_parts'. Cannot insert duplicate key in object 'dbo.parts'. The duplicate key value is (${V}).`,
    `Violation of PRIMARY KEY constraint ${CUT_WORDS}.`,
  ],
  ["SQL Server, a login", `Login failed for user '${V}'.`, `Login failed for user ${CUT_WORDS}.`],
  [
    "MongoDB, a duplicate key in nested braces",
    `E11000 duplicate key error collection: app.events index: _id_ dup key: { _id: { a: "${V}" } }`,
    `E11000 duplicate key error collection: app.events index: _id_ dup key: ${CUT_WORDS}`,
  ],
  [
    "a German Postgres",
    `ungültige Eingabesyntax für Typ integer: »${V}«`,
    `ungültige Eingabesyntax für Typ integer: ${CUT_WORDS}`,
  ],
  [
    "a Japanese server",
    `型integerに対する無効な入力構文: 「${V}」`,
    `型integerに対する無効な入力構文: ${CUT_WORDS}`,
  ],
  ["a backtick quote", `Unknown column \`${V}\` in 'field list'`, `Unknown column ${CUT_WORDS}`],
  [
    "a value on a second line alone",
    `could not read the row\n${V}`,
    `could not read the row ${CUT_WORDS}`,
  ],
  ["a message that opens with its quote", `"${V}" is not a number`, `${CUT_WORDS} is not a number`],
];

/** Values that hold the very marks that would close them, and marks that never close. */
const HOSTILE: readonly Case[] = [
  ["a doubled quote inside", `entry 'it''s ${V}' for key 'P'`, `entry ${CUT_WORDS}`],
  ["an escaped quote inside", `syntax: "a\\"${V}" here`, `syntax: ${CUT_WORDS} here`],
  ["a closing quote with no escape", `syntax: "ab"${V}" here`, `syntax: ${CUT_WORDS} here`],
  ["another kind of quote inside", `entry '${V} "x' for key "P"`, `entry ${CUT_WORDS}`],
  ["a value that closes one piece early, among three", `'P' and "x '${V}" for "Q"`, CUT_WORDS],
  ["a value of two quoted halves", `entry "a" ${V} "b"`, `entry ${CUT_WORDS}`],
  ["a value with a closing bracket", `dup key: { _id: "a}${V}" }`, `dup key: ${CUT_WORDS}`],
  ["mismatched brackets", `value (${V}] is wrong`, `value ${CUT_WORDS} is wrong`],
  ["a bracket never closed", `value (${V} is wrong`, `value ${CUT_WORDS}`],
  ["a quote never closed", `value "${V} is wrong`, `value ${CUT_WORDS}`],
  ["a mark opened after the last that closes", `a "x" then (${V}`, `a ${CUT_WORDS}`],
  [
    "a key and a value both in parentheses",
    `Key (id)=(${V}) already exists`,
    `Key ${CUT_WORDS} already exists`,
  ],
  [
    "a value's closing quote that reads as an apostrophe",
    `column 'c': value '${V}acme's`,
    `column ${CUT_WORDS}`,
  ],
  [
    "a contraction after a closed piece",
    `Table 'shop.${V}' doesn't exist`,
    `Table ${CUT_WORDS} doesn't exist`,
  ],
  ["a value that looks like a contraction", `entry '${V}'s' for key`, `entry ${CUT_WORDS} for key`],
  ["typographic quotes", `value “${V}” and ‘${V}’ here`, `value ${CUT_WORDS} here`],
  ["a German pair „…“", `Wert „${V}“ ungültig`, `Wert ${CUT_WORDS} ungültig`],
];

describe("driverWords keeps what went wrong and cuts what a driver quotes", () => {
  it.each([...DRIVERS, ...HOSTILE])("%s", (_what, said, printed) => {
    expect(driverWords(said)).toBe(printed);
    expect(driverWords(said)).not.toContain(V);
  });

  it("keeps a message that quotes nothing whole", () => {
    for (const said of [
      "connect ECONNREFUSED 127.0.0.1:5432",
      "permission denied for table listings",
      "getaddrinfo ENOTFOUND db.internal",
      "the server’s certificate expired, and it doesn't renew",
    ]) {
      expect(driverWords(said)).toBe(said);
    }
  });

  it("shows a value no mark sets apart: the limit the header names", () => {
    // Doctor reads no row and fires no trigger, so no such value reaches it (driver-words.ts).
    expect(driverWords(`value 42 "${V}" 43`)).toBe(`value 42 ${CUT_WORDS} 43`);
  });
});

describe("driverWords hides before it cuts", () => {
  const hide = (text: string) => text.replaceAll('pa"ss', "[hidden]");

  it("hides a secret with a quote mark in it whole, and the hide's marker marks nothing", () => {
    expect(driverWords('auth for pa"ss failed: "x" here', hide)).toBe(
      `auth for [hidden] failed: ${CUT_WORDS} here`,
    );
  });
});
