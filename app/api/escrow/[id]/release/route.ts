/**
 * POST /api/escrow/[id]/release
 *
 * Compatibility wrapper delegating to the canonical HarePay release service
 * (lib/payment/harepay-escrow-service.ts) so both route families enforce
 * identical row locking, dispute holds, commission deduction, and ledger accounting.
 */

import { NextResponse } from 'next/server';
import { getAuthenticatedUser } from '@/lib/payment/harepay-auth';
import {
  EscrowServiceError,
  executeHarePayRelease,
} from '@/lib/payment/harepay-escrow-service';
import { rateLimit } from '@/lib/rate-limit';

export const dynamic = 'force-dynamic';

interface ReleaseRequestBody {
  amountMinor?: number;
  reason?: string;
}

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id: orderId } = await params;

    const allowed = await rateLimit(`release:${orderId}`, 5, 60);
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

    const result = await executeHarePayRelease({
      orderId,
      user,
      requestedAmountMinor: body.amountMinor,
      reason: body.reason,
    });

    return NextResponse.json(
      {
        ...result,
        message:
          result.releaseType === 'partial'
            ? 'Partial release initiated via HarePay.'
            : 'Delivery confirmed. Seller payout initiated via HarePay (platform commission retained).',
      },
      { status: result.httpStatus === 202 ? 202 : 200 }
    );
  } catch (error) {
    if (error instanceof EscrowServiceError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.status }
      );
    }
    console.error('[escrow-release] Unexpected error:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Internal server error' },
      { status: 500 }
    );
  }
}
