/**
 * POST /api/payments/harepay/checkout
 *
 * Creates a hosted HarePay checkout session for an existing MarketBridge order.
 * Does NOT initiate any payout — payment completion via webhook marks the order
 * as PAID_HELD until buyer delivery confirmation.
 */

import { NextResponse } from 'next/server';
import { z } from 'zod';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { harePayClient, HarePayError } from '@/lib/payment/harepay';
import { getAuthenticatedUser, resolveTrustedRedirectUrl } from '@/lib/payment/harepay-auth';
import { EscrowStage } from '@/lib/escrow/state-machine';

export const dynamic = 'force-dynamic';

const checkoutSchema = z.object({
  orderId: z.string().min(1),
  currency: z.string().length(3).default('NGN'),
  methods: z.array(z.enum(['bank_transfer', 'card'])).optional(),
  successUrl: z.string().url().optional(),
  cancelUrl: z.string().url().optional(),
});

const ALLOWED_CHECKOUT_STATUSES = new Set<string>([
  EscrowStage.OFFER_ACCEPTED,
  EscrowStage.AWAITING_PAYMENT,
  'pending',
  'pending_verification',
]);

export async function POST(req: Request) {
  try {
    // 1. Authenticate caller from Supabase session cookie
    const user = await getAuthenticatedUser();
    if (!user) {
      return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
    }

    // 2. Validate request payload
    let json: unknown;
    try {
      json = await req.json();
    } catch {
      return NextResponse.json({ error: 'Invalid JSON request body' }, { status: 400 });
    }

    const parsed = checkoutSchema.safeParse(json);
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Validation failed', details: parsed.error.flatten().fieldErrors },
        { status: 400 }
      );
    }

    const { orderId, currency, methods, successUrl, cancelUrl } = parsed.data;

    // 3. Fetch order using service role (after verifying auth)
    const { data: order, error: orderErr } = await supabaseAdmin
      .from('orders')
      .select('id, status, buyer_id, seller_id, amount, harepay_escrow_state')
      .eq('id', orderId)
      .maybeSingle();

    if (orderErr || !order) {
      return NextResponse.json({ error: 'Order not found' }, { status: 404 });
    }

    // 4. Only the buyer (or an admin) can create a checkout session for this order
    if (order.buyer_id !== user.id && !user.isAdmin) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    if (
      order.harepay_escrow_state &&
      order.harepay_escrow_state !== 'AWAITING_PAYMENT'
    ) {
      return NextResponse.json(
        {
          error: `Order already has HarePay escrow state "${order.harepay_escrow_state}".`,
        },
        { status: 409 }
      );
    }

    if (!ALLOWED_CHECKOUT_STATUSES.has(order.status)) {
      return NextResponse.json(
        {
          error: `Order status "${order.status}" is not eligible for checkout.`,
        },
        { status: 400 }
      );
    }

    const chargeMajor = Number(order.amount ?? 0);
    if (!Number.isFinite(chargeMajor) || chargeMajor <= 0) {
      return NextResponse.json({ error: 'Invalid order amount' }, { status: 422 });
    }

    const amountMinor = Math.round(chargeMajor * 100);
    const normalizedCurrency = currency.toUpperCase();
    const appBaseUrl =
      process.env.NEXT_PUBLIC_APP_URL ||
      process.env.NEXT_PUBLIC_CLIENT_URL ||
      process.env.NEXT_PUBLIC_BASE_URL ||
      'https://www.marketbridge.com.ng';

    const defaultSuccessUrl = `${appBaseUrl.replace(/\/+$/, '')}/orders/${encodeURIComponent(order.id)}?payment=success`;
    const defaultCancelUrl = `${appBaseUrl.replace(/\/+$/, '')}/marketplace`;

    const resolvedSuccessUrl = resolveTrustedRedirectUrl(successUrl, defaultSuccessUrl);
    if (!resolvedSuccessUrl) {
      return NextResponse.json(
        { error: 'successUrl must belong to a trusted MarketBridge origin' },
        { status: 400 }
      );
    }

    const resolvedCancelUrl = resolveTrustedRedirectUrl(cancelUrl, defaultCancelUrl);
    if (!resolvedCancelUrl) {
      return NextResponse.json(
        { error: 'cancelUrl must belong to a trusted MarketBridge origin' },
        { status: 400 }
      );
    }

    const idemKey = harePayClient.generateIdempotencyKey(
      'checkout',
      `${order.id}-${amountMinor}-${normalizedCurrency}`
    );

    // 5. Create HarePay hosted checkout session
    const { data: session, idempotentReplayed } =
      await harePayClient.createCheckoutSession(
        {
          amount: {
            amount: amountMinor,
            currency: normalizedCurrency,
          },
          methods: methods ?? ['bank_transfer', 'card'],
          description: `MarketBridge Order #${order.id}`,
          success_url: resolvedSuccessUrl,
          cancel_url: resolvedCancelUrl,
          metadata: {
            order_id: order.id,
            buyer_id: order.buyer_id,
            seller_id: order.seller_id ?? '',
            escrow_mode: 'hold_until_delivery_confirmation',
          },
        },
        idemKey
      );

    if (!session?.url) {
      return NextResponse.json(
        { error: 'HarePay did not return a checkout URL' },
        { status: 502 }
      );
    }

    // 6. Update order to awaiting_payment / AWAITING_PAYMENT
    const { error: updateErr } = await supabaseAdmin
      .from('orders')
      .update({
        status: EscrowStage.AWAITING_PAYMENT,
        payment_provider: 'harepay',
        harepay_checkout_session_id: session.id ?? null,
        harepay_escrow_state: 'AWAITING_PAYMENT',
        harepay_currency: normalizedCurrency,
        updated_at: new Date().toISOString(),
      })
      .eq('id', order.id);

    if (updateErr) {
      console.error('[harepay-checkout] Failed to update order:', updateErr);
      return NextResponse.json(
        { error: 'Checkout session created but failed to update order record' },
        { status: 500 }
      );
    }

    return NextResponse.json({
      success: true,
      orderId: order.id,
      checkoutSessionId: session.id ?? null,
      checkoutUrl: session.url,
      amountMinor,
      currency: normalizedCurrency,
      escrowState: 'AWAITING_PAYMENT',
      idempotencyKey: idemKey,
      idempotentReplayed,
    });
  } catch (error) {
    if (error instanceof HarePayError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.status >= 400 && error.status < 600 ? error.status : 502 }
      );
    }
    console.error('[harepay-checkout] Unexpected error:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Internal server error' },
      { status: 500 }
    );
  }
}
