/**
 * Where each block of `facetdb.config.ts` is in the file's text, so Apply can replace the one a
 * draft changed and leave every other byte as written. A small scanner, not a parser (no parser is
 * a dependency of the package): it reads strings, template literals, regular expressions, comments
 * and bracket depth, then the `facetdb({ … })` call's object, its top-level properties, the
 * elements of `sources` by their `name`, and the named import from "facetdb". Anything it does not
 * plainly understand is "cannot place", never a guess: Apply then rewrites the file whole, as
 * before. What it places is still loaded and compared before anything is written (`apply.ts`), so
 * the scanner is never the only judge.
 *
 * A question the scanner can read (`questionsHold`): the loader lifts a question's own `thresholds`
 * out into its source's `thresholds`, where the source's own win, so a splice may write a source's
 * `questions` or `thresholds` only when it can see every threshold a question carries. A question
 * can be read when, and only when, its entry in `questions` is `name: noul(…)`, `name: choice(…)`
 * or `name: score(…)`, a direct call of the DSL's own function as the file's one `import { … } from
 * "facetdb"` binds it under its own name (no alias, no namespace, no other binding or use of that
 * name anywhere in the file), whose arguments are literals the scanner reads whole: strings (joined
 * with `+` or not), template literals, numbers, `true`, `false`, `null`, and arrays and objects of
 * those under plain keys. A spread, a computed key, a call, or a name in place of a value is not
 * read: such a question may hide a threshold.
 */

type TokenKind = "ident" | "string" | "template" | "number" | "regex" | "comment" | "punct";

type Token = {
  readonly kind: TokenKind;
  readonly start: number;
  readonly end: number;
  readonly text: string;
};

type Refused = { readonly ok: false; readonly reason: string };

const refuse = (reason: string): Refused => ({ ok: false, reason });

/** Keywords after which a `/` starts a regular expression, not a division. */
const BEFORE_EXPRESSION = new Set([
  "return",
  "typeof",
  "instanceof",
  "in",
  "of",
  "new",
  "delete",
  "void",
  "throw",
  "case",
  "do",
  "else",
  "yield",
  "await",
  "extends",
]);

/** Keywords whose `( … )` is followed by a statement, where a `/` starts a regular expression. */
const BEFORE_STATEMENT = new Set(["if", "while", "for", "with"]);

const BRACKETS = new Set(["{", "(", "[", "}", ")", "]"]);

function isLineEnd(ch: string | undefined): boolean {
  return ch === "\n" || ch === "\r" || ch === " " || ch === " ";
}

function isSpace(ch: string): boolean {
  const code = ch.charCodeAt(0);
  if (code < 128) {
    return code === 32 || (code >= 9 && code <= 13);
  }
  // One character at a time: no pattern that could backtrack over the file.
  return /^\s$/.test(ch);
}

function isIdentStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    ch === "_" ||
    ch === "$" ||
    ch === "#" ||
    (code > 127 && !isSpace(ch))
  );
}

function isIdentPart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return isIdentStart(ch) || (code >= 48 && code <= 57);
}

function isDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= "0" && ch <= "9";
}

type Lexed = { readonly ok: true; readonly tokens: Token[]; readonly end: number } | Refused;

/**
 * The scanner's work, counted: one step per character it reads or skips, and per step of a
 * search. A test of its cost, never of the clock: twice the text costs twice the steps.
 */
export type Meter = { steps: number };

/**
 * The tokens of `text` from `from`. `nested` lexes the code of a template literal's `${ … }` and
 * stops after the `}` that closes it; a template literal is one token, whatever it holds.
 */
