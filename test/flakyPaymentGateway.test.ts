import { FlakyPaymentGateway, PaymentGatewayError } from '../src/demo/FlakyPaymentGateway';

describe('FlakyPaymentGateway', () => {
  test('charges successfully at failureRate 0', async () => {
    const gateway = new FlakyPaymentGateway({ failureRate: 0, latencyMs: 0 });
    const result = await gateway.charge('order-1', 500);
    expect(result).toMatchObject({ orderId: 'order-1', amountCents: 500 });
    expect(typeof result.chargedAt).toBe('number');
  });

  test('always rejects with PaymentGatewayError at failureRate 1', async () => {
    const gateway = new FlakyPaymentGateway({ failureRate: 1, latencyMs: 0 });
    await expect(gateway.charge('order-2', 500)).rejects.toBeInstanceOf(PaymentGatewayError);
  });

  test('setFailureRate validates its input', () => {
    const gateway = new FlakyPaymentGateway();
    expect(() => gateway.setFailureRate(-0.1)).toThrow(RangeError);
    expect(() => gateway.setFailureRate(1.1)).toThrow(RangeError);
    gateway.setFailureRate(1); // boundary values are valid
    gateway.setFailureRate(0);
  });

  test('setLatencyMs validates its input', () => {
    const gateway = new FlakyPaymentGateway();
    expect(() => gateway.setLatencyMs(-1)).toThrow(RangeError);
    gateway.setLatencyMs(0); // boundary is valid
  });
});
