export type LanguageCode = 'en' | 'ta';
export type ShardDomain = 'control' | 'customers' | 'catalog' | 'orders' | 'inventory' | 'analytics';
export type UserRole = 'customer' | 'payment_verifier' | 'admin' | 'super_admin';

export interface ApiEnvelope<T = unknown> {
  ok: boolean;
  data?: T;
  error?: {
    code: string;
    message: string;
    details?: unknown;
  };
  meta?: {
    requestId: string;
    timestamp: string;
    currency: 'INR';
    timezone: 'Asia/Kolkata';
  };
}

export class AppError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(message: string, status = 400, code = 'BAD_REQUEST', details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function okEnvelope<T>(data: T, requestId: string = crypto.randomUUID()): ApiEnvelope<T> {
  return {
    ok: true,
    data,
    meta: {
      requestId,
      timestamp: new Date().toISOString(),
      currency: 'INR',
      timezone: 'Asia/Kolkata',
    },
  };
}

export function errEnvelope(
  code: string,
  message: string,
  details?: unknown,
  requestId: string = crypto.randomUUID()
): ApiEnvelope<never> {
  return {
    ok: false,
    error: { code, message, ...(details !== undefined ? { details } : {}) },
    meta: {
      requestId,
      timestamp: new Date().toISOString(),
      currency: 'INR',
      timezone: 'Asia/Kolkata',
    },
  };
}

/** Integer-only INR paise formatting (never uses float arithmetic on money) */
export function formatINR(paise: number): string {
  const safe = Math.round(Number.isFinite(paise) ? paise : 0);
  const rupees = safe / 100;
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    minimumFractionDigits: safe % 100 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(rupees);
}

export function paiseToDecimalString(paise: number): string {
  const safe = Math.round(paise);
  const whole = Math.floor(safe / 100);
  const rem = Math.abs(safe % 100);
  return `${whole}.${String(rem).padStart(2, '0')}`;
}

export function formatIST(isoUtc: string): string {
  try {
    return new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(isoUtc));
  } catch {
    return isoUtc;
  }
}

export interface PricedLineInput {
  unitPricePaise: number;
  gstBps: number;
  quantity: number;
}

export interface CouponRule {
  code: string;
  discountType: 'percent' | 'flat';
  discountValue: number;
  minOrderPaise: number;
  maxDiscountPaise: number;
}

export interface OrderPricingResult {
  subtotalPaise: number;
  discountPaise: number;
  taxPaise: number;
  shippingPaise: number;
  totalPaise: number;
}

/** Deterministic integer-paise order pricing (no floating-point rounding drift) */
export function calculateOrderPricing(params: {
  lines: PricedLineInput[];
  coupon?: CouponRule | null;
  freeShippingThresholdPaise?: number;
  standardShippingPaise?: number;
}): OrderPricingResult {
  let subtotalPaise = 0;
  let rawTaxPaise = 0;

  for (const line of params.lines) {
    const qty = Math.max(1, Math.floor(line.quantity));
    const lineTotal = Math.round(line.unitPricePaise) * qty;
    subtotalPaise += lineTotal;
    // Price is GST-inclusive or additive? Here GST is computed cleanly from line basis points
    rawTaxPaise += Math.round((lineTotal * line.gstBps) / (10000 + line.gstBps));
  }

  let discountPaise = 0;
  if (params.coupon && subtotalPaise >= params.coupon.minOrderPaise) {
    if (params.coupon.discountType === 'percent') {
      discountPaise = Math.round((subtotalPaise * params.coupon.discountValue) / 100);
      if (params.coupon.maxDiscountPaise > 0) {
        discountPaise = Math.min(discountPaise, params.coupon.maxDiscountPaise);
      }
    } else {
      discountPaise = Math.min(subtotalPaise, params.coupon.discountValue);
    }
  }

  const afterDiscount = Math.max(0, subtotalPaise - discountPaise);
  const threshold = params.freeShippingThresholdPaise ?? 99900;
  const standardFee = params.standardShippingPaise ?? 4900;
  const shippingPaise = afterDiscount === 0 || afterDiscount >= threshold ? 0 : standardFee;
  const totalPaise = Math.max(100, afterDiscount + shippingPaise);

  return {
    subtotalPaise,
    discountPaise,
    taxPaise: rawTaxPaise,
    shippingPaise,
    totalPaise,
  };
}

export const I18N_DICTIONARY: Record<LanguageCode, Record<string, string>> = {
  en: {
    brand: 'VKSHOP',
    tagline: 'India’s Multi-Cloud Cloudflare Marketplace',
    searchPlaceholder: 'Search electronics, handlooms, groceries, books...',
    featured: 'Featured Products',
    trending: 'Trending Now',
    categories: 'Shop by Category',
    addToCart: 'Add to Cart',
    buyNow: 'Buy Now',
    cart: 'Cart',
    checkout: 'Proceed to Checkout',
    orders: 'My Orders',
    wishlist: 'Wishlist',
    login: 'Sign In',
    register: 'Create Account',
    inStock: 'In Stock',
    outOfStock: 'Out of Stock',
    freeShippingNote: 'Free delivery across India on orders ₹999+',
    payRazorpay: 'Pay via Razorpay',
    payCashfree: 'Pay via Cashfree',
    payDirectUpi: 'Pay via Direct UPI QR',
  },
  ta: {
    brand: 'விகேஷாப் (VKSHOP)',
    tagline: 'இந்தியாவின் கிளவுட்ஃப்ளேர் ஆன்லைன் அங்காடி',
    searchPlaceholder: 'மின்னணு சாதனங்கள், ஆடைகள், மளிகை, புத்தகங்கள் தேடுங்கள்...',
    featured: 'சிறப்புப் பொருட்கள்',
    trending: 'பிரபலமானவை',
    categories: 'வகைகள் வாரியாக வாங்க',
    addToCart: 'கூடையில் சேர்க்க',
    buyNow: 'இப்போதே வாங்க',
    cart: 'கூடை',
    checkout: 'வாங்கத் தொடரவும்',
    orders: 'என் ஆர்டர்கள்',
    wishlist: 'விருப்பப் பட்டியல்',
    login: 'உள்நுழைய',
    register: 'கணக்கு தொடங்க',
    inStock: 'கையிருப்பில் உள்ளது',
    outOfStock: 'கையிருப்பில் இல்லை',
    freeShippingNote: '₹999க்கு மேல் இந்தியா முழுவதும் இலவச டெலிவரி',
    payRazorpay: 'Razorpay மூலம் செலுத்தவும்',
    payCashfree: 'Cashfree மூலம் செலுத்தவும்',
    payDirectUpi: 'நேரடி UPI QR மூலம் செலுத்தவும்',
  },
};

export * from './free-tier.ts';
