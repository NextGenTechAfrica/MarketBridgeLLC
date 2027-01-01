-- =========================================================================
-- MarketBridge HarePay Remediation — Migration 1
-- Atomic MarketCoins Deduction & Order Creation + Overload Cleanup
--
-- Idempotent & backward-compatible. Preserves existing data.
-- Rollback note: see bottom of file for exact restore statements.
-- =========================================================================

-- 1. Harden legacy 4-arg integer overload if it exists on the deployed DB
--    so no unlocked/unrestricted SECURITY DEFINER overload remains.
DO $$
BEGIN
  IF to_regprocedure('public.subtract_coins(uuid, integer, text, text)') IS NOT NULL THEN
    REVOKE EXECUTE ON FUNCTION public.subtract_coins(UUID, INTEGER, TEXT, TEXT)
      FROM PUBLIC, anon, authenticated;
    GRANT EXECUTE ON FUNCTION public.subtract_coins(UUID, INTEGER, TEXT, TEXT)
      TO service_role;
    -- Drop the legacy overload so only the hardened 5-arg NUMERIC signature remains
    DROP FUNCTION public.subtract_coins(UUID, INTEGER, TEXT, TEXT);
  END IF;
END $$;

-- 2. Harden canonical 5-arg public.subtract_coins with FOR UPDATE row lock
CREATE OR REPLACE FUNCTION public.subtract_coins(
    user_id UUID,
    amount_to_subtract NUMERIC,
    trans_type TEXT DEFAULT 'redeem_discount',
    trans_desc TEXT DEFAULT NULL,
    order_id UUID DEFAULT NULL
)
RETURNS VOID AS $$
DECLARE
    current_balance NUMERIC;
BEGIN
    IF amount_to_subtract IS NULL OR amount_to_subtract <= 0 THEN
        RAISE EXCEPTION 'Invalid coin deduction amount';
    END IF;

    SELECT COALESCE(coins_balance, 0)
      INTO current_balance
      FROM public.users
     WHERE id = user_id
       FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'User not found';
    END IF;

    IF current_balance < amount_to_subtract THEN
        RAISE EXCEPTION 'Insufficient coin balance';
    END IF;

    UPDATE public.users
       SET coins_balance = current_balance - amount_to_subtract
     WHERE id = user_id;

    INSERT INTO public.coins_transactions (user_id, amount, type, description, order_id)
    VALUES (user_id, -amount_to_subtract, trans_type, trans_desc, order_id);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- 3. Restrict direct RPC execution to service_role only (server routes enforce auth/ownership)
