import React, { useEffect, useState } from 'react';
import { formatINR, formatIST } from '@vkshop/shared';
import { ErrorPanel, LoadingPanel, StatusBadge } from '@vkshop/ui';

type AdminTab = 'overview' | 'catalog' | 'inventory' | 'orders' | 'storage' | 'payments' | 'security';

async function api<T>(url: string, opts?: RequestInit): Promise<T> {
  const res = await fetch(url, { credentials: 'include', ...opts });
  const json = (await res.json()) as { ok: boolean; data: T; error?: { message: string } };
  if (!res.ok || !json.ok) throw new Error(json.error?.message || `HTTP ${res.status}`);
  return json.data;
}

const cardStyle: React.CSSProperties = {
  background: '#fff',
  border: '1px solid #cbd5e1',
  borderRadius: 10,
  padding: 16,
  marginBottom: 14,
};

export function App() {
  const [user, setUser] = useState<{ sub: string; name: string; email: string; role: string } | null>(null);
  const [superAdminExists, setSuperAdminExists] = useState(true);
  const [tab, setTab] = useState<AdminTab>('overview');
  const [overview, setOverview] = useState<Record<string, unknown> | null>(null);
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
    if (!user || (user.role !== 'super_admin' && user.role !== 'admin')) return;
    try {
      const [ov, cat, prd, inv, ord] = await Promise.all([
        api<Record<string, unknown>>('/api/v1/analytics/overview'),
        api<{ categories: Array<Record<string, unknown>> }>('/api/v1/categories'),
        api<{ items: Array<Record<string, unknown>> }>('/api/v1/products'),
        api<{ items: Array<Record<string, unknown>> }>('/api/v1/inventory'),
        api<{ orders: Array<Record<string, unknown>> }>('/api/v1/admin/orders'),
      ]);
      setOverview(ov);
      setCategories(cat.categories);
      setProducts(prd.items);
      setInventory(inv.items);
      setOrders(ord.orders);

      if (user.role === 'super_admin') {
        const [reg, stf, aud, bkp] = await Promise.all([
          api<NonNullable<typeof registry>>('/api/v1/admin/storage/registry'),
          api<{ staff: Array<Record<string, unknown>> }>('/api/v1/admin/staff'),
          api<{ logs: Array<Record<string, unknown>> }>('/api/v1/admin/audit-logs'),
          api<{ backups: Array<Record<string, unknown>> }>('/api/v1/admin/backups'),
        ]);
        setRegistry(reg);
        setStaff(stf.staff);
        setLogs(aud.logs);
        setBackups(bkp.backups);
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
  }, [user]);

  if (loading) return <LoadingPanel label="Loading VKSHOP Super Admin Console..." />;

  if (!user || (user.role !== 'super_admin' && user.role !== 'admin')) {
    return (
      <div style={{ maxWidth: 460, margin: '60px auto', ...cardStyle }}>
        <h2>{superAdminExists ? 'VKSHOP Staff / Admin Login' : 'Bootstrap First Super Admin'}</h2>
        {error && <ErrorPanel message={error} />}
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            setError(null);
            const fd = new FormData(e.currentTarget);
            try {
              if (!superAdminExists) {
                await api('/api/v1/auth/staff/bootstrap', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    name: fd.get('name'),
                    email: fd.get('email'),
                    password: fd.get('password'),
                  }),
                });
              } else {
                await api('/api/v1/auth/staff/login', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    email: fd.get('email'),
                    password: fd.get('password'),
                    totpCode: String(fd.get('totpCode') || '').trim() || undefined,
                  }),
                });
              }
              await loadAuth();
            } catch (err) {
              setError(err instanceof Error ? err.message : 'Login failed');
            }
          }}
        >
          {!superAdminExists && (
            <div style={{ marginBottom: 10 }}>
              <label>Full Name</label>
              <input name="name" required style={{ width: '100%', padding: 9 }} defaultValue="VKSHOP Super Admin" />
            </div>
          )}
          <div style={{ marginBottom: 10 }}>
            <label>Email</label>
            <input name="email" type="email" required style={{ width: '100%', padding: 9 }} />
          </div>
          <div style={{ marginBottom: 10 }}>
            <label>Password (min 10 chars)</label>
            <input name="password" type="password" minLength={10} required style={{ width: '100%', padding: 9 }} />
          </div>
          {superAdminExists && (
            <div style={{ marginBottom: 10 }}>
              <label>MFA TOTP Code (if enabled)</label>
              <input name="totpCode" placeholder="6-digit code" style={{ width: '100%', padding: 9 }} />
            </div>
          )}
          <button type="submit" style={{ width: '100%', padding: 11, background: '#0f172a', color: '#fff', border: 'none', borderRadius: 8, fontWeight: 700, cursor: 'pointer' }}>
            {superAdminExists ? 'Sign In' : 'Create Super Admin'}
          </button>
        </form>
        <p style={{ marginTop: 12, fontSize: 13 }}><a href="/">← Back to Storefront</a></p>
      </div>
    );
  }

  const orderStats = (overview?.orders ?? {}) as Record<string, number>;
  const storageStats = (overview?.storage ?? {}) as Record<string, number>;

  return (
    <div style={{ display: 'grid', gridTemplateColumns: '230px 1fr', minHeight: '100vh' }}>
      <aside style={{ background: '#0f172a', color: '#fff', padding: 18, display: 'flex', flexDirection: 'column', gap: 8 }}>
        <strong style={{ fontSize: 18, marginBottom: 6 }}>VKSHOP Admin</strong>
        <small style={{ color: '#94a3b8', marginBottom: 12 }}>{user.name} ({user.role})</small>
        {(['overview', 'catalog', 'inventory', 'orders', 'storage', 'payments', 'security'] as AdminTab[]).map((t) => (
          <button
            key={t}
            onClick={() => setTab(t)}
            style={{
              textAlign: 'left',
              padding: '9px 12px',
              borderRadius: 8,
              border: 'none',
              cursor: 'pointer',
              background: tab === t ? '#2563eb' : 'transparent',
              color: '#fff',
              fontWeight: 600,
              textTransform: 'capitalize',
            }}
          >
            {t}
          </button>
        ))}
        <div style={{ marginTop: 'auto', display: 'flex', flexDirection: 'column', gap: 8 }}>
          <a href="/" style={{ color: '#93c5fd', fontSize: 13 }}>Storefront ↗</a>
          <a href="/verifier/" style={{ color: '#93c5fd', fontSize: 13 }}>Payment Verifier ↗</a>
          <button
            onClick={async () => {
              await api('/api/v1/auth/logout', { method: 'POST' });
              setUser(null);
            }}
            style={{ padding: 8, borderRadius: 6, border: 'none', cursor: 'pointer' }}
          >
            Logout
          </button>
        </div>
      </aside>

      <main style={{ padding: 22 }}>
        {notice && <div style={{ ...cardStyle, background: '#dcfce7', borderColor: '#86efac' }}>{notice}</div>}
        {error && <ErrorPanel message={error} />}

        {tab === 'overview' && (
          <div>
            <h2>Platform Overview (Live D1 Telemetry)</h2>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 14 }}>
              <div style={cardStyle}><small>Paid Revenue</small><h3>{formatINR(orderStats.paid_revenue_paise ?? 0)}</h3></div>
              <div style={cardStyle}><small>Total Orders</small><h3>{orderStats.total_orders ?? 0}</h3></div>
              <div style={cardStyle}><small>Pending UPI Verifications</small><h3>{Number(overview?.pendingVerifications ?? 0)}</h3></div>
              <div style={cardStyle}><small>Active Products</small><h3>{Number(overview?.activeProducts ?? 0)}</h3></div>
              <div style={cardStyle}><small>Registered Customers</small><h3>{Number(overview?.customers ?? 0)}</h3></div>
              <div style={cardStyle}><small>R2 Pool Usage</small><h3>{((storageStats.used_bytes ?? 0) / 1048576).toFixed(2)} MB / {((storageStats.capacity_bytes ?? 0) / 1048576).toFixed(0)} MB</h3></div>
            </div>
          </div>
        )}

        {tab === 'catalog' && (
          <div>
            <h2>Catalog &amp; R2 Media Management</h2>
            <div style={cardStyle}>
              <h3>Create Product</h3>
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
                <button type="submit" style={{ marginTop: 10, padding: '9px 16px', background: '#2563eb', color: '#fff', border: 'none', borderRadius: 8, cursor: 'pointer' }}>Save Product</button>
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
            <h2>Multi-Account Cloudflare Resource &amp; R2 Storage Registry</h2>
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
                <button type="submit">Add Account</button>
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
                <button type="submit">Add Bucket</button>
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
              <button type="submit" style={{ marginTop: 10 }}>Save UPI Config</button>
            </form>
          </div>
        )}

        {tab === 'security' && (
          <div>
            <div style={cardStyle}>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <h3>Staff &amp; Payment Verifier Accounts ({staff.length})</h3>
                <button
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
                <button type="submit">Create Staff</button>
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
