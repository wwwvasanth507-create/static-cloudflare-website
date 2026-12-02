import React, { useEffect, useState } from 'react';
import { formatINR, formatIST } from '@vkshop/shared';
import { ErrorPanel, LoadingPanel, StatusBadge } from '@vkshop/ui';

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
    api<{ user: typeof user }>('/api/v1/auth/me')
      .then((res) => setUser(res.user))
      .catch(() => {})
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    if (!user || (user.role !== 'payment_verifier' && user.role !== 'super_admin')) return;
    void loadQueue();
    const timer = setInterval(() => void loadQueue(), 15000); // Polling fallback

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

  if (!user || (user.role !== 'payment_verifier' && user.role !== 'super_admin')) {
    return (
      <div style={{ maxWidth: 420, margin: '70px auto', background: '#111827', padding: 24, borderRadius: 12, border: '1px solid #334155' }}>
        <h2 style={{ marginTop: 0 }}>Payment Verifier Login</h2>
        <p style={{ fontSize: 13, color: '#94a3b8' }}>Restricted strictly to authorized Payment Verifier &amp; Super Admin accounts.</p>
        {error && <ErrorPanel message={error} />}
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            setError(null);
            const fd = new FormData(e.currentTarget);
            try {
              const res = await api<{ user: typeof user; token: string }>('/api/v1/auth/staff/login', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  email: fd.get('email'),
                  password: fd.get('password'),
                  totpCode: String(fd.get('totpCode') || '').trim() || undefined,
                }),
              });
              setUser(res.user);
              setToken(res.token);
            } catch (err) {
              setError(err instanceof Error ? err.message : 'Login failed');
            }
          }}
        >
          <input name="email" type="email" placeholder="Verifier Email" required style={{ width: '100%', padding: 10, marginBottom: 10, borderRadius: 8 }} />
          <input name="password" type="password" placeholder="Password" required style={{ width: '100%', padding: 10, marginBottom: 10, borderRadius: 8 }} />
          <input name="totpCode" placeholder="MFA TOTP (if enabled)" style={{ width: '100%', padding: 10, marginBottom: 12, borderRadius: 8 }} />
          <button type="submit" style={{ width: '100%', padding: 11, background: '#10b981', color: '#052e16', fontWeight: 800, border: 'none', borderRadius: 8, cursor: 'pointer' }}>
            Enter Verifier Console
          </button>
        </form>
      </div>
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
    <div style={{ maxWidth: 1260, margin: '0 auto', padding: 20 }}>
      <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 18, flexWrap: 'wrap', gap: 10 }}>
        <div>
          <h1 style={{ margin: 0 }}>VKSHOP Payment Verifier Workbench</h1>
          <small style={{ color: '#94a3b8' }}>
            Signed in as {user.name} ({user.role}) • WebSocket: {wsLive ? '🟢 LIVE' : '🟡 Polling Fallback'}
          </small>
        </div>
        <button
          onClick={async () => {
            await api('/api/v1/auth/logout', { method: 'POST' });
            setUser(null);
          }}
          style={{ padding: '8px 14px', borderRadius: 8, border: '1px solid #334155', background: '#1e293b', color: '#fff', cursor: 'pointer' }}
        >
          Logout
        </button>
      </header>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 12, marginBottom: 18 }}>
        {[
          ['Pending Queue', summary.pending_count ?? 0],
          ['Approved', summary.approved_count ?? 0],
          ['Rejected', summary.rejected_count ?? 0],
          ['Disputed', summary.disputed_count ?? 0],
          ['Total Verified (₹)', formatINR(summary.total_verified_paise ?? 0)],
        ].map(([lbl, val]) => (
          <div key={String(lbl)} style={{ background: '#111827', border: '1px solid #1e293b', borderRadius: 10, padding: 14 }}>
            <small style={{ color: '#94a3b8' }}>{lbl}</small>
            <div style={{ fontSize: 22, fontWeight: 800, marginTop: 4 }}>{val}</div>
          </div>
        ))}
      </div>

      {error && <ErrorPanel message={error} />}

      <div style={{ display: 'flex', gap: 10, marginBottom: 14, flexWrap: 'wrap' }}>
        {['PENDING', 'ESCALATED', 'APPROVED', 'REJECTED', 'DISPUTED', 'ALL'].map((st) => (
          <button
            key={st}
            onClick={() => setStatusFilter(st)}
            style={{
              padding: '7px 12px',
              borderRadius: 8,
              border: '1px solid #334155',
              cursor: 'pointer',
              background: statusFilter === st ? '#2563eb' : '#111827',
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
          style={{ flex: 1, minWidth: 200, padding: 8, borderRadius: 8, border: '1px solid #334155', background: '#0f172a', color: '#fff' }}
        />
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: selected ? '1.3fr 1fr' : '1fr', gap: 16 }}>
        <div style={{ background: '#111827', border: '1px solid #1e293b', borderRadius: 12, padding: 14 }}>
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
                  background: selected?.id === row.id ? '#1e293b' : 'transparent',
                  borderRadius: 8,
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
          <div style={{ background: '#111827', border: '1px solid #334155', borderRadius: 12, padding: 16 }}>
            <h3 style={{ marginTop: 0 }}>Verify Payment: {selected.order_number}</h3>
            <p>Amount: <strong>{formatINR(selected.amount_paise)}</strong></p>
            <p>Customer: <strong>{selected.customer_name}</strong> ({selected.customer_email})</p>
            <p>Submitted UTR: <strong style={{ color: '#38bdf8' }}>{selected.utr_number}</strong></p>
            <p style={{ fontSize: 12.5, background: '#1e293b', padding: 10, borderRadius: 8, color: '#fbbf24' }}>
              ⚠ Confirm actual credit in the official merchant bank / UPI settlement portal before clicking Approve. Every decision creates an immutable audit record.
            </p>
            <input
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Decision / Mandatory rejection reason..."
              style={{ width: '100%', padding: 9, marginBottom: 8, borderRadius: 8 }}
            />
            <textarea
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Internal audit note (optional)"
              style={{ width: '100%', padding: 9, marginBottom: 12, borderRadius: 8 }}
            />
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button onClick={() => void handleDecision('APPROVE')} style={{ flex: 1, padding: 10, background: '#10b981', color: '#052e16', fontWeight: 800, border: 'none', borderRadius: 8, cursor: 'pointer' }}>Approve</button>
              <button onClick={() => void handleDecision('REJECT')} style={{ flex: 1, padding: 10, background: '#ef4444', color: '#fff', fontWeight: 800, border: 'none', borderRadius: 8, cursor: 'pointer' }}>Reject</button>
              <button onClick={() => void handleDecision('ESCALATE')} style={{ padding: 10, background: '#f59e0b', color: '#111', fontWeight: 700, border: 'none', borderRadius: 8, cursor: 'pointer' }}>Escalate</button>
              <button onClick={() => void handleDecision('DISPUTE')} style={{ padding: 10, background: '#64748b', color: '#fff', fontWeight: 700, border: 'none', borderRadius: 8, cursor: 'pointer' }}>Dispute</button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
