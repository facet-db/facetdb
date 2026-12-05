import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { rewriteConfigLine, rewriteSourceVariable } from "./example-run.ts";

const made: string[] = [];

afterAll(async () => {
  for (const directory of made) {
    await rm(directory, { recursive: true, force: true });
  }
});

async function project(config: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "facetdb-rewrite-"));
  made.push(directory);
  await writeFile(join(directory, "facetdb.config.ts"), config);
  return directory;
}

const LINE = '      database: env("DATABASE_URL"),\n';

describe("rewriteSourceVariable", () => {
  it("moves the one source line to the other variable and changes nothing else", async () => {
    const directory = await project(`a\n${LINE}b\n`);
    await rewriteSourceVariable(directory, "DATABASE_URL", "LISTINGS_URL");
    expect(await readFile(join(directory, "facetdb.config.ts"), "utf8")).toBe(
      'a\n      database: env("LISTINGS_URL"),\nb\n',
    );
  });

  it("refuses a config without the line, or with it twice, and leaves the file as it was", async () => {
    for (const config of ["a\n", `${LINE}${LINE}`]) {
      const directory = await project(config);
      await expect(
        rewriteSourceVariable(directory, "DATABASE_URL", "LISTINGS_URL"),
      ).rejects.toThrow(/holds the line database: env\("DATABASE_URL"\), [02] times, not once/);
      expect(await readFile(join(directory, "facetdb.config.ts"), "utf8")).toBe(config);
    }
  });

  it("finds the line in the Postgres example as the package ships it", async () => {
    const shipped = await readFile(
      new URL("../../examples/listings-postgres/facetdb.config.ts", import.meta.url),
      "utf8",
    );
    const directory = await project(shipped);
    await rewriteSourceVariable(directory, "DATABASE_URL", "LISTINGS_URL");
    expect(await readFile(join(directory, "facetdb.config.ts"), "utf8")).toContain(
      'database: env("LISTINGS_URL"),',
    );
  });
});

describe("rewriteConfigLine", () => {
  it("writes the Oracle example's table in the seed's schema, and changes nothing else", async () => {
    const shipped = await readFile(
      new URL("../../examples/listings-oracle/facetdb.config.ts", import.meta.url),
      "utf8",
    );
    const directory = await project(shipped);
    // A `$&` in the new text is written as it is, never read as a replacement pattern.
    await rewriteConfigLine(directory, 'table: "APP.LISTINGS",', 'table: "OWNER_$&.LISTINGS",');
    expect(await readFile(join(directory, "facetdb.config.ts"), "utf8")).toBe(
      shipped.split('table: "APP.LISTINGS",').join('table: "OWNER_$&.LISTINGS",'),
    );
  });

  it("refuses a text the config lacks, or holds twice, and leaves the file as it was", async () => {
    for (const config of ["a\n", "x\nx\n"]) {
      const directory = await project(config);
      await expect(rewriteConfigLine(directory, "x", "y")).rejects.toThrow(
        /holds x [02] times, not once, so it cannot be written as y/,
      );
      expect(await readFile(join(directory, "facetdb.config.ts"), "utf8")).toBe(config);
    }
  });
});
