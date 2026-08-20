/* eslint-disable no-console */
/**
 * Real measurement of CircuitBreaker.execute()'s own bookkeeping overhead —
 * isolated from any real dependency's latency by wrapping a trivial no-op
 * async function. Three cases: a direct call (baseline), CLOSED-state
 * execute() (sliding-window bookkeeping only), and CLOSED-state execute()
 * with callTimeoutMs set (adds a Promise.race + setTimeout/clearTimeout per
 * call). This measures what the library itself costs to sit in front of a
 * call — not what any particular protected dependency costs.
 *
 * Run: npx ts-node bench/breakerOverhead.ts
 */
import { CircuitBreaker } from '../src/lib/CircuitBreaker';

const ITERATIONS = 200_000;

async function timeIt(label: string, fn: () => Promise<void>, iterations: number): Promise<void> {
  const start = Date.now();
  for (let i = 0; i < iterations; i++) {
    await fn();
  }
  const elapsedMs = Date.now() - start;
  const opsPerSec = (iterations / elapsedMs) * 1000;
  console.log(
    `${label.padEnd(52)} ${opsPerSec.toFixed(0).padStart(9)} ops/sec  (${((elapsedMs / iterations) * 1000).toFixed(3)} µs/op)`,
  );
}

async function main(): Promise<void> {
  console.log(`Benchmarking CircuitBreaker overhead, ${ITERATIONS.toLocaleString()} iterations per case\n`);

  const noop = async (): Promise<number> => 1;

  await timeIt('baseline: direct call, no breaker', async () => {
    await noop();
  }, ITERATIONS);

  const breakerNoTimeout = new CircuitBreaker({
    failureRateThreshold: 0.5,
    windowSize: 100,
    volumeThreshold: 100, // == windowSize; every call in this bench succeeds so failureRate stays 0 and it never trips
    resetTimeoutMs: 10_000,
  });
  await timeIt('CLOSED, no callTimeoutMs', async () => {
    await breakerNoTimeout.execute(noop);
  }, ITERATIONS);

  const breakerWithTimeout = new CircuitBreaker({
    failureRateThreshold: 0.5,
    windowSize: 100,
    volumeThreshold: 100,
    resetTimeoutMs: 10_000,
    callTimeoutMs: 5_000, // generous — never actually fires, measures the Promise.race scaffolding cost alone
  });
  await timeIt('CLOSED, with callTimeoutMs set (Promise.race overhead)', async () => {
    await breakerWithTimeout.execute(noop);
  }, ITERATIONS);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
