import React, { useEffect, useState } from 'react';
import {
  formatINR,
  formatIST,
  calculateOrderPricing,
  resolveCategoryImageUrl,
  resolveStoreLogoUrl,
} from '@vkshop/shared';
import {
  AiAssistantWidget,
  ErrorPanel,
  ForcePasswordChangePage,
  GlobalLoadingIndicator,
  LoadingPanel,
  StatusBadge,
  UnifiedAuthPage,
  VkLogo,
  beginGlobalLoading,
  clearSessionToken,
  getCachedSessionUser,
  getSessionToken,
  isNativeAndroidApp,
  resolveApiUrl,
  resolveWsUrl,
  saveCachedSessionUser,
  useI18n,
  useTheme,
  vkApiFetch,
  vkRawFetch,
} from '@vkshop/ui';
import { SellerPortal } from './SellerPortal.tsx';

type Page =
  | 'home'
  | 'shop'
  | 'product'
  | 'cart'
  | 'checkout'
  | 'upi'
  | 'orders'
  | 'order_detail'
  | 'wishlist'
  | 'profile'
  | 'stores'
  | 'store'
  | 'seller'
  | 'auth'
  | 'policy';

type CustomerTab = 'orders' | 'wallet' | 'rewards' | 'addresses' | 'wishlist' | 'support';

interface ProductItem {
  id: string;
  sku: string;
  slug: string;
  title_en: string;
  title_ta: string;
  brand: string;
  seller_id?: string;
  seller_name?: string;
  seller_logo_key?: string | null;
  category_name_en: string;
  category_name_ta: string;
  description_en: string;
  description_ta: string;
  price_paise: number;
  mrp_paise: number;
  gst_bps: number;
  warranty?: string;
  delivery_days?: number;
  is_featured: number;
  is_trending: number;
  rating_avg_bps: number;
  review_count: number;
  availableStock: number;
  media?: Array<{ id: string; storage_object_id?: string; media_type: string; mime_type: string }>;
  variants?: Array<{ id: string; sku: string; variant_name: string; price_paise: number; mrp_paise: number }>;
  attributes?: Array<{ attr_key: string; attr_value: string }>;
  reviews?: Array<{ id: string; customer_name: string; rating: number; title: string; comment: string; is_verified_purchase: number; created_at: string }>;
  questions?: Array<{ id: string; customer_name: string; question: string; answer: string | null; answered_by: string | null; created_at: string }>;
}

interface CartLine {
  product: ProductItem;
  variantId: string | null;
  quantity: number;
}

const POLICY_COPY: Record<string, { title: string; body: string }> = {
  about: {
    title: 'About VKSHOP',
    body: 'VKSHOP is India’s trusted multi-seller online marketplace connecting verified local businesses directly with shoppers across India.',
  },
  contact: {
    title: 'Help & Customer Care',
    body: 'Customer Support (IST 9:00 AM – 8:00 PM): support@vkshop.in | Chennai, Tamil Nadu, India.',
  },
  privacy: {
    title: 'Privacy Policy',
    body: 'VKSHOP protects customer and seller personal details securely with encrypted sessions and strict access controls.',
  },
  terms: {
    title: 'Terms & Conditions',
    body: 'All prices are displayed in INR (₹) inclusive of applicable GST. Orders advance cleanly after authoritative payment verification.',
  },
  shipping: {
    title: 'Shipping Rates & Delivery Policies',
    body: 'Free pan-India delivery on orders ₹999 and above; ₹49 standard shipping below ₹999. Supports Indian CID pincode & district availability checks.',
  },
  refund: {
    title: 'Returns & Replacements',
    body: 'Easy return requests from your Customer Dashboard. Approved refunds credit your VKSHOP Wallet or original Razorpay/Cashfree payment source.',
  },
};

const apiFetch = vkApiFetch;
const BOOTSTRAP_CACHE_KEY = 'vkshop_storefront_snapshot_v1';

interface CachedBootstrapSnapshot {
  categories?: Array<{ id: string; slug: string; name_en: string; name_ta: string; icon?: string; image_url?: string }>;
  brands?: Array<{ id: string; name: string; slug: string }>;
  banners?: Array<{ id: string; title: string; subtitle: string; badge_text: string; link_url: string }>;
  stores?: Array<Record<string, unknown>>;
  products?: ProductItem[];
  platformFeatures?: Record<string, unknown>;
  rewardSettings?: {
    enableRewards?: boolean;
    pointsPer100Inr?: number;
    pointValuePaise?: number;
    maxRedeemPercent?: number;
    minOrderForRewardsPaise?: number;
  };
  paymentMethods?: Array<{ provider: string; enabled: boolean; mode: string; config: Record<string, unknown> }>;
  _cachedAt?: number;
}

