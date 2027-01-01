/**
 * Server-only HarePay API Client
 *
 * Uses:
 * - process.env.HAREPAY_API_BASE_URL (default: https://api.harepay.click)
 * - process.env.HAREPAY_SECRET_KEY (sk_test_... or sk_live_...)
 *
 * Verified against HarePay docs (harepay.click):
 * - Auth: Authorization: Bearer <secret_key>
 * - Idempotency: Idempotency-Key header on money-moving POST requests
 * - Hosted Checkout: POST /v1/checkout_sessions
 * - Payouts: POST /v1/payouts
 * - Bank Resolve: POST /v1/bank/resolve
 * - Refunds: POST /v1/payment_intents/{id}/refund (returns 202 Accepted)
 * - Webhooks: X-Lodum-Signature (sha256=<hex>) over "<timestamp>.<rawBody>"
 */

import crypto from 'crypto';

if (typeof window !== 'undefined') {
  throw new Error('lib/payment/harepay.ts is server-only and must not be imported in client code.');
}

// ─── Types ────────────────────────────────────────────────────────────────────

export interface HarePayMoney {
  /** Amount in minor units (e.g. kobo for NGN, cents for USD). */
  amount: number;
  /** Three-letter ISO 4217 currency code (e.g. "NGN", "USD"). */
  currency: string;
}

export type HarePayCheckoutMethod = 'bank_transfer' | 'card' | string;

export interface CreateCheckoutSessionParams {
  amount: HarePayMoney;
  methods?: HarePayCheckoutMethod[];
  description?: string;
  success_url?: string;
  cancel_url?: string;
  metadata?: Record<string, string | number | boolean | null>;
}

export interface HarePayCheckoutSessionResponse {
  id?: string;
  url: string;
  status?: string;
  payment_intent_id?: string | null;
  subscription_id?: string | null;
  amount?: HarePayMoney | number;
  currency?: string;
  metadata?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface ResolveBankAccountParams {
  bank_code: string;
  account_no: string;
}

export interface ResolveBankAccountResponse {
  account_name?: string;
  account_no?: string;
  bank_code?: string;
  [key: string]: unknown;
}

export type HarePayPayoutDestination =
  | {
      kind: 'bank';
      bank_code: string;
      account_no: string;
      account_name: string;
    }
  | {
      kind: 'crypto';
      crypto_chain: string;
      crypto_addr: string;
    };

export interface CreatePayoutParams {
  amount: HarePayMoney;
  rail: 'bank' | 'crypto';
  destination: HarePayPayoutDestination;
  reference?: string;
}

export interface HarePayPayoutResponse {
  id?: string;
  /** HarePay OpenAPI enum: scheduled | processing | paid | failed | returned */
  status?: 'scheduled' | 'processing' | 'paid' | 'failed' | 'returned' | string;
  amount?: HarePayMoney | number;
  rail?: string;
  reference?: string;
  [key: string]: unknown;
}

export interface CreateRefundParams {
  /** Partial or full refund amount object ({ amount: minor units, currency: ISO 4217 }). */
  amount?: HarePayMoney;
  reference?: string;
  reason?: string;
}

export interface HarePayRefundResponse {
  id?: string;
  status?: string; // HarePay docs specify 202 Accepted with status: "pending"
  amount?: HarePayMoney | number;
  payment_intent_id?: string;
  [key: string]: unknown;
}

export interface HarePayPaymentIntentResponse {
  id?: string;
  status?: string;
  amount?: HarePayMoney | number;
  currency?: string;
  metadata?: Record<string, unknown>;
  refunds?: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

export interface HarePayErrorPayload {
  error?: {
    code?: string;
    message?: string;
    type?: string;
  } | string;
  message?: string;
  code?: string;
  [key: string]: unknown;
}

export class HarePayError extends Error {
  status: number;
  code?: string;
  payload?: unknown;
  idempotentReplayed?: boolean;

