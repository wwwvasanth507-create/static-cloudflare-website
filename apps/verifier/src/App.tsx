import React, { useEffect, useState } from 'react';
import { formatINR, formatIST } from '@vkshop/shared';
import {
  ErrorPanel,
  ForcePasswordChangePage,
  GlobalLoadingIndicator,
  LoadingPanel,
  StatusBadge,
  UnifiedAuthPage,
  VkLogo,
  clearSessionToken,
  getCachedSessionUser,
  getSessionToken,
  resolveWsUrl,
  saveCachedSessionUser,
  vkApiFetch,
} from '@vkshop/ui';

const api = vkApiFetch;

interface VerificationRow {
  id: string;
  payment_id: string;
  order_id: string;
  order_number: string;
  customer_name: string;
  customer_email: string;
  utr_number: string;
  amount_paise: number;
  total_paise?: number;
  provider: string;
  payment_channel?: string;
  payment_status?: string;
  order_status?: string;
  delivery_stage?: string;
  shipping_address_json?: string;
  seller_id?: string;
  seller_name?: string;
  admin_verified_status?: string;
  seller_acceptance_status?: string;
  seller_decision_reason?: string | null;
  verification_status: string;
  verifier_name: string | null;
  decision_reason: string | null;
  internal_note: string | null;
  submitted_at: string;
  verified_at: string | null;
  items?: Array<{ id: string; sku: string; title_snapshot: string; quantity: number; line_total_paise: number }>;
}

function parseAddress(raw?: string): Record<string, string> {
  try {
    return raw ? (JSON.parse(raw) as Record<string, string>) : {};
  } catch {
    return {};
  }
}