function lex(text: string, from: number, nested: boolean, meter: Meter): Lexed {
  const tokens: Token[] = [];
  let at = from;
  let previous: Token | undefined;
  // For each open `(`: whether it follows if/while/for/with, so a `/` after its `)` is a regex.
  const parens: boolean[] = [];
  let closedStatementParen = false;
  let braces = 0;
  const push = (kind: TokenKind, start: number, end: number): void => {
    meter.steps += end - start;
    const token = { kind, start, end, text: text.slice(start, end) };
    tokens.push(token);
    if (kind !== "comment") {
      previous = token;
    }
  };
  if (!nested && text.startsWith("#!", at)) {
    let end = at;
    while (end < text.length && !isLineEnd(text[end])) end++;
    push("comment", at, end);
    at = end;
  }
  while (at < text.length) {
    const ch = text[at] as string;
    const next = text[at + 1];
    if (isSpace(ch)) {
      meter.steps++;
      at++;
      continue;
    }
    if (ch === "/" && next === "/") {
      let end = at + 2;
      while (end < text.length && !isLineEnd(text[end])) end++;
      push("comment", at, end);
      at = end;
      continue;
    }
    if (ch === "/" && next === "*") {
      const close = text.indexOf("*/", at + 2);
      if (close === -1) {
        return refuse("a block comment is not closed");
      }
      push("comment", at, close + 2);
      at = close + 2;
      continue;
    }
    if (ch === "/") {
      const reading = slashReads(previous, closedStatementParen);
      if (reading === "unsure") {
        return refuse(
          `a "/" after "${previous?.text ?? ""}" may start a regular expression or divide`,
        );
      }
      if (reading === "divide") {
        const end = next === "=" ? at + 2 : at + 1;
        push("punct", at, end);
        at = end;
        continue;
      }
      let end = at + 1;
      let inClass = false;
      for (;;) {
        const inside = text[end];
        if (inside === undefined || isLineEnd(inside)) {
          return refuse("a regular expression is not closed on its line");
        }
        if (inside === "\\") {
          end += 2;
          continue;
        }
        if (inside === "[") inClass = true;
        else if (inside === "]") inClass = false;
        else if (inside === "/" && !inClass) break;
        end++;
      }
      end++;
      while (end < text.length && isIdentPart(text[end] as string)) end++;
      push("regex", at, end);
      at = end;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let end = at + 1;
      for (;;) {
        const inside = text[end];
        if (inside === undefined || inside === "\n" || inside === "\r") {
          return refuse("a string is not closed on its line");
        }
        if (inside === "\\") {
          end += text[end + 1] === "\r" && text[end + 2] === "\n" ? 3 : 2;
          continue;
        }
        end++;
        if (inside === ch) break;
      }
      push("string", at, end);
      at = end;
      continue;
    }
    if (ch === "`") {
      let end = at + 1;
      for (;;) {
        const inside = text[end];
        if (inside === undefined) {
          return refuse("a template literal is not closed");
        }
        if (inside === "\\") {
          end += 2;
          continue;
        }
        if (inside === "`") {
          end++;
          break;
        }
        if (inside === "$" && text[end + 1] === "{") {
          const expression = lex(text, end + 2, true, meter);
          if (!expression.ok) {
            return expression;
          }
          end = expression.end;
          continue;
        }
        end++;
      }
      push("template", at, end);
      at = end;
      continue;
    }
    if (isDigit(ch) || (ch === "." && isDigit(next))) {
      let end = at + 1;
      const hex = ch === "0" && (next === "x" || next === "X");
      for (;;) {
        const inside = text[end];
        if (inside === undefined) break;
        if (isIdentPart(inside) || inside === ".") {
          end++;
        } else if (
          (inside === "+" || inside === "-") &&
          !hex &&
          (text[end - 1] === "e" || text[end - 1] === "E")
        ) {
          end++;
        } else {
          break;
        }
      }
      push("number", at, end);
      at = end;
      continue;
    }
    if (isIdentStart(ch)) {
      let end = at + 1;
      while (end < text.length && isIdentPart(text[end] as string)) end++;
      push("ident", at, end);
      at = end;
      continue;
    }
    if (ch === "\\") {
      return refuse("an escape outside a string");
    }
    if (BRACKETS.has(ch)) {
      if (ch === "(") {
        parens.push(previous?.kind === "ident" && BEFORE_STATEMENT.has(previous.text));
      } else if (ch === ")") {
        closedStatementParen = parens.pop() ?? false;
      } else if (ch === "{") {
        braces++;
      } else if (ch === "}") {
        if (nested && braces === 0) {
          return { ok: true, tokens, end: at + 1 };
        }
        braces--;
      }
      push("punct", at, at + 1);
      at++;
      continue;
    }
    const three = text.slice(at, at + 3);
    const two = text.slice(at, at + 2);
    const operator = three === "..." ? three : two === "++" || two === "--" ? two : ch;
    push("punct", at, at + operator.length);
    at += operator.length;
  }
  if (nested) {
    return refuse("a template literal's ${ is not closed");
  }
  return { ok: true, tokens, end: at };
}

/** What a `/` is after the token before it: a regex, a division, or a place the scanner refuses. */
function slashReads(
  previous: Token | undefined,
  closedStatementParen: boolean,
): "regex" | "divide" | "unsure" {
  if (previous === undefined) {
    return "regex";
  }
  switch (previous.kind) {
    case "number":
    case "string":
    case "template":
    case "regex":
      return "divide";
    case "ident":
      // `of` starts an expression after `for (x of`, and is a variable anywhere else.
      if (previous.text === "of") {
        return "unsure";
      }
      return BEFORE_EXPRESSION.has(previous.text) ? "regex" : "divide";
    default:
      break;
  }
  if (previous.text === ")") {
    return closedStatementParen ? "regex" : "divide";
  }
  if (previous.text === "]") {
    return "divide";
  }
  // A `}` ends a block (a regex may follow) or an object (a division may); `++` is either side.
  if (previous.text === "}" || previous.text === "++" || previous.text === "--") {
    return "unsure";
  }
  return "regex";
}