  constructor(
    message: string,
    status: number,
    options?: { code?: string; payload?: unknown; idempotentReplayed?: boolean }
  ) {
    super(message);
    this.name = 'HarePayError';
    this.status = status;
    this.code = options?.code;
    this.payload = options?.payload;
    this.idempotentReplayed = options?.idempotentReplayed;
  }
}

export interface HarePayResult<T> {
  data: T;
  status: number;
  idempotentReplayed: boolean;
}

// ─── Configuration ────────────────────────────────────────────────────────────

function getBaseUrl(): string {
  const raw = process.env.HAREPAY_API_BASE_URL?.trim();
  const base = raw && raw.length > 0 ? raw : 'https://api.harepay.click';
  return base.replace(/\/+$/, '');
}

function getSecretKey(): string {
  const key = process.env.HAREPAY_SECRET_KEY?.trim();
  if (!key) {
    throw new HarePayError(
      'HAREPAY_SECRET_KEY is not configured on the server.',
      500,
      { code: 'missing_api_key' }
    );
  }
  return key;
}

export function generateIdempotencyKey(prefix: string, uniquePart?: string): string {
  const suffix = uniquePart ?? crypto.randomUUID();
  return `${prefix}:${suffix}`;
}

// ─── Core Request Helper ──────────────────────────────────────────────────────

async function harePayRequest<T>(
  method: 'GET' | 'POST',
  path: string,
  options?: {
    body?: unknown;
    idempotencyKey?: string;
    timeoutMs?: number;
  }
): Promise<HarePayResult<T>> {
  const baseUrl = getBaseUrl();
  const secretKey = getSecretKey();
  const url = `${baseUrl}${path.startsWith('/') ? path : `/${path}`}`;

  const headers: Record<string, string> = {
    Authorization: `Bearer ${secretKey}`,
    Accept: 'application/json',
  };

  if (method === 'POST') {
    headers['Content-Type'] = 'application/json';
    const key = options?.idempotencyKey?.trim() || crypto.randomUUID();
    headers['Idempotency-Key'] = key;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options?.timeoutMs ?? 30000);

  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body: method === 'POST' && options?.body !== undefined
        ? JSON.stringify(options.body)
        : undefined,
      signal: controller.signal,
      cache: 'no-store',
    });
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    throw new HarePayError(
      isAbort ? 'HarePay API request timed out.' : `HarePay network error: ${err instanceof Error ? err.message : 'unknown'}`,
      isAbort ? 504 : 502,
      { code: isAbort ? 'timeout' : 'network_error' }
    );
  } finally {
    clearTimeout(timeout);
  }

  const idempotentReplayed =
    response.headers.get('idempotent-replayed')?.toLowerCase() === 'true';

  const rawText = await response.text();
  let parsed: unknown = null;
  if (rawText) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = { raw: rawText };
    }
  }

  if (!response.ok) {
    const errPayload = parsed as HarePayErrorPayload | null;
    const message =
      (typeof errPayload?.error === 'object' && errPayload.error?.message) ||
      (typeof errPayload?.error === 'string' && errPayload.error) ||
      errPayload?.message ||
      `HarePay API request failed with status ${response.status}`;
    const code =
      (typeof errPayload?.error === 'object' && errPayload.error?.code) ||
      errPayload?.code ||
      undefined;

    throw new HarePayError(message, response.status, {
      code,
      payload: parsed,
      idempotentReplayed,
    });
  }

  return {
    data: parsed as T,
    status: response.status,
    idempotentReplayed,
  };
}

// ─── Webhook Signature Verification ───────────────────────────────────────────

export interface VerifyWebhookParams {
  secret: string;
  timestamp: string;
  rawBody: string;
  signatureHeader: string;
  /** Reject webhooks older/newer than this many seconds (default: 300s / 5 min). */
  maxAgeSeconds?: number;
}

export interface VerifyWebhookResult {
  valid: boolean;
  reason?: string;
}

/**
 * Verifies HarePay webhook HMAC-SHA256 signature.
 *
 * Verified header format from HarePay docs:
 * - X-Lodum-Timestamp: Unix timestamp string (e.g. "1750000000")
 * - X-Lodum-Signature: "sha256=<hex>"
 * - Signed string: "<timestamp>.<rawBody>"
 */
