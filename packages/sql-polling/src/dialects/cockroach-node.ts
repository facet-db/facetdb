import { driverOptions } from "./cockroach.ts";

/**
 * Whether the CockroachDB suites run as on a secure node: the URL in COCKROACH_URL asks for TLS
 * with a password. Then the install's own login statement makes the worker with its password, the
 * worker connects over TLS with it, and no case passes `allowInsecure`. Otherwise (the compose
 * container's `--insecure` node, whose URL has neither) the suites keep the path they had: the
 * login made by hand without a password, every call with `allowInsecure`.
 *
 * TLS is what the CockroachDB connect itself reads from the URL (`driverOptions`): `sslmode`
 * `require`, `verify-ca` or `verify-full`, or `sslrootcert=system` alone, which is `verify-full`.
 * `disable`, `allow` and `prefer` may send the password in the clear, and count as no TLS. No
 * certificate file is read here: only the URL is.
 */
export function securedNode(url: string): boolean {
  const { ssl } = driverOptions(url, () => Buffer.alloc(0));
  if (typeof ssl !== "object") {
    return false;
  }
  try {
    return new URL(url).password !== "";
  } catch {
    return false;
  }
}