/** A string literal's value when it holds no escape, else undefined (never decoded by guess). */
function plainString(token: Token): string | undefined {
  if (token.kind !== "string" || token.text.includes("\\")) {
    return undefined;
  }
  return token.text.slice(1, -1);
}

const isPunct = (token: Token | undefined, text: string): boolean =>
  token !== undefined && token.kind === "punct" && token.text === text;

/** One property of an object, or one element of an array, where it is in the text. */
export type PlacedEntry = {
  /** Its first character (the key's) and one past its value's last. */
  readonly start: number;
  readonly end: number;
  /** The start of its line, and whether only spaces stand between it and the entry. */
  readonly lineStart: number;
  readonly ownLine: boolean;
  /** The spaces before it on its line. */
  readonly indent: string;
  /** Where a block placed above it goes: above the comments directly over it, which stay its own. */
  readonly above: number;
  /** A comma follows it. */
  readonly comma: boolean;
  /**
   * One past the end of its line, when only its comma, spaces and one line comment follow it there;
   * undefined when something else does (another entry, a block comment).
   */
  readonly after: number | undefined;
  /** A line comment follows it on its line. */
  readonly trailingComment: boolean;
};

export type PlacedProperty = PlacedEntry & { readonly key: string; readonly shorthand: boolean };

export type PlacedObject = {
  /** The offsets of its `{` and `}`. */
  readonly open: number;
  readonly close: number;
  readonly properties: readonly PlacedProperty[];
};

export type PlacedSource = PlacedEntry & { readonly name: string; readonly object: PlacedObject };

/** The named import from "facetdb": the names it binds, and where one more name goes. */
export type PlacedImport = {
  readonly bound: ReadonlySet<string>;
  /** The names it imports under their own name (`noul`, never `noul as yesNo`). */
  readonly own: ReadonlySet<string>;
  /** The statement's first and last token, in the file's code tokens. */
  readonly span: readonly [number, number];
  /** One past its last specifier; undefined when the scanner cannot add one there. */
  readonly addAt: number | undefined;
};

export type PlacedFile = {
  readonly text: string;
  /** The file's line ending: every line ends the same way, or the file is not placed. */
  readonly eol: "\n" | "\r\n";
  /** The object `facetdb(` is called with. */
  readonly config: PlacedObject;
  /** The elements of `sources` by name, or why they cannot be placed (absent: no `sources` key). */
  readonly sources?:
    | { readonly ok: true; readonly elements: readonly PlacedSource[] }
    | { readonly ok: false; readonly reason: string };
  /** The plain `import { … } from "facetdb"` statements, in the file's order. */
  readonly imports: readonly PlacedImport[];
  /**
   * Of `noul`, `choice` and `score`, the names that are certainly the DSL's own in this file: the
   * one import from "facetdb" binds each under its own name, and every other place the name
   * appears is a direct call of it (no declaration, parameter, member or other use).
   */
  readonly questionCalls: ReadonlySet<string>;
};

export type Placed = { readonly ok: true; readonly file: PlacedFile } | Refused;

type Code = {
  readonly text: string;
  readonly all: readonly Token[];
  /** The tokens that are not comments, and for each its index in `all`. */
  readonly tokens: readonly Token[];
  readonly indexInAll: readonly number[];
  /** For each bracket in `tokens`, the index of its partner. */
  readonly match: readonly number[];
  /** Where each line starts (`lineStartsOf`). */
  readonly lineStarts: readonly number[];
  readonly meter: Meter;
};

