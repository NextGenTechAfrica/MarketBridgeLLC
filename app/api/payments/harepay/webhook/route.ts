/**
 * POST /api/payments/harepay/webhook
 *
 * Receives HarePay webhooks, verifies HMAC-SHA256 signature BEFORE parsing or
 * mutating any state, and processes events idempotently.
 *
 * Verified headers (harepay.click docs):
 * - X-Lodum-Signature: sha256=<hex>
 * - X-Lodum-Timestamp: Unix timestamp string
 * - X-Lodum-Event: event type (e.g. payment_intent.succeeded)
 * - X-Lodum-Event-Id: unique event ID (e.g. evt_000002)
 * - X-Lodum-Attempt: delivery attempt number
 *
 * Signed payload format: "<timestamp>.<rawBody>"
 */

import { NextResponse } from 'next/server';
import { harePayClient } from '@/lib/payment/harepay';
import {
  HarePayWebhookHandler,
  type HarePayWebhookEnvelope,
} from '@/lib/payment/harepay-webhook-handler';

export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  try {
    // 1. Read exact raw body bytes BEFORE JSON parsing
    const rawBody = await req.text();

    // Live HarePay dashboard uses X-HarePay-Signature; fall back to legacy X-Lodum-* headers
    const signatureHeader =
      req.headers.get('x-harepay-signature') ??
      req.headers.get('x-lodum-signature') ??
      '';
    const timestamp =
      req.headers.get('x-harepay-timestamp') ??
      req.headers.get('x-lodum-timestamp') ??
      '';
    const eventType =
      req.headers.get('x-harepay-event') ??
      req.headers.get('x-lodum-event');
    const eventId =
      req.headers.get('x-harepay-event-id') ??
      req.headers.get('x-lodum-event-id');
    const attempt =
      req.headers.get('x-harepay-attempt') ??
      req.headers.get('x-lodum-attempt');

    const webhookSecret = process.env.HAREPAY_WEBHOOK_SECRET ?? '';
    if (!webhookSecret.trim()) {
      console.error('[harepay-webhook] HAREPAY_WEBHOOK_SECRET is not configured');
      return NextResponse.json(
        { error: 'Webhook secret is not configured' },
        { status: 500 }
      );
    }

    if (!signatureHeader || !timestamp) {
      return NextResponse.json(
        { error: 'Missing required signature headers (X-HarePay-Signature, X-HarePay-Timestamp)' },
        { status: 400 }
      );
    }

    // 2. Verify signature before touching JSON or database
    const verification = harePayClient.verifyWebhookSignature({
      secret: webhookSecret,
      timestamp,
      rawBody,
      signatureHeader,
    });

    if (!verification.valid) {
      console.warn('[harepay-webhook] Signature verification failed:', verification.reason);
      return NextResponse.json(
        { error: 'Invalid webhook signature' },
        { status: 401 }
      );
    }

    // 3. Parse verified payload
    let event: HarePayWebhookEnvelope;
    try {
      event = JSON.parse(rawBody) as HarePayWebhookEnvelope;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON payload' }, { status: 400 });
    }

    // 4. Process event idempotently (NO payouts triggered on payment_intent.succeeded)
    const result = await HarePayWebhookHandler.handleEvent(event, {
      eventType,
      eventId,
      timestamp,
      attempt,
    });

    return NextResponse.json({
      received: true,
      ...result,
    });
  } catch (error) {
    console.error('[harepay-webhook] Processing error:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Internal server error' },
      { status: 500 }
    );
  }
}