function readCachedBootstrap(): CachedBootstrapSnapshot | null {
  try {
    const raw = localStorage.getItem(BOOTSTRAP_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CachedBootstrapSnapshot;
    return Array.isArray(parsed.products) && parsed.products.length > 0 ? parsed : null;
  } catch {
    return null;
  }
}

export function App() {
  const initialSnap = React.useMemo(() => readCachedBootstrap(), []);
  const { lang, setLang, t } = useI18n();
  const { theme, toggleTheme } = useTheme();
  const [page, setPageState] = useState<Page>(() => {
    const params = new URLSearchParams(window.location.search);
    const view = params.get('view');
    if (params.get('store')) return 'store';
    if (params.get('product')) return 'product';
    if (view === 'seller') return 'seller';
    if (view === 'shop') return 'shop';
    if (view === 'stores') return 'stores';
    if (view === 'cart') return 'cart';
    if (view === 'checkout') return 'checkout';
    if (view === 'profile' || view === 'orders' || view === 'wishlist') return 'profile';
    if (view === 'auth' || view === 'login') return 'auth';
    if (view === 'policy') return 'policy';
    return 'home';
  });
  const [showAllCategories, setShowAllCategories] = useState(false);
  const [custTab, setCustTab] = useState<CustomerTab>('orders');
  const [policyKey, setPolicyKey] = useState<string>(() => new URLSearchParams(window.location.search).get('policy') || 'about');
  const [user, setUser] = useState<{
    sub: string;
    name: string;
    email: string;
    role: string;
    storeId?: string | null;
    mustChangePassword?: boolean;
  } | null>(() => {
    const hasToken = Boolean(getSessionToken());
    const cached = hasToken ? getCachedSessionUser() : null;
    if (cached) {
      return {
        sub: cached.sub || cached.id || '',
        name: cached.name,
        email: cached.email,
        role: cached.role,
        storeId: cached.storeId ?? null,
        mustChangePassword: cached.mustChangePassword,
      };
    }
    return null;
  });
  const [superAdminExists, setSuperAdminExists] = useState(true);
  const [platformFeatures, setPlatformFeatures] = useState<Record<string, unknown>>(
    () => initialSnap?.platformFeatures ?? { enableReturns: true }
  );
  const [categories, setCategories] = useState<Array<{ id: string; slug: string; name_en: string; name_ta: string; icon?: string; image_url?: string }>>(
    () => initialSnap?.categories ?? []
  );
  const [brands, setBrands] = useState<Array<{ id: string; name: string; slug: string }>>(() => initialSnap?.brands ?? []);
  const [banners, setBanners] = useState<Array<{ id: string; title: string; subtitle: string; badge_text: string; link_url: string }>>(
    () => initialSnap?.banners ?? []
  );
  const [bannerIdx, setBannerIdx] = useState(0);
  const [products, setProducts] = useState<ProductItem[]>(() => initialSnap?.products ?? []);
  const [stores, setStores] = useState<Array<Record<string, unknown>>>(() => initialSnap?.stores ?? []);
  const [selectedStoreId, setSelectedStoreId] = useState<string | null>(() => new URLSearchParams(window.location.search).get('store'));
  const [selectedStore, setSelectedStore] = useState<Record<string, unknown> | null>(null);
  const [storeProducts, setStoreProducts] = useState<ProductItem[]>([]);
  const [storeCatFilter, setStoreCatFilter] = useState('all');
  const [storeSortBy, setStoreSortBy] = useState('featured');
  const [storeLoading, setStoreLoading] = useState(false);
  const [selectedCat, setSelectedCat] = useState(() => new URLSearchParams(window.location.search).get('cat') || 'all');

  const buildUrlForState = (nextPage: Page, opts?: { cat?: string; storeId?: string | null; prodSlug?: string | null; policy?: string }) => {
    if (nextPage === 'home') return '/';
    if (nextPage === 'store' && opts?.storeId) return `/?store=${encodeURIComponent(opts.storeId)}`;
    if (nextPage === 'product' && opts?.prodSlug) return `/?product=${encodeURIComponent(opts.prodSlug)}`;
    if (nextPage === 'shop') {
      const cat = opts?.cat ?? selectedCat;
      return cat && cat !== 'all' ? `/?view=shop&cat=${encodeURIComponent(cat)}` : '/?view=shop';
    }
    if (nextPage === 'policy') {
      return `/?view=policy&policy=${encodeURIComponent(opts?.policy ?? policyKey)}`;
    }
    return `/?view=${encodeURIComponent(nextPage)}`;
  };

  const setPage = (
    nextPage: Page,
    push = true,
    opts?: { cat?: string; storeId?: string | null; prodSlug?: string | null; policy?: string; tab?: CustomerTab }
  ) => {
    setPageState(nextPage);
    if (!push) return;
    try {
      const url = buildUrlForState(nextPage, opts);
      window.history.pushState(
        {
          vkPage: nextPage,
          vkCat: opts?.cat ?? selectedCat,
          vkStoreId: opts?.storeId ?? selectedStoreId,
          vkProdSlug: opts?.prodSlug ?? selectedProduct?.slug ?? null,
          vkPolicy: opts?.policy ?? policyKey,
          vkCustTab: opts?.tab ?? custTab,
        },
        '',
        url
      );
    } catch {
      // ignore
    }
  };
  const [searchQ, setSearchQ] = useState('');
  const [suggestions, setSuggestions] = useState<Array<{ id: string; slug: string; title: string; pricePaise: number }>>([]);
  const [sortBy, setSortBy] = useState('featured');
  const [selectedProduct, setSelectedProduct] = useState<ProductItem | null>(null);
  const [selectedVariantId, setSelectedVariantId] = useState<string | null>(null);
  const [pincodeInput, setPincodeInput] = useState('600001');
  const [pincodeResult, setPincodeResult] = useState<{ available: boolean; message: string } | null>(null);
  const [questionText, setQuestionText] = useState('');
  const [reviewRating, setReviewRating] = useState(5);
  const [reviewTitle, setReviewTitle] = useState('');
  const [reviewComment, setReviewComment] = useState('');
  const [selectedOrderDetail, setSelectedOrderDetail] = useState<{
    order: Record<string, unknown>;
    items: Array<Record<string, unknown>>;
    history: Array<Record<string, unknown>>;
    verification?: Record<string, unknown> | null;
    returnRequests?: Array<Record<string, unknown>>;
  } | null>(null);
  const [orderDetailLoading, setOrderDetailLoading] = useState(false);

  const [cart, setCart] = useState<CartLine[]>(() => {
    try {
      const saved = localStorage.getItem('vkshop_cart_guest') || localStorage.getItem('vkshop_cart');
      return saved ? (JSON.parse(saved) as CartLine[]) : [];
    } catch {
      return [];
    }
  });
  const [orders, setOrders] = useState<Array<Record<string, unknown>>>([]);
  const [wishlistIds, setWishlistIds] = useState<string[]>([]);
  const [custDash, setCustDash] = useState<{
    walletBalancePaise: number;
    walletTransactions: Array<Record<string, unknown>>;
    walletTopups?: Array<Record<string, unknown>>;
    rewardPointsBalance: number;
    rewardTransactions: Array<Record<string, unknown>>;
    rewardSettings?: {
      enableRewards?: boolean;
      pointsPer100Inr?: number;
      pointValuePaise?: number;
      maxRedeemPercent?: number;
      minOrderForRewardsPaise?: number;
    };
    addresses: Array<Record<string, unknown>>;
    recentlyViewed: Array<{ product_id: string }>;
    tickets: Array<Record<string, unknown>>;
    complaints: Array<Record<string, unknown>>;
  } | null>(null);
  const [rewardSettings, setRewardSettings] = useState<{
    enableRewards?: boolean;
    pointsPer100Inr?: number;
    pointValuePaise?: number;
    maxRedeemPercent?: number;
    minOrderForRewardsPaise?: number;
  }>({ enableRewards: true, pointsPer100Inr: 10, pointValuePaise: 100, maxRedeemPercent: 100, minOrderForRewardsPaise: 0 });

  const [couponCode, setCouponCode] = useState('');
  const [useWallet, setUseWallet] = useState(false);
  const [useRewardPoints, setUseRewardPoints] = useState(false);
  const [paymentMethod, setPaymentMethod] = useState<'direct_upi' | 'cod' | 'razorpay' | 'cashfree' | 'wallet_points'>('direct_upi');
  const [paymentMethods, setPaymentMethods] = useState<
    Array<{ provider: string; enabled: boolean; mode: string; config: Record<string, unknown> }>
  >([]);
  const [activePaymentId, setActivePaymentId] = useState<string | null>(null);
  const [upiSession, setUpiSession] = useState<{
    qrSvg: string;
    upiUri: string;
    amountFormatted: string;
    upiId: string;
    orderNumber?: string;
    instructions?: string;
    expiresAt: string;
  } | null>(null);
  const [utrInput, setUtrInput] = useState('');
  const [utrNote, setUtrNote] = useState('');
  const [loading, setLoading] = useState(() => !initialSnap);
  const [productLoading, setProductLoading] = useState(false);
  const [pinChecking, setPinChecking] = useState(false);
  const [checkoutBusy, setCheckoutBusy] = useState(false);
  const [utrBusy, setUtrBusy] = useState(false);
  const [custLoading, setCustLoading] = useState(false);
  const [selectedCheckoutAddrId, setSelectedCheckoutAddrId] = useState<string>('new');
  const [saveNewAddressOnCheckout, setSaveNewAddressOnCheckout] = useState(true);
  const [showAddrForm, setShowAddrForm] = useState(false);
  const [editingAddr, setEditingAddr] = useState<Record<string, unknown> | null>(null);
  const [addrBusy, setAddrBusy] = useState(false);
  const [topupRupees, setTopupRupees] = useState('500');
  const [topupBusy, setTopupBusy] = useState(false);
  const [orderCompSubject, setOrderCompSubject] = useState('');
  const [orderCompDesc, setOrderCompDesc] = useState('');
  const [orderCompBusy, setOrderCompBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Auto-advance hero banner carousel every 5s
  useEffect(() => {
    if (banners.length <= 1) return;
    const id = setInterval(() => setBannerIdx((i) => (i + 1) % banners.length), 5000);
    return () => clearInterval(id);
  }, [banners.length]);

  useEffect(() => {
    try {
      if (!user) {
        localStorage.setItem('vkshop_cart_guest', JSON.stringify(cart));
      }
    } catch {
      // ignore
    }
  }, [cart, user]);

  const mapServerCartItems = (items: Array<{ product: ProductItem; variantId: string | null; quantity: number }>): CartLine[] =>
    (items ?? []).map((it) => ({
      product: it.product,
      variantId: it.variantId ?? null,
      quantity: it.quantity,
    }));

  const syncDbCartFromServer = async (mergeGuestItems = false) => {
    try {
      if (mergeGuestItems) {
        const guestRaw = localStorage.getItem('vkshop_cart_guest') || localStorage.getItem('vkshop_cart');
        const guestItems = guestRaw ? (JSON.parse(guestRaw) as CartLine[]) : [];
        if (guestItems.length > 0) {
          const merged = await apiFetch<{ items: Array<{ product: ProductItem; variantId: string | null; quantity: number }> }>(
            '/api/v1/cart/merge',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                items: guestItems.map((g) => ({
                  productId: g.product.id,
                  variantId: g.variantId,
                  quantity: g.quantity,
                })),
              }),
            }
          );
          setCart(mapServerCartItems(merged.items));
          localStorage.removeItem('vkshop_cart_guest');
          localStorage.removeItem('vkshop_cart');
          return;
        }
      }
      const res = await apiFetch<{ items: Array<{ product: ProductItem; variantId: string | null; quantity: number }> }>('/api/v1/cart');
      setCart(mapServerCartItems(res.items));
      localStorage.removeItem('vkshop_cart_guest');
      localStorage.removeItem('vkshop_cart');
    } catch {
      // ignore if guest
    }
  };

  const loadPaymentMethods = async () => {
    try {
      const res = await apiFetch<{
        methods: Array<{ provider: string; enabled: boolean; mode: string; config: Record<string, unknown> }>;
      }>('/api/v1/payments/methods');
      setPaymentMethods(res.methods ?? []);
      const enabled = (res.methods ?? []).filter((m) => m.enabled);
      if (enabled.length > 0 && !enabled.some((m) => m.provider === paymentMethod)) {
        setPaymentMethod(enabled[0].provider as typeof paymentMethod);
      }
    } catch {
      // keep fallback
    }
  };

  const loadBootstrap = async (silent = false, forceRemote = false) => {
    const cachedSnap = readCachedBootstrap();
    const cacheFresh = !forceRemote && cachedSnap?._cachedAt && Date.now() - cachedSnap._cachedAt < 90_000;
    if (!silent && products.length === 0) setLoading(true);
    try {
      const hasSessionHint =
        Boolean(getSessionToken()) ||
        (typeof document !== 'undefined' && document.cookie.includes('vkshop_logged_in=1')) ||
        (typeof localStorage !== 'undefined' && localStorage.getItem('vkshop_logged_in') === '1');

      const authTask = hasSessionHint
        ? apiFetch<{ user: typeof user }>('/api/v1/auth/me')
            .then((meRes) => {
              if (!meRes.user) {
                clearSessionToken();
                setUser(null);
                return;
              }
              setUser(meRes.user);
              saveCachedSessionUser(meRes.user);
              if (meRes.user.mustChangePassword) return;
              if (meRes.user.role === 'customer') {
                void Promise.all([loadCustomerDashboard(), syncDbCartFromServer(true)]);
              } else if (meRes.user.role === 'seller' && page === 'home') {
                setPage('seller');
              }
            })
            .catch(() => {})
        : Promise.resolve();

      if (!cacheFresh || products.length === 0) {
        const snap = await apiFetch<CachedBootstrapSnapshot>('/api/v1/storefront/bootstrap');
        setCategories(snap.categories ?? []);
        setBrands(snap.brands ?? []);
        setBanners(snap.banners ?? []);
        setStores(snap.stores ?? []);
        setProducts(snap.products ?? []);
        if (snap.platformFeatures) setPlatformFeatures(snap.platformFeatures);
        if (snap.rewardSettings) setRewardSettings(snap.rewardSettings);
        if (snap.paymentMethods) {
          setPaymentMethods(snap.paymentMethods);
          const enabled = snap.paymentMethods.filter((m) => m.enabled);
          if (enabled.length > 0 && !enabled.some((m) => m.provider === paymentMethod)) {
            setPaymentMethod(enabled[0].provider as typeof paymentMethod);
          }
        }
        try {
          localStorage.setItem(BOOTSTRAP_CACHE_KEY, JSON.stringify({ ...snap, _cachedAt: Date.now() }));
        } catch {
          // ignore quota errors
        }
      }
      setLoading(false);
      await authTask;
    } catch (e) {
      if (products.length === 0) {
        setError(e instanceof Error ? e.message : 'Unable to load VKSHOP');
      }
    } finally {
      setLoading(false);
    }
  };

  const loadCustomerDashboard = async (silent = true) => {
    if (!silent && !custDash) setCustLoading(true);
    try {
      const [cd, wl] = await Promise.all([
        apiFetch<NonNullable<typeof custDash> & { orders: Array<Record<string, unknown>> }>('/api/v1/customers/dashboard'),
        apiFetch<{ items: Array<{ product_id: string }> }>('/api/v1/customers/wishlist'),
      ]);
      setCustDash(cd);
      if (cd.rewardSettings) setRewardSettings(cd.rewardSettings);
      setOrders(cd.orders ?? []);
      setWishlistIds(wl.items.map((x) => x.product_id));
      const addrs = cd.addresses ?? [];
      setSelectedCheckoutAddrId((cur) => {
        if (cur && cur !== 'new' && addrs.some((a) => String(a.id) === cur)) return cur;
        const primary = addrs.find((a) => Boolean(a.is_default)) || addrs[0];
        return primary ? String(primary.id) : 'new';
      });
    } catch {
      // ignore if guest
    } finally {
      setCustLoading(false);
    }
  };

  useEffect(() => {
    void loadBootstrap(true);
    try {
      window.history.replaceState(
        {
          vkPage: page,
          vkCat: selectedCat,
          vkStoreId: selectedStoreId,
          vkProdSlug: new URLSearchParams(window.location.search).get('product'),
          vkPolicy: policyKey,
          vkCustTab: custTab,
        },
        '',
        window.location.href
      );
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    const onPop = (ev: PopStateEvent) => {
      const st = ev.state as {
        vkPage?: Page;
        vkCat?: string;
        vkStoreId?: string | null;
        vkProdSlug?: string | null;
        vkPolicy?: string;
        vkCustTab?: CustomerTab;
      } | null;
      const params = new URLSearchParams(window.location.search);
      const nextPage: Page =
        st?.vkPage ||
        (params.get('store')
          ? 'store'
          : params.get('product')
            ? 'product'
            : ((params.get('view') as Page | null) || 'home'));

      setPageState(nextPage);
      if (st?.vkCat !== undefined) setSelectedCat(st.vkCat);
      else if (params.get('cat')) setSelectedCat(params.get('cat') || 'all');
      if (st?.vkPolicy) setPolicyKey(st.vkPolicy);
      if (st?.vkCustTab) setCustTab(st.vkCustTab);
      if (nextPage !== 'order_detail') setSelectedOrderDetail(null);

      if (nextPage === 'store') {
        const sid = st?.vkStoreId || params.get('store');
        if (sid) {
          setSelectedStoreId(sid);
          const cs = stores.find((s) => String(s.id) === sid) ?? null;
          setSelectedStore(cs);
          setStoreProducts(products.filter((p) => (p.seller_id || 'store-vkshop-official') === sid));
        }
      } else if (nextPage === 'product') {
        const pSlug = st?.vkProdSlug || params.get('product');
        if (pSlug) {
          const cp = products.find((p) => p.slug === pSlug || p.id === pSlug) ?? null;
          if (cp) {
            setSelectedProduct(cp);
            setSelectedVariantId(cp.variants?.[0]?.id ?? null);
          }
        }
      }
    };

    const onHwBack = (ev: Event) => {
      if (page === 'seller' || page === 'auth') return;
      if (page !== 'home') {
        ev.preventDefault();
        if (window.history.length > 1) {
          window.history.back();
        } else {
          setPageState('home');
        }
      }
    };

    window.addEventListener('popstate', onPop);
    window.addEventListener('vk-hardware-back', onHwBack);
    return () => {
      window.removeEventListener('popstate', onPop);
      window.removeEventListener('vk-hardware-back', onHwBack);
    };
  }, [page, stores, products]);

  // Load superAdminExists lazily only when Auth page opens
  useEffect(() => {
    if (page === 'auth') {
      void apiFetch<{ superAdminExists: boolean }>('/api/v1/auth/staff/bootstrap-status')
        .then((r) => setSuperAdminExists(r.superAdminExists))
        .catch(() => {});
    }
  }, [page]);

  // Open deep-linked Seller Store (?store=...) once bootstrap stores load
  useEffect(() => {
    if (page === 'store' && selectedStoreId && !selectedStore) {
      void openStore(selectedStoreId);
    }
  }, [page, selectedStoreId, stores.length]);

  // Real-Time WebSocket + Cross-Device Live Cart, Order, Return Toggle & WhatsApp Status Sync
  useEffect(() => {
    const token = user ? getSessionToken() : null;
    const wsUrl = resolveWsUrl(`/ws/realtime${token ? `?token=${encodeURIComponent(token)}` : ''}`);
    let ws: WebSocket | null = null;
    let alive = true;

    const handleLiveSignal = (msg: { event?: string; data?: Record<string, unknown> }) => {
      if (!alive || !msg.event) return;
      if (msg.event === 'CART_UPDATED' && user?.role === 'customer') {
        void syncDbCartFromServer(false);
      } else if (msg.event === 'PLATFORM_FEATURES_UPDATED' && msg.data) {
        setPlatformFeatures(msg.data);
        if (msg.data.upiUpdated) {
          void loadBootstrap(true, true);
          void loadPaymentMethods();
        }
        if (msg.data.enableReturns === false) {
          setNotice('Admin turned OFF customer Return option live.');
        }
      } else if (['REWARD_SETTINGS_UPDATED', 'REWARD_POINTS_UPDATED', 'WALLET_UPDATED', 'COMPLAINT_UPDATED'].includes(msg.event)) {
        if (msg.event === 'REWARD_SETTINGS_UPDATED' && msg.data) {
          setRewardSettings(msg.data as typeof rewardSettings);
        }
        if (user?.role === 'customer') {
          void loadCustomerDashboard();
        }
        if (msg.event === 'COMPLAINT_UPDATED' && msg.data?.sellerReply) {
          setNotice(`Seller replied on complaint: ${String(msg.data.sellerReply)}`);
        }
      } else if (['ORDER_STATUS_UPDATED', 'PAYMENT_REJECTED', 'ORDER_ACCEPTED', 'ORDER_DECLINED'].includes(msg.event)) {
        if (user?.role === 'customer') {
          void loadCustomerDashboard();
          if (selectedOrderDetail && msg.data?.orderId === selectedOrderDetail.order.id) {
            void openOrderDetail(String(selectedOrderDetail.order.id));
          }
          if (msg.data?.reason) {
            setError(`Order Update: ${String(msg.data.reason)}`);
          } else {
            setNotice(`Live Order Update: ${String(msg.data?.stage || msg.data?.status || msg.event)}`);
          }
        }
      } else if (msg.event === 'WHATSAPP_ACTIVITY' && user?.role === 'customer' && msg.data?.messageText) {
        setNotice(`📱 WhatsApp Live: ${String(msg.data.messageText).slice(0, 110)}`);
      } else if (['STORES_UPDATED', 'STORE_DELETED', 'CATALOG_UPDATED', 'CLUSTER_SYNC_UPDATED'].includes(msg.event)) {
        void loadBootstrap(true, true);
        if (msg.event === 'CLUSTER_SYNC_UPDATED' && user?.role === 'customer') {
          void syncDbCartFromServer(false);
          if (page === 'profile' || page === 'checkout') void loadCustomerDashboard();
        }
        if (msg.event === 'STORE_DELETED' && selectedStoreId && msg.data?.storeId === selectedStoreId) {
          setSelectedStore(null);
          setSelectedStoreId(null);
          setPage('stores');
        }
      }
    };

    let wsConnected = false;
    try {
      ws = new WebSocket(wsUrl);
      ws.onopen = () => {
        wsConnected = true;
      };
      ws.onclose = () => {
        wsConnected = false;
      };
      ws.onmessage = (ev) => {
        try {
          handleLiveSignal(JSON.parse(String(ev.data)) as { event?: string; data?: Record<string, unknown> });
        } catch {
          // ignore
        }
      };
    } catch {
      // ignore if WS blocked; focus & interval fallback handle live sync
    }

    let lastFocusSyncAt = Date.now();
    const onFocusSync = () => {
      if (!alive || Date.now() - lastFocusSyncAt < 60_000) return;
      lastFocusSyncAt = Date.now();
      if (user?.role === 'customer') {
        void syncDbCartFromServer(false);
        if (page === 'profile') void loadCustomerDashboard();
      }
      void apiFetch<{ platformFeatures: Record<string, unknown> }>('/api/v1/site-features')
        .then((r) => {
          if (r.platformFeatures) setPlatformFeatures(r.platformFeatures);
        })
        .catch(() => {});
    };
    window.addEventListener('focus', onFocusSync);

    // Fallback refresh only every 3 minutes when tab is visible and WebSocket isn't active
    const pollId = setInterval(() => {
      if (!alive || document.hidden || wsConnected) return;
      if (user?.role === 'customer') {
        void syncDbCartFromServer(false);
        if (page === 'profile' || page === 'checkout') {
          void loadCustomerDashboard();
        }
      }
      void loadBootstrap(true, true);
    }, 180_000);

    return () => {
      alive = false;
      window.removeEventListener('focus', onFocusSync);
      clearInterval(pollId);
      ws?.close();
    };
  }, [user?.sub, user?.role, page, selectedStoreId, selectedOrderDetail?.order?.id]);

  const flashNotice = (msg: string) => {
    setNotice(msg);
    setError(null);
    setTimeout(() => setNotice(null), 5000);
  };

  // Instant Local Search Autocomplete (0 Worker requests when products are loaded!)
  useEffect(() => {
    const q = searchQ.trim().toLowerCase();
    if (q.length < 2) {
      setSuggestions([]);
      return;
    }
    if (products.length > 0) {
      const localMatches = products
        .filter((p) =>
          `${p.title_en} ${p.title_ta} ${p.brand} ${p.category_name_en} ${p.sku} ${p.seller_name ?? ''}`
            .toLowerCase()
            .includes(q)
        )
        .slice(0, 8)
        .map((p) => ({
          id: p.id,
          slug: p.slug,
          title: lang === 'ta' ? p.title_ta : p.title_en,
          pricePaise: p.price_paise,
        }));
      setSuggestions(localMatches);
      return;
    }
    const timer = setTimeout(async () => {
      try {
        const res = await apiFetch<{ suggestions: typeof suggestions }>(`/api/v1/search/suggestions?q=${encodeURIComponent(q)}`);
        setSuggestions(res.suggestions);
      } catch {
        setSuggestions([]);
      }
    }, 350);
    return () => clearTimeout(timer);
  }, [searchQ, products, lang]);

  const startVoiceSearch = () => {
    const SpeechRec =
      (window as unknown as { SpeechRecognition?: new () => unknown; webkitSpeechRecognition?: new () => unknown }).SpeechRecognition ||
      (window as unknown as { webkitSpeechRecognition?: new () => unknown }).webkitSpeechRecognition;
    if (!SpeechRec) {
      flashNotice('Voice search is supported on Chrome/Edge browsers.');
      return;
    }
    const rec = new SpeechRec() as {
      lang: string;
      onresult: (ev: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void;
      start: () => void;
    };
    rec.lang = 'en-IN';
    rec.onresult = (ev) => {
      const text = ev.results[0]?.[0]?.transcript || '';
      setSearchQ(text);
      setPage('shop');
    };
    rec.start();
  };

  const openStore = async (storeId: string) => {
    setError(null);
    setSelectedStoreId(storeId);
    setStoreCatFilter('all');
    setStoreSortBy('featured');
    setPage('store', true, { storeId });
    window.scrollTo({ top: 0, behavior: 'smooth' });

    const cachedStore = stores.find((s) => String(s.id) === storeId) ?? null;
    const cachedProds = products.filter((p) => (p.seller_id || 'store-vkshop-official') === storeId);
    if (cachedStore) {
      setSelectedStore(cachedStore);
      setStoreProducts(cachedProds);
      return;
    }

    setStoreLoading(true);
    try {
      const res = await apiFetch<{ store: Record<string, unknown>; products: ProductItem[] }>(`/api/v1/stores/${encodeURIComponent(storeId)}`);
      setSelectedStore(res.store);
      setStoreProducts(res.products ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Seller store unavailable');
    } finally {
      setStoreLoading(false);
    }
  };

  const openOrderDetail = async (orderId: string, stayInline = false) => {
    setOrderDetailLoading(true);
    setOrderCompSubject('');
    setOrderCompDesc('');
    if (!stayInline) {
      setPage('order_detail');
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
    try {
      const res = await apiFetch<{
        order: Record<string, unknown>;
        items: Array<Record<string, unknown>>;
        history: Array<Record<string, unknown>>;
        verification?: Record<string, unknown> | null;
        returnRequests?: Array<Record<string, unknown>>;
      }>(`/api/v1/orders/${encodeURIComponent(orderId)}`);
      setSelectedOrderDetail(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load order details');
    } finally {
      setOrderDetailLoading(false);
    }
  };

  const handleWalletTopupStart = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const amountPaise = Math.round(Number(topupRupees || 0) * 100);
    if (amountPaise < 1000) {
      setError('Minimum wallet top-up amount is ₹10.');
      return;
    }
    setTopupBusy(true);
    try {
      const res = await apiFetch<{
        orderId: string;
        orderNumber: string;
        paymentId: string;
        amountPaise: number;
        amountFormatted: string;
        qrSvg: string;
        upiUri: string;
        upiId: string;
        instructions: string;
        expiresAt: string;
      }>('/api/v1/customers/wallet/topup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ amountPaise }),
      });
      setActivePaymentId(res.paymentId);
      setUpiSession({
        qrSvg: res.qrSvg,
        upiUri: res.upiUri,
        amountFormatted: res.amountFormatted,
        upiId: res.upiId,
        orderNumber: res.orderNumber,
        instructions: res.instructions,
        expiresAt: res.expiresAt,
      });
      await loadCustomerDashboard();
      setPage('upi');
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to start wallet top-up');
    } finally {
      setTopupBusy(false);
    }
  };

  const openProduct = async (slugOrId: string) => {
    setError(null);
    setPincodeResult(null);
    setSuggestions([]);
    const cachedProd =
      products.find((p) => p.slug === slugOrId || p.id === slugOrId) ||
      storeProducts.find((p) => p.slug === slugOrId || p.id === slugOrId) ||
      null;
    if (cachedProd) {
      setSelectedProduct(cachedProd);
      setSelectedVariantId(cachedProd.variants?.[0]?.id ?? null);
    } else {
      setSelectedProduct(null);
    }
    setProductLoading(!cachedProd);
    setPage('product', true, { prodSlug: cachedProd?.slug || slugOrId });
    window.scrollTo({ top: 0, behavior: 'smooth' });
    try {
      const data = await apiFetch<{ product: ProductItem }>(`/api/v1/products/${slugOrId}?track=click`);
      setSelectedProduct(data.product);
      setSelectedVariantId(data.product.variants?.[0]?.id ?? null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Product unavailable');
    } finally {
      setProductLoading(false);
    }
  };

  const addToCart = async (product: ProductItem, variantId: string | null = null, goCheckout = false) => {
    setCart((prev) => {
      const idx = prev.findIndex((l) => l.product.id === product.id && l.variantId === variantId);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = { ...next[idx], quantity: next[idx].quantity + 1 };
        return next;
      }
      return [...prev, { product, variantId, quantity: 1 }];
    });
    if (user?.role === 'customer') {
      try {
        const saved = await apiFetch<{ cart?: { items: Array<{ product: ProductItem; variantId: string | null; quantity: number }> } }>('/api/v1/cart/items', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ productId: product.id, variantId, quantity: 1, mode: 'add' }),
        });
        if (saved.cart?.items) setCart(mapServerCartItems(saved.cart.items));
      } catch {
        // local cart preserved
      }
    }
    if (goCheckout) {
      setPage(user ? 'checkout' : 'auth');
    } else {
      flashNotice(`Added "${lang === 'ta' ? product.title_ta : product.title_en}" to cart (synced live).`);
    }
  };

  const updateCartQty = async (idx: number, nextQty: number) => {
    const line = cart[idx];
    if (!line) return;
    const clamped = Math.max(1, nextQty);
    setCart((prev) => prev.map((x, i) => (i === idx ? { ...x, quantity: clamped } : x)));
    if (user?.role === 'customer') {
      try {
        const res = await apiFetch<{ cart?: { items: Array<{ product: ProductItem; variantId: string | null; quantity: number }> } }>(
          `/api/v1/cart/items/${encodeURIComponent(line.product.id)}`,
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ quantity: clamped }),
          }
        );
        if (res.cart?.items) setCart(mapServerCartItems(res.cart.items));
      } catch {
        // ignore
      }
    }
  };

  const removeFromCart = async (idx: number) => {
    const line = cart[idx];
    if (!line) return;
    setCart((prev) => prev.filter((_, i) => i !== idx));
    if (user?.role === 'customer') {
      try {
        const res = await apiFetch<{ cart?: { items: Array<{ product: ProductItem; variantId: string | null; quantity: number }> } }>(
          `/api/v1/cart/items/${encodeURIComponent(line.product.id)}`,
          { method: 'DELETE' }
        );
        if (res.cart?.items) setCart(mapServerCartItems(res.cart.items));
      } catch {
        // ignore
      }
    }
  };

  const toggleWishlist = async (productId: string) => {
    if (!user) {
      setPage('auth');
      return;
    }
    const saved = wishlistIds.includes(productId);
    try {
      if (saved) {
        await apiFetch(`/api/v1/customers/wishlist/${productId}`, { method: 'DELETE' });
        setWishlistIds((prev) => prev.filter((id) => id !== productId));
      } else {
        await apiFetch(`/api/v1/customers/wishlist/${productId}`, { method: 'POST' });
        setWishlistIds((prev) => [...prev, productId]);
        flashNotice('Saved to your VKSHOP wishlist.');
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Wishlist error');
    }
  };

  const filteredProducts = products
    .filter((p) => {
      if (selectedCat !== 'all' && p.category_name_en !== selectedCat && p.category_name_ta !== selectedCat) {
        const catObj = categories.find((c) => c.slug === selectedCat || c.id === selectedCat);
        if (catObj && p.category_name_en !== catObj.name_en) return false;
      }
      if (searchQ.trim()) {
        const hay = `${p.title_en} ${p.title_ta} ${p.brand} ${p.sku}`.toLowerCase();
        if (!hay.includes(searchQ.trim().toLowerCase())) return false;
      }
      return true;
    })
    .sort((a, b) => {
      if (sortBy === 'price_asc') return a.price_paise - b.price_paise;
      if (sortBy === 'price_desc') return b.price_paise - a.price_paise;
      if (sortBy === 'rating') return b.rating_avg_bps - a.rating_avg_bps;
      return b.is_featured - a.is_featured || b.is_trending - a.is_trending;
    });

  const cartPricing = calculateOrderPricing({
    lines: cart.map((line) => ({
      unitPricePaise: line.product.price_paise,
      gstBps: line.product.gst_bps,
      quantity: line.quantity,
    })),
  });

  useEffect(() => {
    if (page === 'checkout') {
      void loadPaymentMethods();
    }
  }, [page]);

  const openUpiQrForOrder = async (orderId: string, fallbackAmountPaise?: number) => {
    const session = await apiFetch<{
      paymentId: string;
      orderId: string;
      orderNumber: string;
      amountPaise: number;
      amountFormatted?: string;
      qrSvg: string;
      upiUri: string;
      upiId: string;
      instructions?: string;
      expiresAt: string;
    }>('/api/v1/payments/upi/qr', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId }),
    });
    setActivePaymentId(session.paymentId);
    setUpiSession({
      qrSvg: session.qrSvg,
      upiUri: session.upiUri,
      amountFormatted: session.amountFormatted || formatINR(session.amountPaise || fallbackAmountPaise || 0),
      upiId: session.upiId,
      orderNumber: session.orderNumber,
      instructions: session.instructions,
      expiresAt: session.expiresAt,
    });
    setPage('upi');
  };

  const saveAddressForm = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError(null);
    setAddrBusy(true);
    const fd = new FormData(e.currentTarget);
    const cityVal = String(fd.get('city') || '').trim();
    const doorNo = String(fd.get('doorNo') || '').trim();
    const street = String(fd.get('street') || '').trim();
    const payload = {
      label: String(fd.get('label') || 'Home').trim() || 'Home',
      recipientName: String(fd.get('recipientName') || user?.name || '').trim(),
      phone: String(fd.get('phone') || '').trim(),
      line1: String(fd.get('line1') || '').trim() || `${doorNo} ${street}`.trim() || cityVal,
      line2: String(fd.get('landmark') || '').trim() || undefined,
      city: cityVal,
      state: String(fd.get('state') || '').trim(),
      postalCode: String(fd.get('postalCode') || '').trim(),
      isDefault: fd.get('isDefault') === 'on',
      doorNo,
      street,
      villageCity: cityVal,
      postName: String(fd.get('postName') || '').trim(),
      talukName: String(fd.get('talukName') || '').trim(),
      district: String(fd.get('district') || cityVal).trim(),
      landmark: String(fd.get('landmark') || '').trim(),
      contactNumber: String(fd.get('phone') || '').trim(),
    };
    try {
      const saved = editingAddr?.id
        ? await apiFetch<{ id: string }>(`/api/v1/customers/addresses/${encodeURIComponent(String(editingAddr.id))}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          })
        : await apiFetch<{ id: string }>('/api/v1/customers/addresses', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          });
      await loadCustomerDashboard();
      setSelectedCheckoutAddrId(saved.id);
      setShowAddrForm(false);
      setEditingAddr(null);
      flashNotice(editingAddr?.id ? 'Delivery address updated!' : 'New delivery address saved!');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save address');
    } finally {
      setAddrBusy(false);
    }
  };

  const deleteSavedAddress = async (addrId: string) => {
    setError(null);
    setAddrBusy(true);
    try {
      await apiFetch(`/api/v1/customers/addresses/${encodeURIComponent(addrId)}`, { method: 'DELETE' });
      await loadCustomerDashboard();
      flashNotice('Saved address deleted.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to delete address');
    } finally {
      setAddrBusy(false);
    }
  };

  const makeDefaultAddress = async (addrId: string) => {
    setError(null);
    setAddrBusy(true);
    try {
      await apiFetch(`/api/v1/customers/addresses/${encodeURIComponent(addrId)}/default`, { method: 'POST' });
      await loadCustomerDashboard();
      setSelectedCheckoutAddrId(addrId);
      flashNotice('Default delivery address updated.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to update default address');
    } finally {
      setAddrBusy(false);
    }
  };

  const handleCheckoutSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!user) {
      setPage('auth');
      return;
    }
    setError(null);
    setCheckoutBusy(true);
    const savedAddrs = custDash?.addresses ?? [];
    const usingSavedId = selectedCheckoutAddrId !== 'new' && savedAddrs.some((a) => String(a.id) === selectedCheckoutAddrId);

    const fd = new FormData(e.currentTarget);
    const shippingAddress = usingSavedId
      ? undefined
      : {
          label: String(fd.get('label') || 'Home').trim() || 'Home',
          recipientName: String(fd.get('recipientName') || user.name),
          phone: String(fd.get('phone') || ''),
          line1: String(fd.get('line1') || ''),
          line2: String(fd.get('landmark') || ''),
          city: String(fd.get('city') || ''),
          district: String(fd.get('district') || fd.get('city') || ''),
          state: String(fd.get('state') || ''),
          postalCode: String(fd.get('postalCode') || ''),
          doorNo: String(fd.get('doorNo') || ''),
          street: String(fd.get('street') || ''),
          villageCity: String(fd.get('city') || ''),
          postName: String(fd.get('postName') || ''),
          talukName: String(fd.get('talukName') || ''),
          landmark: String(fd.get('landmark') || ''),
          contactNumber: String(fd.get('phone') || ''),
          isDefault: savedAddrs.length === 0,
        };

    try {
      const created = await apiFetch<{
        orderId: string;
        orderNumber: string;
        paymentId: string;
        remainingPayablePaise: number;
      }>('/api/v1/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(usingSavedId
            ? { addressId: selectedCheckoutAddrId }
            : { shippingAddress, saveAddress: saveNewAddressOnCheckout }),
          couponCode: couponCode.trim() || undefined,
          paymentMethod,
          useWallet,
          useRewardPoints,
          items: cart.map((c) => ({
            productId: c.product.id,
            variantId: c.variantId,
            quantity: c.quantity,
          })),
        }),
      });

      setCart([]);
      setActivePaymentId(created.paymentId);
      await loadCustomerDashboard();

      if (created.remainingPayablePaise === 0 || paymentMethod === 'cod') {
        flashNotice(`Order ${created.orderNumber} placed and sent to Payment Verifier!`);
        setCustTab('orders');
        setPage('profile');
        return;
      }

      if (paymentMethod === 'direct_upi') {
        await openUpiQrForOrder(created.orderId, created.remainingPayablePaise);
      } else {
        flashNotice(`Order ${created.orderNumber} initialized! Complete gateway payment from My Orders.`);
        setPage('profile');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Checkout failed');
    } finally {
      setCheckoutBusy(false);
    }
  };

  const handleUtrSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activePaymentId) return;
    setError(null);
    setUtrBusy(true);
    try {
      await apiFetch('/api/v1/payments/upi/submit-utr', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paymentId: activePaymentId,
          utrNumber: utrInput.replace(/\s+/g, '').trim(),
          customerNote: utrNote,
        }),
      });
      setUtrInput('');
      setUtrNote('');
      const isWalletTopup = Boolean(upiSession?.orderNumber?.startsWith('WAL-'));
      flashNotice(
        isWalletTopup
          ? 'Wallet UTR submitted! Your wallet balance will credit right after Payment Verifier approval.'
          : 'UTR submitted! Payment Verifier will confirm your order shortly.'
      );
      await loadCustomerDashboard();
      setCustTab(isWalletTopup ? 'wallet' : 'orders');
      setPage('profile');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'UTR submission failed');
    } finally {
      setUtrBusy(false);
    }
  };

  const handleLogout = async () => {
    await apiFetch('/api/v1/auth/logout', { method: 'POST' }).catch(() => {});
    clearSessionToken();
    localStorage.removeItem('vkshop_cart_guest');
    localStorage.removeItem('vkshop_cart');
    setUser(null);
    setCart([]);
    setOrders([]);
    setSelectedOrderDetail(null);
    setWishlistIds([]);
    setCustDash(null);
    setPage('home');
  };

  const renderProductCard = (p: ProductItem) => {
    const primaryMedia = p.media?.[0];
    const discPct = p.mrp_paise > p.price_paise ? Math.round(((p.mrp_paise - p.price_paise) / p.mrp_paise) * 100) : 0;
    const saved = wishlistIds.includes(p.id);
    const stars = Math.round((p.rating_avg_bps || 450) / 100);
    return (
      <article key={p.id} className="vk-card">
        <button
          type="button"
          className="vk-wish-btn"
          onClick={() => toggleWishlist(p.id)}
          title={saved ? 'Remove from Wishlist' : 'Add to Wishlist'}
        >
          {saved ? '❤️' : '🤍'}
        </button>

        <div className="vk-thumb" onClick={() => openProduct(p.slug)}>
          {primaryMedia ? (
            <img src={resolveApiUrl(`/api/v1/storage/objects/${primaryMedia.storage_object_id || primaryMedia.id}`)} alt={p.title_en} loading="lazy" />
          ) : (
            <img src="/vkshop-logo.jpg" alt={p.title_en} style={{ padding: 24, opacity: 0.9 }} />
          )}
        </div>

        <div className="vk-brand-tag" style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
          <span>{p.brand} •</span>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              void openStore(p.seller_id || 'store-vkshop-official');
            }}
            style={{ background: 'none', border: 'none', padding: 0, color: 'var(--primary)', fontWeight: 700, cursor: 'pointer', fontSize: 'inherit', display: 'inline-flex', alignItems: 'center', gap: 4 }}
            title="Visit Seller Store"
          >
            <img
              src={resolveStoreLogoUrl(p.seller_logo_key, resolveApiUrl)}
              onError={(e) => {
                e.currentTarget.src = '/vkshop-logo.jpg';
              }}
              alt=""
              style={{ width: 16, height: 16, borderRadius: 4, objectFit: 'cover', verticalAlign: 'middle' }}
            />
            <span style={{ textDecoration: 'underline' }}>{p.seller_name || 'VKSHOP Store'}</span>
          </button>
        </div>
        <div className="vk-card-title" onClick={() => openProduct(p.slug)}>
          {lang === 'ta' ? p.title_ta : p.title_en}
        </div>
        <div style={{ color: 'var(--accent)', fontSize: 13, marginBottom: 4 }}>
          {'★'.repeat(stars)}{'☆'.repeat(Math.max(0, 5 - stars))}{' '}
          <span style={{ color: 'var(--text-muted)', fontSize: 12 }}>({p.review_count})</span>
        </div>

        <div className="vk-price-row">
          <span className="vk-price">{formatINR(p.price_paise)}</span>
          {discPct > 0 && (
            <>
              <span className="vk-mrp">{formatINR(p.mrp_paise)}</span>
              <span className="vk-discount-badge">{discPct}% Off</span>
            </>
          )}
        </div>

        <div style={{ marginTop: 10 }}>
          <button
            type="button"
            className="vk-btn-primary"
            style={{ width: '100%' }}
            disabled={p.availableStock <= 0}
            onClick={() => addToCart(p, p.variants?.[0]?.id ?? null)}
          >
            {p.availableStock > 0 ? t('addToCart') : t('outOfStock')}
          </button>
        </div>
      </article>
    );
  };

  if (user?.mustChangePassword) {
    return (
      <ForcePasswordChangePage
        userEmail={user.email}
        userName={user.name}
        userRole={user.role}
        onPasswordUpdated={async ({ user: updatedUser, redirectTo }) => {
          if (redirectTo === '/admin/' || redirectTo === '/verifier/') {
            window.location.href = redirectTo;
            return;
          }
          setUser({
            sub: updatedUser.id,
            name: updatedUser.name,
            email: updatedUser.email,
            role: updatedUser.role,
            storeId: updatedUser.storeId,
            mustChangePassword: false,
          });
          await loadBootstrap(true, true);
          setPage(updatedUser.role === 'seller' ? 'seller' : 'home');
        }}
        onLogout={handleLogout}
      />
    );
  }

  if (page === 'auth') {
    return (
      <UnifiedAuthPage
        portalContext="storefront"
        superAdminExists={superAdminExists}
        onCancel={() => {
          if (window.history.length > 1) window.history.back();
          else setPage('home');
        }}
        onAuthenticated={async ({ user: authed, redirectTo }) => {
          if (redirectTo === '/admin/' || redirectTo === '/verifier/') {
            window.location.href = redirectTo;
            return;
          }
          setUser({
            sub: authed.id,
            name: authed.name,
            email: authed.email,
            role: authed.role,
            storeId: authed.storeId,
            mustChangePassword: authed.mustChangePassword,
          });
          if (authed.mustChangePassword) return;
          if (authed.role === 'seller') {
            setPage('seller');
            return;
          }
          await Promise.all([loadCustomerDashboard(), syncDbCartFromServer(true)]);
          setPage('home');
        }}
      />
    );
  }

  return (
    <div>
      <GlobalLoadingIndicator />
      {/* VKSHOP Glass Sticky Navbar (matching templates/base.html) */}
      <header className="vk-header">
        <div className="vk-topbar-accent" />
        <nav className="vk-nav">
          <button type="button" className="vk-brand" onClick={() => { setSelectedCat('all'); setPage('home'); }}>
            <VkLogo size={40} />
          </button>

          {/* Search Container with Category Filter + Voice + Suggestions */}
          <div className="vk-search-wrap">
            <form
              className="vk-search-group"
              onSubmit={(e) => {
                e.preventDefault();
                setSuggestions([]);
                setPage('shop');
              }}
            >
              <select
                value={selectedCat}
                onChange={(e) => {
                  setSelectedCat(e.target.value);
                  setPage('shop');
                }}
              >
                <option value="all">All Categories</option>
                {categories.map((c) => (
                  <option key={c.id} value={c.slug}>{lang === 'ta' ? c.name_ta : c.name_en}</option>
                ))}
              </select>
              <input
                type="search"
                value={searchQ}
                onChange={(e) => setSearchQ(e.target.value)}
                placeholder={t('searchPlaceholder')}
                aria-label="Search VKSHOP products"
              />
              <button type="button" className="vk-search-icon-btn" onClick={startVoiceSearch} title="Voice Search">🎙️</button>
              <button type="submit" className="vk-search-icon-btn" title="Search">🔍</button>
            </form>

            {suggestions.length > 0 && (
              <div className="vk-search-suggestions">
                {suggestions.map((s) => (
                  <button key={s.id} type="button" className="vk-suggestion-item" onClick={() => openProduct(s.slug)}>
                    <span>{s.title}</span>
                    <strong style={{ color: 'var(--primary)' }}>{formatINR(s.pricePaise)}</strong>
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="vk-nav-actions">
            <button
              type="button"
              className="vk-nav-btn"
              onClick={toggleTheme}
              title={`Switch to ${theme === 'dark' ? 'Light' : 'Dark'} Mode`}
            >
              {theme === 'dark' ? '☀️' : '🌙'}
            </button>
            <button type="button" className="vk-nav-btn" onClick={() => setLang(lang === 'en' ? 'ta' : 'en')}>
              {lang === 'en' ? 'தமிழ்' : 'EN'}
            </button>
            <button type="button" className="vk-nav-btn vk-desktop-only" onClick={() => setPage('stores')}>
              🏪 Sellers
            </button>
            {!isNativeAndroidApp() && (
              <a href="/VKSHOP.apk" download className="vk-nav-btn" title="Install VKSHOP Android App (APK)" style={{ textDecoration: 'none' }}>
                📱 App
              </a>
            )}
            <button type="button" className="vk-nav-btn vk-desktop-only" onClick={() => setPage('cart')}>
              🛒 {t('cart')}
              {cart.length > 0 && (
                <span className="vk-red-badge">{cart.reduce((s, c) => s + c.quantity, 0)}</span>
              )}
            </button>

            {user ? (
              <>
                {user.role === 'seller' && (
                  <button type="button" className="vk-btn-primary" onClick={() => setPage('seller')}>
                    Seller
                  </button>
                )}
                {['admin', 'sub_admin', 'super_admin'].includes(user.role) && (
                  <a href="/admin/" className="vk-btn-primary">Admin</a>
                )}
                {['verifier', 'payment_verifier'].includes(user.role) && (
                  <a href="/verifier/" className="vk-btn-primary">Verifier</a>
                )}
                {user.role === 'customer' && (
                  <button type="button" className="vk-nav-btn vk-desktop-only" onClick={() => setPage('profile')}>
                    👤 {user.name.split(' ')[0]}
                  </button>
                )}
                <button
                  type="button"
                  className="vk-nav-btn"
                  onClick={handleLogout}
                  title="Logout"
                  style={{ background: '#fee2e2', color: '#991b1b', border: '1px solid #fecaca', fontWeight: 700 }}
                >
                  🚪 Logout
                </button>
              </>
            ) : (
              <button type="button" className="vk-btn-primary" onClick={() => setPage('auth')}>
                {t('login')}
              </button>
            )}
          </div>
        </nav>
      </header>

      <main className="vk-main">
        {!loading && page !== 'home' && page !== 'seller' && (
          <div style={{ marginBottom: 12 }}>
            <button
              type="button"
              className="vk-btn-secondary"
              style={{ padding: '6px 14px', fontSize: 13 }}
              onClick={() => {
                if (window.history.length > 1) {
                  window.history.back();
                } else {
                  setPage('home');
                }
              }}
            >
              ← Back
            </button>
          </div>
        )}
        {notice && (
          <div style={{ padding: '12px 16px', borderRadius: 10, background: '#ecfdf5', color: '#065f46', marginBottom: 16, fontWeight: 600, border: '1px solid #a7f3d0' }}>
            {notice}
          </div>
        )}
        {error && <div style={{ marginBottom: 16 }}><ErrorPanel message={error} /></div>}
        {loading && <LoadingPanel label="Loading VKSHOP..." />}

        {/* HOME PAGE */}
        {!loading && page === 'home' && (
          <>
            {/* Sliding Hero Banner Carousel */}
            {banners.length > 0 ? (
              <section className="vk-hero-slider">
                <div style={{ maxWidth: 620, zIndex: 2 }}>
                  <span className="vk-discount-badge">{banners[bannerIdx]?.badge_text || 'Limited Offer'}</span>
                  <h2>{banners[bannerIdx]?.title}</h2>
                  <p style={{ color: 'var(--text-secondary)', marginBottom: '1.5rem' }}>{banners[bannerIdx]?.subtitle}</p>
                  <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                    <button type="button" className="vk-btn-primary" onClick={() => setPage('shop')}>Shop Now →</button>
                    {banners.length > 1 && (
                      <button type="button" className="vk-btn-secondary" onClick={() => setBannerIdx((i) => (i + 1) % banners.length)}>
                        Next Deal ({bannerIdx + 1}/{banners.length})
                      </button>
                    )}
                  </div>
                </div>
                <img src="/vkshop-logo.jpg" alt="VKSHOP" style={{ width: 140, height: 140, borderRadius: 26, objectFit: 'cover', boxShadow: 'var(--shadow-lg)' }} />
              </section>
            ) : null}

            {/* Shop by Category — All World Categories With Pictures */}
            <div className="vk-section-head">
              <h3>{t('categories')} ({categories.length})</h3>
              {categories.length > 8 && (
                <button
                  type="button"
                  className="vk-btn-secondary"
                  onClick={() => setShowAllCategories((v) => !v)}
                >
                  {showAllCategories ? 'Compact Scroll ▲' : `All ${categories.length} Categories ▾`}
                </button>
              )}
            </div>
            <div className={showAllCategories ? 'vk-cat-grid' : 'vk-cat-scroll'}>
              {categories.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  className={`vk-cat-card ${selectedCat === c.slug ? 'active' : ''}`}
                  onClick={() => {
                    setSelectedCat(c.slug);
                    setPage('shop', true, { cat: c.slug });
                  }}
                >
                  <div className="vk-cat-icon">
                    <img
                      className="vk-cat-img"
                      src={resolveCategoryImageUrl(c)}
                      onError={(e) => {
                        e.currentTarget.src = '/vkshop-logo.jpg';
                      }}
                      alt={c.name_en}
                      loading="lazy"
                    />
                  </div>
                  <span style={{ fontWeight: 600, fontSize: '0.84rem', lineHeight: 1.25 }}>
                    {lang === 'ta' ? c.name_ta : c.name_en}
                  </span>
                </button>
              ))}
            </div>

            {/* Featured Deals */}
            <div className="vk-section-head">
              <h3>{t('featured')}</h3>
              <button type="button" className="vk-btn-secondary" onClick={() => { setSelectedCat('all'); setPage('shop'); }}>View All</button>
            </div>
            <div className="vk-grid">{products.filter((p) => p.is_featured).slice(0, 8).map(renderProductCard)}</div>

            {/* Trending & New Arrivals */}
            <div className="vk-section-head">
              <h3>{t('trending')}</h3>
              <button type="button" className="vk-btn-secondary" onClick={() => { setSortBy('rating'); setPage('shop'); }}>Explore Top Rated</button>
            </div>
            <div className="vk-grid">{products.filter((p) => p.is_trending || !p.is_featured).slice(0, 8).map(renderProductCard)}</div>

            {/* Brands */}
            {brands.length > 0 && (
              <>
                <h3 style={{ marginBottom: '1rem' }}>Popular Brands on VKShop</h3>
                <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: '2.5rem' }}>
                  {brands.map((b) => (
                    <button
                      key={b.id}
                      type="button"
                      className="vk-btn-secondary"
                      onClick={() => { setSearchQ(b.name); setPage('shop'); }}
                    >
                      {b.name}
                    </button>
                  ))}
                </div>
              </>
            )}

            {/* Verified Sellers Showcase — Click any Seller Store to browse & buy its products */}
            {stores.length > 0 && (
              <>
                <div className="vk-section-head">
                  <h3>🏪 Shop by Verified Seller Store</h3>
                  <button type="button" className="vk-btn-secondary" onClick={() => setPage('stores')}>All Sellers ({stores.length})</button>
                </div>
                <div className="vk-grid-auto" style={{ marginBottom: '2rem' }}>
                  {stores.slice(0, 6).map((s) => (
                    <div
                      key={String(s.id)}
                      className="vk-stat-card"
                      onClick={() => void openStore(String(s.id))}
                      style={{ cursor: 'pointer', display: 'flex', flexDirection: 'column', justifyContent: 'space-between', gap: 8 }}
                    >
                      <div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 6 }}>
                          <img
                            src={resolveStoreLogoUrl(s.logo_key, resolveApiUrl)}
                            onError={(e) => {
                              e.currentTarget.src = '/vkshop-logo.jpg';
                            }}
                            alt={String(s.store_name)}
                            style={{ width: 42, height: 42, borderRadius: 10, objectFit: 'cover', border: '1px solid var(--border-color)' }}
                          />
                          <div>
                            <h4 style={{ margin: 0 }}>{String(s.store_name)}</h4>
                            <small style={{ color: 'var(--success)', fontWeight: 700 }}>✔ Verified Seller • {Number(s.productCount ?? 0)} items</small>
                          </div>
                        </div>
                        <p style={{ fontSize: 12.5, color: 'var(--text-secondary)', margin: '4px 0' }}>{String(s.description || 'Verified VKShop Partner Seller')}</p>
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 4 }}>
                        <small style={{ color: 'var(--text-muted)' }}>📍 {String(s.store_address || 'India')}</small>
                        <span style={{ color: 'var(--primary)', fontWeight: 700, fontSize: 13 }}>Visit Store →</span>
                      </div>
                    </div>
                  ))}
                </div>
              </>
            )}
          </>
        )}

        {/* SHOP CATALOG FILTERED */}
        {!loading && page === 'shop' && (
          <>
            <div className="vk-cat-scroll" style={{ marginBottom: '1.25rem' }}>
              <button
                type="button"
                className={`vk-cat-card ${selectedCat === 'all' ? 'active' : ''}`}
                onClick={() => {
                  setSelectedCat('all');
                  setPage('shop', true, { cat: 'all' });
                }}
              >
                <div className="vk-cat-icon">
                  <img className="vk-cat-img" src="/vkshop-logo.jpg" alt="All Categories" />
                </div>
                <span style={{ fontWeight: 700, fontSize: '0.84rem' }}>All Categories</span>
              </button>
              {categories.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  className={`vk-cat-card ${selectedCat === c.slug ? 'active' : ''}`}
                  onClick={() => {
                    setSelectedCat(c.slug);
                    setPage('shop', true, { cat: c.slug });
                  }}
                >
                  <div className="vk-cat-icon">
                    <img
                      className="vk-cat-img"
                      src={resolveCategoryImageUrl(c)}
                      onError={(e) => {
                        e.currentTarget.src = '/vkshop-logo.jpg';
                      }}
                      alt={c.name_en}
                      loading="lazy"
                    />
                  </div>
                  <span style={{ fontWeight: 600, fontSize: '0.82rem', lineHeight: 1.25 }}>
                    {lang === 'ta' ? c.name_ta : c.name_en}
                  </span>
                </button>
              ))}
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 18, flexWrap: 'wrap', gap: 12 }}>
              <h2 style={{ margin: 0 }}>Catalog ({filteredProducts.length} items)</h2>
              <div style={{ display: 'flex', gap: 10 }}>
                <select
                  value={sortBy}
                  onChange={(e) => setSortBy(e.target.value)}
                  style={{ padding: '8px 12px', borderRadius: 8, border: '1px solid var(--border-color)', background: 'var(--bg-secondary)', color: 'var(--text-primary)' }}
                >
                  <option value="featured">Featured First</option>
                  <option value="price_asc">Price: Low to High</option>
                  <option value="price_desc">Price: High to Low</option>
                  <option value="rating">Highest Rated</option>
                </select>
                {selectedCat !== 'all' && (
                  <button type="button" className="vk-btn-secondary" onClick={() => setSelectedCat('all')}>Clear Filter</button>
                )}
              </div>
            </div>
            <div className="vk-grid">{filteredProducts.map(renderProductCard)}</div>
          </>
        )}

        {/* PRODUCT DETAIL (matches product_detail.html + pincode check + Q&A + Reviews) */}
        {!loading && page === 'product' && !selectedProduct && productLoading && (
          <LoadingPanel />
        )}
        {!loading && page === 'product' && selectedProduct && (
          <div style={{ display: 'grid', gap: '1.75rem' }}>
            <div className="vk-panel vk-grid-auto-lg">
              <div style={{ background: '#fff', borderRadius: 14, padding: 24, display: 'grid', placeItems: 'center', border: '1px solid var(--border-color)' }}>
                <img
                  src={
                    selectedProduct.media?.[0]
                      ? resolveApiUrl(`/api/v1/storage/objects/${selectedProduct.media[0].storage_object_id || selectedProduct.media[0].id}`)
                      : '/vkshop-logo.jpg'
                  }
                  alt={selectedProduct.title_en}
                  style={{ maxWidth: '100%', maxHeight: 340, objectFit: 'contain' }}
                />
              </div>

              <div>
                <div className="vk-brand-tag" style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <span>{selectedProduct.brand} • Sold by</span>
                  <button
                    type="button"
                    onClick={() => void openStore(selectedProduct.seller_id || 'store-vkshop-official')}
                    style={{ background: 'var(--primary-light)', color: 'var(--primary)', border: '1px solid var(--primary)', borderRadius: 999, padding: '2px 10px', fontWeight: 700, cursor: 'pointer', fontSize: 12.5 }}
                  >
                    🏪 {selectedProduct.seller_name || 'VKSHOP Official Store'} (Visit Store →)
                  </button>
                </div>
                <h1 style={{ margin: '4px 0 8px', fontSize: '1.75rem' }}>
                  {lang === 'ta' ? selectedProduct.title_ta : selectedProduct.title_en}
                </h1>
                <div style={{ color: 'var(--accent)', fontSize: 15, marginBottom: 12 }}>
                  ★ {(selectedProduct.rating_avg_bps / 100).toFixed(1)} ({selectedProduct.review_count} verified reviews) • SKU: {selectedProduct.sku}
                </div>

                <div style={{ display: 'flex', alignItems: 'baseline', gap: 12, marginBottom: 12 }}>
                  <span style={{ fontSize: '2rem', fontWeight: 800 }}>{formatINR(selectedProduct.price_paise)}</span>
                  <span style={{ textDecoration: 'line-through', color: 'var(--text-muted)' }}>{formatINR(selectedProduct.mrp_paise)}</span>
                  <StatusBadge status={selectedProduct.availableStock > 0 ? t('inStock') : t('outOfStock')} />
                </div>

                <p style={{ color: 'var(--text-secondary)', lineHeight: 1.6 }}>
                  {lang === 'ta' ? selectedProduct.description_ta : selectedProduct.description_en}
                </p>

                {selectedProduct.variants && selectedProduct.variants.length > 0 && (
                  <div style={{ margin: '14px 0' }}>
                    <strong style={{ fontSize: 13 }}>Select Variant:</strong>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 6 }}>
                      {selectedProduct.variants.map((v) => (
                        <button
                          key={v.id}
                          type="button"
                          onClick={() => setSelectedVariantId(v.id)}
                          className={selectedVariantId === v.id ? 'vk-btn-primary' : 'vk-btn-secondary'}
                        >
                          {v.variant_name} ({formatINR(v.price_paise)})
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {/* Delivery Pincode Checker (exact VKShop is_available_in_address engine) */}
                <div style={{ background: 'var(--bg-tertiary)', padding: 12, borderRadius: 10, margin: '14px 0' }}>
                  <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 6 }}>📍 Check Delivery Availability (PIN Code)</div>
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <input
                      value={pincodeInput}
                      onChange={(e) => setPincodeInput(e.target.value)}
                      placeholder="Enter 6-digit PIN (e.g. 600001)"
                      style={{ flex: 1, minWidth: 140, padding: '7px 10px', borderRadius: 8, border: '1px solid var(--border-color)', background: 'var(--bg-secondary)', color: 'var(--text-primary)' }}
                    />
                    <button
                      type="button"
                      className="vk-btn-secondary"
                      disabled={pinChecking}
                      onClick={async () => {
                        setPinChecking(true);
                        setError(null);
                        try {
                          const res = await apiFetch<{ available: boolean; message: string }>(
                            `/api/v1/products/${selectedProduct.id}/check-availability`,
                            {
                              method: 'POST',
                              headers: { 'Content-Type': 'application/json' },
                              body: JSON.stringify({ postalCode: pincodeInput }),
                            }
                          );
                          setPincodeResult(res);
                        } catch (err) {
                          setError(err instanceof Error ? err.message : 'Unable to check PIN availability');
                        } finally {
                          setPinChecking(false);
                        }
                      }}
                    >
                      {pinChecking ? 'Checking...' : 'Check PIN'}
                    </button>
                  </div>
                  {pincodeResult && (
                    <div style={{ marginTop: 6, fontSize: 12.5, fontWeight: 700, color: pincodeResult.available ? 'var(--success)' : 'var(--danger)' }}>
                      {pincodeResult.available ? '✔' : '✖'} {pincodeResult.message}
                    </div>
                  )}
                </div>

                <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 16 }}>
                  <button type="button" className="vk-btn-primary" style={{ flex: 1 }} onClick={() => addToCart(selectedProduct, selectedVariantId, false)}>
                    {t('addToCart')}
                  </button>
                  <button type="button" className="vk-btn-solar" style={{ flex: 1 }} onClick={() => addToCart(selectedProduct, selectedVariantId, true)}>
                    {t('buyNow')}
                  </button>
                </div>
              </div>
            </div>

            {/* Q&A Section */}
            <div className="vk-panel">
              <h3 style={{ marginTop: 0 }}>Questions &amp; Answers ({selectedProduct.questions?.length ?? 0})</h3>
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (!user) { setPage('auth'); return; }
                  setError(null);
                  try {
                    await apiFetch(`/api/v1/products/${selectedProduct.id}/questions`, {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ question: questionText }),
                    });
                    setQuestionText('');
                    await openProduct(selectedProduct.slug);
                    flashNotice('Question posted! The seller will answer shortly.');
                  } catch (err) {
                    setError(err instanceof Error ? err.message : 'Unable to post question');
                  }
                }}
                style={{ display: 'flex', gap: 8, marginBottom: 14, flexWrap: 'wrap' }}
              >
                <input
                  value={questionText}
                  onChange={(e) => setQuestionText(e.target.value)}
                  placeholder="Ask the seller a question about this product..."
                  style={{ flex: 1, padding: '8px 12px', borderRadius: 8, border: '1px solid var(--border-color)', background: 'var(--bg-primary)', color: 'var(--text-primary)' }}
                />
                <button type="submit" className="vk-btn-primary">Ask Question</button>
              </form>
              {(selectedProduct.questions ?? []).map((q) => (
                <div key={q.id} style={{ padding: '8px 0', borderBottom: '1px solid var(--border-color)', fontSize: 13.5 }}>
                  <div><strong>Q ({q.customer_name}):</strong> {q.question}</div>
                  {q.answer && <div style={{ color: 'var(--success)', marginTop: 4 }}><strong>A ({q.answered_by}):</strong> {q.answer}</div>}
                </div>
              ))}
            </div>

            {/* Reviews Section */}
            <div className="vk-panel">
              <h3 style={{ marginTop: 0 }}>Customer Reviews ({selectedProduct.reviews?.length ?? 0})</h3>
              {user && (
                <form
                  onSubmit={async (e) => {
                    e.preventDefault();
                    setError(null);
                    try {
                      await apiFetch(`/api/v1/products/${selectedProduct.id}/reviews`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ rating: reviewRating, title: reviewTitle, comment: reviewComment }),
                      });
                      setReviewTitle('');
                      setReviewComment('');
                      await openProduct(selectedProduct.slug);
                      flashNotice('Thank you! Your review has been posted.');
                    } catch (err) {
                      setError(err instanceof Error ? err.message : 'Unable to post review');
                    }
                  }}
                  style={{ display: 'grid', gap: 8, marginBottom: 16, padding: 12, background: 'var(--bg-tertiary)', borderRadius: 10 }}
                >
                  <div style={{ display: 'flex', gap: 8 }}>
                    <select value={reviewRating} onChange={(e) => setReviewRating(Number(e.target.value))}>
                      <option value={5}>5 ★</option><option value={4}>4 ★</option><option value={3}>3 ★</option><option value={2}>2 ★</option><option value={1}>1 ★</option>
                    </select>
                    <input value={reviewTitle} onChange={(e) => setReviewTitle(e.target.value)} required placeholder="Review headline" style={{ flex: 1, padding: 6 }} />
                  </div>
                  <textarea rows={2} value={reviewComment} onChange={(e) => setReviewComment(e.target.value)} required placeholder="Share your experience..." style={{ padding: 6 }} />
                  <button type="submit" className="vk-btn-primary" style={{ justifySelf: 'start' }}>Post Review</button>
                </form>
              )}
              {(selectedProduct.reviews ?? []).map((r) => (
                <div key={r.id} style={{ padding: '10px 0', borderBottom: '1px solid var(--border-color)' }}>
                  <span style={{ color: 'var(--accent)' }}>{'★'.repeat(r.rating)}</span> <strong>{r.title}</strong> — <small>{r.customer_name}</small>
                  <p style={{ margin: '4px 0', fontSize: 13.5, color: 'var(--text-secondary)' }}>{r.comment}</p>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* CART PAGE */}
        {!loading && page === 'cart' && (
          <div className="vk-panel">
            <h2 style={{ marginTop: 0 }}>{t('cart')} ({cart.length} items)</h2>
            {cart.length === 0 ? (
              <p style={{ color: 'var(--text-muted)' }}>Your VKSHOP cart is empty. <button type="button" className="vk-btn-primary" onClick={() => setPage('shop')}>Browse Products</button></p>
            ) : (
              <>
                {cart.map((c, idx) => (
                  <div key={`${c.product.id}-${idx}`} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '12px 0', borderBottom: '1px solid var(--border-color)', flexWrap: 'wrap', gap: 10 }}>
                    <div>
                      <strong style={{ cursor: 'pointer' }} onClick={() => void openProduct(c.product.slug || c.product.id)}>
                        {lang === 'ta' ? c.product.title_ta : c.product.title_en}
                      </strong>
                      <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>
                        {formatINR(c.product.price_paise)} × {c.quantity}
                        {c.product.seller_name && (
                          <span>
                            {' '}• Sold by{' '}
                            <button
                              type="button"
                              onClick={() => void openStore(c.product.seller_id || 'store-vkshop-official')}
                              style={{ background: 'none', border: 'none', padding: 0, color: 'var(--primary)', cursor: 'pointer', fontWeight: 700 }}
                            >
                              {c.product.seller_name}
                            </button>
                          </span>
                        )}
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                      <button type="button" className="vk-btn-secondary" onClick={() => void updateCartQty(idx, Math.max(1, c.quantity - 1))}>-</button>
                      <strong>{c.quantity}</strong>
                      <button type="button" className="vk-btn-secondary" onClick={() => void updateCartQty(idx, c.quantity + 1)}>+</button>
                      <button type="button" className="vk-btn-secondary" style={{ color: 'var(--danger)' }} onClick={() => void removeFromCart(idx)}>Remove</button>
                    </div>
                  </div>
                ))}
                <div style={{ marginTop: 18, display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12 }}>
                  <div>
                    <div>Subtotal: <strong>{formatINR(cartPricing.subtotalPaise)}</strong></div>
                    <div>Shipping: <strong>{cartPricing.shippingPaise === 0 ? 'FREE' : formatINR(cartPricing.shippingPaise)}</strong></div>
                    <div style={{ fontSize: '1.25rem', fontWeight: 800, marginTop: 4 }}>Total: {formatINR(cartPricing.totalPaise)}</div>
                  </div>
                  <button type="button" className="vk-btn-primary" onClick={() => setPage(user ? 'checkout' : 'auth')}>
                    {t('checkout')} →
                  </button>
                </div>
              </>
            )}
          </div>
        )}

        {/* CHECKOUT PAGE (Saved Multi-Address Picker + Indian CID Address + Wallet + Reward Points + UPI / COD / Razorpay / Cashfree) */}
        {!loading && page === 'checkout' && (() => {
          const savedAddrs = custDash?.addresses ?? [];
          const hasSaved = savedAddrs.length > 0;
          const isNewAddr = !hasSaved || selectedCheckoutAddrId === 'new';
          return (
          <form onSubmit={handleCheckoutSubmit} className="vk-grid-auto-lg">
            <div className="vk-panel">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 12 }}>
                <h3 style={{ margin: 0 }}>Delivery Address (CID)</h3>
                <button
                  type="button"
                  className="vk-btn-secondary"
                  onClick={() => { setCustTab('addresses'); setShowAddrForm(true); setEditingAddr(null); setPage('profile'); }}
                >
                  ⚙️ Manage Address Book ({savedAddrs.length})
                </button>
              </div>

              {hasSaved && (
                <div style={{ display: 'grid', gap: 10, marginBottom: 14 }}>
                  {savedAddrs.map((a) => {
                    const idStr = String(a.id);
                    const picked = selectedCheckoutAddrId === idStr;
                    return (
                      <div
                        key={idStr}
                        onClick={() => setSelectedCheckoutAddrId(idStr)}
                        style={{
                          padding: 12,
                          borderRadius: 12,
                          border: picked ? '2px solid var(--primary)' : '1px solid var(--border-color)',
                          background: picked ? 'var(--primary-light)' : 'var(--bg-primary)',
                          cursor: 'pointer',
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'flex-start',
                          gap: 10,
                        }}
                      >
                        <div style={{ display: 'flex', gap: 10, alignItems: 'flex-start' }}>
                          <input
                            type="radio"
                            name="checkoutSavedAddr"
                            checked={picked}
                            onChange={() => setSelectedCheckoutAddrId(idStr)}
                            style={{ marginTop: 4 }}
                          />
                          <div>
                            <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                              <span style={{ padding: '2px 8px', borderRadius: 999, background: 'var(--bg-secondary)', border: '1px solid var(--border-color)', fontSize: 11, fontWeight: 700 }}>
                                {String(a.label || 'Home')}
                              </span>
                              <strong>{String(a.recipient_name)}</strong>
                              {Boolean(a.is_default) && (
                                <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--success)' }}>★ Primary Delivery Address</span>
                              )}
                            </div>
                            <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: 4 }}>
                              {[a.door_no, a.street, a.line1, a.village_city || a.city, a.district, a.state].filter(Boolean).map(String).join(', ')} — <strong>PIN: {String(a.postal_code)}</strong>
                            </div>
                            <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                              📞 {String(a.contact_number || a.phone)} {a.landmark ? `• Landmark: ${String(a.landmark)}` : ''}
                            </div>
                          </div>
                        </div>
                        <button
                          type="button"
                          className="vk-btn-secondary"
                          onClick={(e) => {
                            e.stopPropagation();
                            setEditingAddr(a);
                            setShowAddrForm(true);
                            setCustTab('addresses');
                            setPage('profile');
                          }}
                        >
                          ✏️ Edit
                        </button>
                      </div>
                    );
                  })}

                  <button
                    type="button"
                    onClick={() => setSelectedCheckoutAddrId(isNewAddr && hasSaved ? String(savedAddrs[0].id) : 'new')}
                    style={{
                      textAlign: 'left',
                      padding: '10px 14px',
                      borderRadius: 12,
                      border: isNewAddr ? '2px solid var(--primary)' : '1.5px dashed var(--border-color)',
                      background: isNewAddr ? 'var(--primary-light)' : 'transparent',
                      color: 'var(--primary)',
                      fontWeight: 700,
                      cursor: 'pointer',
                    }}
                  >
                    {isNewAddr ? '✔ Entering a New Delivery Address' : '+ Add & Deliver to a New Address'}
                  </button>
                </div>
              )}

              {isNewAddr && (
                <>
                  <div className="vk-grid-2">
                    <div className="vk-input-group">
                      <label>Address Label *</label>
                      <select name="label" defaultValue="Home">
                        <option value="Home">Home</option>
                        <option value="Work">Work / Office</option>
                        <option value="Other">Other</option>
                      </select>
                    </div>
                    <div className="vk-input-group"><label>Recipient Name *</label><input name="recipientName" required defaultValue={user?.name || ''} /></div>
                    <div className="vk-input-group"><label>10-Digit Mobile *</label><input name="phone" required pattern="[6-9][0-9]{9}" placeholder="9876543210" /></div>
                    <div className="vk-input-group"><label>Door No</label><input name="doorNo" placeholder="4B" /></div>
                    <div className="vk-input-group"><label>Street</label><input name="street" placeholder="MG Road" /></div>
                    <div className="vk-input-group"><label>Post / Taluk</label><input name="postName" placeholder="Anna Salai PO" /></div>
                  </div>
                  <div className="vk-input-group"><label>Full Address Line 1 *</label><input name="line1" required placeholder="House/Flat No, Street Name" /></div>
                  <div className="vk-grid-2">
                    <div className="vk-input-group"><label>City / Village *</label><input name="city" required defaultValue="Chennai" /></div>
                    <div className="vk-input-group"><label>District</label><input name="district" defaultValue="Chennai" /></div>
                    <div className="vk-input-group"><label>State *</label><input name="state" required defaultValue="Tamil Nadu" /></div>
                    <div className="vk-input-group"><label>6-Digit PIN Code *</label><input name="postalCode" required pattern="[0-9]{6}" defaultValue="600001" /></div>
                  </div>
                  <div className="vk-input-group"><label>Nearby Landmark</label><input name="landmark" placeholder="Opposite Metro Station" /></div>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, fontWeight: 600, cursor: 'pointer', marginTop: 4 }}>
                    <input
                      type="checkbox"
                      checked={saveNewAddressOnCheckout}
                      onChange={(e) => setSaveNewAddressOnCheckout(e.target.checked)}
                    />
                    <span>Save this address to my account for future orders across all devices</span>
                  </label>
                </>
              )}
            </div>

            <div className="vk-panel">
              <h3 style={{ marginTop: 0 }}>Payment &amp; Discounts</h3>
              <div className="vk-input-group">
                <label>Promo / Coupon Code</label>
                <input value={couponCode} onChange={(e) => setCouponCode(e.target.value)} placeholder="VKSHOP10 or VANAKKAM100" />
              </div>

              {custDash && (
                <div style={{ background: 'var(--bg-tertiary)', padding: 12, borderRadius: 10, marginBottom: 14, fontSize: 13.5 }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', marginBottom: 6 }}>
                    <input type="checkbox" checked={useWallet} onChange={(e) => setUseWallet(e.target.checked)} />
                    <span>Apply Wallet Balance ({formatINR(custDash.walletBalancePaise)})</span>
                  </label>
                  {rewardSettings.enableRewards !== false && (
                    <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
                      <input type="checkbox" checked={useRewardPoints} onChange={(e) => setUseRewardPoints(e.target.checked)} />
                      <span>
                        Redeem Reward Points ({custDash.rewardPointsBalance} pts = {formatINR(custDash.rewardPointsBalance * Number(rewardSettings.pointValuePaise ?? 100))}, max {Number(rewardSettings.maxRedeemPercent ?? 100)}%)
                      </span>
                    </label>
                  )}
                </div>
              )}

              {(() => {
                const baseEnabledMethods = paymentMethods.length > 0
                  ? paymentMethods.filter((m) => m.enabled)
                  : [
                      { provider: 'direct_upi', enabled: true, mode: 'live', config: {} },
                      { provider: 'cod', enabled: true, mode: 'live', config: {} },
                    ];
                const pointValuePaise = Number(rewardSettings.pointValuePaise ?? 100);
                const maxRedeemPct = Number(rewardSettings.maxRedeemPercent ?? 100);
                const maxPtsPaise = rewardSettings.enableRewards === false
                  ? 0
                  : Math.min(
                      Math.round((cartPricing.totalPaise * maxRedeemPct) / 100),
                      (custDash?.rewardPointsBalance ?? 0) * pointValuePaise
                    );
                const walletCover = custDash?.walletBalancePaise ?? 0;
                const canPayFullWalletOrPoints =
                  Boolean(custDash) && walletCover + (rewardSettings.enableRewards === false ? 0 : maxPtsPaise) >= cartPricing.totalPaise;
                const enabledMethods = canPayFullWalletOrPoints
                  ? [...baseEnabledMethods, { provider: 'wallet_points', enabled: true, mode: 'live', config: {} }]
                  : baseEnabledMethods;
                const upiMethod = enabledMethods.find((m) => m.provider === 'direct_upi');
                const liveUpiId = String(upiMethod?.config?.upiId || '');
                const labelMap: Record<string, string> = {
                  direct_upi: 'Direct UPI QR + UTR Verification',
                  cod: 'Cash on Delivery (COD)',
                  razorpay: 'Razorpay (Cards, Netbanking, UPI)',
                  cashfree: 'Cashfree Payments',
                  wallet_points: 'Pay 100% with Wallet Balance & Reward Points',
                };
                return (
                  <>
                    <div className="vk-input-group">
                      <label>Payment Method</label>
                      {enabledMethods.length === 0 ? (
                        <div style={{ padding: 10, borderRadius: 8, background: '#fef2f2', color: '#991b1b', fontSize: 13 }}>
                          All checkout payment options are currently disabled by Admin. Please try again shortly.
                        </div>
                      ) : (
                        <select value={paymentMethod} onChange={(e) => setPaymentMethod(e.target.value as typeof paymentMethod)}>
                          {enabledMethods.map((m) => (
                            <option key={m.provider} value={m.provider}>
                              {labelMap[m.provider] || m.provider}
                            </option>
                          ))}
                        </select>
                      )}
                    </div>
                    {paymentMethod === 'direct_upi' && liveUpiId && (
                      <div style={{ padding: '10px 12px', borderRadius: 8, background: 'var(--bg-tertiary)', marginBottom: 12, fontSize: 13 }}>
                        All UPI payments go directly to VKSHOP Live Admin UPI ID: <strong><code>{liveUpiId}</code></strong>
                      </div>
                    )}
                    <div style={{ borderTop: '1px solid var(--border-color)', paddingTop: 12, marginBottom: 14 }}>
                      <div style={{ fontSize: 18, fontWeight: 800 }}>Order Total: {formatINR(cartPricing.totalPaise)}</div>
                      <small style={{ color: 'var(--text-muted)' }}>Server recalculates GST, coupons, wallet &amp; points authoritatively.</small>
                    </div>
                    <button type="submit" className="vk-btn-primary" style={{ width: '100%' }} disabled={enabledMethods.length === 0 || checkoutBusy}>
                      {checkoutBusy ? 'Placing Order...' : 'Place Order Now'}
                    </button>
                  </>
                );
              })()}
            </div>
          </form>
          );
        })()}

        {/* DIRECT UPI QR SUBMISSION */}
        {!loading && page === 'upi' && upiSession && (
          <div className="vk-panel" style={{ maxWidth: 520, margin: '0 auto', textAlign: 'center' }}>
            <h2 style={{ marginTop: 0 }}>Scan UPI QR &amp; Submit 12-Digit UTR</h2>
            {upiSession.orderNumber && <div style={{ fontSize: 13, color: 'var(--text-muted)', marginBottom: 6 }}>Order #{upiSession.orderNumber}</div>}
            <p>Amount: <strong>{upiSession.amountFormatted}</strong> • Admin Live UPI ID: <code>{upiSession.upiId}</code></p>
            {upiSession.instructions && <p style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>{upiSession.instructions}</p>}
            <div style={{ display: 'inline-block', padding: 14, background: '#fff', borderRadius: 12, border: '1px solid var(--border-color)' }} dangerouslySetInnerHTML={{ __html: upiSession.qrSvg }} />
            <div style={{ margin: '12px 0' }}><a href={upiSession.upiUri} style={{ color: 'var(--primary)', fontWeight: 700 }}>Open GPay / PhonePe / Paytm App →</a></div>
            <form onSubmit={handleUtrSubmit} style={{ textAlign: 'left', marginTop: 14 }}>
              <div className="vk-input-group"><label>12-Digit UTR / Reference Number *</label><input value={utrInput} onChange={(e) => setUtrInput(e.target.value)} required minLength={8} placeholder="412345678901" /></div>
              <div className="vk-input-group"><label>Notes (Optional)</label><input value={utrNote} onChange={(e) => setUtrNote(e.target.value)} placeholder="Paid from PhonePe" /></div>
              <button type="submit" className="vk-btn-primary" style={{ width: '100%' }} disabled={utrBusy}>
                {utrBusy ? '⏳ Submitting UTR...' : 'Submit UTR for Verification'}
              </button>
            </form>
          </div>
        )}

        {/* CUSTOMER ACCOUNT DASHBOARD (Sidebar layout matching customer/dashboard.html) */}
        {!loading && page === 'profile' && user && (
          <div className="vk-dashboard-layout">
            <aside className="vk-dashboard-sidebar">
              <div style={{ textAlign: 'center', marginBottom: '1.25rem' }}>
                <div style={{ width: 64, height: 64, borderRadius: '50%', background: 'var(--primary)', color: '#fff', display: 'grid', placeItems: 'center', fontSize: 26, fontWeight: 800, margin: '0 auto 8px' }}>
                  {user.name[0]?.toUpperCase()}
                </div>
                <strong style={{ display: 'block' }}>{user.name}</strong>
                <small style={{ color: 'var(--text-muted)' }}>Customer Account</small>
              </div>
              {(
                [
                  ['orders', '🛍️ My Orders'],
                  ['wallet', '💳 Wallet & History'],
                  ['rewards', '🏆 Reward Points'],
                  ['addresses', '📍 Saved Addresses (CID)'],
                  ['wishlist', '❤️ Wishlist'],
                  ['support', '🎧 Complaints & Support'],
                ] as Array<[CustomerTab, string]>
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  className={`vk-sidebar-btn ${custTab === id ? 'active' : ''}`}
                  onClick={() => {
                    setCustTab(id);
                    setPage('profile', true, { tab: id });
                  }}
                >
                  {label}
                </button>
              ))}
              <button
                type="button"
                className="vk-sidebar-btn"
                style={{ color: '#dc2626', fontWeight: 700, borderColor: 'rgba(220,38,38,0.3)' }}
                onClick={handleLogout}
              >
                🚪 Logout
              </button>
            </aside>

            <div>
              {custTab === 'orders' && (
                <div className="vk-panel">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 10 }}>
                    <h3 style={{ margin: 0 }}>My Orders ({orders.length})</h3>
                    {platformFeatures.enableReturns === false && (
                      <span style={{ padding: '4px 10px', borderRadius: 999, background: '#fef2f2', color: '#991b1b', fontSize: 12, fontWeight: 700, border: '1px solid #fecaca' }}>
                        🚫 Returns Currently Disabled by Admin
                      </span>
                    )}
                  </div>
                  {orders.length === 0 ? <p style={{ color: 'var(--text-muted)' }}>No orders yet.</p> : orders.map((o) => {
                    const rejReason =
                      (o.payment_rejection_reason && ['REJECTED', 'DISPUTED'].includes(String(o.payment_status || o.payment_verification_status))
                        ? `Payment ${String(o.payment_status)}: ${String(o.payment_rejection_reason)}`
                        : '') ||
                      (o.seller_decision_reason && String(o.order_status) === 'CANCELLED'
                        ? String(o.seller_decision_reason)
                        : '') ||
                      (o.return_status === 'Rejected' && o.return_admin_note
                        ? `Return Rejected: ${String(o.return_admin_note)}`
                        : '');
                    const returnsEnabled = platformFeatures.enableReturns !== false;
                    return (
                    <div
                      key={String(o.id)}
                      onClick={() => void openOrderDetail(String(o.id))}
                      style={{ borderBottom: '1px solid var(--border-color)', padding: '14px 10px', cursor: 'pointer', borderRadius: 10 }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
                        <div>
                          <strong style={{ color: 'var(--primary)' }}>#{String(o.order_number)} →</strong> — {formatINR(Number(o.total_paise))}
                          <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                            {formatIST(String(o.created_at))} • Stage: <strong>{String(o.delivery_stage || o.order_status)}</strong> • Tracking: {String(o.tracking_number || 'N/A')}
                          </div>
                          {Boolean(o.return_status) && (
                            <div style={{ fontSize: 12, color: 'var(--primary)', marginTop: 3 }}>
                              Return Status: <strong>{String(o.return_status)}</strong> ({String(o.return_reason || '')})
                            </div>
                          )}
                        </div>
                        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }} onClick={(e) => e.stopPropagation()}>
                          <StatusBadge status={String(o.payment_status)} />
                          <StatusBadge status={String(o.delivery_stage || o.order_status)} />
                          <button type="button" className="vk-btn-primary" onClick={() => void openOrderDetail(String(o.id))}>
                            View Order / Raise Complaint →
                          </button>
                          {o.payment_channel === 'direct_upi' && ['PENDING', 'REJECTED'].includes(String(o.payment_status)) && (
                            <button
                              type="button"
                              className="vk-btn-primary"
                              onClick={async () => {
                                try {
                                  await openUpiQrForOrder(String(o.id), Number(o.total_paise));
                                } catch (err) {
                                  setError(err instanceof Error ? err.message : 'Unable to open UPI QR');
                                }
                              }}
                            >
                              Pay UPI / Submit UTR
                            </button>
                          )}
                          <button
                            type="button"
                            className="vk-btn-secondary"
                            onClick={async () => {
                              const endLoad = beginGlobalLoading();
                              try {
                                const res = await vkRawFetch(`/api/v1/orders/${String(o.id)}/invoice?format=pdf`);
                                if (!res.ok) throw new Error(`Invoice download failed (HTTP ${res.status})`);
                                const blob = await res.blob();
                                const url = URL.createObjectURL(blob);
                                const a = document.createElement('a');
                                a.href = url;
                                a.download = `VKSHOP-Invoice-${String(o.order_number)}.pdf`;
                                a.click();
                                URL.revokeObjectURL(url);
                              } catch (err) {
                                setError(err instanceof Error ? err.message : 'Unable to download invoice');
                              } finally {
                                endLoad();
                              }
                            }}
                          >
                            Invoice PDF
                          </button>
                          {['CONFIRMED', 'PACKED', 'SHIPPED', 'DELIVERED'].includes(String(o.order_status)) && !o.return_status && (
                            <button
                              type="button"
                              className="vk-btn-secondary"
                              disabled={!returnsEnabled}
                              style={!returnsEnabled ? { opacity: 0.45, cursor: 'not-allowed' } : undefined}
                              title={!returnsEnabled ? 'Returns are currently disabled by Admin' : 'Request order return'}
                              onClick={async () => {
                                if (!returnsEnabled) return;
                                const reason = prompt('Reason for return request:');
                                if (!reason) return;
                                try {
                                  await apiFetch(`/api/v1/orders/${String(o.id)}/return`, {
                                    method: 'POST',
                                    headers: { 'Content-Type': 'application/json' },
                                    body: JSON.stringify({ reason }),
                                  });
                                  await loadCustomerDashboard();
                                  flashNotice('Return request submitted.');
                                } catch (err) {
                                  setError(err instanceof Error ? err.message : 'Return request failed');
                                }
                              }}
                            >
                              {returnsEnabled ? 'Return' : 'Returns Off'}
                            </button>
                          )}
                        </div>
                      </div>
                      {Boolean(rejReason) && (
                        <div style={{ marginTop: 8, padding: '8px 12px', borderRadius: 8, background: '#fef2f2', color: '#991b1b', border: '1px solid #fecaca', fontSize: 12.5, fontWeight: 600 }}>
                          ⚠️ Rejection / Cancellation Reason: {rejReason}
                        </div>
                      )}
                    </div>
                  );
                  })}

                  {selectedOrderDetail && (
                    <div style={{ marginTop: 18, padding: 16, borderRadius: 12, background: 'var(--bg-tertiary)', border: '1px solid var(--primary)' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                        <h4 style={{ margin: 0 }}>
                          {`Live Order #${String(selectedOrderDetail.order.order_number)} — Invoice & Status`}
                        </h4>
                        <button type="button" className="vk-btn-secondary" onClick={() => setSelectedOrderDetail(null)}>Close ✕</button>
                      </div>
                      {selectedOrderDetail && (
                        <>
                          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', fontSize: 13, marginBottom: 10 }}>
                            <span>Order: <strong>{String(selectedOrderDetail.order.order_status)}</strong></span>
                            <span>• Delivery Stage: <strong>{String(selectedOrderDetail.order.delivery_stage)}</strong></span>
                            <span>• Payment: <strong>{String(selectedOrderDetail.order.payment_status)}</strong></span>
                            <span>• Admin Verify: <strong>{String(selectedOrderDetail.order.admin_verified_status)}</strong></span>
                            <span>• Seller: <strong>{String(selectedOrderDetail.order.seller_acceptance_status)}</strong></span>
                          </div>
                          {(selectedOrderDetail.verification?.decision_reason || selectedOrderDetail.order.seller_decision_reason) && (
                            <div style={{ padding: '8px 12px', borderRadius: 8, background: '#fef2f2', color: '#991b1b', border: '1px solid #fecaca', fontSize: 12.5, fontWeight: 700, marginBottom: 10 }}>
                              ⚠️ Rejection / Decision Reason: {String(selectedOrderDetail.verification?.decision_reason || selectedOrderDetail.order.seller_decision_reason)}
                            </div>
                          )}
                          <div style={{ marginBottom: 10 }}>
                            <strong style={{ fontSize: 12.5 }}>Live Chronological Timeline:</strong>
                            {selectedOrderDetail.history.map((h) => (
                              <div key={String(h.id)} style={{ fontSize: 12, padding: '4px 0', borderBottom: '1px dashed var(--border-color)' }}>
                                <strong>{String(h.to_status)}</strong> — {String(h.note || 'Updated')} ({formatIST(String(h.created_at))})
                              </div>
                            ))}
                          </div>
                          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                            <button
                              type="button"
                              className="vk-btn-primary"
                              onClick={async () => {
                                const res = await vkRawFetch(`/api/v1/orders/${String(selectedOrderDetail.order.id)}/invoice?format=html`);
                                if (!res.ok) return;
                                const html = await res.text();
                                const blob = new Blob([html], { type: 'text/html' });
                                window.open(URL.createObjectURL(blob), '_blank', 'noopener,noreferrer');
                              }}
                            >
                              View Live HTML Invoice ↗
                            </button>
                          </div>
                        </>
                      )}
                    </div>
                  )}
                </div>
              )}

              {custTab === 'wallet' && custDash && (
                <div style={{ display: 'grid', gap: 16 }}>
                  <div className="vk-panel">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
                      <div>
                        <h3 style={{ margin: 0 }}>VKSHOP Wallet — Balance: <span style={{ color: 'var(--success)' }}>{formatINR(custDash.walletBalancePaise)}</span></h3>
                        <small style={{ color: 'var(--text-muted)' }}>Add money using the live Admin UPI QR &amp; UTR verification. Balance credits right after Payment Verifier approval.</small>
                      </div>
                    </div>

                    <form onSubmit={handleWalletTopupStart} style={{ marginTop: 14, padding: 14, borderRadius: 12, background: 'var(--bg-tertiary)', border: '1px solid var(--border-color)' }}>
                      <strong style={{ display: 'block', marginBottom: 8 }}>+ Add Money to Wallet (Live Admin UPI QR)</strong>
                      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 10 }}>
                        {['100', '500', '1000', '2000'].map((amt) => (
                          <button key={amt} type="button" className="vk-btn-secondary" onClick={() => setTopupRupees(amt)}>
                            +₹{amt}
                          </button>
                        ))}
                      </div>
                      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
                        <input
                          type="number"
                          min={10}
                          max={100000}
                          step={1}
                          required
                          value={topupRupees}
                          onChange={(e) => setTopupRupees(e.target.value)}
                          placeholder="Amount in ₹"
                          style={{ width: 150 }}
                        />
                        <button type="submit" className="vk-btn-primary" disabled={topupBusy}>
                          {topupBusy ? 'Generating Admin UPI QR...' : `Pay ₹${topupRupees || '0'} via Admin UPI QR →`}
                        </button>
                      </div>
                    </form>
                  </div>

                  {(custDash.walletTopups ?? []).length > 0 && (
                    <div className="vk-panel">
                      <h4 style={{ marginTop: 0 }}>Wallet Top-Up Requests &amp; Verifier Status ({custDash.walletTopups!.length})</h4>
                      {custDash.walletTopups!.map((wt) => (
                        <div key={String(wt.id)} style={{ padding: '10px 0', borderBottom: '1px solid var(--border-color)' }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                            <div>
                              <strong>#{String(wt.order_number)}</strong> — {formatINR(Number(wt.total_paise))}
                              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                                {formatIST(String(wt.created_at))} {wt.utr_number && !String(wt.utr_number).startsWith('AWAITING') ? `• UTR: ${String(wt.utr_number)}` : ''}
                              </div>
                            </div>
                            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                              <StatusBadge status={String(wt.verification_status || wt.payment_status)} />
                              {['PENDING', 'REJECTED'].includes(String(wt.payment_status)) && (
                                <button
                                  type="button"
                                  className="vk-btn-primary"
                                  onClick={() => void openUpiQrForOrder(String(wt.id), Number(wt.total_paise)).catch((err) => setError(err instanceof Error ? err.message : 'Unable to open UPI QR'))}
                                >
                                  Pay QR / Submit UTR
                                </button>
                              )}
                            </div>
                          </div>
                          {Boolean(wt.decision_reason) && ['REJECTED', 'DISPUTED'].includes(String(wt.verification_status || wt.payment_status)) && (
                            <div style={{ marginTop: 6, padding: '6px 10px', borderRadius: 8, background: '#fef2f2', color: '#991b1b', fontSize: 12.5, fontWeight: 600 }}>
                              ⚠️ Rejected Reason: {String(wt.decision_reason)}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="vk-panel">
                    <h4 style={{ marginTop: 0 }}>Wallet Ledger History</h4>
                    {custDash.walletTransactions.length === 0 ? (
                      <p style={{ color: 'var(--text-muted)' }}>No wallet transactions yet.</p>
                    ) : (
                      custDash.walletTransactions.map((w) => (
                        <div key={String(w.id)} style={{ padding: '8px 0', borderBottom: '1px solid var(--border-color)', display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                          <span>{String(w.description)} <small style={{ color: 'var(--text-muted)' }}>({formatIST(String(w.created_at))})</small></span>
                          <strong style={{ color: w.tx_type === 'credit' ? 'var(--success)' : 'var(--danger)' }}>
                            {w.tx_type === 'credit' ? '+' : '-'}{formatINR(Number(w.amount_paise))}
                          </strong>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              )}

              {custTab === 'rewards' && custDash && (
                <div className="vk-panel">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
                    <h3 style={{ margin: 0 }}>
                      Reward Points — Balance: {custDash.rewardPointsBalance} pts ({formatINR(custDash.rewardPointsBalance * Number(rewardSettings.pointValuePaise ?? 100))})
                    </h3>
                    <button type="button" className="vk-btn-primary" onClick={() => setPage('shop')}>
                      🛍️ Buy Products with Points →
                    </button>
                  </div>
                  <p style={{ fontSize: 13, color: 'var(--text-muted)' }}>
                    {rewardSettings.enableRewards === false
                      ? 'Reward Points redemption/earning is currently paused by Admin.'
                      : `Earn ${Number(rewardSettings.pointsPer100Inr ?? 10)} pts per ₹100 spent. 1 Point = ${formatINR(Number(rewardSettings.pointValuePaise ?? 100))} (up to ${Number(rewardSettings.maxRedeemPercent ?? 100)}% of order value at checkout)!`}
                  </p>
                  {custDash.rewardTransactions.map((r) => (
                    <div key={String(r.id)} style={{ padding: '8px 0', borderBottom: '1px solid var(--border-color)', display: 'flex', justifyContent: 'space-between' }}>
                      <span>{String(r.description)} <small style={{ color: 'var(--text-muted)' }}>({formatIST(String(r.created_at))})</small></span>
                      <strong style={{ color: r.tx_type === 'credit' ? 'var(--success)' : 'var(--danger)' }}>
                        {r.tx_type === 'credit' ? '+' : '-'}{String(r.points)} pts
                      </strong>
                    </div>
                  ))}
                </div>
              )}

              {custTab === 'addresses' && custDash && (
                <div className="vk-panel">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10, marginBottom: 14 }}>
                    <div>
                      <h3 style={{ margin: 0 }}>Saved Delivery Addresses (CID) ({custDash.addresses.length})</h3>
                      <small style={{ color: 'var(--text-muted)' }}>Add multiple addresses, edit anytime, or pick one directly for checkout across all your devices.</small>
                    </div>
                    <button
                      type="button"
                      className="vk-btn-primary"
                      onClick={() => {
                        setEditingAddr(null);
                        setShowAddrForm((v) => !v);
                      }}
                    >
                      {showAddrForm && !editingAddr ? 'Close Form ✕' : '+ Add New Address'}
                    </button>
                  </div>

                  {showAddrForm && (
                    <form
                      key={String(editingAddr?.id || 'new-addr')}
                      onSubmit={saveAddressForm}
                      style={{ padding: 16, borderRadius: 14, background: 'var(--bg-tertiary)', border: '1px solid var(--border-color)', marginBottom: 16 }}
                    >
                      <h4 style={{ marginTop: 0, marginBottom: 10 }}>
                        {editingAddr?.id ? `Edit "${String(editingAddr.label || 'Saved')}" Address` : 'Add New Delivery Address'}
                      </h4>
                      <div className="vk-grid-2">
                        <div className="vk-input-group">
                          <label>Label *</label>
                          <select name="label" defaultValue={String(editingAddr?.label || 'Home')}>
                            <option value="Home">Home</option>
                            <option value="Work">Work / Office</option>
                            <option value="Parents">Parents / Family</option>
                            <option value="Other">Other</option>
                          </select>
                        </div>
                        <div className="vk-input-group">
                          <label>Recipient Name *</label>
                          <input name="recipientName" required defaultValue={String(editingAddr?.recipient_name || user?.name || '')} />
                        </div>
                        <div className="vk-input-group">
                          <label>10-Digit Mobile *</label>
                          <input name="phone" required pattern="[6-9][0-9]{9}" defaultValue={String(editingAddr?.contact_number || editingAddr?.phone || '')} placeholder="9876543210" />
                        </div>
                        <div className="vk-input-group">
                          <label>Door No</label>
                          <input name="doorNo" defaultValue={String(editingAddr?.door_no || '')} placeholder="4B" />
                        </div>
                        <div className="vk-input-group">
                          <label>Street</label>
                          <input name="street" defaultValue={String(editingAddr?.street || '')} placeholder="MG Road" />
                        </div>
                        <div className="vk-input-group">
                          <label>Post Name</label>
                          <input name="postName" defaultValue={String(editingAddr?.post_name || '')} placeholder="Anna Salai PO" />
                        </div>
                      </div>
                      <div className="vk-input-group">
                        <label>Full Address Line 1 *</label>
                        <input name="line1" required defaultValue={String(editingAddr?.line1 || '')} placeholder="Flat / Building, Street" />
                      </div>
                      <div className="vk-grid-2">
                        <div className="vk-input-group">
                          <label>Taluk Name</label>
                          <input name="talukName" defaultValue={String(editingAddr?.taluk_name || '')} placeholder="Egmore" />
                        </div>
                        <div className="vk-input-group">
                          <label>Village / City *</label>
                          <input name="city" required defaultValue={String(editingAddr?.village_city || editingAddr?.city || '')} placeholder="Chennai" />
                        </div>
                        <div className="vk-input-group">
                          <label>District</label>
                          <input name="district" defaultValue={String(editingAddr?.district || '')} placeholder="Chennai" />
                        </div>
                        <div className="vk-input-group">
                          <label>State *</label>
                          <input name="state" required defaultValue={String(editingAddr?.state || 'Tamil Nadu')} />
                        </div>
                        <div className="vk-input-group">
                          <label>6-Digit PIN Code *</label>
                          <input name="postalCode" required pattern="[0-9]{6}" defaultValue={String(editingAddr?.postal_code || '')} placeholder="600001" />
                        </div>
                        <div className="vk-input-group">
                          <label>Nearby Landmark</label>
                          <input name="landmark" defaultValue={String(editingAddr?.landmark || '')} placeholder="Near Metro Station" />
                        </div>
                      </div>
                      <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, fontWeight: 600, marginBottom: 12, cursor: 'pointer' }}>
                        <input type="checkbox" name="isDefault" defaultChecked={Boolean(editingAddr?.is_default) || custDash.addresses.length === 0} />
                        <span>Set as Default Delivery Address</span>
                      </label>
                      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                        <button type="submit" className="vk-btn-primary" disabled={addrBusy}>
                          {addrBusy ? 'Saving...' : editingAddr?.id ? 'Save Changes' : 'Save Address'}
                        </button>
                        <button
                          type="button"
                          className="vk-btn-secondary"
                          onClick={() => { setShowAddrForm(false); setEditingAddr(null); }}
                        >
                          Cancel
                        </button>
                      </div>
                    </form>
                  )}

                  {custDash.addresses.length === 0 ? (
                    <p style={{ color: 'var(--text-muted)' }}>No saved addresses yet. Click "+ Add New Address" above to save your delivery addresses.</p>
                  ) : (
                    custDash.addresses.map((a) => (
                      <div key={String(a.id)} style={{ padding: 14, borderRadius: 12, border: a.is_default ? '2px solid var(--primary)' : '1px solid var(--border-color)', marginBottom: 10, display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
                        <div>
                          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                            <span style={{ padding: '2px 9px', borderRadius: 999, background: 'var(--bg-tertiary)', fontSize: 11.5, fontWeight: 700 }}>{String(a.label || 'Home')}</span>
                            <strong>{String(a.recipient_name)}</strong>
                            {Boolean(a.is_default) && <StatusBadge status="DEFAULT" />}
                          </div>
                          <div style={{ fontSize: 13.5, color: 'var(--text-secondary)', marginTop: 4 }}>
                            {[a.door_no, a.street, a.line1, a.village_city || a.city, a.post_name, a.taluk_name, a.district, a.state].filter(Boolean).map(String).join(', ')} — <strong>PIN: {String(a.postal_code)}</strong>
                          </div>
                          <div style={{ fontSize: 12.5, color: 'var(--text-muted)', marginTop: 2 }}>
                            📞 {String(a.contact_number || a.phone)} {a.landmark ? `• Landmark: ${String(a.landmark)}` : ''}
                          </div>
                        </div>
                        <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                          {cart.length > 0 && (
                            <button
                              type="button"
                              className="vk-btn-primary"
                              onClick={() => {
                                setSelectedCheckoutAddrId(String(a.id));
                                setPage('checkout');
                              }}
                            >
                              Deliver Here →
                            </button>
                          )}
                          <button
                            type="button"
                            className="vk-btn-secondary"
                            onClick={() => {
                              setEditingAddr(a);
                              setShowAddrForm(true);
                            }}
                          >
                            ✏️ Edit
                          </button>
                          {!a.is_default && (
                            <button type="button" className="vk-btn-secondary" disabled={addrBusy} onClick={() => void makeDefaultAddress(String(a.id))}>
                              ⭐ Make Default
                            </button>
                          )}
                          <button
                            type="button"
                            className="vk-btn-secondary"
                            style={{ color: 'var(--danger)' }}
                            disabled={addrBusy}
                            onClick={() => void deleteSavedAddress(String(a.id))}
                          >
                            🗑️ Delete
                          </button>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              )}

              {custTab === 'wishlist' && (
                <div className="vk-panel">
                  <h3 style={{ marginTop: 0 }}>My Wishlist ({wishlistIds.length})</h3>
                  <div className="vk-grid">{products.filter((p) => wishlistIds.includes(p.id)).map(renderProductCard)}</div>
                </div>
              )}

              {custTab === 'support' && (
                <div className="vk-panel">
                  <h3 style={{ marginTop: 0 }}>Complaints &amp; Support Tickets</h3>
                  <form
                    onSubmit={async (e) => {
                      e.preventDefault();
                      setError(null);
                      const form = e.currentTarget;
                      const fd = new FormData(form);
                      try {
                        await apiFetch('/api/v1/customers/complaints', {
                          method: 'POST',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ subject: String(fd.get('subject')), description: String(fd.get('description')) }),
                        });
                        form.reset();
                        await loadCustomerDashboard();
                        flashNotice('Complaint submitted to VKShop Admin.');
                      } catch (err) {
                        setError(err instanceof Error ? err.message : 'Failed to raise complaint');
                      }
                    }}
                    style={{ marginBottom: 16 }}
                  >
                    <div className="vk-input-group"><label>Subject *</label><input name="subject" required /></div>
                    <div className="vk-input-group"><label>Description *</label><textarea name="description" rows={2} required /></div>
                    <button type="submit" className="vk-btn-primary">Raise Complaint</button>
                  </form>
                  {(custDash?.complaints ?? []).map((c) => (
                    <div key={String(c.id)} style={{ padding: '10px 0', borderBottom: '1px solid var(--border-color)' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
                        <strong>{String(c.subject)}</strong>
                        <StatusBadge status={String(c.status)} />
                      </div>
                      {Boolean(c.order_number || c.store_name) && (
                        <div style={{ fontSize: 12, color: 'var(--primary)', fontWeight: 600 }}>
                          {c.order_number ? `Order #${String(c.order_number)} ` : ''}{c.store_name ? `• Store: ${String(c.store_name)}` : ''}
                        </div>
                      )}
                      <div style={{ fontSize: 13, marginTop: 4 }}>{String(c.description)}</div>
                      {Boolean(c.warning_message) && (
                        <div style={{ marginTop: 6, padding: '6px 10px', borderRadius: 8, background: '#fff7ed', color: '#9a3412', fontSize: 12.5 }}>
                          <strong>Admin Warning:</strong> {String(c.warning_message)}
                          {c.admin_details ? <div>Details: {String(c.admin_details)}</div> : null}
                        </div>
                      )}
                      {Boolean(c.seller_reply) && (
                        <div style={{ marginTop: 6, padding: '6px 10px', borderRadius: 8, background: '#ecfdf5', color: '#065f46', fontSize: 12.5 }}>
                          <strong>Seller Reply:</strong> {String(c.seller_reply)}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {/* STANDALONE FLIPKART/AMAZON-STYLE ORDER DETAIL PAGE + RAISE COMPLAINT */}
        {!loading && page === 'order_detail' && (
          <div style={{ maxWidth: 960, margin: '0 auto', display: 'grid', gap: 16 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
              <button
                type="button"
                className="vk-btn-secondary"
                onClick={() => {
                  setCustTab('orders');
                  setPage('profile');
                }}
              >
                ← Back to My Orders
              </button>
              {selectedOrderDetail && (
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="vk-btn-secondary"
                    onClick={async () => {
                      const res = await vkRawFetch(`/api/v1/orders/${String(selectedOrderDetail.order.id)}/invoice?format=pdf`);
                      if (!res.ok) return;
                      const blob = await res.blob();
                      const url = URL.createObjectURL(blob);
                      const a = document.createElement('a');
                      a.href = url;
                      a.download = `VKSHOP-Invoice-${String(selectedOrderDetail.order.order_number)}.pdf`;
                      a.click();
                      URL.revokeObjectURL(url);
                    }}
                  >
                    ⬇ Invoice PDF
                  </button>
                  <button
                    type="button"
                    className="vk-btn-primary"
                    onClick={async () => {
                      const res = await vkRawFetch(`/api/v1/orders/${String(selectedOrderDetail.order.id)}/invoice?format=html`);
                      if (!res.ok) return;
                      const html = await res.text();
                      const blob = new Blob([html], { type: 'text/html' });
                      window.open(URL.createObjectURL(blob), '_blank', 'noopener,noreferrer');
                    }}
                  >
                    View Live HTML Invoice ↗
                  </button>
                </div>
              )}
            </div>

            {!selectedOrderDetail && orderDetailLoading ? (
              <LoadingPanel />
            ) : !selectedOrderDetail ? (
              <div className="vk-panel"><p>Order details unavailable.</p></div>
            ) : (() => {
              const ord = selectedOrderDetail.order;
              const ordId = String(ord.id);
              const ordNum = String(ord.order_number);
              const stageSteps = ['PLACED', 'PAID', 'CONFIRMED', 'PACKED', 'SHIPPED', 'OUT_FOR_DELIVERY', 'DELIVERED'];
              const curStage = String(ord.delivery_stage || ord.order_status || 'PLACED');
              const curIdx = stageSteps.indexOf(curStage);
              let shippingAddr: Record<string, string> = {};
              try {
                shippingAddr = ord.shipping_address_json ? (JSON.parse(String(ord.shipping_address_json)) as Record<string, string>) : {};
              } catch {
                shippingAddr = {};
              }
              const rejReason =
                selectedOrderDetail.verification?.decision_reason ||
                ord.seller_decision_reason ||
                ord.payment_rejection_reason;
              const orderComplaints = (custDash?.complaints ?? []).filter((c) => String(c.order_id || '') === ordId);
              const returnsEnabled = platformFeatures.enableReturns !== false;
              return (
                <>
                  <div className="vk-panel">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: 10 }}>
                      <div>
                        <h2 style={{ margin: '0 0 4px' }}>Order #{ordNum}</h2>
                        <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>
                          Placed on {formatIST(String(ord.created_at))} • Total: <strong>{formatINR(Number(ord.total_paise))}</strong> • Tracking: <code>{String(ord.tracking_number || 'Pending')}</code>
                        </div>
                      </div>
                      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                        <StatusBadge status={String(ord.payment_status)} />
                        <StatusBadge status={curStage} />
                      </div>
                    </div>

                    {Boolean(rejReason) && (
                      <div style={{ marginTop: 12, padding: '10px 14px', borderRadius: 10, background: '#fef2f2', color: '#991b1b', border: '1px solid #fecaca', fontWeight: 700, fontSize: 13 }}>
                        ⚠️ Reason / Rejection Note: {String(rejReason)}
                      </div>
                    )}

                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(95px, 1fr))', gap: 8, marginTop: 16 }}>
                      {stageSteps.map((step, idx) => {
                        const done = curIdx >= idx && curStage !== 'CANCELLED';
                        return (
                          <div
                            key={step}
                            style={{
                              padding: '8px 6px',
                              borderRadius: 10,
                              textAlign: 'center',
                              fontSize: 11.5,
                              fontWeight: 700,
                              background: done ? 'var(--primary-light)' : 'var(--bg-tertiary)',
                              color: done ? 'var(--primary)' : 'var(--text-muted)',
                              border: done ? '1.5px solid var(--primary)' : '1px solid var(--border-color)',
                            }}
                          >
                            {done ? '✔ ' : ''}{step.replace(/_/g, ' ')}
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  <div className="vk-grid-2">
                    <div className="vk-panel">
                      <h4 style={{ marginTop: 0 }}>Ordered Items ({selectedOrderDetail.items.length})</h4>
                      {selectedOrderDetail.items.map((it) => (
                        <div key={String(it.id)} style={{ padding: '8px 0', borderBottom: '1px solid var(--border-color)', display: 'flex', justifyContent: 'space-between', gap: 10 }}>
                          <div>
                            <strong>{String(it.title_snapshot)}</strong>
                            <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                              SKU: {String(it.sku)} • Qty: {String(it.quantity)} {it.seller_name ? `• Store: ${String(it.seller_name)}` : ''}
                            </div>
                          </div>
                          <strong>{formatINR(Number(it.line_total_paise))}</strong>
                        </div>
                      ))}
                      <div style={{ marginTop: 12, fontSize: 13.5, display: 'grid', gap: 4 }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between' }}><span>Subtotal:</span><span>{formatINR(Number(ord.subtotal_paise || 0))}</span></div>
                        <div style={{ display: 'flex', justifyContent: 'space-between' }}><span>GST:</span><span>{formatINR(Number(ord.tax_paise || 0))}</span></div>
                        <div style={{ display: 'flex', justifyContent: 'space-between' }}><span>Shipping:</span><span>{formatINR(Number(ord.shipping_paise || 0))}</span></div>
                        {Number(ord.wallet_used_paise || 0) > 0 && (
                          <div style={{ display: 'flex', justifyContent: 'space-between', color: 'var(--success)' }}><span>Wallet Used:</span><span>-{formatINR(Number(ord.wallet_used_paise))}</span></div>
                        )}
                        {Number(ord.reward_points_used || 0) > 0 && (
                          <div style={{ display: 'flex', justifyContent: 'space-between', color: 'var(--success)' }}><span>Reward Points Redeemed:</span><span>-{String(ord.reward_points_used)} pts</span></div>
                        )}
                        <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 800, borderTop: '1px solid var(--border-color)', paddingTop: 6 }}>
                          <span>Net Total:</span><span>{formatINR(Number(ord.total_paise))}</span>
                        </div>
                      </div>
                    </div>

                    <div className="vk-panel">
                      <h4 style={{ marginTop: 0 }}>Delivery Address (CID) &amp; Payment</h4>
                      <div style={{ fontSize: 13.5, color: 'var(--text-secondary)', lineHeight: 1.5 }}>
                        <div><strong>{shippingAddr.recipientName || String(ord.customer_name || '')}</strong></div>
                        <div>{[shippingAddr.doorNo, shippingAddr.street, shippingAddr.line1, shippingAddr.line2].filter(Boolean).join(', ')}</div>
                        <div>{[shippingAddr.villageCity || shippingAddr.city, shippingAddr.postName, shippingAddr.talukName, shippingAddr.district, shippingAddr.state].filter(Boolean).join(', ')}</div>
                        <div>PIN: <strong>{shippingAddr.postalCode || 'N/A'}</strong> • 📞 {shippingAddr.contactNumber || shippingAddr.phone || 'N/A'}</div>
                      </div>
                      <div style={{ marginTop: 12, paddingTop: 10, borderTop: '1px solid var(--border-color)', fontSize: 13 }}>
                        <div>Method: <strong>{String(ord.payment_channel || '').toUpperCase()}</strong></div>
                        <div>Admin Verification: <strong>{String(ord.admin_verified_status)}</strong></div>
                        <div>Seller Acceptance: <strong>{String(ord.seller_acceptance_status)}</strong></div>
                        {Boolean(selectedOrderDetail.verification?.utr_number) && (
                          <div>UTR / Ref: <code>{String(selectedOrderDetail.verification?.utr_number)}</code></div>
                        )}
                      </div>
                      {['CONFIRMED', 'PACKED', 'SHIPPED', 'DELIVERED'].includes(String(ord.order_status)) && !ord.return_status && (
                        <button
                          type="button"
                          className="vk-btn-secondary"
                          disabled={!returnsEnabled}
                          style={{ marginTop: 12, ...(!returnsEnabled ? { opacity: 0.45, cursor: 'not-allowed' } : {}) }}
                          onClick={async () => {
                            if (!returnsEnabled) return;
                            const reason = prompt('Reason for return request:');
                            if (!reason) return;
                            try {
                              await apiFetch(`/api/v1/orders/${ordId}/return`, {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ reason }),
                              });
                              await Promise.all([loadCustomerDashboard(), openOrderDetail(ordId)]);
                              flashNotice('Return request submitted.');
                            } catch (err) {
                              setError(err instanceof Error ? err.message : 'Return failed');
                            }
                          }}
                        >
                          {returnsEnabled ? '↩️ Request Order Return' : '🚫 Returns Off'}
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="vk-panel">
                    <h4 style={{ marginTop: 0 }}>Live Chronological Order Timeline</h4>
                    {selectedOrderDetail.history.map((h) => (
                      <div key={String(h.id)} style={{ fontSize: 13, padding: '6px 0', borderBottom: '1px dashed var(--border-color)', display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
                        <span><strong>{String(h.to_status)}</strong> — {String(h.note || 'Updated')}</span>
                        <small style={{ color: 'var(--text-muted)' }}>{formatIST(String(h.created_at))}</small>
                      </div>
                    ))}
                  </div>

                  <div className="vk-panel" style={{ borderColor: '#f59e0b' }}>
                    <h3 style={{ marginTop: 0 }}>⚖️ Raise Complaint About Order #{ordNum}</h3>
                    <p style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: 0 }}>
                      Your complaint goes directly to the concern <strong>Seller</strong> and <strong>VKSHOP Super Admin</strong>. Admin can send an official warning with details and the Seller can respond here.
                    </p>
                    <form
                      onSubmit={async (e) => {
                        e.preventDefault();
                        if (!orderCompSubject.trim() || !orderCompDesc.trim()) return;
                        setOrderCompBusy(true);
                        setError(null);
                        try {
                          await apiFetch('/api/v1/customers/complaints', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                              orderId: ordId,
                              orderNumber: ordNum,
                              sellerId: ord.seller_id ? String(ord.seller_id) : undefined,
                              subject: orderCompSubject.trim(),
                              description: orderCompDesc.trim(),
                            }),
                          });
                          setOrderCompSubject('');
                          setOrderCompDesc('');
                          await loadCustomerDashboard();
                          flashNotice('Complaint submitted to Seller & Admin with live WhatsApp notice!');
                        } catch (err) {
                          setError(err instanceof Error ? err.message : 'Failed to raise complaint');
                        } finally {
                          setOrderCompBusy(false);
                        }
                      }}
                    >
                      <div className="vk-input-group">
                        <label>Issue / Complaint Subject *</label>
                        <input
                          required
                          value={orderCompSubject}
                          onChange={(e) => setOrderCompSubject(e.target.value)}
                          placeholder="e.g. Damaged item / Wrong product / Delayed delivery"
                        />
                      </div>
                      <div className="vk-input-group">
                        <label>Detailed Description *</label>
                        <textarea
                          rows={3}
                          required
                          value={orderCompDesc}
                          onChange={(e) => setOrderCompDesc(e.target.value)}
                          placeholder="Describe your order issue clearly for the Seller & Admin..."
                        />
                      </div>
                      <button type="submit" className="vk-btn-primary" disabled={orderCompBusy}>
                        {orderCompBusy ? 'Submitting...' : 'Submit Order Complaint to Seller & Admin'}
                      </button>
                    </form>

                    {orderComplaints.length > 0 && (
                      <div style={{ marginTop: 16, borderTop: '1px solid var(--border-color)', paddingTop: 12 }}>
                        <h4 style={{ marginTop: 0 }}>Order Complaints &amp; Responses ({orderComplaints.length})</h4>
                        {orderComplaints.map((c) => (
                          <div key={String(c.id)} style={{ padding: 12, borderRadius: 10, border: '1px solid var(--border-color)', marginBottom: 8 }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
                              <strong>{String(c.subject)}</strong>
                              <StatusBadge status={String(c.status)} />
                            </div>
                            <p style={{ margin: '6px 0', fontSize: 13 }}>{String(c.description)}</p>
                            {Boolean(c.warning_message) && (
                              <div style={{ padding: '6px 10px', borderRadius: 8, background: '#fff7ed', color: '#9a3412', fontSize: 12.5, marginBottom: 6 }}>
                                <strong>⚠️ Admin Warning to Seller:</strong> {String(c.warning_message)}
                                {c.admin_details ? <div>Details: {String(c.admin_details)}</div> : null}
                              </div>
                            )}
                            {Boolean(c.seller_reply) && (
                              <div style={{ padding: '6px 10px', borderRadius: 8, background: '#ecfdf5', color: '#065f46', fontSize: 12.5 }}>
                                <strong>💬 Seller Reply:</strong> {String(c.seller_reply)} {c.seller_replied_at ? `(${formatIST(String(c.seller_replied_at))})` : ''}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </>
              );
            })()}
          </div>
        )}

        {/* PUBLIC SELLERS DIRECTORY */}
        {!loading && page === 'stores' && (
          <div className="vk-panel">
            <h2 style={{ marginTop: 0 }}>Verified Sellers &amp; Stores on VKSHOP ({stores.length})</h2>
            <p style={{ color: 'var(--text-secondary)', marginTop: 0 }}>Click any seller store to browse and buy products directly from their shop.</p>
            <div className="vk-grid-auto">
              {stores.map((s) => (
                <div
                  key={String(s.id)}
                  className="vk-stat-card"
                  onClick={() => void openStore(String(s.id))}
                  style={{ cursor: 'pointer', display: 'flex', flexDirection: 'column', justifyContent: 'space-between', gap: 10 }}
                >
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 8 }}>
                      <img
                        src={resolveStoreLogoUrl(s.logo_key, resolveApiUrl)}
                        onError={(e) => {
                          e.currentTarget.src = '/vkshop-logo.jpg';
                        }}
                        alt={String(s.store_name)}
                        style={{ width: 48, height: 48, borderRadius: 12, objectFit: 'cover', border: '1px solid var(--border-color)' }}
                      />
                      <div>
                        <h4 style={{ margin: 0 }}>{String(s.store_name)}</h4>
                        <small style={{ color: 'var(--success)', fontWeight: 700 }}>
                          ✔ Approved Seller • {Number(s.productCount ?? products.filter((p) => (p.seller_id || 'store-vkshop-official') === String(s.id)).length)} Products
                        </small>
                      </div>
                    </div>
                    <p style={{ fontSize: 13, color: 'var(--text-secondary)', margin: '0 0 8px' }}>{String(s.description || 'Verified VKShop Partner Seller')}</p>
                    <small style={{ color: 'var(--text-muted)' }}>📍 {String(s.store_address || 'India')}</small>
                  </div>
                  <button type="button" className="vk-btn-primary" style={{ width: '100%' }}>
                    Browse Store Products →
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* SELLER STORE SHOWCASE PAGE */}
        {!loading && page === 'store' && (
          <div>
            {!selectedStore && storeLoading ? (
              <LoadingPanel />
            ) : selectedStore ? (() => {
              const displayedStoreProducts = storeProducts
                .filter((p) => {
                  if (storeCatFilter !== 'all' && p.category_name_en !== storeCatFilter) {
                    const catObj = categories.find((c) => c.slug === storeCatFilter || c.id === storeCatFilter);
                    if (catObj && p.category_name_en !== catObj.name_en) return false;
                  }
                  return true;
                })
                .sort((a, b) => {
                  if (storeSortBy === 'price_asc') return a.price_paise - b.price_paise;
                  if (storeSortBy === 'price_desc') return b.price_paise - a.price_paise;
                  if (storeSortBy === 'rating') return b.rating_avg_bps - a.rating_avg_bps;
                  return b.is_featured - a.is_featured || b.rating_avg_bps - a.rating_avg_bps;
                });
              const storeCatNames = Array.from(new Set(storeProducts.map((p) => p.category_name_en).filter(Boolean)));
              return (
                <>
                  <div className="vk-panel" style={{ marginBottom: 18 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 14 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
                        <img
                          src={resolveStoreLogoUrl(selectedStore.logo_key, resolveApiUrl)}
                          onError={(e) => {
                            e.currentTarget.src = '/vkshop-logo.jpg';
                          }}
                          alt={String(selectedStore.store_name)}
                          style={{ width: 72, height: 72, borderRadius: 16, objectFit: 'cover', border: '1px solid var(--border-color)' }}
                        />
                        <div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                            <h2 style={{ margin: 0 }}>{String(selectedStore.store_name)}</h2>
                            <StatusBadge status="APPROVED" />
                          </div>
                          <p style={{ margin: '4px 0', color: 'var(--text-secondary)', fontSize: 13.5 }}>
                            {String(selectedStore.description || 'Verified Marketplace Store on VKSHOP')}
                          </p>
                          <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                            📍 {String(selectedStore.store_address || 'India')} • 🛍️ {storeProducts.length} Active Products
                            {selectedStore.store_contact ? ` • 📞 ${String(selectedStore.store_contact)}` : ''}
                          </div>
                        </div>
                      </div>
                      <button type="button" className="vk-btn-secondary" onClick={() => setPage('stores')}>
                        ← All Sellers
                      </button>
                    </div>
                  </div>

                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16, flexWrap: 'wrap', gap: 10 }}>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className={storeCatFilter === 'all' ? 'vk-btn-primary' : 'vk-btn-secondary'}
                        onClick={() => setStoreCatFilter('all')}
                      >
                        All ({storeProducts.length})
                      </button>
                      {storeCatNames.map((cn) => (
                        <button
                          key={cn}
                          type="button"
                          className={storeCatFilter === cn ? 'vk-btn-primary' : 'vk-btn-secondary'}
                          onClick={() => setStoreCatFilter(cn)}
                        >
                          {cn}
                        </button>
                      ))}
                    </div>
                    <select
                      value={storeSortBy}
                      onChange={(e) => setStoreSortBy(e.target.value)}
                      style={{ padding: '8px 12px', borderRadius: 8, border: '1px solid var(--border-color)', background: 'var(--bg-secondary)', color: 'var(--text-primary)' }}
                    >
                      <option value="featured">Featured First</option>
                      <option value="price_asc">Price: Low to High</option>
                      <option value="price_desc">Price: High to Low</option>
                      <option value="rating">Highest Rated</option>
                    </select>
                  </div>

                  {displayedStoreProducts.length === 0 ? (
                    <div className="vk-panel"><p style={{ color: 'var(--text-muted)' }}>This store currently has no matching active products.</p></div>
                  ) : (
                    <div className="vk-grid">{displayedStoreProducts.map(renderProductCard)}</div>
                  )}
                </>
              );
            })() : (
              <div className="vk-panel">
                <p>Store not found. <button type="button" className="vk-btn-primary" onClick={() => setPage('stores')}>Back to Sellers</button></p>
              </div>
            )}
          </div>
        )}

        {/* SELLER PORTAL */}
        {!loading && page === 'seller' && user?.role === 'seller' && (
          <SellerPortal categories={categories} onCatalogChanged={() => loadBootstrap(true, true)} onLogout={handleLogout} />
        )}

        {/* POLICY PAGES */}
        {!loading && page === 'policy' && (
          <div className="vk-panel" style={{ maxWidth: 780, margin: '0 auto' }}>
            <h2 style={{ marginTop: 0 }}>{POLICY_COPY[policyKey]?.title}</h2>
            <p style={{ color: 'var(--text-secondary)', lineHeight: 1.7 }}>{POLICY_COPY[policyKey]?.body}</p>
          </div>
        )}
      </main>

      {/* VKSHOP Footer */}
      <footer className="vk-footer">
        <div className="vk-footer-grid">
          <div>
            <VkLogo size={38} subtitle="Smart Indian Marketplace" />
            <p style={{ fontSize: 13.5, color: 'var(--text-muted)', marginTop: 10 }}>
              Verified Indian Sellers • Instant UPI &amp; COD • Live Order Tracking • INR (₹)
            </p>
          </div>
          <div>
            <h4 style={{ marginTop: 0 }}>Get to Know Us</h4>
            <button type="button" className="vk-footer-link" onClick={() => { setPolicyKey('about'); setPage('policy', true, { policy: 'about' }); }}>About Us</button>
            <button type="button" className="vk-footer-link" onClick={() => { setPolicyKey('privacy'); setPage('policy', true, { policy: 'privacy' }); }}>Privacy Policy</button>
            <button type="button" className="vk-footer-link" onClick={() => { setPolicyKey('terms'); setPage('policy', true, { policy: 'terms' }); }}>Terms &amp; Conditions</button>
          </div>
          <div>
            <h4 style={{ marginTop: 0 }}>Help &amp; Customer Care</h4>
            <button type="button" className="vk-footer-link" onClick={() => { setPolicyKey('shipping'); setPage('policy', true, { policy: 'shipping' }); }}>Shipping Rates &amp; Policies</button>
            <button type="button" className="vk-footer-link" onClick={() => { setPolicyKey('refund'); setPage('policy', true, { policy: 'refund' }); }}>Returns &amp; Replacements</button>
            <button type="button" className="vk-footer-link" onClick={() => { setPolicyKey('contact'); setPage('policy', true, { policy: 'contact' }); }}>Contact Support</button>
          </div>
          <div>
            <h4 style={{ marginTop: 0 }}>Account &amp; Selling</h4>
            <button type="button" className="vk-footer-link" onClick={() => setPage('auth')}>Sign In / Register</button>
            <button type="button" className="vk-footer-link" onClick={() => setPage('stores')}>Browse Verified Stores</button>
            <button type="button" className="vk-footer-link" onClick={() => setPage('cart')}>My Shopping Cart</button>
          </div>
        </div>
        <div style={{ textAlign: 'center', fontSize: 12.5, color: 'var(--text-muted)', borderTop: '1px solid var(--border-color)', paddingTop: 16 }}>
          © {new Date().getFullYear()} VKSHOP India. All rights reserved.
        </div>
      </footer>

      {/* Mobile & Android App Bottom Navigation Bar */}
      <nav className="vk-mobile-bottom-nav" aria-label="Mobile Navigation">
        <button type="button" className={`vk-mobile-tab ${page === 'home' ? 'active' : ''}`} onClick={() => { setSelectedCat('all'); setPage('home'); }}>
          <span style={{ fontSize: 18 }}>🏠</span>
          <span>Home</span>
        </button>
        <button type="button" className={`vk-mobile-tab ${page === 'shop' ? 'active' : ''}`} onClick={() => setPage('shop')}>
          <span style={{ fontSize: 18 }}>🛍️</span>
          <span>Shop</span>
        </button>
        <button type="button" className={`vk-mobile-tab ${page === 'stores' || page === 'store' ? 'active' : ''}`} onClick={() => setPage('stores')}>
          <span style={{ fontSize: 18 }}>🏪</span>
          <span>Stores</span>
        </button>
        <button type="button" className={`vk-mobile-tab ${page === 'cart' || page === 'checkout' ? 'active' : ''}`} onClick={() => setPage('cart')}>
          <span style={{ fontSize: 18 }}>🛒</span>
          <span>Cart</span>
          {cart.length > 0 && (
            <span className="vk-mobile-tab-badge">{cart.reduce((s, c) => s + c.quantity, 0)}</span>
          )}
        </button>
        <button
          type="button"
          className={`vk-mobile-tab ${page === 'profile' || page === 'seller' ? 'active' : ''}`}
          onClick={() => {
            if (!user) setPage('auth');
            else if (user.role === 'seller') setPage('seller');
            else if (user.role === 'customer') setPage('profile');
            else window.location.href = user.role === 'payment_verifier' || user.role === 'verifier' ? '/verifier/' : '/admin/';
          }}
        >
          <span style={{ fontSize: 18 }}>👤</span>
          <span>{user ? (user.role === 'seller' ? 'Store' : 'Account') : 'Sign In'}</span>
        </button>
      </nav>

      {/* Floating VKShop Gemini AI Shopping Assistant */}
      <AiAssistantWidget onOpenProduct={(slug) => openProduct(slug)} />
    </div>
  );
}
