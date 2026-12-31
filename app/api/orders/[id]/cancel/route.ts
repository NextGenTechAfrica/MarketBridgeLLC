import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { getAuthenticatedUser } from '@/lib/payment/harepay-auth';

export const dynamic = 'force-dynamic';

const CANCELLABLE_UNPAID_STATUSES = new Set([
  'pending',
  'pending_verification',
  'awaiting_payment',
]);

/**
 * POST /api/orders/[id]/cancel
 *
 * Allows the buyer, seller, or an admin to cancel an order before payment settles.
 * Orders whose funds are already held in HarePay escrow (PAID_HELD) cannot be
 * unilaterally cancelled without a refund/dispute flow so money is never stranded.
 */
export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await getAuthenticatedUser();
    if (!user) {
      return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
    }

    const { id: orderId } = await params;

    let reason = 'Cancelled by user';
    try {
      const text = await req.text();
      if (text) {
        const body = JSON.parse(text) as { reason?: string };
        if (typeof body?.reason === 'string' && body.reason.trim()) {
          reason = body.reason.trim().slice(0, 500);
        }
      }
    } catch {
      // Optional body — default reason applies
    }

    const { data: order, error: fetchErr } = await supabaseAdmin
      .from('orders')
      .select('id, buyer_id, seller_id, status, payment_provider, harepay_escrow_state')
      .eq('id', orderId)
      .maybeSingle();

    if (fetchErr) {
      console.error('[POST /api/orders/[id]/cancel] Fetch error:', fetchErr);
      return NextResponse.json({ error: fetchErr.message }, { status: 500 });
    }

    if (!order) {
      return NextResponse.json({ error: 'Order not found' }, { status: 404 });
    }

    const isAllowed =
      order.buyer_id === user.id ||
      order.seller_id === user.id ||
      user.isAdmin;

    if (!isAllowed) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    if (order.status === 'cancelled') {
      return NextResponse.json({
        success: true,
        orderId,
        status: 'cancelled',
        message: 'Order is already cancelled.',
      });
    }

    if (order.status === 'completed' || order.status === 'refunded') {
      return NextResponse.json(
        { error: `Cannot cancel an order that is already "${order.status}".` },
        { status: 400 }
      );
    }

    // Protect held escrow funds — require refund/dispute instead of silent cancellation
    if (!CANCELLABLE_UNPAID_STATUSES.has(order.status)) {
      return NextResponse.json(
        {
          error:
            'Payment is already held in escrow. Please open a dispute or contact support to request a HarePay refund.',
        },
        { status: 409 }
      );
    }

    const now = new Date().toISOString();

    const { error: updateErr } = await supabaseAdmin
      .from('orders')
      .update({
        status: 'cancelled',
        updated_at: now,
      })
      .eq('id', orderId);

    if (updateErr) {
      console.error('[POST /api/orders/[id]/cancel] Update error:', updateErr);
      return NextResponse.json({ error: updateErr.message }, { status: 500 });
    }

    return NextResponse.json({
      success: true,
      orderId,
      status: 'cancelled',
      reason,
      message: 'Order cancelled successfully.',
    });
  } catch (err) {
    console.error('[POST /api/orders/[id]/cancel] Unexpected error:', err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Internal server error' },
      { status: 500 }
    );
  }
}
