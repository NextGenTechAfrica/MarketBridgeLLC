/**
 * POST /api/payments/harepay/escrow/[id]/confirm-delivery
 *
 * Buyer confirms delivery for a HarePay order whose funds are currently held (PAID_HELD).
 * Records `delivery_confirmed_at` and updates `orders.status` to `delivered`.
 * Releases are performed explicitly via POST /api/payments/harepay/escrow/[id]/release
 * so dispute holds and partial releases stay strictly enforced.
 */

import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { getAuthenticatedUser } from '@/lib/payment/harepay-auth';
import { EscrowStage } from '@/lib/escrow/state-machine';

export const dynamic = 'force-dynamic';

export async function POST(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await getAuthenticatedUser();
    if (!user) {
      return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
    }

    const { id: orderId } = await params;

    const { data: order, error: orderErr } = await supabaseAdmin
      .from('orders')
      .select('id, buyer_id, payment_provider, harepay_escrow_state, harepay_dispute_hold, status, delivery_confirmed_at')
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

    if (order.buyer_id !== user.id && !user.isAdmin) {
      return NextResponse.json(
        { error: 'Only the buyer can confirm delivery' },
        { status: 403 }
      );
    }

    if (order.harepay_dispute_hold) {
      return NextResponse.json(
        { error: 'Order is under a dispute hold. Delivery confirmation is blocked until admin review.' },
        { status: 409 }
      );
    }

    if (order.harepay_escrow_state !== 'PAID_HELD' && order.harepay_escrow_state !== 'PARTIALLY_RELEASED') {
      return NextResponse.json(
        {
          error: `Cannot confirm delivery from HarePay escrow state "${order.harepay_escrow_state}".`,
        },
        { status: 400 }
      );
    }

    const now = new Date().toISOString();

    const { error: updateErr } = await supabaseAdmin
      .from('orders')
      .update({
        status: EscrowStage.DELIVERED,
        delivery_confirmed_at: order.delivery_confirmed_at ?? now,
        updated_at: now,
      })
      .eq('id', orderId);

    if (updateErr) {
      throw updateErr;
    }

    await supabaseAdmin.from('harepay_escrow_actions').insert({
      order_id: orderId,
      actor_id: user.id,
      action_type: 'delivery_confirmed',
      status: 'completed',
      reason: 'Buyer confirmed delivery; funds are now eligible for release.',
      created_at: now,
    });

    return NextResponse.json({
      success: true,
      orderId,
      status: EscrowStage.DELIVERED,
      escrowState: order.harepay_escrow_state,
      deliveryConfirmedAt: order.delivery_confirmed_at ?? now,
      message: 'Delivery confirmed. Order is ready for seller payout release.',
    });
  } catch (error) {
    console.error('[harepay-confirm-delivery] Error:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Internal server error' },
      { status: 500 }
    );
  }
}
