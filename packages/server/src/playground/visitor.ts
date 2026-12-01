/**
 * Who a playground visitor is, without keeping who they are: an HMAC-SHA-256 of the visitor's
 * address with the UTC day under a secret of the deployment, an IPv6 address cut to its /64 first
 * (one host holds a whole /64), so the runs a visitor opens can be counted and no address is kept
 * anywhere. Web Crypto only: this file runs on Cloudflare's runtime.
 *
 * Not a bare SHA-256 of the address: an unsalted SHA-256 of an IPv4 address and the day is reversed
 * by hashing all 2^32 addresses, in under a second on a GPU, so "no address kept" would be untrue.
 * The secret is a pepper the table never holds; without it, a row names no one.
 *
 * The address is read strictly, so one visitor cannot be two: an IPv4 address in its dotted form
 * (no leading zeros, which some readers take as octal), an IPv6 address in any of its spellings
 * (upper or lower case, `::` anywhere, a dotted tail, a zone id, brackets, a port after brackets),
 * an IPv4-mapped IPv6 address (`::ffff:1.2.3.4`) as the IPv4 address it is. Anything else is
 * refused, never hashed as a free string.
 */

/** No spelling of an address with a zone and a port comes near this; a longer one is refused unread. */
const ADDRESS_MAX_LENGTH = 100;

const DIGITS = /^\d{1,5}$/;
const DECIMAL_OCTET = /^(0|[1-9]\d{0,2})$/;
const HEXTET = /^[0-9a-f]{1,4}$/;
const ZONE = /^[0-9A-Za-z._~-]{1,32}$/;
const BRACKETED = /^\[([^\]]+)\](?::([^:]+))?$/;
const IPV4_WITH_PORT = /^([0-9.]+):([^:]+)$/;

/** A port after an address: whole decimal digits, at most 65535. */
function isPort(text: string): boolean {
  return DIGITS.test(text) && Number(text) <= 65_535;
}

/** The four octets of a dotted IPv4 address, or undefined when it is not one. */
function ipv4Octets(text: string): readonly number[] | undefined {
  const parts = text.split(".");
  if (parts.length !== 4) {
    return undefined;
  }
  const octets: number[] = [];
  for (const part of parts) {
    if (!DECIMAL_OCTET.test(part)) {
      return undefined;
    }
    const octet = Number(part);
    if (octet > 255) {
      return undefined;
    }
    octets.push(octet);
  }
  return octets;
}

/** Hextets from colon-separated groups; the address's last group may be a dotted IPv4 tail. */
function hextetsOf(groups: readonly string[], endsAddress: boolean): number[] | undefined {
  const hextets: number[] = [];
  for (const [position, group] of groups.entries()) {
    if (HEXTET.test(group)) {
      hextets.push(Number.parseInt(group, 16));
      continue;
    }
    const octets = endsAddress && position === groups.length - 1 ? ipv4Octets(group) : undefined;
    if (octets === undefined) {
      return undefined;
    }
    const [a = 0, b = 0, c = 0, d = 0] = octets;
    hextets.push(a * 256 + b, c * 256 + d);
  }
  return hextets;
}

/** The eight hextets of an IPv6 address in lower case without zone or brackets, or undefined. */
function ipv6Hextets(text: string): readonly number[] | undefined {
  const gap = text.indexOf("::");
  if (gap !== text.lastIndexOf("::")) {
    return undefined;
  }
  const split = (part: string): string[] => (part === "" ? [] : part.split(":"));
  if (gap === -1) {
    const hextets = hextetsOf(split(text), true);
    return hextets?.length === 8 ? hextets : undefined;
  }
  const head = hextetsOf(split(text.slice(0, gap)), false);
  const tail = hextetsOf(split(text.slice(gap + 2)), true);
  if (head === undefined || tail === undefined || head.length + tail.length > 7) {
    return undefined;
  }
  return [...head, ...Array<number>(8 - head.length - tail.length).fill(0), ...tail];
}

