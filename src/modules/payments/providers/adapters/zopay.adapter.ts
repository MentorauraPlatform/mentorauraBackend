import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import {
  IPaymentProvider,
  InitiatePaymentPayload,
  PaymentInitiationResult,
  PaymentVerificationResult,
} from '../payment-provider.interface';

export interface ZoPayQuoteRequest {
  gateway: 'MTN_MOMO' | 'ORANGE_MONEY';
  transaction_type: 'COLLECTION';
  amount: string;
  currency: string;
  payer: {
    msisdn: string;
  };
}

export interface ZoPayQuoteResponse {
  quote_id: string;
  fees: {
    gateway_fee: string;
    platform_fee: string;
  };
  total_amount: string;
  net_to_merchant: string;
  expires_at: string;
}

export interface ZoPayCollectRequest {
  quote_id: string;
  idempotency_key: string;
}

export interface ZoPayCollectResponse {
  transaction_id: string;
  status: 'PENDING' | 'VERIFYING' | 'SUCCESS' | 'FAILED' | 'CANCELLED';
  gateway_reference?: string;
  correlation_id?: string;
}

export interface ZoPayCheckoutSessionRequest {
  amount: string;
  currency: string;
  description: string;
  gateways?: string[];
  expiresInMinutes?: number;
  successUrl?: string;
  cancelUrl?: string;
  webhookUrl?: string;
  metadata?: Record<string, string>;
  customer?: {
    name?: string;
    email?: string;
    phone?: string;
  };
}

export interface ZoPayCheckoutSessionResponse {
  checkoutSession: {
    id: string;
    checkoutUrl: string;
    amount: string;
    currency: string;
    status: string;
    [key: string]: unknown;
  };
}

export interface ZoPayTransactionStatusResponse {
  transaction: {
    id: string;
    merchantId?: string;
    gateway: string;
    amount: string;
    currency: string;
    status: 'PENDING' | 'VERIFYING' | 'SUCCESS' | 'FAILED' | 'CANCELLED';
    gatewayReference?: string;
    gatewayFee?: string;
    platformFee?: string;
    createdAt?: string;
    completedAt?: string;
    failureReason?: string;
  };
}

@Injectable()
export class ZopayAdapter implements IPaymentProvider {
  readonly name = 'zopay';
  private readonly logger = new Logger(ZopayAdapter.name);

  private readonly isProd: boolean;
  private readonly baseUrl: string;
  private readonly merchantId: string;
  private readonly apiKey: string;
  private readonly secretKey: string;
  private readonly webhookSecret: string;
  private readonly origin: string;
  private readonly isSimulationMode: boolean;
  private readonly isConfigured: boolean;

  constructor(private readonly configService: ConfigService) {
    this.isProd =
      (this.configService.get<string>('NODE_ENV') || process.env.NODE_ENV) ===
      'production';

    this.baseUrl = (
      this.configService.get<string>('ZOPAY_BASE_URL') ||
      'https://sandbox.zopay.co'
    ).replace(/\/$/, '');

    this.merchantId = (
      this.configService.get<string>('ZOPAY_MERCHANT_ID') || ''
    ).trim();
    this.apiKey = (
      this.configService.get<string>('ZOPAY_API_KEY') || ''
    ).trim();
    this.secretKey = (
      this.configService.get<string>('ZOPAY_SECRET_KEY') || ''
    ).trim();
    this.webhookSecret = (
      this.configService.get<string>('ZOPAY_WEBHOOK_SECRET') ||
      this.configService.get<string>('PAYMENT_WEBHOOK_SECRET') ||
      ''
    ).trim();

    const rawOrigin =
      this.configService.get<string>('ZOPAY_ORIGIN') ||
      this.configService.get<string>('FRONTEND_URL') ||
      'http://localhost:3000';
    this.origin = rawOrigin.split(',')[0].trim().replace(/\/$/, '');

    const simulationFlag = this.configService.get<string>(
      'ZOPAY_SIMULATION_MODE',
    );
    const wantsSimulation = simulationFlag === 'true' || simulationFlag === '1';

    if (this.isProd && (!this.apiKey || !this.merchantId)) {
      throw new Error(
        'CRITICAL CONFIGURATION ERROR: ZOPAY_API_KEY and ZOPAY_MERCHANT_ID must be configured in production.',
      );
    }

    // Simulation is strictly restricted to non-production AND explicit ZOPAY_SIMULATION_MODE=true
    this.isSimulationMode = !this.isProd && wantsSimulation;
    this.isConfigured =
      Boolean(this.apiKey && this.merchantId) && !this.isSimulationMode;

    if (this.isSimulationMode) {
      this.logger.warn(
        '⚠️ ZoPay running in mock simulation mode (NODE_ENV !== production && ZOPAY_SIMULATION_MODE=true). Live API calls disabled.',
      );
    } else if (!this.isConfigured) {
      this.logger.warn(
        '⚠️ ZoPay credentials (ZOPAY_API_KEY / ZOPAY_MERCHANT_ID) are not configured. Set ZOPAY_SIMULATION_MODE=true in development to simulate payments.',
      );
    } else {
      this.logger.log(
        `ZoPay Gateway configured with API key (${this.apiKey.slice(0, 8)}...). Live calls enabled.`,
      );
    }
  }

