import { readdirSync, readFileSync } from "node:fs";

/**
 * What a folder's modules import, read from their source text: a test proves by it that a module
 * meant for another runtime reaches nothing it cannot load there. It lives here, outside the folder
 * it reads, so the folder's own files (its tests included) never import `node:fs`.
 */

/** `import … from "x"`, `export … from "x"` and `import "x"`, with whether the whole import is a type. */
const STATIC = /^\s*(?:import|export)\s+(type\s+)?(?:[^"';]*?\s+from\s+)?["']([^"']+)["']/gm;
const DYNAMIC = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;

type Imported = { readonly specifier: string; readonly typeOnly: boolean };

function importsOf(source: string): Imported[] {
  const found: Imported[] = [];
  for (const [, type, specifier = ""] of source.matchAll(STATIC)) {
    found.push({ specifier, typeOnly: type !== undefined });
  }
  for (const [, specifier = ""] of source.matchAll(DYNAMIC)) {
    found.push({ specifier, typeOnly: false });
  }
  return found;
}

export type FolderImports = {
  /** Every specifier any file of the folder names, tests included, type-only imports left out. */
  readonly direct: readonly { readonly file: string; readonly specifier: string }[];
  /**
   * The packages and built-in modules the folder's runtime files load, following their relative
   * imports wherever they lead (tests are not followed: they never run in the other runtime).
   */
  readonly reached: readonly string[];
};

export function folderImports(folder: URL): FolderImports {
  const files = readdirSync(folder).filter((name) => name.endsWith(".ts"));
  const direct: { file: string; specifier: string }[] = [];
  for (const file of files) {
    for (const { specifier, typeOnly } of importsOf(readFileSync(new URL(file, folder), "utf8"))) {
      if (!typeOnly) {
        direct.push({ file, specifier });
      }
    }
  }

  const reached = new Set<string>();
  const seen = new Set<string>();
  const pending = files
    .filter((file) => !file.endsWith(".test.ts"))
    .map((file) => new URL(file, folder));
  for (let url = pending.pop(); url !== undefined; url = pending.pop()) {
    if (seen.has(url.href)) {
      continue;
    }
    seen.add(url.href);
    for (const { specifier, typeOnly } of importsOf(readFileSync(url, "utf8"))) {
      if (typeOnly) {
        continue;
      }
      if (specifier.startsWith(".")) {
        pending.push(new URL(specifier, url));
      } else {
        reached.add(specifier);
      }
    }
  }
  return { direct, reached: [...reached].sort() };
}
