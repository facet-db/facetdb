/**
 * The admin connection string's parts, hidden from every word the setup flow sends or logs. A
 * driver's message often names the host, the user or the whole string ("password authentication
 * failed for user …", "getaddrinfo ENOTFOUND db.internal"), and an engine's refusal may name the
 * host ("would send the password to … in the clear"): each part is replaced wherever it appears.
 *
 * A secret (the password, a credential in the query string, the whole string) is hidden whatever
 * its length. A short one, which could also be a piece of an ordinary word, is hidden only where it
 * stands as a word of its own. The user and the host are names, not secrets, and often common ones
 * (`postgres`, `localhost`): they are hidden only as whole words of three characters or more, and
 * never where they begin a connection string the setup's own fix words show (`postgres://…`).
 */

/** What stands in for a hidden part. */
export const HIDDEN = "[hidden]";

/** A secret at least this long is hidden wherever it appears, inside a word too. */
const HIDDEN_ANYWHERE = 8;

/** A user or a host shorter than this is not hidden: it says nothing, and would wreck words. */
const SHORTEST_NAME = 3;

/** Query-string parameters an engine reads as a credential (libpq's, the drivers', the tokens). */
const SECRET_PARAMETER = /pass|secret|token|key|auth|credential/i;

/** One part to hide: its text, and whether it is hidden only as a word of its own. */
export type SecretPart = { readonly text: string; readonly bounded: boolean };

