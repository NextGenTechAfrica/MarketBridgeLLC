import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { harePayClient, HarePayError } from '@/lib/payment/harepay';
import {
  computeRemainingHeldMinor,
  deriveEscrowState,
  getAuthenticatedUser,
} from '@/lib/payment/harepay-auth';
import { EscrowStage } from '@/lib/escrow/state-machine';

// ─── Types ────────────────────────────────────────────────────────────────────

interface RefundRequestBody {
  reason: string;
  amountMinor?: number;
  idempotencyKey?: string;
}

const VALID_REFUND_STATES: string[] = [
  EscrowStage.PAYMENT_HELD,
  EscrowStage.DISPUTED,
  EscrowStage.IN_TRANSIT,
];

// ─── Route ────────────────────────────────────────────────────────────────────

// POST /api/escrow/[id]/refund (HarePay)
export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id: orderId } = await params;

    const user = await getAuthenticatedUser();
    if (!user) {
      return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
    }
    if (!user.isAdmin) {
      return NextResponse.json(
        { error: 'Only platform admins can process refunds' },
        { status: 403 }
      );
    }

    let body: RefundRequestBody;
    try {
      body = (await req.json()) as RefundRequestBody;
    } catch {
      return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
    }

    const { reason, amountMinor, idempotencyKey } = body;
    if (!reason) {
      return NextResponse.json({ error: 'reason is required' }, { status: 400 });
    }

    const { data: order, error: orderErr } = await supabaseAdmin
      .from('orders')
      .select('*, escrow_transactions(*)')
      .eq('id', orderId)
      .single();

    if (orderErr || !order) {
      return NextResponse.json({ error: 'Order not found' }, { status: 404 });
    }

    const typedOrder = order as {
      id: string;
      status: string;
      buyer_id: string;
      seller_id: string;
      amount?: number;
      amount_paid?: number;
      harepay_payment_intent_id?: string | null;
      harepay_held_amount_minor?: number | null;
      harepay_released_amount_minor?: number | null;
      harepay_refunded_amount_minor?: number | null;
      harepay_currency?: string | null;
      harepay_dispute_hold?: boolean | null;
      escrow_transactions: Array<{ id: string; status: string }>;
    };

    if (!VALID_REFUND_STATES.includes(typedOrder.status)) {
      return NextResponse.json(
        {
          error: `Cannot refund from status "${typedOrder.status}". Valid states: ${VALID_REFUND_STATES.join(', ')}`,
        },
        { status: 400 }
      );
    }

    const escrowTx = typedOrder.escrow_transactions?.[0];
    if (!escrowTx || !['held', 'frozen'].includes(escrowTx.status)) {
      return NextResponse.json(
        { error: 'No held or frozen escrow funds found for this order' },
        { status: 400 }
      );
    }

    if (!typedOrder.harepay_payment_intent_id) {
      return NextResponse.json(
        { error: 'No HarePay payment_intent_id found on order — cannot process refund' },
        { status: 422 }
      );
    }

    const fallbackMinor = Math.round((typedOrder.amount_paid ?? typedOrder.amount ?? 0) * 100);
    const heldMinor = Number(typedOrder.harepay_held_amount_minor ?? 0);
    const remainingMinor =
      heldMinor > 0 ? computeRemainingHeldMinor(typedOrder) : fallbackMinor;
    const refundAmountMinor = amountMinor ?? remainingMinor;

    if (refundAmountMinor <= 0 || refundAmountMinor > remainingMinor) {
      return NextResponse.json(
        { error: `Invalid refund amount (${refundAmountMinor}). Remaining held: ${remainingMinor}.` },
        { status: 400 }
      );
    }

    const currency = (typedOrder.harepay_currency || 'NGN').toUpperCase();
    const isPartial = refundAmountMinor < remainingMinor;
    const idemKey =
      idempotencyKey ??
      harePayClient.generateIdempotencyKey(
        'refund',
        `${orderId}-${Number(typedOrder.harepay_refunded_amount_minor ?? 0)}-${refundAmountMinor}`
      );

    // Execute HarePay refund (returns 202 Accepted with status: "pending")
    const { data: refund, status: httpStatus, idempotentReplayed } =
      await harePayClient.refundPaymentIntent(
        typedOrder.harepay_payment_intent_id,
        {
          amount: refundAmountMinor,
          reason: `Refund for order #${orderId}: ${reason}`,
        },
        idemKey
      );

    const nextRefundedMinor =
      Number(typedOrder.harepay_refunded_amount_minor ?? 0) + refundAmountMinor;
    const nextEscrowState = deriveEscrowState({
      heldMinor: heldMinor > 0 ? heldMinor : refundAmountMinor,
      releasedMinor: Number(typedOrder.harepay_released_amount_minor ?? 0),
      refundedMinor: nextRefundedMinor,
      disputeHold:
        nextRefundedMinor < (heldMinor > 0 ? heldMinor : refundAmountMinor) &&
        Boolean(typedOrder.harepay_dispute_hold),
    });
    const now = new Date().toISOString();
    const refundRef = typeof refund?.id === 'string' ? refund.id : null;

    await supabaseAdmin
      .from('escrow_transactions')
      .update({
        status: nextEscrowState === 'REFUNDED' ? 'refunded' : escrowTx.status,
        refund_reference: refundRef,
        refunded_at: nextEscrowState === 'REFUNDED' ? now : undefined,
      })
      .eq('id', escrowTx.id);

    await supabaseAdmin
      .from('orders')
      .update({
        status: nextEscrowState === 'REFUNDED' ? EscrowStage.REFUNDED : typedOrder.status,
        payment_provider: 'harepay',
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
      provider_ref: refundRef,
      status: refund?.status === 'completed' ? 'completed' : 'pending',
      reason,
      metadata: {
        harepay_http_status: httpStatus,
        harepay_status: refund?.status ?? 'pending',
        idempotent_replayed: idempotentReplayed,
      },
      created_at: now,
    });

    const displayAmount = refundAmountMinor / 100;
    await Promise.allSettled([
      supabaseAdmin.from('notifications').insert({
        user_id: typedOrder.buyer_id,
        type: 'refund_processed',
        message: `Your refund of ₦${displayAmount.toLocaleString()} for order #${orderId} has been initiated via HarePay.`,
        read: false,
        created_at: now,
      }),
      supabaseAdmin.from('notifications').insert({
        user_id: typedOrder.seller_id,
        type: 'order_refunded',
        message: `Order #${orderId} has a refund initiated to the buyer. Reason: ${reason}`,
        read: false,
        created_at: now,
      }),
    ]);

    return NextResponse.json(
      {
        success: true,
        message: 'Refund initiated via HarePay',
        refundId: refundRef,
        refundStatus: refund?.status ?? 'pending',
        escrowState: nextEscrowState,
        idempotencyKey: idemKey,
        idempotentReplayed,
      },
      { status: httpStatus === 202 ? 202 : 200 }
    );
  } catch (error: unknown) {
    if (error instanceof HarePayError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.status >= 400 && error.status < 600 ? error.status : 502 }
      );
    }
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.error('Refund Escrow Error:', error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
