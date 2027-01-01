/**
 * POST /api/payments/harepay/bank/resolve
 *
 * Validates and resolves a seller's Nigerian bank account via HarePay's
 * documented POST /v1/bank/resolve (NIP name-enquiry) endpoint.
 * Enforces seller ownership and never logs raw account numbers.
 * Does not modify existing Paystack banking routes.
 */

import { NextResponse } from 'next/server';
import { z } from 'zod';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { harePayClient, HarePayError } from '@/lib/payment/harepay';
import { getAuthenticatedUser } from '@/lib/payment/harepay-auth';

export const dynamic = 'force-dynamic';

const resolveSchema = z.object({
  bankCode: z.string().min(2).max(20),
  accountNumber: z.string().regex(/^\d{10}$/, 'Account number must be exactly 10 digits'),
  saveToProfile: z.boolean().optional().default(false),
});

export async function POST(req: Request) {
  try {
    const user = await getAuthenticatedUser();
    if (!user) {
      return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
    }

    let json: unknown;
    try {
      json = await req.json();
    } catch {
      return NextResponse.json({ error: 'Invalid JSON request body' }, { status: 400 });
    }

    const parsed = resolveSchema.safeParse(json);
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Validation failed', details: parsed.error.flatten().fieldErrors },
        { status: 400 }
      );
    }

    const { bankCode, accountNumber, saveToProfile } = parsed.data;
    const idemKey = harePayClient.generateIdempotencyKey(
      'bank_resolve',
      `${user.id}-${bankCode}-${accountNumber.slice(-4)}`
    );

    const { data } = await harePayClient.resolveBankAccount(
      {
        bank_code: bankCode,
        account_no: accountNumber,
      },
      idemKey
    );

    const resolvedName = typeof data?.account_name === 'string' ? data.account_name.trim() : '';
    if (!resolvedName) {
      return NextResponse.json(
        { error: 'Unable to verify account holder name with HarePay' },
        { status: 422 }
      );
    }

    if (saveToProfile) {
      const { error: saveErr } = await supabaseAdmin
        .from('users')
        .update({
          bank_code: bankCode,
          account_number: accountNumber,
          account_name: resolvedName,
          updated_at: new Date().toISOString(),
        })
        .eq('id', user.id);

      if (saveErr) {
        console.error('[harepay-bank-resolve] Failed to persist seller bank details for user:', user.id);
        return NextResponse.json(
          { error: 'Account verified but failed to save to profile' },
          { status: 500 }
        );
      }
    }

    return NextResponse.json({
      success: true,
      bankCode,
      accountNumberLast4: accountNumber.slice(-4),
      accountName: resolvedName,
      saved: saveToProfile,
    });
  } catch (error) {
    if (error instanceof HarePayError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.status >= 400 && error.status < 600 ? error.status : 502 }
      );
    }
    console.error('[harepay-bank-resolve] Unexpected error');
    return NextResponse.json(
      { error: 'Unable to resolve bank account' },
      { status: 500 }
    );
  }
}
