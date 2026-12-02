import React, { useEffect, useState } from 'react';
import { formatINR, formatIST, calculateOrderPricing } from '@vkshop/shared';
import { ErrorPanel, LoadingPanel, StatusBadge, useI18n } from '@vkshop/ui';

type Page =
  | 'home'
  | 'shop'
  | 'product'
  | 'cart'
  | 'checkout'
  | 'upi'
  | 'orders'
  | 'wishlist'
  | 'profile'
  | 'auth'
  | 'support'
  | 'policy';

interface ProductItem {
  id: string;
  sku: string;
  slug: string;
  title_en: string;
  title_ta: string;
  brand: string;
  category_name_en: string;
  category_name_ta: string;
  description_en: string;
  description_ta: string;
  price_paise: number;
  mrp_paise: number;
  gst_bps: number;
  rating_avg_bps: number;
  review_count: number;
  availableStock: number;
  media?: Array<{ id: string; media_type: string; mime_type: string }>;
  variants?: Array<{ id: string; sku: string; variant_name: string; price_paise: number; mrp_paise: number }>;
  attributes?: Array<{ attr_key: string; attr_value: string }>;
  reviews?: Array<{ id: string; customer_name: string; rating: number; title: string; comment: string; is_verified_purchase: number; created_at: string }>;
}

interface CartLine {
  product: ProductItem;
  variantId: string | null;
  quantity: number;
}

const POLICY_COPY: Record<string, { title: string; body: string }> = {
  about: {
    title: 'About VKSHOP',
    body: 'VKSHOP is an Indian e-commerce platform architected on Cloudflare Workers, distributed D1 databases, and multi-account R2 object storage, supporting English and Tamil with INR (₹) pricing.',
  },
  contact: {
    title: 'Contact & Registered Office',
    body: 'Customer Care (IST 9:00 AM – 8:00 PM): support@vkshop.example | Chennai, Tamil Nadu, India.',
  },
  privacy: {
    title: 'Privacy Policy',
    body: 'VKSHOP protects customer PII in encrypted D1 storage, never stores raw card details, uses HttpOnly SameSite cookies, and never caches private order or payment information at CDN edges.',
  },
  terms: {
    title: 'Terms & Conditions',
    body: 'All prices are listed in Indian Rupees (INR ₹) inclusive of applicable GST. Orders are confirmed only after authoritative payment verification.',
  },
  shipping: {
    title: 'Shipping Policy',
    body: 'Free pan-India delivery on orders ₹999 and above; ₹49 standard shipping below ₹999. Dispatched from Chennai and Bengaluru hubs.',
  },
  refund: {
    title: 'Refund & Return Policy',
    body: '7-day replacement or refund for damaged or defective items. Approved Razorpay and Cashfree refunds are processed back to the original payment source.',
  },
};

async function apiFetch<T>(url: string, opts?: RequestInit): Promise<T> {
  const res = await fetch(url, { credentials: 'include', ...opts });
  const json = (await res.json()) as { ok: boolean; data: T; error?: { message: string } };
  if (!res.ok || !json.ok) {
    throw new Error(json.error?.message || `HTTP ${res.status}`);
  }
  return json.data;
}

