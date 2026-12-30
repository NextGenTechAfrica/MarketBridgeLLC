-- =========================================================================
-- Fix Auth & User Provisioning Schema for MarketBridge (Cosmopolitan Launch)
-- Safe and idempotent to run in Supabase SQL Editor.
-- =========================================================================

-- 1. Relax public.users.role CHECK constraint to allow buyer/seller & legacy roles
DO $$
DECLARE
  c_name TEXT;
BEGIN
  IF to_regclass('public.users') IS NULL THEN
    RAISE EXCEPTION 'public.users does not exist. Run BACKEND_RESTORE_MASTER.sql first.';
  END IF;

  FOR c_name IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'public.users'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%role%'
  LOOP
    EXECUTE format('ALTER TABLE public.users DROP CONSTRAINT %I', c_name);
  END LOOP;
END $$;

ALTER TABLE public.users
  ADD CONSTRAINT users_role_check CHECK (
    role IN (
      'buyer', 'seller', 'student_buyer', 'student_seller',
      'customer', 'dealer',
      'admin', 'super_admin', 'ceo', 'cofounder', 'cto', 'coo',
      'technical_admin', 'operations_admin', 'marketing_admin',
      'systems_admin', 'ops_admin', 'tech_admin', 'it_support'
    )
  );

-- 2. Add missing auth/profile/payout columns expected by login, signup, and HarePay
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS university TEXT DEFAULT 'Cosmopolitan University',
  ADD COLUMN IF NOT EXISTS email_verified BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS is_verified_seller BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS onboarding_complete BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS coins_balance INTEGER DEFAULT 0,
  ADD COLUMN IF NOT EXISTS coins_lifetime_earned INTEGER DEFAULT 0,
  ADD COLUMN IF NOT EXISTS login_attempts INTEGER DEFAULT 0,
  ADD COLUMN IF NOT EXISTS locked_until TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS bank_code TEXT;

-- 3. Ensure public.profiles exists with RLS enabled
CREATE TABLE IF NOT EXISTS public.profiles (
  id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  email TEXT,
  role TEXT DEFAULT 'buyer',
  created_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own profile" ON public.profiles;
CREATE POLICY "Users can view own profile"
  ON public.profiles FOR SELECT
  USING (auth.uid() = id);

DROP POLICY IF EXISTS "Users can update own profile" ON public.profiles;
CREATE POLICY "Users can update own profile"
  ON public.profiles FOR UPDATE
  USING (auth.uid() = id);

-- 4. Ensure users can read/insert/update their own public.users row
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own user record" ON public.users;
CREATE POLICY "Users can view own user record"
  ON public.users FOR SELECT
  USING (auth.uid() = id);

DROP POLICY IF EXISTS "Users can insert own user record" ON public.users;
CREATE POLICY "Users can insert own user record"
  ON public.users FOR INSERT
  WITH CHECK (auth.uid() = id);

DROP POLICY IF EXISTS "Users can update own user record" ON public.users;
CREATE POLICY "Users can update own user record"
  ON public.users FOR UPDATE
  USING (auth.uid() = id);

-- 5. Auto-provision public.users & public.profiles on every new auth.users signup
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER AS $$
DECLARE
  v_role TEXT;
  v_name TEXT;
  v_uni TEXT;
BEGIN
  v_role := COALESCE(NEW.raw_user_meta_data->>'role', 'buyer');
  IF v_role = 'student_buyer' THEN v_role := 'buyer'; END IF;
  IF v_role = 'student_seller' THEN v_role := 'seller'; END IF;

  v_name := COALESCE(
    NULLIF(TRIM(NEW.raw_user_meta_data->>'full_name'), ''),
    NULLIF(TRIM(NEW.raw_user_meta_data->>'display_name'), ''),
    split_part(NEW.email, '@', 1)
  );

  v_uni := COALESCE(NULLIF(TRIM(NEW.raw_user_meta_data->>'university'), ''), 'Cosmopolitan University');

  INSERT INTO public.users (id, email, display_name, role, university, email_verified, onboarding_complete)
  VALUES (
    NEW.id,
    NEW.email,
    v_name,
    v_role,
    v_uni,
    (NEW.email_confirmed_at IS NOT NULL),
    TRUE
  )
  ON CONFLICT (id) DO UPDATE SET
    email = EXCLUDED.email,
    display_name = COALESCE(NULLIF(public.users.display_name, ''), EXCLUDED.display_name),
    email_verified = (NEW.email_confirmed_at IS NOT NULL) OR public.users.email_verified,
    updated_at = NOW();

  INSERT INTO public.profiles (id, email, role)
  VALUES (NEW.id, NEW.email, v_role)
  ON CONFLICT (id) DO UPDATE SET
    email = EXCLUDED.email,
    role = EXCLUDED.role;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();
