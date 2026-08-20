# circuit-breaker

A circuit breaker with a sliding failure-rate window, half-open probing with
configurable concurrency and success-streak requirements, and optional
per-call timeouts — protecting a caller from a dependency that's already
failing, rather than coordinating access to a shared one.

Fourth in this series, after
[`distributed-rate-limiter`](../distributed-rate-limiter),
[`idempotency-key-service`](../idempotency-key-service), and
[`distributed-lock`](../distributed-lock). Those three all coordinate
*access to* a resource — who gets to act, and in what order. This one
faces the other direction: it protects *this process* from a dependency
that's already unhealthy, so a struggling downstream service doesn't take
the caller down with it too.

## Why this one has no Redis

Every prior project in this series is Redis-backed, because coordination
only means something if every caller sees the same state. A circuit
breaker is different: its whole job is to reflect *this process's own
recent experience* calling a dependency. Sharing that state across
processes doesn't make the breaker more correct — if anything it can make
it worse (see [`docs/circuit-breakers.md`](docs/circuit-breakers.md) for
where a shared breaker's failure domain gets bigger, not smaller). So this
one is deliberately local, in-memory, and has zero runtime dependencies —
which also means its test suite needs no backing service at all, unlike
the previous three.

## The point this project is actually making

A lot of "circuit breaker" implementations trip on a raw consecutive-
failure count (`if (failures >= 5) open()`), which can't tell "5 failures
out of 5 calls" apart from "5 failures out of 5,000." This one evaluates a
**failure rate over a sliding window**, gated by a minimum sample size
(`volumeThreshold`) so a couple of unlucky calls early in a quiet period
can't trip it on a statistically meaningless sample — the same "don't
trust small samples" problem every rate-based alert has to solve.

The other detail most tutorial implementations skip: **who gets to test
recovery, and how many of them.** Naively reopening every caller the
instant `resetTimeoutMs` elapses just re-creates the original outage the
moment it happens — if the dependency is still down, you've thundered a
full concurrent burst at it again. `HALF_OPEN` here caps the number of
concurrent probes (`halfOpenMaxConcurrent`, default 1) and can require
more than one consecutive success (`halfOpenSuccessThreshold`) before
fully trusting the dependency again — the rest of the callers get the
fallback, not a queue, while probing is in progress.

## Architecture

```
CLOSED ──(failure rate ≥ threshold, volume met)──▶ OPEN
  ▲                                                  │
  │                                          resetTimeoutMs elapses
  │                                          (checked lazily, no timer)
  │                                                  ▼
  └──(N consecutive probe successes)──────────── HALF_OPEN
                                                       │
                                          probe fails ─┘ (back to OPEN)

execute(fn, fallback?)
  CLOSED    → run fn, record outcome in the sliding window, evaluate trip
  OPEN      → never call fn; fallback() if given, else throw CircuitOpenError
  HALF_OPEN → let up to halfOpenMaxConcurrent probes run fn; the rest get
              the same fallback/throw treatment as OPEN, without queuing
```

`SlidingWindow` is a fixed-size ring buffer with an incrementally
maintained failure count — O(1) per call, not a rescan of the buffer on
every read (`failureRate` is on the hot path: it's read on every
`execute()` call while CLOSED).

## API

```ts
import { CircuitBreaker, CircuitOpenError, CallTimeoutError } from 'circuit-breaker';

const breaker = new CircuitBreaker({
  failureRateThreshold: 0.5, // trip once ≥50% of the window's calls fail
  windowSize: 20,            // remember the last 20 calls
  volumeThreshold: 5,        // don't evaluate the rate until ≥5 calls have landed
  resetTimeoutMs: 5_000,     // stay OPEN for 5s before allowing a probe
  callTimeoutMs: 1_000,      // a call that hangs past 1s counts as a failure
  onStateChange: (event) => metrics.record(event),
});

// fallback runs instead of fn whenever the circuit won't let fn through —
// omit it to get a thrown CircuitOpenError instead.
const result = await breaker.execute(
  () => paymentGateway.charge(orderId, amountCents),
  () => ({ deferred: true, orderId, amountCents }),
);

breaker.getState();  // 'CLOSED' | 'OPEN' | 'HALF_OPEN'
breaker.getStats();  // { state, failureRate, sampleSize, msUntilProbe }
```

`isFailure(err)` lets you exclude errors that say nothing about the
dependency's health (a 400 from bad caller input, say) from the failure
rate entirely — see the doc comment on `CircuitBreakerConfig.isFailure` in
`src/lib/types.ts` for why that's different from counting it as a success.

## Testing

33 tests, entirely against real in-memory logic — no backing service
required, which is itself a consequence of the "why this one has no Redis"
design decision above:

- **Unit** (`test/circuitBreaker.test.ts`) — configuration validation,
  CLOSED/OPEN/HALF_OPEN transitions, the volume-threshold floor, fallback
  behavior (including a non-Promise return value), `callTimeoutMs`,
  `isFailure` exclusion, `halfOpenSuccessThreshold` > 1, `onStateChange`
  callback isolation, and a **regression test** for a real bug this
  session's self-review caught (see "Known limitations" below and
  `docs/circuit-breakers.md`).