/** The index of the line holding `at`: a binary search, never a walk back along a long line. */
function lineOf(source: Code, at: number): number {
  let low = 0;
  let high = source.lineStarts.length - 1;
  while (low < high) {
    source.meter.steps++;
    const middle = (low + high + 1) >> 1;
    if ((source.lineStarts[middle] as number) <= at) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return low;
}

/** Whether the token at `index` in `all` is the first on its line (spaces only before it). */
function firstOnLine(source: Code, index: number, lineStart: number): boolean {
  const before = source.all[index - 1];
  return before === undefined || before.end <= lineStart;
}

function onlySpaces(text: string, from: number, to: number): boolean {
  for (let at = from; at < to; at++) {
    const ch = text[at] as string;
    if (ch !== " " && ch !== "\t") return false;
  }
  return true;
}

/** Where an entry is: its line, the comments above it, and what follows it on its line. */
function entryOf(
  source: Code,
  first: number,
  last: number,
  commaAt: number | undefined,
): PlacedEntry {
  const { text } = source;
  const start = (source.tokens[first] as Token).start;
  const end = (source.tokens[last] as Token).end;
  const line = lineOf(source, start);
  const lineStart = source.lineStarts[line] as number;
  const ownLine = firstOnLine(source, source.indexInAll[first] as number, lineStart);
  // The comments directly above: each alone on its line, ending it, the next line the one below.
  let above = lineStart;
  if (ownLine) {
    let below = line;
    for (let index = (source.indexInAll[first] as number) - 1; index >= 0; index--) {
      source.meter.steps++;
      const comment = source.all[index] as Token;
      if (comment.kind !== "comment") break;
      const commentLine = lineOf(source, comment.start);
      const commentStart = source.lineStarts[commentLine] as number;
      // Nothing between a comment and the token after it, so ending its line means the next
      // line, with no blank line between, is the one below.
      if (!firstOnLine(source, index, commentStart) || lineOf(source, comment.end) + 1 !== below) {
        break;
      }
      above = commentStart;
      below = commentLine;
    }
  }
  // What follows on its line: the comma, then spaces and one line comment.
  let at = end;
  let after: number | undefined;
  let trailingComment = false;
  const comma = commaAt !== undefined;
  let tail = true;
  if (commaAt !== undefined) {
    const commaToken = source.tokens[commaAt] as Token;
    if (onlySpaces(text, end, commaToken.start)) {
      at = commaToken.end;
    } else {
      tail = false;
    }
  }
  if (tail) {
    while (text[at] === " " || text[at] === "\t") {
      source.meter.steps++;
      at++;
    }
    if (text.startsWith("//", at)) {
      trailingComment = true;
      while (at < text.length && !isLineEnd(text[at])) {
        source.meter.steps++;
        at++;
      }
    }
    if (text.startsWith("\r\n", at)) {
      after = at + 2;
    } else if (text[at] === "\n") {
      after = at + 1;
    }
  }
  return {
    start,
    end,
    lineStart,
    ownLine,
    // Only spaces when it starts its line; a slice of a long line otherwise, never taken.
    indent: ownLine ? text.slice(lineStart, start) : "",
    above,
    comma,
    after,
    trailingComment,
  };
}

/** The code indexes of each entry between an opening bracket and its partner, split on commas. */
function entriesOf(
  source: Code,
  open: number,
):
  | { readonly ok: true; readonly entries: { first: number; last: number; comma?: number }[] }
  | Refused {
  const close = source.match[open] as number;
  const entries: { first: number; last: number; comma?: number }[] = [];
  let at = open + 1;
  while (at < close) {
    let end = at;
    while (end < close && !isPunct(source.tokens[end], ",")) {
      const token = source.tokens[end] as Token;
      end =
        token.text === "{" || token.text === "(" || token.text === "["
          ? (source.match[end] as number) + 1
          : end + 1;
    }
    if (end === at) {
      return refuse("an empty entry between two commas");
    }
    entries.push(
      end < close ? { first: at, last: end - 1, comma: end } : { first: at, last: end - 1 },
    );
    at = end + 1;
  }
  return { ok: true, entries };
}

/** A property as read, with the code indexes of its value (none for a shorthand). */
type ReadProperty = {
  readonly property: PlacedProperty;
  readonly value: { readonly first: number; readonly last: number } | undefined;
};

/** The properties of the object literal whose `{` is `open`, or why the scanner cannot read it. */
function objectOf(
  source: Code,
  open: number,
):
  | { readonly ok: true; readonly object: PlacedObject; readonly read: readonly ReadProperty[] }
  | Refused {
  const read = entriesOf(source, open);
  if (!read.ok) {
    return read;
  }
  const properties: PlacedProperty[] = [];
  const reads: ReadProperty[] = [];
  const seen = new Set<string>();
  for (const entry of read.entries) {
    const keyToken = source.tokens[entry.first] as Token;
    if (isPunct(keyToken, "...")) {
      return refuse("a spread (...) in an object");
    }
    if (isPunct(keyToken, "[")) {
      return refuse("a computed key ([…]: ) in an object");
    }
    let key: string | undefined;
    if (keyToken.kind === "ident") {
      key = keyToken.text;
    } else if (keyToken.kind === "string") {
      key = plainString(keyToken);
    }
    if (key === undefined) {
      return refuse(`a key the scanner does not read (${keyToken.text})`);
    }
    const shorthand = entry.first === entry.last && keyToken.kind === "ident";
    if (
      !shorthand &&
      (!isPunct(source.tokens[entry.first + 1], ":") || entry.last < entry.first + 2)
    ) {
      // A method, a getter or setter, `async`: code, not a value.
      return refuse(`"${key}" is not written key: value`);
    }
    if (seen.has(key)) {
      return refuse(`"${key}" is written twice in one object`);
    }
    seen.add(key);
    const property = { ...entryOf(source, entry.first, entry.last, entry.comma), key, shorthand };
    properties.push(property);
    reads.push({
      property,
      value: shorthand ? undefined : { first: entry.first + 2, last: entry.last },
    });
  }
  const close = source.match[open] as number;
  return {
    ok: true,
    object: {
      open: (source.tokens[open] as Token).start,
      close: (source.tokens[close] as Token).start,
      properties,
    },
    read: reads,
  };
}

/** The elements of `sources: [ … ]`, each an object literal with a plain string `name`. */
function sourcesOf(
  source: Code,
  property: ReadProperty,
): { readonly ok: true; readonly elements: readonly PlacedSource[] } | Refused {
  const value = property.value;
  if (value === undefined) {
    return refuse("sources is a variable, not an array written in the call");
  }
  if (!isPunct(source.tokens[value.first], "[") || source.match[value.first] !== value.last) {
    return refuse(
      "sources is not an array written in the call (built by code, or followed by a call)",
    );
  }
  const read = entriesOf(source, value.first);
  if (!read.ok) {
    return read;
  }
  const elements: PlacedSource[] = [];
  const names = new Set<string>();
  for (const entry of read.entries) {
    if (!isPunct(source.tokens[entry.first], "{") || source.match[entry.first] !== entry.last) {
      return refuse(
        "an element of sources is not an object written in the array (a spread or a call)",
      );
    }
    const object = objectOf(source, entry.first);
    if (!object.ok) {
      return object;
    }
    const nameValue = object.read.find((candidate) => candidate.property.key === "name")?.value;
    const name =
      nameValue !== undefined && nameValue.first === nameValue.last
        ? plainString(source.tokens[nameValue.first] as Token)
        : undefined;
    if (name === undefined) {
      return refuse("an element of sources has no name written as a plain string");
    }
    if (names.has(name)) {
      return refuse(`two elements of sources are named "${name}"`);
    }
    names.add(name);
    elements.push({
      ...entryOf(source, entry.first, entry.last, entry.comma),
      name,
      object: object.object,
    });
  }
  return { ok: true, elements };
}

/** Every `import { … } from "facetdb"`. */
function importsOf(source: Code): PlacedImport[] {
  const code = source.tokens;
  const imports: PlacedImport[] = [];
  code.forEach((token, index) => {
    if (token.kind !== "ident" || token.text !== "import" || !isPunct(code[index + 1], "{")) {
      return;
    }
    const open = index + 1;
    const close = source.match[open] as number;
    const from = code[close + 1];
    const specifier = code[close + 2];
    if (
      from?.kind !== "ident" ||
      from.text !== "from" ||
      specifier === undefined ||
      plainString(specifier) !== "facetdb"
    ) {
      return;
    }
    const bound = new Set<string>();
    const own = new Set<string>();
    let addAt: number | undefined;
    const read = entriesOf(source, open);
    if (read.ok) {
      for (const entry of read.entries) {
        const parts = code.slice(entry.first, entry.last + 1);
        const [first, second, third] = parts;
        if (parts.length === 1 && first?.kind === "ident") {
          bound.add(first.text);
          own.add(first.text);
        } else if (parts.length === 3 && second?.text === "as" && third?.kind === "ident") {
          bound.add(third.text);
        }
        // `type X` binds no value; anything else binds nothing the scanner trusts.
        addAt = (code[entry.last] as Token).end;
      }
    }
    imports.push({ bound, own, span: [index, close + 2], addAt: read.ok ? addAt : undefined });
  });
  return imports;
}

function lineEndingOf(text: string): "\n" | "\r\n" | undefined {
  let lf = 0;
  let crlf = 0;
  let cr = 0;
  for (let at = 0; at < text.length; at++) {
    const ch = text[at];
    if (ch === "\n") {
      lf++;
      if (text[at - 1] === "\r") crlf++;
    } else if (ch === "\r") {
      cr++;
    }
  }
  if (cr !== crlf) {
    return undefined;
  }
  if (crlf === 0) {
    return "\n";
  }
  return crlf === lf ? "\r\n" : undefined;
}

/** Where each line starts, in order: one pass over the text. */
function lineStartsOf(text: string, meter: Meter): number[] {
  const starts = [0];
  for (let at = 0; at < text.length; at++) {
    const ch = text[at];
    if (ch === "\n" || (ch === "\r" && text[at + 1] !== "\n")) {
      starts.push(at + 1);
    }
  }
  meter.steps += text.length;
  return starts;
}

function codeOf(
  text: string,
  meter: Meter = { steps: 0 },
): { readonly ok: true; readonly scanned: Code } | Refused {
  const lexed = lex(text, 0, false, meter);
  if (!lexed.ok) {
    return lexed;
  }
  const code: Token[] = [];
  const indexInAll: number[] = [];
  lexed.tokens.forEach((token, index) => {
    if (token.kind !== "comment") {
      code.push(token);
      indexInAll.push(index);
    }
  });
  const match: number[] = new Array<number>(code.length).fill(-1);
  const open: number[] = [];
  const partner: Record<string, string> = { "}": "{", ")": "(", "]": "[" };
  for (const [index, token] of code.entries()) {
    if (token.kind !== "punct") continue;
    if (token.text === "{" || token.text === "(" || token.text === "[") {
      open.push(index);
    } else if (token.text === "}" || token.text === ")" || token.text === "]") {
      const opener = open.pop();
      if (opener === undefined || code[opener]?.text !== partner[token.text]) {
        return refuse(`a "${token.text}" closes nothing open`);
      }
      match[opener] = index;
      match[index] = opener;
    }
  }
  if (open.length > 0) {
    return refuse("a bracket is never closed");
  }
  return {
    ok: true,
    scanned: {
      text,
      all: lexed.tokens,
      tokens: code,
      indexInAll,
      match,
      lineStarts: lineStartsOf(text, meter),
      meter,
    },
  };
}

/**
 * Places the blocks of a config file's text: the object of its one `facetdb({ … })` call, its
 * properties, the elements of `sources`, the import from "facetdb". Refused, with the reason, for
 * anything the scanner does not plainly read: no such call or two, a call with a variable, a
 * spread, a computed key, a method or getter, a key written twice, an unclosed literal, a `/` it
 * cannot tell a division from a regular expression by (after `}`, `++`, `--` or `of`), template
 * literals nested deeper than the stack, mixed line endings. `meter` counts its work.
 */
export function placeBlocks(text: string, meter: Meter = { steps: 0 }): Placed {
  try {
    return placed(text, meter);
  } catch (error) {
    // Template literals nested deeper than the stack: never a failed Apply, a refusal.
    if (error instanceof RangeError) {
      return refuse("the file nests template literals too deeply to read");
    }
    throw error;
  }
}

function placed(text: string, meter: Meter): Placed {
  const eol = lineEndingOf(text);
  if (eol === undefined) {
    return refuse("the file mixes line endings");
  }
  const read = codeOf(text, meter);
  if (!read.ok) {
    return read;
  }
  const source = read.scanned;
  const code = source.tokens;
  const calls = code.flatMap((token, index) =>
    token.kind === "ident" && token.text === "facetdb" && isPunct(code[index + 1], "(")
      ? [index]
      : [],
  );
  const [call] = calls;
  if (call === undefined || calls.length > 1) {
    return refuse(calls.length === 0 ? "no facetdb( call" : "more than one facetdb( call");
  }
  const before = code[call - 1];
  if (isPunct(before, ".") || (before?.kind === "ident" && before.text === "function")) {
    return refuse("facetdb( is not the config's own call");
  }
  const paren = call + 1;
  const open = call + 2;
  if (!isPunct(code[open], "{") || source.match[paren] !== (source.match[open] as number) + 1) {
    return refuse("facetdb( is not called with one object written in the call");
  }
  const object = objectOf(source, open);
  if (!object.ok) {
    return object;
  }
  const config = object.object;
  const sourcesProperty = object.read.find((read) => read.property.key === "sources");
  if (
    sourcesProperty !== undefined &&
    config.properties.some((property) => property.key === "source")
  ) {
    return refuse("the call writes both source and sources");
  }
  const imports = importsOf(source);
  return {
    ok: true,
    file: {
      text,
      eol,
      config,
      ...(sourcesProperty === undefined ? {} : { sources: sourcesOf(source, sourcesProperty) }),
      imports,
      questionCalls: questionCallsOf(source, imports),
    },
  };
}

/** The DSL's question functions. */
const QUESTION_CALLS = ["noul", "choice", "score"] as const;

/**
 * Of `noul`, `choice` and `score`, the names this file certainly calls the DSL's own by: imported
 * under their own name by the one import from "facetdb", and every other occurrence a direct
 * call (`noul(`), never after `.`, `function` or `class`. A local function, a parameter or a
 * variable of that name, an alias or a second import, and the name is not trusted.
 */
function questionCallsOf(source: Code, imports: readonly PlacedImport[]): ReadonlySet<string> {
  const [only] = imports;
  if (only === undefined || imports.length !== 1) {
    return new Set();
  }
  const [from, to] = only.span;
  const trusted = new Set<string>(QUESTION_CALLS.filter((name) => only.own.has(name)));
  const code = source.tokens;
  for (const [index, token] of code.entries()) {
    if (token.kind !== "ident" || !trusted.has(token.text) || (index >= from && index <= to)) {
      continue;
    }
    const before = code[index - 1];
    const called =
      isPunct(code[index + 1], "(") &&
      !isPunct(before, ".") &&
      !(before?.kind === "ident" && (before.text === "function" || before.text === "class"));
    if (!called) {
      trusted.delete(token.text);
    }
  }
  return trusted;
}

/** One change to the text: `[start, end)` replaced by `text` (an insertion when they are equal). */
export type Edit = { readonly start: number; readonly end: number; readonly text: string };

/** A block's text at a depth: each line after the first starts with `indent`, lines end in `eol`. */
export function reindent(block: string, indent: string, eol: string): string {
  return block
    .split("\n")
    .map((line, index) => (index === 0 || line === "" ? line : indent + line))
    .join(eol);
}

/** The entry's own text replaced by `block`, at its line's indentation; its comma stays as it is. */
export function replaceEntry(file: PlacedFile, entry: PlacedEntry, block: string): Edit {
  const indent = /^[ \t]*/.exec(file.text.slice(entry.lineStart, entry.start))?.[0] ?? "";
  return { start: entry.start, end: entry.end, text: reindent(block, indent, file.eol) };
}

/** The entry's whole lines removed, with its comma and the comment after it; undefined if not alone on them. */
export function removeEntry(entry: PlacedEntry): Edit | undefined {
  if (!entry.ownLine || entry.after === undefined) {
    return undefined;
  }
  return { start: entry.lineStart, end: entry.after, text: "" };
}

/** `block` on lines of its own above the entry and the comments over it, with a comma. */
export function insertAbove(file: PlacedFile, entry: PlacedEntry, block: string): Edit | undefined {
  if (!entry.ownLine) {
    return undefined;
  }
  return {
    start: entry.above,
    end: entry.above,
    text: `${entry.indent}${reindent(block, entry.indent, file.eol)},${file.eol}`,
  };
}

/**
 * `block` on lines of its own below the entry, at its indentation. A comma goes after the entry
 * when it has none, and after the block only when the entry had one, so a list written without a
 * trailing comma keeps none.
 */
export function insertBelow(
  file: PlacedFile,
  entry: PlacedEntry,
  block: string,
): Edit[] | undefined {
  if (!entry.ownLine || entry.after === undefined) {
    return undefined;
  }
  const edits: Edit[] = entry.comma ? [] : [{ start: entry.end, end: entry.end, text: "," }];
  edits.push({
    start: entry.after,
    end: entry.after,
    text: `${entry.indent}${reindent(block, entry.indent, file.eol)}${entry.comma ? "," : ""}${file.eol}`,
  });
  return edits;
}

/** The text with every edit made, or undefined when two of them overlap. */
export function applyEdits(text: string, edits: readonly Edit[]): string | undefined {
  // Stable by start: insertions at one point keep the order they were made in.
  const sorted = edits.map((edit, order) => ({ edit, order }));
  sorted.sort((a, b) =>
    a.edit.start === b.edit.start ? a.order - b.order : a.edit.start - b.edit.start,
  );
  let out = "";
  let at = 0;
  for (const { edit } of sorted) {
    if (edit.start < at) {
      return undefined;
    }
    out += text.slice(at, edit.start) + edit.text;
    at = edit.end;
  }
  return out + text.slice(at);
}

/** The names a block's code calls (`noul(`), never a method (`.noul(`) or a word in a string. */
export function callsIn(block: string): ReadonlySet<string> {
  const read = codeOf(block);
  const names = new Set<string>();
  if (!read.ok) {
    return names;
  }
  const code = read.scanned.tokens;
  code.forEach((token, index) => {
    if (token.kind === "ident" && isPunct(code[index + 1], "(") && !isPunct(code[index - 1], ".")) {
      names.add(token.text);
    }
  });
  return names;
}

/** The words that are values, not names of anything a value could hide behind. */
const LITERAL_WORDS: ReadonlySet<string> = new Set(["true", "false", "null", "undefined"]);

/** The punctuation a literal argument may hold: brackets, separators, `+` and a minus sign. */
const LITERAL_PUNCT: ReadonlySet<string> = new Set(["{", "}", "[", "]", ",", ":", "+", "-"]);

/**
 * Whether the tokens of one argument are a literal the scanner reads whole (the header's rule),
 * and whether a `thresholds` key (`key`) sits in it. Undefined when it is not such a literal.
 */
function literalArgument(
  tokens: readonly Token[],
  key: string,
): { readonly holds: boolean } | undefined {
  let holds = false;
  for (const [index, token] of tokens.entries()) {
    const next = tokens[index + 1];
    const isKey = isPunct(next, ":");
    if (token.kind === "punct") {
      // `]:` closes a computed key: whatever it computes, it may be `thresholds`.
      if (!LITERAL_PUNCT.has(token.text) || (token.text === "]" && isKey)) {
        return undefined;
      }
      continue;
    }
    if (token.kind === "string" || token.kind === "template" || token.kind === "number") {
      if (isKey && token.kind !== "number") {
        const name = plainString(token);
        if (name === undefined) {
          return undefined;
        }
        holds ||= name === key;
      }
      continue;
    }
    if (token.kind === "ident" && isKey) {
      holds ||= token.text === key;
      continue;
    }
    if (token.kind === "ident" && LITERAL_WORDS.has(token.text) && token.text !== "undefined") {
      continue;
    }
    // A name in place of a value, a regular expression: what it holds is not read.
    return undefined;
  }
  return { holds };
}

/**
 * Whether a source's `questions`, as the file writes them, give a question a value the source also
 * writes elsewhere (the rule is in this file's header): `written` when every question can be read
 * and one carries a `thresholds` key (the DSL's `noul("…", { thresholds: … })`, which the loader
 * moves into the source's `thresholds`); `hidden` when a question cannot be read, so it may carry
 * one out of sight; `none` when every question can be read and none carries one. Read from the
 * block's tokens: a comment or a string that says "thresholds" is not one.
 */
export function questionsHold(
  file: PlacedFile,
  property: PlacedProperty,
  key: string,
): "none" | "written" | "hidden" {
  if (property.shorthand) {
    return "hidden";
  }
  const read = codeOf(file.text.slice(property.start, property.end));
  if (!read.ok) {
    return "hidden";
  }
  const { tokens, match } = read.scanned;
  // `questions` `:` `{` … `}`, the object written in place.
  const open = 2;
  if (!isPunct(tokens[open], "{") || match[open] !== tokens.length - 1) {
    return "hidden";
  }
  const entries = entriesOf(read.scanned, open);
  if (!entries.ok) {
    return "hidden";
  }
  let written = false;
  for (const { first, last } of entries.entries) {
    const name = tokens[first] as Token;
    const callee = tokens[first + 2] as Token | undefined;
    const paren = first + 3;
    const named = name.kind === "ident" || plainString(name) !== undefined;
    if (
      !named ||
      !isPunct(tokens[first + 1], ":") ||
      callee?.kind !== "ident" ||
      !file.questionCalls.has(callee.text) ||
      !isPunct(tokens[paren], "(") ||
      match[paren] !== last
    ) {
      return "hidden";
    }
    // Each argument between the call's parentheses, split on its own commas.
    const args = entriesOf(read.scanned, paren);
    if (!args.ok) {
      return "hidden";
    }
    for (const argument of args.entries) {
      const literal = literalArgument(tokens.slice(argument.first, argument.last + 1), key);
      if (literal === undefined) {
        return "hidden";
      }
      written ||= literal.holds;
    }
  }
  return written ? "written" : "none";
}

/** A token as two texts are compared: a key as its name, a number as its value, a string as its text. */
function normalized(tokens: readonly Token[]): string[] {
  const out: string[] = [];
  tokens.forEach((token, index) => {
    const next = tokens[index + 1];
    if (isPunct(token, ",") && next !== undefined && /^[}\])]$/.test(next.text)) {
      return;
    }
    if ((token.kind === "ident" || token.kind === "string") && isPunct(next, ":")) {
      out.push(`key ${token.kind === "string" ? (plainString(token) ?? token.text) : token.text}`);
    } else if (token.kind === "string") {
      out.push(`string ${plainString(token) ?? token.text}`);
    } else if (token.kind === "number") {
      const value = Number(token.text.replaceAll("_", ""));
      out.push(Number.isNaN(value) ? token.text : `number ${value}`);
    } else {
      out.push(token.text);
    }
  });
  return out;
}

/**
 * Whether the file's text of a block holds anything of the person's own that writing the
 * exporter's text for the same value (`rendered`) would lose: a comment, or code the exporter
 * writes otherwise (a helper call, a string built with `+`). Spacing, quotes, a trailing comma and
 * `1_000_000` for `1000000` are not their own text.
 */
export function holdsOwnText(written: string, rendered: string | undefined): boolean {
  const mine = lex(written, 0, false, { steps: 0 });
  if (!mine.ok || mine.tokens.some((token) => token.kind === "comment")) {
    return true;
  }
  if (rendered === undefined) {
    return true;
  }
  const theirs = lex(rendered, 0, false, { steps: 0 });
  if (!theirs.ok) {
    return true;
  }
  const a = normalized(mine.tokens);
  const b = normalized(theirs.tokens);
  return a.length !== b.length || a.some((part, index) => part !== b[index]);
}
