import React, { useEffect, useState } from 'react';
import { formatINR, formatIST } from '@vkshop/shared';
import { ErrorPanel, ForcePasswordChangePage, GlobalLoadingIndicator, LoadingPanel, StatusBadge, UnifiedAuthPage, VkLogo, clearSessionToken, getCachedSessionUser, getSessionToken, resolveWsUrl, saveCachedSessionUser, useTheme, vkApiFetch } from '@vkshop/ui';
import { VkshopAdminTabs, type VkshopAdminSummary } from './VkshopAdminTabs.tsx';
import { MultiCloudInfraTab, type InfraOverview } from './MultiCloudInfraTab.tsx';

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

const api = vkApiFetch;

const cardStyle: React.CSSProperties = {
  background: 'var(--bg-secondary)',
  color: 'var(--text-primary)',
  border: '1px solid var(--border-color)',
  borderRadius: 16,
  padding: 18,
  marginBottom: 16,
  boxShadow: 'var(--shadow-sm)',
};

export function App() {
  const { theme, toggleTheme } = useTheme();
  const [user, setUser] = useState<{ sub: string; name: string; email: string; role: string; mustChangePassword?: boolean } | null>(() => {
    const hasToken = Boolean(getSessionToken());
    const cached = hasToken ? getCachedSessionUser() : null;
    if (cached && ['super_admin', 'admin', 'sub_admin'].includes(cached.role)) {
      return {
        sub: cached.sub || cached.id || '',
        name: cached.name,
        email: cached.email,
        role: cached.role,
        mustChangePassword: cached.mustChangePassword,
      };
    }
    return null;
  });
  const [superAdminExists, setSuperAdminExists] = useState(true);
  const [tab, setTabState] = useState<AdminTab>(() => {
    const t = new URLSearchParams(window.location.search).get('tab') as AdminTab | null;
    return t || 'overview';
  });
  const [selectedProdIds, setSelectedProdIds] = useState<string[]>([]);

  const setTab = (nextTab: AdminTab, push = true) => {
    setTabState(nextTab);
    if (push && nextTab !== tab) {
      try {
        const url = nextTab === 'overview' ? '/admin/' : `/admin/?tab=${encodeURIComponent(nextTab)}`;
        window.history.pushState({ vkAdminTab: nextTab }, '', url);
      } catch {
        // ignore
      }
    }
  };
  const [overview, setOverview] = useState<Record<string, unknown> | null>(null);
  const [vkSummary, setVkSummary] = useState<VkshopAdminSummary | null>(null);
  const [whatsappMsgs, setWhatsappMsgs] = useState<Array<Record<string, unknown>>>([]);
  const [whatsappFilter, setWhatsappFilter] = useState('ALL');
  const [notifications, setNotifications] = useState<Array<Record<string, unknown>>>([]);
  const [infra, setInfra] = useState<InfraOverview | null>(null);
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
  const [paymentConfigs, setPaymentConfigs] = useState<{
    providers: Record<string, { enabled: boolean; mode: string; config: Record<string, unknown> }>;
    checkoutOptions: { enableUpi: boolean; enableCod: boolean; enableRazorpay: boolean; enableCashfree: boolean };
  } | null>(null);
  const [upiDraft, setUpiDraft] = useState({
    upiId: 'vkshop@upi',
    merchantName: 'VKSHOP INDIA',
    expiryMinutes: '20',
    minInr: '10',
    maxInr: '100000',
    instructions: 'Scan QR with any UPI app and submit your 12-digit UTR for verification.',
  });
  const [freeTier, setFreeTier] = useState<{
    totalProjectCostUsd: number;
    officialFreeLimits: Record<string, number>;
    rules: Record<string, number | boolean>;
    counters: Record<string, number | string>;
    r2Storage: { used_bytes: number; reserved_bytes: number; bucket_count: number };
    r2CatalogSnapshot: { servedFrom: string; generatedAt: string; productCount: number; categoryCount: number };
  } | null>(null);
  const [firewallBundle, setFirewallBundle] = useState<{
    nodeStats: Array<Record<string, unknown>>;
    totalBlockedTodayCluster: number;
  } | null>(null);
  const upiDirtyRef = React.useRef(false);
  const [upiStatusMsg, setUpiStatusMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(() => !(Boolean(getSessionToken()) && Boolean(getCachedSessionUser())));
  const [dashboardBusy, setDashboardBusy] = useState(false);
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const loadAuth = async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const [me, boot] = await Promise.all([
        api<{ user: typeof user }>('/api/v1/auth/me'),
        api<{ superAdminExists: boolean }>('/api/v1/auth/staff/bootstrap-status'),
      ]);
      if (me.user) {
        setUser(me.user);
        saveCachedSessionUser(me.user);
      } else {
        clearSessionToken();
        setUser(null);
      }
      setSuperAdminExists(boot.superAdminExists);
    } catch (e) {
      if (!getSessionToken()) {
        setError(e instanceof Error ? e.message : 'Failed to verify session');
      }
    } finally {
      if (!silent) setLoading(false);
    }
  };

  const loadDashboardData = async (_silent = true) => {
    if (!user || !['super_admin', 'admin', 'sub_admin'].includes(user.role)) return;
    setDashboardBusy(false);
    try {
      const isSuper = user.role === 'super_admin';
      const bundle = await api<{
        overview: Record<string, unknown> | null;
        categories: Array<Record<string, unknown>>;
        products: Array<Record<string, unknown>>;
        inventory: Array<Record<string, unknown>>;
        orders: Array<Record<string, unknown>>;
        vkSummary: VkshopAdminSummary | null;
        whatsappMessages: Array<Record<string, unknown>>;
        notifications: Array<Record<string, unknown>>;
        paymentConfigs: NonNullable<typeof paymentConfigs> | null;
        registry: NonNullable<typeof registry> | null;
        infra: InfraOverview | null;
        staff: Array<Record<string, unknown>>;
        auditLogs: Array<Record<string, unknown>>;
        backups: Array<Record<string, unknown>>;
        freeTier: NonNullable<typeof freeTier> | null;
        firewall: { nodeStats: Array<Record<string, unknown>>; totalBlockedTodayCluster: number } | null;
      }>(`/api/v1/admin/dashboard-bundle?whatsappStatus=${encodeURIComponent(whatsappFilter)}`);

      setOverview(bundle.overview);
      setCategories(bundle.categories ?? []);
      setProducts(bundle.products ?? []);
      setInventory(bundle.inventory ?? []);
      setOrders(bundle.orders ?? []);
      setVkSummary(bundle.vkSummary);
      setWhatsappMsgs(bundle.whatsappMessages ?? []);
      setNotifications(bundle.notifications ?? []);
      if (bundle.paymentConfigs) {
        setPaymentConfigs(bundle.paymentConfigs);
        if (!upiDirtyRef.current) {
          const upi = bundle.paymentConfigs.providers?.direct_upi?.config ?? {};
          setUpiDraft({
            upiId: String(upi.upiId || 'vkshop@upi'),
            merchantName: String(upi.merchantName || 'VKSHOP INDIA'),
            expiryMinutes: String(upi.expiryMinutes || 20),
            minInr: String(Math.round(Number(upi.minAmountPaise || 1000) / 100)),
            maxInr: String(Math.round(Number(upi.maxAmountPaise || 10000000) / 100)),
            instructions: String(upi.instructions || 'Scan QR with any UPI app and submit your 12-digit UTR for verification.'),
          });
        }
      }

      if (isSuper) {
        if (bundle.registry) setRegistry(bundle.registry);
        if (bundle.infra) setInfra(bundle.infra);
        setStaff(bundle.staff ?? []);
        setLogs(bundle.auditLogs ?? []);
        setBackups(bundle.backups ?? []);
        if (bundle.freeTier) setFreeTier(bundle.freeTier);
        if (bundle.firewall) setFirewallBundle(bundle.firewall);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed loading admin data');
    } finally {
      setDashboardBusy(false);
    }
  };

  useEffect(() => {
    void loadAuth(false);
    try {
      const curTab = new URLSearchParams(window.location.search).get('tab') || 'overview';
      window.history.replaceState({ vkAdminTab: curTab }, '', window.location.href);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    const onPop = (ev: PopStateEvent) => {
      const st = ev.state as { vkAdminTab?: AdminTab } | null;
      const fromUrl = new URLSearchParams(window.location.search).get('tab') as AdminTab | null;
      setTabState(st?.vkAdminTab || fromUrl || 'overview');
      setMobileMenuOpen(false);
    };
    const onHwBack = (ev: Event) => {
      if (mobileMenuOpen) {
        ev.preventDefault();
        setMobileMenuOpen(false);
        return;
      }
      if (tab !== 'overview') {
        ev.preventDefault();
        if (window.history.length > 1) {
          window.history.back();
        } else {
          setTabState('overview');
        }
      }
    };
    window.addEventListener('popstate', onPop);
    window.addEventListener('vk-hardware-back', onHwBack);
    return () => {
      window.removeEventListener('popstate', onPop);
      window.removeEventListener('vk-hardware-back', onHwBack);
    };
  }, [tab, mobileMenuOpen]);

  useEffect(() => {
    if (user && ['super_admin', 'admin', 'sub_admin'].includes(user.role) && !user.mustChangePassword) {
      void loadDashboardData();
    }
  }, [user?.sub, user?.role, user?.mustChangePassword, whatsappFilter]);

  useEffect(() => {
    if (!user || !['super_admin', 'admin', 'sub_admin'].includes(user.role) || user.mustChangePassword) return;
    let wsConnected = false;
    const poll = setInterval(() => {
      if (!document.hidden && !wsConnected) void loadDashboardData(true);
    }, 180_000);
    const token = getSessionToken();
    const wsUrl = resolveWsUrl(`/ws/realtime${token ? `?token=${encodeURIComponent(token)}` : ''}`);
    let ws: WebSocket | null = null;
    let alive = true;
    let lastWsRefresh = 0;
    try {
      ws = new WebSocket(wsUrl);
      ws.onopen = () => {
        wsConnected = true;
      };
      ws.onclose = () => {
        wsConnected = false;
      };
      ws.onmessage = (ev) => {
        if (!alive) return;
        try {
          const msg = JSON.parse(String(ev.data)) as { event?: string };
          if (msg.event && ['WHATSAPP_ACTIVITY', 'WHATSAPP_CLAIMED', 'WHATSAPP_UPDATED', 'PASSWORD_RESET_REQUESTED', 'NEW_ORDER', 'RETURN_REQUESTED', 'STORE_DELETED', 'SELLER_APPLIED', 'PLATFORM_FEATURES_UPDATED', 'COMPLAINT_RAISED', 'COMPLAINT_UPDATED', 'CATALOG_UPDATED', 'CUSTOMER_UPDATED', 'CLUSTER_SYNC_UPDATED'].includes(msg.event)) {
            const now = Date.now();
            if (now - lastWsRefresh > 2000) {
              lastWsRefresh = now;
              void loadDashboardData(true);
            }
          }
        } catch {
          // ignore
        }
      };
    } catch {
      // fallback polling remains available
    }
    return () => {
      alive = false;
      clearInterval(poll);
      ws?.close();
    };
  }, [user?.sub, user?.role, user?.mustChangePassword]);

  if (loading) return <div style={{ minHeight: '100vh', background: 'var(--bg-primary)' }} />;

  if (user?.mustChangePassword) {
    return (
      <ForcePasswordChangePage
        userEmail={user.email}
        userName={user.name}
        userRole={user.role}
        onPasswordUpdated={async (res) => {
          setUser({
            sub: res.user.id,
            name: res.user.name,
            email: res.user.email,
            role: res.user.role,
            mustChangePassword: false,
          });
          await loadAuth(true);
        }}
        onLogout={async () => {
          await api('/api/v1/auth/logout', { method: 'POST' });
          clearSessionToken();
          setUser(null);
        }}
      />
    );
  }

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
          setUser({
            sub: res.user.id,
            name: res.user.name,
            email: res.user.email,
            role: res.user.role,
            mustChangePassword: res.user.mustChangePassword,
          });
          await loadAuth(true);
        }}
      />
    );
  }

  const runAdminTask = async (label: string, fn: () => Promise<void>) => {
    setActionBusy(label);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Action failed');
    } finally {
      setActionBusy(null);
    }
  };

  const orderStats = (overview?.orders ?? {}) as Record<string, number>;
  const storageStats = (overview?.storage ?? {}) as Record<string, number>;

  return (
    <div className="vk-admin-shell">
      <GlobalLoadingIndicator />
      <aside className="vk-admin-sidebar">
        <div className="vk-admin-mobile-bar">
          <VkLogo size={36} lightText subtitle="Admin Center" />
          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <button
              type="button"
              onClick={async () => {
                await api('/api/v1/auth/logout', { method: 'POST' });
                clearSessionToken();
                setUser(null);
              }}
              style={{ border: '1px solid rgba(248,113,113,0.45)', background: 'rgba(239,68,68,0.2)', color: '#fecaca', borderRadius: 8, padding: '6px 10px', fontWeight: 700, cursor: 'pointer', fontSize: 12 }}
            >
              Sign Out
            </button>
            <button
              type="button"
              onClick={() => setMobileMenuOpen((v) => !v)}
              style={{ border: '1px solid rgba(255,255,255,0.2)', background: 'rgba(255,255,255,0.08)', color: '#fff', borderRadius: 8, padding: '6px 10px', fontWeight: 700, cursor: 'pointer', fontSize: 12.5 }}
            >
              {mobileMenuOpen ? '✕ Close' : '☰ Menu'}
            </button>
          </div>
        </div>
        <div style={{ marginBottom: 10, display: mobileMenuOpen ? 'block' : undefined }}>
          <div className="vk-admin-desktop-logo" style={{ marginBottom: 10 }}>
            <VkLogo size={42} lightText subtitle="Admin Command Center" />
          </div>
          <div style={{ fontSize: 12, color: '#cbd5e1', background: 'rgba(255,255,255,0.06)', padding: '8px 10px', borderRadius: 10 }}>
            <strong>{user.name}</strong>
            <div style={{ marginTop: 4 }}><StatusBadge status={user.role} /></div>
          </div>
        </div>

        <div className={`vk-admin-nav-list ${mobileMenuOpen ? 'vk-mobile-open' : ''}`}>
          {(
            [
              ['overview', 'Overview'],
              ['sellers', `Sellers (${vkSummary?.stores.filter((s) => s.status === 'Pending').length ?? 0} Pending)`],
              ['commissions', 'Commissions & Reports'],
              ['whatsapp', `WhatsApp & Resets (${(vkSummary?.pendingWhatsappCount ?? 0) + ((vkSummary?.passwordResetRequests ?? []).filter((r) => r.status === 'PENDING').length)})`],
              ['banners', 'Banners, Brands & Notices'],
              ['returns', 'Returns & Complaints'],
              ['catalog', 'Catalog & Media'],
              ['inventory', 'Inventory'],
              ['orders', 'Orders'],
              ['storage', 'Accounts, D1 & R2 (9.5 GB)'],
              ['payments', 'Payments & UPI'],
              ['sub_admins', 'Sub-Admins & Settings'],
              ['free_tier', '$0 Free Tier Rules'],
              ['security', 'Security & Backups'],
            ] as Array<[AdminTab, string]>
          ).map(([t, lbl]) => (
            <button
              key={t}
              onClick={() => {
                setTab(t);
                setMobileMenuOpen(false);
              }}
              style={{
                textAlign: 'left',
                padding: '9px 13px',
                borderRadius: 10,
                border: 'none',
                cursor: 'pointer',
                background:
                  tab === t
                    ? 'linear-gradient(135deg, #2563eb 0%, #06b6d4 100%)'
                    : 'rgba(255,255,255,0.04)',
                color: '#fff',
                fontWeight: 700,
                fontSize: 13,
              }}
            >
              {lbl}
            </button>
          ))}
        </div>

        <div style={{ marginTop: 'auto', display: mobileMenuOpen ? 'flex' : 'flex', flexDirection: 'row', flexWrap: 'wrap', gap: 10, paddingTop: 10, alignItems: 'center' }}>
          <a href="/" style={{ color: '#7dd3fc', fontSize: 13, textDecoration: 'none' }}>Storefront ↗</a>
          <a href="/verifier/" style={{ color: '#f9a8d4', fontSize: 13, textDecoration: 'none' }}>Payment Verifier ↗</a>
          <button
            onClick={async () => {
              await api('/api/v1/auth/logout', { method: 'POST' });
              clearSessionToken();
              setUser(null);
            }}
            style={{ padding: '7px 12px', borderRadius: 8, border: 'none', cursor: 'pointer', fontWeight: 700, marginLeft: 'auto' }}
          >
            Sign Out
          </button>
        </div>
      </aside>

      <main className="vk-admin-main">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 18, flexWrap: 'wrap', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <button
              type="button"
              onClick={() => {
                if (tab !== 'overview') {
                  if (window.history.length > 1) window.history.back();
                  else setTab('overview');
                } else {
                  window.location.href = '/';
                }
              }}
              style={{ border: '1px solid var(--border-color)', background: 'var(--bg-secondary)', color: 'var(--text-primary)', borderRadius: 10, padding: '6px 12px', cursor: 'pointer', fontWeight: 700 }}
            >
              {tab !== 'overview' ? '← Back' : '← Storefront'}
            </button>
            <h1 style={{ margin: 0, fontSize: 20, textTransform: 'capitalize' }}>VKSHOP • {tab.replace('_', ' ')}</h1>
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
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
                onSubmit={(e) => {
                  e.preventDefault();
                  const formEl = e.currentTarget;
                  const fd = new FormData(formEl);
                  void runAdminTask('Publishing Product & Uploading Media...', async () => {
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
                    formEl.reset();
                    await loadDashboardData();
                  });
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
                <button type="submit" className="vk-btn-grad" style={{ marginTop: 10 }} disabled={Boolean(actionBusy)}>
                  {actionBusy ? 'Saving...' : 'Save Product'}
                </button>
              </form>
            </div>
            <div style={cardStyle}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10, marginBottom: 12 }}>
                <h3 style={{ margin: 0 }}>Active Products ({products.length})</h3>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  {selectedProdIds.length > 0 && (
                    <button
                      type="button"
                      disabled={Boolean(actionBusy)}
                      onClick={() => {
                        if (!window.confirm(`Permanently delete ${selectedProdIds.length} selected product(s) from Catalog & R2 across all nodes?`)) return;
                        void runAdminTask('Deleting selected products...', async () => {
                          await api('/api/v1/admin/products/bulk-delete', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ ids: selectedProdIds }),
                          });
                          setSelectedProdIds([]);
                          setNotice(`Permanently deleted ${selectedProdIds.length} product(s).`);
                          await loadDashboardData();
                        });
                      }}
                      style={{ background: '#dc2626', color: '#fff', border: 'none', borderRadius: 8, padding: '7px 12px', fontWeight: 700, cursor: 'pointer' }}
                    >
                      🗑 Delete Selected ({selectedProdIds.length})
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={Boolean(actionBusy)}
                    onClick={() => {
                      if (!window.confirm('Remove all pre-loaded demo/sample products permanently across Hub & Peer?')) return;
                      void runAdminTask('Removing sample products...', async () => {
                        const res = await api<{ deletedCount: number }>('/api/v1/admin/products/bulk-delete', {
                          method: 'POST',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ removeSampleProducts: true }),
                        });
                        setSelectedProdIds([]);
                        setNotice(res.deletedCount > 0 ? `Removed ${res.deletedCount} sample product(s) permanently!` : 'No sample products remain in catalog.');
                        await loadDashboardData();
                      });
                    }}
                    style={{ background: '#ea580c', color: '#fff', border: 'none', borderRadius: 8, padding: '7px 12px', fontWeight: 700, cursor: 'pointer' }}
                  >
                    🧹 Remove Sample Products
                  </button>
                </div>
              </div>
              {products.length === 0 ? (
                <p style={{ color: 'var(--text-muted)' }}>No active products in catalog.</p>
              ) : (
                products.map((p) => {
                  const pid = String(p.id);
                  const checked = selectedProdIds.includes(pid);
                  return (
                    <div key={pid} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10, padding: '10px 0', borderBottom: '1px solid var(--border-color)' }}>
                      <label style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) => {
                            setSelectedProdIds((prev) =>
                              e.target.checked ? [...prev, pid] : prev.filter((x) => x !== pid)
                            );
                          }}
                        />
                        <div>
                          <strong>{String(p.title_en)}</strong> <small>({String(p.sku)})</small>
                          <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                            {String(p.category_name_en || p.category_id || '')} • {String(p.seller_name || 'VKSHOP')}
                          </div>
                        </div>
                      </label>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                        <span>{formatINR(Number(p.price_paise))} • Stock: {Number(p.availableStock ?? 0)}</span>
                        <button
                          type="button"
                          disabled={Boolean(actionBusy)}
                          onClick={() => {
                            if (!window.confirm(`Permanently delete "${String(p.title_en)}" (${String(p.sku)}) from Catalog & R2?`)) return;
                            void runAdminTask(`Deleting ${String(p.sku)}...`, async () => {
                              await api(`/api/v1/admin/products/${encodeURIComponent(pid)}`, { method: 'DELETE' });
                              setSelectedProdIds((prev) => prev.filter((x) => x !== pid));
                              setNotice(`Product "${String(p.title_en)}" deleted permanently.`);
                              await loadDashboardData();
                            });
                          }}
                          style={{ background: '#dc2626', color: '#fff', border: 'none', borderRadius: 8, padding: '6px 10px', fontWeight: 700, cursor: 'pointer', fontSize: 12.5 }}
                        >
                          🗑 Delete
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}

        {tab === 'inventory' && (
          <div style={cardStyle}>
            <h2>Warehouse Inventory</h2>
            {inventory.map((row) => (
              <div key={String(row.id)} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, padding: '8px 0', borderBottom: '1px solid var(--border-color)' }}>
                <div><strong>{String(row.sku)}</strong> ({String(row.warehouse_code)} • {String(row.city)})</div>
                <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
                  <span>Available: <strong>{Number(row.available_qty)}</strong> | Reserved: {Number(row.reserved_qty)}</span>
                  <button
                    className="vk-btn-grad"
                    style={{ padding: '6px 12px' }}
                    disabled={Boolean(actionBusy)}
                    onClick={() =>
                      void runAdminTask(`Restocking ${String(row.sku)}...`, async () => {
                        await api('/api/v1/admin/inventory/adjust', {
                          method: 'POST',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ inventoryId: row.id, quantityDelta: 10, reason: 'Admin restock +10' }),
                        });
                        setNotice(`Restocked ${String(row.sku)} (+10).`);
                        await loadDashboardData();
                      })
                    }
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
              <div key={String(o.id)} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '10px 0', borderBottom: '1px solid var(--border-color)', flexWrap: 'wrap', gap: 8 }}>
                <div>
                  <strong>{String(o.order_number)}</strong> — {String(o.customer_name)} ({formatINR(Number(o.total_paise))})
                  <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{formatIST(String(o.created_at))}</div>
                </div>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  <StatusBadge status={String(o.payment_channel || o.payment_method).toUpperCase()} />
                  <StatusBadge status={String(o.payment_status)} />
                  <StatusBadge status={`Admin: ${String(o.admin_verified_status || 'PENDING')}`} />
                  <StatusBadge status={`Seller: ${String(o.seller_acceptance_status || 'AWAITING_ADMIN')}`} />
                  <StatusBadge status={String(o.order_status)} />
                  <select
                    value={String(o.order_status)}
                    disabled={Boolean(actionBusy)}
                    onChange={(e) => {
                      const nextStatus = e.target.value;
                      void runAdminTask(`Updating ${String(o.order_number)} status...`, async () => {
                        await api(`/api/v1/admin/orders/${o.id}/status`, {
                          method: 'PATCH',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ status: nextStatus }),
                        });
                        setNotice(`Order ${String(o.order_number)} updated to ${nextStatus}.`);
                        await loadDashboardData();
                      });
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

        {tab === 'storage' && (
          <MultiCloudInfraTab
            infra={infra}
            initialFirewall={firewallBundle as { nodeStats: never[]; totalBlockedTodayCluster: number } | null}
            actionBusy={actionBusy}
            runAdminTask={runAdminTask}
            api={api}
            onRefresh={loadDashboardData}
            setNotice={(msg) => setNotice(msg)}
          />
        )}

        {tab === 'payments' && (
          <div>
            <div style={cardStyle}>
              <h2 style={{ marginTop: 0 }}>Checkout Payment Options (Live ON / OFF Controls)</h2>
              <p style={{ color: '#64748b', fontSize: 13.5, marginTop: 0 }}>
                Enable or disable customer checkout payment methods at any time. Changes take effect immediately on the storefront checkout.
              </p>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 12 }}>
                {(
                  [
                    ['enableUpi', '1. UPI UTR QR Payment', paymentConfigs?.checkoutOptions?.enableUpi ?? true],
                    ['enableCod', '2. Cash on Delivery (COD)', paymentConfigs?.checkoutOptions?.enableCod ?? true],
                    ['enableRazorpay', 'Razorpay Gateway', paymentConfigs?.checkoutOptions?.enableRazorpay ?? true],
                    ['enableCashfree', 'Cashfree Gateway', paymentConfigs?.checkoutOptions?.enableCashfree ?? true],
                  ] as Array<['enableUpi' | 'enableCod' | 'enableRazorpay' | 'enableCashfree', string, boolean]>
                ).map(([key, label, isOn]) => (
                  <div
                    key={key}
                    style={{
                      padding: 14,
                      borderRadius: 12,
                      border: '1px solid #cbd5e1',
                      background: isOn ? '#f0fdf4' : '#fef2f2',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: 10,
                    }}
                  >
                    <div>
                      <strong style={{ display: 'block', color: '#0f172a' }}>{label}</strong>
                      <StatusBadge status={isOn ? 'ACTIVE' : 'OFFLINE'} />
                    </div>
                    <button
                      type="button"
                      className={isOn ? 'vk-btn-solar' : 'vk-btn-grad'}
                      disabled={Boolean(actionBusy)}
                      onClick={() =>
                        void runAdminTask(`Updating ${label}...`, async () => {
                          await api('/api/v1/admin/checkout-options', {
                            method: 'PUT',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ [key]: !isOn }),
                          });
                          setNotice(`${label} turned ${!isOn ? 'ON' : 'OFF'}!`);
                          await loadDashboardData();
                        })
                      }
                    >
                      {isOn ? 'Turn OFF' : 'Turn ON'}
                    </button>
                  </div>
                ))}
              </div>
            </div>

            <div style={cardStyle}>
              <h2 style={{ marginTop: 0 }}>Admin Live UPI ID &amp; Merchant Configuration</h2>
              <p style={{ color: '#0369a1', background: '#e0f2fe', padding: '10px 12px', borderRadius: 8, fontSize: 13 }}>
                All customers across VKSHOP (including Seller products) pay directly to this live Admin UPI ID: <strong><code>{upiDraft.upiId}</code></strong>
              </p>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  setUpiStatusMsg(null);
                  void runAdminTask('Saving Live Admin UPI Configuration...', async () => {
                    try {
                      const nextUpiId = upiDraft.upiId.trim();
                      const res = await api<{
                        updated: boolean;
                        config: {
                          upiId: string;
                          merchantName: string;
                          expiryMinutes: number;
                          minAmountPaise: number;
                          maxAmountPaise: number;
                          instructions: string;
                        };
                      }>('/api/v1/admin/payment-configs/upi', {
                        method: 'PUT',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                          upiId: nextUpiId,
                          merchantName: upiDraft.merchantName.trim() || 'VKSHOP INDIA',
                          storeName: 'VKSHOP',
                          instructions:
                            upiDraft.instructions.trim() ||
                            'Scan QR with any UPI app and submit your 12-digit UTR for verification.',
                          expiryMinutes: Math.max(5, Math.min(120, Number(upiDraft.expiryMinutes) || 20)),
                          minAmountPaise: Math.max(100, Math.round((Number(upiDraft.minInr) || 1) * 100)),
                          maxAmountPaise: Math.max(1000, Math.round((Number(upiDraft.maxInr) || 100000) * 100)),
                          manualVerificationEnabled: true,
                        }),
                      });
                      upiDirtyRef.current = false;
                      if (res?.config) {
                        setUpiDraft({
                          upiId: String(res.config.upiId || nextUpiId),
                          merchantName: String(res.config.merchantName || upiDraft.merchantName),
                          expiryMinutes: String(res.config.expiryMinutes || 20),
                          minInr: String(Math.round(Number(res.config.minAmountPaise || 100) / 100)),
                          maxInr: String(Math.round(Number(res.config.maxAmountPaise || 10000000) / 100)),
                          instructions: String(res.config.instructions || upiDraft.instructions),
                        });
                      }
                      const msg = `Live Admin UPI ID saved & synced: ${res?.config?.upiId || nextUpiId}`;
                      setNotice(msg);
                      setUpiStatusMsg({ kind: 'ok', text: msg });
                      await loadDashboardData();
                    } catch (err) {
                      const errText = err instanceof Error ? err.message : 'Failed saving UPI ID';
                      setUpiStatusMsg({ kind: 'err', text: errText });
                      throw err;
                    }
                  });
                }}
              >
              <div className="vk-grid-2">
                  <div>
                    <label style={{ fontSize: 12, fontWeight: 700 }}>Admin Live UPI ID *</label>
                    <input value={upiDraft.upiId} onChange={(e) => { upiDirtyRef.current = true; setUpiStatusMsg(null); setUpiDraft((p) => ({ ...p, upiId: e.target.value })); }} placeholder="merchant@upi" required style={{ width: '100%', padding: 8 }} />
                  </div>
                  <div>
                    <label style={{ fontSize: 12, fontWeight: 700 }}>Merchant Display Name *</label>
                    <input value={upiDraft.merchantName} onChange={(e) => { upiDirtyRef.current = true; setUpiStatusMsg(null); setUpiDraft((p) => ({ ...p, merchantName: e.target.value })); }} placeholder="Merchant Name" required style={{ width: '100%', padding: 8 }} />
                  </div>
                  <div>
                    <label style={{ fontSize: 12, fontWeight: 700 }}>QR Expiry (Minutes)</label>
                    <input type="number" value={upiDraft.expiryMinutes} onChange={(e) => { upiDirtyRef.current = true; setUpiStatusMsg(null); setUpiDraft((p) => ({ ...p, expiryMinutes: e.target.value })); }} required style={{ width: '100%', padding: 8 }} />
                  </div>
                  <div>
                    <label style={{ fontSize: 12, fontWeight: 700 }}>Min Order (₹)</label>
                    <input type="number" value={upiDraft.minInr} onChange={(e) => { upiDirtyRef.current = true; setUpiStatusMsg(null); setUpiDraft((p) => ({ ...p, minInr: e.target.value })); }} required style={{ width: '100%', padding: 8 }} />
                  </div>
                  <div>
                    <label style={{ fontSize: 12, fontWeight: 700 }}>Max Order (₹)</label>
                    <input type="number" value={upiDraft.maxInr} onChange={(e) => { upiDirtyRef.current = true; setUpiStatusMsg(null); setUpiDraft((p) => ({ ...p, maxInr: e.target.value })); }} required style={{ width: '100%', padding: 8 }} />
                  </div>
                </div>
                <textarea value={upiDraft.instructions} onChange={(e) => { upiDirtyRef.current = true; setUpiStatusMsg(null); setUpiDraft((p) => ({ ...p, instructions: e.target.value })); }} style={{ width: '100%', marginTop: 10, padding: 8 }} />
                {upiStatusMsg && (
                  <div
                    style={{
                      marginTop: 10,
                      padding: '8px 12px',
                      borderRadius: 8,
                      fontSize: 13,
                      fontWeight: 700,
                      background: upiStatusMsg.kind === 'ok' ? '#dcfce7' : '#fee2e2',
                      color: upiStatusMsg.kind === 'ok' ? '#166534' : '#991b1b',
                    }}
                  >
                    {upiStatusMsg.text}
                  </div>
                )}
                <button type="submit" className="vk-btn-grad" disabled={Boolean(actionBusy)} style={{ marginTop: 10 }}>
                  {actionBusy?.includes('UPI') ? 'Saving Live UPI ID...' : 'Save Live UPI ID & Settings'}
                </button>
              </form>
            </div>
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
                  disabled={Boolean(actionBusy)}
                  onClick={() =>
                    void runAdminTask('Rebuilding R2 Catalog JSON...', async () => {
                      const res = await api<{ productCount: number }>('/api/v1/admin/catalog/sync-r2', { method: 'POST' });
                      setNotice(`Rebuilt R2 Catalog JSON snapshot (${res.productCount} products).`);
                      await loadDashboardData();
                    })
                  }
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
                ['Observability Events (Today)', `${freeTier.counters.observabilityEventsToday ?? 0} / ${freeTier.rules.workersDailyObservabilityCap ?? 180000}`, 'Official Free: 200,000/day (Zero-Log Mode Active)'],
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
              <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
                <h3>Staff &amp; Payment Verifier Accounts ({staff.length})</h3>
                <button
                  className="vk-btn-solar"
                  disabled={Boolean(actionBusy)}
                  onClick={() =>
                    void runAdminTask('Enabling MFA on Account...', async () => {
                      const res = await api<{ otpauthUri: string; secret: string }>('/api/v1/auth/staff/mfa/setup', { method: 'POST' });
                      setNotice(`MFA Enabled! Secret: ${res.secret}`);
                    })
                  }
                >
                  Enable MFA on My Account
                </button>
              </div>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const formEl = e.currentTarget;
                  const fd = new FormData(formEl);
                  void runAdminTask('Creating Staff Account...', async () => {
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
                    formEl.reset();
                    await loadDashboardData();
                  });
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
                <button type="submit" className="vk-btn-grad" disabled={Boolean(actionBusy)}>Create Staff</button>
              </form>
              {staff.map((s) => (
                <div key={String(s.id)} style={{ padding: '6px 0', borderBottom: '1px solid var(--border-color)' }}>
                  <strong>{String(s.name)}</strong> ({String(s.email)}) — <StatusBadge status={String(s.role_code)} />
                </div>
              ))}
            </div>

            <div style={cardStyle}>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <h3>Database Backups ({backups.length})</h3>
                <button
                  className="vk-btn-grad"
                  disabled={Boolean(actionBusy)}
                  onClick={() =>
                    void runAdminTask('Exporting Catalog Backup...', async () => {
                      const b = await api<{ backupId: string; checksumSha256: string }>('/api/v1/admin/backups/export', { method: 'POST' });
                      setNotice(`Catalog backup ${b.backupId} exported (SHA-256: ${b.checksumSha256.slice(0, 12)}...)`);
                      await loadDashboardData();
                    })
                  }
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
                <div key={String(l.id)} style={{ fontSize: 12.5, padding: '5px 0', borderBottom: '1px solid var(--border-color)' }}>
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
