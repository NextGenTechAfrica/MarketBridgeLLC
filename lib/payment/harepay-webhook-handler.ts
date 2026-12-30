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
      // Do not fail silently if table is missing during test-mode setup before migration runs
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

      case 'payout.completed':
      case 'payout.succeeded':
      case 'payout.failed':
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
      amount: number | null;
      total_amount: number | null;
    } | null = null;

    if (metaOrderId) {
      const { data } = await supabaseAdmin
        .from('orders')
        .select('id, status, harepay_escrow_state, harepay_held_amount_minor, amount, total_amount')
        .eq('id', metaOrderId)
        .maybeSingle();
      order = data;
    }

    if (!order && checkoutId) {
      const { data } = await supabaseAdmin
        .from('orders')
        .select('id, status, harepay_escrow_state, harepay_held_amount_minor, amount, total_amount')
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

    const fallbackMajor = order.total_amount ?? order.amount ?? 0;
    const heldAmountMinor = extractAmountMinor(obj) ?? Math.round(fallbackMajor * 100);
    const currency = extractCurrency(obj);
    const now = new Date().toISOString();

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
      const { data: action } = await supabaseAdmin
        .from('harepay_escrow_actions')
        .update({
          status: mappedStatus,
          metadata: { last_webhook_event_id: eventId, last_event_type: eventType },
        })
        .eq('provider_ref', refundId)
        .select('order_id, amount_minor')
        .maybeSingle();

      // If HarePay rejected the refund, roll back refunded_amount_minor conservatively
      if (eventType === 'refund.rejected' && action?.order_id && action?.amount_minor) {
        const { data: order } = await supabaseAdmin
          .from('orders')
          .select('harepay_refunded_amount_minor, harepay_held_amount_minor, harepay_released_amount_minor, harepay_dispute_hold')
          .eq('id', action.order_id)
          .maybeSingle();

        if (order) {
          const nextRefunded = Math.max(
            0,
            Number(order.harepay_refunded_amount_minor ?? 0) - Number(action.amount_minor)
          );
          await supabaseAdmin
            .from('orders')
            .update({
              harepay_refunded_amount_minor: nextRefunded,
              harepay_escrow_state: order.harepay_dispute_hold ? 'DISPUTED_HOLD' : 'PAID_HELD',
              updated_at: new Date().toISOString(),
            })
            .eq('id', action.order_id);
        }
      }

      return {
        duplicate: false,
        handled: true,
        eventId,
        eventType,
        orderId: action?.order_id,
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
      eventType === 'payout.failed' ? 'failed' : 'completed';

    if (payoutId) {
      const { data: action } = await supabaseAdmin
        .from('harepay_escrow_actions')
        .update({
          status: mappedStatus,
          metadata: { last_webhook_event_id: eventId, last_event_type: eventType },
        })
        .eq('provider_ref', payoutId)
        .select('order_id')
        .maybeSingle();

      return {
        duplicate: false,
        handled: true,
        eventId,
        eventType,
        orderId: action?.order_id,
      };
    }

    return { duplicate: false, handled: true, eventId, eventType, note: 'No payout id on payload' };
  }
}
