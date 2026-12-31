import * as crypto from 'crypto';
import { ConfigService } from '@nestjs/config';
import { ZopayAdapter } from './zopay.adapter';

function createConfig(values: Record<string, string | undefined>) {
  return {
    get: jest.fn((key: string) => values[key]),
  } as unknown as ConfigService;
}

describe('ZopayAdapter security & webhook verification', () => {
  const secret = 'super-strong-webhook-secret-32chars!!';

  it('fails fast in production when API key or merchant ID is missing', () => {
    const cfg = createConfig({
      NODE_ENV: 'production',
      ZOPAY_API_KEY: '',
      ZOPAY_MERCHANT_ID: '',
    });
    expect(() => new ZopayAdapter(cfg)).toThrow();
  });

  it('fails closed when webhook secret is empty or placeholder change-me', () => {
    const adapterEmpty = new ZopayAdapter(
      createConfig({
        NODE_ENV: 'development',
        ZOPAY_WEBHOOK_SECRET: '',
        PAYMENT_WEBHOOK_SECRET: '',
      }),
    );
    const adapterPlaceholder = new ZopayAdapter(
      createConfig({
        NODE_ENV: 'development',
        ZOPAY_WEBHOOK_SECRET: 'change-me',
      }),
    );
    const ts = Date.now().toString();
    expect(adapterEmpty.verifyWebhookSignature('{}', 'deadbeef', ts)).toBe(
      false,
    );
    expect(
      adapterPlaceholder.verifyWebhookSignature('{}', 'deadbeef', ts),
    ).toBe(false);
  });

  it('rejects webhooks missing a valid numeric timestamp', () => {
    const adapter = new ZopayAdapter(
      createConfig({
        NODE_ENV: 'development',
        ZOPAY_WEBHOOK_SECRET: secret,
      }),
    );
    const body = JSON.stringify({ event: 'payment.succeeded' });
    const sig = crypto.createHmac('sha256', secret).update(body).digest('hex');

    expect(adapter.verifyWebhookSignature(body, sig, undefined)).toBe(false);
    expect(adapter.verifyWebhookSignature(body, sig, 'not-a-timestamp')).toBe(
      false,
    );
  });

  it('rejects replayed webhooks older than 5 minutes', () => {
    const adapter = new ZopayAdapter(
      createConfig({
        NODE_ENV: 'development',
        ZOPAY_WEBHOOK_SECRET: secret,
      }),
    );
    const staleTs = (Date.now() - 10 * 60 * 1000).toString();
    const body = JSON.stringify({ event: 'payment.succeeded' });
    const sig = crypto
      .createHmac('sha256', secret)
      .update(`${staleTs}.${body}`)
      .digest('hex');

    expect(adapter.verifyWebhookSignature(body, sig, staleTs)).toBe(false);
  });

  it('accepts valid HMAC-SHA256 webhook signature with fresh timestamp', () => {
    const adapter = new ZopayAdapter(
      createConfig({
        NODE_ENV: 'development',
        ZOPAY_WEBHOOK_SECRET: secret,
      }),
    );
    const freshTs = Date.now().toString();
    const body = JSON.stringify({
      event: 'payment.succeeded',
      data: { id: 'tx_1' },
    });
    const sig = crypto
      .createHmac('sha256', secret)
      .update(`${freshTs}.${body}`)
      .digest('hex');

    expect(adapter.verifyWebhookSignature(body, sig, freshTs)).toBe(true);
    expect(adapter.verifyWebhookSignature(body, `sha256=${sig}`, freshTs)).toBe(
      true,
    );
  });

  it('never simulates mock- transaction IDs in production', async () => {
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'Not found' }), { status: 404 }),
      );

    const adapter = new ZopayAdapter(
      createConfig({
        NODE_ENV: 'production',
        ZOPAY_API_KEY: 'live-key',
        ZOPAY_SECRET_KEY: 'live-secret',
        ZOPAY_MERCHANT_ID: 'merchant-uuid-123',
        ZOPAY_WEBHOOK_SECRET: secret,
        ZOPAY_BASE_URL: 'https://api.zopay.co',
      }),
    );

    await expect(adapter.getTransactionStatus('mock-12345')).rejects.toThrow();
    expect(fetchSpy).toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});
