import type { PollingClient, PollingQuery, PoolerRule } from "../dialect/index.ts";

/**
 * Doctor's one probe for a transaction-mode pooler, for every caller: the Postgres engine's pooler
 * check, the store door's, and the polling engine's for each dialect with a pooler rule (Postgres,
 * CockroachDB). It leaves nothing on the server: it only reads which server session answers each
 * statement (`rule.probe`, the column `pid`) and compares, with no session setting, no temporary
 * object, no lock and no transaction of its own.
 *
 * Why two connections: a transaction-mode pooler lends a server session to a client connection for
 * one transaction only. One connection alone cannot tell it from a direct one, since an idle pool
 * hands it back the session it just gave back (a one-connection probe passed there). Two can: a
 * direct connection and a session pooler give each open client connection a server session of its
 * own for its whole life, so two connections open at once never share one, and neither ever moves.
 * The probe holds both open and fails at the first sharing or move it sees:
 *
 *  1. A runs the probe once and stays open and idle, outside a transaction;
 *  2. B runs it: A's session answering B is a pooler sharing sessions between clients;
 *  3. B runs it twice more: A's session answering, or another than B's
 *     first, is the same.
 *
 * On a direct connection or a session pooler every answer is A's session or B's, the two differ,
 * and each stays, by how those hand out sessions: nothing here can fail them. A transaction-mode
 * pooler fails on a pool of one session, and on an idle pool of any size handed out newest first
 * (PgBouncer's default, `server_round_robin = 0`: B gets the session A just gave back) or oldest
 * first (`server_round_robin = 1`: B's runs walk the pool, through A's session or another). On a
 * busy pool, where other clients take and give back sessions between these statements, it fails
 * when one of the statements lands on a shared or another session, as they do unless the pool
 * happens to hand each connection the same session every time; no probe of two connections can
 * force that while other clients hold the rest of the pool.
 *
 * A prepared statement gone on a later run (`rule.goneState`) is a pooler too. Both connections
 * are closed whatever happens.
 */
export async function probePooler(
  rule: PoolerRule,
  open: () => Pick<PollingClient, "query" | "close">,
  url: string,
): Promise<string | undefined> {
  const known = rule.known(url);
  if (known !== undefined) {
    return known;
  }
  const first = open();
  try {
    const second = open();
    try {
      return await sessionsOf(rule, first.query, second.query);
    } finally {
      await second.close();
    }
  } catch (error) {
    if (sqlState(error) === rule.goneState) {
      return `a prepared statement was gone on its second run (SQLSTATE ${rule.goneState}, prepared statement does not exist)`;
    }
    throw error;
  } finally {
    await first.close();
  }
}

/** What the probe says when one server session answered both connections. */
export const SHARED_SESSION = "two connections open at once were answered by one server session";

/** What the probe says when one connection's statements ran in two server sessions. */
export const MOVED_SESSION = "one prepared statement ran in two server sessions on one connection";

async function sessionsOf(
  rule: PoolerRule,
  a: PollingQuery,
  b: PollingQuery,
): Promise<string | undefined> {
  const sessionOf = async (query: PollingQuery, run: number): Promise<string> => {
    const pid = (await query(rule.probe, [run]))[0]?.["pid"];
    // The database's answer, a boundary: a probe that names no session tells nothing either way.
    if (pid === undefined || pid === null) {
      throw new Error("the pooler probe's statement answered no server session");
    }
    return String(pid);
  };
  const ownA = await sessionOf(a, 1);
  const ownB = await sessionOf(b, 2);
  if (ownB === ownA) {
    return SHARED_SESSION;
  }
  for (const run of [3, 4]) {
    const answer = await sessionOf(b, run);
    if (answer === ownA) {
      return SHARED_SESSION;
    }
    if (answer !== ownB) {
      return MOVED_SESSION;
    }
  }
  return undefined;
}

/** The server's error code, read off the driver's error (a boundary). */
function sqlState(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }
  return typeof error.code === "string" ? error.code : undefined;
}