export function verifyHarePayWebhookSignature({
  secret,
  timestamp,
  rawBody,
  signatureHeader,
  maxAgeSeconds = 300,
}: VerifyWebhookParams): VerifyWebhookResult {
  if (!secret || !secret.trim()) {
    return { valid: false, reason: 'Missing webhook secret configuration' };
  }
  if (!timestamp || !timestamp.trim()) {
    return { valid: false, reason: 'Missing X-HarePay-Timestamp / X-Lodum-Timestamp header' };
  }
  if (!signatureHeader || !signatureHeader.trim()) {
    return { valid: false, reason: 'Missing X-HarePay-Signature / X-Lodum-Signature header' };
  }

  // Validate timestamp to prevent replay attacks
  const tsNum = Number(timestamp);
  if (!Number.isFinite(tsNum) || tsNum <= 0) {
    return { valid: false, reason: 'Invalid webhook timestamp value' };
  }
  // Support both seconds and milliseconds defensively
  const tsSeconds = tsNum > 1e12 ? Math.floor(tsNum / 1000) : Math.floor(tsNum);
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - tsSeconds) > maxAgeSeconds) {
    return { valid: false, reason: 'Webhook timestamp outside allowed tolerance window' };
  }

  const normalizedSig = signatureHeader.trim();
  if (!normalizedSig.startsWith('sha256=')) {
    return { valid: false, reason: 'Unsupported signature format (expected sha256=<hex>)' };
  }

  const signedPayload = `${timestamp}.${rawBody}`;
  const computedHex = crypto
    .createHmac('sha256', secret)
    .update(signedPayload, 'utf8')
    .digest('hex');
  const computedSignature = `sha256=${computedHex}`;

  const a = Buffer.from(computedSignature, 'utf8');
  const b = Buffer.from(normalizedSig, 'utf8');
  if (a.length !== b.length) {
    return { valid: false, reason: 'Signature mismatch' };
  }

  const match = crypto.timingSafeEqual(a, b);
  return match ? { valid: true } : { valid: false, reason: 'Signature mismatch' };
}

// ─── Public Client API ────────────────────────────────────────────────────────

