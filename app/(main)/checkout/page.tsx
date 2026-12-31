'use client';

import React, { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/contexts/AuthContext';
import { useCart } from '@/contexts/CartContext';
import { useToast } from '@/contexts/ToastContext';
import { Button } from '@/components/ui/button';
import {
    ShieldCheck, Zap, Loader2, ArrowLeft, Building2,
    Lock, AlertCircle, ExternalLink
} from 'lucide-react';
import { cn } from '@/lib/utils';
import Image from 'next/image';
import { openHarePayPopup } from '@/lib/payment/harepay-popup';

const Separator = ({ className }: { className?: string }) => (
    <div className={cn("h-[1px] w-full bg-border", className)} />
);

export default function CheckoutPage() {
    const router = useRouter();
    const { user, loading: authLoading } = useAuth();
    const { items, total, clearCart } = useCart();
    const { toast } = useToast();

    const [actionLoading, setActionLoading] = useState(false);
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

            // 2. Create hosted HarePay checkout session (buyer selects payment method on HarePay)
            const sessionRes = await fetch('/api/payments/harepay/checkout', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    orderId: orderData.orderId,
                    currency: 'NGN',
                }),
            });

            const sessionData = await sessionRes.json();
            if (!sessionRes.ok || !sessionData?.checkoutUrl) {
                throw new Error(
                    sessionData?.error || 'HarePay could not initialize checkout session.'
                );
            }

            // 3. Clear cart and open HarePay's official popup overlay (falls back to redirect)
            clearCart();
            await openHarePayPopup({
                sessionUrl: sessionData.checkoutUrl,
                onSuccess: () => {
                    toast('Payment received! Order is held in HarePay escrow.', 'success');
                    router.push(`/orders/${orderData.orderId}?payment=success`);
                },
                onClose: () => {
                    setActionLoading(false);
                },
            });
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
                    Loading secure checkout...
                </p>
            </div>
        );
    }

    return (
        <div className="min-h-screen bg-background text-foreground py-8 md:py-12">
            <div className="max-w-xl mx-auto px-4 sm:px-6 space-y-6">

                {/* Back Button */}
                <div>
                    <button
                        type="button"
                        onClick={() => router.back()}
                        className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-card border border-border text-xs sm:text-sm font-semibold text-foreground/80 hover:text-foreground hover:bg-muted/60 transition-all shadow-sm active:scale-95 cursor-pointer"
                    >
                        <ArrowLeft className="h-4 w-4 text-[#FF6200]" />
                        <span>Back</span>
                    </button>
                </div>

                {/* Single-Card Order Summary → Direct Redirect to HarePay */}
                <div className="bg-card border border-border rounded-3xl p-6 sm:p-8 shadow-xl space-y-6">
                    <div className="flex items-start justify-between gap-3">
                        <div>
                            <div className="inline-flex items-center gap-1.5 text-[11px] font-bold text-[#FF6200] mb-1">
                                <ShieldCheck className="h-3.5 w-3.5" />
                                <span>Secured by HarePay Escrow</span>
                            </div>
                            <h1 className="text-2xl font-black text-foreground font-heading">
                                Order Summary
                            </h1>
                            <p className="text-xs text-muted-foreground mt-0.5">
                                {items.length} item{items.length !== 1 ? 's' : ''} — funds are held until you confirm delivery.
                            </p>
                        </div>
                        <span className="text-[10px] font-bold text-emerald-600 dark:text-emerald-400 bg-emerald-500/10 px-2.5 py-1 rounded-full flex items-center gap-1 shrink-0">
                            <Lock className="h-3 w-3" /> Encrypted
                        </span>
                    </div>

                    {/* Items list preview */}
                    <div className="space-y-3 max-h-64 overflow-y-auto pr-1">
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
                        <div className="flex justify-between items-baseline pt-2 border-t border-border">
                            <span className="text-sm font-bold text-foreground">Total Due</span>
                            <span className="text-3xl font-black text-[#FF6200] font-heading">
                                ₦{payableTotal.toLocaleString()}
                            </span>
                        </div>
                    </div>

                    {/* Inline Error Banner */}
                    {checkoutError && (
                        <div className="p-4 rounded-2xl bg-destructive/10 border border-destructive/30 flex items-start gap-3 text-destructive">
                            <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                            <div className="text-xs leading-relaxed">
                                <p className="font-bold">Could not open HarePay checkout</p>
                                <p className="mt-0.5 opacity-90">{checkoutError}</p>
                            </div>
                        </div>
                    )}

                    {/* Pay with HarePay Button */}
                    <div className="pt-1">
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
                            Opens HarePay&apos;s hosted checkout interface where you choose your payment method.
                        </p>
                    </div>
                </div>
            </div>
        </div>
    );
}
