import React, { useEffect, useState } from 'react';
import { formatINR, formatIST } from '@vkshop/shared';
import { ErrorPanel, LoadingPanel, StatusBadge, UnifiedAuthPage, VkLogo } from '@vkshop/ui';

async function api<T>(url: string, opts?: RequestInit): Promise<T> {
  const res = await fetch(url, { credentials: 'include', ...opts });
  const json = (await res.json()) as { ok: boolean; data: T; error?: { message: string } };
  if (!res.ok || !json.ok) throw new Error(json.error?.message || `HTTP ${res.status}`);
  return json.data;
}

interface VerificationRow {
  id: string;
  payment_id: string;
  order_id: string;
  order_number: string;
  customer_name: string;
  customer_email: string;
  utr_number: string;
  amount_paise: number;
  provider: string;
  verification_status: string;
  verifier_name: string | null;
  decision_reason: string | null;
  internal_note: string | null;
  submitted_at: string;
  verified_at: string | null;
}

export function App() {
  const [user, setUser] = useState<{ sub: string; name: string; email: string; role: string } | null>(null);
  const [superAdminExists, setSuperAdminExists] = useState(true);
  const [token, setToken] = useState<string | null>(null);
  const [items, setItems] = useState<VerificationRow[]>([]);
  const [summary, setSummary] = useState<Record<string, number>>({});
  const [statusFilter, setStatusFilter] = useState('PENDING');
  const [searchQ, setSearchQ] = useState('');
  const [selected, setSelected] = useState<VerificationRow | null>(null);
  const [reason, setReason] = useState('');
  const [note, setNote] = useState('');
  const [wsLive, setWsLive] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadAuth = async () => {
    setLoading(true);
    try {
      const [me, boot] = await Promise.all([
        api<{ user: typeof user }>('/api/v1/auth/me'),
        api<{ superAdminExists: boolean }>('/api/v1/auth/staff/bootstrap-status'),
      ]);
      setUser(me.user);
      setSuperAdminExists(boot.superAdminExists);
    } catch {
      // ignore
    } finally {
      setLoading(false);
    }
  };

  const loadQueue = async () => {
    try {
      const qs = new URLSearchParams({ status: statusFilter, q: searchQ });
      const data = await api<{ items: VerificationRow[]; summary: Record<string, number> }>(
        `/api/v1/verifier/payments?${qs.toString()}`
      );
      setItems(data.items);
      setSummary(data.summary ?? {});
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to load verification queue');
    }
  };

  useEffect(() => {
    void loadAuth();
  }, []);

  useEffect(() => {
    if (!user || !['payment_verifier', 'verifier', 'super_admin'].includes(user.role)) return;
    void loadQueue();
    const timer = setInterval(() => void loadQueue(), 15000);

    let ws: WebSocket | null = null;
    if (token) {
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(`${proto}//${location.host}/ws/realtime?token=${encodeURIComponent(token)}`);
      ws.onopen = () => setWsLive(true);
      ws.onclose = () => setWsLive(false);
      ws.onmessage = () => void loadQueue();
    }

    return () => {
      clearInterval(timer);
      ws?.close();
    };
  }, [user, statusFilter, searchQ, token]);

  if (loading) return <LoadingPanel label="Loading VKSHOP Payment Verifier Workbench..." />;

  // Unified Role-Based Login Page
  if (!user || !['payment_verifier', 'verifier', 'super_admin'].includes(user.role)) {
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
          if (['admin', 'sub_admin', 'super_admin'].includes(res.user.role)) {
            window.location.href = '/admin/';
            return;
          }
          setToken(res.token);
          await loadAuth();
        }}
      />
    );
  }

  const handleDecision = async (decision: 'APPROVE' | 'REJECT' | 'ESCALATE' | 'DISPUTE') => {
    if (!selected) return;
    setError(null);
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
      setSelected(null);
      setReason('');
      setNote('');
      await loadQueue();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Decision failed');
    }
  };

  return (
    <div style={{ minHeight: '100vh', background: 'radial-gradient(circle at top right, rgba(6,182,212,0.12), transparent 36%), #070b14', color: '#e2e8f0' }}>
      <div style={{ height: 3, background: 'linear-gradient(135deg, #1d4ed8, #06b6d4, #f59e0b, #db2777)' }} />
      <div style={{ maxWidth: 1280, margin: '0 auto', padding: 22 }}>
        <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 20, flexWrap: 'wrap', gap: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
            <VkLogo size={44} lightText subtitle="Payment Verifier Workbench" />
            <div>
              <div style={{ fontSize: 13, color: '#cbd5e1' }}>
                {user.name} • <StatusBadge status={user.role} />
              </div>
              <small style={{ color: '#94a3b8' }}>WebSocket: {wsLive ? '🟢 LIVE' : '🟡 Polling Fallback'}</small>
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <a href="/" style={{ padding: '8px 14px', borderRadius: 10, border: '1px solid #334155', background: '#111827', color: '#7dd3fc', textDecoration: 'none', fontWeight: 600 }}>Storefront</a>
            <button
              onClick={async () => {
                await api('/api/v1/auth/logout', { method: 'POST' });
                setUser(null);
              }}
              style={{ padding: '8px 14px', borderRadius: 10, border: '1px solid #334155', background: '#1e293b', color: '#fff', cursor: 'pointer', fontWeight: 700 }}
            >
              Sign Out
            </button>
          </div>
        </header>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 12, marginBottom: 20 }}>
          {[
            ['Pending Queue', summary.pending_count ?? 0, 'linear-gradient(135deg,#f59e0b,#ea580c)'],
            ['Approved', summary.approved_count ?? 0, 'linear-gradient(135deg,#059669,#0d9488)'],
            ['Rejected', summary.rejected_count ?? 0, 'linear-gradient(135deg,#be123c,#db2777)'],
            ['Disputed', summary.disputed_count ?? 0, 'linear-gradient(135deg,#6d28d9,#4338ca)'],
            ['Verified Total (₹)', formatINR(summary.total_verified_paise ?? 0), 'linear-gradient(135deg,#1d4ed8,#06b6d4)'],
          ].map(([lbl, val, grad]) => (
            <div key={String(lbl)} style={{ background: String(grad), borderRadius: 14, padding: 16, color: '#fff', boxShadow: '0 10px 26px rgba(0,0,0,0.3)' }}>
              <small style={{ opacity: 0.9, fontWeight: 600 }}>{lbl}</small>
              <div style={{ fontSize: 23, fontWeight: 900, marginTop: 4 }}>{val}</div>
            </div>
          ))}
        </div>

        {error && <ErrorPanel message={error} />}

        <div style={{ display: 'flex', gap: 8, marginBottom: 14, flexWrap: 'wrap' }}>
          {['PENDING', 'ESCALATED', 'APPROVED', 'REJECTED', 'DISPUTED', 'ALL'].map((st) => (
            <button
              key={st}
              onClick={() => setStatusFilter(st)}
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

        <div style={{ display: 'grid', gridTemplateColumns: selected ? '1.3fr 1fr' : '1fr', gap: 16 }}>
          <div style={{ background: '#0f172a', border: '1px solid #1e293b', borderRadius: 14, padding: 14 }}>
            {items.length === 0 ? (
              <p style={{ color: '#94a3b8' }}>No verification records match this filter.</p>
            ) : (
              items.map((row) => (
                <div
                  key={row.id}
                  onClick={() => setSelected(row)}
                  style={{
                    padding: 12,
                    borderBottom: '1px solid #1e293b',
                    cursor: 'pointer',
                    background: selected?.id === row.id ? 'rgba(6,182,212,0.14)' : 'transparent',
                    borderRadius: 10,
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <strong>{row.order_number} • UTR: {row.utr_number}</strong>
                    <StatusBadge status={row.verification_status} />
                  </div>
                  <div style={{ fontSize: 13, color: '#94a3b8', marginTop: 4 }}>
                    {formatINR(row.amount_paise)} • {row.customer_name} • {formatIST(row.submitted_at)}
                  </div>
                </div>
              ))
            )}
          </div>

          {selected && (
            <div style={{ background: '#0f172a', border: '1px solid #334155', borderRadius: 14, padding: 18 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                <h3 style={{ margin: 0 }}>Verify Payment: {selected.order_number}</h3>
                <VkLogo size={30} showWordmark={false} />
              </div>
              <p>Amount: <strong>{formatINR(selected.amount_paise)}</strong></p>
              <p>Customer: <strong>{selected.customer_name}</strong> ({selected.customer_email})</p>
              <p>Submitted UTR: <strong style={{ color: '#38bdf8' }}>{selected.utr_number}</strong></p>
              <p style={{ fontSize: 12.5, background: '#1e293b', padding: 10, borderRadius: 10, color: '#fbbf24' }}>
                ⚠ Confirm actual credit in the official merchant bank / UPI settlement portal before clicking Approve. Every decision creates an immutable audit record.
              </p>
              <input
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="Decision / Mandatory rejection reason..."
                style={{ width: '100%', padding: 10, marginBottom: 8, borderRadius: 8 }}
              />
              <textarea
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="Internal audit note (optional)"
                style={{ width: '100%', padding: 10, marginBottom: 12, borderRadius: 8 }}
              />
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button onClick={() => void handleDecision('APPROVE')} style={{ flex: 1, padding: 10, background: 'linear-gradient(135deg,#059669,#10b981)', color: '#fff', fontWeight: 800, border: 'none', borderRadius: 8, cursor: 'pointer' }}>Approve</button>
                <button onClick={() => void handleDecision('REJECT')} style={{ flex: 1, padding: 10, background: 'linear-gradient(135deg,#be123c,#ef4444)', color: '#fff', fontWeight: 800, border: 'none', borderRadius: 8, cursor: 'pointer' }}>Reject</button>
                <button onClick={() => void handleDecision('ESCALATE')} style={{ padding: 10, background: '#f59e0b', color: '#111', fontWeight: 700, border: 'none', borderRadius: 8, cursor: 'pointer' }}>Escalate</button>
                <button onClick={() => void handleDecision('DISPUTE')} style={{ padding: 10, background: '#64748b', color: '#fff', fontWeight: 700, border: 'none', borderRadius: 8, cursor: 'pointer' }}>Dispute</button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
