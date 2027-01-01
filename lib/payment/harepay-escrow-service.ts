/**
 * Canonical HarePay Escrow Execution Service (Server-Only)
 *
 * Single source of truth for ALL HarePay release and refund operations.
 * Both route families:
 *   - /api/payments/harepay/escrow/[id]/{release,refund}
 *   - /api/escrow/[id]/{release,refund}
 * delegate here so authorization, row locking, commission deduction,
 * idempotency keys, and double-entry accounting are always identical.
 */

import { supabaseAdmin } from '@/lib/supabase/admin';
import {
  harePayClient,
  HarePayError,
  type HarePayPayoutDestination,
} from '@/lib/payment/harepay';
import type { AuthenticatedUser } from '@/lib/payment/harepay-auth';
import { calculateOrderFeeSplitMinor } from '@/lib/payment/harepay-ledger';

if (typeof window !== 'undefined') {
  throw new Error('lib/payment/harepay-escrow-service.ts is server-only.');
}

export class EscrowServiceError extends Error {
  status: number;
  code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'EscrowServiceError';
    this.status = status;
    this.code = code;
  }
}

function mapRpcError(err: { message?: string }): EscrowServiceError {
  const msg = err.message || 'Database escrow operation failed';
  if (msg.includes('ORDER_NOT_FOUND')) return new EscrowServiceError('Order not found', 404, 'ORDER_NOT_FOUND');
  if (msg.includes('NOT_HAREPAY_ORDER')) return new EscrowServiceError('Order is not a HarePay order', 400, 'NOT_HAREPAY_ORDER');
  if (msg.includes('DISPUTE_HOLD_ACTIVE')) return new EscrowServiceError('Funds are under a dispute hold. Lift the hold before releasing.', 409, 'DISPUTE_HOLD_ACTIVE');
  if (msg.includes('DELIVERY_NOT_CONFIRMED')) return new EscrowServiceError('Buyer must confirm delivery before releasing funds.', 400, 'DELIVERY_NOT_CONFIRMED');
  if (msg.includes('NO_HELD_FUNDS')) return new EscrowServiceError('No held funds found for this order.', 400, 'NO_HELD_FUNDS');
  if (msg.includes('NO_RELEASABLE_BALANCE')) return new EscrowServiceError('No remaining releasable seller balance.', 400, 'NO_RELEASABLE_BALANCE');
  if (msg.includes('NO_REFUNDABLE_BALANCE')) return new EscrowServiceError('No remaining refundable balance.', 400, 'NO_REFUNDABLE_BALANCE');
  if (msg.includes('MISSING_PAYMENT_INTENT')) return new EscrowServiceError('Order has no harepay_payment_intent_id recorded.', 422, 'MISSING_PAYMENT_INTENT');
  if (msg.includes('PARTIAL_RELEASE_ADMIN_ONLY')) return new EscrowServiceError('Only admins can perform partial releases.', 403, 'PARTIAL_RELEASE_ADMIN_ONLY');
  if (msg.includes('EXCEEDS_RELEASABLE_BALANCE')) return new EscrowServiceError('Requested release exceeds remaining releasable seller balance.', 400, 'EXCEEDS_RELEASABLE_BALANCE');
  if (msg.includes('EXCEEDS_REFUNDABLE_BALANCE')) return new EscrowServiceError('Requested refund exceeds remaining refundable balance.', 400, 'EXCEEDS_REFUNDABLE_BALANCE');
  return new EscrowServiceError(msg, 500, 'RPC_ERROR');
}

function extractMoneyMinor(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, Math.round(value));
  if (value && typeof value === 'object' && 'amount' in value) {
    const inner = (value as { amount?: unknown }).amount;
    if (typeof inner === 'number' && Number.isFinite(inner)) return Math.max(0, Math.round(inner));
  }
  return 0;
}

export interface ExecuteReleaseInput {
  orderId: string;
  user: AuthenticatedUser;
  requestedAmountMinor?: number;
  reason?: string;
  destinationOverride?: HarePayPayoutDestination;
}

