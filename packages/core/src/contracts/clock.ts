/**
 * The clock every time-dependent part of core reads: the worker's wake-ups, retry backoff, the
 * heartbeat, the spending window and the batching of notifications. Core never reads the system
 * clock itself; tests pass a `FakeClock` through this parameter.
 */
export type Clock = {
  /** Milliseconds since the Unix epoch. */
  now(): number;
  /**
   * Resolves after `ms` milliseconds have passed on this clock, or as soon as `signal` aborts, its
   * timer cleared then: a cancelled wait holds no timer, so it never keeps a stopping process alive.
   */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  /**
   * Milliseconds on a clock no wall-clock step moves (an NTP correction, an operator's `date`), and
   * which stands still while the host is suspended: the polling lease counts itself held only while
   * both this and `now` say its time has not run out. Only what keeps a polling lease needs it, and
   * the polling engine refuses to open a connector with a lease without it; the composition root's
   * clock and the fake clock have it.
   */
  monotonic?(): number;
};
