/**
 * Client-side loader for HarePay's official popup checkout overlay:
 * https://harepay.click/checkout.js
 *
 * Falls back to full-page redirect if the script fails to load.
 */

export interface HarePayPopupSuccessEvent {
  checkout_id?: string;
  payment_id?: string;
  [key: string]: unknown;
}

export interface OpenHarePayPopupOptions {
  sessionUrl: string;
  onSuccess?: (event: HarePayPopupSuccessEvent) => void;
  onClose?: () => void;
  autoClose?: boolean;
}

declare global {
  interface Window {
    HarePay?: {
      checkout: (options: OpenHarePayPopupOptions) => { close?: () => void } | void;
    };
  }
}

const HAREPAY_CHECKOUT_JS = 'https://harepay.click/checkout.js';
let scriptPromise: Promise<void> | null = null;

function loadHarePayScript(): Promise<void> {
  if (typeof window === 'undefined') {
    return Promise.reject(new Error('Window is not available'));
  }
  if (window.HarePay?.checkout) {
    return Promise.resolve();
  }
  if (scriptPromise) {
    return scriptPromise;
  }

  scriptPromise = new Promise<void>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(
      `script[src="${HAREPAY_CHECKOUT_JS}"]`
    );
    if (existing) {
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener('error', () => reject(new Error('Failed to load HarePay script')), {
        once: true,
      });
      return;
    }

    const script = document.createElement('script');
    script.src = HAREPAY_CHECKOUT_JS;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => {
      scriptPromise = null;
      reject(new Error('Failed to load HarePay checkout.js'));
    };
    document.head.appendChild(script);
  });

  return scriptPromise;
}

export async function openHarePayPopup(options: OpenHarePayPopupOptions): Promise<void> {
  try {
    await loadHarePayScript();
    if (window.HarePay?.checkout) {
      window.HarePay.checkout(options);
      return;
    }
  } catch (err) {
    console.warn('[harepay-popup] Falling back to redirect:', err);
  }

  // Fallback to hosted page redirect if popup script is unavailable
  window.location.href = options.sessionUrl;
}