- **Concurrency** (`test/circuitBreaker.concurrency.test.ts`) — a burst of
  concurrent failures all get their genuine outcome even after the breaker
  trips mid-batch; a burst arriving while already OPEN is rejected without
  ever invoking `fn`; a burst arriving exactly at the HALF_OPEN transition
  admits exactly `halfOpenMaxConcurrent` real probes and falls back the
  rest; a **second regression test** proving a slow, stale probe from an
  already-resolved HALF_OPEN period can't override a faster probe's
  verdict (the fencing-token idea from `distributed-lock`, applied to probe
  outcomes — see below); two independent breaker instances don't share
  state.
- **`SlidingWindow`** (`test/slidingWindow.test.ts`) — ring-buffer eviction
  correctness across many wraps, not just the first one.
- **`FlakyPaymentGateway`** (`test/flakyPaymentGateway.test.ts`) — the
  demo's simulated dependency, at its failure-rate boundaries.

```
npm test
```

## Benchmark

Measured (not estimated) `execute()` overhead in isolation from any real
dependency latency — wrapping a trivial no-op async function, 200,000
iterations per case:

| Case | Throughput (ops/sec) | Latency |
|---|---|---|
| Direct call (no breaker) | 5,000,000 | 0.200 µs/op |
| `execute()`, CLOSED, no `callTimeoutMs` | 2,597,403 | 0.385 µs/op |
| `execute()`, CLOSED, with `callTimeoutMs` set | 1,075,269 | 0.930 µs/op |

Reproduce with `npm run bench`.

**Reading this:** the sliding-window bookkeeping alone costs about 0.19µs
per call — negligible next to any real network-bound dependency, which is
the point: a breaker should be unmeasurable overhead against what it's
protecting. Adding `callTimeoutMs` roughly doubles the cost again, because
every call now pays for a `Promise.race` plus a `setTimeout`/`clearTimeout`
pair even when the timeout never fires — a real, worth-knowing cost of
per-call timeouts, not a free safety net.

## Running the demo API

```
docker compose up --build
curl -s -X POST http://localhost:3000/api/charges \
  -H 'Content-Type: application/json' \
  -d '{"orderId": "order-1", "amountCents": 500}'

# Force the downstream dependency to fail, watch the breaker trip and recover:
curl -s -X POST http://localhost:3000/api/chaos -H 'Content-Type: application/json' -d '{"failureRate": 1}'
curl -s http://localhost:3000/api/circuit-status
curl -s -X POST http://localhost:3000/api/chaos -H 'Content-Type: application/json' -d '{"failureRate": 0}'
# ... wait past resetTimeoutMs (5s) ...
curl -s http://localhost:3000/api/circuit-status   # HALF_OPEN
curl -s -X POST http://localhost:3000/api/charges -H 'Content-Type: application/json' -d '{"orderId":"recover","amountCents":100}'
curl -s http://localhost:3000/api/circuit-status   # CLOSED again
```

This exact sequence was run against the real built artifact before
delivery (not just asserted in unit tests) — 5 real forced failures
tripped the breaker at `volumeThreshold`, the 6th call got the fallback
response, and after clearing the failure rate and waiting past
`resetTimeoutMs`, a single probe closed the breaker and reset the window.

## Known limitations (stated plainly, not glossed over)

- **Self-review caught a real bug in the trip logic before this shipped.**
  `evaluateTrip()` was originally only invoked from the failure path, so a
  window whose *aggregate* failure rate had already crossed the threshold
  would never trip if the call that pushed it over the line happened to
  succeed (e.g. `fail, ok, fail, ok` — 50% failure rate at volume 4 — the
  breaker silently stayed CLOSED). Fixed to evaluate after every call,
  success or failure — see the regression test and
  `docs/circuit-breakers.md` for the full writeup.
- **Self-review caught a second, more serious bug: stale probes could
  override a fresher probe's verdict.** With `halfOpenMaxConcurrent > 1`,
  a fast probe failing (reopening the breaker) and a slower probe from the
  same HALF_OPEN period later succeeding used to let the slow probe's
  stale "looks fine" verdict flip the breaker back to CLOSED — directly
  overriding the more current, more informed answer. A related bug in the
  same code let `halfOpenInFlight` (the concurrent-probe counter) go
  negative, because both `transition()` and the calling code's `finally`
  block tried to reset/decrement it. Fixed with a monotonic
  `halfOpenEpoch` counter: a probe only acts on the breaker if the epoch
  it captured at dispatch still matches when it resolves — the same
  fencing-token idea `distributed-lock` uses for stale lock holders,
  applied here to stale probe outcomes instead of stale resource writes.
  See the regression test and `docs/circuit-breakers.md`.
- **A promise-based `callTimeoutMs` does not cancel the underlying call.**
  JS promises have no cancellation primitive; "timing out" a call only
  stops *waiting* on it, the original call keeps running in the background
  to whatever conclusion it was going to reach, still consuming whatever
  resources it was going to consume. A call that "times out" from the
  breaker's perspective can still, e.g., complete a real charge a moment
  later with nobody watching for the result.
- **Breaker state is per-process, on purpose (see above) — but that has a
  real cost too.** In a fleet of N instances, each instance's breaker
  learns independently, so N-1 instances can still be hammering a downed
  dependency while the first one has already tripped. A shared/coordinated
  breaker would fix that at the cost of the coordination becoming a new
  failure mode of its own — the tradeoff is discussed, not resolved, in
  `docs/circuit-breakers.md`.
- **Count-based, not time-based, sliding window.** A time-bucketed window
  (the original Hystrix design) more accurately represents bursty traffic
  (calls per second) rather than calls per N-samples, but is
  correspondingly harder to test deterministically. This project chose
  determinism; see `docs/circuit-breakers.md` for the tradeoff written out.
