-- =========================================================================
-- Phase 1 Security Hardening: Atomic MarketCoins Deduction
-- Fixes race condition & NULL-balance bypass in public.subtract_coins()
-- and restricts direct RPC execution to service_role only.
-- =========================================================================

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

    -- Row-level lock prevents concurrent double-spend of MarketCoins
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

-- Prevent clients from directly invoking SECURITY DEFINER coin RPCs
REVOKE EXECUTE ON FUNCTION public.subtract_coins(UUID, NUMERIC, TEXT, TEXT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.subtract_coins(UUID, NUMERIC, TEXT, TEXT, UUID) TO service_role;

REVOKE EXECUTE ON FUNCTION public.add_coins(UUID, NUMERIC, TEXT, TEXT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.add_coins(UUID, NUMERIC, TEXT, TEXT, UUID) TO service_role;