export function App() {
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
    if (cached && ['payment_verifier', 'verifier', 'super_admin', 'admin'].includes(cached.role)) {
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
  const [token, setToken] = useState<string | null>(() => getSessionToken());
  const [mode, setMode] = useState<'admin_verifier' | 'seller_verifier'>('admin_verifier');
  const [items, setItems] = useState<VerificationRow[]>([]);
  const [summary, setSummary] = useState<Record<string, number>>({});
  const [statusFilter, setStatusFilter] = useState('PENDING');
  const [searchQ, setSearchQ] = useState('');
  const [selected, setSelected] = useState<VerificationRow | null>(null);
  const [reason, setReason] = useState('');
  const [note, setNote] = useState('');
  const [wsLive, setWsLive] = useState(false);
  const [loading, setLoading] = useState(() => !(Boolean(getSessionToken()) && Boolean(getCachedSessionUser())));
  const [queueLoading, setQueueLoading] = useState(false);
  const [decisionBusy, setDecisionBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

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
      const t = getSessionToken();
      if (t) setToken(t);
    } catch {
      // ignore transient network errors; keep cached session until explicit logout
    } finally {
      if (!silent) setLoading(false);
    }
  };

  const loadQueue = async () => {
    setQueueLoading(false);
    try {
      const qs = new URLSearchParams({ status: statusFilter, q: searchQ });
      const data = await api<{
        mode?: 'admin_verifier' | 'seller_verifier';
        items: VerificationRow[];
        summary: Record<string, number>;
      }>(`/api/v1/verifier/payments?${qs.toString()}`);
      if (data.mode) setMode(data.mode);
      setItems(data.items);
      setSummary(data.summary ?? {});
      if (selected) {
        const refreshed = data.items.find((x) => x.order_id === selected.order_id || x.id === selected.id);
        if (refreshed) setSelected(refreshed);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to load verification queue');
    } finally {
      setQueueLoading(false);
    }
  };

  useEffect(() => {
    void loadAuth(false);
    try {
      window.history.replaceState({ vkVerifierStatus: statusFilter }, '', window.location.href);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    const onPop = (ev: PopStateEvent) => {
      const st = ev.state as { vkVerifierStatus?: string; vkVerifierOrderId?: string } | null;
      if (st?.vkVerifierOrderId) {
        const found = items.find((x) => x.order_id === st.vkVerifierOrderId);
        setSelected(found || null);
      } else {
        setSelected(null);
      }
      if (st?.vkVerifierStatus) {
        setStatusFilter(st.vkVerifierStatus);
      }
    };
    const onHwBack = (ev: Event) => {
      if (selected) {
        ev.preventDefault();
        if (window.history.length > 1) window.history.back();
        else setSelected(null);
      }
    };
    window.addEventListener('popstate', onPop);
    window.addEventListener('vk-hardware-back', onHwBack);
    return () => {
      window.removeEventListener('popstate', onPop);
      window.removeEventListener('vk-hardware-back', onHwBack);
    };
  }, [selected, statusFilter, items]);

  useEffect(() => {
    if (!user || !['payment_verifier', 'verifier', 'super_admin', 'admin'].includes(user.role) || user.mustChangePassword) return;
    void loadQueue();
    let liveNow = false;
    let lastWsAt = 0;
    const timer = setInterval(() => {
      if (!document.hidden && !liveNow) void loadQueue();
    }, 90_000);

    let ws: WebSocket | null = null;
    if (token) {
      ws = new WebSocket(resolveWsUrl(`/ws/realtime?token=${encodeURIComponent(token)}`));
      ws.onopen = () => {
        liveNow = true;
        setWsLive(true);
      };
      ws.onclose = () => {
        liveNow = false;
        setWsLive(false);
      };
      ws.onmessage = () => {
        const now = Date.now();
        if (now - lastWsAt > 1000) {
          lastWsAt = now;
          void loadQueue();
        }
      };
    }

    return () => {
      clearInterval(timer);
      ws?.close();
    };
  }, [user?.sub, user?.role, user?.mustChangePassword, statusFilter, searchQ, token]);

  if (loading) return <div style={{ minHeight: '100vh', background: '#020617' }} />;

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
            storeId: res.user.storeId,
            mustChangePassword: false,
          });
          setToken(res.token);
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

  if (!user || !['payment_verifier', 'verifier', 'super_admin', 'admin'].includes(user.role)) {
    return (
      <UnifiedAuthPage
        portalContext="verifier"
        superAdminExists={superAdminExists}
        onCancel={() => {
          window.location.href = '/';
        }}
        onAuthenticated={async (res) => {
          if (res.user.role === 'customer' || res.user.role === 'seller') {
            window.location.href = res.user.role === 'seller' ? '/?view=seller' : '/';
            return;
          }
          setUser({
            sub: res.user.id,
            name: res.user.name,
            email: res.user.email,
            role: res.user.role,
            storeId: res.user.storeId,
            mustChangePassword: res.user.mustChangePassword,
          });
          setToken(res.token);
          await loadAuth(true);
        }}
      />
    );
  }

  const isSellerVerifier = user.role === 'verifier' || mode === 'seller_verifier';

  const handleAdminDecision = async (decision: 'APPROVE' | 'REJECT' | 'ESCALATE' | 'DISPUTE') => {
    if (!selected) return;
    setError(null);
    setNotice(null);
    setDecisionBusy(true);
    try {
      await api(`/api/v1/verifier/payments/${selected.id}/decision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          decision,
          reason: reason.trim() || undefined,
          internalNote: note.trim() || undefined,
        }),
      });
      setNotice(
        decision === 'APPROVE'
          ? `Order #${selected.order_number} confirmed & moved live to Seller / Seller Verifier!`
          : `Decision "${decision}" recorded for #${selected.order_number}.`
      );
      setSelected(null);
      setReason('');
      setNote('');
      await loadQueue();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Decision failed');
    } finally {
      setDecisionBusy(false);
    }
  };

  const handleSellerVerifierDecision = async (decision: 'ACCEPT' | 'DECLINE') => {
    if (!selected) return;
    setError(null);
    setNotice(null);
    if (decision === 'DECLINE' && !reason.trim()) {
      setError('A mandatory reason is required to decline this order.');
      return;
    }
    setDecisionBusy(true);
    try {
      await api(`/api/v1/verifier/seller-orders/${selected.order_id}/decision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision, reason: reason.trim() || undefined }),
      });
      setNotice(
        decision === 'ACCEPT'
          ? `Order #${selected.order_number} accepted for seller fulfillment!`
          : `Order #${selected.order_number} declined.`
      );
      setSelected(null);
      setReason('');
      setNote('');
      await loadQueue();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Order decision failed');
    } finally {
      setDecisionBusy(false);
    }
  };

  const filterTabs = isSellerVerifier
    ? ['PENDING', 'ACCEPTED', 'DECLINED', 'ALL']
    : ['PENDING', 'ESCALATED', 'APPROVED', 'REJECTED', 'DISPUTED', 'ALL'];

  return (
    <div style={{ minHeight: '100vh', background: 'radial-gradient(circle at top right, rgba(6,182,212,0.12), transparent 36%), #070b14', color: '#e2e8f0' }}>
      <GlobalLoadingIndicator />
      <div style={{ height: 3, background: 'linear-gradient(135deg, #1d4ed8, #06b6d4, #f59e0b, #db2777)' }} />
      <div style={{ maxWidth: 1320, margin: '0 auto', padding: '16px 14px' }}>
        <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 20, flexWrap: 'wrap', gap: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
            <VkLogo
              size={44}
              lightText
              subtitle={isSellerVerifier ? 'Seller Order Acceptance Verifier' : 'Admin Payment Verifier Workbench'}
            />
            <div>
              <div style={{ fontSize: 13, color: '#cbd5e1' }}>
                {user.name} • <StatusBadge status={user.role} />
              </div>
              <small style={{ color: '#94a3b8' }}>
                {wsLive ? '🟢 LIVE • ' : ''}
                {isSellerVerifier
                  ? 'Receives Admin-verified orders live for Accept / Decline'
                  : 'Receives ALL customer orders immediately'}
              </small>
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <button
              type="button"
              onClick={() => {
                if (selected) {
                  if (window.history.length > 1) window.history.back();
                  else setSelected(null);
                } else {
                  window.location.href = '/';
                }
              }}
              style={{ padding: '8px 14px', borderRadius: 10, border: '1px solid #334155', background: '#1e293b', color: '#e2e8f0', cursor: 'pointer', fontWeight: 700 }}
            >
              {selected ? '← Back to Queue' : '← Storefront'}
            </button>
            <a href="/" style={{ padding: '8px 14px', borderRadius: 10, border: '1px solid #334155', background: '#111827', color: '#7dd3fc', textDecoration: 'none', fontWeight: 600 }}>Shop</a>
            {['admin', 'super_admin'].includes(user.role) && (
              <a href="/admin/" style={{ padding: '8px 14px', borderRadius: 10, border: '1px solid #334155', background: '#111827', color: '#fcd34d', textDecoration: 'none', fontWeight: 600 }}>Admin Panel</a>
            )}
            <button
              onClick={async () => {
                await api('/api/v1/auth/logout', { method: 'POST' });
                clearSessionToken();
                setUser(null);
              }}
              style={{ padding: '8px 14px', borderRadius: 10, border: '1px solid #334155', background: '#1e293b', color: '#fff', cursor: 'pointer', fontWeight: 700 }}
            >
              Sign Out
            </button>
          </div>
        </header>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 12, marginBottom: 20 }}>
          {(isSellerVerifier
            ? [
                ['Awaiting Acceptance', summary.pending_count ?? 0, 'linear-gradient(135deg,#f59e0b,#ea580c)'],
                ['Accepted Orders', summary.approved_count ?? 0, 'linear-gradient(135deg,#059669,#0d9488)'],
                ['Declined Orders', summary.rejected_count ?? 0, 'linear-gradient(135deg,#be123c,#db2777)'],
                ['Accepted Total (₹)', formatINR(summary.total_verified_paise ?? 0), 'linear-gradient(135deg,#1d4ed8,#06b6d4)'],
              ]
            : [
                ['Pending Queue', summary.pending_count ?? 0, 'linear-gradient(135deg,#f59e0b,#ea580c)'],
                ['Approved', summary.approved_count ?? 0, 'linear-gradient(135deg,#059669,#0d9488)'],
                ['Rejected', summary.rejected_count ?? 0, 'linear-gradient(135deg,#be123c,#db2777)'],
                ['Disputed', summary.disputed_count ?? 0, 'linear-gradient(135deg,#6d28d9,#4338ca)'],
                ['Verified Total (₹)', formatINR(summary.total_verified_paise ?? 0), 'linear-gradient(135deg,#1d4ed8,#06b6d4)'],
              ]
          ).map(([lbl, val, grad]) => (
            <div key={String(lbl)} style={{ background: String(grad), borderRadius: 14, padding: 16, color: '#fff', boxShadow: '0 10px 26px rgba(0,0,0,0.3)' }}>
              <small style={{ opacity: 0.9, fontWeight: 600 }}>{lbl}</small>
              <div style={{ fontSize: 23, fontWeight: 900, marginTop: 4 }}>{val}</div>
            </div>
          ))}
        </div>

        {notice && (
          <div style={{ padding: 12, borderRadius: 10, background: '#064e3b', border: '1px solid #10b981', color: '#ecfdf5', marginBottom: 14, fontWeight: 600 }}>
            {notice}
          </div>
        )}
        {error && <ErrorPanel message={error} />}

        <div style={{ display: 'flex', gap: 8, marginBottom: 14, flexWrap: 'wrap' }}>
          {filterTabs.map((st) => (
            <button
              key={st}
              onClick={() => {
                setStatusFilter(st);
                setSelected(null);
                try {
                  window.history.pushState({ vkVerifierStatus: st }, '', `/verifier/?status=${encodeURIComponent(st)}`);
                } catch {
                  // ignore
                }
              }}
              style={{
                padding: '8px 13px',
                borderRadius: 10,
                border: '1px solid #334155',
                cursor: 'pointer',
                background: statusFilter === st ? 'linear-gradient(135deg,#1d4ed8,#06b6d4)' : '#0f172a',
                color: '#fff',
                fontWeight: 700,
              }}
            >
              {st}
            </button>
          ))}
          <input
            value={searchQ}
            onChange={(e) => setSearchQ(e.target.value)}
            placeholder="Search UTR, Order #, Customer..."
            style={{ flex: 1, minWidth: 200, padding: 9, borderRadius: 10, border: '1px solid #334155', background: '#0f172a', color: '#fff' }}
          />
        </div>

        <div className={`vk-verifier-split ${selected ? '' : 'single'}`}>
          <div style={{ background: '#0f172a', border: '1px solid #1e293b', borderRadius: 14, padding: 14 }}>
            {items.length === 0 ? (
              <p style={{ color: '#94a3b8' }}>No orders match this filter.</p>
            ) : (
              items.map((row) => {
                const addr = parseAddress(row.shipping_address_json);
                return (
                  <div
                    key={`${row.id}-${row.order_id}`}
                    onClick={() => {
                      setSelected(row);
                      try {
                        window.history.pushState(
                          { vkVerifierStatus: statusFilter, vkVerifierOrderId: row.order_id },
                          '',
                          `/verifier/?order=${encodeURIComponent(row.order_id)}`
                        );
                      } catch {
                        // ignore
                      }
                    }}
                    style={{
                      padding: 12,
                      borderBottom: '1px solid #1e293b',
                      cursor: 'pointer',
                      background: selected?.order_id === row.order_id ? 'rgba(6,182,212,0.14)' : 'transparent',
                      borderRadius: 10,
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
                      <strong>{row.order_number} • {(row.payment_channel || row.provider || '').toUpperCase()}</strong>
                      <div style={{ display: 'flex', gap: 6 }}>
                        <StatusBadge status={row.verification_status} />
                      </div>
                    </div>
                    <div style={{ fontSize: 13, color: '#cbd5e1', marginTop: 4 }}>
                      {formatINR(row.total_paise ?? row.amount_paise)} • {row.customer_name} • Ref/UTR: <code>{row.utr_number}</code>
                    </div>
                    <div style={{ fontSize: 12, color: '#94a3b8', marginTop: 2 }}>
                      📍 {addr.city || addr.villageCity || ''}, {addr.state || ''} {addr.postalCode ? `(${addr.postalCode})` : ''} • {formatIST(row.submitted_at)}
                      {row.seller_name ? ` • Store: ${row.seller_name}` : ''}
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {selected && (
            <div style={{ background: '#0f172a', border: '1px solid #334155', borderRadius: 14, padding: 18 }}>
              {(() => {
                const addr = parseAddress(selected.shipping_address_json);
                const addrLine1 = [addr.doorNo, addr.street, addr.line1, addr.line2].filter(Boolean).join(', ');
                const addrLine2 = [addr.villageCity || addr.city, addr.postName, addr.talukName, addr.district, addr.state]
                  .filter(Boolean)
                  .join(', ');
                const canDecide = isSellerVerifier
                  ? selected.seller_acceptance_status === 'PENDING'
                  : ['PENDING', 'ESCALATED'].includes(selected.verification_status);

                return (
                  <>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10, gap: 8, flexWrap: 'wrap' }}>
                      <h3 style={{ margin: 0 }}>
                        {isSellerVerifier ? `Store Order Review: ${selected.order_number}` : `Verify Order Payment: ${selected.order_number}`}
                      </h3>
                      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                        <button
                          type="button"
                          onClick={() => setSelected(null)}
                          style={{ padding: '5px 10px', borderRadius: 8, border: '1px solid #334155', background: '#1e293b', color: '#cbd5e1', cursor: 'pointer', fontSize: 12, fontWeight: 700 }}
                        >
                          ← Back / Close
                        </button>
                        <VkLogo size={28} showWordmark={false} />
                      </div>
                    </div>

                    <div style={{ display: 'grid', gap: 6, fontSize: 13.5, marginBottom: 12 }}>
                      <div>Amount: <strong>{formatINR(selected.total_paise ?? selected.amount_paise)}</strong> • Method: <StatusBadge status={(selected.payment_channel || selected.provider).toUpperCase()} /></div>
                      <div>Reference / UTR: <strong style={{ color: '#38bdf8' }}>{selected.utr_number}</strong></div>
                      {selected.seller_name && <div>Seller Store: <strong>{selected.seller_name}</strong></div>}
                      <div>Customer: <strong>{selected.customer_name}</strong> ({selected.customer_email})</div>
                    </div>

                    <div style={{ background: '#1e293b', padding: 12, borderRadius: 10, marginBottom: 12, fontSize: 13 }}>
                      <strong style={{ display: 'block', marginBottom: 4, color: '#7dd3fc' }}>Customer Delivery Address (CID)</strong>
                      <div><strong>{addr.recipientName || selected.customer_name}</strong> • Ph: <strong>{addr.contactNumber || addr.phone || 'N/A'}</strong></div>
                      {addrLine1 && <div>{addrLine1}</div>}
                      {addrLine2 && <div>{addrLine2}</div>}
                      <div>PIN Code: <strong>{addr.postalCode || 'N/A'}</strong> {addr.landmark ? `• Landmark: ${addr.landmark}` : ''}</div>
                    </div>

                    {selected.items && selected.items.length > 0 && (
                      <div style={{ background: '#1e293b', padding: 12, borderRadius: 10, marginBottom: 12, fontSize: 13 }}>
                        <strong style={{ display: 'block', marginBottom: 6, color: '#7dd3fc' }}>Ordered Items ({selected.items.length})</strong>
                        {selected.items.map((it) => (
                          <div key={it.id} style={{ display: 'flex', justifyContent: 'space-between', padding: '3px 0' }}>
                            <span>{it.title_snapshot} ({it.sku}) × {it.quantity}</span>
                            <strong>{formatINR(it.line_total_paise)}</strong>
                          </div>
                        ))}
                      </div>
                    )}

                    <p style={{ fontSize: 12.5, background: '#1e293b', padding: 10, borderRadius: 10, color: '#fbbf24' }}>
                      {isSellerVerifier
                        ? 'Admin Payment Verifier has confirmed this order. Review customer delivery details & accept or decline.'
                        : 'Confirm payment credit (for UPI/Online) or order validity (for COD) before clicking Approve. Approved orders move live to the Seller & Seller Verifier.'}
                    </p>

                    {canDecide ? (
                      <>
                        <input
                          value={reason}
                          onChange={(e) => setReason(e.target.value)}
                          placeholder={isSellerVerifier ? 'Reason (mandatory if declining)...' : 'Decision / Mandatory rejection reason...'}
                          style={{ width: '100%', padding: 10, marginBottom: 8, borderRadius: 8, border: '1px solid #334155', background: '#020617', color: '#fff' }}
                        />
                        {!isSellerVerifier && (
                          <textarea
                            value={note}
                            onChange={(e) => setNote(e.target.value)}
                            placeholder="Internal audit note (optional)"
                            style={{ width: '100%', padding: 10, marginBottom: 12, borderRadius: 8, border: '1px solid #334155', background: '#020617', color: '#fff' }}
                          />
                        )}
                        {isSellerVerifier ? (
                          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                            <button disabled={decisionBusy} onClick={() => void handleSellerVerifierDecision('ACCEPT')} style={{ flex: 1, minWidth: 130, padding: 10, background: 'linear-gradient(135deg,#059669,#10b981)', color: '#fff', fontWeight: 800, border: 'none', borderRadius: 8, cursor: 'pointer', opacity: decisionBusy ? 0.6 : 1 }}>
                              ✔ Accept Order
                            </button>
                            <button disabled={decisionBusy} onClick={() => void handleSellerVerifierDecision('DECLINE')} style={{ flex: 1, minWidth: 130, padding: 10, background: 'linear-gradient(135deg,#be123c,#ef4444)', color: '#fff', fontWeight: 800, border: 'none', borderRadius: 8, cursor: 'pointer', opacity: decisionBusy ? 0.6 : 1 }}>
                              ✖ Decline Order
                            </button>
                          </div>
                        ) : (
                          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                            <button disabled={decisionBusy} onClick={() => void handleAdminDecision('APPROVE')} style={{ flex: 1, minWidth: 140, padding: 10, background: 'linear-gradient(135deg,#059669,#10b981)', color: '#fff', fontWeight: 800, border: 'none', borderRadius: 8, cursor: 'pointer', opacity: decisionBusy ? 0.6 : 1 }}>
                              Approve &amp; Forward to Seller
                            </button>
                            <button disabled={decisionBusy} onClick={() => void handleAdminDecision('REJECT')} style={{ flex: 1, minWidth: 100, padding: 10, background: 'linear-gradient(135deg,#be123c,#ef4444)', color: '#fff', fontWeight: 800, border: 'none', borderRadius: 8, cursor: 'pointer', opacity: decisionBusy ? 0.6 : 1 }}>Reject</button>
                            <button disabled={decisionBusy} onClick={() => void handleAdminDecision('ESCALATE')} style={{ padding: 10, background: '#f59e0b', color: '#111', fontWeight: 700, border: 'none', borderRadius: 8, cursor: 'pointer', opacity: decisionBusy ? 0.6 : 1 }}>Escalate</button>
                            <button disabled={decisionBusy} onClick={() => void handleAdminDecision('DISPUTE')} style={{ padding: 10, background: '#64748b', color: '#fff', fontWeight: 700, border: 'none', borderRadius: 8, cursor: 'pointer', opacity: decisionBusy ? 0.6 : 1 }}>Dispute</button>
                          </div>
                        )}
                      </>
                    ) : (
                      <div style={{ fontSize: 13, color: '#94a3b8' }}>
                        Status finalized: <StatusBadge status={selected.verification_status} />
                        {selected.decision_reason || selected.seller_decision_reason ? (
                          <div style={{ marginTop: 6 }}>Reason: {selected.decision_reason || selected.seller_decision_reason}</div>
                        ) : null}
                      </div>
                    )}
                  </>
                );
              })()}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
