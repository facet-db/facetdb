import type { Question } from "@facetdb/core";

/**
 * A choice's `<name>_probabilities` as SQLite and libSQL keep it: JSON text in the `text` column
 * the install adds, an object keyed by option name in the question's option order, each number as
 * the model gave it. SQLite has no JSON type, so the text is what an application reads and what
 * `json_extract` parses. Written by hand rather than by `JSON.stringify` of the object: a
 * JavaScript object lists number-like keys ("1", "42") before every other key, so the object's own
 * order is not always the option order. Each key and each number is `JSON.stringify`'s: a name's
 * quotes, backslashes and control characters escaped, a non-ASCII letter kept as it is, an option
 * named `__proto__` a key like any other, and a number in the shortest form that reads back as the
 * same double (`1e-7` for a tiny one, which `json_extract` reads as that double too).
 */
export function probabilitiesText(
  question: Question,
  probabilities: Readonly<Record<string, number>>,
): string {
  const order = new Map(
    (question.type === "choice" ? question.options : []).map((option, index) => [
      option.name,
      index,
    ]),
  );
  const rank = (name: string) => order.get(name) ?? order.size;
  const entries = Object.entries(probabilities).sort(([a], [b]) => rank(a) - rank(b));
  return `{${entries.map(([name, probability]) => `${JSON.stringify(name)}:${JSON.stringify(probability)}`).join(",")}}`;
}
