import { NextResponse } from 'next/server';
import { z } from 'zod';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { getAuthenticatedUser } from '@/lib/payment/harepay-auth';
import { calculateOrderFee } from '@/lib/platform-fees';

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

    // Preserve existing MarketBridge platform-fee calculation (lib/platform-fees.ts)
    const { platformFee, sellerReceives } = calculateOrderFee(totalAmount);

    const primaryItem = resolvedItems[0];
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

    // 4. Single atomic Postgres transaction: validate/lock coins, insert order,
    //    deduct coins, insert coins_transactions (FK-safe), and insert order_items.
    const { data: createdRows, error: atomicError } = await supabaseAdmin.rpc(
      'create_order_atomic',
      {
        p_buyer_id: user.id,
        p_seller_id: primaryItem.dealer_id,
        p_listing_id: primaryItem.listing_id,
        p_amount: totalAmount,
        p_coins_redeemed: safeDiscount,
        p_notes: orderNotes,
        p_currency: 'NGN',
        p_platform_fee: platformFee,
        p_seller_receives: sellerReceives,
        p_order_items: resolvedItems.map((r) => ({
          listing_id: r.listing_id,
          quantity: r.quantity,
          price_at_purchase: r.price_at_purchase,
        })),
      }
    );

    if (atomicError) {
      console.error('[orders/create] Atomic order creation failed:', atomicError);
      const msg = atomicError.message || '';
      const isInsufficient = /insufficient|invalid coin/i.test(msg);
      return NextResponse.json(
        {
          error: isInsufficient
            ? 'Insufficient MarketCoins balance for the requested discount.'
            : msg || 'Failed to create order atomically.',
        },
        { status: isInsufficient ? 400 : 500 }
      );
    }

    const created = Array.isArray(createdRows) ? createdRows[0] : createdRows;
    if (!created?.order_id) {
      return NextResponse.json(
        { error: 'Order creation RPC did not return an order ID.' },
        { status: 500 }
      );
    }

    return NextResponse.json({
      success: true,
      orderId: created.order_id,
      amount: created.order_amount,
      status: created.order_status,
    });
  } catch (error) {
    console.error('[orders/create] API Error:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Internal server error' },
      { status: 500 }
    );
  }
}
