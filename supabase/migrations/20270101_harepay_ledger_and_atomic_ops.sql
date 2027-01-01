-- =========================================================================
-- MarketBridge HarePay Remediation — Migration 2
-- Immutable Double-Entry Financial Ledger & Atomic Release/Refund RPCs
--
-- IMPORTANT:
-- Ledger balances represent internal MarketBridge accounting liabilities.
-- They are NOT proof that funds remain in HarePay's merchant balance.
-- Always reconcile against HarePay GET /v1/balances and configure reserves
-- in HarePay dashboard / PUT /v1/me/settlement.
-- =========================================================================

-- 1. Extend public.orders with atomic reservation & accounting tracking columns
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS harepay_platform_fee_minor BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS harepay_seller_payable_minor BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS harepay_provider_fee_minor BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS harepay_pending_release_minor BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS harepay_pending_refund_minor BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS harepay_release_attempt INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS harepay_refund_attempt INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS harepay_checkout_attempt INTEGER NOT NULL DEFAULT 0;

-- 2. Double-Entry Chart of Accounts
CREATE TABLE IF NOT EXISTS public.ledger_accounts (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  account_type TEXT NOT NULL CHECK (account_type IN ('asset', 'liability', 'equity', 'revenue', 'expense')),
  description TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.ledger_accounts (code, name, account_type, description) VALUES
  ('harepay_clearing', 'HarePay Merchant Clearing', 'asset', 'Gross funds expected/settled in HarePay merchant balance (internal book value; verify via /v1/balances)'),
  ('escrow_liability', 'Buyer Order Escrow Liability', 'liability', 'Funds received for orders awaiting fulfilment, release, or refund'),
  ('seller_payable', 'Seller Payable Balance', 'liability', 'Net seller proceeds earned after commission deduction, awaiting or undergoing payout'),
  ('payout_clearing', 'Payout In-Flight Clearing', 'liability', 'Seller payouts initiated with HarePay awaiting final paid/failed confirmation'),
  ('refund_clearing', 'Refund In-Flight Clearing', 'liability', 'Buyer refunds initiated with HarePay awaiting completion/rejection'),
  ('platform_commission_revenue', 'Platform Commission Revenue', 'revenue', 'MarketBridge commission retained from completed/released orders'),
  ('provider_fee_expense', 'Provider Processing & Payout Fees', 'expense', 'Actual HarePay processing/payout fees reported by provider'),
  ('dispute_suspense', 'Dispute Suspense Liability', 'liability', 'Funds frozen under active dispute pending resolution')
ON CONFLICT (code) DO NOTHING;

-- 3. Immutable Ledger Transactions Header
CREATE TABLE IF NOT EXISTS public.ledger_transactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID REFERENCES public.orders(id) ON DELETE RESTRICT,
  idempotency_key TEXT UNIQUE NOT NULL,
  tx_type TEXT NOT NULL CHECK (tx_type IN (
    'payment_received',
    'provider_processing_fee',
    'commission_accrued',
    'release_reserved',
    'payout_settled',
    'payout_reversed',
    'provider_payout_fee',
    'refund_reserved',
    'refund_settled',
    'refund_reversed',
    'dispute_frozen',
    'dispute_unfrozen',
    'manual_adjustment'
  )),
  provider_ref TEXT,
  currency TEXT NOT NULL DEFAULT 'NGN',
  description TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ledger_tx_order ON public.ledger_transactions (order_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ledger_tx_provider_ref ON public.ledger_transactions (provider_ref) WHERE provider_ref IS NOT NULL;

-- 4. Immutable Double-Entry Ledger Lines
CREATE TABLE IF NOT EXISTS public.ledger_entries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  transaction_id UUID NOT NULL REFERENCES public.ledger_transactions(id) ON DELETE RESTRICT,
  account_code TEXT NOT NULL REFERENCES public.ledger_accounts(code) ON DELETE RESTRICT,
  order_id UUID REFERENCES public.orders(id) ON DELETE RESTRICT,
  owner_id UUID REFERENCES public.users(id) ON DELETE RESTRICT,
  entry_side TEXT NOT NULL CHECK (entry_side IN ('debit', 'credit')),
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL DEFAULT 'NGN',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ledger_entries_tx ON public.ledger_entries (transaction_id);
CREATE INDEX IF NOT EXISTS idx_ledger_entries_order ON public.ledger_entries (order_id);
CREATE INDEX IF NOT EXISTS idx_ledger_entries_owner_account ON public.ledger_entries (owner_id, account_code) WHERE owner_id IS NOT NULL;

-- 5. Enforce immutability on ledger_transactions & ledger_entries
CREATE OR REPLACE FUNCTION public.prevent_ledger_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Ledger tables are immutable. Post a reversing transaction instead.';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_immutable_ledger_tx ON public.ledger_transactions;
CREATE TRIGGER trg_immutable_ledger_tx
  BEFORE UPDATE OR DELETE ON public.ledger_transactions
  FOR EACH ROW EXECUTE FUNCTION public.prevent_ledger_mutation();

DROP TRIGGER IF EXISTS trg_immutable_ledger_entries ON public.ledger_entries;
CREATE TRIGGER trg_immutable_ledger_entries
  BEFORE UPDATE OR DELETE ON public.ledger_entries
  FOR EACH ROW EXECUTE FUNCTION public.prevent_ledger_mutation();

-- 6. RLS on ledger tables (admin read-only; writes strictly via service_role RPCs)
ALTER TABLE public.ledger_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ledger_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ledger_entries ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Admins view ledger accounts" ON public.ledger_accounts;
CREATE POLICY "Admins view ledger accounts" ON public.ledger_accounts
  FOR SELECT USING (
    EXISTS (
      SELECT 1 FROM public.profiles
      WHERE profiles.id = auth.uid()
        AND profiles.role IN ('admin', 'super_admin', 'ceo', 'cofounder', 'ops_admin', 'operations_admin', 'tech_admin', 'technical_admin')
    )
  );

DROP POLICY IF EXISTS "Admins view ledger transactions" ON public.ledger_transactions;
CREATE POLICY "Admins view ledger transactions" ON public.ledger_transactions
  FOR SELECT USING (
    EXISTS (
      SELECT 1 FROM public.profiles
      WHERE profiles.id = auth.uid()
        AND profiles.role IN ('admin', 'super_admin', 'ceo', 'cofounder', 'ops_admin', 'operations_admin', 'tech_admin', 'technical_admin')
    )
  );

DROP POLICY IF EXISTS "Sellers and admins view ledger entries" ON public.ledger_entries;
CREATE POLICY "Sellers and admins view ledger entries" ON public.ledger_entries
  FOR SELECT USING (
    owner_id = auth.uid()
    OR EXISTS (
      SELECT 1 FROM public.profiles
      WHERE profiles.id = auth.uid()
        AND profiles.role IN ('admin', 'super_admin', 'ceo', 'cofounder', 'ops_admin', 'operations_admin', 'tech_admin', 'technical_admin')
    )
  );

-- 7. View: Per-seller internal payable & escrow summary (NOT proof of provider custody)
CREATE OR REPLACE VIEW public.seller_payable_balances AS
SELECT
  owner_id AS seller_id,
  currency,
  COALESCE(SUM(CASE WHEN account_code = 'seller_payable' AND entry_side = 'credit' THEN amount_minor
                    WHEN account_code = 'seller_payable' AND entry_side = 'debit'  THEN -amount_minor
                    ELSE 0 END), 0) AS eligible_payable_minor,
  COALESCE(SUM(CASE WHEN account_code = 'payout_clearing' AND entry_side = 'credit' THEN amount_minor
                    WHEN account_code = 'payout_clearing' AND entry_side = 'debit'  THEN -amount_minor
                    ELSE 0 END), 0) AS pending_payout_minor,
  COALESCE(SUM(CASE WHEN account_code = 'escrow_liability' AND entry_side = 'credit' THEN amount_minor
                    WHEN account_code = 'escrow_liability' AND entry_side = 'debit'  THEN -amount_minor
                    ELSE 0 END), 0) AS order_escrow_held_minor
FROM public.ledger_entries
WHERE owner_id IS NOT NULL
GROUP BY owner_id, currency;

-- 8. Helper RPC: Post a balanced double-entry ledger transaction atomically (idempotent)
CREATE OR REPLACE FUNCTION public.post_balanced_ledger_tx(
  p_idempotency_key TEXT,
  p_tx_type TEXT,
  p_order_id UUID,
  p_provider_ref TEXT,
  p_currency TEXT,
  p_description TEXT,
  p_metadata JSONB,
  p_entries JSONB
)
RETURNS UUID AS $$
DECLARE
  v_tx_id UUID;
  v_debits BIGINT := 0;
  v_credits BIGINT := 0;
  v_entry JSONB;
  v_amount BIGINT;
  v_side TEXT;
BEGIN
  -- Idempotency: if already posted, return existing transaction id
  SELECT id INTO v_tx_id
    FROM public.ledger_transactions
   WHERE idempotency_key = p_idempotency_key;

  IF FOUND THEN
    RETURN v_tx_id;
  END IF;

  IF p_entries IS NULL OR jsonb_typeof(p_entries) <> 'array' OR jsonb_array_length(p_entries) < 2 THEN
    RAISE EXCEPTION 'Balanced ledger transaction requires at least 2 entries';
  END IF;

  FOR v_entry IN SELECT * FROM jsonb_array_elements(p_entries)
  LOOP
    v_amount := (v_entry->>'amount_minor')::BIGINT;
    v_side := v_entry->>'entry_side';
    IF v_amount IS NULL OR v_amount <= 0 THEN
      RAISE EXCEPTION 'Ledger entry amount_minor must be > 0';
    END IF;
    IF v_side = 'debit' THEN
      v_debits := v_debits + v_amount;
    ELSIF v_side = 'credit' THEN
      v_credits := v_credits + v_amount;
    ELSE
      RAISE EXCEPTION 'Invalid ledger entry_side: %', v_side;
    END IF;
  END LOOP;

  IF v_debits <> v_credits THEN
    RAISE EXCEPTION 'Unbalanced ledger transaction (% debits != % credits) for key %',
      v_debits, v_credits, p_idempotency_key;
  END IF;

  INSERT INTO public.ledger_transactions (
    order_id, idempotency_key, tx_type, provider_ref, currency, description, metadata
  ) VALUES (
    p_order_id, p_idempotency_key, p_tx_type, p_provider_ref, UPPER(COALESCE(p_currency, 'NGN')),
    p_description, COALESCE(p_metadata, '{}'::JSONB)
  )
  RETURNING id INTO v_tx_id;

  FOR v_entry IN SELECT * FROM jsonb_array_elements(p_entries)
  LOOP
    INSERT INTO public.ledger_entries (
      transaction_id, account_code, order_id, owner_id, entry_side, amount_minor, currency
    ) VALUES (
      v_tx_id,
      v_entry->>'account_code',
      p_order_id,
      NULLIF(v_entry->>'owner_id', '')::UUID,
      v_entry->>'entry_side',
      (v_entry->>'amount_minor')::BIGINT,
      UPPER(COALESCE(p_currency, 'NGN'))
    );
  END LOOP;

  RETURN v_tx_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- 9. Atomic Release Reservation (Row-locked via SELECT ... FOR UPDATE)
--    Reserves seller payout + proportional commission cleanly BEFORE calling HarePay.
CREATE OR REPLACE FUNCTION public.reserve_harepay_release(
  p_order_id UUID,
  p_actor_id UUID,
  p_is_admin BOOLEAN,
  p_requested_seller_minor BIGINT,
  p_platform_fee_total_minor BIGINT,
  p_seller_payable_total_minor BIGINT,
  p_reason TEXT
)
RETURNS TABLE (
  action_id UUID,
  idempotency_key TEXT,
  payout_amount_minor BIGINT,
  commission_portion_minor BIGINT,
  currency TEXT,
  seller_id UUID,
  is_partial BOOLEAN
) AS $$
DECLARE
  v_order RECORD;
  v_currency TEXT;
  v_remaining_seller BIGINT;
  v_payout_minor BIGINT;
  v_commission_minor BIGINT;
  v_attempt INT;
  v_idem_key TEXT;
  v_action_id UUID;
  v_held BIGINT;
  v_total_seller BIGINT;
  v_total_fee BIGINT;
  v_refunded_gross BIGINT;
BEGIN
  SELECT * INTO v_order
    FROM public.orders
   WHERE id = p_order_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND';
  END IF;

  IF v_order.payment_provider <> 'harepay' THEN
    RAISE EXCEPTION 'NOT_HAREPAY_ORDER';
  END IF;

  IF v_order.harepay_dispute_hold THEN
    RAISE EXCEPTION 'DISPUTE_HOLD_ACTIVE';
  END IF;

  IF NOT p_is_admin AND v_order.delivery_confirmed_at IS NULL THEN
    RAISE EXCEPTION 'DELIVERY_NOT_CONFIRMED';
  END IF;

  v_held := COALESCE(v_order.harepay_held_amount_minor, 0);
  IF v_held <= 0 THEN
    RAISE EXCEPTION 'NO_HELD_FUNDS';
  END IF;

  -- Lock in order-level fee split once (never recalculate/deduct twice)
  v_total_fee := CASE WHEN COALESCE(v_order.harepay_platform_fee_minor, 0) > 0
                      THEN v_order.harepay_platform_fee_minor
                      ELSE GREATEST(0, LEAST(p_platform_fee_total_minor, v_held)) END;
  v_total_seller := CASE WHEN COALESCE(v_order.harepay_seller_payable_minor, 0) > 0
                         THEN v_order.harepay_seller_payable_minor
                         ELSE GREATEST(0, v_held - v_total_fee) END;

  -- Subtract already released, pending release, and any gross refunds proportionally
  v_refunded_gross := COALESCE(v_order.harepay_refunded_amount_minor, 0)
                    + COALESCE(v_order.harepay_pending_refund_minor, 0);

  IF v_refunded_gross >= v_held THEN
    RAISE EXCEPTION 'NO_RELEASABLE_BALANCE';
  END IF;

  v_remaining_seller := GREATEST(
    0,
    (v_total_seller * (v_held - v_refunded_gross)) / GREATEST(1, v_held)
    - COALESCE(v_order.harepay_released_amount_minor, 0)
    - COALESCE(v_order.harepay_pending_release_minor, 0)
  );

  IF v_remaining_seller <= 0 THEN
    RAISE EXCEPTION 'NO_RELEASABLE_BALANCE';
  END IF;

  v_payout_minor := COALESCE(p_requested_seller_minor, v_remaining_seller);
  IF v_payout_minor <= 0 OR v_payout_minor > v_remaining_seller THEN
    RAISE EXCEPTION 'EXCEEDS_RELEASABLE_BALANCE:%', v_remaining_seller;
  END IF;

  IF NOT p_is_admin AND v_payout_minor < v_remaining_seller THEN
    RAISE EXCEPTION 'PARTIAL_RELEASE_ADMIN_ONLY';
  END IF;

  -- Proportional commission slice for this release
  v_commission_minor := CASE
    WHEN v_payout_minor = v_remaining_seller AND v_refunded_gross = 0 THEN
      GREATEST(0, v_total_fee - ROUND((v_total_fee * (COALESCE(v_order.harepay_released_amount_minor, 0) + COALESCE(v_order.harepay_pending_release_minor, 0)))::NUMERIC / GREATEST(1, v_total_seller))::BIGINT)
    ELSE
      ROUND((v_total_fee * v_payout_minor)::NUMERIC / GREATEST(1, v_total_seller))::BIGINT
  END;

  v_attempt := COALESCE(v_order.harepay_release_attempt, 0) + 1;
  v_currency := UPPER(COALESCE(v_order.harepay_currency, 'NGN'));
  v_idem_key := 'release:' || p_order_id::TEXT || ':att' || v_attempt::TEXT || ':' || v_payout_minor::TEXT;

  UPDATE public.orders
     SET harepay_platform_fee_minor = v_total_fee,
         harepay_seller_payable_minor = v_total_seller,
         harepay_pending_release_minor = COALESCE(harepay_pending_release_minor, 0) + v_payout_minor,
         harepay_release_attempt = v_attempt,
         updated_at = NOW()
   WHERE id = p_order_id;

  INSERT INTO public.harepay_escrow_actions (
    order_id, actor_id, action_type, amount_minor, currency,
    idempotency_key, status, reason, metadata
  ) VALUES (
    p_order_id,
    p_actor_id,
    CASE WHEN v_payout_minor < v_remaining_seller THEN 'partial_release' ELSE 'full_release' END,
    v_payout_minor,
    v_currency,
    v_idem_key,
    'pending',
    COALESCE(p_reason, CASE WHEN v_payout_minor < v_remaining_seller THEN 'Admin partial release' ELSE 'Full escrow release' END),
    jsonb_build_object(
      'attempt', v_attempt,
      'payout_amount_minor', v_payout_minor,
      'commission_portion_minor', v_commission_minor,
      'total_platform_fee_minor', v_total_fee,
      'total_seller_payable_minor', v_total_seller,
      'reserved_at', NOW()
    )
  )
  RETURNING id INTO v_action_id;

  RETURN QUERY SELECT
    v_action_id,
    v_idem_key,
    v_payout_minor,
    v_commission_minor,
    v_currency,
    v_order.seller_id,
    (v_payout_minor < v_remaining_seller);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- 10. Atomic Refund Reservation (Row-locked via SELECT ... FOR UPDATE)
CREATE OR REPLACE FUNCTION public.reserve_harepay_refund(
  p_order_id UUID,
  p_actor_id UUID,
  p_requested_amount_minor BIGINT,
  p_reason TEXT
)
RETURNS TABLE (
  action_id UUID,
  idempotency_key TEXT,
  refund_amount_minor BIGINT,
  currency TEXT,
  payment_intent_id TEXT,
  is_partial BOOLEAN
) AS $$
DECLARE
  v_order RECORD;
  v_held BIGINT;
  v_gross_released BIGINT;
  v_refundable BIGINT;
  v_refund_minor BIGINT;
  v_attempt INT;
  v_currency TEXT;
  v_idem_key TEXT;
  v_action_id UUID;
BEGIN
  SELECT * INTO v_order
    FROM public.orders
   WHERE id = p_order_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND';
  END IF;

  IF v_order.payment_provider <> 'harepay' THEN
    RAISE EXCEPTION 'NOT_HAREPAY_ORDER';
  END IF;

  IF v_order.harepay_payment_intent_id IS NULL THEN
    RAISE EXCEPTION 'MISSING_PAYMENT_INTENT';
  END IF;

  v_held := COALESCE(v_order.harepay_held_amount_minor, 0);
  IF v_held <= 0 THEN
    RAISE EXCEPTION 'NO_HELD_FUNDS';
  END IF;

  -- Gross equivalent already committed to seller payout (cannot refund released commission/payouts)
  v_gross_released := COALESCE(v_order.harepay_released_amount_minor, 0)
                    + COALESCE(v_order.harepay_pending_release_minor, 0);
  v_refundable := GREATEST(
    0,
    v_held - v_gross_released
    - COALESCE(v_order.harepay_refunded_amount_minor, 0)
    - COALESCE(v_order.harepay_pending_refund_minor, 0)
  );

  IF v_refundable <= 0 THEN
    RAISE EXCEPTION 'NO_REFUNDABLE_BALANCE';
  END IF;

  v_refund_minor := COALESCE(p_requested_amount_minor, v_refundable);
  IF v_refund_minor <= 0 OR v_refund_minor > v_refundable THEN
    RAISE EXCEPTION 'EXCEEDS_REFUNDABLE_BALANCE:%', v_refundable;
  END IF;

  v_attempt := COALESCE(v_order.harepay_refund_attempt, 0) + 1;
  v_currency := UPPER(COALESCE(v_order.harepay_currency, 'NGN'));
  v_idem_key := 'refund:' || p_order_id::TEXT || ':att' || v_attempt::TEXT || ':' || v_refund_minor::TEXT;

  UPDATE public.orders
     SET harepay_pending_refund_minor = COALESCE(harepay_pending_refund_minor, 0) + v_refund_minor,
         harepay_refund_attempt = v_attempt,
         updated_at = NOW()
   WHERE id = p_order_id;

  INSERT INTO public.harepay_escrow_actions (
    order_id, actor_id, action_type, amount_minor, currency,
    idempotency_key, status, reason, metadata
  ) VALUES (
    p_order_id,
    p_actor_id,
    CASE WHEN v_refund_minor < v_refundable THEN 'partial_refund' ELSE 'full_refund' END,
    v_refund_minor,
    v_currency,
    v_idem_key,
    'pending',
    p_reason,
    jsonb_build_object(
      'attempt', v_attempt,
      'refund_amount_minor', v_refund_minor,
      'reserved_at', NOW()
    )
  )
  RETURNING id INTO v_action_id;

  RETURN QUERY SELECT
    v_action_id,
    v_idem_key,
    v_refund_minor,
    v_currency,
    v_order.harepay_payment_intent_id,
    (v_refund_minor < v_refundable);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- 11. Atomic Payout Finalization (handles paid, failed, returned — idempotent & reversible)
CREATE OR REPLACE FUNCTION public.finalize_harepay_payout(
  p_action_id UUID,
  p_outcome TEXT, -- 'paid' | 'failed' | 'returned' | 'pending'
  p_provider_ref TEXT DEFAULT NULL,
  p_provider_fee_minor BIGINT DEFAULT 0,
  p_event_id TEXT DEFAULT NULL,
  p_meta JSONB DEFAULT '{}'::JSONB
)
RETURNS TABLE (
  order_id UUID,
  new_escrow_state TEXT,
  new_order_status TEXT
) AS $$
DECLARE
  v_action RECORD;
  v_order RECORD;
  v_amount BIGINT;
  v_commission BIGINT;
  v_currency TEXT;
  v_prev_status TEXT;
  v_next_released BIGINT;
  v_next_pending BIGINT;
  v_next_state TEXT;
  v_next_order_status TEXT;
  v_total_seller BIGINT;
  v_remaining BIGINT;
BEGIN
  SELECT * INTO v_action
    FROM public.harepay_escrow_actions
   WHERE id = p_action_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ACTION_NOT_FOUND';
  END IF;

  SELECT * INTO v_order
    FROM public.orders
   WHERE id = v_action.order_id
     FOR UPDATE;

  v_amount := COALESCE(v_action.amount_minor, 0);
  v_commission := COALESCE((v_action.metadata->>'commission_portion_minor')::BIGINT, 0);
  v_currency := UPPER(COALESCE(v_action.currency, v_order.harepay_currency, 'NGN'));
  v_prev_status := v_action.status;
  v_next_released := COALESCE(v_order.harepay_released_amount_minor, 0);
  v_next_pending := COALESCE(v_order.harepay_pending_release_minor, 0);
  v_total_seller := COALESCE(v_order.harepay_seller_payable_minor, v_order.harepay_held_amount_minor, 0);
  v_next_order_status := v_order.status;

  IF p_outcome = 'pending' THEN
    UPDATE public.harepay_escrow_actions
       SET provider_ref = COALESCE(p_provider_ref, provider_ref),
           metadata = COALESCE(metadata, '{}'::JSONB) || COALESCE(p_meta, '{}'::JSONB)
     WHERE id = p_action_id;
    RETURN QUERY SELECT v_order.id, COALESCE(v_order.harepay_escrow_state, 'PAID_HELD'), v_order.status;
    RETURN;
  END IF;

  IF p_outcome = 'paid' AND v_prev_status <> 'completed' THEN
    v_next_pending := GREATEST(0, v_next_pending - v_amount);
    v_next_released := v_next_released + v_amount;

    -- Balanced ledger: move payout_clearing / escrow_liability → harepay_clearing (settled out) + commission
    PERFORM public.post_balanced_ledger_tx(
      'ledger:payout_paid:' || p_action_id::TEXT,
      'payout_settled',
      v_order.id,
      COALESCE(p_provider_ref, v_action.provider_ref),
      v_currency,
      'HarePay payout settled to seller for order ' || v_order.id::TEXT,
      jsonb_build_object('action_id', p_action_id, 'event_id', p_event_id),
      jsonb_build_array(
        jsonb_build_object('account_code', 'escrow_liability', 'entry_side', 'debit', 'amount_minor', v_amount + v_commission, 'owner_id', v_order.seller_id),
        jsonb_build_object('account_code', 'harepay_clearing', 'entry_side', 'credit', 'amount_minor', v_amount, 'owner_id', v_order.seller_id)
      ) || CASE WHEN v_commission > 0 THEN
        jsonb_build_array(
          jsonb_build_object('account_code', 'platform_commission_revenue', 'entry_side', 'credit', 'amount_minor', v_commission, 'owner_id', '')
        ) ELSE '[]'::JSONB END
    );

    -- Optional separate provider payout fee entry ONLY when provider actually reports a positive fee
    IF COALESCE(p_provider_fee_minor, 0) > 0 THEN
      PERFORM public.post_balanced_ledger_tx(
        'ledger:payout_fee:' || p_action_id::TEXT,
        'provider_payout_fee',
        v_order.id,
        COALESCE(p_provider_ref, v_action.provider_ref),
        v_currency,
        'HarePay payout fee for order ' || v_order.id::TEXT,
        jsonb_build_object('action_id', p_action_id, 'event_id', p_event_id),
        jsonb_build_array(
          jsonb_build_object('account_code', 'provider_fee_expense', 'entry_side', 'debit', 'amount_minor', p_provider_fee_minor, 'owner_id', ''),
          jsonb_build_object('account_code', 'harepay_clearing', 'entry_side', 'credit', 'amount_minor', p_provider_fee_minor, 'owner_id', '')
        )
      );
    END IF;

    UPDATE public.harepay_escrow_actions
       SET status = 'completed',
           provider_ref = COALESCE(p_provider_ref, provider_ref),
           metadata = COALESCE(metadata, '{}'::JSONB) || COALESCE(p_meta, '{}'::JSONB)
     WHERE id = p_action_id;

    v_remaining := GREATEST(0, v_total_seller - v_next_released - COALESCE(v_order.harepay_refunded_amount_minor, 0));
    IF v_remaining = 0 AND COALESCE(v_order.harepay_refunded_amount_minor, 0) = 0 THEN
      v_next_state := 'RELEASED';
      v_next_order_status := 'completed';
    ELSIF v_remaining = 0 AND COALESCE(v_order.harepay_refunded_amount_minor, 0) > 0 THEN
      v_next_state := 'PARTIALLY_SETTLED';
    ELSIF COALESCE(v_order.harepay_refunded_amount_minor, 0) > 0 THEN
      v_next_state := 'PARTIALLY_SETTLED';
    ELSE
      v_next_state := 'PARTIALLY_RELEASED';
    END IF;

    UPDATE public.orders
       SET harepay_pending_release_minor = v_next_pending,
           harepay_released_amount_minor = v_next_released,
           harepay_provider_fee_minor = COALESCE(harepay_provider_fee_minor, 0) + COALESCE(p_provider_fee_minor, 0),
           harepay_escrow_state = CASE WHEN harepay_dispute_hold THEN 'DISPUTED_HOLD' ELSE v_next_state END,
           status = CASE WHEN harepay_dispute_hold THEN 'disputed' ELSE v_next_order_status END,
           completed_at = CASE WHEN v_next_state = 'RELEASED' THEN NOW() ELSE completed_at END,
           updated_at = NOW()
     WHERE id = v_order.id;

    IF v_next_state = 'RELEASED' AND to_regclass('public.escrow_transactions') IS NOT NULL THEN
      UPDATE public.escrow_transactions
         SET status = 'released', released_at = NOW()
       WHERE order_id = v_order.id AND status IN ('held', 'releasing');
    END IF;

  ELSIF (p_outcome IN ('failed', 'returned')) AND v_prev_status <> 'failed' THEN
    IF v_prev_status = 'completed' THEN
      -- Reversing entry for a payout that was previously marked paid and later returned
      v_next_released := GREATEST(0, v_next_released - v_amount);
      PERFORM public.post_balanced_ledger_tx(
        'ledger:payout_reversed:' || p_action_id::TEXT,
        'payout_reversed',
        v_order.id,
        COALESCE(p_provider_ref, v_action.provider_ref),
        v_currency,
        'Reversal for returned/failed HarePay payout on order ' || v_order.id::TEXT,
        jsonb_build_object('action_id', p_action_id, 'event_id', p_event_id, 'outcome', p_outcome),
        jsonb_build_array(
          jsonb_build_object('account_code', 'harepay_clearing', 'entry_side', 'debit', 'amount_minor', v_amount, 'owner_id', v_order.seller_id),
          jsonb_build_object('account_code', 'escrow_liability', 'entry_side', 'credit', 'amount_minor', v_amount + v_commission, 'owner_id', v_order.seller_id)
        ) || CASE WHEN v_commission > 0 THEN
          jsonb_build_array(
            jsonb_build_object('account_code', 'platform_commission_revenue', 'entry_side', 'debit', 'amount_minor', v_commission, 'owner_id', '')
          ) ELSE '[]'::JSONB END
      );
    ELSE
      -- Release reservation back to releasable balance
      v_next_pending := GREATEST(0, v_next_pending - v_amount);
    END IF;

    UPDATE public.harepay_escrow_actions
       SET status = 'failed',
           provider_ref = COALESCE(p_provider_ref, provider_ref),
           metadata = COALESCE(metadata, '{}'::JSONB) || jsonb_build_object('outcome', p_outcome) || COALESCE(p_meta, '{}'::JSONB)
     WHERE id = p_action_id;

    v_next_state := CASE
      WHEN v_order.harepay_dispute_hold THEN 'DISPUTED_HOLD'
      WHEN v_next_released > 0 AND COALESCE(v_order.harepay_refunded_amount_minor, 0) > 0 THEN 'PARTIALLY_SETTLED'
      WHEN v_next_released > 0 THEN 'PARTIALLY_RELEASED'
      WHEN COALESCE(v_order.harepay_refunded_amount_minor, 0) > 0 THEN 'PARTIALLY_REFUNDED'
      ELSE 'PAID_HELD'
    END;

    v_next_order_status := CASE
      WHEN v_order.harepay_dispute_hold THEN 'disputed'
      WHEN v_order.delivery_confirmed_at IS NOT NULL THEN 'delivered'
      ELSE 'payment_held'
    END;

    UPDATE public.orders
       SET harepay_pending_release_minor = v_next_pending,
           harepay_released_amount_minor = v_next_released,
           harepay_escrow_state = v_next_state,
           status = v_next_order_status,
           completed_at = CASE WHEN v_next_state <> 'RELEASED' THEN NULL ELSE completed_at END,
           updated_at = NOW()
     WHERE id = v_order.id;

    IF to_regclass('public.escrow_transactions') IS NOT NULL THEN
      UPDATE public.escrow_transactions
         SET status = CASE WHEN v_order.harepay_dispute_hold THEN 'frozen' ELSE 'held' END
       WHERE order_id = v_order.id AND status IN ('releasing', 'released');
    END IF;
  END IF;

  RETURN QUERY SELECT v_order.id, v_next_state, v_next_order_status;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- 12. Atomic Refund Finalization (handles completed, rejected/failed — idempotent & reversible)
CREATE OR REPLACE FUNCTION public.finalize_harepay_refund(
  p_action_id UUID,
  p_outcome TEXT, -- 'completed' | 'rejected' | 'failed' | 'pending'
  p_provider_ref TEXT DEFAULT NULL,
  p_event_id TEXT DEFAULT NULL,
  p_meta JSONB DEFAULT '{}'::JSONB
)
RETURNS TABLE (
  order_id UUID,
  new_escrow_state TEXT,
  new_order_status TEXT
) AS $$
DECLARE
  v_action RECORD;
  v_order RECORD;
  v_amount BIGINT;
  v_currency TEXT;
  v_prev_status TEXT;
  v_next_refunded BIGINT;
  v_next_pending BIGINT;
  v_next_state TEXT;
  v_next_order_status TEXT;
  v_held BIGINT;
  v_released BIGINT;
BEGIN
  SELECT * INTO v_action
    FROM public.harepay_escrow_actions
   WHERE id = p_action_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ACTION_NOT_FOUND';
  END IF;

  SELECT * INTO v_order
    FROM public.orders
   WHERE id = v_action.order_id
     FOR UPDATE;

  v_amount := COALESCE(v_action.amount_minor, 0);
  v_currency := UPPER(COALESCE(v_action.currency, v_order.harepay_currency, 'NGN'));
  v_prev_status := v_action.status;
  v_held := COALESCE(v_order.harepay_held_amount_minor, 0);
  v_released := COALESCE(v_order.harepay_released_amount_minor, 0);
  v_next_refunded := COALESCE(v_order.harepay_refunded_amount_minor, 0);
  v_next_pending := COALESCE(v_order.harepay_pending_refund_minor, 0);
  v_next_order_status := v_order.status;

  IF p_outcome = 'pending' THEN
    UPDATE public.harepay_escrow_actions
       SET provider_ref = COALESCE(p_provider_ref, provider_ref),
           metadata = COALESCE(metadata, '{}'::JSONB) || COALESCE(p_meta, '{}'::JSONB)
     WHERE id = p_action_id;
    RETURN QUERY SELECT v_order.id, COALESCE(v_order.harepay_escrow_state, 'PAID_HELD'), v_order.status;
    RETURN;
  END IF;

  IF p_outcome = 'completed' AND v_prev_status <> 'completed' THEN
    v_next_pending := GREATEST(0, v_next_pending - v_amount);
    v_next_refunded := v_next_refunded + v_amount;

    PERFORM public.post_balanced_ledger_tx(
      'ledger:refund_settled:' || p_action_id::TEXT,
      'refund_settled',
      v_order.id,
      COALESCE(p_provider_ref, v_action.provider_ref),
      v_currency,
      'HarePay refund completed for order ' || v_order.id::TEXT,
      jsonb_build_object('action_id', p_action_id, 'event_id', p_event_id),
      jsonb_build_array(
        jsonb_build_object('account_code', 'escrow_liability', 'entry_side', 'debit', 'amount_minor', v_amount, 'owner_id', v_order.buyer_id),
        jsonb_build_object('account_code', 'harepay_clearing', 'entry_side', 'credit', 'amount_minor', v_amount, 'owner_id', v_order.buyer_id)
      )
    );

    UPDATE public.harepay_escrow_actions
       SET status = 'completed',
           provider_ref = COALESCE(p_provider_ref, provider_ref),
           metadata = COALESCE(metadata, '{}'::JSONB) || COALESCE(p_meta, '{}'::JSONB)
     WHERE id = p_action_id;

    v_next_state := CASE
      WHEN v_next_refunded >= v_held AND v_released = 0 THEN 'REFUNDED'
      WHEN v_released > 0 AND v_next_refunded > 0 THEN 'PARTIALLY_SETTLED'
      WHEN v_order.harepay_dispute_hold THEN 'DISPUTED_HOLD'
      ELSE 'PARTIALLY_REFUNDED'
    END;

    v_next_order_status := CASE
      WHEN v_next_state = 'REFUNDED' THEN 'refunded'
      ELSE v_order.status
    END;

    UPDATE public.orders
       SET harepay_pending_refund_minor = v_next_pending,
           harepay_refunded_amount_minor = v_next_refunded,
           harepay_escrow_state = v_next_state,
           status = v_next_order_status,
           refunded_at = CASE WHEN v_next_state = 'REFUNDED' THEN NOW() ELSE refunded_at END,
           updated_at = NOW()
     WHERE id = v_order.id;

    IF v_next_state = 'REFUNDED' AND to_regclass('public.escrow_transactions') IS NOT NULL THEN
      UPDATE public.escrow_transactions
         SET status = 'refunded', refund_reference = COALESCE(p_provider_ref, v_action.provider_ref), refunded_at = NOW()
       WHERE order_id = v_order.id;
    END IF;

  ELSIF (p_outcome IN ('rejected', 'failed')) AND v_prev_status <> 'failed' THEN
    IF v_prev_status = 'completed' THEN
      v_next_refunded := GREATEST(0, v_next_refunded - v_amount);
      PERFORM public.post_balanced_ledger_tx(
        'ledger:refund_reversed:' || p_action_id::TEXT,
        'refund_reversed',
        v_order.id,
        COALESCE(p_provider_ref, v_action.provider_ref),
        v_currency,
        'Reversal for rejected/failed HarePay refund on order ' || v_order.id::TEXT,
        jsonb_build_object('action_id', p_action_id, 'event_id', p_event_id, 'outcome', p_outcome),
        jsonb_build_array(
          jsonb_build_object('account_code', 'harepay_clearing', 'entry_side', 'debit', 'amount_minor', v_amount, 'owner_id', v_order.buyer_id),
          jsonb_build_object('account_code', 'escrow_liability', 'entry_side', 'credit', 'amount_minor', v_amount, 'owner_id', v_order.buyer_id)
        )
      );
    ELSE
      v_next_pending := GREATEST(0, v_next_pending - v_amount);
    END IF;

    UPDATE public.harepay_escrow_actions
       SET status = 'failed',
           provider_ref = COALESCE(p_provider_ref, provider_ref),
           metadata = COALESCE(metadata, '{}'::JSONB) || jsonb_build_object('outcome', p_outcome) || COALESCE(p_meta, '{}'::JSONB)
     WHERE id = p_action_id;

    v_next_state := CASE
      WHEN v_order.harepay_dispute_hold THEN 'DISPUTED_HOLD'
      WHEN v_released > 0 AND v_next_refunded > 0 THEN 'PARTIALLY_SETTLED'
      WHEN v_released > 0 THEN 'PARTIALLY_RELEASED'
      WHEN v_next_refunded > 0 THEN 'PARTIALLY_REFUNDED'
      ELSE 'PAID_HELD'
    END;

    UPDATE public.orders
       SET harepay_pending_refund_minor = v_next_pending,
           harepay_refunded_amount_minor = v_next_refunded,
           harepay_escrow_state = v_next_state,
           updated_at = NOW()
     WHERE id = v_order.id;
  END IF;

  RETURN QUERY SELECT v_order.id, v_next_state, v_next_order_status;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- 13. Lock down all privileged ledger & escrow RPCs to service_role only
REVOKE EXECUTE ON FUNCTION public.post_balanced_ledger_tx(TEXT, TEXT, UUID, TEXT, TEXT, TEXT, JSONB, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.post_balanced_ledger_tx(TEXT, TEXT, UUID, TEXT, TEXT, TEXT, JSONB, JSONB) TO service_role;

REVOKE EXECUTE ON FUNCTION public.reserve_harepay_release(UUID, UUID, BOOLEAN, BIGINT, BIGINT, BIGINT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_harepay_release(UUID, UUID, BOOLEAN, BIGINT, BIGINT, BIGINT, TEXT) TO service_role;

REVOKE EXECUTE ON FUNCTION public.reserve_harepay_refund(UUID, UUID, BIGINT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_harepay_refund(UUID, UUID, BIGINT, TEXT) TO service_role;

REVOKE EXECUTE ON FUNCTION public.finalize_harepay_payout(UUID, TEXT, TEXT, BIGINT, TEXT, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.finalize_harepay_payout(UUID, TEXT, TEXT, BIGINT, TEXT, JSONB) TO service_role;

REVOKE EXECUTE ON FUNCTION public.finalize_harepay_refund(UUID, TEXT, TEXT, TEXT, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.finalize_harepay_refund(UUID, TEXT, TEXT, TEXT, JSONB) TO service_role;