export interface ExecuteReleaseOutput {
  success: true;
  orderId: string;
  actionId: string;
  releaseType: 'partial' | 'full';
  payoutAmountMinor: number;
  commissionPortionMinor: number;
  currency: string;
  escrowState: string;
  orderStatus: string;
  payoutId: string | null;
  payoutStatus: string | null;
  idempotencyKey: string;
  idempotentReplayed: boolean;
  httpStatus: number;
}

export async function executeHarePayRelease(
  input: ExecuteReleaseInput
): Promise<ExecuteReleaseOutput> {
  const { orderId, user, requestedAmountMinor, reason, destinationOverride } = input;

  // 1. Pre-fetch order for authorization & bank details (authoritative lock happens inside RPC)
  const { data: order, error: orderErr } = await supabaseAdmin
    .from('orders')
    .select(
      'id, buyer_id, seller_id, payment_provider, platform_fee, seller_receives, harepay_held_amount_minor, harepay_platform_fee_minor, harepay_seller_payable_minor'
    )
    .eq('id', orderId)
    .maybeSingle();

  if (orderErr || !order) {
    throw new EscrowServiceError('Order not found', 404, 'ORDER_NOT_FOUND');
  }

  if (order.payment_provider !== 'harepay') {
    throw new EscrowServiceError('Order is not a HarePay order', 400, 'NOT_HAREPAY_ORDER');
  }

  const isBuyer = order.buyer_id === user.id;
  if (!isBuyer && !user.isAdmin) {
    throw new EscrowServiceError(
      'Only the buyer (after delivery) or an admin can release funds',
      403,
      'FORBIDDEN'
    );
  }

  if (destinationOverride && !user.isAdmin) {
    throw new EscrowServiceError(
      'Only admins can override the payout destination',
      403,
      'FORBIDDEN'
    );
  }

  // 2. Resolve & verify seller payout destination BEFORE reserving
  let destination = destinationOverride;
  if (!destination) {
    const { data: seller } = await supabaseAdmin
      .from('users')
      .select('bank_code, account_number, account_name')
      .eq('id', order.seller_id)
      .maybeSingle();

    if (!seller?.bank_code || !seller?.account_number || !seller?.account_name) {
      throw new EscrowServiceError(
        'Seller bank details (bank_code, account_number, account_name) are incomplete. Update seller bank settings before payout.',
        422,
        'MISSING_BANK_DETAILS'
      );
    }

    destination = {
      kind: 'bank',
      bank_code: seller.bank_code,
      account_no: seller.account_number,
      account_name: seller.account_name,
    };
  }

  // 3. Calculate order-level commission & seller payable split using existing lib/platform-fees.ts
  const heldMinor = Number(order.harepay_held_amount_minor ?? 0);
  const split = calculateOrderFeeSplitMinor(
    heldMinor,
    order.harepay_platform_fee_minor ? order.harepay_platform_fee_minor / 100 : order.platform_fee,
    order.harepay_seller_payable_minor ? order.harepay_seller_payable_minor / 100 : order.seller_receives
  );

  // 4. Atomically lock order & reserve payout + proportional commission in Postgres
  const { data: reservedRows, error: reserveErr } = await supabaseAdmin.rpc(
    'reserve_harepay_release',
    {
      p_order_id: orderId,
      p_actor_id: user.id,
      p_is_admin: user.isAdmin,
      p_requested_seller_minor: requestedAmountMinor ?? null,
      p_platform_fee_total_minor: split.platformFeeMinor,
      p_seller_payable_total_minor: split.sellerPayableMinor,
      p_reason: reason ?? null,
    }
  );

  if (reserveErr) {
    throw mapRpcError(reserveErr);
  }

  const reservation = Array.isArray(reservedRows) ? reservedRows[0] : reservedRows;
  if (!reservation?.action_id || !reservation?.idempotency_key) {
    throw new EscrowServiceError('Release reservation RPC returned empty result', 500);
  }

  const actionId: string = reservation.action_id;
  const idemKey: string = reservation.idempotency_key;
  const payoutMinor = Number(reservation.payout_amount_minor);
  const commissionMinor = Number(reservation.commission_portion_minor ?? 0);
  const currency = String(reservation.currency || 'NGN').toUpperCase();
  const isPartial = Boolean(reservation.is_partial);

  // 5. Call HarePay POST /v1/payouts with server-generated attempt-scoped idempotency key
  let payout;
  let httpStatus = 200;
  let idempotentReplayed = false;
  try {
    const res = await harePayClient.createPayout(
      {
        amount: { amount: payoutMinor, currency },
        rail: 'bank',
        destination,
        reference: actionId,
      },
      idemKey
    );
    payout = res.data;
    httpStatus = res.status;
    idempotentReplayed = res.idempotentReplayed;
  } catch (err) {
    // Release reservation cleanly on deterministic HarePay API failure (4xx)
    // For ambiguous network timeouts (502/504), leave action pending for reconciliation!
    if (err instanceof HarePayError && err.status >= 400 && err.status < 500) {
      await supabaseAdmin.rpc('finalize_harepay_payout', {
        p_action_id: actionId,
        p_outcome: 'failed',
        p_provider_ref: null,
        p_provider_fee_minor: 0,
        p_event_id: null,
        p_meta: {
          harepay_http_status: err.status,
          harepay_error_code: err.code ?? null,
          harepay_error_message: err.message,
        },
      });
      throw new EscrowServiceError(err.message, err.status, err.code);
    }
    throw new EscrowServiceError(
      err instanceof Error ? err.message : 'HarePay payout request failed; action left pending for reconciliation.',
      err instanceof HarePayError ? err.status : 502,
      err instanceof HarePayError ? err.code : 'PAYOUT_NETWORK_ERROR'
    );
  }

  const payoutId = typeof payout?.id === 'string' ? payout.id : payout?.reference ?? null;
  const providerFeeMinor = extractMoneyMinor((payout as Record<string, unknown>)?.fee);
  const rawStatus = typeof payout?.status === 'string' ? payout.status : 'processing';
  const outcome: 'paid' | 'failed' | 'returned' | 'pending' =
    rawStatus === 'paid'
      ? 'paid'
      : rawStatus === 'failed'
        ? 'failed'
        : rawStatus === 'returned'
          ? 'returned'
          : 'pending';

  // 6. Finalize atomically in Postgres (posts balanced ledger entries if outcome === 'paid')
  const { data: finalizedRows, error: finalErr } = await supabaseAdmin.rpc(
    'finalize_harepay_payout',
    {
      p_action_id: actionId,
      p_outcome: outcome,
      p_provider_ref: payoutId,
      p_provider_fee_minor: providerFeeMinor,
      p_event_id: null,
      p_meta: {
        harepay_http_status: httpStatus,
        harepay_status: rawStatus,
        idempotent_replayed: idempotentReplayed,
      },
    }
  );

  if (finalErr) {
    console.error('[harepay-escrow-service] Finalize payout RPC failed:', finalErr);
    throw new EscrowServiceError(
      'Payout sent to HarePay but failed to finalize locally; reconciliation required.',
      500,
      'FINALIZE_FAILED'
    );
  }

  const finalized = Array.isArray(finalizedRows) ? finalizedRows[0] : finalizedRows;

  return {
    success: true,
    orderId,
    actionId,
    releaseType: isPartial ? 'partial' : 'full',
    payoutAmountMinor: payoutMinor,
    commissionPortionMinor: commissionMinor,
    currency,
    escrowState: finalized?.new_escrow_state ?? 'PAID_HELD',
    orderStatus: finalized?.new_order_status ?? 'delivered',
    payoutId,
    payoutStatus: rawStatus,
    idempotencyKey: idemKey,
    idempotentReplayed,
    httpStatus,
  };
}

