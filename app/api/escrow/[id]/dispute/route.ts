import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { getAuthenticatedUser } from '@/lib/payment/harepay-auth';
import { EscrowStage } from '@/lib/escrow/state-machine';

// ─── Types ────────────────────────────────────────────────────────────────────

interface DisputeRequestBody {
  reason: string;
  description: string;
  evidenceUrls?: string[];
}

const VALID_DISPUTE_STATES: string[] = [
  EscrowStage.PAYMENT_HELD,
  EscrowStage.IN_TRANSIT,
  EscrowStage.DELIVERED,
];

// ─── Route ────────────────────────────────────────────────────────────────────

// POST /api/escrow/[id]/dispute
export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id: orderId } = await params;

    // ── 0. Authenticate caller via Supabase session cookie ────────────────
    const user = await getAuthenticatedUser();
    if (!user) {
      return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
    }

    // ── Parse body ────────────────────────────────────────────────────────
    let body: DisputeRequestBody;
    try {
      body = (await req.json()) as DisputeRequestBody;
    } catch {
      return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
    }

    const { reason, description, evidenceUrls = [] } = body;

    if (!reason || typeof reason !== 'string' || reason.trim().length < 3) {
      return NextResponse.json({ error: 'reason is required' }, { status: 400 });
    }
    if (!description || typeof description !== 'string' || description.trim().length < 5) {
      return NextResponse.json({ error: 'description is required' }, { status: 400 });
    }

    const safeEvidenceUrls = Array.isArray(evidenceUrls)
      ? evidenceUrls.filter((u): u is string => {
          if (typeof u !== 'string') return false;
          try {
            return new URL(u).protocol === 'https:';
          } catch {
            return false;
          }
        })
      : [];

    // ── 1. Fetch order with escrow transaction ─────────────────────────────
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
      payment_provider?: string | null;
      harepay_currency?: string | null;
      escrow_transactions: Array<{ id: string; status: string }>;
    };

    // ── 2. Authorization: only buyer, seller, or admin can raise a dispute ─
    const isParty =
      typedOrder.buyer_id === user.id ||
      typedOrder.seller_id === user.id ||
      user.isAdmin;
    if (!isParty) {
      return NextResponse.json(
        { error: 'Only the buyer or seller can raise a dispute on this order' },
        { status: 403 }
      );
    }

    // ── 3. State validation ───────────────────────────────────────────────
    if (!VALID_DISPUTE_STATES.includes(typedOrder.status)) {
      return NextResponse.json(
        {
          error: `Cannot dispute from status "${typedOrder.status}". Valid states: ${VALID_DISPUTE_STATES.join(', ')}`,
        },
        { status: 400 }
      );
    }

    // ── 4. Find least-busy admin to assign ───────────────────────────────
    const assignedAdmin = await findLeastBusyAdmin();

    // ── 5. Create dispute record ──────────────────────────────────────────
    const now = new Date().toISOString();
    const disputeDeadline = new Date(
      Date.now() + 7 * 24 * 60 * 60 * 1000
    ).toISOString(); // 7 days

    const { data: dispute, error: disputeErr } = await supabaseAdmin
      .from('disputes')
      .insert({
        order_id: orderId,
        raised_by: user.id,
        reason: reason.trim(),
        description: description.trim(),
        evidence_urls: safeEvidenceUrls,
        status: 'open',
        assigned_admin: assignedAdmin,
        deadline: disputeDeadline,
        created_at: now,
      })
      .select()
      .single();

    if (disputeErr || !dispute) {
      console.error('Failed to create dispute:', disputeErr);
      return NextResponse.json(
        { error: 'Failed to create dispute record' },
        { status: 500 }
      );
    }

    const typedDispute = dispute as { id: string };

    // ── 6. Freeze escrow funds ────────────────────────────────────────────
    const escrowTx = typedOrder.escrow_transactions?.[0];
    if (escrowTx) {
      await supabaseAdmin
        .from('escrow_transactions')
        .update({ status: 'frozen' })
        .eq('id', escrowTx.id);
    }

    // ── 7. Update order status AND activate HarePay payout hold ───────────
    const { error: orderUpdateErr } = await supabaseAdmin
      .from('orders')
      .update({
        status: EscrowStage.DISPUTED,
        dispute_id: typedDispute.id,
        harepay_dispute_hold: true,
        harepay_dispute_hold_reason: reason.trim().slice(0, 500),
        harepay_escrow_state: 'DISPUTED_HOLD',
        updated_at: now,
      })
      .eq('id', orderId);

    if (orderUpdateErr) {
      console.error('Failed to activate dispute hold on order:', orderUpdateErr);
      return NextResponse.json(
        { error: 'Dispute created but failed to lock order payout hold' },
        { status: 500 }
      );
    }

    if (typedOrder.payment_provider === 'harepay') {
      await supabaseAdmin.from('harepay_escrow_actions').insert({
        order_id: orderId,
        actor_id: user.id,
        action_type: 'dispute_hold_placed',
        currency: (typedOrder.harepay_currency || 'NGN').toUpperCase(),
        status: 'completed',
        reason: reason.trim().slice(0, 500),
        metadata: { dispute_id: typedDispute.id, source: 'dispute_route' },
        created_at: now,
      });
    }

    // ── 8. Notify all parties ─────────────────────────────────────────────
    const notifications = [
      {
        user_id: typedOrder.buyer_id,
        type: 'dispute_opened',
        message: `A dispute has been opened for order #${orderId}. An admin will review within 7 days.`,
        read: false,
        created_at: now,
      },
      {
        user_id: typedOrder.seller_id,
        type: 'dispute_opened',
        message: `A dispute has been raised on order #${orderId}. Please submit your evidence within 7 days.`,
        read: false,
        created_at: now,
      },
    ];

    if (assignedAdmin) {
      notifications.push({
        user_id: assignedAdmin,
        type: 'dispute_assigned',
        message: `New dispute assigned to you: order #${orderId}. Deadline: ${new Date(disputeDeadline).toLocaleDateString()}.`,
        read: false,
        created_at: now,
      });
    }

    await supabaseAdmin.from('notifications').insert(notifications);

    return NextResponse.json({
      success: true,
      message: 'Dispute filed successfully. Funds have been frozen pending review.',
      disputeId: typedDispute.id,
      deadline: disputeDeadline,
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.error('Dispute Escrow Error:', error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Finds the active admin with the fewest open disputes assigned to them.
 * Returns null if no admins are available.
 */
async function findLeastBusyAdmin(): Promise<string | null> {
  const { data: admins } = await supabaseAdmin
    .from('users')
    .select('id')
    .in('role', ['admin', 'operations'])
    .eq('active', true);

  if (!admins || admins.length === 0) return null;

  // Count open disputes per admin
  const { data: openDisputes } = await supabaseAdmin
    .from('disputes')
    .select('assigned_admin')
    .eq('status', 'open')
    .not('assigned_admin', 'is', null);

  const countMap: Record<string, number> = {};
  (openDisputes ?? []).forEach((d: { assigned_admin: string | null }) => {
    if (d.assigned_admin) {
      countMap[d.assigned_admin] = (countMap[d.assigned_admin] ?? 0) + 1;
    }
  });

  let minAdmin = (admins[0] as { id: string }).id;
  let minCount = countMap[minAdmin] ?? 0;

  for (const admin of admins as Array<{ id: string }>) {
    const count = countMap[admin.id] ?? 0;
    if (count < minCount) {
      minCount = count;
      minAdmin = admin.id;
    }
  }

  return minAdmin;
}
