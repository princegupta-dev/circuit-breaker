import express, { type NextFunction, type Request, type Response } from 'express';
import { CircuitBreaker } from '../lib/CircuitBreaker';
import { CallTimeoutError } from '../lib/types';
import { FlakyPaymentGateway, PaymentGatewayError } from './FlakyPaymentGateway';

const PORT = Number(process.env.PORT ?? 3000);

const gateway = new FlakyPaymentGateway({ failureRate: 0, latencyMs: 20 });

const breaker = new CircuitBreaker({
  failureRateThreshold: 0.5,
  windowSize: 20,
  volumeThreshold: 5,
  resetTimeoutMs: 5_000,
  callTimeoutMs: 1_000,
  onStateChange: (event) => {
    console.log(JSON.stringify({ level: 'info', msg: 'circuit state change', event }));
  },
});

type ChargeResult = { orderId: string; amountCents: number; chargedAt: number };
type ChargeOutcome = ChargeResult | { deferred: true; orderId: string; amountCents: number };

const app = express();
app.use(express.json());

app.get('/healthz', (_req, res) => {
  res.status(200).json({ status: 'ok' });
});

app.post('/api/charges', (req: Request, res: Response, next: NextFunction) => {
  void (async () => {
    const { orderId, amountCents } = req.body as { orderId?: string; amountCents?: number };
    if (!orderId || typeof amountCents !== 'number' || amountCents <= 0) {
      res.status(400).json({ error: 'invalid_request', message: 'orderId and a positive amountCents are required.' });
      return;
    }

    try {
      const result = await breaker.execute<ChargeOutcome>(
        () => gateway.charge(orderId, amountCents),
        // Fallback: invoked instead of the gateway whenever the circuit is
        // OPEN (or HALF_OPEN and already saturated with probes) — this is
        // the "protect the system, degrade gracefully" half of the
        // pattern. A real fallback might read from a cache, enqueue for
        // later, or return a cached prior price; here it just tells the
        // client plainly what happened.
        () => ({ deferred: true as const, orderId, amountCents }),
      );

      if ('deferred' in result) {
        res.status(202).json({ status: 'deferred', message: 'Payment service is degraded; retry shortly.', ...result });
        return;
      }
      res.status(200).json({ status: 'charged', ...result });
    } catch (err) {
      // A gateway rejection or timeout is an expected, if unfortunate,
      // outcome of calling a flaky dependency — handled directly rather
      // than passed to the generic error middleware below, which is
      // reserved for genuinely unexpected failures (a bug in this
      // handler itself, not the downstream dependency behaving badly).
      if (err instanceof CallTimeoutError) {
        res.status(504).json({ error: 'gateway_timeout', message: err.message });
        return;
      }
      if (err instanceof PaymentGatewayError) {
        res.status(502).json({ error: 'gateway_error', message: err.message });
        return;
      }
      next(err);
    }
  })();
});

app.get('/api/circuit-status', (_req: Request, res: Response) => {
  res.status(200).json(breaker.getStats());
});

// Demo-only control surface: lets the failure/latency injected by the
// downstream dependency be adjusted live, so the breaker's state
// transitions can actually be observed via /api/circuit-status instead of
// only asserted in tests.
app.post('/api/chaos', (req: Request, res: Response) => {
  const { failureRate, latencyMs } = req.body as { failureRate?: number; latencyMs?: number };
  try {
    if (failureRate !== undefined) gateway.setFailureRate(failureRate);
    if (latencyMs !== undefined) gateway.setLatencyMs(latencyMs);
    res.status(200).json({ failureRate: gateway.getFailureRate() });
  } catch (err) {
    res.status(400).json({ error: 'invalid_request', message: err instanceof Error ? err.message : String(err) });
  }
});

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  console.error(JSON.stringify({ level: 'error', msg: 'unhandled request error', err: String(err) }));
  res.status(500).json({ error: 'internal_error' });
});

const server = app.listen(PORT, () => {
  console.log(JSON.stringify({ level: 'info', msg: `demo API listening on :${PORT}` }));
});

function shutdown(signal: string): void {
  console.log(JSON.stringify({ level: 'info', msg: `${signal} received, shutting down` }));
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
