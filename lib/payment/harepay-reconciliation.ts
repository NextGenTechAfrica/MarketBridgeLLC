/**
 * MarketBridge HarePay Reconciliation Service (Server-Only, Read-Only)
 *
 * Compares internal MarketBridge records (orders, harepay_escrow_actions,
 * ledger_entries) against HarePay's read-only API endpoints:
 *   - GET /v1/balances
 *   - GET /v1/payment_intents
 *   - GET /v1/payouts
 *   - GET /v1/refunds
 *
 * Safe to rerun: never mutates orders, never posts duplicate ledger entries,
 * and never initiates any payouts or refunds automatically.
 */

import { supabaseAdmin } from '@/lib/supabase/admin';
import { harePayClient } from '@/lib/payment/harepay';

if (typeof window !== 'undefined') {
  throw new Error('lib/payment/harepay-reconciliation.ts is server-only.');
}

export interface ReconciliationIssue {
  category:
    | 'unmatched_payment'
    | 'pending_payout'
    | 'failed_or_returned_payout'
    | 'refund_discrepancy'
    | 'ledger_imbalance'
    | 'stuck_order'
    | 'balance_shortfall';
  severity: 'info' | 'warning' | 'critical';
  orderId?: string;
  providerRef?: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface HarePayReconciliationReport {
  generatedAt: string;
  providerAvailable: boolean;
  providerError?: string;
  summary: {
    ordersChecked: number;
    actionsChecked: number;
    internalHeldLiabilityMinor: number;
    harePayAvailableMinor: number | null;
    harePayPendingMinor: number | null;
    harePayReservedMinor: number | null;
    issueCount: number;
    criticalCount: number;
  };
  issues: ReconciliationIssue[];
}

function readMinor(val: unknown): number {
  if (typeof val === 'number' && Number.isFinite(val)) return Math.round(val);
  if (val && typeof val === 'object' && 'amount' in val) {
    const inner = (val as { amount?: unknown }).amount;
    if (typeof inner === 'number' && Number.isFinite(inner)) return Math.round(inner);
  }
  return 0;
}

export async function runHarePayReconciliation(): Promise<HarePayReconciliationReport> {
  const issues: ReconciliationIssue[] = [];
  const generatedAt = new Date().toISOString();

  // 1. Load internal HarePay orders & escrow actions
  const [{ data: orders }, { data: actions }, { data: ledgerRows }] = await Promise.all([
    supabaseAdmin
      .from('orders')
      .select(
        'id, status, harepay_escrow_state, harepay_payment_intent_id, harepay_held_amount_minor, harepay_released_amount_minor, harepay_pending_release_minor, harepay_refunded_amount_minor, harepay_pending_refund_minor, harepay_currency, updated_at'
      )
      .eq('payment_provider', 'harepay')
      .limit(500),
    supabaseAdmin
      .from('harepay_escrow_actions')
      .select('id, order_id, action_type, amount_minor, status, provider_ref, currency, created_at')
      .order('created_at', { ascending: false })
      .limit(500),
    supabaseAdmin
      .from('ledger_entries')
      .select('transaction_id, entry_side, amount_minor, currency')
      .limit(2000),
  ]);

  const orderList = orders ?? [];
  const actionList = actions ?? [];

  // 2. Compute total internal unpaid liability across HarePay orders
  let internalHeldLiabilityMinor = 0;
  const orderByPaymentIntent = new Map<string, (typeof orderList)[number]>();
  const staleThresholdMs = Date.now() - 24 * 60 * 60 * 1000;

  for (const o of orderList) {
    if (o.harepay_payment_intent_id) {
      orderByPaymentIntent.set(o.harepay_payment_intent_id, o);
    }

    const held = Number(o.harepay_held_amount_minor ?? 0);
    const released = Number(o.harepay_released_amount_minor ?? 0);
    const refunded = Number(o.harepay_refunded_amount_minor ?? 0);
    const remaining = Math.max(0, held - released - refunded);
    if (o.harepay_escrow_state && o.harepay_escrow_state !== 'AWAITING_PAYMENT') {
      internalHeldLiabilityMinor += remaining;
    }

    const updatedMs = o.updated_at ? new Date(o.updated_at).getTime() : 0;
    if (
      (Number(o.harepay_pending_release_minor ?? 0) > 0 ||
        Number(o.harepay_pending_refund_minor ?? 0) > 0) &&
      updatedMs > 0 &&
      updatedMs < staleThresholdMs
    ) {
      issues.push({
        category: 'stuck_order',
        severity: 'warning',
        orderId: o.id,
        message: 'Order has pending release or refund reservation older than 24 hours.',
        details: {
          escrowState: o.harepay_escrow_state,
          pendingReleaseMinor: o.harepay_pending_release_minor,
          pendingRefundMinor: o.harepay_pending_refund_minor,
        },
      });
    }
  }

  // 3. Check double-entry ledger balance per transaction
  const txBalance = new Map<string, { debits: number; credits: number }>();
  for (const row of ledgerRows ?? []) {
    const entry = txBalance.get(row.transaction_id) ?? { debits: 0, credits: 0 };
    if (row.entry_side === 'debit') entry.debits += Number(row.amount_minor ?? 0);
    if (row.entry_side === 'credit') entry.credits += Number(row.amount_minor ?? 0);
    txBalance.set(row.transaction_id, entry);
  }
  for (const [txId, sums] of txBalance.entries()) {
    if (sums.debits !== sums.credits) {
      issues.push({
        category: 'ledger_imbalance',
        severity: 'critical',
        message: `Ledger transaction ${txId} is unbalanced (debits=${sums.debits}, credits=${sums.credits}).`,
        details: { transactionId: txId, debits: sums.debits, credits: sums.credits },
      });
    }
  }

  // 4. Query HarePay read-only APIs
  let providerAvailable = true;
  let providerError: string | undefined;
  let harePayAvailableMinor: number | null = null;
  let harePayPendingMinor: number | null = null;
  let harePayReservedMinor: number | null = null;

  try {
    const [balRes, piRes, payoutRes, refundRes] = await Promise.all([
      harePayClient.listBalances(),
      harePayClient.listPaymentIntents(100),
      harePayClient.listPayouts(100),
      harePayClient.listRefunds(100),
    ]);

    const ngnBalance = (balRes.data?.data ?? []).find(
      (b) => String(b.asset ?? '').toUpperCase() === 'NGN'
    );
    if (ngnBalance) {
      harePayAvailableMinor = readMinor(ngnBalance.available);
      harePayPendingMinor = readMinor(ngnBalance.pending);
      harePayReservedMinor = readMinor(ngnBalance.reserved);

      if (harePayAvailableMinor + harePayPendingMinor < internalHeldLiabilityMinor) {
        issues.push({
          category: 'balance_shortfall',
          severity: 'critical',
          message:
            'HarePay NGN available + pending balance is lower than internal unpaid order liabilities.',
          details: {
            internalHeldLiabilityMinor,
            harePayAvailableMinor,
            harePayPendingMinor,
            harePayReservedMinor,
          },
        });
      }
    }

    // Check succeeded payment intents against internal orders
    for (const pi of piRes.data?.data ?? []) {
      const status = String(pi.status ?? '').toLowerCase();
      const piId = typeof pi.id === 'string' ? pi.id : undefined;
      if (status === 'succeeded' && piId) {
        const order = orderByPaymentIntent.get(piId);
        if (!order) {
          issues.push({
            category: 'unmatched_payment',
            severity: 'critical',
            providerRef: piId,
            message: `HarePay payment_intent ${piId} succeeded but is not linked to any MarketBridge order.`,
          });
        } else if (order.harepay_escrow_state === 'AWAITING_PAYMENT') {
          issues.push({
            category: 'unmatched_payment',
            severity: 'warning',
            orderId: order.id,
            providerRef: piId,
            message: `Order ${order.id} is still AWAITING_PAYMENT locally despite HarePay payment_intent ${piId} succeeding.`,
          });
        }
      }
    }

    // Check payouts
    const actionByProviderRef = new Map<string, (typeof actionList)[number]>();
    for (const a of actionList) {
      if (a.provider_ref) actionByProviderRef.set(a.provider_ref, a);
    }

    for (const po of payoutRes.data?.data ?? []) {
      const poId = typeof po.id === 'string' ? po.id : undefined;
      const poStatus = String(po.status ?? '').toLowerCase();
      const action = poId ? actionByProviderRef.get(poId) : undefined;

      if (poStatus === 'scheduled' || poStatus === 'processing' || poStatus === 'pending_approval') {
        issues.push({
          category: 'pending_payout',
          severity: 'info',
          orderId: action?.order_id,
          providerRef: poId,
          message: `Payout ${poId ?? 'unknown'} is still ${poStatus} on HarePay.`,
        });
      } else if (poStatus === 'failed' || poStatus === 'returned') {
        if (!action || action.status !== 'failed') {
          issues.push({
            category: 'failed_or_returned_payout',
            severity: 'critical',
            orderId: action?.order_id,
            providerRef: poId,
            message: `Payout ${poId ?? 'unknown'} is ${poStatus} on HarePay but local action status is ${action?.status ?? 'missing'}.`,
          });
        }
      }
    }

    // Check refunds
    for (const rf of refundRes.data?.data ?? []) {
      const rfId = typeof rf.id === 'string' ? rf.id : undefined;
      const rfStatus = String(rf.status ?? '').toLowerCase();
      const action = rfId ? actionByProviderRef.get(rfId) : undefined;

      if (
        (rfStatus === 'completed' && action && action.status !== 'completed') ||
        ((rfStatus === 'rejected' || rfStatus === 'failed') && action && action.status !== 'failed')
      ) {
        issues.push({
          category: 'refund_discrepancy',
          severity: 'critical',
          orderId: action?.order_id,
          providerRef: rfId,
          message: `Refund ${rfId ?? 'unknown'} is ${rfStatus} on HarePay but local action status is ${action.status}.`,
        });
      }
    }
  } catch (err) {
    providerAvailable = false;
    providerError = err instanceof Error ? err.message : 'Could not reach HarePay API';
  }

  return {
    generatedAt,
    providerAvailable,
    providerError,
    summary: {
      ordersChecked: orderList.length,
      actionsChecked: actionList.length,
      internalHeldLiabilityMinor,
      harePayAvailableMinor,
      harePayPendingMinor,
      harePayReservedMinor,
      issueCount: issues.length,
      criticalCount: issues.filter((i) => i.severity === 'critical').length,
    },
    issues,
  };
}
