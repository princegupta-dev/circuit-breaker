import { CircuitBreaker } from '../src/lib/CircuitBreaker';
import { CircuitOpenError } from '../src/lib/types';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * These tests lean on a real property of Node's single-threaded event
 * loop: firing N execute() calls in a tight synchronous loop (no await
 * between them) makes their state-machine bookkeeping fully deterministic,
 * not just "probably fine under load." Each call's synchronous prefix
 * (state checks, halfOpenInFlight++, etc.) runs to completion before the
 * next call in the loop starts, because nothing yields control until an
 * actual `await` is reached — so these tests assert exact counts, not
 * "roughly N ± contention," which a database- or Redis-backed structure
 * in this series couldn't promise nearly as cheaply.
 */
describe('CircuitBreaker (concurrency)', () => {
  test('a concurrent burst of failures all still get their real outcome, even ones that complete after the breaker has already tripped mid-batch', async () => {
    const breaker = new CircuitBreaker({
      failureRateThreshold: 0.5,
      windowSize: 20,
      volumeThreshold: 3,
      resetTimeoutMs: 1000,
    });

    const fail = async (): Promise<never> => {
      throw new Error('boom');
    };

    const results = await Promise.allSettled(Array.from({ length: 10 }, () => breaker.execute(fail)));

    // Every one of the 10 calls had already started (and called fn) before
    // any of them could observe the trip — none of them get silently
    // swallowed or replaced with a CircuitOpenError just because the
    // breaker opened partway through this batch.
    expect(results.every((r) => r.status === 'rejected')).toBe(true);
    for (const r of results) {
      if (r.status === 'rejected') {
        expect(r.reason).toBeInstanceOf(Error);
        expect((r.reason as Error).message).toBe('boom');
      }
    }

    expect(breaker.getState()).toBe('OPEN');
  });

  test('once OPEN, a concurrent burst of new calls is rejected immediately and fn is never invoked for any of them', async () => {
    const breaker = new CircuitBreaker({
      failureRateThreshold: 0.5,
      windowSize: 20,
      volumeThreshold: 2,
      resetTimeoutMs: 1000,
    });

    const fail = async (): Promise<never> => {
      throw new Error('boom');
    };
    await expect(breaker.execute(fail)).rejects.toThrow();
    await expect(breaker.execute(fail)).rejects.toThrow();
    expect(breaker.getState()).toBe('OPEN');

    let invocations = 0;
    const shouldNeverRun = async (): Promise<string> => {
      invocations++;
      return 'unreachable';
    };

    const results = await Promise.allSettled(Array.from({ length: 8 }, () => breaker.execute(shouldNeverRun)));

    expect(invocations).toBe(0);
    expect(results.every((r) => r.status === 'rejected')).toBe(true);
    for (const r of results) {
      if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(CircuitOpenError);
    }
  });

  test('HALF_OPEN: exactly halfOpenMaxConcurrent probes run when a burst arrives simultaneously; the rest fall back without ever calling fn', async () => {
    const breaker = new CircuitBreaker({
      failureRateThreshold: 0.5,
      windowSize: 20,
      volumeThreshold: 2,
      resetTimeoutMs: 40,
      halfOpenMaxConcurrent: 1,
    });

    const fail = async (): Promise<never> => {
      throw new Error('boom');
    };
    await expect(breaker.execute(fail)).rejects.toThrow();
    await expect(breaker.execute(fail)).rejects.toThrow();
    await delay(50);
    expect(breaker.getState()).toBe('HALF_OPEN');

    let probeInvocations = 0;
    const slowSuccess = async (): Promise<string> => {
      probeInvocations++;
      await delay(30);
      return 'recovered';
    };

    // 5 callers arrive "simultaneously" (a synchronous loop, no await
    // between them) right as the breaker becomes probe-eligible.
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => breaker.execute(slowSuccess, () => 'deferred')),
    );

    expect(probeInvocations).toBe(1); // only ONE of the 5 was actually let through as a probe
    const fulfilled = results.filter((r) => r.status === 'fulfilled') as PromiseFulfilledResult<string>[];
    expect(fulfilled).toHaveLength(5); // the other 4 got the fallback value instead of an error
    expect(fulfilled.filter((r) => r.value === 'recovered')).toHaveLength(1);
    expect(fulfilled.filter((r) => r.value === 'deferred')).toHaveLength(4);

    // The one real probe succeeded, so the breaker should end up CLOSED.
    expect(breaker.getState()).toBe('CLOSED');
  });

  test('a stale, still-in-flight probe cannot override a faster probe\'s outcome from the same HALF_OPEN period', async () => {
    // Regression test for a real self-review bug: with halfOpenMaxConcurrent
    // > 1, two probes can be in flight at once. If a FAST probe fails and
    // reopens the breaker while a SLOW probe from the same HALF_OPEN period
    // is still running, the slow probe resolving successfully afterward
    // must NOT be allowed to flip the breaker back to CLOSED — that would
    // mean a probe that already knows nothing (it started before the
    // breaker learned the dependency was still down) gets the final say.
    const events: string[] = [];
    const breaker = new CircuitBreaker({
      failureRateThreshold: 0.5,
      windowSize: 20,
      volumeThreshold: 2,
      resetTimeoutMs: 200,
      halfOpenMaxConcurrent: 2,
      onStateChange: (e) => events.push(e.type),
    });

    const fail = async (): Promise<never> => {
      throw new Error('boom');
    };
    await expect(breaker.execute(fail)).rejects.toThrow();
    await expect(breaker.execute(fail)).rejects.toThrow();
    await delay(210);
    expect(breaker.getState()).toBe('HALF_OPEN');

    const fastFailingProbe = async (): Promise<string> => {
      await delay(5);
      throw new Error('dependency is still down');
    };
    const slowSucceedingProbe = async (): Promise<string> => {
      await delay(30); // resolves well after the fast probe has already reopened the breaker, but comfortably inside resetTimeoutMs
      return 'looked fine from here, but too late';
    };

    const [fastResult, slowResult] = await Promise.allSettled([
      breaker.execute(fastFailingProbe),
      breaker.execute(slowSucceedingProbe),
    ]);

    expect(fastResult.status).toBe('rejected');
    expect(slowResult.status).toBe('fulfilled'); // the call itself genuinely succeeded — the CALLER still gets that

    // The breaker must reflect the fast probe's (more current) verdict,
    // not get dragged back to CLOSED by the slow probe finishing later.
    expect(breaker.getState()).toBe('OPEN');
    expect(events).toEqual(['opened', 'half_open', 'opened']); // never a spurious 'closed' from the stale probe
  });

  test('two independent breakers protecting two different dependencies do not affect each other', async () => {
    const breakerA = new CircuitBreaker({ failureRateThreshold: 0.5, windowSize: 10, volumeThreshold: 2, resetTimeoutMs: 1000 });
    const breakerB = new CircuitBreaker({ failureRateThreshold: 0.5, windowSize: 10, volumeThreshold: 2, resetTimeoutMs: 1000 });

    const fail = async (): Promise<never> => {
      throw new Error('boom');
    };
    await expect(breakerA.execute(fail)).rejects.toThrow();
    await expect(breakerA.execute(fail)).rejects.toThrow();

    expect(breakerA.getState()).toBe('OPEN');
    expect(breakerB.getState()).toBe('CLOSED'); // untouched — proves no shared/static state between instances

    const result = await breakerB.execute(async () => 'still healthy');
    expect(result).toBe('still healthy');
  });
});