export function App() {
  const { lang, setLang, t } = useI18n();
  const [page, setPage] = useState<Page>('home');
  const [policyKey, setPolicyKey] = useState<string>('about');
  const [user, setUser] = useState<{ sub: string; name: string; email: string; role: string } | null>(null);
  const [categories, setCategories] = useState<Array<{ id: string; slug: string; name_en: string; name_ta: string }>>([]);
  const [products, setProducts] = useState<ProductItem[]>([]);
  const [selectedCat, setSelectedCat] = useState('all');
  const [searchQ, setSearchQ] = useState('');
  const [sortBy, setSortBy] = useState('featured');
  const [activeProduct, setActiveProduct] = useState<ProductItem | null>(null);
  const [relatedProducts, setRelatedProducts] = useState<ProductItem[]>([]);
  const [cart, setCart] = useState<CartLine[]>(() => {
    try {
      return JSON.parse(localStorage.getItem('vkshop_cart') || '[]');
    } catch {
      return [];
    }
  });
  const [couponCode, setCouponCode] = useState('');
  const [wishlistIds, setWishlistIds] = useState<string[]>([]);
  const [orders, setOrders] = useState<Array<Record<string, unknown>>>([]);
  const [addresses, setAddresses] = useState<Array<Record<string, unknown>>>([]);
  const [upiSession, setUpiSession] = useState<{
    paymentId: string;
    orderId: string;
    orderNumber: string;
    amountPaise: number;
    upiId: string;
    merchantName: string;
    instructions: string;
    upiUri: string;
    qrSvg: string;
    expiresAt: string;
  } | null>(null);
  const [utrInput, setUtrInput] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const notify = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 3500);
  };

  useEffect(() => {
    localStorage.setItem('vkshop_cart', JSON.stringify(cart));
  }, [cart]);

  const loadInitial = async () => {
    setLoading(true);
    setError(null);
    try {
      const [meRes, catRes, prodRes] = await Promise.all([
        apiFetch<{ user: typeof user }>('/api/v1/auth/me'),
        apiFetch<{ categories: typeof categories }>('/api/v1/categories'),
        apiFetch<{ items: ProductItem[] }>('/api/v1/products'),
      ]);
      setUser(meRes.user);
      setCategories(catRes.categories);
      setProducts(prodRes.items);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load store');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadInitial();
  }, []);

  const loadFilteredProducts = async (cat = selectedCat, q = searchQ, sort = sortBy) => {
    const qs = new URLSearchParams({ category: cat, q, sort });
    const data = await apiFetch<{ items: ProductItem[] }>(`/api/v1/products?${qs.toString()}`);
    setProducts(data.items);
  };

  const openProductDetail = async (idOrSlug: string) => {
    try {
      const data = await apiFetch<{ product: ProductItem; related: ProductItem[] }>(
        `/api/v1/products/${encodeURIComponent(idOrSlug)}`
      );
      setActiveProduct(data.product);
      setRelatedProducts(data.related);
      setPage('product');
    } catch (e) {
      notify(e instanceof Error ? e.message : 'Unable to load product');
    }
  };

  const addToCart = (product: ProductItem, variantId: string | null = null) => {
    setCart((prev) => {
      const idx = prev.findIndex((l) => l.product.id === product.id && l.variantId === variantId);
      if (idx >= 0) {
        const copy = [...prev];
        copy[idx] = { ...copy[idx], quantity: copy[idx].quantity + 1 };
        return copy;
      }
      return [...prev, { product, variantId, quantity: 1 }];
    });
    notify(`${lang === 'ta' ? product.title_ta : product.title_en} added to cart`);
  };

  const loadCustomerOrdersAndProfile = async () => {
    if (!user) return;
    try {
      const [ordRes, profRes, wishRes] = await Promise.all([
        apiFetch<{ orders: Array<Record<string, unknown>> }>('/api/v1/orders'),
        apiFetch<{ addresses: Array<Record<string, unknown>> }>('/api/v1/customers/me'),
        apiFetch<{ items: Array<{ product_id: string }> }>('/api/v1/customers/wishlist'),
      ]);
      setOrders(ordRes.orders);
      setAddresses(profRes.addresses);
      setWishlistIds(wishRes.items.map((w) => w.product_id));
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    if (user) void loadCustomerOrdersAndProfile();
  }, [user]);

  const pricing = calculateOrderPricing({
    lines: cart.map((c) => ({
      unitPricePaise: c.product.price_paise,
      gstBps: c.product.gst_bps,
      quantity: c.quantity,
    })),
  });

  const handleCheckoutSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!user) {
      setPage('auth');
      return;
    }
    const fd = new FormData(e.currentTarget);
    const paymentMethod = String(fd.get('paymentMethod') || 'direct_upi') as
      | 'razorpay'
      | 'cashfree'
      | 'direct_upi';
    try {
      const res = await apiFetch<{
        orderId: string;
        orderNumber: string;
        paymentId: string;
        paymentMethod: string;
      }>('/api/v1/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paymentMethod,
          couponCode: couponCode.trim() || undefined,
          items: cart.map((c) => ({
            productId: c.product.id,
            variantId: c.variantId,
            quantity: c.quantity,
          })),
          shippingAddress: {
            label: 'Home',
            recipientName: String(fd.get('recipientName')),
            phone: String(fd.get('phone')),
            line1: String(fd.get('line1')),
            city: String(fd.get('city')),
            state: String(fd.get('state')),
            postalCode: String(fd.get('postalCode')),
          },
        }),
      });

      setCart([]);
      if (paymentMethod === 'direct_upi') {
        const qr = await apiFetch<NonNullable<typeof upiSession>>('/api/v1/payments/upi/qr', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ orderId: res.orderId }),
        });
        setUpiSession(qr);
        setPage('upi');
      } else if (paymentMethod === 'razorpay') {
        await apiFetch('/api/v1/payments/razorpay/order', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ orderId: res.orderId }),
        });
        notify(`Order ${res.orderNumber} created for Razorpay checkout.`);
        await loadCustomerOrdersAndProfile();
        setPage('orders');
      } else {
        await apiFetch('/api/v1/payments/cashfree/session', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ orderId: res.orderId, phone: String(fd.get('phone')) }),
        });
        notify(`Order ${res.orderNumber} created for Cashfree checkout.`);
        await loadCustomerOrdersAndProfile();
        setPage('orders');
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Checkout error');
    }
  };

  return (
    <div>
      <header className="vk-header">
        <div className="vk-nav">
          <button className="vk-brand" onClick={() => setPage('home')}>
            <span className="vk-logo">VK</span>
            <span>{t('brand')}</span>
          </button>

          <form
            className="vk-search"
            onSubmit={(e) => {
              e.preventDefault();
              void loadFilteredProducts(selectedCat, searchQ, sortBy);
              setPage('shop');
            }}
          >
            <input
              value={searchQ}
              onChange={(e) => setSearchQ(e.target.value)}
              placeholder={t('searchPlaceholder')}
            />
            <button type="submit">🔍</button>
          </form>

          <div className="vk-nav-actions">
            <button
              className="vk-nav-btn"
              onClick={() => setLang(lang === 'en' ? 'ta' : 'en')}
              title="Switch Language"
            >
              {lang === 'en' ? 'தமிழ்' : 'English'}
            </button>
            <button className="vk-nav-btn" onClick={() => setPage(user ? 'profile' : 'auth')}>
              {user ? `Hi, ${user.name.split(' ')[0]}` : t('login')}
            </button>
            <button className="vk-nav-btn" onClick={() => setPage('orders')}>
              {t('orders')}
            </button>
            <button className="vk-nav-btn" onClick={() => setPage('wishlist')}>
              ♥ {wishlistIds.length}
            </button>
            <button className="vk-nav-btn" style={{ background: '#2563eb' }} onClick={() => setPage('cart')}>
              🛒 {t('cart')} ({cart.reduce((s, c) => s + c.quantity, 0)})
            </button>
            <a className="vk-nav-btn" href="/admin/">Admin</a>
            <a className="vk-nav-btn" href="/verifier/">Verifier</a>
          </div>
        </div>

        <div className="vk-subnav">
          <button
            className={`vk-cat-btn ${selectedCat === 'all' ? 'active' : ''}`}
            onClick={() => {
              setSelectedCat('all');
              void loadFilteredProducts('all', searchQ, sortBy);
              setPage('shop');
            }}
          >
            All
          </button>
          {categories.map((cat) => (
            <button
              key={cat.id}
              className={`vk-cat-btn ${selectedCat === cat.slug ? 'active' : ''}`}
              onClick={() => {
                setSelectedCat(cat.slug);
                void loadFilteredProducts(cat.slug, searchQ, sortBy);
                setPage('shop');
              }}
            >
              {lang === 'ta' ? cat.name_ta : cat.name_en}
            </button>
          ))}
        </div>
      </header>

      <main className="vk-container">
        {error && <ErrorPanel message={error} />}
        {loading && <LoadingPanel label="Loading VKSHOP catalog from Cloudflare D1..." />}

        {!loading && (page === 'home' || page === 'shop') && (
          <>
            {page === 'home' && (
              <section className="vk-hero">
                <div>
                  <span style={{ background: 'rgba(255,153,0,0.22)', padding: '4px 10px', borderRadius: 999, fontSize: 12 }}>
                    🇮🇳 {t('tagline')} • IST (Asia/Kolkata)
                  </span>
                  <h1 style={{ margin: '10px 0' }}>Shop Smarter Across India with VKSHOP</h1>
                  <p style={{ margin: '0 0 14px', color: '#e2e8f0' }}>{t('freeShippingNote')}. Pay securely via Razorpay, Cashfree, or verified Direct UPI QR.</p>
                  <button className="vk-btn vk-btn-accent" onClick={() => setPage('shop')}>
                    Explore All Products
                  </button>
                </div>
                <div className="vk-card" style={{ background: 'rgba(255,255,255,0.1)', color: '#fff', borderColor: 'rgba(255,255,255,0.2)' }}>
                  <strong>Festival Coupon</strong>
                  <div style={{ fontSize: 22, fontWeight: 800 }}>VKSHOP10</div>
                  <small>10% OFF on orders ₹500+ • VANAKKAM100 for flat ₹100 OFF</small>
                </div>
              </section>
            )}

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
              <h2 style={{ margin: 0 }}>{page === 'home' ? t('featured') : 'Shop Catalog'}</h2>
              <select
                value={sortBy}
                onChange={(e) => {
                  setSortBy(e.target.value);
                  void loadFilteredProducts(selectedCat, searchQ, e.target.value);
                }}
              >
                <option value="featured">Featured</option>
                <option value="price_asc">Price: Low to High (₹)</option>
                <option value="price_desc">Price: High to Low (₹)</option>
                <option value="rating">Customer Rating</option>
                <option value="newest">New Arrivals</option>
              </select>
            </div>

            <div className="vk-grid">
              {products.map((p) => {
                const title = lang === 'ta' ? p.title_ta : p.title_en;
                const imgId = p.media?.[0]?.id;
                return (
                  <article key={p.id} className="vk-card">
                    <div className="vk-thumb" onClick={() => void openProductDetail(p.slug)}>
                      {imgId ? (
                        <img src={`/api/v1/storage/objects/${imgId}`} alt={title} loading="lazy" />
                      ) : (
                        <span style={{ fontSize: 38, color: '#64748b' }}>🛍️</span>
                      )}
                    </div>
                    <small style={{ color: '#64748b', fontWeight: 700 }}>{p.brand}</small>
                    <strong style={{ cursor: 'pointer' }} onClick={() => void openProductDetail(p.slug)}>
                      {title}
                    </strong>
                    <div style={{ fontSize: 12.5 }}>
                      ★ {(p.rating_avg_bps / 100).toFixed(1)} ({p.review_count})
                    </div>
                    <div>
                      <span className="vk-price">{formatINR(p.price_paise)}</span>
                      {p.mrp_paise > p.price_paise && <span className="vk-mrp">{formatINR(p.mrp_paise)}</span>}
                    </div>
                    <small style={{ color: p.availableStock > 0 ? '#047857' : '#b91c1c', fontWeight: 700 }}>
                      {p.availableStock > 0 ? `${t('inStock')} (${p.availableStock})` : t('outOfStock')}
                    </small>
                    <div style={{ display: 'flex', gap: 8, marginTop: 'auto' }}>
                      <button
                        className="vk-btn vk-btn-accent"
                        style={{ flex: 1 }}
                        disabled={p.availableStock <= 0}
                        onClick={() => addToCart(p)}
                      >
                        {t('addToCart')}
                      </button>
                      <button
                        className="vk-btn vk-btn-ghost"
                        onClick={async () => {
                          if (!user) return setPage('auth');
                          await apiFetch(`/api/v1/customers/wishlist/${p.id}`, { method: 'POST' });
                          setWishlistIds((prev) => (prev.includes(p.id) ? prev : [...prev, p.id]));
                          notify('Saved to wishlist');
                        }}
                      >
                        ♡
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          </>
        )}

        {page === 'product' && activeProduct && (
          <section className="vk-card" style={{ padding: 22 }}>
            <button className="vk-btn vk-btn-ghost" style={{ alignSelf: 'flex-start' }} onClick={() => setPage('shop')}>
              ← Back to Shop
            </button>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 24, marginTop: 12 }}>
              <div className="vk-thumb" style={{ height: 320 }}>
                {activeProduct.media?.[0] ? (
                  <img src={`/api/v1/storage/objects/${activeProduct.media[0].id}`} alt={activeProduct.title_en} />
                ) : (
                  <span style={{ fontSize: 64 }}>🛍️</span>
                )}
              </div>
              <div>
                <small style={{ color: '#64748b' }}>SKU: {activeProduct.sku} • {activeProduct.brand}</small>
                <h1 style={{ margin: '6px 0' }}>{lang === 'ta' ? activeProduct.title_ta : activeProduct.title_en}</h1>
                <div>
                  <span className="vk-price" style={{ fontSize: 24 }}>{formatINR(activeProduct.price_paise)}</span>
                  <span className="vk-mrp">{formatINR(activeProduct.mrp_paise)}</span>
                </div>
                <p style={{ lineHeight: 1.55 }}>{lang === 'ta' ? activeProduct.description_ta : activeProduct.description_en}</p>
                {activeProduct.attributes && activeProduct.attributes.length > 0 && (
                  <ul>
                    {activeProduct.attributes.map((a, i) => (
                      <li key={i}><strong>{a.attr_key}:</strong> {a.attr_value}</li>
                    ))}
                  </ul>
                )}
                <div style={{ display: 'flex', gap: 10, marginTop: 14 }}>
                  <button
                    className="vk-btn vk-btn-accent"
                    disabled={activeProduct.availableStock <= 0}
                    onClick={() => addToCart(activeProduct)}
                  >
                    {t('addToCart')}
                  </button>
                  <button
                    className="vk-btn vk-btn-blue"
                    disabled={activeProduct.availableStock <= 0}
                    onClick={() => {
                      addToCart(activeProduct);
                      setPage('cart');
                    }}
                  >
                    {t('buyNow')}
                  </button>
                </div>
              </div>
            </div>

            {relatedProducts.length > 0 && (
              <div style={{ marginTop: 22 }}>
                <h3>Related Products</h3>
                <div className="vk-grid">
                  {relatedProducts.map((rp) => (
                    <div key={rp.id} className="vk-card" style={{ cursor: 'pointer' }} onClick={() => void openProductDetail(rp.slug)}>
                      <strong>{lang === 'ta' ? rp.title_ta : rp.title_en}</strong>
                      <span>{formatINR(rp.price_paise)}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </section>
        )}

        {page === 'cart' && (
          <section className="vk-card">
            <h2>{t('cart')}</h2>
            {cart.length === 0 ? (
              <p>Your cart is empty.</p>
            ) : (
              <>
                {cart.map((line, idx) => (
                  <div key={idx} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid #e2e8f0', padding: '10px 0' }}>
                    <div>
                      <strong>{lang === 'ta' ? line.product.title_ta : line.product.title_en}</strong>
                      <div style={{ color: '#64748b' }}>{formatINR(line.product.price_paise)} × {line.quantity}</div>
                    </div>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button className="vk-btn vk-btn-ghost" onClick={() => setCart((p) => p.map((x, i) => i === idx ? { ...x, quantity: Math.max(1, x.quantity - 1) } : x))}>-</button>
                      <button className="vk-btn vk-btn-ghost" onClick={() => setCart((p) => p.map((x, i) => i === idx ? { ...x, quantity: x.quantity + 1 } : x))}>+</button>
                      <button className="vk-btn vk-btn-ghost" onClick={() => setCart((p) => p.filter((_, i) => i !== idx))}>✕</button>
                    </div>
                  </div>
                ))}
                <div style={{ display: 'flex', gap: 10, marginTop: 12 }}>
                  <input value={couponCode} onChange={(e) => setCouponCode(e.target.value)} placeholder="Coupon (VKSHOP10 / VANAKKAM100)" />
                </div>
                <div style={{ marginTop: 12 }}>
                  <div>Subtotal: <strong>{formatINR(pricing.subtotalPaise)}</strong></div>
                  <div>Included GST: <strong>{formatINR(pricing.taxPaise)}</strong></div>
                  <div>Shipping: <strong>{pricing.shippingPaise === 0 ? 'FREE' : formatINR(pricing.shippingPaise)}</strong></div>
                  <div style={{ fontSize: 18 }}>Estimated Total: <strong>{formatINR(pricing.totalPaise)}</strong></div>
                </div>
                <button className="vk-btn vk-btn-accent" style={{ alignSelf: 'flex-start' }} onClick={() => setPage(user ? 'checkout' : 'auth')}>
                  {t('checkout')}
                </button>
              </>
            )}
          </section>
        )}

        {page === 'checkout' && (
          <section className="vk-card">
            <h2>Checkout (INR ₹)</h2>
            <form onSubmit={handleCheckoutSubmit}>
              <div className="vk-field"><label>Recipient Full Name *</label><input name="recipientName" required defaultValue={user?.name} /></div>
              <div className="vk-field"><label>10-Digit Indian Mobile *</label><input name="phone" required pattern="[6-9][0-9]{9}" placeholder="9876543210" /></div>
              <div className="vk-field"><label>Address Line *</label><input name="line1" required placeholder="Door No, Street, Locality" /></div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10 }}>
                <div className="vk-field"><label>City *</label><input name="city" required defaultValue="Chennai" /></div>
                <div className="vk-field"><label>State *</label><input name="state" required defaultValue="Tamil Nadu" /></div>
                <div className="vk-field"><label>6-Digit PIN *</label><input name="postalCode" required pattern="[0-9]{6}" defaultValue="600001" /></div>
              </div>
              <div className="vk-field">
                <label>Payment Option</label>
                <select name="paymentMethod">
                  <option value="direct_upi">{t('payDirectUpi')}</option>
                  <option value="razorpay">{t('payRazorpay')}</option>
                  <option value="cashfree">{t('payCashfree')}</option>
                </select>
              </div>
              <button type="submit" className="vk-btn vk-btn-accent">Place Order &amp; Continue to Payment</button>
            </form>
          </section>
        )}

        {page === 'upi' && upiSession && (
          <section className="vk-card" style={{ maxWidth: 640, margin: '0 auto', width: '100%' }}>
            <h2>Complete Direct UPI Payment</h2>
            <p>Order: <strong>{upiSession.orderNumber}</strong> • Amount: <strong>{formatINR(upiSession.amountPaise)}</strong></p>
            <div className="vk-qr-box" dangerouslySetInnerHTML={{ __html: upiSession.qrSvg }} />
            <p style={{ fontSize: 13 }}>UPI ID: <strong>{upiSession.upiId}</strong> • Merchant: <strong>{upiSession.merchantName}</strong></p>
            <p style={{ fontSize: 13, color: '#475569' }}>{upiSession.instructions}</p>
            <a className="vk-btn vk-btn-blue" style={{ textAlign: 'center', textDecoration: 'none' }} href={upiSession.upiUri}>
              Open Installed UPI App
            </a>
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                try {
                  await apiFetch('/api/v1/payments/upi/submit-utr', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ paymentId: upiSession.paymentId, utrNumber: utrInput }),
                  });
                  setUtrInput('');
                  notify('UTR submitted for Verifier review. Order will be confirmed after merchant verification.');
                  await loadCustomerOrdersAndProfile();
                  setPage('orders');
                } catch (err) {
                  notify(err instanceof Error ? err.message : 'UTR submission failed');
                }
              }}
            >
              <div className="vk-field">
                <label>Enter 12-Digit UPI UTR / Reference Number *</label>
                <input
                  value={utrInput}
                  onChange={(e) => setUtrInput(e.target.value)}
                  required
                  minLength={8}
                  placeholder="e.g. 432198765432"
                />
              </div>
              <button type="submit" className="vk-btn vk-btn-accent" style={{ width: '100%' }}>
                Submit UTR for Verification
              </button>
            </form>
          </section>
        )}

        {page === 'orders' && (
          <section className="vk-card">
            <h2>{t('orders')}</h2>
            {!user ? (
              <p>Please sign in to view your orders.</p>
            ) : orders.length === 0 ? (
              <p>No orders placed yet.</p>
            ) : (
              orders.map((o) => (
                <div key={String(o.id)} style={{ border: '1px solid #e2e8f0', borderRadius: 10, padding: 14 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                    <strong>{String(o.order_number)}</strong>
                    <div style={{ display: 'flex', gap: 8 }}>
                      <StatusBadge status={String(o.payment_status)} />
                      <StatusBadge status={String(o.order_status)} />
                    </div>
                  </div>
                  <div style={{ marginTop: 6 }}>
                    Total: <strong>{formatINR(Number(o.total_paise))}</strong> • {formatIST(String(o.created_at))}
                  </div>
                </div>
              ))
            )}
          </section>
        )}

        {page === 'wishlist' && (
          <section className="vk-card">
            <h2>{t('wishlist')}</h2>
            <div className="vk-grid">
              {products
                .filter((p) => wishlistIds.includes(p.id))
                .map((p) => (
                  <div key={p.id} className="vk-card">
                    <strong>{lang === 'ta' ? p.title_ta : p.title_en}</strong>
                    <span>{formatINR(p.price_paise)}</span>
                    <button className="vk-btn vk-btn-accent" onClick={() => addToCart(p)}>
                      {t('addToCart')}
                    </button>
                  </div>
                ))}
            </div>
          </section>
        )}

        {page === 'profile' && user && (
          <section className="vk-card">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h2>Account Profile ({user.name})</h2>
              <button
                className="vk-btn vk-btn-ghost"
                onClick={async () => {
                  await apiFetch('/api/v1/auth/logout', { method: 'POST' });
                  setUser(null);
                  setPage('home');
                }}
              >
                Logout
              </button>
            </div>
            <p>{user.email}</p>
            <h3>Saved Delivery Addresses ({addresses.length})</h3>
            {addresses.map((a) => (
              <div key={String(a.id)} style={{ padding: 10, border: '1px solid #e2e8f0', borderRadius: 8 }}>
                <strong>{String(a.label)} — {String(a.recipient_name)}</strong>
                <div>{String(a.line1)}, {String(a.city)}, {String(a.state)} - {String(a.postal_code)}</div>
              </div>
            ))}
          </section>
        )}

        {page === 'auth' && <AuthPanel onSuccess={async () => { await loadInitial(); setPage('home'); }} onNotify={notify} />}

        {page === 'policy' && (
          <section className="vk-card">
            <h2>{POLICY_COPY[policyKey]?.title}</h2>
            <p style={{ lineHeight: 1.65 }}>{POLICY_COPY[policyKey]?.body}</p>
          </section>
        )}
      </main>

      <footer className="vk-footer">
        <div className="vk-footer-grid">
          <div>
            <strong>VKSHOP India</strong>
            <p style={{ fontSize: 13 }}>Built on Cloudflare Workers, D1, Multi-Account R2, KV &amp; Durable Objects.</p>
          </div>
          <div>
            <strong>Company</strong>
            {['about', 'contact'].map((k) => (
              <button key={k} onClick={() => { setPolicyKey(k); setPage('policy'); }}>{POLICY_COPY[k].title}</button>
            ))}
          </div>
          <div>
            <strong>Policies</strong>
            {['privacy', 'terms', 'shipping', 'refund'].map((k) => (
              <button key={k} onClick={() => { setPolicyKey(k); setPage('policy'); }}>{POLICY_COPY[k].title}</button>
            ))}
          </div>
          <div>
            <strong>Portals</strong>
            <a style={{ color: '#93c5fd', display: 'block', marginTop: 4 }} href="/admin/">Super Admin Console</a>
            <a style={{ color: '#93c5fd', display: 'block', marginTop: 4 }} href="/verifier/">Payment Verifier Panel</a>
          </div>
        </div>
      </footer>

      {toast && (
        <div style={{ position: 'fixed', bottom: 20, right: 20, background: '#131921', color: '#fff', padding: '10px 16px', borderRadius: 8, zIndex: 90 }}>
          {toast}
        </div>
      )}
    </div>
  );
}

function AuthPanel({ onSuccess, onNotify }: { onSuccess: () => Promise<void>; onNotify: (m: string) => void }) {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  return (
    <section className="vk-card" style={{ maxWidth: 440, margin: '0 auto', width: '100%' }}>
      <h2>{mode === 'login' ? 'Sign In to VKSHOP' : 'Create VKSHOP Customer Account'}</h2>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          const fd = new FormData(e.currentTarget);
          try {
            if (mode === 'login') {
              await apiFetch('/api/v1/auth/login', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email: fd.get('email'), password: fd.get('password') }),
              });
            } else {
              await apiFetch('/api/v1/auth/register', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  fullName: fd.get('fullName'),
                  email: fd.get('email'),
                  phone: fd.get('phone') || undefined,
                  password: fd.get('password'),
                }),
              });
            }
            onNotify('Authenticated!');
            await onSuccess();
          } catch (err) {
            onNotify(err instanceof Error ? err.message : 'Authentication failed');
          }
        }}
      >
        {mode === 'register' && (
          <>
            <div className="vk-field"><label>Full Name *</label><input name="fullName" required /></div>
            <div className="vk-field"><label>10-Digit Mobile</label><input name="phone" pattern="[6-9][0-9]{9}" /></div>
          </>
        )}
        <div className="vk-field"><label>Email *</label><input name="email" type="email" required /></div>
        <div className="vk-field"><label>Password (min 8 chars) *</label><input name="password" type="password" minLength={8} required /></div>
        <button type="submit" className="vk-btn vk-btn-accent" style={{ width: '100%' }}>
          {mode === 'login' ? 'Sign In' : 'Create Account'}
        </button>
      </form>
      <button className="vk-btn vk-btn-ghost" onClick={() => setMode(mode === 'login' ? 'register' : 'login')}>
        {mode === 'login' ? 'New to VKSHOP? Register' : 'Already have an account? Sign In'}
      </button>
    </section>
  );
}
