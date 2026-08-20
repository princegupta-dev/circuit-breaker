/** The three states of the classic circuit-breaker state machine. */
export type CircuitState = 'CLOSED' | 'HALF_OPEN' | 'OPEN';

export interface CircuitBreakerConfig {
  /**
   * Fraction of recent calls (0-1) that must fail before the breaker trips
   * CLOSED -> OPEN. Compared against the sliding window's failure rate, not
   * a raw consecutive-failure count — see docs/circuit-breakers.md for why
   * a raw streak is the wrong signal (it can't distinguish "1 failure in
   * 1000 calls" from "1 failure in 1 call").
   */
  failureRateThreshold: number;
  /**
   * How many calls the sliding window remembers. Also acts as the minimum
   * sample size floor together with volumeThreshold below.
   */
  windowSize: number;
  /**
   * Minimum number of calls that must have landed in the window before the
   * failure rate is even evaluated. Without this, the very first call
   * failing looks like a 100% failure rate and would trip the breaker on a
   * single unlucky request — this is the same "don't trust small samples"
   * problem as any rate-based alerting threshold.
   */
  volumeThreshold: number;
  /** How long the breaker stays OPEN (rejecting immediately) before allowing a HALF_OPEN probe. */
  resetTimeoutMs: number;
  /**
   * How many calls are allowed to probe the dependency concurrently while
   * HALF_OPEN. Default: 1. Anything above this, while a probe is already
   * in flight, is rejected exactly like OPEN — letting an unbounded number
   * of callers pile onto a "maybe recovering" dependency defeats the point
   * of probing cautiously in the first place.
   */
  halfOpenMaxConcurrent?: number;
  /**
   * How many consecutive successful HALF_OPEN probes are required before
   * fully closing the breaker. Default: 1. A single lucky success doesn't
   * always prove real recovery under load; raising this trades a slower
   * recovery for more confidence. Any HALF_OPEN failure immediately
   * reopens and resets this count, regardless of how close it was.
   */
  halfOpenSuccessThreshold?: number;
  /**
   * Optional per-call timeout. A call that doesn't settle within this
   * window counts as a failure and CircuitBreaker.execute() rejects with
   * CallTimeoutError. IMPORTANT: this does not cancel the underlying call
   * — JS promises aren't cancellable — it only stops *waiting* on it. See
   * docs/circuit-breakers.md, "What a promise-based timeout does not do."
   */
  callTimeoutMs?: number;
  /**
   * Classifies which errors should count against the failure rate. Default:
   * every rejection counts. Override this to exclude errors that indicate
   * the *caller* was wrong (e.g. a 400 Bad Request) rather than the
   * *dependency* being unhealthy — tripping the breaker on validation
   * errors would fail-fast on requests that were never going to succeed
   * anyway, for a reason unrelated to the dependency's health.
   */
  isFailure?: (err: unknown) => boolean;
  /** Observability hook — wired to your own logger/metrics. Exceptions thrown here are caught and ignored. */
  onStateChange?: (event: StateChangeEvent) => void;
}

export type StateChangeEvent =
  | { type: 'opened'; from: CircuitState; failureRate: number; sampleSize: number }
  | { type: 'half_open'; from: CircuitState }
  | { type: 'closed'; from: CircuitState }
  | { type: 'probe_rejected'; reason: 'half_open_saturated' };

export interface CircuitBreakerStats {
  state: CircuitState;
  failureRate: number;
  sampleSize: number;
  /** Only meaningful while OPEN — ms remaining before a HALF_OPEN probe is allowed. */
  msUntilProbe: number;
}

/** Thrown by execute() when the breaker is OPEN (or HALF_OPEN and already saturated) and no fallback was supplied. */
export class CircuitOpenError extends Error {
  constructor(public readonly msUntilProbe: number) {
    super(`Circuit is open; rejecting call. Next probe allowed in ${msUntilProbe}ms.`);
    this.name = 'CircuitOpenError';
  }
}

/** Thrown when a call exceeds callTimeoutMs. Counts as a failure against the sliding window. */
export class CallTimeoutError extends Error {
  constructor(public readonly timeoutMs: number) {
    super(`Call did not settle within ${timeoutMs}ms.`);
    this.name = 'CallTimeoutError';
  }
}
