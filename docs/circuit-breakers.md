# Technical note: circuit breakers, sliding windows, and what they don't fix

## What this project builds

A `CircuitBreaker` wrapping an arbitrary async call: while healthy (CLOSED),
calls flow straight through and their outcomes accumulate in a sliding
window; once the window's failure rate crosses a threshold on a large
enough sample, the breaker trips (OPEN) and fails every subsequent call
immediately — without touching the dependency at all — until a cooldown
elapses; then a small number of probe calls (HALF_OPEN) test whether the
dependency has actually recovered before trusting it with real traffic
again.

## The underlying CS concept: protecting a system from what it depends on

Every other project in this series protects a *resource* — deciding who
gets to touch it and in what order. A circuit breaker protects the
*caller*, from a dependency that is itself failing. That's a genuinely
different failure-handling problem, and it matters because the naive
approach — "just retry on failure" — actively makes a real outage worse,
not better.

Picture a downstream payment gateway that's degraded: every call to it now
takes 10 seconds to time out instead of failing fast. Without a circuit
breaker, every caller still tries every call, still waits the full 10
seconds, still occupies a request thread/connection/worker for that whole
window. Under load, this doesn't just slow down — it can exhaust the
caller's own resource pool (thread pool, connection pool, event-loop
capacity) waiting on a dependency that was never going to answer in time,
taking the caller down too. This is the well-known "cascading failure"
pattern: one degraded service, if nothing fails fast in front of it, can
take its entire upstream call chain down with it.

A circuit breaker's actual job is narrow and specific: **stop sending
traffic to a dependency once there's good evidence it can't handle it, so
the caller degrades gracefully (fast, cheap failures / a fallback) instead
of degrading catastrophically (slow, resource-exhausting failures).** It
is not trying to fix the dependency, and it is not a retry policy — it's
the thing that makes retries safe to have in the first place, by putting a
ceiling on how much damage repeatedly hitting a dead dependency can do.

## Why a sliding failure RATE, not a consecutive-failure COUNT

