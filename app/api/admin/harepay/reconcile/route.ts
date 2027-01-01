/**
 * GET /api/admin/harepay/reconcile
 *
 * Admin-only, read-only reconciliation endpoint comparing internal MarketBridge
 * orders/actions/ledger records against HarePay balances, payments, payouts, and refunds.
 * Safe to rerun; never mutates balances or initiates payouts.
 */

import { NextResponse } from 'next/server';
import { getAuthenticatedUser } from '@/lib/payment/harepay-auth';
import { runHarePayReconciliation } from '@/lib/payment/harepay-reconciliation';

export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const user = await getAuthenticatedUser();
    if (!user) {
      return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
    }
    if (!user.isAdmin) {
      return NextResponse.json({ error: 'Admin privileges required' }, { status: 403 });
    }

    const report = await runHarePayReconciliation();
    return NextResponse.json(report);
  } catch (error) {
    console.error('[harepay-reconcile] Error:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Internal server error' },
      { status: 500 }
    );
  }
}
