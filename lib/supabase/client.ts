import { createBrowserClient } from '@supabase/ssr'

export function createClient() {
    // Use host-only cookies (matching lib/supabase/server.ts) so PKCE code verifiers
    // and sessions stay aligned on www.marketbridge.com.ng, *.vercel.app, and localhost.
    return createBrowserClient(
        process.env.NEXT_PUBLIC_SUPABASE_URL || 'https://dummy.supabase.co',
        process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || 'dummy_anon_key'
    )
}
