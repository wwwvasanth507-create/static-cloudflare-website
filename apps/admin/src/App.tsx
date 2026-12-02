import React, { useEffect, useState } from 'react';
import { formatINR, formatIST } from '@vkshop/shared';
import { ErrorPanel, LoadingPanel, StatusBadge, UnifiedAuthPage, VkLogo, useTheme } from '@vkshop/ui';
import { VkshopAdminTabs, type VkshopAdminSummary } from './VkshopAdminTabs.tsx';

type AdminTab =
  | 'overview'
  | 'sellers'
  | 'commissions'
  | 'whatsapp'
  | 'banners'
  | 'returns'
  | 'catalog'
  | 'inventory'
  | 'orders'
  | 'storage'
  | 'payments'
  | 'sub_admins'
  | 'free_tier'
  | 'security';

async function api<T>(url: string, opts?: RequestInit): Promise<T> {
  const res = await fetch(url, { credentials: 'include', ...opts });
  const json = (await res.json()) as { ok: boolean; data: T; error?: { message: string } };
  if (!res.ok || !json.ok) throw new Error(json.error?.message || `HTTP ${res.status}`);
  return json.data;
}

const cardStyle: React.CSSProperties = {
  background: '#ffffff',
  border: '1px solid #e2e8f0',
  borderRadius: 16,
  padding: 18,
  marginBottom: 16,
  boxShadow: '0 6px 20px rgba(15, 23, 42, 0.05)',
};

