/**
 * A driver's message as a doctor check may quote it. Doctor reads no row, but a server's message
 * can still quote a value it read (a cast error quoting a state column, a unique violation quoting
 * a key), and doctor cannot hide what it does not know. What a driver quotes, it sets apart: a
 * value, a name or a key inside quote marks or brackets (`"…"`, `'…'`, `(…)`, `{ … }`, and `»…«`,
 * `„…"`, `「…」` in a translated server's words).
 *
 * The rule: the first line is kept, and on it everything from the first quote mark or opening
 * bracket to the last quote mark or closing bracket becomes one `[…]`; the words before and after
 * stay (`role […] does not exist`, `no pg_hba.conf entry for host […], SSL off`), and a quote or
 * bracket left open after that last mark cuts the line from the first mark to its end. One region,
 * not a `[…]` per quoted piece, because a value may hold the very marks that would close it early:
 * in `'P' and "x 'y" for "Q"` (the value `x 'y`) a span per piece ends inside the value and shows
 * its `y`; any value set apart by marks lies between the first mark and the last, whatever marks it
 * holds. An apostrophe inside a contraction (`can't`, `doesn't`, `server's`) marks nothing, but
 * only where no quoted piece of its kind is open (in `value 'acme's` it closes the piece), and a
 * letter or digit glued to the region's last mark cuts the line to its end. The words given up are
 * those between two quoted pieces (`Duplicate entry […]`, without `for key …`).
 *
 * The limit, plainly: the rule assumes a driver puts every value it quotes inside quote marks or
 * brackets. Some do not: a customer trigger's own `RAISE` or `SIGNAL` text, Postgres's invalid
 * byte sequence error (SQLSTATE 22P05, `0x…` bytes of the value) and V8's
 * `Cannot convert abc to a BigInt` carry a value with no mark around it. Doctor is safe only because
 * it reads no row and fires no customer trigger: its statements are catalog reads, counts, the
 * heartbeat, the held versions and the pooler probe. No other surface may reuse `driverWords` on a
 * path that reads rows without closing that first.
 */

/** What stands where a driver's words were cut. */
export const CUT_WORDS = "[…]";

/** The marker a hide leaves in place of a secret (`hideSecrets`): no quote of the driver's. */
const HIDDEN = "[hidden]";

/** A quote mark, which opens and closes alike: ASCII quotes, the backtick, `\p{Pi}` and `\p{Pf}`. */
const QUOTE = /["'`\p{Pi}\p{Pf}]/u;

/** An opening bracket of any script (`\p{Ps}`: `(`, `[`, `{`, `「`, `„`). */
const OPENING = /\p{Ps}/u;

/** A closing bracket of any script (`\p{Pe}`). */
const CLOSING = /\p{Pe}/u;

/** A quote mark that may be an apostrophe. */
const APOSTROPHES = new Set(["'", "’"]);

/** What follows the apostrophe of an English contraction or possessive: `can't`, `it's`, `we've`. */
const CONTRACTION = /^(?:t|s|d|m|re|ve|ll)(?!\p{L})/u;

const LETTER = /\p{L}/u;

/** A line's end: a driver folds its DETAIL, HINT or CONTEXT in after one. */
const LINE_END = /[\n\r\p{Zl}\p{Zp}]/u;

type Mark = "opens" | "closes" | "both" | "none";

/** A letter or a digit: what never follows the mark that truly closes a quoted piece. */
const WORD = /[\p{L}\p{N}]/u;

/**
 * Which apostrophe family is inside a quoted piece as the line is read left to right: `'` alone,
 * and `‘` with `’`. An apostrophe is a contraction only where no piece of its family is open.
 */
type Open = { single: boolean; typographic: boolean };

/** What the character at `index` of `characters` marks, `open` read and updated as it goes. */
function markAt(characters: readonly string[], index: number, open: Open): Mark {
  const character = characters[index] ?? "";
  if (APOSTROPHES.has(character)) {
    const before = characters[index - 1] ?? "";
    const after = characters.slice(index + 1, index + 4).join("");
    const family = character === "'" ? "single" : "typographic";
    // Inside an open piece of its own family, it may be the piece's closing mark: never a
    // contraction there (`value 'acme's`).
    if (!open[family] && LETTER.test(before) && CONTRACTION.test(after)) {
      return "none";
    }
    open[family] = !open[family];
    return "both";
  }
  if (character === "‘") {
    open.typographic = true;
  }
  if (QUOTE.test(character)) {
    return "both";
  }
  if (OPENING.test(character)) {
    return "opens";
  }
  return CLOSING.test(character) ? "closes" : "none";
}

/** `line` with its one quoted region cut, as the rule above says. */
function cutLine(line: string): string {
  const characters = [...line];
  // The hide's marker is FacetDB's: its brackets mark nothing, and it is kept as it stands.
  const marks: Mark[] = [];
  const open: Open = { single: false, typographic: false };
  for (let index = 0; index < characters.length; index += 1) {
    if (characters.slice(index, index + HIDDEN.length).join("") === HIDDEN) {
      for (let step = 0; step < HIDDEN.length; step += 1) {
        marks.push("none");
      }
      index += HIDDEN.length - 1;
      continue;
    }
    marks.push(markAt(characters, index, open));
  }
  const first = marks.findIndex((mark) => mark === "opens" || mark === "both");
  if (first === -1) {
    return line;
  }
  let last = -1;
  for (let index = marks.length - 1; index > first; index -= 1) {
    if (marks[index] === "closes" || marks[index] === "both") {
      last = index;
      break;
    }
  }
  const kept = characters.slice(0, first).join("");
  // Nothing closes it, a mark opens again after the last that closes, or a letter or digit is glued
  // to that last mark (it may be a value's own, not the piece's end): cut to the end.
  if (
    last === -1 ||
    marks.slice(last + 1).some((mark) => mark !== "none") ||
    WORD.test(characters[last + 1] ?? "")
  ) {
    return `${kept}${CUT_WORDS}`;
  }
  return `${kept}${CUT_WORDS}${characters.slice(last + 1).join("")}`;
}

/**
 * `message`, a driver's (or a server's, or the system's) words, as a check may say them: `hide`
 * first, so a secret with a quote mark in it goes whole before the cut could split it, then its
 * first line with its one quoted region cut, and ` […]` where later lines were left out.
 */
export function driverWords(
  message: string,
  hide: (text: string) => string = (text) => text,
): string {
  const hidden = hide(message);
  const [first = ""] = hidden.split(LINE_END, 1);
  const cut = cutLine(first).trimEnd();
  if (first.trimEnd().length === hidden.trimEnd().length || cut.endsWith(CUT_WORDS)) {
    return cut;
  }
  return `${cut} ${CUT_WORDS}`;
}
