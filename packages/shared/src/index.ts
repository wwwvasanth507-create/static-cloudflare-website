export type LanguageCode = 'en' | 'ta';
export type ShardDomain = 'control' | 'customers' | 'catalog' | 'orders' | 'inventory' | 'analytics';
export type UserRole =
  | 'customer'
  | 'seller'
  | 'verifier'
  | 'payment_verifier'
  | 'sub_admin'
  | 'admin'
  | 'super_admin';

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

export interface StoreCommissionState {
  total_sales_paise: number;
  sales_at_last_commission_paise: number;
  commission_percentage: number;
  commission_carryover_paise: number;
}

/**
 * VKShop exact commission_due formula (paise integer safe):
 * Total commission owed = locked-in carryover (at prior rates) + new sales * current_rate / 100
 */
export function calculateCommissionDuePaise(store: StoreCommissionState): number {
  const newSales = Math.max(0, (store.total_sales_paise || 0) - (store.sales_at_last_commission_paise || 0));
  const rate = Number(store.commission_percentage ?? 10);
  const variableDue = Math.round(newSales * (rate / 100));
  return Math.max(0, (store.commission_carryover_paise || 0) + variableDue);
}

/**
 * VKShop exact lock_in_commission_rate_change:
 * Freezes accrued unpaid sales at old rate into commission_carryover_paise before updating rate.
 */
export function lockInCommissionRateChange(
  store: StoreCommissionState,
  newPercentage: number
): StoreCommissionState {
  const newSales = Math.max(0, (store.total_sales_paise || 0) - (store.sales_at_last_commission_paise || 0));
  const oldRate = Number(store.commission_percentage ?? 10);
  const accruedAtOldRate = Math.round(newSales * (oldRate / 100));
  return {
    total_sales_paise: store.total_sales_paise || 0,
    sales_at_last_commission_paise: store.total_sales_paise || 0,
    commission_percentage: newPercentage,
    commission_carryover_paise: (store.commission_carryover_paise || 0) + accruedAtOldRate,
  };
}

export interface ProductRegionConstraint {
  available_countries?: string[];
  available_states?: string[];
  available_districts?: string[];
  available_pincodes?: string[];
}

export interface AddressAvailabilityCandidate {
  country?: string | null;
  state?: string | null;
  district?: string | null;
  city?: string | null;
  village_city?: string | null;
  taluk_name?: string | null;
  post_name?: string | null;
  postal_code?: string | null;
  postalCode?: string | null;
}

function normRegion(s: string | null | undefined): string {
  return (s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function tokenSet(s: string | null | undefined): Set<string> {
  return new Set(normRegion(s).match(/[a-z0-9]+/g) ?? []);
}

function isPincodeEntry(entry: string): boolean {
  const e = entry.trim();
  return /^\d{4,10}\s*-\s*\d{4,10}$/.test(e) || /^\d{4,10}$/.test(e);
}

function pincodeMatches(entry: string, postalCode: string | null | undefined): boolean {
  const digits = (postalCode ?? '').replace(/\D/g, '');
  if (!digits) return false;
  const e = entry.trim();
  if (e.includes('-')) {
    const [loRaw, hiRaw] = e.split('-', 2);
    const lo = (loRaw ?? '').replace(/\D/g, '');
    const hi = (hiRaw ?? '').replace(/\D/g, '');
    if (!lo || !hi) return false;
    const dNum = Number(digits);
    return Number(lo) <= dNum && dNum <= Number(hi);
  }
  const entryDigits = e.replace(/\D/g, '');
  return Boolean(entryDigits) && entryDigits === digits;
}

function phraseBoundaryMatch(a: string, b: string): boolean {
  if (a.length < 3 || b.length < 3) return false;
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  const escaped = shorter.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`);
  return re.test(longer);
}

function regionEntryMatches(entry: string, fieldValue: string | null | undefined): boolean {
  const e = normRegion(entry);
  const f = normRegion(fieldValue);
  if (!e || !f) return false;
  if (e === f) return true;
  if (phraseBoundaryMatch(e, f)) return true;
  const et = tokenSet(entry);
  const ft = tokenSet(fieldValue);
  if (et.size > 0 && ft.size > 0) {
    const [shorter, longer] = et.size <= ft.size ? [et, ft] : [ft, et];
    for (const tok of shorter) {
      if (!longer.has(tok)) return false;
    }
    return true;
  }
  return false;
}

/**
 * VKShop exact region & pincode availability matching:
 * Ships everywhere if no country/state/district/pincode lists are set.
 * Supports exact match, phrase word-boundary containment (Salem != Salemvakkam),
 * token subset match, and single or range pincodes (e.g. "600001-600120").
 */
export function isProductAvailableInAddress(
  regions: ProductRegionConstraint,
  address: AddressAvailabilityCandidate
): boolean {
  const countries = (regions.available_countries ?? []).filter((x) => x.trim().length > 0);
  const states = (regions.available_states ?? []).filter((x) => x.trim().length > 0);
  const districts = [
    ...(regions.available_districts ?? []),
    ...(regions.available_pincodes ?? []),
  ].filter((x) => x.trim().length > 0);

  if (countries.length === 0 && states.length === 0 && districts.length === 0) {
    return true;
  }

  const addrCountries = [address.country || 'India'].filter(Boolean);
  const addrStates = [address.state].filter(Boolean);
  const addrDistricts = [
    address.district,
    address.city,
    address.village_city,
    address.taluk_name,
    address.post_name,
  ].filter(Boolean);
  const postalCode = address.postal_code ?? address.postalCode ?? null;

  const levelMatches = (list: string[], candidates: Array<string | null | undefined>, pin: string | null) => {
    for (const entry of list) {
      if (isPincodeEntry(entry)) {
        if (pin && pincodeMatches(entry, pin)) return true;
        continue;
      }
      for (const c of candidates) {
        if (regionEntryMatches(entry, c)) return true;
      }
    }
    return false;
  };

  if (countries.length > 0 && levelMatches(countries, addrCountries, null)) return true;
  if (states.length > 0 && levelMatches(states, addrStates, null)) return true;
  if (districts.length > 0 && levelMatches(districts, addrDistricts, postalCode)) return true;
  return false;
}

export function formatInternationalPhone(rawPhone: string): string {
  const digits = (rawPhone || '').replace(/\D/g, '');
  if (digits.length === 10) return `91${digits}`;
  if (digits.startsWith('0') && digits.length === 11) return `91${digits.slice(1)}`;
  return digits;
}

export function buildWhatsAppDeepLink(rawPhone: string, messageText: string): string {
  const phone = formatInternationalPhone(rawPhone);
  return `https://wa.me/${phone}?text=${encodeURIComponent(messageText)}`;
}

export function resolveCategoryImageUrl(category: { slug?: string; image_url?: string | null }): string {
  const custom = typeof category.image_url === 'string' ? category.image_url.trim() : '';
  if (custom) return custom;
  const slug = typeof category.slug === 'string' ? category.slug.trim() : '';
  return slug ? `/categories/${slug}.svg` : '/vkshop-logo.jpg';
}

export function resolveStoreLogoUrl(logoKey: unknown, resolveStorage?: (path: string) => string): string {
  const key = typeof logoKey === 'string' ? logoKey.trim() : '';
  if (!key) return '/vkshop-logo.jpg';
  if (key.startsWith('http://') || key.startsWith('https://') || key.startsWith('/')) return key;
  const path = `/api/v1/storage/objects/${key}`;
  return resolveStorage ? resolveStorage(path) : path;
}

export * from './free-tier.ts';
export * from './cluster.ts';
