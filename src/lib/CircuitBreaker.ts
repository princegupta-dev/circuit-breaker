import { SlidingWindow } from './SlidingWindow';
import {
  CallTimeoutError,
  CircuitOpenError,
  type CircuitBreakerConfig,
  type CircuitBreakerStats,
  type CircuitState,
  type StateChangeEvent,
} from './types';

/**
 * A circuit breaker protects a system FROM a dependency that's already
 * failing — the opposite direction of concern from the lock/rate-limiter/
 * idempotency projects earlier in this series, which coordinate access TO
 * a shared resource. There's no external backing store here (no Redis):
 * a breaker's whole job is to reflect *this process's own recent
 * experience* calling a dependency, so its state is deliberately local and
 * in-memory. See docs/circuit-breakers.md, "Why this one has no Redis,"
 * for the reasoning and what changes if you DO need cluster-wide breaker
 * state.
 *
 * State machine: CLOSED (calls flow normally, failures tracked in a
 * sliding window) -> OPEN (fail fast, no calls reach the dependency) ->
 * HALF_OPEN (a small number of probe calls are allowed through to test
 * recovery) -> back to CLOSED on success or OPEN on failure.
 */
export class CircuitBreaker {
  private readonly failureRateThreshold: number;
  private readonly volumeThreshold: number;
  private readonly resetTimeoutMs: number;
  private readonly halfOpenMaxConcurrent: number;
  private readonly halfOpenSuccessThreshold: number;
  private readonly callTimeoutMs: number | undefined;
  private readonly isFailure: (err: unknown) => boolean;
  private readonly onStateChangeHook: (event: StateChangeEvent) => void;
  private readonly window: SlidingWindow;

  private state: CircuitState = 'CLOSED';
  private openedAt = 0;
  private halfOpenInFlight = 0;
  private halfOpenSuccesses = 0;
  /**
   * Incremented on every transition(). A probe captures the current epoch
   * before it starts; when it resolves, it only acts on the breaker (bumps
   * halfOpenSuccesses, or transitions) if the epoch it captured still
   * matches — i.e. nothing else has moved the state machine on since this
   * probe was dispatched. Without this, a straggler probe from an already-
   * resolved HALF_OPEN period (e.g. two concurrent probes, one that
   * quickly fails and reopens the breaker while a slower one is still in
   * flight) could resolve later and incorrectly flip the state again —
   * exactly the "late write from a stale holder" problem this series'
   * distributed-lock project solves with fencing tokens, applied here to
   * probe outcomes instead of resource writes. See
   * docs/circuit-breakers.md for the full writeup and the regression test
   * this fixed.
   */
  private halfOpenEpoch = 0;

  constructor(config: CircuitBreakerConfig) {
    if (!(config.failureRateThreshold > 0 && config.failureRateThreshold <= 1)) {
      throw new RangeError(
        `CircuitBreaker: failureRateThreshold must be in (0, 1], got ${config.failureRateThreshold}`,
      );
    }
    if (!Number.isInteger(config.windowSize) || config.windowSize <= 0) {
      throw new RangeError(`CircuitBreaker: windowSize must be a positive integer, got ${config.windowSize}`);
    }
    if (!Number.isInteger(config.volumeThreshold) || config.volumeThreshold <= 0) {
      throw new RangeError(
        `CircuitBreaker: volumeThreshold must be a positive integer, got ${config.volumeThreshold}`,
      );
    }
    if (config.volumeThreshold > config.windowSize) {
      throw new RangeError(
        `CircuitBreaker: volumeThreshold (${config.volumeThreshold}) cannot exceed windowSize ` +
          `(${config.windowSize}) — the window can never hold enough samples to reach it.`,
      );
    }
    if (!Number.isFinite(config.resetTimeoutMs) || config.resetTimeoutMs <= 0) {
      throw new RangeError(
        `CircuitBreaker: resetTimeoutMs must be a finite number > 0, got ${config.resetTimeoutMs}`,
      );
    }
    const halfOpenMaxConcurrent = config.halfOpenMaxConcurrent ?? 1;
    if (!Number.isInteger(halfOpenMaxConcurrent) || halfOpenMaxConcurrent <= 0) {
      throw new RangeError(
        `CircuitBreaker: halfOpenMaxConcurrent must be a positive integer, got ${halfOpenMaxConcurrent}`,
      );
    }
    const halfOpenSuccessThreshold = config.halfOpenSuccessThreshold ?? 1;
    if (!Number.isInteger(halfOpenSuccessThreshold) || halfOpenSuccessThreshold <= 0) {
      throw new RangeError(
        `CircuitBreaker: halfOpenSuccessThreshold must be a positive integer, got ${halfOpenSuccessThreshold}`,
      );
    }
    if (
      config.callTimeoutMs !== undefined &&
      (!Number.isFinite(config.callTimeoutMs) || config.callTimeoutMs <= 0)
    ) {
      throw new RangeError(
        `CircuitBreaker: callTimeoutMs must be a finite number > 0 if provided, got ${config.callTimeoutMs}`,
      );
    }

    this.failureRateThreshold = config.failureRateThreshold;
    this.volumeThreshold = config.volumeThreshold;
    this.resetTimeoutMs = config.resetTimeoutMs;
    this.halfOpenMaxConcurrent = halfOpenMaxConcurrent;
    this.halfOpenSuccessThreshold = halfOpenSuccessThreshold;
    this.callTimeoutMs = config.callTimeoutMs;
    this.isFailure = config.isFailure ?? ((): boolean => true);
    this.onStateChangeHook = config.onStateChange ?? ((): void => {});
    this.window = new SlidingWindow(config.windowSize);
  }

