import { SlidingWindow } from '../src/lib/SlidingWindow';

describe('SlidingWindow', () => {
  test('failureRate is 0 with no recorded calls', () => {
    const w = new SlidingWindow(5);
    expect(w.count).toBe(0);
    expect(w.failureRate).toBe(0);
  });

  test('tracks failure rate correctly while under capacity', () => {
    const w = new SlidingWindow(10);
    w.record(true);
    w.record(false);
    w.record(false);
    w.record(true);
    expect(w.count).toBe(4);
    expect(w.failureRate).toBeCloseTo(0.5, 10);
  });

  test('evicts the oldest entry once at capacity, and its contribution is removed from the rate', () => {
    const w = new SlidingWindow(3);
    w.record(false); // this one will be evicted next
    w.record(true);
    w.record(true);
    expect(w.failureRate).toBeCloseTo(1 / 3, 10);

    w.record(true); // evicts the first `false` — window is now [true, true, true]
    expect(w.count).toBe(3);
    expect(w.failureRate).toBe(0);
  });

  test('evicting a `true` entry does not affect the failure count', () => {
    const w = new SlidingWindow(2);
    w.record(true); // will be evicted
    w.record(false);
    expect(w.failureRate).toBeCloseTo(0.5, 10);

    w.record(false); // evicts the `true` — window is now [false, false]
    expect(w.count).toBe(2);
    expect(w.failureRate).toBe(1);
  });

  test('reset() clears the window back to empty', () => {
    const w = new SlidingWindow(4);
    w.record(false);
    w.record(false);
    w.reset();
    expect(w.count).toBe(0);
    expect(w.failureRate).toBe(0);
  });

  test('a long run of alternating outcomes settles to the correct rate once fully wrapped', () => {
    const w = new SlidingWindow(4);
    // Feed 20 calls: fail, succeed, fail, succeed, ... The window can only
    // ever hold the last 4, which will always be 2 fail / 2 succeed for
    // this alternating pattern once wrapped — a good check that eviction
    // bookkeeping stays correct across many wraps, not just the first one.
    for (let i = 0; i < 20; i++) {
      w.record(i % 2 === 0);
    }
    expect(w.count).toBe(4);
    expect(w.failureRate).toBeCloseTo(0.5, 10);
  });

  test('rejects a non-positive or non-integer capacity', () => {
    expect(() => new SlidingWindow(0)).toThrow(RangeError);
    expect(() => new SlidingWindow(-1)).toThrow(RangeError);
    expect(() => new SlidingWindow(1.5)).toThrow(RangeError);
  });
});
