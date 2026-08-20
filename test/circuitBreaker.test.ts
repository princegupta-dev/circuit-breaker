import { CircuitBreaker } from '../src/lib/CircuitBreaker';
import { CallTimeoutError, CircuitOpenError } from '../src/lib/types';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const fail = async (): Promise<never> => {
  throw new Error('boom');
};

describe('CircuitBreaker (unit)', () => {
  const base = { failureRateThreshold: 0.5, windowSize: 10, volumeThreshold: 5, resetTimeoutMs: 100 };

  test('rejects invalid configuration', () => {
    expect(() => new CircuitBreaker({ ...base, failureRateThreshold: 0 })).toThrow(RangeError);
    expect(() => new CircuitBreaker({ ...base, failureRateThreshold: 1.5 })).toThrow(RangeError);
    expect(() => new CircuitBreaker({ ...base, windowSize: 0 })).toThrow(RangeError);
    expect(() => new CircuitBreaker({ ...base, windowSize: 1.5 })).toThrow(RangeError);
    expect(() => new CircuitBreaker({ ...base, volumeThreshold: 0 })).toThrow(RangeError);
    expect(() => new CircuitBreaker({ ...base, volumeThreshold: 20 })).toThrow(RangeError); // exceeds windowSize
    expect(() => new CircuitBreaker({ ...base, resetTimeoutMs: 0 })).toThrow(RangeError);
    expect(() => new CircuitBreaker({ ...base, resetTimeoutMs: NaN })).toThrow(RangeError);
    expect(() => new CircuitBreaker({ ...base, halfOpenMaxConcurrent: 0 })).toThrow(RangeError);
    expect(() => new CircuitBreaker({ ...base, halfOpenSuccessThreshold: 0 })).toThrow(RangeError);
    expect(() => new CircuitBreaker({ ...base, callTimeoutMs: -1 })).toThrow(RangeError);
    expect(() => new CircuitBreaker({ ...base, callTimeoutMs: 0 })).toThrow(RangeError);
  });

  test('CLOSED: a successful call passes through and is recorded', async () => {
    const breaker = new CircuitBreaker(base);
    const result = await breaker.execute(async () => 'ok');
    expect(result).toBe('ok');
    expect(breaker.getState()).toBe('CLOSED');
    expect(breaker.getStats()).toMatchObject({ state: 'CLOSED', sampleSize: 1, failureRate: 0 });
  });

  test('a failing call still rejects with the ORIGINAL error, not a breaker-internal one', async () => {
    const breaker = new CircuitBreaker(base);
    await expect(breaker.execute(fail)).rejects.toThrow('boom');
  });

  test('does not trip below volumeThreshold, even at a 100% failure rate', async () => {
    const breaker = new CircuitBreaker({ ...base, volumeThreshold: 5 });
    for (let i = 0; i < 4; i++) {
      await expect(breaker.execute(fail)).rejects.toThrow('boom');
    }
    expect(breaker.getState()).toBe('CLOSED');
    expect(breaker.getStats().sampleSize).toBe(4);
  });

  test('trips to OPEN once the window\'s aggregate failure rate crosses threshold, even though the TRIGGERING call succeeded', async () => {
    // Regression test: evaluateTrip() was originally only called from the
    // failure path, so a window that crossed the threshold would never
    // trip if the call that pushed it over the line happened to succeed —
    // exactly this fail/ok/fail/ok sequence (50% failure rate at volume 4,
    // last call a success) silently stayed CLOSED until this was fixed to
    // evaluate after every call, not just failures.
    const events: string[] = [];
    const breaker = new CircuitBreaker({ ...base, volumeThreshold: 4, onStateChange: (e) => events.push(e.type) });

    await expect(breaker.execute(fail)).rejects.toThrow();
    await breaker.execute(async () => 'ok');
    await expect(breaker.execute(fail)).rejects.toThrow();
    await breaker.execute(async () => 'ok'); // 2/4 = 50% — meets the 0.5 threshold at volume 4, on a SUCCESS

    expect(breaker.getState()).toBe('OPEN');
    expect(events).toEqual(['opened']);
  });

  test('OPEN: rejects immediately with CircuitOpenError and never invokes fn', async () => {
    const breaker = new CircuitBreaker({ ...base, volumeThreshold: 2 });
    await expect(breaker.execute(fail)).rejects.toThrow();
    await expect(breaker.execute(fail)).rejects.toThrow();
    expect(breaker.getState()).toBe('OPEN');

    let called = false;
    await expect(
      breaker.execute(async () => {
        called = true;
        return 'unreachable';
      }),
    ).rejects.toBeInstanceOf(CircuitOpenError);
    expect(called).toBe(false);
  });

  test('OPEN: a fallback is used instead of throwing, and fn is still never invoked', async () => {
    const breaker = new CircuitBreaker({ ...base, volumeThreshold: 2 });
    await expect(breaker.execute(fail)).rejects.toThrow();
    await expect(breaker.execute(fail)).rejects.toThrow();

    let called = false;
    const result = await breaker.execute(async () => {
      called = true;
      return 'unreachable';
    }, () => 'fallback-value');

    expect(result).toBe('fallback-value');
    expect(called).toBe(false);
  });

  test('a synchronous (non-Promise) fallback return value is accepted', async () => {
    const breaker = new CircuitBreaker({ ...base, volumeThreshold: 2 });
    await expect(breaker.execute(fail)).rejects.toThrow();
    await expect(breaker.execute(fail)).rejects.toThrow();
    const result = await breaker.execute<string | number>(async () => 'unreachable', () => 42);
    expect(result).toBe(42);
  });

  test('HALF_OPEN is observed lazily via getState() once resetTimeoutMs elapses, without a call', async () => {
    const breaker = new CircuitBreaker({ ...base, volumeThreshold: 2, resetTimeoutMs: 40 });
    await expect(breaker.execute(fail)).rejects.toThrow();
    await expect(breaker.execute(fail)).rejects.toThrow();
    expect(breaker.getState()).toBe('OPEN');

    await delay(50);
    expect(breaker.getState()).toBe('HALF_OPEN');
  });

  test('HALF_OPEN: a successful probe closes the breaker and resets the window', async () => {
    const events: string[] = [];
    const breaker = new CircuitBreaker({
      ...base,
      volumeThreshold: 2,
      resetTimeoutMs: 40,
      onStateChange: (e) => events.push(e.type),
    });
    await expect(breaker.execute(fail)).rejects.toThrow();
    await expect(breaker.execute(fail)).rejects.toThrow();
    await delay(50);

    const result = await breaker.execute(async () => 'recovered');
    expect(result).toBe('recovered');
    expect(breaker.getState()).toBe('CLOSED');
    expect(breaker.getStats().sampleSize).toBe(0); // window reset on close, old failures don't carry over
    expect(events).toEqual(['opened', 'half_open', 'closed']);
  });

  test('HALF_OPEN: a failed probe reopens the breaker (does not get stuck HALF_OPEN or fall through to CLOSED)', async () => {
    const breaker = new CircuitBreaker({ ...base, volumeThreshold: 2, resetTimeoutMs: 40 });
    await expect(breaker.execute(fail)).rejects.toThrow();
    await expect(breaker.execute(fail)).rejects.toThrow();
    await delay(50);
    expect(breaker.getState()).toBe('HALF_OPEN');

    await expect(breaker.execute(fail)).rejects.toThrow('boom');
    expect(breaker.getState()).toBe('OPEN');
    expect(breaker.getStats().msUntilProbe).toBeGreaterThan(0); // the reset timer actually restarted
  });

  test('halfOpenSuccessThreshold > 1 requires that many probes before closing; one success alone is not enough', async () => {
    const events: string[] = [];
    const breaker = new CircuitBreaker({
      ...base,
      volumeThreshold: 2,
      resetTimeoutMs: 30,
      halfOpenSuccessThreshold: 2,
      onStateChange: (e) => events.push(e.type),
    });
    await expect(breaker.execute(fail)).rejects.toThrow();
    await expect(breaker.execute(fail)).rejects.toThrow();
    await delay(40);

    await breaker.execute(async () => 'ok-1');
    expect(breaker.getState()).toBe('HALF_OPEN');

    await breaker.execute(async () => 'ok-2');
    expect(breaker.getState()).toBe('CLOSED');
    expect(events.filter((e) => e === 'closed')).toHaveLength(1);
  });

  test('callTimeoutMs: a call that never settles counts as a CallTimeoutError failure', async () => {
    const breaker = new CircuitBreaker({ ...base, volumeThreshold: 1, callTimeoutMs: 30 });
    const neverSettles = (): Promise<string> => new Promise<string>(() => {}); // deliberately never resolves/rejects

    await expect(breaker.execute(neverSettles)).rejects.toBeInstanceOf(CallTimeoutError);
    expect(breaker.getState()).toBe('OPEN');
  });

  test('callTimeoutMs: a call that settles in time is unaffected', async () => {
    const breaker = new CircuitBreaker({ ...base, callTimeoutMs: 200 });
    const result = await breaker.execute(async () => {
      await delay(10);
      return 'fast enough';
    });
    expect(result).toBe('fast enough');
    expect(breaker.getState()).toBe('CLOSED');
  });

  test('isFailure(): errors classified as not real failures are excluded from the window entirely', async () => {
    const breaker = new CircuitBreaker({
      ...base,
      volumeThreshold: 2,
      isFailure: (err) => !(err instanceof Error && err.message === 'validation_error'),
    });

    for (let i = 0; i < 10; i++) {
      await expect(
        breaker.execute(async () => {
          throw new Error('validation_error');
        }),
      ).rejects.toThrow('validation_error');
    }

    expect(breaker.getState()).toBe('CLOSED'); // none of the 10 counted — not a dependency-health signal
    expect(breaker.getStats().sampleSize).toBe(0);
  });

  test('onStateChange callback exceptions are caught and do not prevent the trip', async () => {
    const breaker = new CircuitBreaker({
      ...base,
      volumeThreshold: 2,
      onStateChange: () => {
        throw new Error('logger is broken');
      },
    });
    await expect(breaker.execute(fail)).rejects.toThrow('boom');
    await expect(breaker.execute(fail)).rejects.toThrow('boom');
    expect(breaker.getState()).toBe('OPEN');
  });

  test('getStats().msUntilProbe counts down while OPEN and is 0 once eligible', async () => {
    const breaker = new CircuitBreaker({ ...base, volumeThreshold: 2, resetTimeoutMs: 50 });
    await expect(breaker.execute(fail)).rejects.toThrow();
    await expect(breaker.execute(fail)).rejects.toThrow();

    const early = breaker.getStats().msUntilProbe;
    expect(early).toBeGreaterThan(0);
    expect(early).toBeLessThanOrEqual(50);

    await delay(60);
    expect(breaker.getStats().msUntilProbe).toBe(0);
  });
});