  private assertConfiguredOrSimulating(): void {
    if (!this.isConfigured && !this.isSimulationMode) {
      throw new Error(
        'ZoPay payment gateway is not configured (missing ZOPAY_API_KEY or ZOPAY_MERCHANT_ID).',
      );
    }
  }

  /**
   * Generates headers for ZoPay API requests
   * Supports standard Bearer token as well as HMAC signature when secretKey is present.
   */
  generateHeaders(
    method: string,
    path: string,
    body: Record<string, unknown> | null = null,
    query: Record<string, string> = {},
  ): Record<string, string> {
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const nonce = crypto.randomUUID();

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      'x-zo-key': this.apiKey,
      'X-Merchant-ID': this.merchantId,
      'x-zo-timestamp': timestamp,
      'x-zo-nonce': nonce,
      'x-zo-origin': this.origin,
      'x-zo-version': '1.0',
      'Content-Type': 'application/json',
    };

    if (this.secretKey) {
      const sortedQuery = Object.keys(query)
        .sort()
        .map((k) => `${k}=${encodeURIComponent(query[k])}`)
        .join('&');

      const bodyStr = body ? JSON.stringify(body) : '';
      const stringToSign = `${method.toUpperCase()}${path}${sortedQuery}${bodyStr}${timestamp}${nonce}${this.origin}`;

      headers['x-zo-signature'] = crypto
        .createHmac('sha256', this.secretKey)
        .update(stringToSign)
        .digest('hex');
    }

