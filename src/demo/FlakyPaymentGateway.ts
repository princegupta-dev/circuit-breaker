/** A distinguishable error type so callers can tell "the gateway itself rejected this" apart from any other failure mode. */
export class PaymentGatewayError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PaymentGatewayError';
  }
}

/**
 * Stands in for "some real downstream dependency" — an API, another
 * service, a database under load — that can be healthy, degraded, or fully
 * down, and sometimes slow regardless of which. `failureRate` and
 * `latencyMs` are adjustable at runtime (via the demo's /api/chaos
 * endpoint) specifically so the breaker's state transitions are
 * demonstrable live rather than only provable in unit tests.
 */
export class FlakyPaymentGateway {
  private failureRate: number;
  private latencyMs: number;

  constructor(opts: { failureRate?: number; latencyMs?: number } = {}) {
    this.failureRate = opts.failureRate ?? 0;
    this.latencyMs = opts.latencyMs ?? 20;
  }

  setFailureRate(rate: number): void {
    if (!Number.isFinite(rate) || rate < 0 || rate > 1) {
      throw new RangeError(`FlakyPaymentGateway: failureRate must be in [0, 1], got ${rate}`);
    }
    this.failureRate = rate;
  }

  setLatencyMs(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) {
      throw new RangeError(`FlakyPaymentGateway: latencyMs must be >= 0, got ${ms}`);
    }
    this.latencyMs = ms;
  }

  getFailureRate(): number {
    return this.failureRate;
  }

  async charge(orderId: string, amountCents: number): Promise<{ orderId: string; amountCents: number; chargedAt: number }> {
    if (this.latencyMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.latencyMs));
    }
    if (Math.random() < this.failureRate) {
      throw new PaymentGatewayError(`payment gateway rejected charge for order ${orderId}`);
    }
    return { orderId, amountCents, chargedAt: Date.now() };
  }
}
