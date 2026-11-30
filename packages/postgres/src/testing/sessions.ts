import type { SqlClient, SqlQuery } from "../sql/index.ts";

/**
 * A client that answers doctor's pooler probe from a server session of its own. PGlite is one
 * session behind every connection a test opens, which the probe rightly reads as one session
 * answering two connections; a server, directly or through a session pooler, gives each connection
 * its own. A statement reading `pg_backend_pid()` is answered here, never sent: one row, its `pid`
 * the number `session`, its `run` the first parameter. Every other statement is the client's,
 * unchanged, in its transactions too.
 */
export function ownSession(client: SqlClient, session: number): SqlClient {
  const own =
    (query: SqlQuery): SqlQuery =>
    (text, params) =>
      text.includes("pg_backend_pid()")
        ? Promise.resolve([{ pid: session, run: params?.[0] }])
        : query(text, params);
  return {
    ...client,
    query: own(client.query),
    transaction: (work) => client.transaction((query) => work(own(query))),
  };
}

/**
 * Numbers sessions for `ownSession`: each call is the next session, from 1, as a server numbers the
 * connections it accepts.
 */
export function sessionNumbers(): () => number {
  let opened = 0;
  return () => {
    opened += 1;
    return opened;
  };
}
