/**
 * POST /api/payments/harepay/escrow/[id]/refund
 *
 * Canonical admin-only refund endpoint delegating to lib/payment/harepay-escrow-service.ts.
 * Enforces row-locked reservation, OpenAPI AmountInput schema, server-generated
 * idempotency keys, and balanced double-entry accounting.
 */

import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getAuthenticatedUser } from '@/lib/payment/harepay-auth';
import {
  EscrowServiceError,
  executeHarePayRefund,
} from '@/lib/payment/harepay-escrow-service';

export const dynamic = 'force-dynamic';

const refundSchema = z.object({
  amountMinor: z.number().int().positive().optional(),
  reason: z.string().min(3).max(500),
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

    let json: unknown;
    try {
      json = await req.json();
    } catch {
      return NextResponse.json({ error: 'Invalid JSON request body' }, { status: 400 });
    }

    const parsed = refundSchema.safeParse(json);
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Validation failed', details: parsed.error.flatten().fieldErrors },
        { status: 400 }
      );
    }

    const result = await executeHarePayRefund({
      orderId,
      user,
      requestedAmountMinor: parsed.data.amountMinor,
      reason: parsed.data.reason,
    });

    return NextResponse.json(result, {
      status: result.httpStatus === 202 ? 202 : 200,
    });
  } catch (error) {
    if (error instanceof EscrowServiceError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.status }
      );
    }
    console.error('[harepay-refund] Unexpected error:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Internal server error' },
      { status: 500 }
    );
  }
}
