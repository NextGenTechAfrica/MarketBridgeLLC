import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { getAuthenticatedUser } from '@/lib/payment/harepay-auth';

export const dynamic = 'force-dynamic';

/**
 * GET /api/orders
 * Returns the authenticated buyer's orders with listing and seller summary.
 */
export async function GET() {
  try {
    const user = await getAuthenticatedUser();
    if (!user) {
      return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
    }

    const { data, error } = await supabaseAdmin
      .from('orders')
      .select(`
        *,
        listing:listings(id, title, images, price),
        seller:users!orders_seller_id_fkey(id, display_name, photo_url)
      `)
      .eq('buyer_id', user.id)
      .order('created_at', { ascending: false });

    if (error) {
      console.error('[GET /api/orders] Query error:', error);
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    const orders = (data || []).map((row: any) => ({
      ...row,
      listing: Array.isArray(row.listing) ? row.listing[0] : row.listing,
      seller: Array.isArray(row.seller) ? row.seller[0] : row.seller,
    }));

    return NextResponse.json({ success: true, orders });
  } catch (err) {
    console.error('[GET /api/orders] Unexpected error:', err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Internal server error' },
      { status: 500 }
    );
  }
}
