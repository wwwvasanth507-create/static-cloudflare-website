import React, { useEffect, useState } from 'react';
import { formatINR, formatIST, resolveStoreLogoUrl } from '@vkshop/shared';
import { ErrorPanel, LoadingPanel, StatusBadge, beginGlobalLoading, getSessionToken, resolveApiUrl, resolveWsUrl, vkApiFetch, vkRawFetch } from '@vkshop/ui';

type SellerTab =
  | 'overview'
  | 'products'
  | 'orders'
  | 'returns'
  | 'complaints'
  | 'reviews'
  | 'qa'
  | 'commission'
  | 'verifiers'
  | 'cid'
  | 'feedback'
  | 'settings';

const api = vkApiFetch;

function parseJsonSafe<T>(raw: unknown, fallback: T): T {
  try {
    return raw ? (JSON.parse(String(raw)) as T) : fallback;
  } catch {
    return fallback;
  }
}

function formatAddressLines(addr: Record<string, string>) {
  const line1 = [addr.doorNo, addr.street, addr.line1, addr.line2].filter(Boolean).join(', ');
  const line2 = [addr.villageCity || addr.city, addr.postName, addr.talukName, addr.district]
    .filter(Boolean)
    .join(', ');
  return { line1, line2 };
}

export function SellerPortal({
  categories,
  onCatalogChanged,
  onLogout,
}: {
  categories: Array<{ id: string; name_en: string }>;
  onCatalogChanged: () => Promise<void>;
  onLogout?: () => void;
}) {
  const [tab, setTabState] = useState<SellerTab>(() => {
    const st = new URLSearchParams(window.location.search).get('stab') as SellerTab | null;
    return st || 'overview';
  });
  const [storeLogoFile, setStoreLogoFile] = useState<File | null>(null);

  const setTab = (nextTab: SellerTab, push = true) => {
    setTabState(nextTab);
    if (push && nextTab !== tab) {
      try {
        const url = nextTab === 'overview' ? '/?view=seller' : `/?view=seller&stab=${encodeURIComponent(nextTab)}`;
        window.history.pushState({ vkPage: 'seller', vkSellerTab: nextTab }, '', url);
      } catch {
        // ignore
      }
    }
  };
  const [weekOffset, setWeekOffset] = useState(0);
  const [data, setData] = useState<{
    store: Record<string, unknown>;
    stats: Record<string, number>;
    weeklyChart: { labels: string[]; dataPaise: number[]; weekStart: string };
    adminUpiId: string;
    products: Array<Record<string, unknown>>;
    orders: Array<Record<string, unknown>>;
    returns: Array<Record<string, unknown>>;
    complaints?: Array<Record<string, unknown>>;
    reviews: Array<Record<string, unknown>>;
    questions: Array<Record<string, unknown>>;
    notices: Array<Record<string, unknown>>;
    verifiers: Array<Record<string, unknown>>;
    commissionPayments: Array<Record<string, unknown>>;
    commissionReports: Array<Record<string, unknown>>;
  } | null>(null);
  const [complaintReplyInputs, setComplaintReplyInputs] = useState<Record<string, string>>({});
  const [complaintStatusInputs, setComplaintStatusInputs] = useState<Record<string, 'Investigating' | 'Resolved'>>({});
  const [loading, setLoading] = useState(true);
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [orderDetailLoading, setOrderDetailLoading] = useState(false);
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

  // Edit Product & Live Stock states
  const [liveStockInputs, setLiveStockInputs] = useState<Record<string, string>>({});
  const [editingProdId, setEditingProdId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editCat, setEditCat] = useState('cat-electronics');
  const [editBrand, setEditBrand] = useState('');
  const [editPriceRupees, setEditPriceRupees] = useState('');
  const [editMrpRupees, setEditMrpRupees] = useState('');
  const [editStock, setEditStock] = useState('');
  const [editWarranty, setEditWarranty] = useState('');
  const [editDeliveryDays, setEditDeliveryDays] = useState('4');
  const [editCountries, setEditCountries] = useState('India');
  const [editStates, setEditStates] = useState('');
  const [editDistricts, setEditDistricts] = useState('');
  const [editPincodes, setEditPincodes] = useState('');
  const [editDesc, setEditDesc] = useState('');
  const [editImageFile, setEditImageFile] = useState<File | null>(null);

  // Order Detail, Acceptance & Invoice states
  const [orderFilter, setOrderFilter] = useState<'ALL' | 'PENDING' | 'ACCEPTED' | 'DECLINED'>('ALL');
  const [selectedOrderDetail, setSelectedOrderDetail] = useState<{
    order: Record<string, unknown>;
    items: Array<Record<string, unknown>>;
    history: Array<Record<string, unknown>>;
    payment: Record<string, unknown> | null;
    verification: Record<string, unknown> | null;
  } | null>(null);
  const [declineReason, setDeclineReason] = useState<Record<string, string>>({});

  // Custom-date Print CID states
  const [cidFromDate, setCidFromDate] = useState('');
  const [cidToDate, setCidToDate] = useState('');
  const [cidStatusFilter, setCidStatusFilter] = useState('ALL');
  const [cidOrders, setCidOrders] = useState<Array<Record<string, unknown>>>([]);
  const [cidLoading, setCidLoading] = useState(false);
  const [cidSelectedIds, setCidSelectedIds] = useState<Record<string, boolean>>({});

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

  useEffect(() => {
    const onPop = (ev: PopStateEvent) => {
      const st = ev.state as { vkSellerTab?: SellerTab } | null;
      const fromUrl = new URLSearchParams(window.location.search).get('stab') as SellerTab | null;
      setSelectedOrderDetail(null);
      setEditingProdId(null);
      setTabState(st?.vkSellerTab || fromUrl || 'overview');
    };
    const onHwBack = (ev: Event) => {
      if (selectedOrderDetail) {
        ev.preventDefault();
        setSelectedOrderDetail(null);
        return;
      }
      if (editingProdId) {
        ev.preventDefault();
        setEditingProdId(null);
        return;
      }
      if (tab !== 'overview') {
        ev.preventDefault();
        if (window.history.length > 1) window.history.back();
        else setTabState('overview');
      }
    };
    window.addEventListener('popstate', onPop);
    window.addEventListener('vk-hardware-back', onHwBack);
    return () => {
      window.removeEventListener('popstate', onPop);
      window.removeEventListener('vk-hardware-back', onHwBack);
    };
  }, [tab, selectedOrderDetail, editingProdId]);

  // Store settings & feedback & Q&A replies
  const [feedbackSubj, setFeedbackSubj] = useState('');
  const [feedbackMsg, setFeedbackMsg] = useState('');
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [shippingTracking, setShippingTracking] = useState<Record<string, string>>({});

  const loadDashboard = async (silent = false) => {
    if (!silent && !data) setLoading(true);
    setError(null);
    try {
      const res = await api<NonNullable<typeof data>>(`/api/v1/seller/dashboard?weekOffset=${weekOffset}`);
      setData(res);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to load seller dashboard');
    } finally {
      if (!silent) setLoading(false);
    }
  };

  useEffect(() => {
    void loadDashboard();
    let ws: WebSocket | null = null;
    let wsLive = false;
    let lastWsAt = 0;
    const timer = setInterval(() => {
      if (!document.hidden && !wsLive) void loadDashboard(true);
    }, 90_000);
    const token = getSessionToken();
    if (token) {
      ws = new WebSocket(resolveWsUrl(`/ws/realtime?token=${encodeURIComponent(token)}`));
      ws.onopen = () => {
        wsLive = true;
      };
      ws.onclose = () => {
        wsLive = false;
      };
      ws.onmessage = () => {
        const now = Date.now();
        if (now - lastWsAt > 1500) {
          lastWsAt = now;
          void loadDashboard(true);
        }
      };
    }
    return () => {
      clearInterval(timer);
      ws?.close();
    };
  }, [weekOffset]);

  const loadCidSheets = async (from = cidFromDate, to = cidToDate, status = cidStatusFilter) => {
    setCidLoading(true);
    try {
      const qs = new URLSearchParams();
      if (from) qs.set('from', from);
      if (to) qs.set('to', to);
      if (status && status !== 'ALL') qs.set('status', status);
      const res = await api<{ orders: Array<Record<string, unknown>> }>(`/api/v1/seller/cid-sheets?${qs.toString()}`);
      setCidOrders(res.orders ?? []);
      const sel: Record<string, boolean> = {};
      for (const o of res.orders ?? []) sel[String(o.id)] = true;
      setCidSelectedIds(sel);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load CID sheets');
    } finally {
      setCidLoading(false);
    }
  };

  useEffect(() => {
    if (tab === 'cid') {
      void loadCidSheets();
    }
  }, [tab]);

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

  const splitList = (s: string) =>
    s
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean);

  const runSellerAction = async (label: string, fn: () => Promise<void>) => {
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

  const handleAddProduct = async (e: React.FormEvent) => {
    e.preventDefault();
    await runSellerAction('Publishing product...', async () => {
      let mediaInfo: { objectId?: string; bucketId?: string; objectKey?: string } = {};
      if (prodImageFile) {
        mediaInfo = await uploadToR2(prodImageFile, 'product_image', 'product', 'new');
      }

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
    });
  };

  const openEditProduct = (p: Record<string, unknown>) => {
    setEditingProdId(String(p.id));
    setEditTitle(String(p.title_en || ''));
    setEditCat(String(p.category_id || 'cat-electronics'));
    setEditBrand(String(p.brand || ''));
    setEditPriceRupees(String(Math.round(Number(p.price_paise || 0) / 100)));
    setEditMrpRupees(String(Math.round(Number(p.mrp_paise || 0) / 100)));
    setEditStock(String(Number(p.availableStock ?? 0)));
    setEditWarranty(String(p.warranty || '1 Year Brand Warranty'));
    setEditDeliveryDays(String(Number(p.delivery_days ?? 4)));
    setEditCountries(parseJsonSafe<string[]>(p.available_countries_json, ['India']).join(', '));
    setEditStates(parseJsonSafe<string[]>(p.available_states_json, []).join(', '));
    setEditDistricts(parseJsonSafe<string[]>(p.available_districts_json, []).join(', '));
    setEditPincodes(parseJsonSafe<string[]>(p.available_pincodes_json, []).join(', '));
    setEditDesc(String(p.description_en || ''));
    setEditImageFile(null);
  };

  const handleSaveEditProduct = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingProdId) return;
    await runSellerAction('Saving product & image...', async () => {
      let mediaInfo: { objectId?: string; bucketId?: string; objectKey?: string } = {};
      if (editImageFile) {
        mediaInfo = await uploadToR2(editImageFile, 'product_image', 'product', editingProdId);
      }
      await api(`/api/v1/seller/products/${editingProdId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          categoryId: editCat,
          titleEn: editTitle,
          titleTa: editTitle,
          brand: editBrand,
          descriptionEn: editDesc,
          descriptionTa: editDesc,
          pricePaise: Math.round(Number(editPriceRupees) * 100),
          mrpPaise: Math.round(Number(editMrpRupees) * 100),
          availableStock: Math.max(0, Number(editStock) || 0),
          warranty: editWarranty,
          deliveryDays: Math.max(1, Number(editDeliveryDays) || 4),
          availableCountries: splitList(editCountries),
          availableStates: splitList(editStates),
          availableDistricts: splitList(editDistricts),
          availablePincodes: splitList(editPincodes),
          imageObjectId: mediaInfo.objectId,
          bucketId: mediaInfo.bucketId,
          objectKey: mediaInfo.objectKey,
          mimeType: editImageFile?.type || 'image/jpeg',
        }),
      });
      setEditingProdId(null);
      setEditImageFile(null);
      await loadDashboard();
      await onCatalogChanged();
      flash('Product details, stock & image updated live!');
    });
  };

  const openOrderDetail = async (orderId: string) => {
    setOrderDetailLoading(true);
    setError(null);
    try {
      const detail = await api<NonNullable<typeof selectedOrderDetail>>(`/api/v1/seller/orders/${orderId}`);
      setSelectedOrderDetail(detail);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load order details');
    } finally {
      setOrderDetailLoading(false);
    }
  };

  const handleOrderDecision = async (orderId: string, decision: 'ACCEPT' | 'DECLINE') => {
    const reason = declineReason[orderId]?.trim();
    if (decision === 'DECLINE' && !reason) {
      setError('Please enter a reason before declining this order.');
      return;
    }
    await runSellerAction(decision === 'ACCEPT' ? 'Accepting order...' : 'Declining order...', async () => {
      await api(`/api/v1/seller/orders/${orderId}/decision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision, reason }),
      });
      await loadDashboard(true);
      if (selectedOrderDetail?.order?.id === orderId) {
        await openOrderDetail(orderId);
      }
      flash(decision === 'ACCEPT' ? 'Order accepted! Ready for packing & dispatch.' : 'Order declined.');
    });
  };

  const downloadInvoice = async (orderId: string, orderNumber: string, format: 'pdf' | 'html') => {
    const endLoad = beginGlobalLoading();
    setActionBusy(`Generating ${format.toUpperCase()} invoice...`);
    try {
      const res = await vkRawFetch(`/api/v1/seller/orders/${orderId}/invoice?format=${format}`);
      if (!res.ok) throw new Error(`Invoice download failed (HTTP ${res.status})`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `VKSHOP-Invoice-${orderNumber}.${format}`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to download invoice');
    } finally {
      setActionBusy(null);
      endLoad();
    }
  };

  const handlePayCommission = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!commFile) {
      setError('Please upload your UPI payment screenshot.');
      return;
    }
    await runSellerAction('Submitting commission proof...', async () => {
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
    });
  };

  if (loading && !data) return <LoadingPanel />;
  if (error && !data) return <ErrorPanel message={error} />;
  if (!data) return null;

  const store = data.store;
  const storeStatus = String(store.status || 'Pending');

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

  const visibleOrders = data.orders.filter((o) => {
    if (orderFilter === 'ALL') return true;
    return String(o.seller_acceptance_status || 'PENDING') === orderFilter;
  });

  const applyDatePreset = (daysBack: number | 'all') => {
    if (daysBack === 'all') {
      setCidFromDate('');
      setCidToDate('');
      void loadCidSheets('', '', cidStatusFilter);
      return;
    }
    const now = new Date();
    const istNow = new Date(now.getTime() + 5.5 * 3600_000);
    const toStr = istNow.toISOString().slice(0, 10);
    const fromDt = new Date(istNow.getTime() - daysBack * 86400_000);
    const fromStr = fromDt.toISOString().slice(0, 10);
    setCidFromDate(fromStr);
    setCidToDate(toStr);
    void loadCidSheets(fromStr, toStr, cidStatusFilter);
  };

  return (
    <div className="vk-dashboard-layout">
      <aside className="vk-dashboard-sidebar no-print">
        <div style={{ textAlign: 'center', marginBottom: '1.5rem' }}>
          <img
            src={resolveStoreLogoUrl(store.logo_key, resolveApiUrl)}
            onError={(e) => {
              e.currentTarget.src = '/vkshop-logo.jpg';
            }}
            alt={String(store.store_name || 'VKSHOP Store')}
            style={{
              width: 72,
              height: 72,
              borderRadius: 18,
              objectFit: 'cover',
              border: '2px solid var(--border-color)',
              background: '#fff',
              display: 'block',
              margin: '0 auto 0.65rem',
            }}
          />
          <h3 style={{ margin: '0 0 2px', fontSize: 16 }}>{String(store.store_name)}</h3>
          <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase' }}>
            Seller Dashboard
          </span>
        </div>

        {(
          [
            ['overview', '📊 Overview'],
            ['products', '📦 Products Catalog'],
            ['orders', `🛍️ Orders (${data.stats.pendingAcceptanceCount || 0} New)`],
            ['returns', '↩️ Return Requests'],
            ['complaints', `⚖️ Complaints (${(data.complaints ?? []).filter((c) => c.status !== 'Resolved').length})`],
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
        {onLogout && (
          <button
            type="button"
            className="vk-sidebar-btn"
            style={{ color: '#dc2626', fontWeight: 700, borderColor: 'rgba(220,38,38,0.3)' }}
            onClick={onLogout}
          >
            🚪 Logout
          </button>
        )}
      </aside>

      <div>
        {(tab !== 'overview' || Boolean(selectedOrderDetail)) && (
          <div className="no-print" style={{ marginBottom: 12 }}>
            <button
              type="button"
              className="vk-btn-secondary"
              onClick={() => {
                if (selectedOrderDetail) {
                  setSelectedOrderDetail(null);
                } else if (window.history.length > 1) {
                  window.history.back();
                } else {
                  setTab('overview');
                }
              }}
            >
              ← Back
            </button>
          </div>
        )}
        {error && <div className="no-print" style={{ marginBottom: 12 }}><ErrorPanel message={error} /></div>}
        {notice && (
          <div className="no-print" style={{ padding: 12, borderRadius: 10, background: '#ecfdf5', border: '1px solid #a7f3d0', color: '#065f46', marginBottom: 14, fontWeight: 600 }}>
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
                <div className="vk-stat-title">Verified Orders Ready</div>
                <div className="vk-stat-val">{data.stats.pendingAcceptanceCount || 0} / {data.stats.ordersCount || 0}</div>
                <small style={{ color: 'var(--text-muted)' }}>
                  {data.stats.awaitingAdminVerificationCount || 0} awaiting Admin payment check
                </small>
              </div>
              <div className="vk-stat-card">
                <div className="vk-stat-title">Active Products / Views</div>
                <div className="vk-stat-val">{data.stats.productCount} / {data.stats.totalViews}</div>
              </div>
            </div>

            <div className="vk-panel" style={{ overflowX: 'auto' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14, flexWrap: 'wrap', gap: 8 }}>
                <h3 style={{ margin: 0 }}>Weekly Sales Analytics (Week of {data.weeklyChart.weekStart})</h3>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="vk-btn-primary"
                    onClick={() =>
                      void runSellerAction('Sending weekly sales WhatsApp report...', async () => {
                        await api('/api/v1/seller/weekly-sales-whatsapp', { method: 'POST' });
                        flash('Weekly sales report queued/sent to your registered WhatsApp number!');
                      })
                    }
                  >
                    📱 Send Weekly Sales (WhatsApp)
                  </button>
                  <button type="button" className="vk-btn-secondary" onClick={() => setWeekOffset((w) => w + 1)}>← Prev Week</button>
                  <button type="button" className="vk-btn-secondary" onClick={() => setWeekOffset((w) => Math.max(0, w - 1))} disabled={weekOffset === 0}>Next Week →</button>
                </div>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, minmax(38px, 1fr))', gap: 8, alignItems: 'end', height: 170, paddingTop: 12, minWidth: 300 }}>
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
              <h3 style={{ marginTop: 0 }}>Add New Product</h3>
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

            {editingProdId && (
              <div className="vk-panel" style={{ border: '2px solid var(--primary)' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
                  <h3 style={{ margin: 0 }}>Edit Product Details, Live Stock &amp; Image</h3>
                  <button type="button" className="vk-btn-secondary" onClick={() => setEditingProdId(null)}>Close ×</button>
                </div>
                <form onSubmit={handleSaveEditProduct}>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 12 }}>
                    <div className="vk-input-group"><label>Product Name *</label><input value={editTitle} onChange={(e) => setEditTitle(e.target.value)} required /></div>
                    <div className="vk-input-group">
                      <label>Category</label>
                      <select value={editCat} onChange={(e) => setEditCat(e.target.value)}>
                        {categories.map((c) => <option key={c.id} value={c.id}>{c.name_en}</option>)}
                      </select>
                    </div>
                    <div className="vk-input-group"><label>Brand</label><input value={editBrand} onChange={(e) => setEditBrand(e.target.value)} /></div>
                    <div className="vk-input-group"><label>Offer Price (₹ INR) *</label><input type="number" min={1} value={editPriceRupees} onChange={(e) => setEditPriceRupees(e.target.value)} required /></div>
                    <div className="vk-input-group"><label>Base MRP (₹ INR) *</label><input type="number" min={1} value={editMrpRupees} onChange={(e) => setEditMrpRupees(e.target.value)} required /></div>
                    <div className="vk-input-group"><label>Live Stock Quantity *</label><input type="number" min={0} value={editStock} onChange={(e) => setEditStock(e.target.value)} required /></div>
                    <div className="vk-input-group"><label>Delivery Days</label><input type="number" min={1} value={editDeliveryDays} onChange={(e) => setEditDeliveryDays(e.target.value)} /></div>
                    <div className="vk-input-group"><label>Warranty</label><input value={editWarranty} onChange={(e) => setEditWarranty(e.target.value)} /></div>
                    <div className="vk-input-group"><label>Countries</label><input value={editCountries} onChange={(e) => setEditCountries(e.target.value)} /></div>
                    <div className="vk-input-group"><label>States</label><input value={editStates} onChange={(e) => setEditStates(e.target.value)} /></div>
                    <div className="vk-input-group"><label>Districts / Cities</label><input value={editDistricts} onChange={(e) => setEditDistricts(e.target.value)} /></div>
                    <div className="vk-input-group"><label>Pincodes / Ranges</label><input value={editPincodes} onChange={(e) => setEditPincodes(e.target.value)} /></div>
                    <div className="vk-input-group">
                      <label>Replace Product Image (Optional)</label>
                      <input type="file" accept="image/*" onChange={(e) => setEditImageFile(e.target.files?.[0] ?? null)} />
                    </div>
                  </div>
                  <div className="vk-input-group">
                    <label>Description</label>
                    <textarea rows={2} value={editDesc} onChange={(e) => setEditDesc(e.target.value)} required />
                  </div>
                  <div style={{ display: 'flex', gap: 10 }}>
                    <button type="submit" className="vk-btn-primary">Save Product &amp; Image Live</button>
                    <button type="button" className="vk-btn-secondary" onClick={() => setEditingProdId(null)}>Cancel</button>
                  </div>
                </form>
              </div>
            )}

            <div className="vk-panel">
              <h3 style={{ marginTop: 0 }}>Your Products ({data.products.length})</h3>
              {data.products.map((p) => {
                const mediaArr = (p.media as Array<{ id: string; storage_object_id?: string }> | undefined) ?? [];
                const imgId = mediaArr[0]?.storage_object_id || mediaArr[0]?.id;
                const stockVal = liveStockInputs[String(p.id)] ?? String(Number(p.availableStock ?? 0));
                return (
                  <div key={String(p.id)} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '12px 0', borderBottom: '1px solid var(--border-color)', gap: 12, flexWrap: 'wrap' }}>
                    <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
                      <img
                        src={imgId ? resolveApiUrl(`/api/v1/storage/objects/${imgId}`) : '/vkshop-logo.jpg'}
                        alt={String(p.title_en)}
                        style={{ width: 58, height: 58, objectFit: 'cover', borderRadius: 10, border: '1px solid var(--border-color)', background: '#fff' }}
                      />
                      <div>
                        <strong>{String(p.title_en)}</strong> <small style={{ color: 'var(--text-muted)' }}>({String(p.sku)})</small>
                        <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
                          {formatINR(Number(p.price_paise))} (MRP {formatINR(Number(p.mrp_paise))}) • Stock: <strong>{Number(p.availableStock ?? 0)}</strong> • Views: {Number(p.views_count ?? 0)}
                        </div>
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                      <input
                        type="number"
                        min={0}
                        value={stockVal}
                        onChange={(e) => setLiveStockInputs((prev) => ({ ...prev, [String(p.id)]: e.target.value }))}
                        style={{ width: 72, padding: '6px 8px', borderRadius: 8, border: '1px solid var(--border-color)', background: 'var(--bg-primary)', color: 'var(--text-primary)' }}
                        aria-label="Stock quantity"
                      />
                      <button
                        type="button"
                        className="vk-btn-secondary"
                        disabled={Boolean(actionBusy)}
                        onClick={() =>
                          void runSellerAction('Updating live stock...', async () => {
                            await api(`/api/v1/seller/products/${String(p.id)}/stock`, {
                              method: 'PATCH',
                              headers: { 'Content-Type': 'application/json' },
                              body: JSON.stringify({ availableQty: Math.max(0, Number(stockVal) || 0) }),
                            });
                            await loadDashboard(true);
                            await onCatalogChanged();
                            flash(`Live stock set to ${Math.max(0, Number(stockVal) || 0)}!`);
                          })
                        }
                      >
                        Set Stock
                      </button>
                      <button
                        type="button"
                        className="vk-btn-secondary"
                        disabled={Boolean(actionBusy)}
                        onClick={() =>
                          void runSellerAction('Adding stock...', async () => {
                            await api(`/api/v1/seller/products/${String(p.id)}/stock`, {
                              method: 'PATCH',
                              headers: { 'Content-Type': 'application/json' },
                              body: JSON.stringify({ delta: 10 }),
                            });
                            await loadDashboard(true);
                            await onCatalogChanged();
                            flash('Added +10 items to live stock!');
                          })
                        }
                      >
                        +10
                      </button>
                      <button
                        type="button"
                        className="vk-btn-primary"
                        onClick={() => openEditProduct(p)}
                      >
                        Edit &amp; Image
                      </button>
                      <button
                        type="button"
                        className="vk-btn-secondary"
                        style={{ color: 'var(--danger)' }}
                        disabled={Boolean(actionBusy)}
                        onClick={() =>
                          void runSellerAction('Deleting product...', async () => {
                            await api(`/api/v1/seller/products/${String(p.id)}`, { method: 'DELETE' });
                            await loadDashboard();
                            await onCatalogChanged();
                            flash('Product deactivated.');
                          })
                        }
                      >
                        Delete
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {tab === 'orders' && (
          <div style={{ display: 'grid', gap: 16 }}>
            <div className="vk-panel">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10, marginBottom: 14 }}>
                <div>
                  <h3 style={{ margin: 0 }}>Admin-Verified Store Orders ({data.orders.length})</h3>
                  <small style={{ color: 'var(--text-muted)' }}>
                    Orders appear live here immediately after Admin Payment Verifier confirms payment.
                    {Number(data.stats.awaitingAdminVerificationCount || 0) > 0 && ` (${data.stats.awaitingAdminVerificationCount} awaiting Admin payment verification)`}
                  </small>
                </div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {(['ALL', 'PENDING', 'ACCEPTED', 'DECLINED'] as const).map((flt) => (
                    <button
                      key={flt}
                      type="button"
                      className={orderFilter === flt ? 'vk-btn-primary' : 'vk-btn-secondary'}
                      onClick={() => setOrderFilter(flt)}
                    >
                      {flt === 'PENDING' ? `Needs Acceptance (${data.stats.pendingAcceptanceCount || 0})` : flt}
                    </button>
                  ))}
                </div>
              </div>

              {visibleOrders.length === 0 ? (
                <p style={{ color: 'var(--text-muted)' }}>No orders match this filter.</p>
              ) : (
                visibleOrders.map((o) => {
                  const addr = parseJsonSafe<Record<string, string>>(o.shipping_address_json, {});
                  const acceptStatus = String(o.seller_acceptance_status || 'PENDING');
                  const isAccepted = acceptStatus === 'ACCEPTED';
                  const isPending = acceptStatus === 'PENDING';
                  return (
                    <div key={String(o.id)} style={{ borderBottom: '1px solid var(--border-color)', padding: '14px 0' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: 10 }}>
                        <div>
                          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                            <strong
                              style={{ cursor: 'pointer', color: 'var(--primary)', textDecoration: 'underline' }}
                              onClick={() => void openOrderDetail(String(o.id))}
                            >
                              #{String(o.order_number)}
                            </strong>
                            <span>— {String(o.customer_name)}</span>
                            <strong>{formatINR(Number(o.total_paise))}</strong>
                            <StatusBadge status={String(o.payment_channel || o.payment_method).toUpperCase()} />
                            <StatusBadge status={String(o.payment_status)} />
                          </div>
                          <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginTop: 4 }}>
                            📍 {addr.villageCity || addr.city || ''}, {addr.state || ''} — PIN: <strong>{addr.postalCode || 'N/A'}</strong> • Ph: {addr.contactNumber || addr.phone || 'N/A'}
                            {o.utr_number ? ` • Ref/UTR: ${String(o.utr_number)}` : ''}
                          </div>
                          <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>
                            {formatIST(String(o.created_at))} • Tracking: {String(o.tracking_number || 'Pending')} • Stage: <strong>{String(o.delivery_stage || o.order_status)}</strong>
                          </div>
                        </div>
                        <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                          <StatusBadge status={`Store: ${acceptStatus}`} />
                          <StatusBadge status={String(o.delivery_stage || o.order_status)} />
                          <button type="button" className="vk-btn-secondary" onClick={() => void openOrderDetail(String(o.id))}>
                            View Details &amp; Timeline
                          </button>
                          <button
                            type="button"
                            className="vk-btn-secondary"
                            onClick={() => void downloadInvoice(String(o.id), String(o.order_number), 'pdf')}
                          >
                            Invoice PDF
                          </button>
                        </div>
                      </div>

                      {isPending && (
                        <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap', alignItems: 'center', background: 'var(--bg-tertiary)', padding: 10, borderRadius: 10 }}>
                          <button
                            type="button"
                            className="vk-btn-primary"
                            onClick={() => void handleOrderDecision(String(o.id), 'ACCEPT')}
                          >
                            ✔ Accept Order
                          </button>
                          <input
                            placeholder="Reason if declining..."
                            value={declineReason[String(o.id)] ?? ''}
                            onChange={(e) => setDeclineReason((prev) => ({ ...prev, [String(o.id)]: e.target.value }))}
                            style={{ flex: 1, minWidth: 180, padding: '6px 9px', borderRadius: 8, border: '1px solid var(--border-color)', background: 'var(--bg-primary)', color: 'var(--text-primary)' }}
                          />
                          <button
                            type="button"
                            className="vk-btn-secondary"
                            style={{ color: 'var(--danger)' }}
                            onClick={() => void handleOrderDecision(String(o.id), 'DECLINE')}
                          >
                            ✖ Decline Order
                          </button>
                        </div>
                      )}

                      {isAccepted && (
                        <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap', alignItems: 'center' }}>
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
                              disabled={Boolean(actionBusy)}
                              onClick={() =>
                                void runSellerAction(`Updating stage to ${stage}...`, async () => {
                                  await api(`/api/v1/seller/orders/${String(o.id)}/stage`, {
                                    method: 'POST',
                                    headers: { 'Content-Type': 'application/json' },
                                    body: JSON.stringify({ stage, trackingNumber: shippingTracking[String(o.id)] }),
                                  });
                                  await loadDashboard(true);
                                  if (selectedOrderDetail?.order?.id === o.id) await openOrderDetail(String(o.id));
                                  flash(`Order updated to ${stage}`);
                                })
                              }
                            >
                              Mark {stage}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>

            {selectedOrderDetail && (
              <div className="vk-panel" style={{ border: '2px solid var(--primary)' }}>
                {(() => {
                  const ord = selectedOrderDetail.order;
                  const addr = parseJsonSafe<Record<string, string>>(ord.shipping_address_json, {});
                  const { line1, line2 } = formatAddressLines(addr);
                  return (
                    <>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10, marginBottom: 14 }}>
                        <div>
                          <h3 style={{ margin: 0 }}>Order Details — #{String(ord.order_number)}</h3>
                          <small style={{ color: 'var(--text-muted)' }}>
                            Placed: {formatIST(String(ord.created_at))} • Admin Verified: {ord.admin_verified_at ? formatIST(String(ord.admin_verified_at)) : 'Confirmed'}
                          </small>
                        </div>
                        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                          <button
                            type="button"
                            className="vk-btn-primary"
                            onClick={() => void downloadInvoice(String(ord.id), String(ord.order_number), 'pdf')}
                          >
                            ⬇ Download Invoice (PDF)
                          </button>
                          <button
                            type="button"
                            className="vk-btn-secondary"
                            onClick={() => void downloadInvoice(String(ord.id), String(ord.order_number), 'html')}
                          >
                            ⬇ Invoice (HTML)
                          </button>
                          <button type="button" className="vk-btn-secondary" onClick={() => setSelectedOrderDetail(null)}>
                            Close ×
                          </button>
                        </div>
                      </div>

                      <div className="vk-grid-auto" style={{ marginBottom: 14 }}>
                        <div style={{ background: 'var(--bg-tertiary)', padding: 12, borderRadius: 10 }}>
                          <strong>Customer &amp; Delivery Address (CID)</strong>
                          <div style={{ fontSize: 13.5, marginTop: 6, lineHeight: 1.55 }}>
                            <div><strong>{addr.recipientName || String(ord.customer_name)}</strong></div>
                            <div>Phone: <strong>{addr.contactNumber || addr.phone || 'N/A'}</strong></div>
                            <div>Email: {String(ord.customer_email)}</div>
                            <div>{line1}</div>
                            <div>{line2}</div>
                            <div>{addr.state} — PIN: <strong>{addr.postalCode}</strong></div>
                            {addr.landmark && <div>Landmark: {addr.landmark}</div>}
                          </div>
                        </div>

                        <div style={{ background: 'var(--bg-tertiary)', padding: 12, borderRadius: 10 }}>
                          <strong>Payment &amp; Status Summary</strong>
                          <div style={{ fontSize: 13.5, marginTop: 6, lineHeight: 1.6 }}>
                            <div>Channel: <strong>{String(ord.payment_channel || ord.payment_method).toUpperCase()}</strong></div>
                            <div>Payment Status: <StatusBadge status={String(ord.payment_status)} /></div>
                            <div>Order Status: <StatusBadge status={String(ord.order_status)} /> ({String(ord.delivery_stage)})</div>
                            <div>Store Acceptance: <StatusBadge status={String(ord.seller_acceptance_status)} /></div>
                            {Boolean(selectedOrderDetail.verification?.utr_number) && (
                              <div>UTR / Ref: <code>{String(selectedOrderDetail.verification?.utr_number)}</code></div>
                            )}
                            <div>Total: <strong>{formatINR(Number(ord.total_paise))}</strong> (Subtotal {formatINR(Number(ord.subtotal_paise))}, Shipping {formatINR(Number(ord.shipping_paise))})</div>
                          </div>
                        </div>
                      </div>

                      <div style={{ marginBottom: 14 }}>
                        <strong>Ordered Items ({selectedOrderDetail.items.length})</strong>
                        {selectedOrderDetail.items.map((it) => (
                          <div key={String(it.id)} style={{ display: 'flex', justifyContent: 'space-between', padding: '6px 0', borderBottom: '1px solid var(--border-color)', fontSize: 13.5 }}>
                            <span>{String(it.title_snapshot)} <small style={{ color: 'var(--text-muted)' }}>({String(it.sku)})</small> × {Number(it.quantity)}</span>
                            <strong>{formatINR(Number(it.line_total_paise))}</strong>
                          </div>
                        ))}
                      </div>

                      <div>
                        <strong>Order Status Timeline (Confirmed, Packed, Shipped, Delivered)</strong>
                        <div style={{ marginTop: 8, display: 'grid', gap: 6 }}>
                          {selectedOrderDetail.history.map((h) => (
                            <div key={String(h.id)} style={{ fontSize: 13, padding: '6px 10px', borderRadius: 8, background: 'var(--bg-tertiary)', display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                              <span>
                                <strong>{String(h.to_status)}</strong>
                                {h.note ? ` — ${String(h.note)}` : ''}
                              </span>
                              <small style={{ color: 'var(--text-muted)' }}>{formatIST(String(h.created_at))}</small>
                            </div>
                          ))}
                        </div>
                      </div>
                    </>
                  );
                })()}
              </div>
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
                        disabled={Boolean(actionBusy)}
                        onClick={() =>
                          void runSellerAction('Publishing answer...', async () => {
                            await api(`/api/v1/seller/questions/${String(q.id)}/answer`, {
                              method: 'POST',
                              headers: { 'Content-Type': 'application/json' },
                              body: JSON.stringify({ answer: answers[String(q.id)] }),
                            });
                            await loadDashboard();
                            flash('Answer published to product page!');
                          })
                        }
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
                <div className="vk-grid-2">
                  <div className="vk-input-group">
                    <label>UTR / Transaction ID *</label>
                    <input value={commUtr} onChange={(e) => setCommUtr(e.target.value)} required placeholder="12-digit UTR number" />
                  </div>
                  <div className="vk-input-group">
                    <label>Contact Phone Number *</label>
                    <input value={commPhone} onChange={(e) => setCommPhone(e.target.value)} required placeholder="9876543210" />
                  </div>
                </div>
                <div className="vk-grid-2">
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
                onSubmit={(e) => {
                  e.preventDefault();
                  void runSellerAction('Submitting report...', async () => {
                    await api('/api/v1/seller/commission/report', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ explanation: reportExplain }),
                    });
                    setReportExplain('');
                    await loadDashboard();
                    flash('Commission report submitted to Admin.');
                  });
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
                onSubmit={(e) => {
                  e.preventDefault();
                  void runSellerAction('Creating verifier...', async () => {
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
                  });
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
                      disabled={Boolean(actionBusy)}
                      onClick={() =>
                        void runSellerAction('Updating verifier...', async () => {
                          await api(`/api/v1/seller/verifiers/${String(v.id)}/toggle-suspend`, { method: 'POST' });
                          await loadDashboard();
                        })
                      }
                    >
                      {v.is_suspended ? 'Activate' : 'Suspend'}
                    </button>
                    <button
                      type="button"
                      className="vk-btn-secondary"
                      style={{ color: 'var(--danger)' }}
                      disabled={Boolean(actionBusy)}
                      onClick={() =>
                        void runSellerAction('Deleting verifier...', async () => {
                          await api(`/api/v1/seller/verifiers/${String(v.id)}`, { method: 'DELETE' });
                          await loadDashboard();
                        })
                      }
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
            <div className="no-print" style={{ marginBottom: 16 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10, marginBottom: 12 }}>
                <h3 style={{ margin: 0 }}>Print CID Dispatch Sheets ({cidOrders.filter((o) => cidSelectedIds[String(o.id)]).length} selected)</h3>
                <button type="button" className="vk-btn-primary" onClick={() => window.print()}>
                  🖨️ Print Clean CID Labels
                </button>
              </div>
              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'end', padding: 12, background: 'var(--bg-tertiary)', borderRadius: 10 }}>
                <div className="vk-input-group" style={{ marginBottom: 0 }}>
                  <label>From Date</label>
                  <input type="date" value={cidFromDate} onChange={(e) => setCidFromDate(e.target.value)} />
                </div>
                <div className="vk-input-group" style={{ marginBottom: 0 }}>
                  <label>To Date</label>
                  <input type="date" value={cidToDate} onChange={(e) => setCidToDate(e.target.value)} />
                </div>
                <div className="vk-input-group" style={{ marginBottom: 0 }}>
                  <label>Order Status</label>
                  <select value={cidStatusFilter} onChange={(e) => setCidStatusFilter(e.target.value)}>
                    <option value="ALL">All Confirmed / Active</option>
                    <option value="CONFIRMED">Confirmed</option>
                    <option value="PACKED">Packed</option>
                    <option value="SHIPPED">Shipped</option>
                    <option value="DELIVERED">Delivered</option>
                  </select>
                </div>
                <button type="button" className="vk-btn-primary" onClick={() => void loadCidSheets()}>
                  Apply Custom Dates
                </button>
                <button type="button" className="vk-btn-secondary" onClick={() => applyDatePreset(0)}>Today</button>
                <button type="button" className="vk-btn-secondary" onClick={() => applyDatePreset(7)}>Last 7 Days</button>
                <button type="button" className="vk-btn-secondary" onClick={() => applyDatePreset('all')}>All Dates</button>
              </div>
            </div>

            {cidOrders.length === 0 ? (
              <p style={{ color: 'var(--text-muted)' }}>No orders found for the selected custom date range.</p>
            ) : (
              <div className="vk-cid-grid">
                {cidOrders.map((o) => {
                  const id = String(o.id);
                  const checked = cidSelectedIds[id] !== false;
                  const addr = parseJsonSafe<Record<string, string>>(o.shipping_address_json, {});
                  const { line1, line2 } = formatAddressLines(addr);
                  const items = (o.items as Array<Record<string, unknown>> | undefined) ?? [];
                  const isCod = String(o.payment_channel || o.payment_method) === 'cod';
                  return (
                    <div
                      key={id}
                      className={`vk-cid-label ${checked ? '' : 'no-print'}`}
                      style={{ opacity: checked ? 1 : 0.45 }}
                    >
                      <div className="no-print" style={{ marginBottom: 6, fontSize: 12 }}>
                        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontWeight: 700 }}>
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={(e) => setCidSelectedIds((prev) => ({ ...prev, [id]: e.target.checked }))}
                          />
                          Include in Print
                        </label>
                      </div>
                      <div className="vk-cid-label-head">
                        <div>
                          <div style={{ fontSize: 11, fontWeight: 800, textTransform: 'uppercase', letterSpacing: '0.06em' }}>VKSHOP CID PARCEL LABEL</div>
                          <div style={{ fontSize: 15, fontWeight: 900 }}>Order #{String(o.order_number)}</div>
                          <div style={{ fontSize: 12 }}>Tracking: <strong>{String(o.tracking_number || 'Pending')}</strong></div>
                          <div style={{ fontSize: 11.5 }}>{formatIST(String(o.created_at))}</div>
                        </div>
                        <div style={{ textAlign: 'right' }}>
                          <div className="vk-cid-pin-box">PIN: {addr.postalCode || '000000'}</div>
                          <div style={{ fontSize: 11.5, fontWeight: 800, marginTop: 4 }}>
                            {isCod ? `COD COLLECT ${formatINR(Number(o.total_paise))}` : `PREPAID (${formatINR(Number(o.total_paise))})`}
                          </div>
                        </div>
                      </div>

                      <div style={{ fontSize: 13.5, lineHeight: 1.45, marginBottom: 8 }}>
                        <div style={{ fontSize: 11, fontWeight: 800, textTransform: 'uppercase' }}>Deliver To (CID):</div>
                        <div style={{ fontSize: 15, fontWeight: 800 }}>{addr.recipientName || String(o.customer_name)}</div>
                        <div>Mobile: <strong>{addr.contactNumber || addr.phone || 'N/A'}</strong></div>
                        {line1 && <div>{line1}</div>}
                        {line2 && <div>{line2}</div>}
                        <div><strong>{addr.state || ''}</strong>, {addr.country || 'India'} — <strong>{addr.postalCode || ''}</strong></div>
                        {addr.landmark && <div>Landmark: {addr.landmark}</div>}
                      </div>

                      {items.length > 0 && (
                        <div style={{ borderTop: '1px dashed #64748b', paddingTop: 6, marginTop: 6, fontSize: 12 }}>
                          <strong>Items ({items.length}):</strong>{' '}
                          {items.map((it) => `${String(it.title_snapshot)} ×${Number(it.quantity)}`).join(' | ')}
                        </div>
                      )}

                      <div style={{ borderTop: '1px solid #cbd5e1', paddingTop: 6, marginTop: 8, fontSize: 11.5 }}>
                        <strong>From:</strong> {String(store.store_name)} • {String(store.store_address || 'India')} • Ph: {String(store.store_contact)}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {tab === 'feedback' && (
          <div className="vk-panel">
            <h3 style={{ marginTop: 0 }}>Send Feedback to Platform Admin</h3>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void runSellerAction('Sending feedback...', async () => {
                  await api('/api/v1/seller/feedback', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ subject: feedbackSubj, message: feedbackMsg }),
                  });
                  setFeedbackSubj('');
                  setFeedbackMsg('');
                  flash('Feedback sent to Admin!');
                });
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
            <h3 style={{ marginTop: 0 }}>Store Profile &amp; Store Picture</h3>
            <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap', padding: 12, borderRadius: 12, background: 'var(--bg-tertiary)', marginBottom: 16 }}>
              <img
                src={storeLogoFile ? URL.createObjectURL(storeLogoFile) : resolveStoreLogoUrl(store.logo_key, resolveApiUrl)}
                onError={(e) => {
                  e.currentTarget.src = '/vkshop-logo.jpg';
                }}
                alt={String(store.store_name)}
                style={{ width: 68, height: 68, borderRadius: 16, objectFit: 'cover', border: '1px solid var(--border-color)', background: '#fff' }}
              />
              <div style={{ flex: '1 1 220px' }}>
                <strong style={{ display: 'block', fontSize: 14 }}>Store Display Picture</strong>
                <small style={{ color: 'var(--text-secondary)', display: 'block', marginBottom: 8 }}>
                  {store.logo_key ? 'Custom store picture active.' : 'Using default VKSHOP logo.'}
                </small>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                  <input
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    onChange={(e) => setStoreLogoFile(e.target.files?.[0] ?? null)}
                  />
                  {Boolean(store.logo_key) && (
                    <button
                      type="button"
                      className="vk-btn-secondary"
                      disabled={Boolean(actionBusy)}
                      onClick={() =>
                        void runSellerAction('Resetting to default VKSHOP logo...', async () => {
                          await api('/api/v1/seller/store', {
                            method: 'PUT',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ clearLogo: true }),
                          });
                          setStoreLogoFile(null);
                          await Promise.all([loadDashboard(), onCatalogChanged()]);
                          flash('Store picture reset to default VKSHOP logo!');
                        })
                      }
                    >
                      Use Default VKSHOP Logo
                    </button>
                  )}
                </div>
              </div>
            </div>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const fd = new FormData(e.currentTarget);
                void runSellerAction('Saving store settings...', async () => {
                  let uploadedLogoKey: string | undefined;
                  if (storeLogoFile && storeLogoFile.size > 0) {
                    const up = new FormData();
                    up.set('file', storeLogoFile);
                    up.set('category', 'store_logo');
                    up.set('entityType', 'store');
                    up.set('entityId', String(store.id));
                    const upRes = await api<{ objectId: string; objectKey: string }>('/api/v1/storage/upload', {
                      method: 'POST',
                      body: up,
                    });
                    uploadedLogoKey = upRes.objectId || upRes.objectKey;
                  }
                  await api('/api/v1/seller/store', {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      storeName: String(fd.get('storeName')),
                      storeContact: String(fd.get('storeContact')),
                      upiId: String(fd.get('upiId')),
                      storeAddress: String(fd.get('storeAddress')),
                      description: String(fd.get('description')),
                      ...(uploadedLogoKey ? { logoKey: uploadedLogoKey } : {}),
                    }),
                  });
                  setStoreLogoFile(null);
                  await Promise.all([loadDashboard(), onCatalogChanged()]);
                  flash('Store settings & picture updated live!');
                });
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

        {tab === 'complaints' && (
          <div className="vk-panel">
            <h3 style={{ marginTop: 0 }}>⚖️ Order Complaints &amp; Admin Warnings ({(data.complaints ?? []).length})</h3>
            {(data.complaints ?? []).length === 0 ? (
              <p style={{ color: 'var(--text-muted)' }}>No complaints raised against your store orders.</p>
            ) : (
              (data.complaints ?? []).map((comp) => {
                const cid = String(comp.id);
                return (
                  <div key={cid} style={{ border: '1px solid var(--border-color)', borderRadius: 12, padding: 14, marginBottom: 12 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                      <strong>{String(comp.subject)}</strong>
                      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                        {comp.order_number ? <span style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--primary)' }}>Order #{String(comp.order_number)}</span> : null}
                        <StatusBadge status={String(comp.status || 'Open')} />
                      </div>
                    </div>
                    <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginTop: 4 }}>
                      Customer: <strong>{String(comp.customer_name || 'Customer')}</strong> • Filed {formatIST(String(comp.created_at))}
                    </div>
                    <p style={{ margin: '8px 0', fontSize: 13.5 }}>{String(comp.description)}</p>
                    {Boolean(comp.warning_message) && (
                      <div style={{ padding: '8px 10px', borderRadius: 8, background: '#fff7ed', border: '1px solid #fdba74', color: '#9a3412', fontSize: 13, marginBottom: 8 }}>
                        <strong>⚠️ Admin Warning:</strong> {String(comp.warning_message)}
                        {comp.admin_details ? <div style={{ marginTop: 4 }}>Details: {String(comp.admin_details)}</div> : null}
                      </div>
                    )}
                    {Boolean(comp.seller_reply) && (
                      <div style={{ padding: '8px 10px', borderRadius: 8, background: '#ecfdf5', border: '1px solid #a7f3d0', color: '#065f46', fontSize: 13, marginBottom: 8 }}>
                        <strong>Your Reply:</strong> {String(comp.seller_reply)} {comp.seller_replied_at ? `(${formatIST(String(comp.seller_replied_at))})` : ''}
                      </div>
                    )}
                    <div style={{ display: 'grid', gap: 8, marginTop: 8 }}>
                      <textarea
                        rows={2}
                        placeholder="Write your official explanation / resolution reply to Customer & Admin..."
                        value={complaintReplyInputs[cid] ?? ''}
                        onChange={(e) => setComplaintReplyInputs((prev) => ({ ...prev, [cid]: e.target.value }))}
                      />
                      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                        <select
                          value={complaintStatusInputs[cid] || 'Investigating'}
                          onChange={(e) => setComplaintStatusInputs((prev) => ({ ...prev, [cid]: e.target.value as 'Investigating' | 'Resolved' }))}
                        >
                          <option value="Investigating">Update as Investigating</option>
                          <option value="Resolved">Mark Resolved</option>
                        </select>
                        <button
                          type="button"
                          className="vk-btn-primary"
                          onClick={() =>
                            void runSellerAction('Sending complaint reply...', async () => {
                              const reply = (complaintReplyInputs[cid] || '').trim();
                              if (!reply) throw new Error('Please type a reply first.');
                              await api(`/api/v1/seller/complaints/${cid}/reply`, {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ reply, status: complaintStatusInputs[cid] || 'Investigating' }),
                              });
                              setComplaintReplyInputs((prev) => ({ ...prev, [cid]: '' }));
                              await loadDashboard(true);
                              flash('Reply sent to Customer & Admin (with live WhatsApp update)!');
                            })
                          }
                        >
                          Send Reply to Customer &amp; Admin
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        )}
      </div>
    </div>
  );
}
