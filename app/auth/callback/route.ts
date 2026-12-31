import { createServerClient, type CookieOptions } from '@supabase/ssr'
import { supabaseAdmin } from '@/lib/supabase/admin'
import { NextRequest, NextResponse } from 'next/server'

// ─── Role Mapping & Constants ───────────────────────────────────────────────
const ADMIN_ROLES = ['ceo', 'operations_admin', 'marketing_admin', 'systems_admin', 'it_support', 'technical_admin', 'admin'];

function getDashboardRoute(role: string): string {
    if (role === 'ceo') return '/admin/ceo';
    if (role === 'operations_admin') return '/admin/operations';
    if (role === 'marketing_admin') return '/admin/marketing';
    if (role === 'systems_admin') return '/admin/systems';
    if (role === 'it_support') return '/admin/it-support';
    return '/admin';
}

function migrateRole(oldRole: string | null): string {
    if (!oldRole) return 'buyer';
    const mapping: Record<string, string> = {
        'seller': 'seller',
        'campus_starter': 'seller',
        'campus_pro': 'seller',
        'elite': 'seller',
        'buyer': 'buyer',
        'customer': 'buyer',
        'student_buyer': 'buyer',
        'student_seller': 'seller',
    };
    // Admin roles are kept as is for manual review per CEO instructions
    if (oldRole && ADMIN_ROLES.includes(oldRole)) return oldRole;
    return mapping[oldRole || ''] || 'buyer';
}

async function logAudit(email: string, action: string, details: any) {
    try {
        await supabaseAdmin.from('system_audit_logs').insert({
            action_type: action,
            details: { ...details, timestamp: new Date().toISOString(), email }
        });
    } catch (e) {
        console.error('Audit log failed:', e);
    }
}

