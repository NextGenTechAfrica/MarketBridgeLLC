import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { harePayClient, HarePayError } from '@/lib/payment/harepay';
import {
  computeRemainingHeldMinor,
  deriveEscrowState,
  getAuthenticatedUser,
} from '@/lib/payment/harepay-auth';
import { EscrowStage, canTransition } from '@/lib/escrow/state-machine';
import { rateLimit } from '@/lib/rate-limit';

// ─── Types ────────────────────────────────────────────────────────────────────

interface ReleaseRequestBody {
  amountMinor?: number;
  reason?: string;
  idempotencyKey?: string;
}

interface OrderRow {
  id: string;
  status: string;
  buyer_id: string;
  seller_id: string;
  amount: number;
  seller_payout: number | null;
  escrow_fee: number | null;
  harepay_dispute_hold: boolean | null;
  harepay_held_amount_minor: number | null;
  harepay_released_amount_minor: number | null;
  harepay_refunded_amount_minor: number | null;
  harepay_currency: string | null;
  delivery_confirmed_at: string | null;
  escrow_transactions: EscrowTransactionRow[];
  seller: SellerRow | null;
}

interface EscrowTransactionRow {
  id: string;
  status: string;
}

interface SellerRow {
  bank_code: string | null;
  account_number: string | null;
  account_name: string | null;
}

// ─── Route ────────────────────────────────────────────────────────────────────

