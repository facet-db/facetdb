import { describe, expect, it } from "vitest";
import { exampleRunGate } from "./example-run-gate.ts";

describe("exampleRunGate", () => {
  it("runs an engine whose variable is set, and says nothing", () => {
    const said: string[] = [];
    expect(
      exampleRunGate("mysql", "MYSQL_URL", { MYSQL_URL: "mysql://root@localhost/app" }, (line) =>
        said.push(line),
      ),
    ).toEqual({ run: true, url: "mysql://root@localhost/app" });
    expect(said).toEqual([]);
  });

  it("skips an engine whose variable is unset or empty with one SKIPPED line", () => {
    for (const env of [{}, { MYSQL_URL: "" }, { FACETDB_EVERY_ENGINE: "0" }]) {
      const said: string[] = [];
      const gate = exampleRunGate("mysql", "MYSQL_URL", env, (line) => said.push(line));
      expect(gate).toEqual({
        run: false,
        skipped: "SKIPPED: the listings example on mysql (MYSQL_URL unset)",
      });
      expect(said).toEqual(["SKIPPED: the listings example on mysql (MYSQL_URL unset)"]);
    }
  });

  it("fails instead under FACETDB_EVERY_ENGINE=1, saying no SKIPPED line", () => {
    const said: string[] = [];
    expect(() =>
      exampleRunGate("mysql", "MYSQL_URL", { FACETDB_EVERY_ENGINE: "1" }, (line) =>
        said.push(line),
      ),
    ).toThrow(/^environment, not code: MYSQL_URL is unset, and FACETDB_EVERY_ENGINE=1/);
    expect(said).toEqual([]);
  });

  it("runs under FACETDB_EVERY_ENGINE=1 when the variable is set", () => {
    expect(
      exampleRunGate(
        "mysql",
        "MYSQL_URL",
        { FACETDB_EVERY_ENGINE: "1", MYSQL_URL: "mysql://root@localhost/app" },
        () => undefined,
      ),
    ).toEqual({ run: true, url: "mysql://root@localhost/app" });
  });
});