REVOKE EXECUTE ON FUNCTION public.subtract_coins(UUID, NUMERIC, TEXT, TEXT, UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.subtract_coins(UUID, NUMERIC, TEXT, TEXT, UUID)
  TO service_role;

REVOKE EXECUTE ON FUNCTION public.add_coins(UUID, NUMERIC, TEXT, TEXT, UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.add_coins(UUID, NUMERIC, TEXT, TEXT, UUID)
  TO service_role;

-- 4. Single atomic transaction for Order Creation + Optional MarketCoins Deduction
--    Fixes FK violation (coins_transactions.order_id REFERENCES orders.id)
--    and eliminates crash-recovery gap between deduction and order insert.
CREATE OR REPLACE FUNCTION public.create_order_atomic(
    p_buyer_id UUID,
    p_seller_id UUID,
    p_listing_id UUID,
    p_amount NUMERIC,
    p_coins_redeemed NUMERIC DEFAULT 0,
    p_notes TEXT DEFAULT NULL,
    p_currency TEXT DEFAULT 'NGN',
    p_platform_fee NUMERIC DEFAULT 0,
    p_seller_receives NUMERIC DEFAULT 0,
    p_order_items JSONB DEFAULT '[]'::JSONB
)
RETURNS TABLE (
    order_id UUID,
    order_amount NUMERIC,
    order_status TEXT
) AS $$
DECLARE
    v_order_id UUID;
    v_balance NUMERIC;
    v_now TIMESTAMPTZ := NOW();
    v_item JSONB;
    v_coins NUMERIC := COALESCE(p_coins_redeemed, 0);
BEGIN
    IF p_buyer_id IS NULL OR p_seller_id IS NULL OR p_listing_id IS NULL THEN
        RAISE EXCEPTION 'Missing required order participant or listing ID';
    END IF;

    IF p_amount IS NULL OR p_amount <= 0 THEN
        RAISE EXCEPTION 'Order total must be greater than 0';
    END IF;

    IF v_coins < 0 THEN
        RAISE EXCEPTION 'Invalid coin redemption amount';
    END IF;

    -- Lock buyer row FIRST if redeeming MarketCoins (prevents concurrent double-spend)
    IF v_coins > 0 THEN
        SELECT COALESCE(coins_balance, 0)
          INTO v_balance
          FROM public.users
         WHERE id = p_buyer_id
           FOR UPDATE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Buyer account not found';
        END IF;

        IF v_balance < v_coins THEN
            RAISE EXCEPTION 'Insufficient coin balance';
        END IF;
    END IF;

    -- Insert order FIRST so coins_transactions.order_id FK always succeeds
    INSERT INTO public.orders (
        buyer_id,
        seller_id,
        listing_id,
        amount,
        status,
        payment_provider,
        harepay_escrow_state,
        harepay_currency,
        platform_fee,
        seller_receives,
        notes,
        created_at,
        updated_at
    ) VALUES (
        p_buyer_id,
        p_seller_id,
        p_listing_id,
        p_amount,
        'awaiting_payment',
        'harepay',
        'AWAITING_PAYMENT',
        UPPER(COALESCE(p_currency, 'NGN')),
        COALESCE(p_platform_fee, 0),
        COALESCE(p_seller_receives, 0),
        p_notes,
        v_now,
        v_now
    )
    RETURNING id INTO v_order_id;

    -- Deduct coins & write transaction record inside the SAME transaction
    IF v_coins > 0 THEN
        UPDATE public.users
           SET coins_balance = v_balance - v_coins
         WHERE id = p_buyer_id;

        INSERT INTO public.coins_transactions (
            user_id,
            amount,
            type,
            description,
            order_id
        ) VALUES (
            p_buyer_id,
            -v_coins,
            'redeem_discount',
            'MarketCoins redeemed on order ' || v_order_id::TEXT,
            v_order_id
        );
    END IF;

    -- Insert order line items inside the same transaction if table exists
    IF to_regclass('public.order_items') IS NOT NULL
       AND p_order_items IS NOT NULL
       AND jsonb_typeof(p_order_items) = 'array'
       AND jsonb_array_length(p_order_items) > 0
    THEN
        FOR v_item IN SELECT * FROM jsonb_array_elements(p_order_items)
        LOOP
            INSERT INTO public.order_items (
                order_id,
                listing_id,
                quantity,
                price_at_purchase
            ) VALUES (
                v_order_id,
                (v_item->>'listing_id')::UUID,
                GREATEST(1, COALESCE((v_item->>'quantity')::INTEGER, 1)),
                COALESCE((v_item->>'price_at_purchase')::NUMERIC, 0)
            );
        END LOOP;
    END IF;

    RETURN QUERY SELECT v_order_id, p_amount, 'awaiting_payment'::TEXT;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

REVOKE EXECUTE ON FUNCTION public.create_order_atomic(
    UUID, UUID, UUID, NUMERIC, NUMERIC, TEXT, TEXT, NUMERIC, NUMERIC, JSONB
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_order_atomic(
    UUID, UUID, UUID, NUMERIC, NUMERIC, TEXT, TEXT, NUMERIC, NUMERIC, JSONB
) TO service_role;

-- =========================================================================
-- ROLLBACK NOTES (manual only — do not run during forward deploy):
-- DROP FUNCTION IF EXISTS public.create_order_atomic(
--   UUID, UUID, UUID, NUMERIC, NUMERIC, TEXT, TEXT, NUMERIC, NUMERIC, JSONB);
-- =========================================================================
