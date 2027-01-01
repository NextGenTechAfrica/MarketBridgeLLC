import crypto from 'crypto';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { getAuthenticatedUser } from '@/lib/payment/harepay-auth';
import { EscrowStage } from '@/lib/escrow/state-machine';

export const dynamic = 'force-dynamic';

const createOrderSchema = z.object({
  items: z
    .array(
      z.object({
        listingId: z.string().min(1),
        quantity: z.number().int().positive().max(100),
      })
    )
    .min(1),
  coinsRedeemed: z.number().nonnegative().optional().default(0),
  notes: z.string().max(1000).optional(),
});

export async function POST(request: Request) {
  try {
    // 1. Authenticate caller via Supabase session cookie
    const user = await getAuthenticatedUser();
    if (!user) {
      return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
    }

    // 2. Validate payload
    let json: unknown;
    try {
      json = await request.json();
    } catch {
      return NextResponse.json({ error: 'Invalid JSON request body' }, { status: 400 });
    }

    const parsed = createOrderSchema.safeParse(json);
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid order details', details: parsed.error.flatten().fieldErrors },
        { status: 400 }
      );
    }

    const { items, coinsRedeemed, notes } = parsed.data;

    // 3. Look up authoritative listing prices & sellers server-side
    const listingIds = Array.from(new Set(items.map((i) => i.listingId)));
    const { data: listings, error: listingsErr } = await supabaseAdmin
      .from('listings')
      .select('id, dealer_id, title, price, status')
      .in('id', listingIds);

    if (listingsErr) {
      console.error('[orders/create] Failed to fetch listings:', listingsErr);
      return NextResponse.json(
        { error: `Could not verify listings: ${listingsErr.message}` },
        { status: 500 }
      );
    }

    if (!listings || listings.length === 0) {
      console.error('[orders/create] No listings found for IDs:', listingIds);
      return NextResponse.json(
        { error: `No matching listings found for ID(s): ${listingIds.join(', ')}` },
        { status: 404 }
      );
    }

    const listingMap = new Map(listings.map((l) => [String(l.id), l]));

    let subtotal = 0;
    const resolvedItems: Array<{
      listing_id: string;
      dealer_id: string;
      title: string;
      quantity: number;
      price_at_purchase: number;
    }> = [];

    for (const item of items) {
      const listing = listingMap.get(item.listingId);
      if (!listing) {
        return NextResponse.json(
          { error: `Listing ${item.listingId} not found.` },
          { status: 404 }
        );
      }
      if (listing.status !== 'active') {
        return NextResponse.json(
          { error: `"${listing.title}" is no longer available.` },
          { status: 400 }
        );
      }
      const unitPrice = Number(listing.price);
      if (!Number.isFinite(unitPrice) || unitPrice <= 0) {
        return NextResponse.json(
          { error: `Invalid price on listing "${listing.title}".` },
          { status: 422 }
        );
      }
      subtotal += unitPrice * item.quantity;
      resolvedItems.push({
        listing_id: String(listing.id),
        dealer_id: String(listing.dealer_id),
        title: String(listing.title),
        quantity: item.quantity,
        price_at_purchase: unitPrice,
      });
    }

    const safeDiscount = Math.floor(Math.min(Math.max(0, coinsRedeemed), subtotal));
    const totalAmount = Math.max(0, Number((subtotal - safeDiscount).toFixed(2)));
    if (totalAmount <= 0) {
      return NextResponse.json({ error: 'Order total must be greater than 0.' }, { status: 422 });
    }

    const orderId = crypto.randomUUID();

    // 4. Atomically validate & deduct MarketCoins BEFORE creating the order
    if (safeDiscount > 0) {
      const { error: coinsError } = await supabaseAdmin.rpc('subtract_coins', {
        user_id: user.id,
        amount_to_subtract: safeDiscount,
        trans_type: 'redeem_discount',
        trans_desc: `MarketCoins redeemed on order ${orderId}`,
        order_id: orderId,
      });

      if (coinsError) {
        console.error('[orders/create] Atomic coin deduction failed:', coinsError);
        const msg = coinsError.message || '';
        const isInsufficient =
          /insufficient|balance|invalid coin/i.test(msg);
        return NextResponse.json(
          {
            error: isInsufficient
              ? 'Insufficient MarketCoins balance for the requested discount.'
              : 'Unable to verify and deduct MarketCoins balance.',
          },
          { status: isInsufficient ? 400 : 500 }
        );
      }
    }

    const primaryItem = resolvedItems[0];
    const now = new Date().toISOString();
    const orderNotes =
      notes ??
      JSON.stringify({
        items: resolvedItems.map((r) => ({
          listing_id: r.listing_id,
          title: r.title,
          quantity: r.quantity,
          price: r.price_at_purchase,
        })),
        coins_redeemed: safeDiscount,
      });

    // 5. Create Order in public.orders (matches BACKEND_RESTORE_MASTER + HarePay migration)
    const { data: order, error: orderError } = await supabaseAdmin
      .from('orders')
      .insert({
        id: orderId,
        buyer_id: user.id,
        seller_id: primaryItem.dealer_id,
        listing_id: primaryItem.listing_id,
        amount: totalAmount,
        status: EscrowStage.AWAITING_PAYMENT,
        payment_provider: 'harepay',
        harepay_escrow_state: 'AWAITING_PAYMENT',
        harepay_currency: 'NGN',
        notes: orderNotes,
        created_at: now,
        updated_at: now,
      })
      .select('id, amount, status')
      .single();

    if (orderError || !order) {
      // Compensate deducted coins if order insertion fails
      if (safeDiscount > 0) {
        const { error: refundCoinErr } = await supabaseAdmin.rpc('add_coins', {
          user_id: user.id,
          amount_to_add: safeDiscount,
          trans_type: 'redeem_refund',
          trans_desc: `Reversal for failed order ${orderId}`,
          order_id: orderId,
        });
        if (refundCoinErr) {
          console.error('[orders/create] CRITICAL: Failed to compensate deducted coins:', refundCoinErr);
        }
      }
      console.error('[orders/create] Error creating order:', orderError);
      return NextResponse.json(
        { error: orderError?.message || 'Failed to create order record' },
        { status: 500 }
      );
    }

    // 6. Optional: record line items if order_items table exists
    const { error: itemsError } = await supabaseAdmin.from('order_items').insert(
      resolvedItems.map((r) => ({
        order_id: order.id,
        listing_id: r.listing_id,
        quantity: r.quantity,
        price_at_purchase: r.price_at_purchase,
      }))
    );

    if (itemsError) {
      console.warn('[orders/create] Non-fatal: order_items insert skipped:', itemsError.message);
    }

    return NextResponse.json({
      success: true,
      orderId: order.id,
      amount: order.amount,
      status: order.status,
    });
  } catch (error) {
    console.error('[orders/create] API Error:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Internal server error' },
      { status: 500 }
    );
  }
}
