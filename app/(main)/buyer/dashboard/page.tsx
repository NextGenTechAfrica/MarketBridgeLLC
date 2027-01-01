'use client';

import React, { useEffect, useState, useCallback } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/contexts/AuthContext';
import { createClient } from '@/lib/supabase/client';
import {
  Package,
  Heart,
  Bell,
  User,
  ShoppingCart,
  MessageSquare,
  Store,
  ShieldAlert,
  ArrowRight,
  Clock,
  CheckCircle2,
  AlertCircle,
  Loader2,
  RefreshCw,
} from 'lucide-react';

const supabase = createClient();

interface OrderItem {
  id: string;
  amount: number;
  status: string;
  harepay_escrow_state?: string | null;
  created_at: string;
  listing?: {
    id: string;
    title: string;
    images?: string[] | null;
  } | null;
  seller?: {
    display_name?: string | null;
    business_name?: string | null;
  } | null;
}

interface NotificationItem {
  id: string;
  message: string;
  type?: string | null;
  read?: boolean;
  created_at: string;
}

const ACTIVE_STATUSES = new Set([
  'pending',
  'pending_verification',
  'awaiting_payment',
  'payment_held',
  'preparing',
  'in_transit',
  'shipped',
  'delivered',
  'disputed',
]);

function formatOrderStatus(status: string, escrowState?: string | null) {
  const s = (status || '').toLowerCase();
  if (escrowState === 'DISPUTED_HOLD' || s === 'disputed') {
    return {
      label: 'Disputed / On Hold',
      className: 'bg-red-500/10 text-red-600 dark:text-red-400 border-red-500/20',
      icon: AlertCircle,
    };
  }
  if (s === 'completed' || escrowState === 'RELEASED') {
    return {
      label: 'Completed',
      className: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20',
      icon: CheckCircle2,
    };
  }
  if (s === 'refunded' || escrowState === 'REFUNDED') {
    return {
      label: 'Refunded',
      className: 'bg-neutral-500/10 text-neutral-600 dark:text-neutral-300 border-neutral-500/20',
      icon: RefreshCw,
    };
  }
  if (s === 'cancelled') {
    return {
      label: 'Cancelled',
      className: 'bg-neutral-500/10 text-neutral-500 dark:text-neutral-400 border-neutral-500/20',
      icon: AlertCircle,
    };
  }
  if (s === 'delivered') {
    return {
      label: 'Delivered',
      className: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20',
      icon: CheckCircle2,
    };
  }
  if (s === 'payment_held' || escrowState === 'PAID_HELD') {
    return {
      label: 'Paid (Held)',
      className: 'bg-[#FF6200]/10 text-[#FF6200] border-[#FF6200]/20',
      icon: Clock,
    };
  }
  if (s === 'in_transit' || s === 'shipped') {
    return {
      label: 'In Transit',
      className: 'bg-[#FF6200]/10 text-[#FF6200] border-[#FF6200]/20',
      icon: Package,
    };
  }
  return {
    label: 'Awaiting Payment',
    className: 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20',
    icon: Clock,
  };
}

