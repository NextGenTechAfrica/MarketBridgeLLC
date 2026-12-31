-- =========================================================================
-- Sample Listings Seed (Cosmopolitan University) for HarePay Escrow Testing
-- Safe & idempotent to run in Supabase SQL Editor.
--
-- Prerequisites:
-- 1. Run BACKEND_RESTORE_MASTER.sql
-- 2. Run 20261230_harepay_escrow.sql
-- 3. Run 20261231_fix_auth_users_schema.sql
-- (If no user exists yet, this script creates a Cosmopolitan demo seller automatically.)
-- =========================================================================

-- Ensure campus column exists & public can view active listings
ALTER TABLE public.listings
  ADD COLUMN IF NOT EXISTS campus TEXT DEFAULT 'Cosmopolitan University';

ALTER TABLE public.listings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Public can view active listings" ON public.listings;
CREATE POLICY "Public can view active listings"
  ON public.listings FOR SELECT
  USING (status = 'active' OR auth.uid() = dealer_id);

-- Drop legacy car-only condition check if present so campus items insert cleanly
DO $$
DECLARE
  c_name TEXT;
  v_seller_id UUID;
BEGIN
  FOR c_name IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'public.listings'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%condition%'
  LOOP
    EXECUTE format('ALTER TABLE public.listings DROP CONSTRAINT %I', c_name);
  END LOOP;

  -- Pick the first existing user as the sample seller; if empty, backfill from auth.users
  -- or create a demo Cosmopolitan University seller so seeding works on a fresh DB.
  SELECT id INTO v_seller_id FROM public.users ORDER BY created_at ASC LIMIT 1;

  IF v_seller_id IS NULL THEN
    SELECT id INTO v_seller_id FROM auth.users ORDER BY created_at ASC LIMIT 1;
    IF v_seller_id IS NOT NULL THEN
      INSERT INTO public.users (id, email, display_name, role, university, email_verified, onboarding_complete)
      SELECT id, email, COALESCE(NULLIF(TRIM(raw_user_meta_data->>'full_name'), ''), split_part(email, '@', 1)), 'seller', 'Cosmopolitan University', TRUE, TRUE
      FROM auth.users WHERE id = v_seller_id
      ON CONFLICT (id) DO UPDATE SET
        is_verified = TRUE,
        email_verified = TRUE,
        onboarding_complete = TRUE;
    ELSE
      v_seller_id := '00000000-0000-0000-0000-000000000001'::UUID;
      INSERT INTO auth.users (
        id, instance_id, aud, role, email, encrypted_password,
        email_confirmed_at, created_at, updated_at, raw_app_meta_data, raw_user_meta_data
      ) VALUES (
        v_seller_id,
        '00000000-0000-0000-0000-000000000000',
        'authenticated',
        'authenticated',
        'demo-seller@cosmopolitan.edu.ng',
        '$2a$10$demoHashNotForLogin00000000000000000000000000000000000',
        NOW(), NOW(), NOW(),
        '{"provider":"email","providers":["email"]}'::JSONB,
        '{"full_name":"Cosmopolitan Demo Seller","role":"seller","university":"Cosmopolitan University"}'::JSONB
      )
      ON CONFLICT (id) DO NOTHING;

      INSERT INTO public.users (
        id, email, display_name, role, university, is_verified, email_verified, onboarding_complete
      ) VALUES (
        v_seller_id,
        'demo-seller@cosmopolitan.edu.ng',
        'Cosmopolitan Demo Seller',
        'seller',
        'Cosmopolitan University',
        TRUE, TRUE, TRUE
      )
      ON CONFLICT (id) DO UPDATE SET
        is_verified = TRUE,
        email_verified = TRUE,
        onboarding_complete = TRUE;
    END IF;
  END IF;

  -- Insert 10 sample listings (1 per category) — skip any title already seeded
  INSERT INTO public.listings (
    dealer_id, title, description, price, category, images, status,
    location, campus, condition, is_verified_listing, verification_status
  )
  SELECT
    v_seller_id, s.title, s.description, s.price, s.category, s.images, 'active',
    'Cosmopolitan University, Abuja', 'Cosmopolitan University', s.condition, TRUE, 'verified'
  FROM (VALUES
    (
      'Anker 20,000mAh Power Bank (Test Item)',
      'Fast-charging 20,000mAh power bank, barely used. Perfect for long lecture days. Great item to test HarePay escrow checkout.',
      4500.00,
      'gadgets',
      ARRAY['https://images.unsplash.com/photo-1609091839311-d5365f9ff1c5?auto=format&fit=crop&w=800&q=80'],
      'Brand New'
    ),
    (
      'MacBook Air M1 Laptop Stand (Test Item)',
      'Aluminum ergonomic laptop stand compatible with MacBook and Windows laptops. Ideal for hostel desks.',
      6500.00,
      'laptops',
      ARRAY['https://images.unsplash.com/photo-1517336714731-489689fd1ca8?auto=format&fit=crop&w=800&q=80'],
      'Brand New'
    ),
    (
      'Minimalist Campus Tote Bag (Test Item)',
      'Durable canvas tote bag that fits a 15-inch laptop, notebooks, and water bottle. Pickup at Cosmopolitan University.',
      3500.00,
      'fashion',
      ARRAY['https://images.unsplash.com/photo-1544816155-12df9643f363?auto=format&fit=crop&w=800&q=80'],
      'Brand New'
    ),
    (
      'Helmet & Bike Lock Bundle (Test Item)',
      'Lightweight safety helmet paired with a combination cable lock for campus scooters and bicycles.',
      8000.00,
      'vehicles',
      ARRAY['https://images.unsplash.com/photo-1558981806-ec527fa84c39?auto=format&fit=crop&w=800&q=80'],
      'Like New'
    ),
    (
      'Hostel Space Reservation Deposit (Test Item)',
      'Sample deposit listing for testing escrow holds on student accommodation bookings near Cosmopolitan University.',
      15000.00,
      'properties',
      ARRAY['https://images.unsplash.com/photo-1555854877-bab0e564b8d5?auto=format&fit=crop&w=800&q=80'],
      'Good'
    ),
    (
      'Foldable Bedside Study Table (Test Item)',
      'Compact foldable study desk with cup holder and tablet slot. Easy to carry around campus hostels.',
      7000.00,
      'furniture',
      ARRAY['https://images.unsplash.com/photo-1518455027359-f3f8164ba6bd?auto=format&fit=crop&w=800&q=80'],
      'Like New'
    ),
    (
      'Introduction to Calculus Textbook (Test Item)',
      'Clean textbook with zero torn pages. Same-day handoff at the Cosmopolitan University library.',
      3000.00,
      'books',
      ARRAY['https://images.unsplash.com/photo-1544716278-ca5e3f4abd8c?auto=format&fit=crop&w=800&q=80'],
      'Good'
    ),
    (
      'Daily Skincare Starter Kit (Test Item)',
      'Gentle cleanser, moisturizer, and sunscreen bundle sealed in original packaging.',
      5500.00,
      'beauty',
      ARRAY['https://images.unsplash.com/photo-1556228578-0d85b1a4d571?auto=format&fit=crop&w=800&q=80'],
      'Brand New'
    ),
    (
      'Smoky Jollof & Grilled Chicken Pack (Test Item)',
      'Freshly made campus lunch pack with plantain and coleslaw. Delivery to hostel gates within 25 mins.',
      2500.00,
      'food',
      ARRAY['https://images.unsplash.com/photo-1604329760661-e71dc83f8f26?auto=format&fit=crop&w=800&q=80'],
      'Brand New'
    ),
    (
      'CV Review & LinkedIn Polish (Test Item)',
      'One-on-one 45-minute student resume and LinkedIn optimization session. Pay securely via HarePay escrow.',
      4000.00,
      'services',
      ARRAY['https://images.unsplash.com/photo-1454165804606-c3d57bc86b40?auto=format&fit=crop&w=800&q=80'],
      'Brand New'
    )
  ) AS s(title, description, price, category, images, condition)
  WHERE NOT EXISTS (
    SELECT 1 FROM public.listings l WHERE l.title = s.title
  );
END $$;
