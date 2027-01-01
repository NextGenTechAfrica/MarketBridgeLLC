/**
 * MarketBridge HarePay Webhook Handler
 *
 * CRITICAL ESCROW RULE:
 * Payouts MUST NEVER be initiated inside the payment-success webhook.
 * When `payment_intent.succeeded` arrives, we ONLY record the order as
 * `PAID_HELD` (and `orders.status = 'payment_held'`), holding funds until
 * buyer delivery confirmation or explicit admin release/refund.
 */

import { supabaseAdmin } from '@/lib/supabase/admin';
import { EscrowStage } from '@/lib/escrow/state-machine';
import { deriveEscrowState } from '@/lib/payment/harepay-auth';

if (typeof window !== 'undefined') {
  throw new Error('lib/payment/harepay-webhook-handler.ts is server-only.');
}

// ─── Types ────────────────────────────────────────────────────────────────────

export interface HarePayWebhookEnvelope {
  id?: string;
  object?: string;
  type?: string;
  data?: {
    object?: Record<string, unknown>;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface HarePayWebhookHeaders {
  eventType: string | null;
  eventId: string | null;
  timestamp: string | null;
  attempt: string | null;
}

export interface HarePayWebhookProcessResult {
  duplicate: boolean;
  handled: boolean;
  eventId: string;
  eventType: string;
  orderId?: string;
  note?: string;
}

// ─── Helper: Extract numeric amount in minor units ────────────────────────────

function extractAmountMinor(obj: Record<string, unknown>): number | null {
  const raw = obj.amount;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.round(raw);
  }
  if (raw && typeof raw === 'object' && 'amount' in raw) {
    const inner = (raw as { amount?: unknown }).amount;
    if (typeof inner === 'number' && Number.isFinite(inner)) {
      return Math.round(inner);
    }
  }
  return null;
}

function extractCurrency(obj: Record<string, unknown>): string {
  if (typeof obj.currency === 'string' && obj.currency.trim()) {
    return obj.currency.trim().toUpperCase();
  }
  const raw = obj.amount;
  if (raw && typeof raw === 'object' && 'currency' in raw) {
    const inner = (raw as { currency?: unknown }).currency;
    if (typeof inner === 'string' && inner.trim()) {
      return inner.trim().toUpperCase();
    }
  }
  return 'NGN';
}

function extractMetadata(obj: Record<string, unknown>): Record<string, unknown> {
  if (obj.metadata && typeof obj.metadata === 'object' && !Array.isArray(obj.metadata)) {
    return obj.metadata as Record<string, unknown>;
  }
  return {};
}

// ─── Handler ──────────────────────────────────────────────────────────────────

export class HarePayWebhookHandler {
  static async handleEvent(
    event: HarePayWebhookEnvelope,
    meta: HarePayWebhookHeaders
  ): Promise<HarePayWebhookProcessResult> {
    const eventId = meta.eventId?.trim() || event.id?.trim() || '';
    const eventType = meta.eventType?.trim() || event.type?.trim() || 'unknown';

    if (!eventId) {
      throw new Error('Missing webhook event ID (X-Lodum-Event-Id or body.id).');
    }

    // ── Idempotency guard ────────────────────────────────────────────────────
    const { error: dupError } = await supabaseAdmin
      .from('harepay_webhook_events')
      .insert({
        event_id: eventId,
        event_type: eventType,
        attempt: meta.attempt ? Number(meta.attempt) || 1 : 1,
        webhook_timestamp: meta.timestamp ?? null,
        payload: event as unknown as Record<string, unknown>,
      });

    if (dupError) {
      if (dupError.code === '23505') {
        console.log(`[harepay-webhook] Skipping duplicate event ${eventId} (${eventType})`);
        return { duplicate: true, handled: true, eventId, eventType, note: 'Duplicate ignored' };
      }
      console.error('[harepay-webhook] Could not record idempotency row:', dupError);
      // Fail closed so HarePay retries instead of risking duplicate processing
      throw new Error(`Failed to persist webhook idempotency record: ${dupError.message}`);
    }

    const obj = (event.data?.object ?? event.data ?? {}) as Record<string, unknown>;

    switch (eventType) {
      case 'payment_intent.succeeded':
        return this.handlePaymentIntentSucceeded(eventId, eventType, obj);

      case 'payment_intent.payment_failed':
      case 'payment_intent.failed':
        return this.handlePaymentIntentFailed(eventId, eventType, obj);

      case 'refund.pending':
      case 'refund.completed':
      case 'refund.rejected':
        return this.handleRefundLifecycle(eventId, eventType, obj);

      case 'payout.created':
      case 'payout.held':
      case 'payout.paid':
      case 'payout.completed':
      case 'payout.succeeded':
      case 'payout.failed':
      case 'payout.returned':
        return this.handlePayoutLifecycle(eventId, eventType, obj);

      default:
        console.log(`[harepay-webhook] Unhandled event type: ${eventType} (${eventId})`);
        return { duplicate: false, handled: false, eventId, eventType, note: 'Unhandled event type' };
    }
  }

