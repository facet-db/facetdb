import { describe, expect, it } from "vitest";
import { env, facetdb, noul, type ProjectConfig } from "../config/index.ts";
import { createHide, hideAnywhere, secretsOf } from "./secret-words.ts";

/**
 * More of what the hide covers: the API key, every preset's key, a source's string read from the
 * variable its `env("…")` names, a config that did not load, a plugin host that did not load; and
 * the net over a whole report, which never touches a user, a host or a short secret.
 */

const NO_PLUGINS = { all: () => [] };

function config(): ProjectConfig {
  const loaded = facetdb({
    model: "jev-1.14.0",
    plugins: { hook: { token: env("HOOK_TOKEN"), channel: env("HOOK_CHANNEL") } },
    sources: [
      {
        name: "orders",
        database: "postgres://w:written-password-1@db.internal:5432/app",
        table: "orders",
        read: ["note"],
        questions: { fraud: noul("Fraud?") },
      },
    ],
  });
  return {
    ...loaded,
    sources: loaded.sources.map(({ database: _written, ...source }) => ({
      ...source,
      databaseEnv: "ORDERS_URL",
    })),
  };
}

const ENV = {
  ORDERS_URL: "mysql://w:from-the-variable-2@db.internal:3306/shop",
  FACETDB_API_KEY: "fdb-api-key-3",
  UPSTAGE_API_KEY: "up-preset-key-4",
  HOOK_TOKEN: "hook-token-5",
  HOOK_CHANNEL: "alerts-channel-6",
  SOME_SERVICE_TOKEN: "service-token-7",
};

const hideOf = (from: Parameters<typeof secretsOf>[0]) => createHide(() => secretsOf(from));

describe("secretsOf", () => {
  it("hides the API key, every preset's key and a source's string read from its variable", () => {
    const hide = hideOf({ config: config(), env: ENV, plugins: NO_PLUGINS });
    expect(hide(`${ENV.FACETDB_API_KEY} ${ENV.UPSTAGE_API_KEY} ${ENV.ORDERS_URL}`)).toBe(
      "[hidden] [hidden] [hidden]",
    );
    expect(hide("from-the-variable-2")).toBe("[hidden]");
  });

  it("with no plugin host, hides every variable the plugin settings name", () => {
    const hide = hideOf({ config: config(), env: ENV, plugins: undefined });
    expect(hide(`${ENV.HOOK_TOKEN} ${ENV.HOOK_CHANNEL}`)).toBe("[hidden] [hidden]");
    // With the host, only the plugin's declared secrets are: this one declares none.
    expect(hideOf({ config: config(), env: ENV, plugins: NO_PLUGINS })(ENV.HOOK_CHANNEL)).toBe(
      ENV.HOOK_CHANNEL,
    );
  });

  it("with no config, hides every variable whose name reads as a credential's", () => {
    const hide = hideOf({ config: undefined, env: ENV, plugins: undefined });
    expect(hide(`${ENV.SOME_SERVICE_TOKEN} ${ENV.ORDERS_URL} ${ENV.HOOK_CHANNEL}`)).toBe(
      `[hidden] [hidden] ${ENV.HOOK_CHANNEL}`,
    );
  });
});

describe("what is not known to be secret never blanks FacetDB's own sentences", () => {
  it("a plugin setting with no host to say it is secret: hidden in outside words, not netted", () => {
    const parts = () =>
      secretsOf({
        config: config(),
        env: { ...ENV, HOOK_CHANNEL: "acme/web-repository" },
        plugins: undefined,
      });
    expect(hideAnywhere(parts)("acme/web-repository is the repository FacetDB labels")).toBe(
      "acme/web-repository is the repository FacetDB labels",
    );
    expect(createHide(parts)("the plugin said acme/web-repository failed")).toBe(
      "the plugin said [hidden] failed",
    );
    // A token of 8 characters or more is hidden in the plugin's words even glued to a word.
    expect(createHide(parts)(`bad token${ENV.HOOK_TOKEN}`)).toBe("bad token[hidden]");
    expect(hideAnywhere(parts)("the channel listings")).toBe("the channel listings");
  });

  it("a key=value connection string, and a path SQLite would not take, hide whole", () => {
    const ado = "Server=db;Uid=sa;Pwd=S3cretPass;";
    const parts = () =>
      secretsOf({ config: undefined, env: { DATABASE_URL: ado }, plugins: undefined });
    expect(hideAnywhere(parts)(`could not open ${ado}`)).toBe("could not open [hidden]");
    const bare = () =>
      secretsOf({ config: undefined, env: { DATABASE_URL: "notes" }, plugins: undefined });
    expect(createHide(bare)("notes exists")).toBe("[hidden] exists");
  });

  it("a SQLite source's plain file path is no secret; a libSQL URL with a token is", () => {
    const sqlite = (database: string) => {
      const loaded = facetdb({
        model: "jev-1.14.0",
        sources: [
          {
            name: "notes",
            database,
            table: "notes",
            read: ["body"],
            questions: { fraud: noul("Fraud?") },
          },
        ],
      });
      return secretsOf({ config: loaded, env: {}, plugins: NO_PLUGINS });
    };
    for (const path of ["./notes.db", "app.db", "/srv/data/notes.db", "file:./notes.db"]) {
      const line = `${path} exists, and it and its directory are writable`;
      expect(hideAnywhere(() => sqlite(path))(line)).toBe(line);
      expect(createHide(() => sqlite(path))(line)).toBe(line);
    }
    const token = "libsql://logs.turso.io?authToken=eyJ-a-long-libsql-token";
    expect(hideAnywhere(() => sqlite(token))(`could not open ${token}`)).toBe(
      "could not open [hidden]",
    );
    expect(createHide(() => sqlite(token))("token eyJ-a-long-libsql-token refused")).toBe(
      "token [hidden] refused",
    );
  });
});

describe("hideAnywhere, the net over a whole report", () => {
  const parts = () =>
    secretsOf({
      config: undefined,
      env: {
        DATABASE_URL: "postgres://facetdb:facetdb@db.internal:5432/app",
        FACETDB_SECRET: "a-long-store-secret",
      },
      plugins: undefined,
    });

  it("hides a long secret inside any word, and leaves the user, the host and a short password", () => {
    const net = hideAnywhere(parts);
    expect(net("run facetdb doctor on db.internal; key=a-long-store-secret")).toBe(
      "run facetdb doctor on db.internal; key=[hidden]",
    );
  });
});