  /**
   * Runs `fn` through the breaker. If the breaker is OPEN (or HALF_OPEN and
   * already saturated with probes), `fn` is never called at all — either
   * `fallback` is invoked/returned, or CircuitOpenError is thrown.
   */
  async execute<T>(fn: () => Promise<T>, fallback?: () => Promise<T> | T): Promise<T> {
    // The OPEN -> HALF_OPEN transition is evaluated lazily, right here on
    // the next call to arrive after resetTimeoutMs has elapsed — not via a
    // setTimeout scheduled at trip time. That's deliberate: a scheduled
    // timer is one more thing to leak or clean up if the breaker (or the
    // process) is torn down while OPEN, for a transition nothing needs
    // until a caller actually shows up to use it anyway.
    if (this.state === 'OPEN' && Date.now() - this.openedAt >= this.resetTimeoutMs) {
      this.transition('HALF_OPEN');
    }

    if (this.state === 'OPEN') {
      return this.rejectOpen(fallback);
    }

    if (this.state === 'HALF_OPEN') {
      if (this.halfOpenInFlight >= this.halfOpenMaxConcurrent) {
        // Deliberately NOT queued: letting callers pile up waiting for a
        // dependency that might still be down defeats the point of
        // probing cautiously. They get the same fail-fast treatment as OPEN.
        this.safeOnStateChange({ type: 'probe_rejected', reason: 'half_open_saturated' });
        return this.rejectOpen(fallback);
      }
      const epoch = this.halfOpenEpoch; // captured before dispatch — see the field's doc comment
      this.halfOpenInFlight++; // synchronous — no await before this, so no race with another concurrent call
      try {
        return await this.runProbe(fn, epoch);
      } finally {
        this.halfOpenInFlight--; // balanced 1:1 with the increment above — transition() no longer touches this counter
      }
    }

    return this.runClosed(fn);
  }

  getState(): CircuitState {
    // A pure read — reflects the lazy OPEN -> HALF_OPEN transition if
    // resetTimeoutMs has elapsed, WITHOUT mutating internal state or firing
    // onStateChange (a read should never have a side effect). The actual,
    // event-emitting transition happens inside execute() on the next real
    // call. Callers polling getState() for a dashboard may briefly see
    // HALF_OPEN slightly before the 'half_open' event fires — documented
    // in docs/circuit-breakers.md, not a bug.
    if (this.state === 'OPEN' && Date.now() - this.openedAt >= this.resetTimeoutMs) {
      return 'HALF_OPEN';
    }
    return this.state;
  }

  getStats(): CircuitBreakerStats {
    return {
      state: this.getState(),
      failureRate: this.window.failureRate,
      sampleSize: this.window.count,
      msUntilProbe: this.state === 'OPEN' ? Math.max(0, this.resetTimeoutMs - (Date.now() - this.openedAt)) : 0,
    };
  }