export async function GET(request: NextRequest) {
    const { searchParams } = new URL(request.url)
    const host = request.headers.get('host') || '';
    const code = searchParams.get('code')
    const tokenHash = searchParams.get('token_hash')
    const typePostAuth = searchParams.get('type') // 'portal' or email OTP type ('email', 'signup', etc.)
    const roleIntent = searchParams.get('role')
    const nextPath = searchParams.get('next') || (tokenHash ? '/marketplace' : '/')
    const authError = searchParams.get('error')
    const error_description = searchParams.get('error_description')

    const isProduction = host.endsWith('marketbridge.com.ng');
    const canonicalHost = isProduction && !host.startsWith('hq.') ? 'www.marketbridge.com.ng' : host;

    // Collect cookies written by Supabase Auth so they are explicitly attached to redirects
    const pendingCookies: Array<{ name: string; value: string; options: CookieOptions }> = [];
    const withCookies = (res: NextResponse) => {
        pendingCookies.forEach(({ name, value, options }) => {
            res.cookies.set(name, value, options);
        });
        return res;
    };

    // Handle explicit errors from OAuth provider
    if (authError) {
        const errUrl = new URL(`/login?error=${authError}&message=${encodeURIComponent(error_description || '')}`, request.url);
        if (isProduction) errUrl.hostname = canonicalHost;
        return NextResponse.redirect(errUrl);
    }

    if (!code && !tokenHash) {
        const errUrl = new URL('/login?error=missing_code', request.url);
        if (isProduction) errUrl.hostname = canonicalHost;
        return NextResponse.redirect(errUrl);
    }

    try {
        console.log(`Auth Callback Initiated. Code present: ${!!code}, TokenHash present: ${!!tokenHash}, Role Intent: ${roleIntent}, Next: ${nextPath}`);
        const supabase = createServerClient(
            process.env.NEXT_PUBLIC_SUPABASE_URL || 'https://dummy.supabase.co',
            process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || 'dummy_anon_key',
            {
                cookies: {
                    getAll() {
                        return request.cookies.getAll();
                    },
                    setAll(cookiesToSet) {
                        cookiesToSet.forEach(({ name, value, options }) => {
                            pendingCookies.push({ name, value, options });
                        });
                    },
                },
            }
        );

        let data: { user: any } | null = null;
        let error: any = null;

        if (tokenHash) {
            // Cross-device email verification (does not require PKCE verifier cookie)
            const otpType = (typePostAuth === 'signup' || typePostAuth === 'recovery' || typePostAuth === 'invite' || typePostAuth === 'email_change' || typePostAuth === 'magiclink')
                ? typePostAuth
                : 'email';
            console.log(`Verifying email OTP token_hash with type=${otpType}...`);
            const res = await supabase.auth.verifyOtp({ token_hash: tokenHash, type: otpType });
            data = res.data;
            error = res.error;
        } else if (code) {
            console.log('Exchanging code for session...');
            const res = await supabase.auth.exchangeCodeForSession(code);
            data = res.data;
            error = res.error;
        }

        if (error) {
            console.error('Auth callback verification error:', error);
            throw new Error(`Auth Error: ${error.message}`);
        }

        if (data?.user) {
            const userEmail = data.user.email?.toLowerCase() || '';
            console.log(`Session established for user: ${userEmail} (${data.user.id})`);

                // ── 1. Fetch User from users table (role is now directly on users) ──
                let { data: userRecord, error: userErr } = await supabaseAdmin
                    .from('users')
                    .select('id, email, role')
                    .eq('id', data.user.id)
                    .maybeSingle();

                if (userErr) {
                    console.error('Error fetching user record from database:', userErr);
                    // continue, profile will be provisioned
                }

                // Bridge pre-registered email accounts if ID doesn't match yet
                if (!userRecord && userEmail) {
                    const { data: emailMatch, error: emailMatchErr } = await supabaseAdmin
                        .from('users')
                        .select('id, email, role')
                        .eq('email', userEmail)
                        .maybeSingle();
                    
                    if (emailMatchErr) console.error('Error fetching pre-registered email data:', emailMatchErr);

                    if (emailMatch) {
                        const { error: bridgeErr } = await supabaseAdmin.from('users').update({ id: data.user.id }).eq('email', userEmail);
                        if (bridgeErr) console.error('Error bridging account:', bridgeErr);
                        
                        userRecord = { ...emailMatch, id: data.user.id };
                    }
                }

                // Apply Role Migration Logic
                // We prioritize roleIntent if provided (e.g. from /signup selection)
                const rawRole = roleIntent || userRecord?.role || 'buyer';
                const finalRole = migrateRole(rawRole);
                console.log(`Calculated Final Role: ${finalRole} (Intent: ${roleIntent}, DB: ${userRecord?.role})`);

                // Provision user if missing
                if (!userRecord) {
                    console.log(`Provisioning new user in users table for ${userEmail} with role ${finalRole}`);
                    
                    const isSellerDomain = userEmail.endsWith('.edu.ng');
                    const dbRole = isSellerDomain ? 'seller' : 'buyer';
                    const isNewBuyer = dbRole === 'buyer';

                    // Auto-detect university for sellers
                    let university = null;
                    if (dbRole === 'seller') {
                        const domain = userEmail.split('@')[1];
                        const universityMap: Record<string, string> = {
                            'nileuniversity.edu.ng': 'Nile University of Nigeria',
                            'bazeuniversity.edu.ng': 'Baze University',
                            'veritas.edu.ng': 'Veritas University',
                            'aust.edu.ng': 'African University of Science & Technology',
                            'eun.edu.ng': 'European University of Nigeria',
                            'philomath.edu.ng': 'Philomath University',
                            'cosmopolitan.edu.ng': 'Cosmopolitan University',
                            'primeuniversity.edu.ng': 'Prime University Abuja',
                            'binghamuni.edu.ng': 'Bingham University',
                        };
                        university = universityMap[domain] || 'Unknown';
                    }

                    const userData = {
                        id: data.user.id,
                        email: userEmail,
                        role: dbRole,
                        display_name: data.user.user_metadata?.full_name || data.user.user_metadata?.name || userEmail.split('@')[0],
                        university: university,
                        is_verified: true,
                        email_verified: true,
                        photo_url: data.user.user_metadata?.avatar_url || data.user.user_metadata?.picture || '',
                        onboarding_complete: isNewBuyer,
                        payout_setup: false,
                        created_at: new Date().toISOString(),
                        updated_at: new Date().toISOString()
                    };

                    console.log('INSERTING USER WITH ROLE:', dbRole);

                    const { error: insertErr } = await supabaseAdmin.from('users').upsert(userData);

                    if (insertErr) {
                        console.error('Failed to provision user:', insertErr);
                        const errorUrl = new URL('/signup', request.url);
                        errorUrl.searchParams.set('error', `Profile creation failed: ${insertErr.message}`);
                        return NextResponse.redirect(errorUrl);
                    }
                } else {
                    const updates: Record<string, unknown> = {
                        updated_at: new Date().toISOString(),
                    };
                    if (data.user.email_confirmed_at) {
                        updates.email_verified = true;
                        updates.is_verified = true;
                    }
                    if (userRecord.role !== finalRole) {
                        console.log(`Updating role for ${userEmail} from ${userRecord.role} to ${finalRole}`);
                        updates.role = finalRole === 'student_seller' ? 'seller' :
                                       finalRole === 'student_buyer' ? 'buyer' : finalRole;
                    }
                    const { error: updateErr } = await supabaseAdmin.from('users').update(updates).eq('id', data.user.id);
                    if (updateErr) {
                        console.error('Failed to update user record:', updateErr);
                    }
                }

                // Sync JWT metadata
                console.log(`Updating auth metadata with role: ${finalRole}`);
                const { error: jwtErr } = await supabase.auth.updateUser({ data: { role: finalRole } });
                if (jwtErr) {
                    console.error('Failed to update auth metadata:', jwtErr);
                }

                // ── 2. Handle Portal (Admin) Flow ──
                if (typePostAuth === 'portal') {
                    console.log(`Portal Request - User Role: ${finalRole}`);
                    // SECURITY CHECK: Ensure user HAS an admin role to access portal
                    if (!ADMIN_ROLES.includes(finalRole)) {
                        console.log('Access Denied: Insufficient privileges for portal.');
                        await logAudit(userEmail, 'PORTAL_ACCESS_DENIED', { role: finalRole, reason: 'Insufficient privileges' });
                        await supabase.auth.signOut();
                        const loginUrl = new URL('/portal/login', request.url);
                        if (isProduction) loginUrl.hostname = 'hq.marketbridge.com.ng';
                        loginUrl.searchParams.set('error', 'Your account does not have administrative access.');
                        return NextResponse.redirect(loginUrl);
                    }

                    // SUCCESS: Redirect to HQ Portal
                    console.log('Portal Access Granted');
                    await logAudit(userEmail, 'PORTAL_LOGIN_SUCCESS', { role: finalRole });
                    const dest = getDashboardRoute(finalRole);
                    const redirectUrl = new URL(dest, request.url);
                    if (isProduction) redirectUrl.hostname = 'hq.marketbridge.com.ng';

                    const response = withCookies(NextResponse.redirect(redirectUrl));
                    
                    // Set Portal-Specific Session Cookie (Strictly Scoped)
                    const payload = btoa(JSON.stringify({ uid: data.user.id, role: finalRole, ts: Date.now() }));
                    response.cookies.set('mb-admin-session', payload, {
                        path: '/',
                        maxAge: 8 * 60 * 60,
                        sameSite: 'lax',
                        secure: true,
                        // NO wildcard domain - strictly this subdomain
                    });

                    return response;
                }

                // ── 3. Handle Public Marketplace Flow ──
                // SPECIAL: Enforce Whitelist for Sellers
                if (finalRole === 'seller') {
                    const universityMap: Record<string, string> = {
                        'nileuniversity.edu.ng': 'Nile University of Nigeria',
                        'bazeuniversity.edu.ng': 'Baze University',
                        'veritas.edu.ng': 'Veritas University',
                        'aust.edu.ng': 'African University of Science & Technology',
                        'eun.edu.ng': 'European University of Nigeria',
                        'philomath.edu.ng': 'Philomath University',
                        'cosmopolitan.edu.ng': 'Cosmopolitan University',
                        'primeuniversity.edu.ng': 'Prime University Abuja',
                        'binghamuni.edu.ng': 'Bingham University',
                    };
                    
                    const domain = userEmail.split('@')[1];
                    const universityName = universityMap[domain];
                    
                    if (!userEmail.endsWith('.edu.ng')) {
                         console.log(`Domain validation failed for seller intent: ${userEmail}. Signing out.`);
                         await supabase.auth.signOut();
                         const errorUrl = new URL('/signup', request.url);
                         errorUrl.searchParams.set('seller_error', 'invalid_domain');
                         errorUrl.searchParams.set('email', userEmail);
                         return NextResponse.redirect(errorUrl);
                    }

                    if (!universityName) {
                        console.log(`Unapproved university for seller intent: ${userEmail}. Signing out.`);
                        await supabase.auth.signOut();
                        const errorUrl = new URL('/signup', request.url);
                        errorUrl.searchParams.set('seller_error', 'unapproved_university');
                        errorUrl.searchParams.set('email', userEmail);
                        return NextResponse.redirect(errorUrl);
                    }
                }

                const redirectUrl = new URL(nextPath, request.url);
                if (isProduction) redirectUrl.hostname = canonicalHost;

                // Check if user has completed profile (Section 4.1 Step 3.6)
                const { data: profileCheck } = await supabaseAdmin
                    .from('users')
                    .select('onboarding_complete, university')
                    .eq('id', data.user.id)
                    .maybeSingle();

                if (finalRole === 'seller' && !profileCheck?.onboarding_complete) {
                    const completeProfileUrl = new URL(`/seller-onboarding`, request.url);
                    if (isProduction) completeProfileUrl.hostname = canonicalHost;
                    return withCookies(NextResponse.redirect(completeProfileUrl));
                }

                // Redirect based on role
                if (finalRole === 'buyer') {
                    redirectUrl.pathname = '/marketplace';
                } else if (finalRole === 'seller') {
                    redirectUrl.pathname = '/seller/dashboard';
                } else if (ADMIN_ROLES.includes(finalRole)) {
                    if (isProduction) {
                        redirectUrl.hostname = 'hq.marketbridge.com.ng';
                    }
                    redirectUrl.pathname = getDashboardRoute(finalRole);
                }

                console.log(`Auth Callback Result: Routing ${userEmail} to ${redirectUrl.toString()}`);
                return withCookies(NextResponse.redirect(redirectUrl));
            } else {
                 console.log(`No user returned in exchangeCodeForSession result.`);
                 throw new Error('User data missing after code exchange.');
            }
    } catch (err: any) {
        console.error('Critical Error in Auth Callback:', err);
        const errorUrl = new URL('/signup', request.url);
        if (isProduction) errorUrl.hostname = canonicalHost;
        errorUrl.searchParams.set('error', `Authentication failed: ${err.message || 'Unknown server error'}. Please try again.`);
        return withCookies(NextResponse.redirect(errorUrl));
    }
}
