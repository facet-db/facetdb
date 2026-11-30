/**
 * The one exponential backoff curve FacetDB waits on (it lives here and not in `@facetdb/model`, so
 * a connector waits on the same arithmetic as the model's retry policy): the wait after failed
 * attempt `attempt` grows from `baseMs` by `factor`, stops growing at `maxMs`, and random jitter
 * takes at most the share `jitter` off it. What is retried, how often, and for how long is each
 * caller's own; only the curve is shared.
 */
export type BackoffCurve = {
  readonly baseMs: number;
  readonly factor: number;
  readonly maxMs: number;
  /** 0 to 1: the largest share of a delay that random jitter removes. */
  readonly jitter: number;
};

/**
 * The wait after failed attempt number `attempt` (0 for the first): in
 * `[delay * (1 - jitter), delay]`, where `delay = min(maxMs, baseMs * factor ** attempt)`, and a
 * whole number of milliseconds. `random` is a number in [0, 1), as `Math.random`, injected so tests
 * are exact.
 */
export function backoffDelayMs(curve: BackoffCurve, attempt: number, random: () => number): number {
  const grown = Math.min(curve.maxMs, curve.baseMs * curve.factor ** attempt);
  return Math.round(grown * (1 - curve.jitter * random()));
}