export const harePayClient = {
  /**
   * Create a hosted HarePay checkout session.
   * POST /v1/checkout_sessions
   */
  createCheckoutSession(
    params: CreateCheckoutSessionParams,
    idempotencyKey?: string
  ): Promise<HarePayResult<HarePayCheckoutSessionResponse>> {
    return harePayRequest<HarePayCheckoutSessionResponse>(
      'POST',
      '/v1/checkout_sessions',
      { body: params, idempotencyKey }
    );
  },

  /**
   * Cancel one of your own hosted checkout sessions server-to-server.
   * POST /v1/checkout_sessions/{id}/cancel
   */
  cancelCheckoutSession(
    sessionId: string,
    idempotencyKey?: string
  ): Promise<HarePayResult<HarePayCheckoutSessionResponse>> {
    return harePayRequest<HarePayCheckoutSessionResponse>(
      'POST',
      `/v1/checkout_sessions/${encodeURIComponent(sessionId)}/cancel`,
      { idempotencyKey }
    );
  },

  /**
   * List supported banks (code + name) for a bank picker.
   * GET /v1/banks
   */
  listBanks(): Promise<HarePayResult<{ object?: string; data?: Array<{ code: string; name: string }> }>> {
    return harePayRequest('GET', '/v1/banks');
  },

  /**
   * List all HarePay merchant balances.
   * GET /v1/balances
   */
  listBalances(): Promise<HarePayResult<{ object?: string; data?: Array<Record<string, unknown>> }>> {
    return harePayRequest('GET', '/v1/balances');
  },

  /**
   * Read auto-settlement settings and reserves.
   * GET /v1/me/settlement
   */
  getSettlementSettings(): Promise<HarePayResult<Record<string, unknown>>> {
    return harePayRequest('GET', '/v1/me/settlement');
  },

  /**
   * List payment intents (read-only reconciliation).
   * GET /v1/payment_intents
   */
  listPaymentIntents(limit = 50): Promise<HarePayResult<{ object?: string; data?: HarePayPaymentIntentResponse[] }>> {
    return harePayRequest('GET', `/v1/payment_intents?limit=${encodeURIComponent(String(limit))}`);
  },

  /**
   * List payouts (read-only reconciliation).
   * GET /v1/payouts
   */
  listPayouts(limit = 50): Promise<HarePayResult<{ object?: string; data?: HarePayPayoutResponse[] }>> {
    return harePayRequest('GET', `/v1/payouts?limit=${encodeURIComponent(String(limit))}`);
  },

  /**
   * Fetch a single payout by ID.
   * GET /v1/payouts/{id}
   */
  getPayout(payoutId: string): Promise<HarePayResult<HarePayPayoutResponse>> {
    return harePayRequest<HarePayPayoutResponse>(
      'GET',
      `/v1/payouts/${encodeURIComponent(payoutId)}`
    );
  },

  /**
   * List refunds (read-only reconciliation).
   * GET /v1/refunds
   */
  listRefunds(limit = 50): Promise<HarePayResult<{ object?: string; data?: HarePayRefundResponse[] }>> {
    return harePayRequest('GET', `/v1/refunds?limit=${encodeURIComponent(String(limit))}`);
  },

  /**
   * Fetch a single refund by ID.
   * GET /v1/refunds/{id}
   */
  getRefund(refundId: string): Promise<HarePayResult<HarePayRefundResponse>> {
    return harePayRequest<HarePayRefundResponse>(
      'GET',
      `/v1/refunds/${encodeURIComponent(refundId)}`
    );
  },

  /**
   * Fetch a payment intent by ID.
   * GET /v1/payment_intents/{id}
   */
  getPaymentIntent(paymentIntentId: string): Promise<HarePayResult<HarePayPaymentIntentResponse>> {
    return harePayRequest<HarePayPaymentIntentResponse>(
      'GET',
      `/v1/payment_intents/${encodeURIComponent(paymentIntentId)}`
    );
  },

  /**
   * Resolve and verify a Nigerian bank account name prior to payout.
   * POST /v1/bank/resolve
   */
  resolveBankAccount(
    params: ResolveBankAccountParams,
    idempotencyKey?: string
  ): Promise<HarePayResult<ResolveBankAccountResponse>> {
    return harePayRequest<ResolveBankAccountResponse>(
      'POST',
      '/v1/bank/resolve',
      { body: params, idempotencyKey }
    );
  },

  /**
   * Initiate a manual payout to a bank account or crypto wallet.
   * POST /v1/payouts
   *
   * IMPORTANT: Never call this from the payment-success webhook.
   * Only call after buyer delivery confirmation or explicit admin release.
   */
  createPayout(
    params: CreatePayoutParams,
    idempotencyKey?: string
  ): Promise<HarePayResult<HarePayPayoutResponse>> {
    return harePayRequest<HarePayPayoutResponse>('POST', '/v1/payouts', {
      body: params,
      idempotencyKey,
    });
  },

  /**
   * Request a full or partial refund for a settled payment intent.
   * POST /v1/payment_intents/{id}/refund
   *
   * HarePay responds with HTTP 202 Accepted and a refund object in "pending" status.
   */
  refundPaymentIntent(
    paymentIntentId: string,
    params: CreateRefundParams,
    idempotencyKey?: string
  ): Promise<HarePayResult<HarePayRefundResponse>> {
    return harePayRequest<HarePayRefundResponse>(
      'POST',
      `/v1/payment_intents/${encodeURIComponent(paymentIntentId)}/refund`,
      { body: params, idempotencyKey }
    );
  },

  /**
   * Verify inbound webhook signature header.
   */
  verifyWebhookSignature: verifyHarePayWebhookSignature,

  /**
   * Build a consistent idempotency key.
   */
  generateIdempotencyKey,
};
