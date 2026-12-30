/**
 * POST /api/payments/harepay/escrow/[id]/refund
 *
 * Admin-only endpoint to request a full or partial refund via HarePay:
 * POST /v1/payment_intents/{id}/refund
 *
 * HarePay responds with HTTP 202 Accepted and refund status "pending".
 * Final status updates arrive via refund.completed / refund.rejected webhooks.
 */

import { NextResponse } from 'next/server';
import { z } from 'zod';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { harePayClient, HarePayError } from '@/lib/payment/harepay';
import {
  computeRemainingHeldMinor,
  deriveEscrowState,
  getAuthenticatedUser,
} from '@/lib/payment/harepay-auth';
import { EscrowStage } from '@/lib/escrow/state-machine';

export const dynamic = 'force-dynamic';

const refundSchema = z.object({
  /** Optional partial refund amount in minor units (e.g. kobo). Defaults to remaining held balance. */
  amountMinor: z.number().int().positive().optional(),
  reason: z.string().min(3).max(500),
  idempotencyKey: z.string().min(1).max(128).optional(),
});

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await getAuthenticatedUser();
    if (!user) {
      return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
    }
    if (!user.isAdmin) {
      return NextResponse.json(
        { error: 'Only platform admins can initiate refunds' },
        { status: 403 }
      );
    }

    const { id: orderId } = await params;

    let json: unknown;
    try {
      json = await req.json();
    } catch {
      return NextResponse.json({ error: 'Invalid JSON request body' }, { status: 400 });
    }

    const parsed = refundSchema.safeParse(json);
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Validation failed', details: parsed.error.flatten().fieldErrors },
        { status: 400 }
      );
    }

    const { amountMinor, reason, idempotencyKey } = parsed.data;

    const { data: order, error: orderErr } = await supabaseAdmin
      .from('orders')
      .select(
        'id, payment_provider, status, harepay_payment_intent_id, harepay_dispute_hold, harepay_held_amount_minor, harepay_released_amount_minor, harepay_refunded_amount_minor, harepay_currency'
      )
      .eq('id', orderId)
      .maybeSingle();

    if (orderErr || !order) {
      return NextResponse.json({ error: 'Order not found' }, { status: 404 });
    }

    if (order.payment_provider !== 'harepay') {
      return NextResponse.json(
        { error: 'Order is not a HarePay order' },
        { status: 400 }
      );
    }

    if (!order.harepay_payment_intent_id) {
      return NextResponse.json(
        { error: 'Order has no harepay_payment_intent_id recorded — cannot refund' },
        { status: 422 }
      );
    }

    const remainingMinor = computeRemainingHeldMinor(order);
    if (remainingMinor <= 0) {
      return NextResponse.json(
        { error: 'No remaining held balance available to refund' },
        { status: 400 }
      );
    }

    const refundAmountMinor = amountMinor ?? remainingMinor;
    if (refundAmountMinor > remainingMinor) {
      return NextResponse.json(
        {
          error: `Requested refund (${refundAmountMinor}) exceeds remaining held balance (${remainingMinor}).`,
        },
        { status: 400 }
      );
    }

    const currency = (order.harepay_currency || 'NGN').toUpperCase();
    const isPartial = refundAmountMinor < remainingMinor;
    const idemKey =
      idempotencyKey ??
      harePayClient.generateIdempotencyKey(
        'refund',
        `${orderId}-${Number(order.harepay_refunded_amount_minor ?? 0)}-${refundAmountMinor}`
      );

    // Call HarePay POST /v1/payment_intents/{id}/refund (expects 202 Accepted)
    const { data: refund, status: httpStatus, idempotentReplayed } =
      await harePayClient.refundPaymentIntent(
        order.harepay_payment_intent_id,
        {
          amount: refundAmountMinor,
          reason,
        },
        idemKey
      );

    const nextRefundedMinor =
      Number(order.harepay_refunded_amount_minor ?? 0) + refundAmountMinor;
    const nextEscrowState = deriveEscrowState({
      heldMinor: Number(order.harepay_held_amount_minor ?? 0),
      releasedMinor: Number(order.harepay_released_amount_minor ?? 0),
      refundedMinor: nextRefundedMinor,
      disputeHold: nextRefundedMinor < Number(order.harepay_held_amount_minor ?? 0) && Boolean(order.harepay_dispute_hold),
    });

    const nextOrderStatus =
      nextEscrowState === 'REFUNDED' ? EscrowStage.REFUNDED : order.status;

    const now = new Date().toISOString();

    await supabaseAdmin
      .from('orders')
      .update({
        status: nextOrderStatus,
        harepay_refunded_amount_minor: nextRefundedMinor,
        harepay_escrow_state: nextEscrowState,
        refund_reason: reason,
        refunded_at: nextEscrowState === 'REFUNDED' ? now : undefined,
        updated_at: now,
      })
      .eq('id', orderId);

    await supabaseAdmin.from('harepay_escrow_actions').insert({
      order_id: orderId,
      actor_id: user.id,
      action_type: isPartial ? 'partial_refund' : 'full_refund',
      amount_minor: refundAmountMinor,
      currency,
      idempotency_key: idemKey,
      provider_ref: typeof refund?.id === 'string' ? refund.id : null,
      status: refund?.status === 'completed' ? 'completed' : 'pending',
      reason,
      metadata: {
        harepay_http_status: httpStatus,
        harepay_status: refund?.status ?? 'pending',
        idempotent_replayed: idempotentReplayed,
      },
      created_at: now,
    });

    return NextResponse.json(
      {
        success: true,
        orderId,
        refundType: isPartial ? 'partial' : 'full',
        refundedAmountMinor: refundAmountMinor,
        totalRefundedMinor: nextRefundedMinor,
        remainingHeldMinor: Math.max(
          0,
          Number(order.harepay_held_amount_minor ?? 0) -
            Number(order.harepay_released_amount_minor ?? 0) -
            nextRefundedMinor
        ),
        escrowState: nextEscrowState,
        refundId: refund?.id ?? null,
        refundStatus: refund?.status ?? 'pending',
        idempotencyKey: idemKey,
        idempotentReplayed,
      },
      { status: httpStatus === 202 ? 202 : 200 }
    );
  } catch (error) {
    if (error instanceof HarePayError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.status >= 400 && error.status < 600 ? error.status : 502 }
      );
    }
    console.error('[harepay-refund] Error:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Internal server error' },
      { status: 500 }
    );
  }
}