The naive version of this pattern trips on N consecutive failures. The
problem: a raw streak can't distinguish "the dependency is genuinely down"
from "this specific caller had a run of bad luck in an otherwise healthy
system," especially at low traffic volumes where 3 failures could be 3 out
of 3 calls (100% — trip) or 3 out of 300 (1% — don't). `SlidingWindow`
tracks a *rate* over a fixed number of recent calls instead, and
`volumeThreshold` refuses to even evaluate that rate until enough samples
have landed — the same reasoning behind not trusting a 2-sample A/B test,
applied to failure detection instead of experimentation.

This project's window is **count-based** (last N calls) rather than
**time-based** (last N seconds, in sub-buckets — Hystrix's original
design). Time-based windows are more representative of real, bursty
traffic: "50% of calls failed in the last 10 seconds" is closer to what an
operator actually cares about than "50% of the last 20 calls failed,"
which could span 200ms or 20 minutes depending on load. The tradeoff is
testability: a time-based window's behavior depends on wall-clock timing
between test steps, which makes tests either slow (real sleeps matching
real bucket widths) or fragile (fake timers that have to perfectly model
bucket rotation). A count-based window trips on the exact same sequence of
inputs every time, which is what makes
`test/circuitBreaker.test.ts`'s trip-boundary tests possible to write as
precise assertions rather than "eventually, probably." This project chose
that determinism deliberately — a production system under genuinely
bursty traffic might reasonably choose the other way, and resilience4j
(a real, widely used breaker library) supports both for exactly this
reason.

## Self-review bug #1: evaluating the wrong signal

Before this shipped, `evaluateTrip()` was only called from the failure
path of `runClosed()` — meaning the breaker only ever *checked* whether it
should trip right after a call it had just recorded as a failure. That
sounds reasonable until you write out a concrete sequence: `fail, ok,
fail, ok`, with `volumeThreshold: 4` and `failureRateThreshold: 0.5`. By
the fourth call, the window holds 2 failures and 2 successes — a 50%
failure rate, at the required sample size, which should trip the breaker.
But the fourth call is an `ok`. Because the trip check only ran on the
failure branch, the breaker never re-evaluated after that call, and stayed
CLOSED indefinitely despite the aggregate signal already being bad.

This is a subtle bug precisely because each individual piece of logic is
locally correct: the window records outcomes correctly, `failureRate` is
computed correctly, `evaluateTrip()`'s threshold comparison is correct.
The bug is in *when* the check runs — coupling the evaluation to "did this
particular call fail" instead of "what does the window look like now,"
which are not the same question. The fix moves `evaluateTrip()` to run
after every recorded outcome, success or failure, which is what makes it
a check of the aggregate state rather than a reaction to one data point.
`test/circuitBreaker.test.ts` carries this exact `fail, ok, fail, ok`
sequence as a named regression test — the kind of scenario that's easy to
miss if test data only ever tries "all failures" or "all successes" and
never a sequence where the aggregate crosses the line on a success.

## Self-review bug #2: a stale probe overriding a fresher one

The second, more serious bug only shows up once `halfOpenMaxConcurrent` is
raised above its default of 1 — which the API explicitly supports, so it
was worth testing even though the demo never exercises it. With two probes
allowed in flight at once, consider: probe A is fast and fails after 5ms
(the dependency is still down); probe B is slower and, by coincidence,
succeeds after 30ms. Both were dispatched during the same HALF_OPEN
period, both are answering the same question — "is the dependency healthy
again?" — but they give different answers, and they don't finish at the
same time.

The original code let *whichever one finished, whenever it finished* have
the final say, unconditionally. Probe A resolving first reopened the
breaker (correct). Then probe B resolving 25ms later, still believing it
was contributing to a HALF_OPEN success count, would increment that count
and — if it reached the success threshold — call `transition('CLOSED')`
again, flipping a freshly reopened breaker back to CLOSED based on a
probe that started before anyone knew the dependency was still failing. A
stale answer overwrote a fresher, more informed one, purely because of
resolution order rather than which one actually reflected current reality.

There was a second, related bug in the same code, easier to spot but
worth naming: `transition()` unconditionally reset the `halfOpenInFlight`
counter to 0 on every call, while the code dispatching a probe *also*
decremented that same counter in a `finally` block once the probe
resolved. Both were trying to "clean up after" the same event, and doing
it twice — one path zeroing the counter, the other subtracting 1 from
whatever it currently was — left it transiently negative. In this
project's specific control flow that negative value happened to get
overwritten by the next transition before anything read it, so it never
actually corrupted the concurrency cap in practice — but relying on that
turned out to be exactly the wrong instinct: two pieces of code
independently believing they alone are responsible for resetting the same
piece of state is the mechanism, not a coincidence, and it's the same
mechanism that made the first bug above possible too. A counter should
have exactly one owner.

**The fix is fencing tokens again, applied to a different kind of
staleness.** `distributed-lock`, earlier in this series, solves "a paused
lock holder's late write must not be allowed to corrupt a resource" by
handing out a monotonically increasing token at acquisition time and
requiring the resource to check it before accepting any write. The same
shape of problem is happening here — a probe dispatched under one
understanding of the breaker's state resolving late, after that
understanding is no longer current — so it gets the same shape of fix.
`halfOpenEpoch` is a counter incremented on every `transition()` call. A
probe captures the current epoch the instant it's dispatched. When it
resolves, it only acts on the breaker (increments the success count, or
transitions) if the epoch it captured still matches the breaker's current
epoch — proof that nothing has moved the state machine on in the
meantime. If the epochs don't match, the probe's *result* is still
returned honestly to whoever called `execute()` (the call really did
succeed or fail — that's true regardless of the breaker's opinion about
it), but the probe no longer gets a vote on what state the breaker is in.
And because `halfOpenInFlight` is no longer touched by `transition()` at
all — only ever incremented before a probe starts and decremented in its
`finally` block — it now has exactly one owner and can't go negative by
construction, not by coincidence of call ordering.

The general lesson, worth carrying into the next project in this series:
any time an in-flight async operation can outlive the validity of the
context it started under, "whoever finishes last wins" is the default and
it's usually wrong. The fix is almost always some form of "attach a
version/epoch/token to the context at start time, and check it against
current reality before trusting the result to mutate shared state" — the
same idea recurring under three different names now in this series
(fencing token, fencing token, epoch), because it's the same underlying
problem: **time passing during an async operation is not something you
can prevent, only something you can detect after the fact.**

## What HALF_OPEN's concurrency control is actually for

The subtler failure mode this project builds in a defense for: the instant
`resetTimeoutMs` elapses, if every waiting caller were allowed to probe
simultaneously, a circuit breaker "recovering" is functionally identical
to the original outage happening again — a full concurrent burst hits a
dependency that may still be unhealthy. `halfOpenMaxConcurrent` (default
1) caps how many callers get to actually test the dependency at once; the
rest get exactly the same fallback/fail-fast treatment as OPEN, rather
than queuing behind the probe (queuing would just convert "reject fast" 
into "wait, then maybe still get rejected," defeating the purpose of
failing fast in the first place).

`halfOpenSuccessThreshold` (default 1) is the companion knob: how many
*consecutive* successful probes are required before fully trusting the
dependency again. A single lucky success under near-zero load doesn't
necessarily prove the dependency can handle real traffic — raising this
threshold trades a slower return to full traffic for more confidence, and
any HALF_OPEN failure immediately reopens and resets the count regardless
of how close it was, since "almost recovered" and "not recovered" have to
be treated identically from a safety standpoint.

## Why this one has no Redis, and what that tradeoff actually costs

Every other project in this series shares state through Redis because
correctness *requires* every caller to agree: two workers racing the same
rate-limit bucket, the same idempotency key, the same lock, all need one
source of truth. A circuit breaker's job is different — it's not
coordinating who gets to act, it's forming an opinion about a dependency's
health based on this process's own observed call outcomes. There's no
correctness requirement that two processes agree on that opinion; each
process's view is a reasonable, self-contained approximation of the
dependency's health as seen from where it's standing.

That local-only design isn't free, though. In a fleet of N instances, each
one learns independently — until instance A's breaker trips, it's still
sending real traffic to a dependency that instances B through N may
already have detected as unhealthy. In the worst case, that's N times the
"still hammering a downed dependency" window a single shared breaker would
have. Real systems that care about this coordinate breaker state across
instances — sharing state through a fast shared store (Redis again, ironic
given this project's own choice) or, more commonly, relying on each
instance forming its own opinion quickly enough (short `windowSize`, tight
`volumeThreshold`) that the gap stays small in practice. This project
takes the second approach implicitly, by keeping the defaults small enough
that any one instance converges to OPEN in a handful of calls — but that's
a judgment call about acceptable blast radius, not a solved problem, and
it's worth knowing which one you're making before shipping this pattern
at fleet scale.

## How this is handled at real scale

- **Hystrix** (Netflix, now in maintenance mode but foundational to the
  pattern's popularity) combined circuit breaking with bulkheading
  (isolating each dependency's calls into its own thread pool, so one
  slow dependency can't starve threads meant for others) and a
  time-bucketed rolling window.
- **resilience4j** (the more actively maintained successor most JVM shops
  reach for now) generalizes this into a composable set of primitives —
  circuit breaker, rate limiter, retry, bulkhead, time limiter — meant to
  be layered, with circuit breaker explicitly documented as the outermost
  layer wrapping retry, not the other way around (retrying INSIDE an open
  circuit defeats the point).
- **Service meshes** (Envoy/Istio, Linkerd) implement circuit breaking at
  the infrastructure layer — outlier detection on upstream hosts, ejecting
  an unhealthy pod from the load-balancing pool — which moves the pattern
  out of application code entirely and gets the "does every instance agree
  fast enough" tradeoff above handled by infrastructure with a much wider,
  faster view of the whole fleet's call outcomes than any single process
  has.
- **Cloud provider SDKs** (AWS SDK's adaptive retry mode, for one) build a
  related but distinct idea directly into the client: token-bucket-limited
  retries that back off automatically as a service's error rate rises,
  which is circuit-breaking's spirit (protect a struggling dependency)
  implemented as a retry policy rather than a separate breaker object.

## What I'd want to learn or build next

- Implement a time-bucketed (Hystrix-style) window as an alternative
  `WindowStrategy` and write it against fake timers, to directly compare
  its behavior under bursty synthetic traffic to this project's count-based
  window — right now that comparison is only argued in prose here.
- Wire `CircuitBreaker` in front of the `idempotency-key-service` or
  `distributed-lock` demo's Redis calls, to see what "protecting a
  protector" looks like when the thing behind the breaker is itself one of
  this series' own coordination primitives.
- Build the fleet-coordination version referenced above — a thin shared
  layer (Redis pub/sub, or just a shared counter) that lets independently-
  tripped breakers inform each other, and measure how much it actually
  shrinks the "still hammering a downed dependency" window versus the
  complexity and new failure modes it adds.
- Read the resilience4j documentation on how it composes circuit breaker +
  retry + bulkhead + rate limiter as ordered decorators, and think through
  where this project's own upcoming rate limiter and circuit breaker would
  need to be layered together in a real request path.
