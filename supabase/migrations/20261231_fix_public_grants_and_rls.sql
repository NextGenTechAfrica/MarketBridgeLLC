-- =========================================================================
-- Fix Supabase Table Grants & Safe Public RLS Policies (42501 fix)
--
-- Root cause found via live API check:
-- PostgREST returned ERROR 42501 "permission denied for table listings"
-- (and users, profiles, orders, chats, messages) because the anon and
-- authenticated Postgres roles were missing GRANT privileges.
--
-- Safe & idempotent to run in Supabase SQL Editor.
-- =========================================================================

-- 1. Schema usage & service_role full access
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO service_role;
GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public TO service_role;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO authenticated;

-- 2. Listings: public read for active listings; authenticated users manage their own
ALTER TABLE public.listings ENABLE ROW LEVEL SECURITY;

GRANT SELECT ON public.listings TO anon, authenticated;
GRANT INSERT, UPDATE, DELETE ON public.listings TO authenticated;

DROP POLICY IF EXISTS "Public can view active listings" ON public.listings;
CREATE POLICY "Public can view active listings"
  ON public.listings FOR SELECT
  TO anon, authenticated
  USING (status = 'active' OR auth.uid() = dealer_id);

DROP POLICY IF EXISTS "Authenticated users can create listings" ON public.listings;
CREATE POLICY "Authenticated users can create listings"
  ON public.listings FOR INSERT
  TO authenticated
  WITH CHECK (auth.uid() = dealer_id);

DROP POLICY IF EXISTS "Sellers can update own listings" ON public.listings;
CREATE POLICY "Sellers can update own listings"
  ON public.listings FOR UPDATE
  TO authenticated
  USING (auth.uid() = dealer_id)
  WITH CHECK (auth.uid() = dealer_id);

DROP POLICY IF EXISTS "Sellers can delete own listings" ON public.listings;
CREATE POLICY "Sellers can delete own listings"
  ON public.listings FOR DELETE
  TO authenticated
  USING (auth.uid() = dealer_id);

-- 3. Users: column-limited public read ONLY for sellers with active listings
--    (keeps email, phone_number, bank details, etc. private from anon)
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.users FROM anon;
GRANT SELECT (
  id, display_name, business_name, photo_url,
  is_verified, is_verified_seller, store_type, university, subscription_plan
) ON public.users TO anon;

GRANT SELECT, INSERT, UPDATE ON public.users TO authenticated;

DROP POLICY IF EXISTS "Public can view active sellers basic info" ON public.users;
CREATE POLICY "Public can view active sellers basic info"
  ON public.users FOR SELECT
  TO anon
  USING (
    EXISTS (
      SELECT 1 FROM public.listings
      WHERE listings.dealer_id = users.id
        AND listings.status = 'active'
    )
  );

DROP POLICY IF EXISTS "Users can view own user record" ON public.users;
CREATE POLICY "Users can view own user record"
  ON public.users FOR SELECT
  TO authenticated
  USING (auth.uid() = id);

DROP POLICY IF EXISTS "Users can insert own user record" ON public.users;
CREATE POLICY "Users can insert own user record"
  ON public.users FOR INSERT
  TO authenticated
  WITH CHECK (auth.uid() = id);

DROP POLICY IF EXISTS "Users can update own user record" ON public.users;
CREATE POLICY "Users can update own user record"
  ON public.users FOR UPDATE
  TO authenticated
  USING (auth.uid() = id)
  WITH CHECK (auth.uid() = id);

-- 4. Profiles: authenticated users read/update only their own profile
DO $$
BEGIN
  IF to_regclass('public.profiles') IS NOT NULL THEN
    EXECUTE 'ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON public.profiles TO authenticated';
  END IF;
END $$;

-- 5. Orders, Chats, Messages, HarePay Escrow Actions (authenticated only; RLS scoped)
DO $$
BEGIN
  IF to_regclass('public.orders') IS NOT NULL THEN
    EXECUTE 'ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON public.orders TO authenticated';
  END IF;

  IF to_regclass('public.chats') IS NOT NULL THEN
    EXECUTE 'ALTER TABLE public.chats ENABLE ROW LEVEL SECURITY';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON public.chats TO authenticated';
  END IF;

  IF to_regclass('public.messages') IS NOT NULL THEN
    EXECUTE 'ALTER TABLE public.messages ENABLE ROW LEVEL SECURITY';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON public.messages TO authenticated';
  END IF;

  IF to_regclass('public.harepay_escrow_actions') IS NOT NULL THEN
    EXECUTE 'ALTER TABLE public.harepay_escrow_actions ENABLE ROW LEVEL SECURITY';
    EXECUTE 'GRANT SELECT ON public.harepay_escrow_actions TO authenticated';
  END IF;

  IF to_regclass('public.harepay_webhook_events') IS NOT NULL THEN
    EXECUTE 'ALTER TABLE public.harepay_webhook_events ENABLE ROW LEVEL SECURITY';
    EXECUTE 'GRANT SELECT ON public.harepay_webhook_events TO authenticated';
  END IF;
END $$;

-- 6. Reload PostgREST schema cache so changes take effect immediately
NOTIFY pgrst, 'reload schema';
