'use client';

import React, { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/contexts/AuthContext';
import { useCart } from '@/contexts/CartContext';
import { useToast } from '@/contexts/ToastContext';
import { Button } from '@/components/ui/button';
import {
    ShieldCheck, Zap, Loader2, ArrowLeft, Building2,
    CheckCircle2, Lock, CreditCard, Landmark, AlertCircle, ExternalLink
} from 'lucide-react';
import { cn } from '@/lib/utils';
import Image from 'next/image';

type PaymentMethod = 'bank_transfer' | 'card';

const Separator = ({ className }: { className?: string }) => (
    <div className={cn("h-[1px] w-full bg-border", className)} />
);

export default function CheckoutPage() {
    const router = useRouter();
    const { user, loading: authLoading } = useAuth();
    const { items, total, clearCart } = useCart();
    const { toast } = useToast();

    const [actionLoading, setActionLoading] = useState(false);
    const [selectedMethods, setSelectedMethods] = useState<PaymentMethod[]>(['bank_transfer', 'card']);
    const [useCoins, setUseCoins] = useState(false);
    const [checkoutError, setCheckoutError] = useState<string | null>(null);

    const maxRedeemable = Math.min(user?.coins_balance || 0, total);
    const payableTotal = useCoins ? Math.max(0, total - maxRedeemable) : total;

    useEffect(() => {
        if (!authLoading && !user) {
            router.push('/login?redirect=/checkout');
        }
        if (!authLoading && items.length === 0 && !actionLoading) {
            router.push('/cart');
        }
    }, [user, authLoading, items.length, actionLoading, router]);

    const toggleMethod = (method: PaymentMethod) => {
        setSelectedMethods((prev) => {
            if (prev.includes(method)) {
                // Keep at least one method selected
                if (prev.length === 1) return prev;
                return prev.filter((m) => m !== method);
            }
            return [...prev, method];
        });
    };

    const handleHarePayCheckout = async () => {
        if (!user || items.length === 0) return;

        setCheckoutError(null);
        setActionLoading(true);

        try {
            // 1. Create order in Supabase (status: awaiting_payment, provider: harepay)
            const orderRes = await fetch('/api/orders/create', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    items: items.map((item) => ({
                        listingId: item.listingId,
                        quantity: item.quantity,
                    })),
                    coinsRedeemed: useCoins ? maxRedeemable : 0,
                }),
            });

            const orderData = await orderRes.json();
            if (!orderRes.ok || !orderData?.orderId) {
                throw new Error(orderData?.error || 'Could not create order record.');
            }

            // 2. Create hosted HarePay checkout session
            const sessionRes = await fetch('/api/payments/harepay/checkout', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    orderId: orderData.orderId,
                    currency: 'NGN',
                    methods: selectedMethods,
                }),
            });

            const sessionData = await sessionRes.json();
            if (!sessionRes.ok || !sessionData?.checkoutUrl) {
                throw new Error(
                    sessionData?.error || 'HarePay could not initialize checkout session.'
                );
            }

            // 3. Clear cart and redirect to HarePay Hosted Escrow Checkout
            clearCart();
            toast('Redirecting to HarePay Escrow...', 'success');
            window.location.href = sessionData.checkoutUrl;
        } catch (err: any) {
            const message = err?.message || 'Failed to start HarePay checkout. Please try again.';
            console.error('HarePay checkout error:', err);
            setCheckoutError(message);
            toast(message, 'error');
            setActionLoading(false);
        }
    };

    if (authLoading || (items.length === 0 && !actionLoading)) {
        return (
            <div className="min-h-screen bg-background flex flex-col items-center justify-center space-y-4">
                <Loader2 className="h-10 w-10 animate-spin text-[#FF6200]" />
                <p className="text-xs font-semibold text-muted-foreground animate-pulse">
                    Loading HarePay escrow checkout...
                </p>
            </div>
        );
    }

    return (
        <div className="min-h-screen bg-background text-foreground py-8 md:py-12">
            <div className="max-w-6xl mx-auto px-4 sm:px-6 space-y-8">

                {/* Back Button */}
                <div>
                    <button
                        type="button"
                        onClick={() => router.back()}
                        className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-card border border-border text-xs sm:text-sm font-semibold text-foreground/80 hover:text-foreground hover:bg-muted/60 transition-all shadow-sm active:scale-95 cursor-pointer"
                    >
                        <ArrowLeft className="h-4 w-4 text-[#FF6200]" />
                        <span>Back to Cart</span>
                    </button>
                </div>

                {/* Page Title & HarePay Escrow Explanation */}
                <div className="text-center max-w-2xl mx-auto space-y-3">
                    <div className="inline-flex items-center gap-2 px-3.5 py-1 rounded-full bg-[#FF6200]/10 border border-[#FF6200]/20 text-[#FF6200] text-xs font-bold">
                        <ShieldCheck className="h-4 w-4" />
                        <span>Secured by HarePay Escrow</span>
                    </div>

                    <h1 className="text-3xl sm:text-5xl font-black tracking-tight text-foreground font-heading">
                        HarePay <span className="text-[#FF6200]">Escrow Checkout</span>
                    </h1>

                    <p className="text-sm text-muted-foreground leading-relaxed">
                        Pay securely via HarePay hosted checkout. Your funds are held safely in escrow and are{' '}
                        <strong className="text-foreground">never released to the seller</strong> until you inspect your order and confirm delivery.
                    </p>
                </div>

                {/* Main 2-Column Grid */}
                <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start pt-2">

                    {/* Left Column: HarePay Payment Methods & Escrow Guarantee */}
                    <div className="lg:col-span-7 space-y-6">
                        <div className="bg-card border border-border rounded-3xl p-6 sm:p-8 shadow-sm space-y-6">
                            <div className="flex items-center justify-between gap-3">
                                <div>
                                    <span className="text-xs font-black uppercase tracking-wider text-[#FF6200]">
                                        HarePay Hosted Checkout
                                    </span>
                                    <h2 className="text-lg font-black text-foreground font-heading mt-0.5">
                                        Choose how you want to pay
                                    </h2>
                                </div>
                                <span className="text-[10px] font-bold text-emerald-600 dark:text-emerald-400 bg-emerald-500/10 px-2.5 py-1 rounded-full flex items-center gap-1 shrink-0">
                                    <Lock className="h-3 w-3" /> Encrypted
                                </span>
                            </div>

                            {/* Method Selector */}
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                <button
                                    type="button"
                                    onClick={() => toggleMethod('bank_transfer')}
                                    className={cn(
                                        "p-4 rounded-2xl border text-left transition-all flex items-start gap-3 cursor-pointer",
                                        selectedMethods.includes('bank_transfer')
                                            ? "border-[#FF6200] bg-[#FF6200]/5"
                                            : "border-border bg-background hover:bg-muted/40"
                                    )}
                                >
                                    <div className={cn(
                                        "h-10 w-10 rounded-xl flex items-center justify-center shrink-0",
                                        selectedMethods.includes('bank_transfer')
                                            ? "bg-[#FF6200] text-white"
                                            : "bg-muted text-muted-foreground"
                                    )}>
                                        <Landmark className="h-5 w-5" />
                                    </div>
                                    <div className="flex-1 min-w-0">
                                        <div className="flex items-center justify-between gap-2">
                                            <p className="text-sm font-bold text-foreground">Bank Transfer</p>
                                            {selectedMethods.includes('bank_transfer') && (
                                                <CheckCircle2 className="h-4 w-4 text-[#FF6200] shrink-0" />
                                            )}
                                        </div>
                                        <p className="text-xs text-muted-foreground mt-0.5">
                                            Instant transfer verified automatically by HarePay.
                                        </p>
                                    </div>
                                </button>

                                <button
                                    type="button"
                                    onClick={() => toggleMethod('card')}
                                    className={cn(
                                        "p-4 rounded-2xl border text-left transition-all flex items-start gap-3 cursor-pointer",
                                        selectedMethods.includes('card')
                                            ? "border-[#FF6200] bg-[#FF6200]/5"
                                            : "border-border bg-background hover:bg-muted/40"
                                    )}
                                >
                                    <div className={cn(
                                        "h-10 w-10 rounded-xl flex items-center justify-center shrink-0",
                                        selectedMethods.includes('card')
                                            ? "bg-[#FF6200] text-white"
                                            : "bg-muted text-muted-foreground"
                                    )}>
                                        <CreditCard className="h-5 w-5" />
                                    </div>
                                    <div className="flex-1 min-w-0">
                                        <div className="flex items-center justify-between gap-2">
                                            <p className="text-sm font-bold text-foreground">Debit / Credit Card</p>
                                            {selectedMethods.includes('card') && (
                                                <CheckCircle2 className="h-4 w-4 text-[#FF6200] shrink-0" />
                                            )}
                                        </div>
                                        <p className="text-xs text-muted-foreground mt-0.5">
                                            Pay securely with your card on HarePay&apos;s page.
                                        </p>
                                    </div>
                                </button>
                            </div>

                            <Separator />

                            {/* How HarePay Escrow Protects You */}
                            <div className="space-y-3">
                                <h3 className="text-xs font-black uppercase tracking-wider text-muted-foreground">
                                    How Escrow Protection Works
                                </h3>
                                <div className="space-y-3">
                                    {[
                                        {
                                            step: '1',
                                            title: 'Pay securely through HarePay',
                                            desc: 'No manual receipt uploads. Payment is verified automatically via webhook and recorded as PAID_HELD.',
                                        },
                                        {
                                            step: '2',
                                            title: 'Receive & inspect on campus',
                                            desc: 'Your seller is notified to deliver at Cosmopolitan University while funds stay safely locked.',
                                        },
                                        {
                                            step: '3',
                                            title: 'Confirm delivery to release payout',
                                            desc: 'Funds are released to the seller only after you confirm delivery. Disputes freeze payouts for admin review.',
                                        },
                                    ].map((item) => (
                                        <div key={item.step} className="flex items-start gap-3 p-3.5 rounded-2xl bg-zinc-50 dark:bg-white/5 border border-border/70">
                                            <span className="h-6 w-6 rounded-full bg-[#FF6200]/15 text-[#FF6200] text-xs font-black flex items-center justify-center shrink-0 mt-0.5">
                                                {item.step}
                                            </span>
                                            <div>
                                                <p className="text-xs font-bold text-foreground">{item.title}</p>
                                                <p className="text-[11px] text-muted-foreground mt-0.5 leading-relaxed">
                                                    {item.desc}
                                                </p>
                                            </div>
                                        </div>
                                    ))}
                                </div>
                            </div>

                            {/* Inline Error Banner */}
                            {checkoutError && (
                                <div className="p-4 rounded-2xl bg-destructive/10 border border-destructive/30 flex items-start gap-3 text-destructive">
                                    <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                                    <div className="text-xs leading-relaxed">
                                        <p className="font-bold">Could not start HarePay checkout</p>
                                        <p className="mt-0.5 opacity-90">{checkoutError}</p>
                                    </div>
                                </div>
                            )}
                        </div>
                    </div>

                    {/* Right Column: Order Summary & Pay Button */}
                    <div className="lg:col-span-5 space-y-6 lg:sticky lg:top-24">
                        <div className="bg-card border border-border rounded-3xl p-6 shadow-xl space-y-6">
                            <div>
                                <h3 className="text-xl font-black text-foreground font-heading">
                                    Summary of Staged Items
                                </h3>
                                <p className="text-xs text-muted-foreground mt-0.5">
                                    {items.length} product listing{items.length !== 1 ? 's' : ''} in this order
                                </p>
                            </div>

                            {/* Items list preview */}
                            <div className="space-y-3 max-h-56 overflow-y-auto pr-1">
                                {items.map((item) => (
                                    <div key={item.listingId} className="flex items-center gap-3.5 p-2.5 rounded-2xl bg-zinc-50 dark:bg-white/5 border border-border/70">
                                        <div className="h-12 w-12 rounded-xl bg-muted overflow-hidden relative shrink-0">
                                            {item.image ? (
                                                <Image src={item.image} alt={item.title} fill className="object-cover" />
                                            ) : (
                                                <Building2 className="h-6 w-6 text-muted-foreground m-auto" />
                                            )}
                                        </div>
                                        <div className="flex-1 min-w-0">
                                            <p className="text-xs font-bold text-foreground truncate">{item.title}</p>
                                            <p className="text-[10px] text-muted-foreground">Qty: {item.quantity}</p>
                                        </div>
                                        <p className="text-xs font-black text-[#FF6200] font-heading shrink-0">
                                            ₦{(item.price * item.quantity).toLocaleString()}
                                        </p>
                                    </div>
                                ))}
                            </div>

                            <Separator />

                            {/* MarketCoins Discount if available */}
                            {user?.coins_balance && user.coins_balance > 0 ? (
                                <div className="p-3 rounded-2xl bg-orange-500/5 dark:bg-orange-500/10 border border-[#FF6200]/20 space-y-2">
                                    <div className="flex items-center justify-between">
                                        <div className="flex items-center gap-1.5 text-xs font-bold text-foreground">
                                            <Zap className="h-3.5 w-3.5 text-[#FF6200]" />
                                            <span>Redeem MarketCoins ({user.coins_balance} MC)</span>
                                        </div>
                                        <input
                                            type="checkbox"
                                            checked={useCoins}
                                            onChange={(e) => setUseCoins(e.target.checked)}
                                            className="h-4 w-4 rounded border-border text-[#FF6200] focus:ring-[#FF6200] cursor-pointer"
                                        />
                                    </div>
                                    {useCoins && (
                                        <div className="flex justify-between items-center text-xs text-[#FF6200] font-bold pt-1">
                                            <span>Coin Discount</span>
                                            <span>-₦{maxRedeemable.toLocaleString()}</span>
                                        </div>
                                    )}
                                </div>
                            ) : null}

                            {/* Total Breakdown */}
                            <div className="space-y-2 text-xs">
                                <div className="flex justify-between text-muted-foreground">
                                    <span>Items Subtotal</span>
                                    <span className="font-bold text-foreground">₦{total.toLocaleString()}</span>
                                </div>
                                <div className="flex justify-between text-muted-foreground">
                                    <span>Escrow Protection</span>
                                    <span className="font-bold text-emerald-600 dark:text-emerald-400">HarePay Verified</span>
                                </div>
                                <div className="flex justify-between items-baseline pt-2 border-t border-border">
                                    <span className="text-sm font-bold text-foreground">Total Due</span>
                                    <span className="text-3xl font-black text-[#FF6200] font-heading">
                                        ₦{payableTotal.toLocaleString()}
                                    </span>
                                </div>
                            </div>

                            {/* Pay with HarePay Button */}
                            <div className="pt-2">
                                <Button
                                    type="button"
                                    onClick={handleHarePayCheckout}
                                    disabled={actionLoading || payableTotal <= 0}
                                    className="w-full h-14 bg-[#FF6200] hover:bg-[#E55800] text-white rounded-2xl font-black text-sm uppercase tracking-wider transition-all shadow-lg shadow-[#FF6200]/30 active:scale-95 disabled:opacity-50 cursor-pointer"
                                >
                                    {actionLoading ? (
                                        <>
                                            <Loader2 className="h-5 w-5 animate-spin mr-2" />
                                            Opening HarePay...
                                        </>
                                    ) : (
                                        <>
                                            <ShieldCheck className="h-5 w-5 mr-2" />
                                            Pay ₦{payableTotal.toLocaleString()} with HarePay
                                            <ExternalLink className="h-3.5 w-3.5 ml-2 opacity-80" />
                                        </>
                                    )}
                                </Button>
                                <p className="text-[10px] text-muted-foreground text-center mt-3 leading-relaxed">
                                    You will be redirected to HarePay&apos;s secure checkout page to complete payment.
                                </p>
                            </div>
                        </div>
                    </div>

                </div>

            </div>
        </div>
    );
}