  /**
   * payment_intent.succeeded
   *
   * Records funds as PAID_HELD ONLY. Never triggers any payout or transfer.
   */
  private static async handlePaymentIntentSucceeded(
    eventId: string,
    eventType: string,
    obj: Record<string, unknown>
  ): Promise<HarePayWebhookProcessResult> {
    const metadata = extractMetadata(obj);
    const paymentIntentId = typeof obj.id === 'string' ? obj.id : null;
    const checkoutId =
      typeof metadata.checkout_id === 'string'
        ? metadata.checkout_id
        : typeof obj.checkout_session_id === 'string'
          ? obj.checkout_session_id
          : null;
    const metaOrderId = typeof metadata.order_id === 'string' ? metadata.order_id : null;

    // Resolve the order: prefer explicit metadata.order_id, fallback to checkout_id
    let order: {
      id: string;
      status: string;
      harepay_escrow_state: string | null;
      harepay_held_amount_minor: number | null;
      harepay_currency: string | null;
      amount: number | null;
    } | null = null;

    if (metaOrderId) {
      const { data } = await supabaseAdmin
        .from('orders')
        .select('id, status, harepay_escrow_state, harepay_held_amount_minor, harepay_currency, amount')
        .eq('id', metaOrderId)
        .maybeSingle();
      order = data;
    }

    if (!order && checkoutId) {
      const { data } = await supabaseAdmin
        .from('orders')
        .select('id, status, harepay_escrow_state, harepay_held_amount_minor, harepay_currency, amount')
        .eq('harepay_checkout_session_id', checkoutId)
        .maybeSingle();
      order = data;
    }

    if (!order) {
      console.warn(
        `[harepay-webhook] payment_intent.succeeded: no matching order (order_id=${metaOrderId}, checkout_id=${checkoutId})`
      );
      return {
        duplicate: false,
        handled: true,
        eventId,
        eventType,
        note: 'Order not matched by metadata.order_id or harepay_checkout_session_id',
      };
    }

    // Do not regress an order that is already held, disputed, released, or refunded
    if (
      order.harepay_escrow_state &&
      order.harepay_escrow_state !== 'AWAITING_PAYMENT'
    ) {
      return {
        duplicate: false,
        handled: true,
        eventId,
        eventType,
        orderId: order.id,
        note: `Order already in escrow state ${order.harepay_escrow_state}`,
      };
    }

    const receivedAmountMinor = extractAmountMinor(obj);
    const expectedAmountMinor = Math.round(Number(order.amount ?? 0) * 100);
    const currency = extractCurrency(obj);
    const expectedCurrency = (order.harepay_currency || 'NGN').toUpperCase();
    const now = new Date().toISOString();

    if (
      receivedAmountMinor === null ||
      receivedAmountMinor <= 0 ||
      expectedAmountMinor <= 0 ||
      receivedAmountMinor !== expectedAmountMinor ||
      currency !== expectedCurrency
    ) {
      console.error(
        `[harepay-webhook] Amount/currency mismatch on order ${order.id}: expected ${expectedAmountMinor} ${expectedCurrency}, got ${receivedAmountMinor} ${currency}`
      );
      await supabaseAdmin.from('harepay_escrow_actions').insert({
        order_id: order.id,
        action_type: 'payment_failed',
        amount_minor: receivedAmountMinor ?? 0,
        currency,
        provider_ref: paymentIntentId,
        status: 'failed',
        reason: 'Payment amount or currency did not match expected order total; order NOT marked paid.',
        metadata: {
          event_id: eventId,
          checkout_id: checkoutId,
          expected_amount_minor: expectedAmountMinor,
          received_amount_minor: receivedAmountMinor,
          expected_currency: expectedCurrency,
          received_currency: currency,
        },
        created_at: now,
      });
      return {
        duplicate: false,
        handled: true,
        eventId,
        eventType,
        orderId: order.id,
        note: 'Amount or currency mismatch — order NOT marked paid.',
      };
    }

    const heldAmountMinor = receivedAmountMinor;

    const { error: updateErr } = await supabaseAdmin
      .from('orders')
      .update({
        status: EscrowStage.PAYMENT_HELD,
        payment_provider: 'harepay',
        harepay_payment_intent_id: paymentIntentId,
        harepay_checkout_session_id: checkoutId ?? undefined,
        harepay_escrow_state: 'PAID_HELD',
        harepay_held_amount_minor: heldAmountMinor,
        harepay_currency: currency,
        updated_at: now,
      })
      .eq('id', order.id);

    if (updateErr) {
      throw updateErr;
    }

    // Audit action record (no payout triggered!)
    await supabaseAdmin.from('harepay_escrow_actions').insert({
      order_id: order.id,
      action_type: 'payment_held',
      amount_minor: heldAmountMinor,
      currency,
      provider_ref: paymentIntentId,
      status: 'completed',
      reason: 'Payment confirmed via HarePay webhook; funds held awaiting buyer delivery confirmation.',
      metadata: {
        event_id: eventId,
        checkout_id: checkoutId,
        payout_triggered: false,
      },
      created_at: now,
    });

    // Mirror to legacy escrow_transactions table if present
    const { error: escrowErr } = await supabaseAdmin
      .from('escrow_transactions')
      .insert({
        order_id: order.id,
        amount: heldAmountMinor / 100,
        status: 'held',
        paystack_transaction_id: paymentIntentId ?? checkoutId ?? eventId,
        held_at: now,
        created_at: now,
      });

    if (escrowErr) {
      console.warn('[harepay-webhook] Non-fatal: escrow_transactions mirror insert failed:', escrowErr.message);
    }

    console.log(
      `[harepay-webhook] Order ${order.id} recorded as PAID_HELD (${heldAmountMinor} ${currency} minor). Payout deferred.`
    );

    return {
      duplicate: false,
      handled: true,
      eventId,
      eventType,
      orderId: order.id,
      note: 'Recorded as PAID_HELD; no payout initiated.',
    };
  }