  private async runClosed<T>(fn: () => Promise<T>): Promise<T> {
    try {
      const result = await this.runWithTimeout(fn);
      // A straggler call that started before a trip (caused by other
      // concurrent calls) can finish after the state has already moved to
      // OPEN/HALF_OPEN. Recording into `window` here regardless of current
      // state is safe: the window is only ever READ while state is CLOSED
      // (evaluateTrip below), and it's unconditionally reset() on every
      // transition back to CLOSED — so a stray record from an old CLOSED
      // period can never leak into a later evaluation.
      this.window.record(true);
      // A success can still leave the WINDOW's aggregate failure rate at
      // or above threshold (e.g. the window is [fail, ok, fail, ok] — 50%
      // failure rate — and this call is the last `ok`). The trip decision
      // is about the recent aggregate, not about whichever single call
      // happens to trigger the check, so this has to run after every call,
      // not only after failures — see the regression test in
      // circuitBreaker.test.ts for the exact scenario this was missing.
      this.evaluateTrip();
      return result;
    } catch (err) {
      if (this.isFailure(err)) {
        this.window.record(false);
        this.evaluateTrip();
      }
      // Errors isFailure() classifies as not a real failure (e.g. a caller
      // validation error) are deliberately excluded from the window
      // entirely — not counted as success OR failure — since they say
      // nothing about the dependency's health either way.
      throw err;
    }
  }

  private async runProbe<T>(fn: () => Promise<T>, epoch: number): Promise<T> {
    try {
      const result = await this.runWithTimeout(fn);
      // Only act on the breaker if nothing has moved the state machine on
      // since this probe was dispatched (see halfOpenEpoch's doc comment).
      // The CALLER still gets the real, honest result either way — the
      // call itself genuinely succeeded — but a stale probe must not be
      // allowed to close a breaker that a faster, failing probe from the
      // same HALF_OPEN period already reopened.
      if (this.halfOpenEpoch === epoch) {
        this.halfOpenSuccesses++;
        if (this.halfOpenSuccesses >= this.halfOpenSuccessThreshold) {
          this.transition('CLOSED');
        }
      }
      return result;
    } catch (err) {
      // Unlike runClosed, a probe failure reopens the circuit even if
      // isFailure() would otherwise exclude it — a probe's entire purpose
      // is "is the dependency healthy?", and an ambiguous answer during a
      // probe is treated as "not yet," not "doesn't count." (A genuinely
      // excluded error, e.g. isFailure() returning false, still does NOT
      // reopen — see the branch below.)
      if (this.halfOpenEpoch === epoch && this.isFailure(err)) {
        this.transition('OPEN');
      }
      throw err;
    }
  }

  private async rejectOpen<T>(fallback?: () => Promise<T> | T): Promise<T> {
    if (fallback) {
      return await fallback();
    }
    const msUntilProbe = Math.max(0, this.resetTimeoutMs - (Date.now() - this.openedAt));
    throw new CircuitOpenError(msUntilProbe);
  }

  private async runWithTimeout<T>(fn: () => Promise<T>): Promise<T> {
    if (!this.callTimeoutMs) {
      return fn();
    }
    const timeoutMs = this.callTimeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        fn(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new CallTimeoutError(timeoutMs)), timeoutMs);
          timer.unref(); // a pending timeout race must never keep the process alive on its own
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    // NOTE: this only stops WAITING on `fn()` — it does not cancel it.
    // JS promises have no cancellation primitive, so a call that "times
    // out" here may still be running to completion in the background,
    // consuming whatever resources it was going to consume anyway. See
    // docs/circuit-breakers.md, "What a promise-based timeout does not do."
  }

  private evaluateTrip(): void {
    if (
      this.state === 'CLOSED' &&
      this.window.count >= this.volumeThreshold &&
      this.window.failureRate >= this.failureRateThreshold
    ) {
      this.transition('OPEN');
    }
  }

  private transition(to: CircuitState): void {
    const from = this.state;
    this.state = to;
    this.halfOpenEpoch++; // invalidate any probe still in flight from a prior period — see the field's doc comment
    this.halfOpenSuccesses = 0;

    if (to === 'OPEN') {
      this.openedAt = Date.now();
      this.safeOnStateChange({
        type: 'opened',
        from,
        failureRate: this.window.failureRate,
        sampleSize: this.window.count,
      });
    } else if (to === 'HALF_OPEN') {
      this.safeOnStateChange({ type: 'half_open', from });
    } else {
      this.window.reset(); // start the next CLOSED period with a clean slate
      this.safeOnStateChange({ type: 'closed', from });
    }
  }

  private safeOnStateChange(event: StateChangeEvent): void {
    try {
      this.onStateChangeHook(event);
    } catch (callbackErr) {
      console.error('CircuitBreaker: onStateChange callback threw; ignoring:', callbackErr);
    }
  }
}
