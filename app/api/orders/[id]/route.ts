import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { getAuthenticatedUser } from '@/lib/payment/harepay-auth';

export const dynamic = 'force-dynamic';

/**
 * GET /api/orders/[id]
 * Returns full order details for the buyer, seller, or an admin.
 */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await getAuthenticatedUser();
    if (!user) {
      return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
    }

    const { id: orderId } = await params;

    const { data, error } = await supabaseAdmin
      .from('orders')
      .select(`
        *,
        listing:listings(id, title, images, price, description),
        seller:users!orders_seller_id_fkey(id, display_name, photo_url, university)
      `)
      .eq('id', orderId)
      .maybeSingle();

    if (error) {
      console.error('[GET /api/orders/[id]] Query error:', error);
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    if (!data) {
      return NextResponse.json({ error: 'Order not found' }, { status: 404 });
    }

    const isAllowed =
      data.buyer_id === user.id ||
      data.seller_id === user.id ||
      user.isAdmin;

    if (!isAllowed) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const order = {
      ...data,
      listing: Array.isArray(data.listing) ? data.listing[0] : data.listing,
      seller: Array.isArray(data.seller) ? data.seller[0] : data.seller,
    };

    return NextResponse.json({ success: true, order });
  } catch (err) {
    console.error('[GET /api/orders/[id]] Unexpected error:', err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Internal server error' },
      { status: 500 }
    );
  }
}
