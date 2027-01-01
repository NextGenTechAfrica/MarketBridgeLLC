/**
 * POST /api/payments/harepay/escrow/[id]/release
 *
 * Canonical release endpoint delegating to lib/payment/harepay-escrow-service.ts.
 * Enforces row-locked reservation, dispute-hold check, platform commission deduction,
 * server-generated attempt-scoped idempotency key, and balanced double-entry accounting.
 */

import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getAuthenticatedUser } from '@/lib/payment/harepay-auth';
import {
  EscrowServiceError,
  executeHarePayRelease,
} from '@/lib/payment/harepay-escrow-service';

export const dynamic = 'force-dynamic';

const releaseSchema = z.object({
  amountMinor: z.number().int().positive().optional(),
  reason: z.string().min(2).max(500).optional(),
  destination: z
    .object({
      kind: z.literal('bank'),
      bank_code: z.string().min(1),
      account_no: z.string().min(6),
      account_name: z.string().min(2),
    })
    .optional(),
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

    let json: unknown = {};
    try {
      const text = await req.text();
      json = text ? JSON.parse(text) : {};
    } catch {
      return NextResponse.json({ error: 'Invalid JSON request body' }, { status: 400 });
    }

    const parsed = releaseSchema.safeParse(json);
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Validation failed', details: parsed.error.flatten().fieldErrors },
        { status: 400 }
      );
    }

    const result = await executeHarePayRelease({
      orderId,
      user,
      requestedAmountMinor: parsed.data.amountMinor,
      reason: parsed.data.reason,
      destinationOverride: parsed.data.destination,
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
    console.error('[harepay-release] Unexpected error:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Internal server error' },
      { status: 500 }
    );
  }
}