  private static async handlePaymentIntentFailed(
    eventId: string,
    eventType: string,
    obj: Record<string, unknown>
  ): Promise<HarePayWebhookProcessResult> {
    const metadata = extractMetadata(obj);
    const metaOrderId = typeof metadata.order_id === 'string' ? metadata.order_id : null;
    const paymentIntentId = typeof obj.id === 'string' ? obj.id : null;

    if (!metaOrderId) {
      return { duplicate: false, handled: true, eventId, eventType, note: 'No order_id in metadata' };
    }

    await supabaseAdmin.from('harepay_escrow_actions').insert({
      order_id: metaOrderId,
      action_type: 'payment_failed',
      provider_ref: paymentIntentId,
      status: 'failed',
      reason: `Payment failed (${eventType})`,
      metadata: { event_id: eventId },
      created_at: new Date().toISOString(),
    });

    return { duplicate: false, handled: true, eventId, eventType, orderId: metaOrderId };
  }

  private static async handleRefundLifecycle(
    eventId: string,
    eventType: string,
    obj: Record<string, unknown>
  ): Promise<HarePayWebhookProcessResult> {
    const refundId = typeof obj.id === 'string' ? obj.id : null;
    const mappedStatus =
      eventType === 'refund.completed'
        ? 'completed'
        : eventType === 'refund.rejected'
          ? 'failed'
          : 'pending';

    if (refundId) {
      const { data: existing } = await supabaseAdmin
        .from('harepay_escrow_actions')
        .select('id, order_id, amount_minor, metadata')
        .eq('provider_ref', refundId)
        .maybeSingle();

      if (!existing) {
        return {
          duplicate: false,
          handled: true,
          eventId,
          eventType,
          note: `No escrow action found for refund ${refundId}`,
        };
      }

      const existingMetadata =
        existing.metadata && typeof existing.metadata === 'object' && !Array.isArray(existing.metadata)
          ? (existing.metadata as Record<string, unknown>)
          : {};

      const mergedMetadata: Record<string, unknown> = {
        ...existingMetadata,
        last_webhook_event_id: eventId,
        last_event_type: eventType,
        ...(typeof obj.status === 'string' ? { harepay_status: obj.status } : {}),
      };

      await supabaseAdmin
        .from('harepay_escrow_actions')
        .update({
          status: mappedStatus,
          metadata: mergedMetadata,
        })
        .eq('id', existing.id);

      // If HarePay rejected the refund, roll back refunded_amount_minor and derive accurate state
      if (eventType === 'refund.rejected' && existing.order_id && existing.amount_minor) {
        const { data: order } = await supabaseAdmin
          .from('orders')
          .select('harepay_refunded_amount_minor, harepay_held_amount_minor, harepay_released_amount_minor, harepay_dispute_hold')
          .eq('id', existing.order_id)
          .maybeSingle();

        if (order) {
          const nextRefunded = Math.max(
            0,
            Number(order.harepay_refunded_amount_minor ?? 0) - Number(existing.amount_minor)
          );
          const nextEscrowState = deriveEscrowState({
            heldMinor: Number(order.harepay_held_amount_minor ?? 0),
            releasedMinor: Number(order.harepay_released_amount_minor ?? 0),
            refundedMinor: nextRefunded,
            disputeHold: Boolean(order.harepay_dispute_hold),
          });
          await supabaseAdmin
            .from('orders')
            .update({
              harepay_refunded_amount_minor: nextRefunded,
              harepay_escrow_state: nextEscrowState,
              updated_at: new Date().toISOString(),
            })
            .eq('id', existing.order_id);
        }
      }

      return {
        duplicate: false,
        handled: true,
        eventId,
        eventType,
        orderId: existing.order_id,
      };
    }

    return { duplicate: false, handled: true, eventId, eventType, note: 'No refund id on payload' };
  }

