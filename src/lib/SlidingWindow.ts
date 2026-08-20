/**
 * A fixed-size, count-based ring buffer of call outcomes (success/failure),
 * with O(1) record() and O(1) failureRate() — a running failure count is
 * maintained incrementally rather than rescanning the buffer on every read,
 * since failureRate() is called on the hot path (every execute()).
 *
 * Count-based rather than time-based on purpose: a time-bucketed window
 * (Hystrix's original design) is more representative under bursty traffic,
 * but it's also nondeterministic to test — the same test can behave
 * differently depending on wall-clock timing between assertions. A
 * count-based window trips on the same inputs every time, which is worth
 * more here than matching production traffic shape exactly. See
 * docs/circuit-breakers.md for the tradeoff written out in full.
 */
export class SlidingWindow {
  private readonly buffer: boolean[];
  private readonly capacity: number;
  private writeIndex = 0;
  private filled = 0;
  private failures = 0;

  constructor(capacity: number) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new RangeError(`SlidingWindow: capacity must be a positive integer, got ${capacity}`);
    }
    this.capacity = capacity;
    this.buffer = new Array<boolean>(capacity);
  }

  record(success: boolean): void {
    if (this.filled === this.capacity) {
      // Overwriting a real, previously-counted entry — back its
      // contribution out of the running failure count first.
      if (this.buffer[this.writeIndex] === false) {
        this.failures--;
      }
    } else {
      this.filled++;
    }
    this.buffer[this.writeIndex] = success;
    if (!success) {
      this.failures++;
    }
    this.writeIndex = (this.writeIndex + 1) % this.capacity;
  }

  get count(): number {
    return this.filled;
  }

  get failureRate(): number {
    return this.filled === 0 ? 0 : this.failures / this.filled;
  }

  reset(): void {
    this.writeIndex = 0;
    this.filled = 0;
    this.failures = 0;
    // Buffer contents are left stale on purpose — `filled` bounds every
    // read, so stale slots beyond it are never observed. Clearing them
    // would just be wasted work on every reset() call.
  }
}
