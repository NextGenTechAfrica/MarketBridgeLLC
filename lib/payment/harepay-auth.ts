/**
 * Shared authentication and authorization helpers for HarePay escrow routes.
 * Server-only.
 */

import { createServerSupabaseClient } from '@/lib/supabase/server';
import { supabaseAdmin } from '@/lib/supabase/admin';

if (typeof window !== 'undefined') {
  throw new Error('lib/payment/harepay-auth.ts is server-only.');
}

const ADMIN_ROLES = new Set([
  'admin',
  'super_admin',
  'ceo',
  'cofounder',
  'operations',
  'operations_admin',
  'ops_admin',
  'technical',
  'technical_admin',
  'tech_admin',
  'systems_admin',
]);

export type HarePayEscrowState =
  | 'AWAITING_PAYMENT'
  | 'PAID_HELD'
  | 'DISPUTED_HOLD'
  | 'PARTIALLY_RELEASED'
  | 'RELEASED'
  | 'PARTIALLY_REFUNDED'
  | 'REFUNDED'
  | 'PARTIALLY_SETTLED';

export interface AuthenticatedUser {
  id: string;
  email: string | null;
  role: string | null;
  isAdmin: boolean;
}

/**
 * Resolves the currently authenticated Supabase user and checks admin privileges
 * against `public.profiles` (canonical per DISPUTES_MIGRATION.sql) with fallback
 * to `public.users.role` for older schema states.
 */
export async function getAuthenticatedUser(): Promise<AuthenticatedUser | null> {
  const supabase = await createServerSupabaseClient();
  const {
    data: { user },
    error,
  } = await supabase.auth.getUser();

  if (error || !user) {
    return null;
  }

  let role: string | null = null;

  const { data: profile } = await supabaseAdmin
    .from('profiles')
    .select('role')
    .eq('id', user.id)
    .maybeSingle();

  if (profile && typeof (profile as { role?: string }).role === 'string') {
    role = (profile as { role: string }).role;
  } else {
    const { data: legacyUser } = await supabaseAdmin
      .from('users')
      .select('role')
      .eq('id', user.id)
      .maybeSingle();
    if (legacyUser && typeof (legacyUser as { role?: string }).role === 'string') {
      role = (legacyUser as { role: string }).role;
    }
  }

  const normalizedRole = role ? role.toLowerCase() : null;
  return {
    id: user.id,
    email: user.email ?? null,
    role: normalizedRole,
    isAdmin: normalizedRole !== null && ADMIN_ROLES.has(normalizedRole),
  };
}

/**
 * Computes the remaining held balance in minor units (e.g. kobo).
 */
export function computeRemainingHeldMinor(order: {
  harepay_held_amount_minor?: number | null;
  harepay_released_amount_minor?: number | null;
  harepay_refunded_amount_minor?: number | null;
}): number {
  const held = Math.max(0, Number(order.harepay_held_amount_minor ?? 0));
  const released = Math.max(0, Number(order.harepay_released_amount_minor ?? 0));
  const refunded = Math.max(0, Number(order.harepay_refunded_amount_minor ?? 0));
  return Math.max(0, held - released - refunded);
}

/**
 * Derives the next HarePay escrow state after a release/refund change.
 */
export function deriveEscrowState(params: {
  heldMinor: number;
  releasedMinor: number;
  refundedMinor: number;
  disputeHold: boolean;
}): HarePayEscrowState {
  const { heldMinor, releasedMinor, refundedMinor, disputeHold } = params;
  if (disputeHold) {
    return 'DISPUTED_HOLD';
  }
  const remaining = Math.max(0, heldMinor - releasedMinor - refundedMinor);
  if (remaining === 0 && heldMinor > 0) {
    if (releasedMinor > 0 && refundedMinor > 0) return 'PARTIALLY_SETTLED';
    if (releasedMinor > 0) return 'RELEASED';
    return 'REFUNDED';
  }
  if (releasedMinor > 0 && refundedMinor > 0) return 'PARTIALLY_SETTLED';
  if (releasedMinor > 0) return 'PARTIALLY_RELEASED';
  if (refundedMinor > 0) return 'PARTIALLY_REFUNDED';
  return 'PAID_HELD';
}

const TRUSTED_EXACT_ORIGINS = new Set([
  'https://marketbridge.com.ng',
  'https://www.marketbridge.com.ng',
]);

function getConfiguredOrigins(): Set<string> {
  const allowed = new Set(TRUSTED_EXACT_ORIGINS);
  for (const raw of [process.env.NEXT_PUBLIC_APP_URL, process.env.NEXT_PUBLIC_CLIENT_URL, process.env.NEXT_PUBLIC_BASE_URL]) {
    if (!raw?.trim()) continue;
    try {
      allowed.add(new URL(raw.trim()).origin);
    } catch {
      // Ignore malformed env value
    }
  }
  return allowed;
}

/**
 * Validates that a redirect URL (successUrl / cancelUrl) belongs to a trusted
 * MarketBridge origin. Returns the normalized URL string, or null if untrusted.
 */
export function resolveTrustedRedirectUrl(
  candidate: string | undefined,
  fallback: string
): string | null {
  if (!candidate) {
    return fallback;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }

  const isLocalDev =
    process.env.NODE_ENV !== 'production' &&
    parsed.protocol === 'http:' &&
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');

  if (isLocalDev) {
    return parsed.toString();
  }

  if (parsed.protocol !== 'https:') {
    return null;
  }

  const allowedOrigins = getConfiguredOrigins();
  if (allowedOrigins.has(parsed.origin)) {
    return parsed.toString();
  }

  return null;
}
