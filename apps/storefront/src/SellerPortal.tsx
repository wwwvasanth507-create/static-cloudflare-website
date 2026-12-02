import React, { useEffect, useState } from 'react';
import { formatINR, formatIST } from '@vkshop/shared';
import { ErrorPanel, LoadingPanel, StatusBadge } from '@vkshop/ui';

type SellerTab =
  | 'overview'
  | 'products'
  | 'orders'
  | 'returns'
  | 'reviews'
  | 'qa'
  | 'commission'
  | 'verifiers'
  | 'cid'
  | 'feedback'
  | 'settings';

async function api<T>(url: string, opts?: RequestInit): Promise<T> {
  const res = await fetch(url, { credentials: 'include', ...opts });
  const json = (await res.json()) as { ok: boolean; data: T; error?: { message: string } };
  if (!res.ok || !json.ok) throw new Error(json.error?.message || `HTTP ${res.status}`);
  return json.data;
}

export function SellerPortal({
  categories,
  onCatalogChanged,
}: {
  categories: Array<{ id: string; name_en: string }>;
  onCatalogChanged: () => Promise<void>;
}) {
  const [tab, setTab] = useState<SellerTab>('overview');
  const [weekOffset, setWeekOffset] = useState(0);
  const [data, setData] = useState<{
    store: Record<string, unknown>;
    stats: Record<string, number>;
    weeklyChart: { labels: string[]; dataPaise: number[]; weekStart: string };
    adminUpiId: string;
    products: Array<Record<string, unknown>>;
    orders: Array<Record<string, unknown>>;
    returns: Array<Record<string, unknown>>;
    reviews: Array<Record<string, unknown>>;
    questions: Array<Record<string, unknown>>;
    notices: Array<Record<string, unknown>>;
    verifiers: Array<Record<string, unknown>>;
    commissionPayments: Array<Record<string, unknown>>;
    commissionReports: Array<Record<string, unknown>>;
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Add Product form states
  const [prodTitle, setProdTitle] = useState('');
  const [prodCat, setProdCat] = useState(categories[0]?.id || 'cat-electronics');
  const [prodPriceRupees, setProdPriceRupees] = useState('999');
  const [prodMrpRupees, setProdMrpRupees] = useState('1499');
  const [prodStock, setProdStock] = useState('25');
  const [prodWarranty, setProdWarranty] = useState('1 Year Brand Warranty');
  const [prodDeliveryDays, setProdDeliveryDays] = useState('4');
  const [prodCountries, setProdCountries] = useState('India');
  const [prodStates, setProdStates] = useState('');
  const [prodDistricts, setProdDistricts] = useState('');
  const [prodPincodes, setProdPincodes] = useState('');
  const [prodDesc, setProdDesc] = useState('');
  const [prodImageFile, setProdImageFile] = useState<File | null>(null);

  // Commission payment & report
  const [commUtr, setCommUtr] = useState('');
  const [commPhone, setCommPhone] = useState('');
  const [commDesc, setCommDesc] = useState('');
  const [commFile, setCommFile] = useState<File | null>(null);
  const [reportExplain, setReportExplain] = useState('');

  // Verifier form
  const [verUsername, setVerUsername] = useState('');
  const [verEmail, setVerEmail] = useState('');
  const [verName, setVerName] = useState('');
  const [verPassword, setVerPassword] = useState('');

  // Store settings & feedback & Q&A replies
  const [feedbackSubj, setFeedbackSubj] = useState('');
  const [feedbackMsg, setFeedbackMsg] = useState('');
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [shippingTracking, setShippingTracking] = useState<Record<string, string>>({});

  const loadDashboard = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api<NonNullable<typeof data>>(`/api/v1/seller/dashboard?weekOffset=${weekOffset}`);
      setData(res);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to load seller dashboard');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadDashboard();
  }, [weekOffset]);

  const flash = (msg: string) => {
    setNotice(msg);
    setError(null);
    setTimeout(() => setNotice(null), 5000);
  };

  const uploadToR2 = async (file: File, category: string, entityType: string, entityId: string) => {
    const fd = new FormData();
    fd.append('file', file);
    fd.append('category', category);
    fd.append('entityType', entityType);
    fd.append('entityId', entityId);
    const res = await api<{ objectId: string; bucketId: string; objectKey: string }>('/api/v1/storage/upload', {
      method: 'POST',
      body: fd,
    });
    return res;
  };

  const handleAddProduct = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      let mediaInfo: { objectId?: string; bucketId?: string; objectKey?: string } = {};
      if (prodImageFile) {
        mediaInfo = await uploadToR2(prodImageFile, 'product_image', 'product', 'new');
      }
      const splitList = (s: string) =>
        s
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean);

      await api('/api/v1/seller/products', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          categoryId: prodCat || 'cat-electronics',
          titleEn: prodTitle,
          titleTa: prodTitle,
          descriptionEn: prodDesc || `${prodTitle} sold with VKShop warranty.`,
          pricePaise: Math.round(Number(prodPriceRupees) * 100),
          mrpPaise: Math.round(Number(prodMrpRupees) * 100),
          initialStock: Math.max(0, Number(prodStock) || 0),
          warranty: prodWarranty,
          deliveryDays: Math.max(1, Number(prodDeliveryDays) || 4),
          availableCountries: splitList(prodCountries),
          availableStates: splitList(prodStates),
          availableDistricts: splitList(prodDistricts),
          availablePincodes: splitList(prodPincodes),
          imageObjectId: mediaInfo.objectId,
          bucketId: mediaInfo.bucketId,
          objectKey: mediaInfo.objectKey,
          mimeType: prodImageFile?.type || 'image/jpeg',
        }),
      });
      setProdTitle('');
      setProdDesc('');
      setProdImageFile(null);
      await loadDashboard();
      await onCatalogChanged();
      flash('Product published and synced to R2 JSON catalog!');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to create product');
    }
  };

  const handlePayCommission = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!commFile) {
      setError('Please upload your UPI payment screenshot.');
      return;
    }
    try {
      const up = await uploadToR2(commFile, 'customer_upload', 'commission_payment', String(data?.store.id || 'store'));
      await api('/api/v1/seller/commission/pay', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          transactionId: commUtr,
          contactNumber: commPhone,
          description: commDesc,
          screenshotKey: up.objectId,
        }),
      });
      setCommUtr('');
      setCommDesc('');
      setCommFile(null);
      await loadDashboard();
      flash('Commission payment proof submitted for Admin verification!');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to submit commission payment');
    }
  };

  if (loading && !data) return <LoadingPanel label="Loading VKShop Seller Portal..." />;
  if (error && !data) return <ErrorPanel message={error} />;
  if (!data) return null;

  const store = data.store;
  const storeStatus = String(store.status || 'Pending');

  // Pending / Suspended Seller View (matches VKShop errors/pending_approval.html)
  if (storeStatus !== 'Approved') {
    return (
      <div className="vk-panel" style={{ maxWidth: 640, margin: '2rem auto', textAlign: 'center', padding: '2.5rem' }}>
        <StatusBadge status={storeStatus} />
        <h2 style={{ marginTop: 14 }}>{storeStatus === 'Pending' ? 'Seller Verification Pending' : `Store Account ${storeStatus}`}</h2>
        <p style={{ color: 'var(--text-secondary)', lineHeight: 1.6 }}>
          {storeStatus === 'Pending'
            ? `Thank you for registering "${String(store.store_name)}". Our Super Admin is reviewing your Aadhaar KYC documents and UPI details. You will gain full catalog and order management access immediately after approval.`
            : `Store "${String(store.store_name)}" status is currently "${storeStatus}". ${String(store.rejection_reason || 'Please contact platform administrator or settle pending commissions.')}`}
        </p>
        <div style={{ marginTop: 18, padding: 14, borderRadius: 12, background: 'var(--bg-tertiary)', textAlign: 'left', fontSize: 13 }}>
          <div><strong>Store Name:</strong> {String(store.store_name)}</div>
          <div><strong>Owner Email:</strong> {String(store.owner_email)}</div>
          <div><strong>Receiving UPI ID:</strong> {String(store.upi_id)}</div>
          <div><strong>Contact Phone:</strong> {String(store.store_contact)}</div>
        </div>
      </div>
    );
  }

  const maxWeekly = Math.max(100, ...data.weeklyChart.dataPaise);
  const dueRupees = ((data.stats.commissionDuePaise || 0) / 100).toFixed(2);
  const upiUri = `upi://pay?pa=${encodeURIComponent(data.adminUpiId)}&pn=VKshop_Platform_Admin&am=${dueRupees}&tn=COMM-${String(store.id).slice(0, 8)}&cu=INR`;

  return (
    <div className="vk-dashboard-layout">
      {/* Sticky Left Sidebar (matches VKShop seller/dashboard.html) */}
      <aside className="vk-dashboard-sidebar">
        <div style={{ textAlign: 'center', marginBottom: '1.5rem' }}>
          <div
            style={{
              width: 72,
              height: 72,
              borderRadius: '50%',
              background: 'var(--primary-light)',
              color: 'var(--primary)',
              fontSize: 30,
              fontWeight: 800,
              display: 'grid',
              placeItems: 'center',
              margin: '0 auto 0.65rem',
            }}
          >
            {String(store.store_name || 'S')[0].toUpperCase()}
          </div>
          <h3 style={{ margin: '0 0 2px', fontSize: 16 }}>{String(store.store_name)}</h3>
          <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase' }}>
            Seller Dashboard
          </span>
        </div>

        {(
          [
            ['overview', '📊 Overview'],
            ['products', '📦 Products Catalog'],
            ['orders', '🛍️ Orders & Fulfillment'],
            ['returns', '↩️ Return Requests'],
            ['reviews', '⭐ Reviews & Ratings'],
            ['qa', '💬 Questions Hub'],
            ['commission', '💰 Commission Status'],
            ['verifiers', '🛡️ Payment Verifiers'],
            ['cid', '🖨️ Print CID Sheets'],
            ['feedback', '📩 Platform Feedback'],
            ['settings', '⚙️ Store Settings'],
          ] as Array<[SellerTab, string]>
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            className={`vk-sidebar-btn ${tab === id ? 'active' : ''}`}
            onClick={() => setTab(id)}
          >
            {label}
          </button>
        ))}
      </aside>

      {/* Main Content Area */}
      <div>
        {error && <div style={{ marginBottom: 12 }}><ErrorPanel message={error} /></div>}
        {notice && (
          <div style={{ padding: 12, borderRadius: 10, background: '#ecfdf5', border: '1px solid #a7f3d0', color: '#065f46', marginBottom: 14, fontWeight: 600 }}>
            {notice}
          </div>
        )}

        {tab === 'overview' && (
          <div>
            {data.notices.length > 0 && (
              <div className="vk-panel" style={{ marginBottom: 18, background: 'var(--bg-tertiary)' }}>
                <h3 style={{ marginTop: 0, fontSize: 16 }}>📢 Administrative Notices</h3>
                {data.notices.map((n) => (
                  <div key={String(n.id)} style={{ borderBottom: '1px solid var(--border-color)', padding: '8px 0', fontSize: 13.5 }}>
                    <span style={{ float: 'right', color: 'var(--text-muted)', fontSize: 11.5 }}>{formatIST(String(n.created_at))}</span>
                    <strong>{String(n.title)}:</strong> {String(n.message)}
                  </div>
                ))}
              </div>
            )}

            <h2 style={{ marginTop: 0 }}>Store Performance</h2>
            <div className="vk-stats-grid">
              <div className="vk-stat-card">
                <div className="vk-stat-title">Lifetime Sales</div>
                <div className="vk-stat-val">{formatINR(data.stats.totalSalesPaise || 0)}</div>
              </div>
              <div className="vk-stat-card">
                <div className="vk-stat-title">Store Balance</div>
                <div className="vk-stat-val" style={{ color: 'var(--success)' }}>{formatINR(data.stats.balancePaise || 0)}</div>
              </div>
              <div className="vk-stat-card">
                <div className="vk-stat-title">Commission Due ({String(store.commission_percentage)}%)</div>
                <div className="vk-stat-val" style={{ color: 'var(--accent)' }}>{formatINR(data.stats.commissionDuePaise || 0)}</div>
              </div>
              <div className="vk-stat-card">
                <div className="vk-stat-title">Active Products / Views</div>
                <div className="vk-stat-val">{data.stats.productCount} / {data.stats.totalViews}</div>
              </div>
            </div>

            <div className="vk-panel">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
                <h3 style={{ margin: 0 }}>Weekly Sales Analytics (Week of {data.weeklyChart.weekStart})</h3>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button type="button" className="vk-btn-secondary" onClick={() => setWeekOffset((w) => w + 1)}>← Prev Week</button>
                  <button type="button" className="vk-btn-secondary" onClick={() => setWeekOffset((w) => Math.max(0, w - 1))} disabled={weekOffset === 0}>Next Week →</button>
                </div>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', gap: 10, alignItems: 'end', height: 170, paddingTop: 12 }}>
                {data.weeklyChart.labels.map((lbl, idx) => {
                  const val = data.weeklyChart.dataPaise[idx] || 0;
                  const pct = Math.max(4, Math.round((val / maxWeekly) * 100));
                  return (
                    <div key={lbl} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6, height: '100%', justifyContent: 'flex-end' }}>
                      <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>{formatINR(val)}</span>
                      <div style={{ width: '100%', maxWidth: 48, height: `${pct}%`, background: 'var(--primary)', borderRadius: '6px 6px 0 0' }} />
                      <span style={{ fontSize: 12, fontWeight: 700 }}>{lbl}</span>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        )}

        {tab === 'products' && (
          <div style={{ display: 'grid', gap: 18 }}>
            <div className="vk-panel">
              <h3 style={{ marginTop: 0 }}>Add New Product (Auto-Synced to Cloudflare R2 &amp; JSON Snapshot)</h3>
              <form onSubmit={handleAddProduct}>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 12 }}>
                  <div className="vk-input-group">
                    <label>Product Name *</label>
                    <input value={prodTitle} onChange={(e) => setProdTitle(e.target.value)} required placeholder="e.g. Studio Wireless Mic" />
                  </div>
                  <div className="vk-input-group">
                    <label>Category</label>
                    <select value={prodCat} onChange={(e) => setProdCat(e.target.value)}>
                      {categories.map((c) => <option key={c.id} value={c.id}>{c.name_en}</option>)}
                    </select>
                  </div>
                  <div className="vk-input-group">
                    <label>Offer Selling Price (₹ INR) *</label>
                    <input type="number" min={1} value={prodPriceRupees} onChange={(e) => setProdPriceRupees(e.target.value)} required />
                  </div>
                  <div className="vk-input-group">
                    <label>Base MRP (₹ INR) *</label>
                    <input type="number" min={1} value={prodMrpRupees} onChange={(e) => setProdMrpRupees(e.target.value)} required />
                  </div>
                  <div className="vk-input-group">
                    <label>Initial Stock *</label>
                    <input type="number" min={0} value={prodStock} onChange={(e) => setProdStock(e.target.value)} required />
                  </div>
                  <div className="vk-input-group">
                    <label>Delivery Days</label>
                    <input type="number" min={1} value={prodDeliveryDays} onChange={(e) => setProdDeliveryDays(e.target.value)} />
                  </div>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 12 }}>
                  <div className="vk-input-group">
                    <label>Warranty</label>
                    <input value={prodWarranty} onChange={(e) => setProdWarranty(e.target.value)} />
                  </div>
                  <div className="vk-input-group">
                    <label>Available Countries (comma separated)</label>
                    <input value={prodCountries} onChange={(e) => setProdCountries(e.target.value)} placeholder="India" />
                  </div>
                  <div className="vk-input-group">
                    <label>Available States (leave empty for all)</label>
                    <input value={prodStates} onChange={(e) => setProdStates(e.target.value)} placeholder="Tamil Nadu, Karnataka" />
                  </div>
                  <div className="vk-input-group">
                    <label>Available Districts / Cities</label>
                    <input value={prodDistricts} onChange={(e) => setProdDistricts(e.target.value)} placeholder="Chennai, Salem, Coimbatore" />
                  </div>
                  <div className="vk-input-group">
                    <label>Pincodes / Ranges (e.g. 600001-600120)</label>
                    <input value={prodPincodes} onChange={(e) => setProdPincodes(e.target.value)} placeholder="600001-600120, 641001" />
                  </div>
                  <div className="vk-input-group">
                    <label>Product Image (Stored in R2)</label>
                    <input type="file" accept="image/*" onChange={(e) => setProdImageFile(e.target.files?.[0] ?? null)} />
                  </div>
                </div>
                <div className="vk-input-group">
                  <label>Description</label>
                  <textarea rows={2} value={prodDesc} onChange={(e) => setProdDesc(e.target.value)} placeholder="Key specifications and buyer benefits..." />
                </div>
                <button type="submit" className="vk-btn-primary">Publish Product to VKShop</button>
              </form>
            </div>

            <div className="vk-panel">
              <h3 style={{ marginTop: 0 }}>Your Products ({data.products.length})</h3>
              {data.products.map((p) => (
                <div key={String(p.id)} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '10px 0', borderBottom: '1px solid var(--border-color)', gap: 10, flexWrap: 'wrap' }}>
                  <div>
                    <strong>{String(p.title_en)}</strong> <small style={{ color: 'var(--text-muted)' }}>({String(p.sku)})</small>
                    <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
                      {formatINR(Number(p.price_paise))} • Stock: {Number(p.availableStock ?? 0)} • Views: {Number(p.views_count ?? 0)}
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <button
                      type="button"
                      className="vk-btn-secondary"
                      onClick={async () => {
                        await api(`/api/v1/seller/products/${String(p.id)}/stock`, {
                          method: 'PATCH',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ availableQty: Number(p.availableStock ?? 0) + 10 }),
                        });
                        await loadDashboard();
                        await onCatalogChanged();
                        flash('Stock incremented by +10!');
                      }}
                    >
                      +10 Stock
                    </button>
                    <button
                      type="button"
                      className="vk-btn-secondary"
                      style={{ color: 'var(--danger)' }}
                      onClick={async () => {
                        await api(`/api/v1/seller/products/${String(p.id)}`, { method: 'DELETE' });
                        await loadDashboard();
                        await onCatalogChanged();
                        flash('Product deactivated.');
                      }}
                    >
                      Delete
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {tab === 'orders' && (
          <div className="vk-panel">
            <h3 style={{ marginTop: 0 }}>Store Orders &amp; Fulfillment ({data.orders.length})</h3>
            {data.orders.length === 0 ? (
              <p style={{ color: 'var(--text-muted)' }}>No orders yet for your store.</p>
            ) : (
              data.orders.map((o) => (
                <div key={String(o.id)} style={{ borderBottom: '1px solid var(--border-color)', padding: '12px 0' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                    <div>
                      <strong>#{String(o.order_number)}</strong> — {String(o.customer_name)} ({formatINR(Number(o.total_paise))})
                      <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                        Tracking: {String(o.tracking_number || 'Pending')} • Stage: {String(o.delivery_stage || o.order_status)}
                      </div>
                    </div>
                    <StatusBadge status={String(o.delivery_stage || o.order_status)} />
                  </div>
                  <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                    <input
                      placeholder="Tracking Number"
                      value={shippingTracking[String(o.id)] ?? String(o.tracking_number || '')}
                      onChange={(e) => setShippingTracking((prev) => ({ ...prev, [String(o.id)]: e.target.value }))}
                      style={{ padding: '6px 9px', borderRadius: 8, border: '1px solid var(--border-color)', background: 'var(--bg-primary)', color: 'var(--text-primary)' }}
                    />
                    {['Packed', 'Shipped', 'Out For Delivery', 'Delivered'].map((stage) => (
                      <button
                        key={stage}
                        type="button"
                        className="vk-btn-secondary"
                        onClick={async () => {
                          await api(`/api/v1/seller/orders/${String(o.id)}/stage`, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ stage, trackingNumber: shippingTracking[String(o.id)] }),
                          });
                          await loadDashboard();
                          flash(`Order updated to ${stage}`);
                        }}
                      >
                        Mark {stage}
                      </button>
                    ))}
                  </div>
                </div>
              ))
            )}
          </div>
        )}

        {tab === 'returns' && (
          <div className="vk-panel">
            <h3 style={{ marginTop: 0 }}>Return Requests ({data.returns.length})</h3>
            {data.returns.length === 0 ? (
              <p style={{ color: 'var(--text-muted)' }}>No return requests.</p>
            ) : (
              data.returns.map((r) => (
                <div key={String(r.id)} style={{ padding: '10px 0', borderBottom: '1px solid var(--border-color)', display: 'flex', justifyContent: 'space-between' }}>
                  <div>
                    <strong>Order {String(r.order_id)}</strong> — {String(r.reason)}
                    <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>{formatIST(String(r.created_at))}</div>
                  </div>
                  <StatusBadge status={String(r.status)} />
                </div>
              ))
            )}
          </div>
        )}

        {tab === 'reviews' && (
          <div className="vk-panel">
            <h3 style={{ marginTop: 0 }}>Customer Reviews ({data.reviews.length})</h3>
            {data.reviews.length === 0 ? (
              <p style={{ color: 'var(--text-muted)' }}>No reviews yet.</p>
            ) : (
              data.reviews.map((rv) => (
                <div key={String(rv.id)} style={{ padding: '10px 0', borderBottom: '1px solid var(--border-color)' }}>
                  <strong>{String(rv.product_title)}</strong> — {'★'.repeat(Number(rv.rating || 5))} by {String(rv.customer_name)}
                  <div style={{ fontSize: 13.5, marginTop: 4 }}>{String(rv.comment)}</div>
                </div>
              ))
            )}
          </div>
        )}

        {tab === 'qa' && (
          <div className="vk-panel">
            <h3 style={{ marginTop: 0 }}>Customer Questions Hub ({data.questions.length})</h3>
            {data.questions.length === 0 ? (
              <p style={{ color: 'var(--text-muted)' }}>No buyer questions yet.</p>
            ) : (
              data.questions.map((q) => (
                <div key={String(q.id)} style={{ padding: '12px 0', borderBottom: '1px solid var(--border-color)' }}>
                  <strong>{String(q.product_title)}</strong> — Q by {String(q.customer_name)}: "{String(q.question)}"
                  {Boolean(q.answer) ? (
                    <div style={{ marginTop: 6, color: 'var(--success)', fontSize: 13.5 }}><strong>Your Answer:</strong> {String(q.answer)}</div>
                  ) : (
                    <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                      <input
                        placeholder="Write helpful answer..."
                        value={answers[String(q.id)] || ''}
                        onChange={(e) => setAnswers((prev) => ({ ...prev, [String(q.id)]: e.target.value }))}
                        style={{ flex: 1, padding: '7px 10px', borderRadius: 8, border: '1px solid var(--border-color)', background: 'var(--bg-primary)', color: 'var(--text-primary)' }}
                      />
                      <button
                        type="button"
                        className="vk-btn-primary"
                        onClick={async () => {
                          await api(`/api/v1/seller/questions/${String(q.id)}/answer`, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ answer: answers[String(q.id)] }),
                          });
                          await loadDashboard();
                          flash('Answer published to product page!');
                        }}
                      >
                        Answer
                      </button>
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        )}

        {tab === 'commission' && (
          <div style={{ display: 'grid', gap: 18 }}>
            <div className="vk-panel">
              <h3 style={{ marginTop: 0 }}>Platform Commission Ledger</h3>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 12, marginBottom: 16 }}>
                <div className="vk-stat-card">
                  <div className="vk-stat-title">Commission Rate</div>
                  <div className="vk-stat-val">{String(store.commission_percentage)}%</div>
                </div>
                <div className="vk-stat-card">
                  <div className="vk-stat-title">Locked Carryover</div>
                  <div className="vk-stat-val">{formatINR(Number(store.commission_carryover_paise ?? 0))}</div>
                </div>
                <div className="vk-stat-card">
                  <div className="vk-stat-title">Current Commission Due</div>
                  <div className="vk-stat-val" style={{ color: 'var(--danger)' }}>{formatINR(data.stats.commissionDuePaise || 0)}</div>
                </div>
              </div>
              <div style={{ padding: 12, borderRadius: 10, background: 'var(--bg-tertiary)', marginBottom: 16, fontSize: 13 }}>
                <strong>Platform Admin UPI ID:</strong> <code>{data.adminUpiId}</code> •{' '}
                <a href={upiUri} style={{ color: 'var(--primary)', fontWeight: 700 }}>Open in UPI App ({formatINR(data.stats.commissionDuePaise || 0)})</a>
              </div>
              <form onSubmit={handlePayCommission}>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                  <div className="vk-input-group">
                    <label>UTR / Transaction ID *</label>
                    <input value={commUtr} onChange={(e) => setCommUtr(e.target.value)} required placeholder="12-digit UTR number" />
                  </div>
                  <div className="vk-input-group">
                    <label>Contact Phone Number *</label>
                    <input value={commPhone} onChange={(e) => setCommPhone(e.target.value)} required placeholder="9876543210" />
                  </div>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                  <div className="vk-input-group">
                    <label>Payment Proof Screenshot *</label>
                    <input type="file" accept="image/*" onChange={(e) => setCommFile(e.target.files?.[0] ?? null)} required />
                  </div>
                  <div className="vk-input-group">
                    <label>Notes</label>
                    <input value={commDesc} onChange={(e) => setCommDesc(e.target.value)} placeholder="Optional payment details" />
                  </div>
                </div>
                <button type="submit" className="vk-btn-primary">Submit Commission Proof</button>
              </form>
            </div>

            <div className="vk-panel">
              <h3 style={{ marginTop: 0 }}>Raise Commission Dispute / Report</h3>
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  await api('/api/v1/seller/commission/report', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ explanation: reportExplain }),
                  });
                  setReportExplain('');
                  await loadDashboard();
                  flash('Commission report submitted to Admin.');
                }}
              >
                <div className="vk-input-group">
                  <label>Explanation *</label>
                  <textarea rows={2} value={reportExplain} onChange={(e) => setReportExplain(e.target.value)} required />
                </div>
                <button type="submit" className="vk-btn-secondary">Submit Report</button>
              </form>
            </div>
          </div>
        )}

        {tab === 'verifiers' && (
          <div style={{ display: 'grid', gap: 18 }}>
            <div className="vk-panel">
              <h3 style={{ marginTop: 0 }}>Create Store-Scoped Payment Verifier</h3>
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  await api('/api/v1/seller/verifiers', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ username: verUsername, email: verEmail, name: verName, password: verPassword }),
                  });
                  setVerUsername('');
                  setVerEmail('');
                  setVerName('');
                  setVerPassword('');
                  await loadDashboard();
                  flash('Store Payment Verifier created!');
                }}
              >
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 10 }}>
                  <div className="vk-input-group"><label>Username *</label><input value={verUsername} onChange={(e) => setVerUsername(e.target.value)} required /></div>
                  <div className="vk-input-group"><label>Email *</label><input type="email" value={verEmail} onChange={(e) => setVerEmail(e.target.value)} required /></div>
                  <div className="vk-input-group"><label>Full Name</label><input value={verName} onChange={(e) => setVerName(e.target.value)} /></div>
                  <div className="vk-input-group"><label>Password *</label><input type="password" minLength={6} value={verPassword} onChange={(e) => setVerPassword(e.target.value)} required /></div>
                </div>
                <button type="submit" className="vk-btn-primary">Create Verifier</button>
              </form>
            </div>

            <div className="vk-panel">
              <h3 style={{ marginTop: 0 }}>Assigned Store Verifiers ({data.verifiers.length})</h3>
              {data.verifiers.map((v) => (
                <div key={String(v.id)} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '10px 0', borderBottom: '1px solid var(--border-color)' }}>
                  <div>
                    <strong>{String(v.username)}</strong> ({String(v.email)})
                  </div>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                    <StatusBadge status={v.is_suspended ? 'SUSPENDED' : 'ACTIVE'} />
                    <button
                      type="button"
                      className="vk-btn-secondary"
                      onClick={async () => {
                        await api(`/api/v1/seller/verifiers/${String(v.id)}/toggle-suspend`, { method: 'POST' });
                        await loadDashboard();
                      }}
                    >
                      {v.is_suspended ? 'Activate' : 'Suspend'}
                    </button>
                    <button
                      type="button"
                      className="vk-btn-secondary"
                      style={{ color: 'var(--danger)' }}
                      onClick={async () => {
                        await api(`/api/v1/seller/verifiers/${String(v.id)}`, { method: 'DELETE' });
                        await loadDashboard();
                      }}
                    >
                      Delete
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {tab === 'cid' && (
          <div className="vk-panel">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
              <h3 style={{ margin: 0 }}>Print CID Dispatch Sheets</h3>
              <button type="button" className="vk-btn-primary" onClick={() => window.print()}>Print All CID Labels</button>
            </div>
            {data.orders.map((o) => {
              let addr: Record<string, string> = {};
              try {
                addr = JSON.parse(String(o.shipping_address_json || '{}'));
              } catch {
                addr = {};
              }
              return (
                <div key={String(o.id)} style={{ border: '1px dashed var(--border-color)', borderRadius: 10, padding: 14, marginBottom: 12 }}>
                  <strong>CID DISPATCH — {String(o.order_number)}</strong> | Tracking: {String(o.tracking_number)}
                  <div style={{ fontSize: 13.5, marginTop: 6 }}>
                    To: <strong>{String(o.customer_name)}</strong> | Phone: {addr.contactNumber || addr.phone || 'N/A'}<br />
                    {addr.doorNo ? `${addr.doorNo}, ` : ''}{addr.street ? `${addr.street}, ` : ''}{addr.line1}<br />
                    {addr.villageCity || addr.city}, {addr.district ? `Dist: ${addr.district}, ` : ''}{addr.state} — PIN: {addr.postalCode}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {tab === 'feedback' && (
          <div className="vk-panel">
            <h3 style={{ marginTop: 0 }}>Send Feedback to Platform Admin</h3>
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                await api('/api/v1/seller/feedback', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ subject: feedbackSubj, message: feedbackMsg }),
                });
                setFeedbackSubj('');
                setFeedbackMsg('');
                flash('Feedback sent to Admin!');
              }}
            >
              <div className="vk-input-group"><label>Subject *</label><input value={feedbackSubj} onChange={(e) => setFeedbackSubj(e.target.value)} required /></div>
              <div className="vk-input-group"><label>Message *</label><textarea rows={3} value={feedbackMsg} onChange={(e) => setFeedbackMsg(e.target.value)} required /></div>
              <button type="submit" className="vk-btn-primary">Submit Feedback</button>
            </form>
          </div>
        )}

        {tab === 'settings' && (
          <div className="vk-panel">
            <h3 style={{ marginTop: 0 }}>Store Profile Settings</h3>
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                const fd = new FormData(e.currentTarget);
                await api('/api/v1/seller/store', {
                  method: 'PUT',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    storeName: String(fd.get('storeName')),
                    storeContact: String(fd.get('storeContact')),
                    upiId: String(fd.get('upiId')),
                    storeAddress: String(fd.get('storeAddress')),
                    description: String(fd.get('description')),
                  }),
                });
                await loadDashboard();
                flash('Store settings updated!');
              }}
            >
              <div className="vk-input-group"><label>Store Name</label><input name="storeName" defaultValue={String(store.store_name || '')} /></div>
              <div className="vk-input-group"><label>Contact Number</label><input name="storeContact" defaultValue={String(store.store_contact || '')} /></div>
              <div className="vk-input-group"><label>Receiving UPI ID</label><input name="upiId" defaultValue={String(store.upi_id || '')} /></div>
              <div className="vk-input-group"><label>Store Address</label><input name="storeAddress" defaultValue={String(store.store_address || '')} /></div>
              <div className="vk-input-group"><label>Store Description</label><textarea name="description" rows={3} defaultValue={String(store.description || '')} /></div>
              <button type="submit" className="vk-btn-primary">Save Settings</button>
            </form>
          </div>
        )}
      </div>
    </div>
  );
}
