/**
 * POST /api/escrow/[id]/refund
 *
 * Compatibility wrapper delegating to the canonical HarePay refund service
 * (lib/payment/harepay-escrow-service.ts) so both route families enforce
 * identical authorization, row locking, OpenAPI schema, and ledger accounting.
 */

import { NextResponse } from 'next/server';
import { getAuthenticatedUser } from '@/lib/payment/harepay-auth';
import {
  EscrowServiceError,
  executeHarePayRefund,
} from '@/lib/payment/harepay-escrow-service';

export const dynamic = 'force-dynamic';

interface RefundRequestBody {
  reason: string;
  amountMinor?: number;
}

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

    let body: RefundRequestBody;
    try {
      body = (await req.json()) as RefundRequestBody;
    } catch {
      return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
    }

    if (!body?.reason || typeof body.reason !== 'string' || body.reason.trim().length < 3) {
      return NextResponse.json({ error: 'reason is required (min 3 characters)' }, { status: 400 });
    }

    const result = await executeHarePayRefund({
      orderId,
      user,
      requestedAmountMinor: body.amountMinor,
      reason: body.reason.trim(),
    });

    return NextResponse.json(
      {
        ...result,
        message: 'Refund initiated via HarePay.',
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
    console.error('[escrow-refund] Unexpected error:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Internal server error' },
      { status: 500 }
    );
  }
}