export default function BuyerDashboardPage() {
  const { user, loading: authLoading } = useAuth();
  const router = useRouter();

  const [orders, setOrders] = useState<OrderItem[]>([]);
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [wishlistCount, setWishlistCount] = useState(0);
  const [unreadCount, setUnreadCount] = useState(0);
  const [loading, setLoading] = useState(true);

  const loadDashboard = useCallback(async () => {
    if (!user?.id) return;
    setLoading(true);
    try {
      // 1. Fetch authenticated user's orders via server API
      const ordersRes = await fetch('/api/orders', { cache: 'no-store' });
      if (ordersRes.ok) {
        const json = await ordersRes.json();
        const rows = Array.isArray(json?.orders) ? json.orders : [];
        setOrders(rows as OrderItem[]);
      } else {
        setOrders([]);
      }

      // 2. Fetch recent notifications (best-effort)
      const { data: notifData } = await supabase
        .from('notifications')
        .select('id, message, type, read, created_at')
        .eq('user_id', user.id)
        .order('created_at', { ascending: false })
        .limit(4);

      if (notifData) {
        setNotifications(notifData as NotificationItem[]);
        setUnreadCount(notifData.filter((n) => !n.read).length);
      }

      // 3. Wishlist count
      setWishlistCount(Array.isArray(user.wishlist) ? user.wishlist.length : 0);
    } catch (err) {
      console.error('[buyer-dashboard] Failed to load account overview:', err);
    } finally {
      setLoading(false);
    }
  }, [user]);

  useEffect(() => {
    if (!authLoading && !user) {
      router.replace('/login?redirect=/buyer/dashboard');
      return;
    }
    if (user?.id) {
      loadDashboard();
    }
  }, [user, authLoading, router, loadDashboard]);

  if (authLoading || (!user && loading)) {
    return (
      <div className="min-h-[60vh] flex items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-[#FF6200]" />
      </div>
    );
  }

  const activeOrders = orders.filter((o) => ACTIVE_STATUSES.has((o.status || '').toLowerCase()));
  const completedCount = orders.filter(
    (o) => (o.status || '').toLowerCase() === 'completed' || o.harepay_escrow_state === 'RELEASED'
  ).length;
  const recentOrders = orders.slice(0, 5);
  const displayName = user?.displayName?.split(' ')[0] || 'there';

  const quickLinks = [
    { label: 'My Orders', desc: 'Track & manage purchases', href: '/orders', icon: Package },
    { label: 'Wishlist', desc: 'Saved items', href: '/wishlist', icon: Heart },
    { label: 'Cart', desc: 'Ready to checkout', href: '/cart', icon: ShoppingCart },
    { label: 'Messages', desc: 'Chat with sellers', href: '/chats', icon: MessageSquare },
    { label: 'Notifications', desc: 'Order & account alerts', href: '/notifications', icon: Bell },
    { label: 'My Profile', desc: 'Account & settings', href: '/settings', icon: User },
    { label: 'Disputes & Help', desc: 'Order support', href: '/support', icon: ShieldAlert },
    { label: 'Marketplace', desc: 'Browse & shop', href: '/marketplace', icon: Store },
  ];

  return (
    <div className="max-w-6xl mx-auto px-4 sm:px-6 py-6 sm:py-8 space-y-8 pb-16">
      {/* Header — Personal Account Control Centre */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 border-b border-neutral-200 dark:border-[#262626] pb-6">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wider text-[#FF6200]">
            My Dashboard
          </p>
          <h1 className="text-2xl sm:text-3xl font-black tracking-tight text-neutral-900 dark:text-white mt-1">
            Welcome back, {displayName}
          </h1>
          <p className="text-sm text-neutral-500 dark:text-neutral-400 mt-1">
            Manage your orders, payments, saved items, and account settings.
          </p>
        </div>

        <Link
          href="/marketplace"
          className="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl bg-[#FF6200] hover:bg-[#E55800] text-white text-sm font-bold transition-colors shrink-0"
        >
          <Store className="h-4 w-4" />
          Shop Marketplace
        </Link>
      </div>

      {/* Overview Stats */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
        <Link
          href="/orders"
          className="rounded-2xl border border-neutral-200 dark:border-[#262626] bg-white dark:bg-[#141414] p-4 sm:p-5 hover:border-[#FF6200]/50 transition-colors"
        >
          <p className="text-xs font-medium text-neutral-500 dark:text-neutral-400">Active Orders</p>
          <p className="text-2xl sm:text-3xl font-black text-neutral-900 dark:text-white mt-1">
            {loading ? '—' : activeOrders.length}
          </p>
        </Link>

        <Link
          href="/orders"
          className="rounded-2xl border border-neutral-200 dark:border-[#262626] bg-white dark:bg-[#141414] p-4 sm:p-5 hover:border-[#FF6200]/50 transition-colors"
        >
          <p className="text-xs font-medium text-neutral-500 dark:text-neutral-400">Completed</p>
          <p className="text-2xl sm:text-3xl font-black text-neutral-900 dark:text-white mt-1">
            {loading ? '—' : completedCount}
          </p>
        </Link>

        <Link
          href="/wishlist"
          className="rounded-2xl border border-neutral-200 dark:border-[#262626] bg-white dark:bg-[#141414] p-4 sm:p-5 hover:border-[#FF6200]/50 transition-colors"
        >
          <p className="text-xs font-medium text-neutral-500 dark:text-neutral-400">Wishlist</p>
          <p className="text-2xl sm:text-3xl font-black text-neutral-900 dark:text-white mt-1">
            {loading ? '—' : wishlistCount}
          </p>
        </Link>

        <Link
          href="/notifications"
          className="rounded-2xl border border-neutral-200 dark:border-[#262626] bg-white dark:bg-[#141414] p-4 sm:p-5 hover:border-[#FF6200]/50 transition-colors"
        >
          <p className="text-xs font-medium text-neutral-500 dark:text-neutral-400">Unread Alerts</p>
          <p className="text-2xl sm:text-3xl font-black text-neutral-900 dark:text-white mt-1">
            {loading ? '—' : unreadCount}
          </p>
        </Link>
      </div>

      {/* Main Content Split: Orders + Account/Notifications */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Recent & Active Orders */}
        <section className="lg:col-span-2 rounded-2xl border border-neutral-200 dark:border-[#262626] bg-white dark:bg-[#141414] overflow-hidden">
          <div className="flex items-center justify-between px-5 py-4 border-b border-neutral-200 dark:border-[#262626]">
            <div>
              <h2 className="text-base font-bold text-neutral-900 dark:text-white">
                Recent Orders
              </h2>
              <p className="text-xs text-neutral-500 dark:text-neutral-400">
                Track delivery, payment, and refund status
              </p>
            </div>
            <Link
              href="/orders"
              className="text-xs font-bold text-[#FF6200] hover:underline flex items-center gap-1"
            >
              View All <ArrowRight className="h-3.5 w-3.5" />
            </Link>
          </div>

          {loading ? (
            <div className="p-10 flex items-center justify-center">
              <Loader2 className="h-5 w-5 animate-spin text-neutral-400" />
            </div>
          ) : recentOrders.length === 0 ? (
            <div className="p-10 text-center space-y-3">
              <Package className="h-9 w-9 mx-auto text-neutral-300 dark:text-neutral-600" />
              <p className="text-sm font-semibold text-neutral-700 dark:text-neutral-300">
                No orders yet
              </p>
              <p className="text-xs text-neutral-500 dark:text-neutral-400 max-w-xs mx-auto">
                Your active purchases, delivery tracking, and order history will appear here once you shop.
              </p>
              <Link
                href="/marketplace"
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#FF6200] text-white text-xs font-bold hover:bg-[#E55800] transition-colors"
              >
                Browse Marketplace <ArrowRight className="h-3.5 w-3.5" />
              </Link>
            </div>
          ) : (
            <div className="divide-y divide-neutral-200 dark:divide-[#262626]">
              {recentOrders.map((order) => {
                const badge = formatOrderStatus(order.status, order.harepay_escrow_state);
                const BadgeIcon = badge.icon;
                const sellerLabel =
                  order.seller?.business_name || order.seller?.display_name || 'Seller';
                return (
                  <div
                    key={order.id}
                    className="p-4 sm:px-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 hover:bg-neutral-50 dark:hover:bg-[#1a1a1a] transition-colors"
                  >
                    <div className="min-w-0">
                      <Link
                        href={`/orders/${order.id}`}
                        className="text-sm font-bold text-neutral-900 dark:text-white hover:text-[#FF6200] truncate block"
                      >
                        {order.listing?.title || `Order #${order.id.slice(0, 8)}`}
                      </Link>
                      <p className="text-xs text-neutral-500 dark:text-neutral-400 mt-0.5">
                        {sellerLabel} • {new Date(order.created_at).toLocaleDateString()}
                      </p>
                    </div>

                    <div className="flex items-center justify-between sm:justify-end gap-3 shrink-0">
                      <span className="text-sm font-black text-neutral-900 dark:text-white">
                        ₦{Number(order.amount || 0).toLocaleString()}
                      </span>
                      <span
                        className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-bold border ${badge.className}`}
                      >
                        <BadgeIcon className="h-3 w-3" />
                        {badge.label}
                      </span>
                      <Link
                        href={`/orders/${order.id}`}
                        className="text-xs font-semibold text-neutral-500 hover:text-[#FF6200] dark:text-neutral-400"
                      >
                        Details
                      </Link>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Notifications & Support */}
        <section className="rounded-2xl border border-neutral-200 dark:border-[#262626] bg-white dark:bg-[#141414] overflow-hidden flex flex-col">
          <div className="flex items-center justify-between px-5 py-4 border-b border-neutral-200 dark:border-[#262626]">
            <h2 className="text-base font-bold text-neutral-900 dark:text-white">
              Notifications
            </h2>
            <Link
              href="/notifications"
              className="text-xs font-bold text-[#FF6200] hover:underline"
            >
              View All
            </Link>
          </div>

          <div className="flex-1">
            {loading ? (
              <div className="p-8 flex items-center justify-center">
                <Loader2 className="h-5 w-5 animate-spin text-neutral-400" />
              </div>
            ) : notifications.length === 0 ? (
              <div className="p-8 text-center">
                <Bell className="h-8 w-8 mx-auto text-neutral-300 dark:text-neutral-600 mb-2" />
                <p className="text-xs text-neutral-500 dark:text-neutral-400">
                  You&apos;re all caught up.
                </p>
              </div>
            ) : (
              <ul className="divide-y divide-neutral-200 dark:divide-[#262626]">
                {notifications.map((n) => (
                  <li key={n.id} className="px-5 py-3.5 text-xs space-y-1">
                    <p
                      className={
                        n.read
                          ? 'text-neutral-600 dark:text-neutral-400'
                          : 'text-neutral-900 dark:text-white font-semibold'
                      }
                    >
                      {n.message}
                    </p>
                    <p className="text-[11px] text-neutral-400">
                      {new Date(n.created_at).toLocaleDateString()}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="p-4 border-t border-neutral-200 dark:border-[#262626] bg-neutral-50 dark:bg-[#0f0f0f]">
            <Link
              href="/support"
              className="w-full inline-flex items-center justify-center gap-2 text-xs font-bold text-neutral-700 dark:text-neutral-300 hover:text-[#FF6200] transition-colors"
            >
              <ShieldAlert className="h-4 w-4" />
              Need help with an order or dispute?
            </Link>
          </div>
        </section>
      </div>

      {/* Quick Account Links */}
      <section className="space-y-3">
        <h2 className="text-sm font-bold uppercase tracking-wider text-neutral-500 dark:text-neutral-400">
          Account Shortcuts
        </h2>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          {quickLinks.map((item) => {
            const Icon = item.icon;
            return (
              <Link
                key={item.href + item.label}
                href={item.href}
                className="rounded-2xl border border-neutral-200 dark:border-[#262626] bg-white dark:bg-[#141414] p-4 hover:border-[#FF6200]/50 transition-colors flex flex-col gap-2"
              >
                <div className="w-9 h-9 rounded-xl bg-neutral-100 dark:bg-[#1f1f1f] flex items-center justify-center text-[#FF6200]">
                  <Icon className="h-4 w-4" />
                </div>
                <div>
                  <p className="text-sm font-bold text-neutral-900 dark:text-white">
                    {item.label}
                  </p>
                  <p className="text-xs text-neutral-500 dark:text-neutral-400">
                    {item.desc}
                  </p>
                </div>
              </Link>
            );
          })}
        </div>
      </section>
    </div>
  );
}