export function App() {
  const { theme, toggleTheme } = useTheme();
  const [user, setUser] = useState<{ sub: string; name: string; email: string; role: string } | null>(null);
  const [superAdminExists, setSuperAdminExists] = useState(true);
  const [tab, setTab] = useState<AdminTab>('overview');
  const [overview, setOverview] = useState<Record<string, unknown> | null>(null);
  const [vkSummary, setVkSummary] = useState<VkshopAdminSummary | null>(null);
  const [whatsappMsgs, setWhatsappMsgs] = useState<Array<Record<string, unknown>>>([]);
  const [whatsappFilter, setWhatsappFilter] = useState('PENDING');
  const [notifications, setNotifications] = useState<Array<Record<string, unknown>>>([]);
  const [registry, setRegistry] = useState<{
    accounts: Array<Record<string, unknown>>;
    buckets: Array<Record<string, unknown>>;
    shards: Array<Record<string, unknown>>;
    recentObjects: Array<Record<string, unknown>>;
  } | null>(null);
  const [products, setProducts] = useState<Array<Record<string, unknown>>>([]);
  const [categories, setCategories] = useState<Array<Record<string, unknown>>>([]);
  const [inventory, setInventory] = useState<Array<Record<string, unknown>>>([]);
  const [orders, setOrders] = useState<Array<Record<string, unknown>>>([]);
  const [staff, setStaff] = useState<Array<Record<string, unknown>>>([]);
  const [logs, setLogs] = useState<Array<Record<string, unknown>>>([]);
  const [backups, setBackups] = useState<Array<Record<string, unknown>>>([]);
  const [freeTier, setFreeTier] = useState<{
    totalProjectCostUsd: number;
    officialFreeLimits: Record<string, number>;
    rules: Record<string, number | boolean>;
    counters: Record<string, number | string>;
    r2Storage: { used_bytes: number; reserved_bytes: number; bucket_count: number };
    r2CatalogSnapshot: { servedFrom: string; generatedAt: string; productCount: number; categoryCount: number };
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const loadAuth = async () => {
    setLoading(true);
    try {
      const [me, boot] = await Promise.all([
        api<{ user: typeof user }>('/api/v1/auth/me'),
        api<{ superAdminExists: boolean }>('/api/v1/auth/staff/bootstrap-status'),
      ]);
      setUser(me.user);
      setSuperAdminExists(boot.superAdminExists);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to verify session');
    } finally {
      setLoading(false);
    }
  };

  const loadDashboardData = async () => {
    if (!user || !['super_admin', 'admin', 'sub_admin'].includes(user.role)) return;
    try {
      const [ov, cat, prd, inv, ord, vks, wa, notif] = await Promise.all([
        api<Record<string, unknown>>('/api/v1/analytics/overview').catch(() => null),
        api<{ categories: Array<Record<string, unknown>> }>('/api/v1/categories'),
        api<{ items: Array<Record<string, unknown>> }>('/api/v1/products'),
        api<{ items: Array<Record<string, unknown>> }>('/api/v1/inventory').catch(() => ({ items: [] })),
        api<{ orders: Array<Record<string, unknown>> }>('/api/v1/admin/orders').catch(() => ({ orders: [] })),
        api<VkshopAdminSummary>('/api/v1/admin/vkshop-summary').catch(() => null),
        api<{ messages: Array<Record<string, unknown>> }>(`/api/v1/admin/whatsapp/messages?status=${whatsappFilter}`).catch(() => ({ messages: [] })),
        api<{ notifications: Array<Record<string, unknown>> }>('/api/v1/admin/notifications').catch(() => ({ notifications: [] })),
      ]);
      setOverview(ov);
      setCategories(cat.categories);
      setProducts(prd.items);
      setInventory(inv.items);
      setOrders(ord.orders);
      setVkSummary(vks);
      setWhatsappMsgs(wa.messages);
      setNotifications(notif.notifications);

      if (user.role === 'super_admin') {
        const [reg, stf, aud, bkp, ft] = await Promise.all([
          api<NonNullable<typeof registry>>('/api/v1/admin/storage/registry'),
          api<{ staff: Array<Record<string, unknown>> }>('/api/v1/admin/staff'),
          api<{ logs: Array<Record<string, unknown>> }>('/api/v1/admin/audit-logs'),
          api<{ backups: Array<Record<string, unknown>> }>('/api/v1/admin/backups'),
          api<NonNullable<typeof freeTier>>('/api/v1/admin/free-tier-status'),
        ]);
        setRegistry(reg);
        setStaff(stf.staff);
        setLogs(aud.logs);
        setBackups(bkp.backups);
        setFreeTier(ft);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed loading admin data');
    }
  };

  useEffect(() => {
    void loadAuth();
  }, []);

  useEffect(() => {
    if (user) void loadDashboardData();
  }, [user, whatsappFilter]);

  if (loading) return <LoadingPanel label="Loading VKSHOP Super Admin Console..." />;

  // Unified Role-Based Login Page when unauthenticated or unauthorized
  if (!user || !['super_admin', 'admin', 'sub_admin'].includes(user.role)) {
    return (
      <UnifiedAuthPage
        portalContext="admin"
        superAdminExists={superAdminExists}
        onCancel={() => {
          window.location.href = '/';
        }}
        onAuthenticated={async (res) => {
          if (res.redirectTo !== '/admin/') {
            window.location.href = res.redirectTo;
            return;
          }
          await loadAuth();
        }}
      />
    );
  }

  const orderStats = (overview?.orders ?? {}) as Record<string, number>;
  const storageStats = (overview?.storage ?? {}) as Record<string, number>;

  return (
    <div style={{ display: 'grid', gridTemplateColumns: '250px 1fr', minHeight: '100vh', background: '#f4f7fb' }}>
      <aside
        style={{
          background: 'linear-gradient(180deg, #070b14 0%, #0f172a 60%, #1e1b4b 100%)',
          color: '#fff',
          padding: 20,
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
          borderRight: '1px solid rgba(255,255,255,0.08)',
        }}
      >
        <div style={{ marginBottom: 10 }}>
          <VkLogo size={42} lightText subtitle="Admin Command Center" />
        </div>
        <div style={{ fontSize: 12, color: '#cbd5e1', background: 'rgba(255,255,255,0.06)', padding: '8px 10px', borderRadius: 10, marginBottom: 10 }}>
          <strong>{user.name}</strong>
          <div style={{ marginTop: 4 }}><StatusBadge status={user.role} /></div>
        </div>

        {(
          [
            ['overview', 'Overview'],
            ['sellers', `Sellers (${vkSummary?.stores.filter((s) => s.status === 'Pending').length ?? 0} Pending)`],
            ['commissions', 'Commissions & Reports'],
            ['whatsapp', `WhatsApp Queue (${vkSummary?.pendingWhatsappCount ?? 0})`],
            ['banners', 'Banners, Brands & Notices'],
            ['returns', 'Returns & Complaints'],
            ['catalog', 'Catalog & Media'],
            ['inventory', 'Inventory'],
            ['orders', 'Orders'],
            ['storage', 'R2 Storage Pool'],
            ['payments', 'Payments & UPI'],
            ['sub_admins', 'Sub-Admins & Settings'],
            ['free_tier', '$0 Free Tier Rules'],
            ['security', 'Security & Backups'],
          ] as Array<[AdminTab, string]>
        ).map(([t, lbl]) => (
          <button
            key={t}
            onClick={() => setTab(t)}
            style={{
              textAlign: 'left',
              padding: '9px 13px',
              borderRadius: 10,
              border: 'none',
              cursor: 'pointer',
              background:
                tab === t
                  ? 'linear-gradient(135deg, #2563eb 0%, #06b6d4 100%)'
                  : 'transparent',
              color: '#fff',
              fontWeight: 700,
              fontSize: 13,
            }}
          >
            {lbl}
          </button>
        ))}

        <div style={{ marginTop: 'auto', display: 'flex', flexDirection: 'column', gap: 8 }}>
          <a href="/" style={{ color: '#7dd3fc', fontSize: 13, textDecoration: 'none' }}>Storefront ↗</a>
          <a href="/verifier/" style={{ color: '#f9a8d4', fontSize: 13, textDecoration: 'none' }}>Payment Verifier ↗</a>
          <button
            onClick={async () => {
              await api('/api/v1/auth/logout', { method: 'POST' });
              setUser(null);
            }}
            style={{ padding: 9, borderRadius: 8, border: 'none', cursor: 'pointer', fontWeight: 700 }}
          >
            Sign Out
          </button>
        </div>
      </aside>

      <main style={{ padding: 24, background: 'var(--bg-primary)', color: 'var(--text-primary)' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 18 }}>
          <h1 style={{ margin: 0, fontSize: 22, textTransform: 'capitalize' }}>VKSHOP • {tab.replace('_', ' ')}</h1>
          <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
            <button
              type="button"
              onClick={toggleTheme}
              style={{ border: '1px solid var(--border-color)', background: 'var(--bg-secondary)', color: 'var(--text-primary)', borderRadius: 10, padding: '6px 10px', cursor: 'pointer' }}
            >
              {theme === 'dark' ? '☀️ Light' : '🌙 Dark'}
            </button>
            <button
              type="button"
              onClick={() => setTab('sub_admins')}
              style={{ border: '1px solid var(--border-color)', background: 'var(--bg-secondary)', color: 'var(--text-primary)', borderRadius: 10, padding: '6px 10px', cursor: 'pointer', fontWeight: 700 }}
            >
              🔔 Alerts ({vkSummary?.unreadNotifications ?? 0})
            </button>
            <VkLogo size={34} />
          </div>
        </div>

        {notice && <div style={{ ...cardStyle, background: '#dcfce7', borderColor: '#86efac', color: '#065f46', fontWeight: 600 }}>{notice}</div>}
        {error && <ErrorPanel message={error} />}

        <VkshopAdminTabs
          tab={tab}
          summary={vkSummary}
          whatsappMsgs={whatsappMsgs}
          whatsappFilter={whatsappFilter}
          onWhatsappFilterChange={setWhatsappFilter}
          notifications={notifications}
          categories={categories}
          api={api}
          onRefresh={loadDashboardData}
          setNotice={setNotice}
          setError={setError}
        />

        {tab === 'overview' && (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 14 }}>
            <div style={{ ...cardStyle, background: 'linear-gradient(135deg, #1d4ed8, #0891b2)', color: '#fff', border: 'none' }}>
              <small style={{ opacity: 0.85 }}>Paid Revenue</small>
              <h2 style={{ margin: '6px 0 0' }}>{formatINR(orderStats.paid_revenue_paise ?? 0)}</h2>
            </div>
            <div style={{ ...cardStyle, background: 'linear-gradient(135deg, #f59e0b, #ea580c)', color: '#fff', border: 'none' }}>
              <small style={{ opacity: 0.9 }}>Pending UPI Verifications</small>
              <h2 style={{ margin: '6px 0 0' }}>{Number(overview?.pendingVerifications ?? 0)}</h2>
            </div>
            <div style={{ ...cardStyle, background: 'linear-gradient(135deg, #6d28d9, #db2777)', color: '#fff', border: 'none' }}>
              <small style={{ opacity: 0.9 }}>Total Orders</small>
              <h2 style={{ margin: '6px 0 0' }}>{orderStats.total_orders ?? 0}</h2>
            </div>
            <div style={cardStyle}><small>Active Products</small><h2 style={{ margin: '6px 0 0' }}>{Number(overview?.activeProducts ?? 0)}</h2></div>
            <div style={cardStyle}><small>Registered Customers</small><h2 style={{ margin: '6px 0 0' }}>{Number(overview?.customers ?? 0)}</h2></div>
            <div style={cardStyle}><small>R2 Pool Usage</small><h2 style={{ margin: '6px 0 0' }}>{((storageStats.used_bytes ?? 0) / 1048576).toFixed(2)} / {((storageStats.capacity_bytes ?? 0) / 1048576).toFixed(0)} MB</h2></div>
          </div>
        )}

        {tab === 'catalog' && (
          <div>
            <div style={cardStyle}>
              <h3>Create Product &amp; Upload Media to R2</h3>
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  const fd = new FormData(e.currentTarget);
                  try {
                    const created = await api<{ id: string }>('/api/v1/admin/products', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({
                        categoryId: fd.get('categoryId'),
                        sku: fd.get('sku'),
                        slug: fd.get('slug'),
                        titleEn: fd.get('titleEn'),
                        titleTa: fd.get('titleTa'),
                        brand: fd.get('brand'),
                        descriptionEn: fd.get('descriptionEn'),
                        descriptionTa: fd.get('descriptionEn'),
                        pricePaise: Math.round(Number(fd.get('priceInr')) * 100),
                        mrpPaise: Math.round(Number(fd.get('mrpInr')) * 100),
                        initialStock: Number(fd.get('stock')),
                      }),
                    });
                    const file = fd.get('image');
                    if (file instanceof File && file.size > 0) {
                      const up = new FormData();
                      up.set('file', file);
                      up.set('category', 'product_image');
                      up.set('entityType', 'product');
                      up.set('entityId', created.id);
                      const uploaded = await api<{ objectId: string; bucketId: string; objectKey: string }>('/api/v1/storage/upload', {
                        method: 'POST',
                        body: up,
                      });
                      await api(`/api/v1/admin/products/${created.id}/media`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                          storageObjectId: uploaded.objectId,
                          bucketId: uploaded.bucketId,
                          objectKey: uploaded.objectKey,
                          mediaType: 'image',
                          mimeType: file.type,
                          isPrimary: true,
                        }),
                      });
                    }
                    setNotice('Product published to Catalog D1 & R2!');
                    await loadDashboardData();
                  } catch (err) {
                    setError(err instanceof Error ? err.message : 'Create product failed');
                  }
                }}
              >
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 10 }}>
                  <select name="categoryId">{categories.map((c) => <option key={String(c.id)} value={String(c.id)}>{String(c.name_en)}</option>)}</select>
                  <input name="sku" placeholder="SKU (VK-NEW-1)" required />
                  <input name="slug" placeholder="slug-url-name" required />
                  <input name="titleEn" placeholder="English Title" required />
                  <input name="titleTa" placeholder="Tamil Title" required />
                  <input name="brand" placeholder="Brand" required />
                  <input name="priceInr" type="number" step="0.01" placeholder="Price (₹)" required />
                  <input name="mrpInr" type="number" step="0.01" placeholder="MRP (₹)" required />
                  <input name="stock" type="number" placeholder="Initial Stock" defaultValue="25" required />
                  <input name="image" type="file" accept="image/jpeg,image/png,image/webp" />
                </div>
                <textarea name="descriptionEn" placeholder="Product description" required style={{ width: '100%', marginTop: 10, padding: 8 }} />
                <button type="submit" className="vk-btn-grad" style={{ marginTop: 10 }}>Save Product</button>
              </form>
            </div>
            <div style={cardStyle}>
              <h3>Active Products ({products.length})</h3>
              {products.map((p) => (
                <div key={String(p.id)} style={{ display: 'flex', justifyContent: 'space-between', padding: '8px 0', borderBottom: '1px solid #e2e8f0' }}>
                  <div><strong>{String(p.title_en)}</strong> <small>({String(p.sku)})</small></div>
                  <div>{formatINR(Number(p.price_paise))} • Stock: {Number(p.availableStock)}</div>
                </div>
              ))}
            </div>
          </div>
        )}

        {tab === 'inventory' && (
          <div style={cardStyle}>
            <h2>Warehouse Inventory</h2>
            {inventory.map((row) => (
              <div key={String(row.id)} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '8px 0', borderBottom: '1px solid #e2e8f0' }}>
                <div><strong>{String(row.sku)}</strong> ({String(row.warehouse_code)} • {String(row.city)})</div>
                <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
                  <span>Available: <strong>{Number(row.available_qty)}</strong> | Reserved: {Number(row.reserved_qty)}</span>
                  <button
                    className="vk-btn-grad"
                    style={{ padding: '6px 12px' }}
                    onClick={async () => {
                      await api('/api/v1/admin/inventory/adjust', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ inventoryId: row.id, quantityDelta: 10, reason: 'Admin restock +10' }),
                      });
                      await loadDashboardData();
                    }}
                  >
                    +10 Stock
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        {tab === 'orders' && (
          <div style={cardStyle}>
            <h2>All Orders ({orders.length})</h2>
            {orders.map((o) => (
              <div key={String(o.id)} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '10px 0', borderBottom: '1px solid #e2e8f0', flexWrap: 'wrap', gap: 8 }}>
                <div>
                  <strong>{String(o.order_number)}</strong> — {String(o.customer_name)} ({formatINR(Number(o.total_paise))})
                  <div style={{ fontSize: 12, color: '#64748b' }}>{formatIST(String(o.created_at))}</div>
                </div>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <StatusBadge status={String(o.payment_status)} />
                  <StatusBadge status={String(o.order_status)} />
                  <select
                    value={String(o.order_status)}
                    onChange={async (e) => {
                      try {
                        await api(`/api/v1/admin/orders/${o.id}/status`, {
                          method: 'PATCH',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ status: e.target.value }),
                        });
                        await loadDashboardData();
                      } catch (err) {
                        setError(err instanceof Error ? err.message : 'Status update failed');
                      }
                    }}
                  >
                    {['PAYMENT_PENDING', 'CONFIRMED', 'PACKED', 'SHIPPED', 'DELIVERED', 'CANCELLED'].map((s) => (
                      <option key={s} value={s}>{s}</option>
                    ))}
                  </select>
                </div>
              </div>
            ))}
          </div>
        )}

        {tab === 'storage' && registry && (
          <div>
            <div style={cardStyle}>
              <h3>Register Cloudflare Account</h3>
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  const fd = new FormData(e.currentTarget);
                  await api('/api/v1/admin/storage/accounts', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      accountName: fd.get('accountName'),
                      cloudflareAccountId: fd.get('cloudflareAccountId'),
                      credentialRef: fd.get('credentialRef'),
                      priority: Number(fd.get('priority') || 100),
                    }),
                  });
                  setNotice('Cloudflare account added to Resource Registry.');
                  await loadDashboardData();
                }}
                style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}
              >
                <input name="accountName" placeholder="Account Name" required />
                <input name="cloudflareAccountId" placeholder="Cloudflare Account ID" required />
                <input name="credentialRef" placeholder="Credential Ref (e.g. acc_1)" required />
                <input name="priority" type="number" defaultValue="100" />
                <button type="submit" className="vk-btn-grad">Add Account</button>
              </form>
            </div>

            <div style={cardStyle}>
              <h3>Register R2 Bucket</h3>
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  const fd = new FormData(e.currentTarget);
                  await api('/api/v1/admin/storage/buckets', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      accountUuid: fd.get('accountUuid'),
                      bucketName: fd.get('bucketName'),
                      endpointUrl: fd.get('endpointUrl'),
                      credentialRef: fd.get('credentialRef'),
                      maxCapacityBytes: Number(fd.get('maxMb')) * 1024 * 1024,
                      priority: Number(fd.get('priority') || 1),
                    }),
                  });
                  setNotice('R2 bucket registered!');
                  await loadDashboardData();
                }}
                style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}
              >
                <select name="accountUuid" required>
                  {registry.accounts.map((a) => <option key={String(a.id)} value={String(a.id)}>{String(a.account_name)}</option>)}
                </select>
                <input name="bucketName" placeholder="Bucket Name" required />
                <input name="endpointUrl" placeholder="https://<account_id>.r2.cloudflarestorage.com" required />
                <input name="credentialRef" placeholder="Credential Ref" required />
                <input name="maxMb" type="number" defaultValue="1024" placeholder="Max MB" required />
                <input name="priority" type="number" defaultValue="1" />
                <button type="submit" className="vk-btn-grad">Add Bucket</button>
              </form>
            </div>

            <div style={cardStyle}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <h3>Registered Buckets ({registry.buckets.length})</h3>
                <button
                  onClick={async () => {
                    const r = await api<{ released: number }>('/api/v1/admin/storage/reservations/cleanup', { method: 'POST' });
                    setNotice(`Released ${r.released} expired reservations.`);
                    await loadDashboardData();
                  }}
                >
                  Cleanup Expired Reservations
                </button>
              </div>
              {registry.buckets.map((b) => (
                <div key={String(b.id)} style={{ padding: '10px 0', borderBottom: '1px solid #e2e8f0', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                  <div>
                    <strong>{String(b.bucket_name)}</strong> ({String(b.account_name)}) • Priority {Number(b.priority)}
                    <div style={{ fontSize: 12.5, color: '#64748b' }}>
                      Used: {(Number(b.used_bytes) / 1048576).toFixed(2)} MB | Reserved: {(Number(b.reserved_bytes) / 1048576).toFixed(2)} MB | Max: {(Number(b.max_capacity_bytes) / 1048576).toFixed(0)} MB
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <StatusBadge status={String(b.health_status)} />
                    <button
                      onClick={async () => {
                        await api(`/api/v1/admin/storage/buckets/${b.id}`, {
                          method: 'PATCH',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ isEnabled: !b.is_enabled }),
                        });
                        await loadDashboardData();
                      }}
                    >
                      {b.is_enabled ? 'Disable' : 'Enable'}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {tab === 'payments' && (
          <div style={cardStyle}>
            <h2>Direct UPI Merchant Configuration</h2>
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                const fd = new FormData(e.currentTarget);
                await api('/api/v1/admin/payment-configs/upi', {
                  method: 'PUT',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    upiId: fd.get('upiId'),
                    merchantName: fd.get('merchantName'),
                    storeName: 'VKSHOP',
                    instructions: String(fd.get('instructions')),
                    expiryMinutes: Number(fd.get('expiryMinutes')),
                    minAmountPaise: Number(fd.get('minInr')) * 100,
                    maxAmountPaise: Number(fd.get('maxInr')) * 100,
                    manualVerificationEnabled: true,
                  }),
                });
                setNotice('UPI merchant settings saved!');
              }}
            >
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                <input name="upiId" placeholder="merchant@upi" defaultValue="vkshop@upi" required />
                <input name="merchantName" placeholder="Merchant Name" defaultValue="VKSHOP INDIA" required />
                <input name="expiryMinutes" type="number" defaultValue="20" required />
                <input name="minInr" type="number" defaultValue="10" required />
                <input name="maxInr" type="number" defaultValue="100000" required />
              </div>
              <textarea name="instructions" defaultValue="Scan QR with any UPI app and submit your 12-digit UTR for verification." style={{ width: '100%', marginTop: 10, padding: 8 }} />
              <button type="submit" className="vk-btn-grad" style={{ marginTop: 10 }}>Save UPI Config</button>
            </form>
          </div>
        )}

        {tab === 'free_tier' && freeTier && (
          <div>
            <div style={{ ...cardStyle, background: 'linear-gradient(135deg, #059669, #0891b2)', color: '#fff', border: 'none' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
                <div>
                  <h2 style={{ margin: 0 }}>TOTAL PROJECT COST: ₹0 / $0 (Strict Free-Tier Guardrails Active)</h2>
                  <small>
                    R2 Catalog JSON Snapshot: <strong>{freeTier.r2CatalogSnapshot.productCount}</strong> products • Served via <code>{freeTier.r2CatalogSnapshot.servedFrom}</code> • R2 Cache Hits Today: <strong>{String(freeTier.counters.r2CatalogHitsToday ?? 0)}</strong>
                  </small>
                </div>
                <button
                  className="vk-btn-solar"
                  onClick={async () => {
                    const res = await api<{ productCount: number }>('/api/v1/admin/catalog/sync-r2', { method: 'POST' });
                    setNotice(`Rebuilt R2 Catalog JSON snapshot (${res.productCount} products).`);
                    await loadDashboardData();
                  }}
                >
                  Rebuild R2 Catalog JSON
                </button>
              </div>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 12 }}>
              {[
                ['D1 Databases', `6 / ${freeTier.officialFreeLimits.d1Databases}`, 'Within 10 free DBs'],
                ['D1 Rows Read (Today)', `${freeTier.counters.d1RowsReadToday} / ${freeTier.rules.d1DailyRowsReadCap}`, `Official Free: ${freeTier.officialFreeLimits.d1DailyRowsRead.toLocaleString()}/day`],
                ['D1 Rows Written (Today)', `${freeTier.counters.d1RowsWrittenToday} / ${freeTier.rules.d1DailyRowsWrittenCap}`, `Official Free: ${freeTier.officialFreeLimits.d1DailyRowsWritten.toLocaleString()}/day`],
                ['Workers Requests (Today)', `${freeTier.counters.workersRequestsToday} / ${freeTier.rules.workersDailyRequestsCap}`, `Official Free: ${freeTier.officialFreeLimits.workersDailyRequests.toLocaleString()}/day`],
                ['R2 Storage Used', `${(freeTier.r2Storage.used_bytes / 1048576).toFixed(2)} MB / ${(Number(freeTier.rules.r2StorageBytesCap) / 1073741824).toFixed(1)} GB`, 'Official Free: 10 GB/mo'],
                ['R2 Class A Ops (Month)', `${freeTier.counters.r2ClassAOpsMonth} / ${freeTier.rules.r2MonthlyClassAOpsCap}`, 'Official Free: 1,000,000/mo'],
                ['R2 Class B Ops (Month)', `${freeTier.counters.r2ClassBOpsMonth} / ${freeTier.rules.r2MonthlyClassBOpsCap}`, 'Official Free: 10,000,000/mo'],
                ['KV Writes (Today)', `${freeTier.counters.kvWritesToday} / ${freeTier.rules.kvDailyWritesCap}`, 'Official Free: 1,000/day'],
              ].map(([title, val, sub]) => (
                <div key={String(title)} style={cardStyle}>
                  <small style={{ color: '#64748b', fontWeight: 700 }}>{title}</small>
                  <div style={{ fontSize: 18, fontWeight: 800, margin: '6px 0 4px' }}>{val}</div>
                  <small style={{ color: '#059669', fontWeight: 600 }}>{sub}</small>
                </div>
              ))}
            </div>
          </div>
        )}

        {tab === 'security' && (
          <div>
            <div style={cardStyle}>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <h3>Staff &amp; Payment Verifier Accounts ({staff.length})</h3>
                <button
                  className="vk-btn-solar"
                  onClick={async () => {
                    const res = await api<{ otpauthUri: string; secret: string }>('/api/v1/auth/staff/mfa/setup', { method: 'POST' });
                    setNotice(`MFA Enabled! Secret: ${res.secret}`);
                  }}
                >
                  Enable MFA on My Account
                </button>
              </div>
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  const fd = new FormData(e.currentTarget);
                  await api('/api/v1/admin/staff', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      name: fd.get('name'),
                      email: fd.get('email'),
                      password: fd.get('password'),
                      roleCode: fd.get('roleCode'),
                    }),
                  });
                  setNotice('Staff account created.');
                  await loadDashboardData();
                }}
                style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}
              >
                <input name="name" placeholder="Name" required />
                <input name="email" type="email" placeholder="Email" required />
                <input name="password" type="password" minLength={10} placeholder="Password (min 10)" required />
                <select name="roleCode">
                  <option value="payment_verifier">Payment Verifier</option>
                  <option value="admin">Admin</option>
                  <option value="super_admin">Super Admin</option>
                </select>
                <button type="submit" className="vk-btn-grad">Create Staff</button>
              </form>
              {staff.map((s) => (
                <div key={String(s.id)} style={{ padding: '6px 0', borderBottom: '1px solid #e2e8f0' }}>
                  <strong>{String(s.name)}</strong> ({String(s.email)}) — <StatusBadge status={String(s.role_code)} />
                </div>
              ))}
            </div>

            <div style={cardStyle}>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <h3>Database Backups ({backups.length})</h3>
                <button
                  className="vk-btn-grad"
                  onClick={async () => {
                    const b = await api<{ backupId: string; checksumSha256: string }>('/api/v1/admin/backups/export', { method: 'POST' });
                    setNotice(`Catalog backup ${b.backupId} exported (SHA-256: ${b.checksumSha256.slice(0, 12)}...)`);
                    await loadDashboardData();
                  }}
                >
                  Export Catalog Backup
                </button>
              </div>
              {backups.map((b) => (
                <div key={String(b.id)} style={{ fontSize: 13, padding: '4px 0' }}>
                  {String(b.id)} • {String(b.shard_domain)} • Checksum: <code>{String(b.checksum_sha256).slice(0, 16)}...</code> • <StatusBadge status={String(b.status)} />
                </div>
              ))}
            </div>

            <div style={cardStyle}>
              <h3>Immutable Security &amp; Audit Logs ({logs.length})</h3>
              {logs.slice(0, 20).map((l) => (
                <div key={String(l.id)} style={{ fontSize: 12.5, padding: '5px 0', borderBottom: '1px solid #f1f5f9' }}>
                  <strong>{String(l.action)}</strong> by {String(l.actor_role)} ({String(l.actor_id)}) • {formatIST(String(l.created_at))}
                </div>
              ))}
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