export interface ExecuteRefundInput {
  orderId: string;
  user: AuthenticatedUser;
  requestedAmountMinor?: number;
  reason: string;
}

export interface ExecuteRefundOutput {
  success: true;
  orderId: string;
  actionId: string;
  refundType: 'partial' | 'full';
  refundAmountMinor: number;
  currency: string;
  escrowState: string;
  orderStatus: string;
  refundId: string | null;
  refundStatus: string;
  idempotencyKey: string;
  idempotentReplayed: boolean;
  httpStatus: number;
}

export async function executeHarePayRefund(
  input: ExecuteRefundInput
): Promise<ExecuteRefundOutput> {
  const { orderId, user, requestedAmountMinor, reason } = input;

  if (!user.isAdmin) {
    throw new EscrowServiceError('Only platform admins can initiate refunds', 403, 'FORBIDDEN');
  }

  // 1. Atomically lock order & reserve refundable balance in Postgres
  const { data: reservedRows, error: reserveErr } = await supabaseAdmin.rpc(
    'reserve_harepay_refund',
    {
      p_order_id: orderId,
      p_actor_id: user.id,
      p_requested_amount_minor: requestedAmountMinor ?? null,
      p_reason: reason,
    }
  );

  if (reserveErr) {
    throw mapRpcError(reserveErr);
  }

  const reservation = Array.isArray(reservedRows) ? reservedRows[0] : reservedRows;
  if (!reservation?.action_id || !reservation?.idempotency_key) {
    throw new EscrowServiceError('Refund reservation RPC returned empty result', 500);
  }

  const actionId: string = reservation.action_id;
  const idemKey: string = reservation.idempotency_key;
  const refundMinor = Number(reservation.refund_amount_minor);
  const currency = String(reservation.currency || 'NGN').toUpperCase();
  const paymentIntentId = String(reservation.payment_intent_id);
  const isPartial = Boolean(reservation.is_partial);

  // 2. Call HarePay POST /v1/payment_intents/{id}/refund with OpenAPI-compliant AmountInput object
  let refund;
  let httpStatus = 202;
  let idempotentReplayed = false;
  try {
    const res = await harePayClient.refundPaymentIntent(
      paymentIntentId,
      {
        amount: {
          amount: refundMinor,
          currency,
        },
        reference: actionId,
        reason,
      },
      idemKey
    );
    refund = res.data;
    httpStatus = res.status;
    idempotentReplayed = res.idempotentReplayed;
  } catch (err) {
    if (err instanceof HarePayError && err.status >= 400 && err.status < 500) {
      await supabaseAdmin.rpc('finalize_harepay_refund', {
        p_action_id: actionId,
        p_outcome: 'failed',
        p_provider_ref: null,
        p_event_id: null,
        p_meta: {
          harepay_http_status: err.status,
          harepay_error_code: err.code ?? null,
          harepay_error_message: err.message,
        },
      });
      throw new EscrowServiceError(err.message, err.status, err.code);
    }
    throw new EscrowServiceError(
      err instanceof Error ? err.message : 'HarePay refund request failed; action left pending for reconciliation.',
      err instanceof HarePayError ? err.status : 502,
      err instanceof HarePayError ? err.code : 'REFUND_NETWORK_ERROR'
    );
  }

  const refundId = typeof refund?.id === 'string' ? refund.id : null;
  const rawStatus = typeof refund?.status === 'string' ? refund.status : 'pending';
  const outcome: 'completed' | 'rejected' | 'failed' | 'pending' =
    rawStatus === 'completed'
      ? 'completed'
      : rawStatus === 'rejected'
        ? 'rejected'
        : rawStatus === 'failed'
          ? 'failed'
          : 'pending';

  // 3. Record refund reference & finalize if synchronously resolved
  const { data: finalizedRows, error: finalErr } = await supabaseAdmin.rpc(
    'finalize_harepay_refund',
    {
      p_action_id: actionId,
      p_outcome: outcome,
      p_provider_ref: refundId,
      p_event_id: null,
      p_meta: {
        harepay_http_status: httpStatus,
        harepay_status: rawStatus,
        idempotent_replayed: idempotentReplayed,
      },
    }
  );

  if (finalErr) {
    console.error('[harepay-escrow-service] Finalize refund RPC failed:', finalErr);
    throw new EscrowServiceError(
      'Refund requested at HarePay but failed to finalize locally; reconciliation required.',
      500,
      'FINALIZE_FAILED'
    );
  }

  const finalized = Array.isArray(finalizedRows) ? finalizedRows[0] : finalizedRows;

  return {
    success: true,
    orderId,
    actionId,
    refundType: isPartial ? 'partial' : 'full',
    refundAmountMinor: refundMinor,
    currency,
    escrowState: finalized?.new_escrow_state ?? 'PAID_HELD',
    orderStatus: finalized?.new_order_status ?? 'payment_held',
    refundId,
    refundStatus: rawStatus,
    idempotencyKey: idemKey,
    idempotentReplayed,
    httpStatus,
  };
}
