/**
 * POST /api/payments/harepay/escrow/[id]/hold
 *
 * Admin-only endpoint to place or lift a manual dispute hold on a HarePay order.
 * When `hold: true`, payouts and releases are blocked until an admin lifts the hold
 * or issues a refund.
 */

import { NextResponse } from 'next/server';
import { z } from 'zod';
import { supabaseAdmin } from '@/lib/supabase/admin';
import {
  deriveEscrowState,
  getAuthenticatedUser,
} from '@/lib/payment/harepay-auth';
import { EscrowStage } from '@/lib/escrow/state-machine';

export const dynamic = 'force-dynamic';

const holdSchema = z.object({
  hold: z.boolean(),
  reason: z.string().min(3).max(500),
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
        { error: 'Only platform admins can place or lift manual dispute holds' },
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

    const parsed = holdSchema.safeParse(json);
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Validation failed', details: parsed.error.flatten().fieldErrors },
        { status: 400 }
      );
    }

    const { hold, reason } = parsed.data;

    const { data: order, error: orderErr } = await supabaseAdmin
      .from('orders')
      .select(
        'id, payment_provider, status, harepay_held_amount_minor, harepay_released_amount_minor, harepay_refunded_amount_minor, harepay_currency, delivery_confirmed_at'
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

    const nextEscrowState = deriveEscrowState({
      heldMinor: Number(order.harepay_held_amount_minor ?? 0),
      releasedMinor: Number(order.harepay_released_amount_minor ?? 0),
      refundedMinor: Number(order.harepay_refunded_amount_minor ?? 0),
      disputeHold: hold,
    });

    const nextOrderStatus = hold
      ? EscrowStage.DISPUTED
      : order.delivery_confirmed_at
        ? EscrowStage.DELIVERED
        : EscrowStage.PAYMENT_HELD;

    const now = new Date().toISOString();

    const { error: updateErr } = await supabaseAdmin
      .from('orders')
      .update({
        status: nextOrderStatus,
        harepay_dispute_hold: hold,
        harepay_dispute_hold_reason: hold ? reason : null,
        harepay_escrow_state: nextEscrowState,
        updated_at: now,
      })
      .eq('id', orderId);

    if (updateErr) {
      throw updateErr;
    }

    await supabaseAdmin
      .from('escrow_transactions')
      .update({ status: hold ? 'frozen' : 'held' })
      .eq('order_id', orderId);

    await supabaseAdmin.from('harepay_escrow_actions').insert({
      order_id: orderId,
      actor_id: user.id,
      action_type: hold ? 'dispute_hold_placed' : 'dispute_hold_released',
      currency: order.harepay_currency ?? 'NGN',
      status: 'completed',
      reason,
      created_at: now,
    });

    return NextResponse.json({
      success: true,
      orderId,
      disputeHold: hold,
      escrowState: nextEscrowState,
      orderStatus: nextOrderStatus,
      reason,
    });
  } catch (error) {
    console.error('[harepay-hold] Error:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Internal server error' },
      { status: 500 }
    );
  }
}
