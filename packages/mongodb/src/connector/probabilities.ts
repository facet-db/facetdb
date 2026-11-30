import type { Question } from "@facetdb/core";

/**
 * A choice's `<name>_probabilities` as MongoDB keeps it: an embedded document under `facetdb`, one
 * field per option, keyed by the option's name. An option name is any one line of text, and not
 * every one is a plain MongoDB field name: a NUL cannot be in a BSON key (the driver refuses the
 * whole write), a leading `$` is refused by every server inside an update's value, and a dot is
 * refused for storage in an update by servers before 5.0 (4.4 is the floor) and is a path to every
 * query on 5.0 and later (`facetdb.team_probabilities.sales.emea` reads a field `emea` of a field
 * `sales`), so such a key could be written and never found. Refusing the name would fail a person's
 * decision; writing it as a path would store the wrong shape. So each of those characters is
 * written escaped, `%` first so the escape reads back unambiguously: a `%` as `%25`, a `.` as
 * `%2E`, a NUL as `%00`, and a `$` that starts the name as `%24`. Every other name (letters,
 * digits, spaces, quotes, a backslash, non-ASCII letters, `__proto__`) is its own key. Distinct
 * names stay distinct keys. `facetdb types` declares the same keys (`probabilityKey` in
 * packages/facetdb's types command, tied to this one by its test); `optionOfField` reads a key back
 * to the option's name.
 */
export function probabilityField(option: string): string {
  return option.replace(/[%.\0]/g, (found) => ESCAPED[found] ?? found).replace(/^\$/, "%24");
}

const ESCAPED: Readonly<Record<string, string>> = { "%": "%25", ".": "%2E", "\0": "%00" };
const UNESCAPED: Readonly<Record<string, string>> = {
  "%25": "%",
  "%2E": ".",
  "%00": "\0",
  "%24": "$",
};

/** The option name a `_probabilities` field is keyed by: `probabilityField` read back. */
export function optionOfField(field: string): string {
  return field.replace(/%(?:25|2E|00|24)/g, (found) => UNESCAPED[found] ?? found);
}

/**
 * The value `write` sets: the decision's object, keyed by `probabilityField` of each option name, in
 * the question's option order. A Map, which the driver writes as an embedded document in its own
 * order: a plain object would list number-like names ("1", "42") first. A JavaScript read of the
 * document gives a plain object again, whose own order lists such names first; the stored
 * document, as `$objectToArray` or another language's driver reads it, keeps the option order.
 */
export function probabilitiesDocument(
  question: Question,
  probabilities: Readonly<Record<string, number>>,
): ReadonlyMap<string, number> {
  const order = new Map(
    (question.type === "choice" ? question.options : []).map((option, index) => [
      option.name,
      index,
    ]),
  );
  const rank = (name: string) => order.get(name) ?? order.size;
  return new Map(
    Object.entries(probabilities)
      .sort(([a], [b]) => rank(a) - rank(b))
      .map(([name, probability]) => [probabilityField(name), probability]),
  );
}
