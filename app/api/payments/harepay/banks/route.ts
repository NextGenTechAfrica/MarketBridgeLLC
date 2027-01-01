/**
 * GET /api/payments/harepay/banks
 *
 * Lists supported Nigerian banks directly from HarePay (GET /v1/banks)
 * for seller payout bank setup. Does not modify existing Paystack bank routes.
 */

import { NextResponse } from 'next/server';
import { harePayClient, HarePayError } from '@/lib/payment/harepay';
import { getAuthenticatedUser } from '@/lib/payment/harepay-auth';

export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const user = await getAuthenticatedUser();
    if (!user) {
      return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
    }

    const { data } = await harePayClient.listBanks();
    return NextResponse.json({
      success: true,
      banks: data?.data ?? [],
    });
  } catch (error) {
    if (error instanceof HarePayError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.status >= 400 && error.status < 600 ? error.status : 502 }
      );
    }
    console.error('[harepay-banks] Unexpected error:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Internal server error' },
      { status: 500 }
    );
  }
}
