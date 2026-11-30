import type { PollingClient, PollingQuery, PollingRow } from "../dialect/index.ts";

/**
 * A handwritten model of what stands between doctor's pooler probe and the database, so the probe
 * is tested against each kind without a real pooler: what it proves is the probe's logic against
 * these rules of handing out server sessions, never a real PgBouncer's behaviour.
 *
 *  - `direct`: each client connection is a server session of its own, for its whole life;
 *  - `session`: a session pooler (Supavisor or PgBouncer in session mode, Supabase's port 5432): a
 *    client connection takes a server session from the pool when it opens and keeps it until it
 *    closes, which is a direct connection as the client sees it;
 *  - `transaction`: a transaction-mode pooler (PgBouncer `pool_mode = transaction`, Supabase's port
 *    6543): each statement (outside a transaction, as all the probe's are) takes a free server
 *    session and gives it back when it ends. `order` is how a free session is picked:
 *    `newest`, the one given back last (PgBouncer's default, `server_round_robin = 0`), or `oldest`
 *    (`server_round_robin = 1`). `busy` adds another client of the pool, which takes a free session
 *    as soon as a statement gives one back and holds it until the probe's next statement has its
 *    own. `goneOnMove` makes a statement that lands on another server session than the one its
 *    connection first prepared it on fail with SQLSTATE 26000, as a pooler that forwards named
 *    prepared statements unchanged does.
 *
 * Every statement is answered with the server session's number as `pid` (and the first parameter
 * as `run`), the one thing the probe reads. Asking a pool for a session when none is free throws,
 * so a probe that would wait forever on a pool of one fails the test at once instead of hanging it,
 * and so does opening a transaction, which the probe never does.
 */
export type PoolerModel =
  | { readonly kind: "direct" }
  | { readonly kind: "session"; readonly sessions: number }
  | {
      readonly kind: "transaction";
      readonly sessions: number;
      readonly order: "newest" | "oldest";
      readonly busy?: boolean;
      readonly goneOnMove?: boolean;
    };

export type FakePooler = {
  /** Opens a client connection through the model; the options are recorded, not obeyed. */
  connect(url: string, options?: Readonly<Record<string, unknown>>): PollingClient;
  /** The options each `connect` was given, in order. */
  readonly asked: (Readonly<Record<string, unknown>> | undefined)[];
  /** How many client connections were opened, are open now, and were open at most at once. */
  readonly connections: { opened: number; open: number; mostOpen: number };
  /** Each statement as it ran: the client connection (from 1) and the server session (from 101). */
  readonly ran: { readonly client: number; readonly session: number; readonly text: string }[];
};

const FIRST_SESSION = 101;

export function fakePooler(model: PoolerModel): FakePooler {
  const asked: (Readonly<Record<string, unknown>> | undefined)[] = [];
  const connections = { opened: 0, open: 0, mostOpen: 0 };
  const ran: { client: number; session: number; text: string }[] = [];
  const size = model.kind === "direct" ? 0 : model.sessions;
  const free: number[] = Array.from({ length: size }, (_, index) => FIRST_SESSION + index);
  let nextDirect = FIRST_SESSION;
  // The other client of a busy pool, and the session it holds until the probe's next statement.
  let other: number | undefined;

  const take = (): number => {
    const session = free.shift();
    if (session === undefined) {
      throw new Error("the pool has no free server session: this statement would wait forever");
    }
    return session;
  };
  const giveBack = (session: number): void => {
    if (model.kind === "transaction" && model.order === "oldest") {
      free.push(session);
    } else {
      free.unshift(session);
    }
    if (model.kind === "transaction" && model.busy === true && other === undefined) {
      other = take();
    }
  };
  // Once the probe's next statement has its session, the other client gives back its own.
  const otherLetsGo = (): void => {
    if (other !== undefined) {
      const held = other;
      other = undefined;
      if (model.kind === "transaction" && model.order === "oldest") {
        free.push(held);
      } else {
        free.unshift(held);
      }
    }
  };

  return {
    asked,
    connections,
    ran,
    connect(_url, options) {
      asked.push(options);
      connections.opened += 1;
      connections.open += 1;
      connections.mostOpen = Math.max(connections.mostOpen, connections.open);
      const client = connections.opened;
      // A direct connection and a session pooler give the connection its session as it opens.
      const own =
        model.kind === "direct" ? nextDirect++ : model.kind === "session" ? take() : undefined;
      const prepared = new Map<string, number>();
      let closed = false;

      const answer = (session: number, text: string, params: readonly unknown[] = []) => {
        const first = prepared.get(text);
        if (first === undefined) {
          prepared.set(text, session);
        } else if (model.kind === "transaction" && model.goneOnMove === true && first !== session) {
          throw Object.assign(new Error(`prepared statement "s${client}" does not exist`), {
            code: "26000",
          });
        }
        ran.push({ client, session, text });
        const row: PollingRow = { pid: session, run: params[0] };
        return [row];
      };
      const statement: PollingQuery = async (text, params) => {
        if (closed) {
          throw new Error("the client connection is closed");
        }
        if (own !== undefined) {
          return answer(own, text, params);
        }
        const session = take();
        otherLetsGo();
        try {
          return answer(session, text, params);
        } finally {
          giveBack(session);
        }
      };
      return {
        query: statement,
        // The probe opens no transaction: one here is a probe that holds a session it should not.
        transaction: () => Promise.reject(new Error("the pooler probe opens no transaction")),
        close() {
          if (!closed) {
            closed = true;
            connections.open -= 1;
            if (model.kind === "session" && own !== undefined) {
              free.unshift(own);
            }
          }
          return Promise.resolve();
        },
      };
    },
  };
}
