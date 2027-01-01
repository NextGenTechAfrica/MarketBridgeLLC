/**
 * MarketBridge Double-Entry Ledger & Fee Split Helpers (Server-Only)
 *
 * Reuses the existing platform-fee calculation from lib/platform-fees.ts
 * (no new commission rate introduced) and records balanced, immutable
 * debit/credit entries via public.post_balanced_ledger_tx().
 *
 * NOTE: Internal ledger balances reflect MarketBridge accounting liabilities.
 * They do NOT prove funds remain in HarePay's merchant balance.
 */

import { supabaseAdmin } from '@/lib/supabase/admin';
import { calculateOrderFee } from '@/lib/platform-fees';

if (typeof window !== 'undefined') {
  throw new Error('lib/payment/harepay-ledger.ts is server-only.');
}

export interface OrderFeeSplitMinor {
  grossMinor: number;
  platformFeeMinor: number;
  sellerPayableMinor: number;
}

/**
 * Computes minor-unit (e.g. kobo) platform commission & seller payable
 * using the existing repository fee configuration (`calculateOrderFee`).
 * Never hardcodes a new commission rate.
 */
export function calculateOrderFeeSplitMinor(
  heldAmountMinor: number,
  existingPlatformFeeMajor?: number | null,
  existingSellerReceivesMajor?: number | null
): OrderFeeSplitMinor {
  const grossMinor = Math.max(0, Math.round(heldAmountMinor));
  if (grossMinor === 0) {
    return { grossMinor: 0, platformFeeMinor: 0, sellerPayableMinor: 0 };
  }

  // Respect order-level persisted fee split if already computed & valid
  if (
    typeof existingPlatformFeeMajor === 'number' &&
    existingPlatformFeeMajor > 0 &&
    typeof existingSellerReceivesMajor === 'number' &&
    existingSellerReceivesMajor >= 0
  ) {
    const feeMinor = Math.min(grossMinor, Math.round(existingPlatformFeeMajor * 100));
    const sellerMinor = Math.max(0, grossMinor - feeMinor);
    return {
      grossMinor,
      platformFeeMinor: feeMinor,
      sellerPayableMinor: sellerMinor,
    };
  }

  // Fall back to canonical lib/platform-fees.ts calculation
  const grossMajor = grossMinor / 100;
  const { platformFee } = calculateOrderFee(grossMajor);
  const feeMinor = Math.min(grossMinor, Math.max(0, Math.round(platformFee * 100)));
  return {
    grossMinor,
    platformFeeMinor: feeMinor,
    sellerPayableMinor: Math.max(0, grossMinor - feeMinor),
  };
}

/**
 * Posts balanced double-entry ledger transaction when HarePay confirms
 * payment_intent.succeeded (Debit harepay_clearing / Credit escrow_liability).
 */
export async function recordPaymentHeldLedger(params: {
  orderId: string;
  sellerId: string | null;
  amountMinor: number;
  currency: string;
  paymentIntentId: string | null;
  eventId: string;
}): Promise<string | null> {
  const { orderId, sellerId, amountMinor, currency, paymentIntentId, eventId } = params;
  if (amountMinor <= 0) return null;

  const { data, error } = await supabaseAdmin.rpc('post_balanced_ledger_tx', {
    p_idempotency_key: `ledger:payment_held:${orderId}:${paymentIntentId ?? eventId}`,
    p_tx_type: 'payment_received',
    p_order_id: orderId,
    p_provider_ref: paymentIntentId,
    p_currency: currency.toUpperCase(),
    p_description: `HarePay payment confirmed & held for order ${orderId}`,
    p_metadata: { event_id: eventId, payment_intent_id: paymentIntentId },
    p_entries: [
      {
        account_code: 'harepay_clearing',
        entry_side: 'debit',
        amount_minor: amountMinor,
        owner_id: sellerId ?? '',
      },
      {
        account_code: 'escrow_liability',
        entry_side: 'credit',
        amount_minor: amountMinor,
        owner_id: sellerId ?? '',
      },
    ],
  });

  if (error) {
    console.error('[harepay-ledger] Failed to post payment_received ledger tx:', error);
    return null;
  }

  return typeof data === 'string' ? data : null;
}