// POST /api/escrow/[id]/release (HarePay)
export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id: orderId } = await params;

    // Rate limit: 3 attempts per order per 60 s
    const allowed = await rateLimit(`release:${orderId}`, 3, 60);
    if (!allowed) {
      return NextResponse.json(
        { error: 'Too many requests. Please wait before retrying.' },
        { status: 429 }
      );
    }

    const user = await getAuthenticatedUser();
    if (!user) {
      return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
    }

    let body: ReleaseRequestBody = {};
    try {
      const text = await req.text();
      body = text ? (JSON.parse(text) as ReleaseRequestBody) : {};
    } catch {
      return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
    }

    const { data: order, error: orderError } = await supabaseAdmin
      .from('orders')
      .select(`
        id,
        status,
        buyer_id,
        seller_id,
        amount,
        seller_payout,
        escrow_fee,
        harepay_dispute_hold,
        harepay_held_amount_minor,
        harepay_released_amount_minor,
        harepay_refunded_amount_minor,
        harepay_currency,
        delivery_confirmed_at,
        escrow_transactions ( id, status ),
        seller:seller_id ( bank_code, account_number, account_name )
      `)
      .eq('id', orderId)
      .single();

    if (orderError || !order) {
      return NextResponse.json({ error: 'Order not found' }, { status: 404 });
    }

    const typedOrder = order as unknown as OrderRow;

    const isBuyer = typedOrder.buyer_id === user.id;
    if (!isBuyer && !user.isAdmin) {
      return NextResponse.json(
        { error: 'Only the buyer can confirm delivery and release funds' },
        { status: 403 }
      );
    }

    if (typedOrder.harepay_dispute_hold) {
      return NextResponse.json(
        { error: 'Order is under a manual dispute hold. Funds cannot be released.' },
        { status: 409 }
      );
    }

    if (!user.isAdmin && !canTransition(typedOrder.status, EscrowStage.COMPLETED)) {
      return NextResponse.json(
        {
          error: `Cannot release from status "${typedOrder.status}". Order must be in "${EscrowStage.DELIVERED}" state.`,
        },
        { status: 400 }
      );
    }

    const escrowTx = typedOrder.escrow_transactions?.[0];
    if (!escrowTx || escrowTx.status !== 'held') {
      return NextResponse.json(
        { error: 'No held escrow funds found for this order' },
        { status: 400 }
      );
    }

    const seller = typedOrder.seller;
    if (!seller?.bank_code || !seller?.account_number || !seller?.account_name) {
      return NextResponse.json(
        { error: 'Seller has not set up a bank account for HarePay payouts. Contact support.' },
        { status: 422 }
      );
    }

    const fallbackMinor = Math.round(
      (typedOrder.seller_payout ?? typedOrder.amount - (typedOrder.escrow_fee ?? 0)) * 100
    );
    const heldMinor = Number(typedOrder.harepay_held_amount_minor ?? 0);
    const remainingMinor =
      heldMinor > 0 ? computeRemainingHeldMinor(typedOrder) : fallbackMinor;

    const releaseAmountMinor = body.amountMinor ?? remainingMinor;
    if (releaseAmountMinor <= 0 || releaseAmountMinor > remainingMinor) {
      return NextResponse.json(
        { error: `Invalid payout amount (${releaseAmountMinor}). Remaining held: ${remainingMinor}.` },
        { status: 400 }
      );
    }

    if (!user.isAdmin && releaseAmountMinor < remainingMinor) {
      return NextResponse.json(
        { error: 'Only admins can perform partial releases' },
        { status: 403 }
      );
    }

    const currency = (typedOrder.harepay_currency || 'NGN').toUpperCase();
    const isPartial = releaseAmountMinor < remainingMinor;
    const idempotencyKey =
      body.idempotencyKey ??
      harePayClient.generateIdempotencyKey(
        'release',
        `${orderId}-${Number(typedOrder.harepay_released_amount_minor ?? 0)}-${releaseAmountMinor}`
      );

    // Execute HarePay payout to seller's bank account
    const { data: payout, status: httpStatus, idempotentReplayed } =
      await harePayClient.createPayout(
        {
          amount: { amount: releaseAmountMinor, currency },
          rail: 'bank',
          destination: {
            kind: 'bank',
            bank_code: seller.bank_code,
            account_no: seller.account_number,
            account_name: seller.account_name,
          },
        },
        idempotencyKey
      );

    const nextReleasedMinor =
      Number(typedOrder.harepay_released_amount_minor ?? 0) + releaseAmountMinor;
    const nextEscrowState = deriveEscrowState({
      heldMinor: heldMinor > 0 ? heldMinor : releaseAmountMinor,
      releasedMinor: nextReleasedMinor,
      refundedMinor: Number(typedOrder.harepay_refunded_amount_minor ?? 0),
      disputeHold: false,
    });
    const now = new Date().toISOString();
    const payoutRef = typeof payout?.id === 'string' ? payout.id : payout?.reference ?? null;

    await supabaseAdmin
      .from('escrow_transactions')
      .update({
        status: nextEscrowState === 'RELEASED' ? 'releasing' : 'held',
        released_at: nextEscrowState === 'RELEASED' ? now : undefined,
      })
      .eq('id', escrowTx.id);

    await supabaseAdmin
      .from('orders')
      .update({
        status: nextEscrowState === 'RELEASED' ? EscrowStage.COMPLETED : typedOrder.status,
        payment_provider: 'harepay',
        harepay_released_amount_minor: nextReleasedMinor,
        harepay_escrow_state: nextEscrowState,
        completed_at: nextEscrowState === 'RELEASED' ? now : undefined,
        updated_at: now,
      })
      .eq('id', orderId);

    await supabaseAdmin.from('harepay_escrow_actions').insert({
      order_id: orderId,
      actor_id: user.id,
      action_type: isPartial ? 'partial_release' : 'full_release',
      amount_minor: releaseAmountMinor,
      currency,
      idempotency_key: idempotencyKey,
      provider_ref: payoutRef,
      status: payout?.status === 'completed' || payout?.status === 'succeeded' ? 'completed' : 'pending',
      reason: body.reason ?? (isPartial ? 'Admin partial release' : 'Delivery confirmed full release'),
      metadata: { harepay_http_status: httpStatus, idempotent_replayed: idempotentReplayed },
      created_at: now,
    });

    if (nextEscrowState === 'RELEASED') {
      await awardMarketCoins({
        buyerId: typedOrder.buyer_id,
        sellerId: typedOrder.seller_id,
        amount: typedOrder.amount,
        orderId,
      });
    }

    return NextResponse.json(
      {
        success: true,
        message: isPartial
          ? 'Partial release initiated via HarePay.'
          : 'Delivery confirmed. Funds are being released to the seller via HarePay.',
        payoutId: payoutRef,
        escrowState: nextEscrowState,
        idempotencyKey,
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
    console.error('Release Escrow Error:', error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

async function awardMarketCoins({
  buyerId,
  sellerId,
  amount,
  orderId,
}: {
  buyerId: string;
  sellerId: string;
  amount: number;
  orderId: string;
}): Promise<void> {
  const buyerCoins = Math.floor(amount / 100);
  const sellerCoins = 10;

  await Promise.allSettled([
    incrementCoins(buyerId, buyerCoins, 'purchase', orderId),
    incrementCoins(sellerId, sellerCoins, 'sale', orderId),
  ]);
}

async function incrementCoins(
  userId: string,
  amount: number,
  type: string,
  sourceId: string
): Promise<void> {
  if (!userId || amount <= 0) return;

  const { data: user } = await supabaseAdmin
    .from('users')
    .select('coins_balance, coins_lifetime_earned')
    .eq('id', userId)
    .single();

  if (!user) return;

  const newBalance = ((user as { coins_balance: number | null }).coins_balance ?? 0) + amount;
  const newLifetime = ((user as { coins_lifetime_earned: number | null }).coins_lifetime_earned ?? 0) + amount;

  await supabaseAdmin
    .from('users')
    .update({
      coins_balance: newBalance,
      coins_lifetime_earned: newLifetime,
      updated_at: new Date().toISOString(),
    })
    .eq('id', userId);

  await supabaseAdmin.from('coin_transactions').insert({
    user_id: userId,
    amount,
    type,
    source_id: sourceId,
    description: `Earned ${amount} MC from ${type}`,
    created_at: new Date().toISOString(),
  });
}
