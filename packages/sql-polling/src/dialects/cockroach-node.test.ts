import { describe, expect, it } from "vitest";
import { securedNode } from "./cockroach-node.ts";

/**
 * Which COCKROACH_URL makes the CockroachDB suites log in as on a secure node (the install's own
 * login statement, TLS, no `allowInsecure`). Only a URL asking for TLS, by a mode that never sends
 * the password in the clear, and holding a password; the compose container's keeps the insecure
 * path.
 */

const HOST = "cockroachdb://root:admin-pw@free-tier.example.cloud:26257/defaultdb";

describe("the CockroachDB suites' secure path", () => {
  it("is taken for a password with sslmode=require, verify-ca or verify-full, and sslrootcert=system alone", () => {
    for (const query of [
      "sslmode=require",
      "sslmode=verify-ca",
      "sslmode=verify-full",
      "sslrootcert=system",
      "sslmode=disable&sslmode=verify-full",
    ]) {
      expect(securedNode(`${HOST}?${query}`), query).toBe(true);
    }
  });

  it("is not taken for the compose container's URL, nor without TLS, nor by a mode that may send the password in the clear", () => {
    expect(securedNode("cockroachdb://root@127.0.0.1:26257/defaultdb")).toBe(false);
    for (const query of [
      "",
      "?sslmode=disable",
      "?sslmode=allow",
      "?sslmode=prefer",
      "?sslmode=verify-full&sslmode=disable",
    ]) {
      expect(securedNode(`${HOST}${query}`), query).toBe(false);
    }
  });

  it("is not taken without a password, whatever TLS the URL asks for", () => {
    for (const url of [
      "cockroachdb://root@free-tier.example.cloud:26257/defaultdb?sslmode=verify-full",
      "cockroachdb://root:@free-tier.example.cloud:26257/defaultdb?sslmode=require",
    ]) {
      expect(securedNode(url), url).toBe(false);
    }
  });

  it("reads no certificate file the URL names", () => {
    expect(
      securedNode(`${HOST}?sslmode=verify-full&sslrootcert=/nowhere/ca.crt&sslcert=/nowhere/c.crt`),
    ).toBe(true);
  });
});
