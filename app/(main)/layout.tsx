'use client';

import React from 'react';
import { Header } from '@/components/header';
import { Footer } from '@/components/footer';
import { MobileBottomNav } from '@/components/MobileBottomNav';
import { Zap } from 'lucide-react';
import { usePathname, useRouter } from 'next/navigation';
import { useAuth } from '@/contexts/AuthContext';
import { useEffect, useState } from 'react';

export default function MainLayout({
    children,
}: {
    children: React.ReactNode;
}) {
    const pathname = usePathname();
    const router = useRouter();
    const { user, sessionUser, loading } = useAuth();
    
    const isDashboard = pathname?.startsWith('/seller') || pathname?.startsWith('/settings') || pathname?.startsWith('/buyer');
    const isListingDetail = pathname?.startsWith('/listings/');

    useEffect(() => {
        if (!loading && user) {
            // Social login users (Google/Facebook) are pre-verified.
            const isSocialLogin = sessionUser?.app_metadata?.provider && sessionUser.app_metadata.provider !== 'email';
            // Trust Supabase Auth's authoritative email_confirmed_at as well as public.users.email_verified
            // to prevent an infinite redirect loop between /marketplace and /verify-email.
            const isEmailConfirmed = Boolean(user.email_verified || sessionUser?.email_confirmed_at);
            const isTemp = (user as any).is_temporary_seller === true;

            if (['student_buyer', 'student_seller', 'buyer', 'seller'].includes(user.role) && !isEmailConfirmed && !isSocialLogin && !isTemp) {
                router.push('/verify-email');
            }
        }
    }, [user, loading, router, sessionUser, pathname]);

    return (
        <div className="flex flex-col min-h-screen">
            {!isDashboard && <Header />}
            <main className={`flex-1 ${!isDashboard && !isListingDetail ? 'pb-20 md:pb-0' : ''}`}>{children}</main>
            {!isDashboard && <Footer />}
            {!isDashboard && <MobileBottomNav />}
        </div>
    );
}