  private static async handlePayoutLifecycle(
    eventId: string,
    eventType: string,
    obj: Record<string, unknown>
  ): Promise<HarePayWebhookProcessResult> {
    const payoutId = typeof obj.id === 'string' ? obj.id : null;
    const mappedStatus =
      eventType === 'payout.failed' || eventType === 'payout.returned'
        ? 'failed'
        : eventType === 'payout.created' || eventType === 'payout.held'
          ? 'pending'
          : 'completed';

    if (payoutId) {
      const { data: existing } = await supabaseAdmin
        .from('harepay_escrow_actions')
        .select('id, order_id, metadata')
        .eq('provider_ref', payoutId)
        .maybeSingle();

      if (!existing) {
        return {
          duplicate: false,
          handled: true,
          eventId,
          eventType,
          note: `No escrow action found for payout ${payoutId}`,
        };
      }

      const existingMetadata =
        existing.metadata && typeof existing.metadata === 'object' && !Array.isArray(existing.metadata)
          ? (existing.metadata as Record<string, unknown>)
          : {};

      const mergedMetadata: Record<string, unknown> = {
        ...existingMetadata,
        last_webhook_event_id: eventId,
        last_event_type: eventType,
        ...(typeof obj.status === 'string' ? { harepay_status: obj.status } : {}),
        ...(typeof obj.failure_code === 'string' ? { failure_code: obj.failure_code } : {}),
        ...(typeof obj.failure_retryable === 'boolean'
          ? { failure_retryable: obj.failure_retryable }
          : {}),
        ...(typeof obj.failure_reason === 'string' ? { failure_reason: obj.failure_reason } : {}),
      };

      await supabaseAdmin
        .from('harepay_escrow_actions')
        .update({
          status: mappedStatus,
          metadata: mergedMetadata,
        })
        .eq('id', existing.id);

      return {
        duplicate: false,
        handled: true,
        eventId,
        eventType,
        orderId: existing.order_id,
      };
    }

    return { duplicate: false, handled: true, eventId, eventType, note: 'No payout id on payload' };
  }
}