function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** A file path with no scheme names a SQLite database by its extension (the CLI's `schemeOf`). */
const SQLITE_FILE = /\.(db|sqlite|sqlite3)$/i;

/**
 * Whether a connection string is a plain file path, as the SQLite engine takes one for its file: a
 * `file:` or `sqlite:` URL with no query (`file:./notes.db`), or a bare path ending in `.db`,
 * `.sqlite` or `.sqlite3` (`./notes.db`, `app.db`, `/srv/data/notes.db`, `C:\data\notes.db`, a
 * one-letter scheme being a Windows drive). And nothing in it that could carry a credential: no `@`
 * (a user and password), no `?` (a query, where a libSQL `authToken` goes), no `#`, no whitespace,
 * no `=` or `;` (a key=value string, `Server=db;Uid=sa;Pwd=…;`). It holds no secret, so it has no
 * part to hide, and FacetDB's own lines naming the file stay readable. Anything else (`notes` with
 * no ending, a libSQL URL, a server's string) hides whole as before.
 */
export function plainPath(url: string): boolean {
  const text = url.trim();
  if (text === "" || /[@?#\s=;]/.test(text)) {
    return false;
  }
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(text)?.[1]?.toLowerCase();
  if (scheme === "file" || scheme === "sqlite") {
    return true;
  }
  return (scheme === undefined || scheme.length === 1) && SQLITE_FILE.test(text);
}

/**
 * The parts of a connection string that must never be shown back: the whole string; its password
 * and every credential in its query string, as written and decoded; its user and its host. A string
 * the URL parser cannot read hides as a whole, and each of its words that holds an `@` or a `:` too.
 */
export function secretParts(url: string): readonly SecretPart[] {
  if (plainPath(url)) {
    return [];
  }
  const parts = new Map<string, boolean>();
  const secret = (text: string) => {
    if (text !== "") {
      parts.set(text, text.length < HIDDEN_ANYWHERE && parts.get(text) !== false);
    }
  };
  const name = (text: string) => {
    if (text.length >= SHORTEST_NAME && !parts.has(text)) {
      parts.set(text, true);
    }
  };
  for (const whole of [url, url.trim()]) {
    if (whole !== "") {
      parts.set(whole, false);
    }
  }
  try {
    const parsed = new URL(url.trim());
    for (const part of [parsed.password, decoded(parsed.password)]) {
      secret(part);
    }
    for (const [key, value] of parsed.searchParams) {
      if (SECRET_PARAMETER.test(key)) {
        secret(value);
        secret(encodeURIComponent(value));
      }
    }
    for (const part of [parsed.username, decoded(parsed.username), parsed.host, parsed.hostname]) {
      name(part);
    }
    // A bracketed IPv6 host as a driver prints it: without the brackets.
    name(parsed.hostname.replace(/^\[|\]$/g, ""));
  } catch {
    for (const word of url.split(/[\s/?#]+/)) {
      if (/[@:]/.test(word)) {
        parts.set(word, false);
      }
    }
  }
  return [...parts.entries()]
    .map(([text, bounded]) => ({ text, bounded }))
    .sort((a, b) => b.text.length - a.text.length);
}

/**
 * A path segment at least this long reads as a token, not a word: the shortest hook tokens in use
 * (a Slack hook's last segment) are 24 characters, while the words an API path is made of (`v1`,
 * `services`, `webhooks`, `incoming-webhooks`) stay under 20.
 */
const TOKEN_SEGMENT = 20;

/**
 * The parts of a secret value that is not a connection string: an API key, a signing secret, a
 * plugin's token or the address of a webhook. The value as written, trimmed and URL-encoded; for an
 * address, also its password, each query value whose key reads as a credential (`SECRET_PARAMETER`,
 * as `secretParts` hides a string's), and its path when one of its segments is long enough to be a
 * token (`TOKEN_SEGMENT`), with each such segment: `?v=2` and `/v1` stay readable. Every part is a
 * secret: a short one is hidden only where it stands as a word of its own, as `secretParts` hides a
 * short password.
 */
export function secretValueParts(value: string): readonly SecretPart[] {
  const texts = new Set([value, value.trim(), encodeURIComponent(value.trim())]);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value.trim()) && URL.canParse(value.trim())) {
    const parsed = new URL(value.trim());
    texts.add(parsed.password);
    texts.add(decoded(parsed.password));
    const tokens = parsed.pathname
      .split("/")
      .filter((segment) => decoded(segment).length >= TOKEN_SEGMENT);
    if (tokens.length > 0) {
      texts.add(parsed.pathname);
      for (const token of tokens) {
        texts.add(token);
        texts.add(decoded(token));
      }
    }
    for (const [key, query] of parsed.searchParams) {
      if (SECRET_PARAMETER.test(key)) {
        texts.add(query);
        texts.add(encodeURIComponent(query));
      }
    }
  }
  return [...texts]
    .filter((text) => text !== "" && text !== "/")
    .map((text) => ({ text, bounded: text.length < HIDDEN_ANYWHERE }))
    .sort((a, b) => b.text.length - a.text.length);
}

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A short part where it stands as a word of its own: every place (`g`), or whether it does at all. */
const asWord = (text: string, flags: "g" | "" = "g") =>
  new RegExp(`(?<![A-Za-z0-9_.%-])${escaped(text)}(?![A-Za-z0-9_%-]|://)`, flags);

/** `text` URL-encoded, or undefined for text no URL can hold (a lone surrogate). */
function uriEncoded(text: string): string | undefined {
  try {
    return encodeURIComponent(text);
  } catch {
    return undefined;
  }
}

/**
 * The forms a part takes in words a client, a service or a plugin writes: as written; inside a JSON
 * string (escaped as `JSON.stringify` escapes, with `\/` as some encoders write it, and with every
 * character past ASCII as a `\u` escape); URL-encoded, with upper- and lower-case escapes, as a
 * form encodes it, and encoded twice. Base64 is read differently, by `hideSecrets` itself: a
 * secret's encoding inside a longer text depends on where in it the secret starts.
 */
function formsOf(text: string): readonly string[] {
  const json = JSON.stringify(text).slice(1, -1);
  const encoded = uriEncoded(text);
  const forms = [
    text,
    json,
    json.replaceAll("/", "\\/"),
    // Past ASCII: `JSON.stringify` already escaped every control character into ASCII.
    json.replace(/[^ -~]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`),
  ];
  if (encoded !== undefined) {
    forms.push(
      encoded,
      encoded.replace(/%[0-9A-F]{2}/g, (hex) => hex.toLowerCase()),
      new URLSearchParams([["", text]]).toString().slice(1),
      encodeURIComponent(encoded),
    );
  }
  return [...new Set(forms)];
}

/**
 * A run of text a base64 or base64url encoding can be part of: four characters or more of either
 * alphabet, with its padding. An error quotes an encoded secret in a Basic header (`user:token`
 * encoded), a token's JSON, a JWT's segment or an address's path segment; each is such a run.
 */
const ENCODED_RUN = /[A-Za-z0-9+/_-]{4,}={0,2}/g;

/** How many characters of a run a short part's reading decodes from each place it may begin. */
const SHORT_READING = 64;

/**
 * The base64 a secret's bytes are written as wherever they stand in a longer encoding: the encoding
 * of their whole groups of three from each of the three places a group may begin, in both
 * alphabets. Any base64 of a text holding the secret holds one of these whole, whatever came
 * before it or follows it; the characters at its two ends that mix the secret with its neighbours
 * go with the run that holds it.
 */
function encodedCores(text: string): readonly string[] {
  const bytes = Buffer.from(text, "utf8");
  const cores: string[] = [];
  for (const skip of [0, 1, 2]) {
    const whole = Math.floor((bytes.length - skip) / 3) * 3;
    if (whole >= 3) {
      const core = bytes.subarray(skip, skip + whole).toString("base64");
      cores.push(core, core.replaceAll("+", "-").replaceAll("/", "_"));
    }
  }
  return cores;
}

/** Decoded text a reader could take for words: no control character and nothing undecodable. */
function readable(view: string): boolean {
  return !view.includes(UNDECODABLE) && !/\p{Cc}/u.test(view.replace(/[\t\n\r]/g, ""));
}

/** What a UTF-8 decoding leaves where a byte is not text: U+FFFD. */
const UNDECODABLE = String.fromCodePoint(0xfffd);

/**
 * Whether a run decodes to text that holds a short part as a word of its own: the run read as
 * base64 from its first four characters and from after each `/`, `+`, `-` or `_` in it (where an
 * encoding inside an address's path or a key begins), `SHORT_READING` characters at a time; only
 * a reading that is readable text counts, so a run that is an ordinary word is never taken for one.
 */
function encodesShort(run: string, shorts: readonly RegExp[]): boolean {
  const starts = new Set([0, 1, 2, 3]);
  for (let at = 0; at < run.length; at += 1) {
    if ("/+-_".includes(run.charAt(at))) {
      starts.add(at + 1);
    }
  }
  for (const start of starts) {
    if (run.length - start < 2) {
      continue;
    }
    const view = Buffer.from(run.slice(start, start + SHORT_READING), "base64").toString("utf8");
    if (readable(view) && shorts.some((pattern) => pattern.test(view))) {
      return true;
    }
  }
  return false;
}

/**
 * `text` with every part hidden, in every form `formsOf` gives, the longest first so a part inside
 * another goes with it. First, each base64 run that encodes a part is hidden whole: a long part
 * where any run holds one of its `encodedCores`, a short one where a reading of the run holds it as
 * a word of its own. Each form of a part hidden only as a word of its own (a short secret, a user,
 * a host) is hidden only as one too; a form two parts give hides as the wider asks.
 */
export function hideSecrets(text: string, parts: readonly SecretPart[]): string {
  const widest = new Map<string, boolean>();
  for (const part of parts) {
    for (const form of formsOf(part.text)) {
      widest.set(form, (widest.get(form) ?? true) && part.bounded);
    }
  }
  const forms = [...widest]
    .map(([form, bounded]) => ({ text: form, bounded }))
    .sort((a, b) => b.text.length - a.text.length);
  const cores = parts.filter((part) => !part.bounded).flatMap((part) => encodedCores(part.text));
  const shorts = parts.filter((part) => part.bounded).map((part) => asWord(part.text, ""));
  let hidden = text.replace(ENCODED_RUN, (run) =>
    cores.some((core) => run.includes(core)) || encodesShort(run, shorts) ? HIDDEN : run,
  );
  for (const form of forms) {
    hidden = form.bounded
      ? hidden.replace(asWord(form.text), HIDDEN)
      : hidden.replaceAll(form.text, HIDDEN);
  }
  return hidden;
}