    return headers;
  }

  /**
   * Step 1 of Mobile Money Collection: Create Quote
   * POST /api/v1/wallets/quote
   */
  async createCollectionQuote(
    params: ZoPayQuoteRequest,
  ): Promise<ZoPayQuoteResponse> {
    this.assertConfiguredOrSimulating();
    const path = '/api/v1/wallets/quote';

    if (!this.isConfigured && this.isSimulationMode) {
      this.logger.log(
        `[SIMULATION] ZoPay createCollectionQuote: ${params.gateway} ${params.amount} ${params.currency} for ${params.payer.msisdn}`,
      );
      return {
        quote_id: `mock-quote-${crypto.randomUUID()}`,
        fees: {
          gateway_fee: '50.00',
          platform_fee: '100.00',
        },
        total_amount: (parseFloat(params.amount) + 150).toFixed(2),
        net_to_merchant: params.amount,
        expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
      };
    }

    const headers = this.generateHeaders(
      'POST',
      path,
      params as unknown as Record<string, unknown>,
    );

    const response = await fetch(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(params),
    });

    if (!response.ok) {
      const errorText = await response.text();
      this.logger.error(
        `ZoPay createCollectionQuote failed [${response.status}]: ${errorText}`,
      );
      throw new Error(
        `ZoPay Quote Error: ${response.status} - ${errorText || response.statusText}`,
      );
    }

    return (await response.json()) as ZoPayQuoteResponse;
  }

  /**
   * Step 2 of Mobile Money Collection: Execute Collection
   * POST /api/v1/wallets/collect
   */
  async executeCollection(
    params: ZoPayCollectRequest,
  ): Promise<ZoPayCollectResponse> {
    this.assertConfiguredOrSimulating();
    const path = '/api/v1/wallets/collect';

    if (!this.isConfigured && this.isSimulationMode) {
      this.logger.log(
        `[SIMULATION] ZoPay executeCollection with quote ${params.quote_id} idempotencyKey ${params.idempotency_key}`,
      );
      return {
        transaction_id: `mock-txn-${crypto.randomUUID()}`,
        status: 'VERIFYING',
        gateway_reference: `SIM_REF_${Date.now()}`,
        correlation_id: `corr-${crypto.randomUUID()}`,
      };
    }

    const headers = this.generateHeaders(
      'POST',
      path,
      params as unknown as Record<string, unknown>,
    );

    const response = await fetch(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(params),
    });

    if (!response.ok) {
      const errorText = await response.text();
      this.logger.error(
        `ZoPay executeCollection failed [${response.status}]: ${errorText}`,
      );
      throw new Error(
        `ZoPay Collect Error: ${response.status} - ${errorText || response.statusText}`,
      );
    }

    return (await response.json()) as ZoPayCollectResponse;
  }

  /**
   * Hosted Checkout Session for Card or Multi-gateway redirect
   * POST /api/v1/checkout/sessions
   */
  async createHostedCheckoutSession(
    params: ZoPayCheckoutSessionRequest,
  ): Promise<ZoPayCheckoutSessionResponse> {
    this.assertConfiguredOrSimulating();
    const path = '/api/v1/checkout/sessions';

    if (!this.isConfigured && this.isSimulationMode) {
      const mockId = `mock-session-${crypto.randomUUID()}`;
      this.logger.log(
        `[SIMULATION] ZoPay createHostedCheckoutSession: ${params.amount} ${params.currency}`,
      );
      return {
        checkoutSession: {
          id: mockId,
          checkoutUrl: `https://checkout.zopay.co/pay/${mockId}`,
          amount: params.amount,
          currency: params.currency,
          status: 'PENDING',
        },
      };
    }

    const headers = this.generateHeaders(
      'POST',
      path,
      params as unknown as Record<string, unknown>,
    );

    const response = await fetch(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(params),
    });

    if (!response.ok) {
      const errorText = await response.text();
      this.logger.error(
        `ZoPay createHostedCheckoutSession failed [${response.status}]: ${errorText}`,
      );
      throw new Error(
        `ZoPay Checkout Session Error: ${response.status} - ${errorText || response.statusText}`,
      );
    }

    return (await response.json()) as ZoPayCheckoutSessionResponse;
  }

  /**
   * Get Transaction Status
   * GET /api/v1/wallets/transactions/:id
   */
  async getTransactionStatus(
    transactionId: string,
  ): Promise<ZoPayTransactionStatusResponse> {
    this.assertConfiguredOrSimulating();
    const path = `/api/v1/wallets/transactions/${transactionId}`;

    // NEVER simulate in production or when live gateway is configured!
    if (!this.isProd && !this.isConfigured && this.isSimulationMode) {
      this.logger.log(
        `[SIMULATION] ZoPay getTransactionStatus for ${transactionId}`,
      );
      return {
        transaction: {
          id: transactionId,
          gateway: 'MTN_MOMO',
          amount: '5000.00',
          currency: 'XAF',
          status: 'SUCCESS',
          gatewayReference: `SIM_GATEWAY_REF_${Date.now()}`,
          completedAt: new Date().toISOString(),
        },
      };
    }

    const headers = this.generateHeaders('GET', path);

    const response = await fetch(`${this.baseUrl}${path}`, {
      method: 'GET',
      headers,
    });

    if (!response.ok) {
      const errorText = await response.text();
      this.logger.error(
        `ZoPay getTransactionStatus failed [${response.status}]: ${errorText}`,
      );
      throw new Error(
        `ZoPay Transaction Status Error: ${response.status} - ${errorText || response.statusText}`,
      );
    }

    return (await response.json()) as ZoPayTransactionStatusResponse;
  }

  /**
   * Verify Webhook Signature (FAIL-CLOSED):
   * - Requires non-empty webhookSecret (not 'change-me')
   * - Requires valid numeric x-zo-timestamp (supports seconds or milliseconds, freshness <= 5 min)
   * - String to sign: `${timestamp}.${rawBody}`
   * - Expected: HMAC-SHA256(WEBHOOK_SECRET, stringToSign) in hex, timing-safe comparison
   */
  verifyWebhookSignature(
    rawPayload: string | Buffer,
    signature: string,
    timestamp?: string,
  ): boolean {
    if (!signature) {
      this.logger.warn('Webhook signature missing');
      return false;
    }

    const secret = this.webhookSecret;
    if (!secret || secret === 'change-me') {
      this.logger.error(
        'ZoPay webhook secret is not configured; rejecting webhook (fail-closed)',
      );
      return false;
    }

    // Require valid numeric timestamp header
    const trimmedTimestamp = timestamp?.trim();
    if (!trimmedTimestamp || !/^\d+$/.test(trimmedTimestamp)) {
      this.logger.warn(
        'Webhook request rejected: missing or non-numeric timestamp header',
      );
      return false;
    }

    const parsedTime = Number(trimmedTimestamp);
    if (!Number.isFinite(parsedTime) || Number.isNaN(parsedTime)) {
      this.logger.warn('Webhook request rejected: invalid timestamp header');
      return false;
    }

    const timestampMs = parsedTime < 1e12 ? parsedTime * 1000 : parsedTime;
    const age = Math.abs(Date.now() - timestampMs);
    if (age > 5 * 60 * 1000) {
      this.logger.warn(
        `Webhook request rejected: timestamp age ${age}ms exceeds 5 minutes`,
      );
      return false;
    }

    const payloadString =
      typeof rawPayload === 'string' ? rawPayload : rawPayload.toString('utf8');

    const stringToSign = `${trimmedTimestamp}.${payloadString}`;

    const expectedSignature = crypto
      .createHmac('sha256', secret)
      .update(stringToSign)
      .digest('hex');

    const cleanSignature = signature.trim().replace(/^sha256=/i, '');

    if (
      expectedSignature.length !== cleanSignature.length ||
      !/^[0-9a-fA-F]+$/.test(cleanSignature)
    ) {
      return false;
    }

    try {
      const expectedBuf = Buffer.from(expectedSignature, 'hex');
      const providedBuf = Buffer.from(cleanSignature, 'hex');
      if (expectedBuf.length !== providedBuf.length) {
        return false;
      }
      return crypto.timingSafeEqual(expectedBuf, providedBuf);
    } catch {
      return false;
    }
  }

  // IPaymentProvider contract implementation
  async initiatePayment(
    payload: InitiatePaymentPayload,
  ): Promise<PaymentInitiationResult> {
    const isMomo =
      payload.description.includes('MTN') ||
      payload.description.includes('MoMo');
    const gateway = isMomo ? 'MTN_MOMO' : 'ORANGE_MONEY';

    if (payload.customerPhone) {
      const quote = await this.createCollectionQuote({
        gateway,
        transaction_type: 'COLLECTION',
        amount: payload.amount.toString(),
        currency: payload.currency,
        payer: {
          msisdn: payload.customerPhone,
        },
      });

      const collect = await this.executeCollection({
        quote_id: quote.quote_id,
        idempotency_key: payload.reference,
      });

      return {
        providerReference: collect.transaction_id,
        status: collect.status === 'SUCCESS' ? 'processing' : 'pending',
        ussdCode: `*126# / #150#`,
        raw: { quote, collect },
      };
    }

    const session = await this.createHostedCheckoutSession({
      amount: payload.amount.toString(),
      currency: payload.currency,
      description: payload.description,
      metadata: { reference: payload.reference },
    });

    return {
      providerReference: session.checkoutSession.id,
      status: 'pending',
      redirectUrl: session.checkoutSession.checkoutUrl,
      raw: session,
    };
  }

  async verifyPayment(reference: string): Promise<PaymentVerificationResult> {
    const res = await this.getTransactionStatus(reference);
    const txn = res.transaction;
    return {
      providerReference: txn.id,
      internalReference: reference,
      status:
        txn.status === 'SUCCESS'
          ? 'success'
          : txn.status === 'FAILED' || txn.status === 'CANCELLED'
            ? 'failed'
            : 'pending',
      amount: parseFloat(txn.amount),
      currency: txn.currency,
      paidAt: txn.completedAt ? new Date(txn.completedAt) : undefined,
      raw: res,
    };
  }
}
