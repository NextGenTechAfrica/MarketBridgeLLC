/**
 * POST /api/payments/harepay/escrow/[id]/release
 *
 * Releases full or partial held funds to the seller via HarePay POST /v1/payouts.
 *
 * Rules:
 * - Admins may perform partial or full releases (e.g. dispute splits).
 * - Buyers may release ONLY after delivery confirmation and ONLY when not on dispute hold.
 * - Blocked whenever `harepay_dispute_hold === true` unless an admin first lifts the hold.
 * - Always uses an `Idempotency-Key` header on the HarePay payout call.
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

const releaseSchema = z.object({
  /** Optional partial release amount in minor units (e.g. kobo). Defaults to remaining held balance. */
  amountMinor: z.number().int().positive().optional(),
  reason: z.string().min(2).max(500).optional(),
  idempotencyKey: z.string().min(1).max(128).optional(),
  /** Optional destination override (admin only). Defaults to seller's stored bank details. */
  destination: z
    .object({
      kind: z.literal('bank'),
      bank_code: z.string().min(1),
      account_no: z.string().min(6),
      account_name: z.string().min(2),
    })
    .optional(),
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

    const { id: orderId } = await params;

    let json: unknown = {};
    try {
      const text = await req.text();
      json = text ? JSON.parse(text) : {};
    } catch {
      return NextResponse.json({ error: 'Invalid JSON request body' }, { status: 400 });
    }

    const parsed = releaseSchema.safeParse(json);
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Validation failed', details: parsed.error.flatten().fieldErrors },
        { status: 400 }
      );
    }

    const { amountMinor, reason, idempotencyKey, destination } = parsed.data;

    const { data: order, error: orderErr } = await supabaseAdmin
      .from('orders')
      .select(
        'id, buyer_id, seller_id, payment_provider, status, delivery_confirmed_at, harepay_escrow_state, harepay_dispute_hold, harepay_held_amount_minor, harepay_released_amount_minor, harepay_refunded_amount_minor, harepay_currency'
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

    const isBuyer = order.buyer_id === user.id;
    if (!isBuyer && !user.isAdmin) {
      return NextResponse.json(
        { error: 'Only the buyer (after delivery) or an admin can release funds' },
        { status: 403 }
      );
    }

    if (destination && !user.isAdmin) {
      return NextResponse.json(
        { error: 'Only admins can override the payout destination' },
        { status: 403 }
      );
    }

    if (order.harepay_dispute_hold) {
      return NextResponse.json(
        { error: 'Funds are under a manual dispute hold. Lift the hold before releasing.' },
        { status: 409 }
      );
    }

    if (!user.isAdmin && !order.delivery_confirmed_at) {
      return NextResponse.json(
        { error: 'Buyer must confirm delivery before releasing funds.' },
        { status: 400 }
      );
    }

    const remainingMinor = computeRemainingHeldMinor(order);
    if (remainingMinor <= 0) {
      return NextResponse.json(
        { error: 'No remaining held funds available to release' },
        { status: 400 }
      );
    }

    const releaseAmountMinor = amountMinor ?? remainingMinor;
    if (releaseAmountMinor > remainingMinor) {
      return NextResponse.json(
        {
          error: `Requested release (${releaseAmountMinor}) exceeds remaining held balance (${remainingMinor}).`,
        },
        { status: 400 }
      );
    }

    if (!user.isAdmin && releaseAmountMinor < remainingMinor) {
      return NextResponse.json(
        { error: 'Only admins can perform partial releases' },
        { status: 403 }
      );
    }

    // Resolve destination bank account
    let payoutDestination = destination;
    if (!payoutDestination) {
      const { data: seller } = await supabaseAdmin
        .from('users')
        .select('bank_code, account_number, account_name')
        .eq('id', order.seller_id)
        .maybeSingle();

      if (!seller?.bank_code || !seller?.account_number || !seller?.account_name) {
        return NextResponse.json(
          {
            error:
              'Seller bank details (bank_code, account_number, account_name) are incomplete. Provide destination (admin) or update seller bank settings.',
          },
          { status: 422 }
        );
      }

      payoutDestination = {
        kind: 'bank',
        bank_code: seller.bank_code,
        account_no: seller.account_number,
        account_name: seller.account_name,
      };
    }

    const currency = (order.harepay_currency || 'NGN').toUpperCase();
    const isPartial = releaseAmountMinor < remainingMinor;
    const idemKey =
      idempotencyKey ??
      harePayClient.generateIdempotencyKey(
        'release',
        `${orderId}-${Number(order.harepay_released_amount_minor ?? 0)}-${releaseAmountMinor}`
      );

    // Initiate HarePay payout (POST /v1/payouts)
    const { data: payout, status: httpStatus, idempotentReplayed } =
      await harePayClient.createPayout(
        {
          amount: {
            amount: releaseAmountMinor,
            currency,
          },
          rail: 'bank',
          destination: payoutDestination,
        },
        idemKey
      );

    const nextReleasedMinor =
      Number(order.harepay_released_amount_minor ?? 0) + releaseAmountMinor;
    const nextEscrowState = deriveEscrowState({
      heldMinor: Number(order.harepay_held_amount_minor ?? 0),
      releasedMinor: nextReleasedMinor,
      refundedMinor: Number(order.harepay_refunded_amount_minor ?? 0),
      disputeHold: false,
    });
    const nextOrderStatus =
      nextEscrowState === 'RELEASED' ? EscrowStage.COMPLETED : order.status;

    const now = new Date().toISOString();

    await supabaseAdmin
      .from('orders')
      .update({
        status: nextOrderStatus,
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
      idempotency_key: idemKey,
      provider_ref: typeof payout?.id === 'string' ? payout.id : payout?.reference ?? null,
      status: payout?.status === 'completed' || payout?.status === 'succeeded' ? 'completed' : 'pending',
      reason: reason ?? (isPartial ? 'Admin partial release' : 'Full escrow release'),
      metadata: {
        harepay_http_status: httpStatus,
        harepay_status: payout?.status ?? null,
        idempotent_replayed: idempotentReplayed,
      },
      created_at: now,
    });

    return NextResponse.json(
      {
        success: true,
        orderId,
        releaseType: isPartial ? 'partial' : 'full',
        releasedAmountMinor: releaseAmountMinor,
        totalReleasedMinor: nextReleasedMinor,
        remainingHeldMinor: Math.max(
          0,
          Number(order.harepay_held_amount_minor ?? 0) -
            nextReleasedMinor -
            Number(order.harepay_refunded_amount_minor ?? 0)
        ),
        escrowState: nextEscrowState,
        payoutId: payout?.id ?? null,
        payoutStatus: payout?.status ?? null,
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
    console.error('[harepay-release] Error:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Internal server error' },
      { status: 500 }
    );
  }
}