/** An IPv6 address with an optional zone id, which is the visitor's interface, not the visitor. */
function ipv6Key(text: string): string | undefined {
  const zoneAt = text.indexOf("%");
  if (zoneAt !== -1 && !ZONE.test(text.slice(zoneAt + 1))) {
    return undefined;
  }
  const hextets = ipv6Hextets((zoneAt === -1 ? text : text.slice(0, zoneAt)).toLowerCase());
  if (hextets === undefined) {
    return undefined;
  }
  const mapped = hextets.slice(0, 5).every((hextet) => hextet === 0) && hextets[5] === 0xffff;
  if (mapped) {
    const [high = 0, low = 0] = hextets.slice(6);
    return [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".");
  }
  // The playground's limits are per address; an IPv6 visitor is its /64.
  return `${hextets
    .slice(0, 4)
    .map((hextet) => hextet.toString(16).padStart(4, "0"))
    .join(":")}::/64`;
}

/**
 * The one canonical text of the visitor the address names: a dotted IPv4 address, or an IPv6 /64
 * as four full hextets and `::/64`. Undefined when the text is not an address.
 */
export function visitorAddress(raw: string): string | undefined {
  if (raw.length === 0 || raw.length > ADDRESS_MAX_LENGTH) {
    return undefined;
  }
  const bracketed = BRACKETED.exec(raw);
  if (bracketed !== null) {
    const [, inner = "", port] = bracketed;
    if (port !== undefined && !isPort(port)) {
      return undefined;
    }
    return inner.includes(":") ? ipv6Key(inner) : undefined;
  }
  const withPort = IPV4_WITH_PORT.exec(raw);
  if (withPort !== null) {
    const [, address = "", port = ""] = withPort;
    return isPort(port) && ipv4Octets(address) !== undefined ? address : undefined;
  }
  if (raw.includes(":")) {
    return ipv6Key(raw);
  }
  return ipv4Octets(raw) === undefined ? undefined : raw;
}

/** The UTC day of an instant, `YYYY-MM-DD`: the day the playground's limits count in. */
export function utcDayOf(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

/** Whole seconds until the next midnight UTC, at least 1: what a limit's refusal says to wait. */
export function secondsToMidnightUtc(nowMs: number): number {
  const day = new Date(nowMs);
  const midnight = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() + 1);
  return Math.max(1, Math.ceil((midnight - nowMs) / 1000));
}

export function hexOf(bytes: ArrayBuffer | Uint8Array): string {
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The deployment's secret as Web Crypto holds it: an HMAC-SHA-256 key that can only sign. */
export type VisitorSecret = CryptoKey;

/** A pepper shorter than this would be guessed before the addresses it hides. */
export const VISITOR_SECRET_MIN_BYTES = 32;

/**
 * The composition root's one door to the secret (a deployment reads it from a Worker secret; a test
 * or `astro dev` generates its own bytes): imported once, never extractable, used only to sign.
 */
export async function importVisitorSecret(bytes: Uint8Array<ArrayBuffer>): Promise<VisitorSecret> {
  if (bytes.byteLength < VISITOR_SECRET_MIN_BYTES) {
    throw new Error(
      `the playground's visitor secret needs at least ${VISITOR_SECRET_MIN_BYTES} random bytes`,
    );
  }
  return crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}

/** HMAC-SHA-256 in hex under the deployment's secret: the one digest the playground keeps anything by. */
export async function hmacHex(secret: VisitorSecret, text: string): Promise<string> {
  return hexOf(await crypto.subtle.sign("HMAC", secret, new TextEncoder().encode(text)));
}

/**
 * The visitor's key for a day: HMAC-SHA-256 of the canonical address and the UTC day under the
 * deployment's secret. A bare SHA-256 would not hide an IPv4 address: there are 2^32 of them, so a
 * reader of the table could hash every one for the day and read each visitor back in under a second.
 */
export function visitorKey(address: string, day: string, secret: VisitorSecret): Promise<string> {
  return hmacHex(secret, `${address} ${day}`);
}
