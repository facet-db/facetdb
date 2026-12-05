import type { PollingLeases } from "../connector/index.ts";

/**
 * The store's polling leases in memory, for the lease's tests: the store's statement played by
 * hand, against `now`, which stands for the store's own clock (a test's fake clock, or another
 * clock to stand for a store whose time differs from the workers'). A lease is taken when it is
 * free, ended (its end not after `now`) or already the taker's, as the store's one `insert … on
 * conflict … where` decides it; a release deletes only its holder's row. Every take and release is
 * counted; a test can fail the next.
 */
export type MemoryLeases = PollingLeases & {
  /** The lease rows by run key: the holder, its worker, and the end in `now`'s milliseconds. */
  readonly rows: Map<
    string,
    { readonly holder: string; readonly worker: string; readonly until: number }
  >;
  readonly counts: { takes: number; releases: number };
  /** Makes the next take or release fail with `error`, as a store out of reach would. */
  failNext(call: "take" | "release", error: Error): void;
};

export function memoryLeases(now: () => number): MemoryLeases {
  const rows: MemoryLeases["rows"] = new Map();
  const counts = { takes: 0, releases: 0 };
  const failures = new Map<"take" | "release", Error>();
  const failed = (call: "take" | "release"): Error | undefined => {
    const error = failures.get(call);
    failures.delete(call);
    return error;
  };
  return {
    rows,
    counts,
    take(run, holder, worker, ms) {
      counts.takes += 1;
      const error = failed("take");
      if (error !== undefined) {
        return Promise.reject(error);
      }
      const row = rows.get(run);
      if (row === undefined || row.holder === holder || row.until <= now()) {
        rows.set(run, { holder, worker, until: now() + ms });
        return Promise.resolve({ held: true });
      }
      return Promise.resolve({
        held: false,
        by: { worker: row.worker, until: new Date(row.until).toISOString() },
      });
    },
    release(run, holder) {
      counts.releases += 1;
      const error = failed("release");
      if (error !== undefined) {
        return Promise.reject(error);
      }
      if (rows.get(run)?.holder === holder) {
        rows.delete(run);
      }
      return Promise.resolve();
    },
    failNext(call, error) {
      failures.set(call, error);
    },
  };
}
