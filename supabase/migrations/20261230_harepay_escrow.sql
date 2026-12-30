-- =========================================================================
-- HarePay Test/Live Escrow Integration Migration
-- Additive only — does not alter or remove existing Paystack columns/tables.
-- =========================================================================

-- 1. Add HarePay escrow tracking columns to public.orders
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS payment_provider TEXT,
  ADD COLUMN IF NOT EXISTS harepay_checkout_session_id TEXT,
  ADD COLUMN IF NOT EXISTS harepay_payment_intent_id TEXT,
  ADD COLUMN IF NOT EXISTS harepay_escrow_state TEXT CHECK (
    harepay_escrow_state IS NULL OR harepay_escrow_state IN (
      'AWAITING_PAYMENT',
      'PAID_HELD',
      'DISPUTED_HOLD',
      'PARTIALLY_RELEASED',
      'RELEASED',
      'PARTIALLY_REFUNDED',
      'REFUNDED',
      'PARTIALLY_SETTLED'
    )
  ),
  ADD COLUMN IF NOT EXISTS harepay_held_amount_minor BIGINT DEFAULT 0,
  ADD COLUMN IF NOT EXISTS harepay_released_amount_minor BIGINT DEFAULT 0,
  ADD COLUMN IF NOT EXISTS harepay_refunded_amount_minor BIGINT DEFAULT 0,
  ADD COLUMN IF NOT EXISTS harepay_currency TEXT DEFAULT 'NGN',
  ADD COLUMN IF NOT EXISTS harepay_dispute_hold BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS harepay_dispute_hold_reason TEXT,
  ADD COLUMN IF NOT EXISTS delivery_confirmed_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_orders_harepay_checkout_session
  ON public.orders (harepay_checkout_session_id)
  WHERE harepay_checkout_session_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_orders_harepay_payment_intent
  ON public.orders (harepay_payment_intent_id)
  WHERE harepay_payment_intent_id IS NOT NULL;

-- 2. Idempotency log for inbound HarePay webhooks
CREATE TABLE IF NOT EXISTS public.harepay_webhook_events (
  event_id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 1,
  webhook_timestamp TEXT,
  payload JSONB NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.harepay_webhook_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Admins can view harepay webhook events" ON public.harepay_webhook_events;
CREATE POLICY "Admins can view harepay webhook events"
  ON public.harepay_webhook_events
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM public.profiles
      WHERE profiles.id = auth.uid()
        AND profiles.role IN ('admin', 'ops_admin', 'tech_admin', 'marketing_admin', 'ceo')
    )
  );

-- 3. Immutable ledger for HarePay escrow actions (holds, partial/full releases, refunds)
CREATE TABLE IF NOT EXISTS public.harepay_escrow_actions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  actor_id UUID REFERENCES public.users(id),
  action_type TEXT NOT NULL CHECK (
    action_type IN (
      'payment_held',
      'payment_failed',
      'delivery_confirmed',
      'dispute_hold_placed',
      'dispute_hold_released',
      'partial_release',
      'full_release',
      'partial_refund',
      'full_refund'
    )
  ),
  amount_minor BIGINT,
  currency TEXT DEFAULT 'NGN',
  idempotency_key TEXT UNIQUE,
  provider_ref TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'failed')),
  reason TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_harepay_escrow_actions_order
  ON public.harepay_escrow_actions (order_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_harepay_escrow_actions_provider_ref
  ON public.harepay_escrow_actions (provider_ref)
  WHERE provider_ref IS NOT NULL;

ALTER TABLE public.harepay_escrow_actions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Parties and admins can view harepay escrow actions" ON public.harepay_escrow_actions;
CREATE POLICY "Parties and admins can view harepay escrow actions"
  ON public.harepay_escrow_actions
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM public.orders
      WHERE orders.id = harepay_escrow_actions.order_id
        AND (orders.buyer_id = auth.uid() OR orders.seller_id = auth.uid())
    )
    OR EXISTS (
      SELECT 1 FROM public.profiles
      WHERE profiles.id = auth.uid()
        AND profiles.role IN ('admin', 'ops_admin', 'tech_admin', 'marketing_admin', 'ceo')
    )
  );
