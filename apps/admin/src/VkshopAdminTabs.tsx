import React, { useEffect, useState } from 'react';
import { formatINR, formatIST, resolveStoreLogoUrl } from '@vkshop/shared';
import { StatusBadge, resolveApiUrl, vkRawFetch } from '@vkshop/ui';

export interface VkshopAdminSummary {
  stores: Array<Record<string, unknown>>;
  brands: Array<Record<string, unknown>>;
  banners: Array<Record<string, unknown>>;
  notices: Array<Record<string, unknown>>;
  feedbacks: Array<Record<string, unknown>>;
  commissionPayments: Array<Record<string, unknown>>;
  commissionReports: Array<Record<string, unknown>>;
  complaints: Array<Record<string, unknown>>;
  returns: Array<Record<string, unknown>>;
  staffUsers: Array<Record<string, unknown>>;
  platformFeatures: Record<string, unknown>;
  rewardSettings?: {
    enableRewards?: boolean;
    pointsPer100Inr?: number;
    pointValuePaise?: number;
    maxRedeemPercent?: number;
    minOrderForRewardsPaise?: number;
  };
  unreadNotifications: number;
  pendingWhatsappCount: number;
  passwordResetRequests?: Array<Record<string, unknown>>;
}

const panelStyle: React.CSSProperties = {
  background: 'var(--bg-secondary)',
  border: '1px solid var(--border-color)',
  borderRadius: 16,
  padding: 18,
  marginBottom: 16,
  boxShadow: 'var(--shadow-sm)',
};

export function VkshopAdminTabs({
  tab,
  summary,
  whatsappMsgs,
  whatsappFilter,
  onWhatsappFilterChange,
  notifications,
  categories,
  api,
  onRefresh,
  setNotice,
  setError,
}: {
  tab: string;
  summary: VkshopAdminSummary | null;
  whatsappMsgs: Array<Record<string, unknown>>;
  whatsappFilter: string;
  onWhatsappFilterChange: (s: string) => void;
  notifications: Array<Record<string, unknown>>;
  categories: Array<Record<string, unknown>>;
  api: <T>(url: string, opts?: RequestInit) => Promise<T>;
  onRefresh: () => Promise<void>;
  setNotice: (m: string) => void;
  setError: (m: string) => void;
}) {
  const [globalCommRate, setGlobalCommRate] = useState('10');
  const [perStoreRate, setPerStoreRate] = useState<Record<string, string>>({});
  const [reportReply, setReportReply] = useState<Record<string, string>>({});
  const [warnText, setWarnText] = useState<Record<string, string>>({});
  const [warnDetailsText, setWarnDetailsText] = useState<Record<string, string>>({});
  const [warnStatusChoice, setWarnStatusChoice] = useState<Record<string, 'Investigating' | 'Resolved'>>({});
  const [waEventFilter, setWaEventFilter] = useState('ALL');
  const [waTogglesOpen, setWaTogglesOpen] = useState(false);
  const [busyAction, setBusyAction] = useState(false);
  const [agreementModal, setAgreementModal] = useState<{ storeId: string; storeName: string; html: string; viewedAt: string } | null>(null);
  const [customerRewardsList, setCustomerRewardsList] = useState<Array<Record<string, unknown>> | null>(null);
  const [grantCustId, setGrantCustId] = useState('');
  const [grantPoints, setGrantPoints] = useState('100');
  const [grantTxType, setGrantTxType] = useState<'credit' | 'debit'>('credit');
  const [grantDesc, setGrantDesc] = useState('Admin Loyalty Bonus');
  const [resetPhoneInputs, setResetPhoneInputs] = useState<Record<string, string>>({});
  const [issuedTempBox, setIssuedTempBox] = useState<{
    reqId: string;
    name: string;
    role: string;
    phone: string;
    tempPassword: string;
    deepLink: string;
    whatsappStatus: string;
  } | null>(null);

  useEffect(() => {
    if (!agreementModal) return;
    const onHwBack = (ev: Event) => {
      ev.preventDefault();
      setAgreementModal(null);
    };
    window.addEventListener('vk-hardware-back', onHwBack);
    return () => window.removeEventListener('vk-hardware-back', onHwBack);
  }, [agreementModal]);

  if (!summary) return null;

  const openSellerAgreement = async (storeId: string, storeName: string) => {
    setBusyAction(true);
    try {
      const res = await api<{ html: string; agreementViewedAt: string }>(`/api/v1/admin/sellers/${storeId}/view-agreement`, {
        method: 'POST',
      });
      setAgreementModal({ storeId, storeName, html: res.html, viewedAt: res.agreementViewedAt });
      await onRefresh();
      setNotice(`Viewed Legal KYC Agreement for ${storeName}. Approve/Reject unlocked.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load agreement');
    } finally {
      setBusyAction(false);
    }
  };

  const downloadSellerAgreementPdf = async (storeId: string, storeName: string) => {
    setBusyAction(true);
    try {
      const resp = await vkRawFetch(`/api/v1/admin/sellers/${encodeURIComponent(storeId)}/agreement-pdf`);
      if (!resp.ok) throw new Error('Failed to generate Seller Agreement PDF');
      const blob = await resp.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `VKSHOP-Seller-Agreement-${storeName.replace(/[^a-zA-Z0-9]+/g, '-').toLowerCase()}.pdf`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      await onRefresh();
      setNotice(`Downloaded Seller Agreement PDF for ${storeName}.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'PDF download failed');
    } finally {
      setBusyAction(false);
    }
  };

  const loadCustomersForRewards = async () => {
    setBusyAction(true);
    try {
      const res = await api<{ customers: Array<Record<string, unknown>> }>('/api/v1/admin/customers-rewards');
      setCustomerRewardsList(res.customers || []);
      if (res.customers?.length && !grantCustId) {
        setGrantCustId(String(res.customers[0].id));
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load customer reward balances');
    } finally {
      setBusyAction(false);
    }
  };

  const runAction = async (fn: () => Promise<void>, okMsg: string) => {
    setBusyAction(true);
    try {
      await fn();
      await onRefresh();
      setNotice(okMsg);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Action failed');
    } finally {
      setBusyAction(false);
    }
  };

  if (tab === 'sellers') {
    const pending = summary.stores.filter((s) => s.status === 'Pending');
    return (
      <div>
        {agreementModal && (
          <div style={{ position: 'fixed', inset: 0, background: 'rgba(2,6,23,0.72)', zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}>
            <div style={{ background: '#fff', color: '#0f172a', borderRadius: 16, maxWidth: 920, width: '100%', maxHeight: '90vh', display: 'flex', flexDirection: 'column', overflow: 'hidden', boxShadow: '0 24px 60px rgba(0,0,0,0.45)' }}>
              <div style={{ padding: '14px 18px', background: '#0f172a', color: '#fff', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <div>
                  <strong>Seller Legal KYC Agreement — {agreementModal.storeName}</strong>
                  <div style={{ fontSize: 12, color: '#94a3b8' }}>Viewed &amp; Logged: {formatIST(agreementModal.viewedAt)}</div>
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    type="button"
                    className="vk-btn-grad"
                    onClick={() => void downloadSellerAgreementPdf(agreementModal.storeId, agreementModal.storeName)}
                  >
                    ⬇ Download PDF
                  </button>
                  <button
                    type="button"
                    onClick={() => setAgreementModal(null)}
                    style={{ background: '#334155', color: '#fff', border: 'none', borderRadius: 8, padding: '8px 12px', cursor: 'pointer', fontWeight: 700 }}
                  >
                    ✕ Close
                  </button>
                </div>
              </div>
              <iframe
                title={`Agreement ${agreementModal.storeName}`}
                srcDoc={agreementModal.html}
                style={{ width: '100%', height: '72vh', border: 'none', background: '#fff' }}
              />
            </div>
          </div>
        )}
        <div style={panelStyle}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10, marginBottom: 10 }}>
            <h3 style={{ margin: 0 }}>Pending Seller KYC Approvals ({pending.length})</h3>
            <small style={{ color: 'var(--text-secondary)' }}>Rule: Admin must view Seller Legal KYC Agreement first before accepting or rejecting.</small>
          </div>
          {pending.length === 0 ? (
            <p style={{ color: 'var(--text-muted)' }}>No pending seller applications.</p>
          ) : (
            pending.map((s) => {
              const viewed = Boolean(s.agreement_viewed_at);
              return (
                <div key={String(s.id)} style={{ borderBottom: '1px solid var(--border-color)', padding: '12px 0' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
                    <div>
                      <strong>{String(s.store_name)}</strong> ({String(s.owner_email)}) {viewed ? <StatusBadge status="AGREEMENT VIEWED" /> : <StatusBadge status="VIEW AGREEMENT FIRST" />}
                      <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                        Aadhaar: <code>{String(s.aadhaar_number)}</code> • Phone: {String(s.store_contact)} • UPI: {String(s.upi_id)}
                      </div>
                      <div style={{ display: 'flex', gap: 10, marginTop: 6, fontSize: 12, flexWrap: 'wrap' }}>
                        {['aadhaar_front_key', 'aadhaar_back_key', 'photo_key', 'signature_key'].map((k) => {
                          const val = String(s[k] || '');
                          return val.startsWith('obj_') || val.startsWith('bkt') ? (
                            <a key={k} href={resolveApiUrl(`/api/v1/storage/objects/${val}`)} target="_blank" rel="noreferrer" style={{ color: 'var(--primary)' }}>
                              View {k.replace('_key', '')} ↗
                            </a>
                          ) : null;
                        })}
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        onClick={() => void openSellerAgreement(String(s.id), String(s.store_name))}
                        style={{ padding: '8px 12px', borderRadius: 8, border: '1px solid var(--primary)', background: 'var(--primary-light)', color: 'var(--primary)', fontWeight: 700, cursor: 'pointer' }}
                      >
                        📄 {viewed ? 'Review Agreement' : 'View Agreement (Required)'}
                      </button>
                      <button
                        type="button"
                        onClick={() => void downloadSellerAgreementPdf(String(s.id), String(s.store_name))}
                        style={{ padding: '8px 12px', borderRadius: 8, border: '1px solid var(--border-color)', background: 'var(--bg-tertiary)', color: 'var(--text-primary)', fontWeight: 700, cursor: 'pointer' }}
                      >
                        ⬇ PDF
                      </button>
                      <button
                        type="button"
                        className="vk-btn-grad"
                        disabled={!viewed}
                        title={viewed ? 'Approve Seller' : 'View Legal KYC Agreement first'}
                        onClick={() => runAction(() => api(`/api/v1/admin/sellers/${String(s.id)}/approve`, { method: 'POST' }), `Approved ${String(s.store_name)} & sent WhatsApp notice!`)}
                      >
                        {viewed ? 'Approve Seller' : '🔒 Approve'}
                      </button>
                      <button
                        type="button"
                        className="vk-btn-solar"
                        disabled={!viewed}
                        title={viewed ? 'Reject Seller' : 'View Legal KYC Agreement first'}
                        onClick={() => {
                          const reason = window.prompt('Rejection reason for seller & WhatsApp notification:', 'KYC verification failed') ?? '';
                          if (!reason.trim()) return;
                          void runAction(
                            () =>
                              api(`/api/v1/admin/sellers/${String(s.id)}/reject`, {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ status: 'Rejected', reason: reason.trim() }),
                              }),
                            'Seller rejected & notified on WhatsApp.'
                          );
                        }}
                      >
                        {viewed ? 'Reject' : '🔒 Reject'}
                      </button>
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>

        <div style={panelStyle}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10, marginBottom: 12 }}>
            <h3 style={{ margin: 0 }}>All Seller Stores ({summary.stores.length})</h3>
            <button
              type="button"
              className="vk-btn-grad"
              onClick={() =>
                runAction(
                  () => api('/api/v1/admin/sellers/weekly-sales-whatsapp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }),
                  'Weekly Sales summaries queued/sent on WhatsApp to all approved sellers!'
                )
              }
            >
              📊 Send Weekly Sales to All Sellers (WhatsApp)
            </button>
          </div>
          {summary.stores.map((s) => (
            <div key={String(s.id)} style={{ borderBottom: '1px solid var(--border-color)', padding: '10px 0', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <img
                  src={resolveStoreLogoUrl(s.logo_key, resolveApiUrl)}
                  onError={(e) => {
                    e.currentTarget.src = '/vkshop-logo.jpg';
                  }}
                  alt={String(s.store_name)}
                  style={{ width: 40, height: 40, borderRadius: 10, objectFit: 'cover', border: '1px solid var(--border-color)' }}
                />
                <div>
                  <strong>{String(s.store_name)}</strong> — <StatusBadge status={String(s.status)} />
                  <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                    Sales: {formatINR(Number(s.total_sales_paise ?? 0))} • Rate: {String(s.commission_percentage)}% • Commission Due: {formatINR(Number(s.commissionDuePaise ?? 0))}
                    {s.agreement_viewed_at ? ` • Agreement Logged` : ''}
                  </div>
                </div>
              </div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  onClick={() => void openSellerAgreement(String(s.id), String(s.store_name))}
                >
                  📄 View Agreement
                </button>
                <button
                  type="button"
                  onClick={() => void downloadSellerAgreementPdf(String(s.id), String(s.store_name))}
                >
                  ⬇ Agreement PDF
                </button>
                {s.status === 'Approved' && (
                  <button
                    type="button"
                    onClick={() =>
                      runAction(
                        () => api('/api/v1/admin/sellers/weekly-sales-whatsapp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ storeId: String(s.id) }) }),
                        `Weekly Sales sent to ${String(s.store_name)} on WhatsApp!`
                      )
                    }
                  >
                    📱 Weekly Sales WA
                  </button>
                )}
                <button
                  type="button"
                  onClick={() =>
                    runAction(
                      () =>
                        api(`/api/v1/admin/sellers/${String(s.id)}/reject`, {
                          method: 'POST',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ status: s.status === 'Suspended' ? 'Approved' : 'Suspended', reason: 'Admin action' }),
                        }),
                      'Seller status updated & sent on WhatsApp.'
                    )
                  }
                >
                  {s.status === 'Suspended' ? 'Restore' : 'Suspend'}
                </button>
                {s.status !== 'Approved' && (
                  <button
                    type="button"
                    onClick={() => runAction(() => api(`/api/v1/admin/sellers/${String(s.id)}/approve`, { method: 'POST' }), 'Seller Approved!')}
                  >
                    Approve
                  </button>
                )}
                {String(s.id) !== 'store-vkshop-official' && (
                  <button
                    type="button"
                    style={{ background: '#dc2626', color: '#fff', border: 'none', borderRadius: 8, padding: '6px 10px', fontWeight: 700, cursor: 'pointer' }}
                    onClick={() => {
                      if (!window.confirm(`PERMANENTLY DELETE store "${String(s.store_name)}"? This wipes ALL store products, inventory, orders, and R2 media permanently from every DB & bucket.`)) {
                        return;
                      }
                      void runAction(
                        () => api(`/api/v1/admin/sellers/${String(s.id)}`, { method: 'DELETE' }),
                        `Store "${String(s.store_name)}" and all its products & R2 files deleted permanently!`
                      );
                    }}
                  >
                    🗑 Delete Store Permanently
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (tab === 'commissions') {
    return (
      <div>
        <div style={panelStyle}>
          <h3 style={{ marginTop: 0 }}>Global &amp; Per-Seller Commission Rate (Exact Carryover Lock-In)</h3>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void runAction(
                () =>
                  api('/api/v1/admin/commissions/global-rate', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ commissionPercentage: Number(globalCommRate) }),
                  }),
                `Global commission updated to ${globalCommRate}% (prior sales locked into carryover)!`
              );
            }}
            style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginBottom: 16 }}
          >
            <label style={{ fontWeight: 700 }}>Global Rate %:</label>
            <input type="number" step="0.5" min={0} max={80} value={globalCommRate} onChange={(e) => setGlobalCommRate(e.target.value)} style={{ width: 90, padding: 6 }} />
            <button type="submit" className="vk-btn-grad">Update Global Rate (Lock In Prior Sales)</button>
          </form>

          {summary.stores.map((s) => (
            <div key={String(s.id)} style={{ borderBottom: '1px solid var(--border-color)', padding: '10px 0', display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
              <div>
                <strong>{String(s.store_name)}</strong> • Sales: {formatINR(Number(s.total_sales_paise ?? 0))} • Rate: <strong>{String(s.commission_percentage)}%</strong> • Due: <strong style={{ color: 'var(--danger)' }}>{formatINR(Number(s.commissionDuePaise ?? 0))}</strong>
                <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>Carryover locked: {formatINR(Number(s.commission_carryover_paise ?? 0))} • Status: <StatusBadge status={String(s.commission_payment_status)} /></div>
              </div>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <input
                  type="number"
                  step="0.5"
                  placeholder="New %"
                  value={perStoreRate[String(s.id)] ?? ''}
                  onChange={(e) => setPerStoreRate((prev) => ({ ...prev, [String(s.id)]: e.target.value }))}
                  style={{ width: 80, padding: 6 }}
                />
                <button
                  type="button"
                  onClick={() =>
                    runAction(
                      () =>
                        api(`/api/v1/admin/sellers/${String(s.id)}/commission`, {
                          method: 'POST',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ commissionPercentage: Number(perStoreRate[String(s.id)] || s.commission_percentage) }),
                        }),
                      'Seller commission rate updated with carryover lock!'
                    )
                  }
                >
                  Set %
                </button>
                <button
                  type="button"
                  onClick={() => runAction(() => api(`/api/v1/admin/sellers/${String(s.id)}/request-commission`, { method: 'POST' }), 'Commission requested!')}
                >
                  Request Pay
                </button>
              </div>
            </div>
          ))}
        </div>

        <div style={panelStyle}>
          <h3 style={{ marginTop: 0 }}>Submitted Commission Payments ({summary.commissionPayments.length})</h3>
          {summary.commissionPayments.map((cp) => (
            <div key={String(cp.id)} style={{ borderBottom: '1px solid var(--border-color)', padding: '10px 0', display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
              <div>
                <strong>{String(cp.store_name)}</strong> — {formatINR(Number(cp.amount_paise))} • UTR: <code>{String(cp.transaction_id)}</code> • <StatusBadge status={String(cp.status)} />
              </div>
              {cp.status === 'In progress' && (
                <div style={{ display: 'flex', gap: 6 }}>
                  <button type="button" className="vk-btn-grad" onClick={() => runAction(() => api(`/api/v1/admin/commission-payments/${String(cp.id)}/approve`, { method: 'POST' }), 'Commission Payment Approved!')}>Approve</button>
                  <button
                    type="button"
                    className="vk-btn-solar"
                    onClick={() =>
                      runAction(
                        () =>
                          api(`/api/v1/admin/commission-payments/${String(cp.id)}/reject`, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ reason: 'Invalid UTR screenshot' }),
                          }),
                        'Commission payment rejected.'
                      )
                    }
                  >
                    Reject
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>

        <div style={panelStyle}>
          <h3 style={{ marginTop: 0 }}>Commission Reports ({summary.commissionReports.length})</h3>
          {summary.commissionReports.map((cr) => (
            <div key={String(cr.id)} style={{ borderBottom: '1px solid var(--border-color)', padding: '10px 0' }}>
              <strong>{String(cr.store_name)}</strong> <StatusBadge status={String(cr.status)} />: {String(cr.explanation)}
              {Boolean(cr.admin_reply) && <div style={{ color: 'var(--success)', fontSize: 13 }}>Admin Reply: {String(cr.admin_reply)}</div>}
              <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
                <input
                  placeholder="Write reply to seller..."
                  value={reportReply[String(cr.id)] ?? ''}
                  onChange={(e) => setReportReply((prev) => ({ ...prev, [String(cr.id)]: e.target.value }))}
                  style={{ flex: 1, padding: 6 }}
                />
                <button
                  type="button"
                  onClick={() =>
                    runAction(
                      () =>
                        api(`/api/v1/admin/commission-reports/${String(cr.id)}/reply`, {
                          method: 'POST',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ reply: reportReply[String(cr.id)] || 'Reviewed', status: 'Resolved' }),
                        }),
                      'Report resolved!'
                    )
                  }
                >
                  Reply &amp; Resolve
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (tab === 'whatsapp') {
    const filteredMsgs = waEventFilter === 'ALL'
      ? whatsappMsgs
      : whatsappMsgs.filter((m) => String(m.event_type || 'ORDER_PLACED') === waEventFilter);
    const eventTypes = ['ALL', ...Array.from(new Set(whatsappMsgs.map((m) => String(m.event_type || 'ORDER_PLACED'))))];
    const pwdRequests = summary.passwordResetRequests ?? [];
    return (
      <div>
        <div style={panelStyle}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 10 }}>
            <div>
              <h3 style={{ margin: 0 }}>🔑 Forgot Password Requests — Send One-Time WhatsApp Password ({pwdRequests.filter((r) => r.status === 'PENDING').length} Pending)</h3>
              <small style={{ color: 'var(--text-muted)' }}>
                Works for Customer, Seller, Verifier, Sub-Admin &amp; Admin. Temp password works for ONE login only, then forces an immediate new password.
              </small>
            </div>
          </div>

          {issuedTempBox && (
            <div style={{ padding: 14, borderRadius: 12, background: '#ecfdf5', border: '1px solid #86efac', color: '#065f46', marginBottom: 14 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
                <div>
                  <strong>One-Time Password Issued for {issuedTempBox.name} ({issuedTempBox.role}):</strong>{' '}
                  <code style={{ fontSize: 15, padding: '3px 8px', borderRadius: 6, background: '#ffffff', color: '#0f172a', fontWeight: 800 }}>
                    {issuedTempBox.tempPassword}
                  </code>
                  <div style={{ fontSize: 12.5, marginTop: 4 }}>
                    WhatsApp ({issuedTempBox.phone}): {issuedTempBox.whatsappStatus === 'SENT' ? 'Auto-sent via Cloud API' : 'Ready to open WhatsApp chat'}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <a
                    href={issuedTempBox.deepLink}
                    target="_blank"
                    rel="noreferrer"
                    className="vk-btn-grad"
                    style={{ textDecoration: 'none', padding: '8px 12px', borderRadius: 8, fontWeight: 700 }}
                  >
                    📲 Open WhatsApp Chat ↗
                  </a>
                  <button type="button" onClick={() => setIssuedTempBox(null)} style={{ padding: '6px 10px', borderRadius: 8 }}>
                    Dismiss
                  </button>
                </div>
              </div>
            </div>
          )}

          {pwdRequests.length === 0 ? (
            <p style={{ color: 'var(--text-muted)', marginBottom: 0 }}>No password reset requests yet.</p>
          ) : (
            pwdRequests.map((req) => {
              const rid = String(req.id);
              const phoneVal = resetPhoneInputs[rid] ?? String(req.phone || '');
              return (
                <div key={rid} style={{ borderBottom: '1px solid var(--border-color)', padding: '10px 0', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
                  <div>
                    <StatusBadge status={String(req.user_role || 'customer').toUpperCase()} />{' '}
                    <strong>{String(req.user_name)}</strong> ({String(req.email)}{req.username ? ` / @${String(req.username)}` : ''}) — <StatusBadge status={String(req.status)} />
                    <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 3 }}>
                      Requested: {formatIST(String(req.created_at))}
                      {req.issued_by_admin_name ? ` • Issued by ${String(req.issued_by_admin_name)}` : ''}
                      {req.completed_at ? ` • Password changed ${formatIST(String(req.completed_at))}` : ''}
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                    <input
                      type="tel"
                      placeholder="WhatsApp phone *"
                      value={phoneVal}
                      onChange={(e) => setResetPhoneInputs((prev) => ({ ...prev, [rid]: e.target.value }))}
                      style={{ width: 155, padding: '6px 9px', borderRadius: 8 }}
                    />
                    {req.status !== 'COMPLETED' && req.status !== 'CANCELLED' && (
                      <>
                        <button
                          type="button"
                          className="vk-btn-grad"
                          disabled={busyAction}
                          onClick={() =>
                            void runAction(async () => {
                              const res = await api<{
                                reqId: string;
                                tempPassword: string;
                                deepLink: string;
                                phone: string;
                                whatsappStatus: string;
                              }>(`/api/v1/admin/password-resets/${encodeURIComponent(rid)}/send-temp-password`, {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ customPhone: phoneVal }),
                              });
                              setIssuedTempBox({
                                reqId: rid,
                                name: String(req.user_name),
                                role: String(req.user_role),
                                phone: res.phone,
                                tempPassword: res.tempPassword,
                                deepLink: res.deepLink,
                                whatsappStatus: res.whatsappStatus,
                              });
                              if (res.whatsappStatus !== 'SENT' && res.deepLink) {
                                window.open(res.deepLink, '_blank', 'noopener,noreferrer');
                              }
                            }, `One-time temporary password generated & ready for ${String(req.user_name)}!`)
                          }
                        >
                          🔑 Send Temp Password (WA)
                        </button>
                        <button
                          type="button"
                          disabled={busyAction}
                          onClick={() =>
                            void runAction(
                              () => api(`/api/v1/admin/password-resets/${encodeURIComponent(rid)}/cancel`, { method: 'POST' }),
                              'Password reset request cancelled.'
                            )
                          }
                        >
                          Cancel
                        </button>
                      </>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>

        <div style={panelStyle}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14, flexWrap: 'wrap', gap: 8 }}>
          <div>
            <h3 style={{ margin: 0 }}>Live All-Activity WhatsApp Dispatch Queue</h3>
            <small style={{ color: 'var(--text-muted)' }}>Every customer &amp; order activity (Added to Cart, Ordered, Payment, Shipped, Delivered, Rejected, Returned) streams live here.</small>
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
            {['ALL', 'PENDING', 'SENDING', 'SENT', 'CANCELLED'].map((st) => (
              <button
                key={st}
                type="button"
                onClick={() => onWhatsappFilterChange(st)}
                style={{
                  padding: '6px 12px',
                  borderRadius: 8,
                  border: '1px solid var(--border-color)',
                  background: whatsappFilter === st ? 'var(--primary)' : 'var(--bg-tertiary)',
                  color: whatsappFilter === st ? '#fff' : 'var(--text-primary)',
                  fontWeight: 700,
                  cursor: 'pointer',
                }}
              >
                {st}
              </button>
            ))}
            <select
              value={waEventFilter}
              onChange={(e) => setWaEventFilter(e.target.value)}
              style={{ padding: '6px 10px', borderRadius: 8, border: '1px solid var(--border-color)', background: 'var(--bg-tertiary)', color: 'var(--text-primary)', fontWeight: 600 }}
            >
              {eventTypes.map((ev) => <option key={ev} value={ev}>Event: {ev}</option>)}
            </select>
            <button type="button" onClick={() => setWaTogglesOpen((v) => !v)} style={{ padding: '6px 10px', borderRadius: 8 }}>
              ⚙️ Activity Toggles
            </button>
          </div>
        </div>

        {waTogglesOpen && (
          <div style={{ padding: 12, borderRadius: 10, background: 'var(--bg-tertiary)', border: '1px solid var(--border-color)', marginBottom: 14 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
              <strong>Enable All Live WhatsApp Activity States</strong>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  type="button"
                  className="vk-btn-grad"
                  onClick={() =>
                    runAction(
                      () =>
                        api('/api/v1/admin/whatsapp/config', {
                          method: 'PUT',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({
                            enabled: true,
                            autoCloudDispatch: true,
                            events: {
                              ADDED_TO_CART: true,
                              UPDATED_CART: true,
                              REMOVED_FROM_CART: true,
                              ORDER_PLACED: true,
                              PAYMENT_SUBMITTED: true,
                              PAYMENT_APPROVED: true,
                              PAYMENT_REJECTED: true,
                              SELLER_ACCEPTED: true,
                              SELLER_DECLINED: true,
                              CONFIRMED: true,
                              PACKED: true,
                              SHIPPED: true,
                              OUT_FOR_DELIVERY: true,
                              DELIVERED: true,
                              CANCELLED: true,
                              RETURN_REQUESTED: true,
                              RETURN_APPROVED: true,
                              RETURN_REJECTED: true,
                              REFUNDED: true,
                              SELLER_APPROVED: true,
                              SELLER_REJECTED: true,
                              SELLER_SUSPENDED: true,
                              COMPLAINT_RAISED: true,
                              COMPLAINT_WARNING_ADMIN: true,
                              COMPLAINT_SELLER_REPLY: true,
                              NEW_PRODUCT_ADDED: true,
                              WEEKLY_SELLER_SALES: true,
                              WALLET_TOPUP_SUBMITTED: true,
                              WALLET_TOPUP_APPROVED: true,
                              WALLET_TOPUP_REJECTED: true,
                              REWARD_POINTS_ADJUSTED: true,
                              PASSWORD_RESET_TEMP: true,
                            },
                          }),
                        }),
                      'All 31 WhatsApp live activity triggers enabled!'
                    )
                  }
                >
                  Enable Every Single Activity Live
                </button>
              </div>
            </div>
          </div>
        )}

        {filteredMsgs.length === 0 ? (
          <p style={{ color: 'var(--text-muted)' }}>No {whatsappFilter} WhatsApp notifications in queue.</p>
        ) : (
          filteredMsgs.map((m) => (
            <div key={String(m.id)} style={{ borderBottom: '1px solid var(--border-color)', padding: '12px 0' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                <div>
                  <span style={{ padding: '2px 8px', borderRadius: 999, background: '#e0f2fe', color: '#0369a1', fontSize: 11, fontWeight: 800, marginRight: 6 }}>
                    {String(m.event_type || 'ORDER_PLACED')}
                  </span>
                  <strong>{String(m.order_number)}</strong> — {String(m.customer_name)} ({m.formatted_phone && m.formatted_phone !== 'NO_PHONE' ? `+${String(m.formatted_phone)}` : 'No Phone'}) • <StatusBadge status={String(m.status)} /> (v{String(m.version)})
                  <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: 4 }}>{String(m.message_text)}</div>
                  <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 2 }}>{formatIST(String(m.created_at))}</div>
                </div>
                <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  {m.status === 'PENDING' && Boolean(m.deep_link) && (
                    <button
                      type="button"
                      className="vk-btn-grad"
                      onClick={() =>
                        runAction(async () => {
                          await api(`/api/v1/admin/whatsapp/claim/${String(m.id)}`, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ version: m.version }),
                          });
                          window.open(String(m.deep_link), '_blank', 'noopener,noreferrer');
                        }, 'Message claimed & WhatsApp opened!')
                      }
                    >
                      Claim &amp; Open WhatsApp ↗
                    </button>
                  )}
                  {m.status === 'SENDING' && (
                    <>
                      <a href={String(m.deep_link)} target="_blank" rel="noreferrer" style={{ color: 'var(--primary)', fontWeight: 700 }}>Re-open WA</a>
                      <button
                        type="button"
                        className="vk-btn-grad"
                        onClick={() =>
                          runAction(
                            () =>
                              api(`/api/v1/admin/whatsapp/confirm/${String(m.id)}`, {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ isSent: true }),
                              }),
                            'Marked SENT!'
                          )
                        }
                      >
                        Confirm Sent
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          runAction(
                            () =>
                              api(`/api/v1/admin/whatsapp/confirm/${String(m.id)}`, {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ isSent: false }),
                              }),
                            'Released to PENDING'
                          )
                        }
                      >
                        Release
                      </button>
                    </>
                  )}
                </div>
              </div>
            </div>
          ))
        )}
      </div>
      </div>
    );
  }

  if (tab === 'banners') {
    return (
      <div>
        <div style={panelStyle}>
          <h3 style={{ marginTop: 0 }}>Hero Slider Banners (Auto-Synced to R2 Catalog JSON)</h3>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const fd = new FormData(e.currentTarget);
              void runAction(
                () =>
                  api('/api/v1/admin/banners', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      title: fd.get('title'),
                      subtitle: fd.get('subtitle'),
                      badgeText: fd.get('badgeText'),
                    }),
                  }),
                'Hero banner added!'
              );
              e.currentTarget.reset();
            }}
            style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 14 }}
          >
            <input name="badgeText" placeholder="Badge (e.g. Mega Sale)" defaultValue="Limited Offer" required />
            <input name="title" placeholder="Headline" required />
            <input name="subtitle" placeholder="Subtitle" required style={{ flex: 1 }} />
            <button type="submit" className="vk-btn-grad">Add Banner</button>
          </form>
          {summary.banners.map((b) => (
            <div key={String(b.id)} style={{ padding: '8px 0', borderBottom: '1px solid var(--border-color)', display: 'flex', justifyContent: 'space-between' }}>
              <span><strong>[{String(b.badge_text)}] {String(b.title)}</strong> — {String(b.subtitle)}</span>
              <button type="button" onClick={() => runAction(() => api(`/api/v1/admin/banners/${String(b.id)}`, { method: 'DELETE' }), 'Banner deleted')}>Delete</button>
            </div>
          ))}
        </div>

        <div style={panelStyle}>
          <h3 style={{ marginTop: 0 }}>Brands ({summary.brands.length})</h3>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const fd = new FormData(e.currentTarget);
              void runAction(
                () =>
                  api('/api/v1/admin/brands', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ name: fd.get('name'), categoryId: fd.get('categoryId') }),
                  }),
                'Brand added!'
              );
              e.currentTarget.reset();
            }}
            style={{ display: 'flex', gap: 8, marginBottom: 12, flexWrap: 'wrap' }}
          >
            <input name="name" placeholder="Brand Name" required />
            <select name="categoryId">
              {categories.map((c) => <option key={String(c.id)} value={String(c.id)}>{String(c.name_en)}</option>)}
            </select>
            <button type="submit" className="vk-btn-grad">Add Brand</button>
          </form>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {summary.brands.map((b) => (
              <span key={String(b.id)} style={{ padding: '5px 10px', borderRadius: 999, background: 'var(--bg-tertiary)', fontSize: 13 }}>
                {String(b.name)}{' '}
                <button type="button" style={{ border: 'none', background: 'none', color: 'var(--danger)', cursor: 'pointer' }} onClick={() => runAction(() => api(`/api/v1/admin/brands/${String(b.id)}`, { method: 'DELETE' }), 'Brand deleted')}>×</button>
              </span>
            ))}
          </div>
        </div>

        <div style={panelStyle}>
          <h3 style={{ marginTop: 0 }}>Seller Notices Board &amp; Feedbacks</h3>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const fd = new FormData(e.currentTarget);
              void runAction(
                () =>
                  api('/api/v1/admin/notices', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ title: fd.get('title'), message: fd.get('message') }),
                  }),
                'Notice broadcast to all Sellers!'
              );
              e.currentTarget.reset();
            }}
            style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}
          >
            <input name="title" placeholder="Notice Title" required />
            <input name="message" placeholder="Notice message for sellers..." required style={{ flex: 1 }} />
            <button type="submit" className="vk-btn-grad">Post Notice</button>
          </form>
          {summary.feedbacks.map((f) => (
            <div key={String(f.id)} style={{ padding: '8px 0', borderBottom: '1px solid var(--border-color)', display: 'flex', justifyContent: 'space-between' }}>
              <div><strong>{String(f.store_name)} — {String(f.subject)}:</strong> {String(f.message)}</div>
              {!f.is_read && <button type="button" onClick={() => runAction(() => api(`/api/v1/admin/feedbacks/${String(f.id)}/read`, { method: 'POST' }), 'Marked read')}>Mark Read</button>}
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (tab === 'returns') {
    return (
      <div>
        <div style={panelStyle}>
          <h3 style={{ marginTop: 0 }}>Return Requests ({summary.returns.length})</h3>
          {summary.returns.map((r) => (
            <div key={String(r.id)} style={{ borderBottom: '1px solid var(--border-color)', padding: '10px 0', display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
              <div>
                <strong>#{String(r.order_number)}</strong> ({String(r.customer_name)}) — {String(r.reason)} <StatusBadge status={String(r.status)} />
              </div>
              {r.status === 'Pending' && (
                <div style={{ display: 'flex', gap: 8 }}>
                  <button type="button" className="vk-btn-grad" onClick={() => runAction(() => api(`/api/v1/admin/returns/${String(r.id)}/approve`, { method: 'POST' }), 'Return approved & refunded to customer Wallet!')}>Approve &amp; Wallet Refund</button>
                  <button type="button" className="vk-btn-solar" onClick={() => runAction(() => api(`/api/v1/admin/returns/${String(r.id)}/reject`, { method: 'POST' }), 'Return rejected.')}>Reject</button>
                </div>
              )}
            </div>
          ))}
        </div>

        <div style={panelStyle}>
          <h3 style={{ marginTop: 0 }}>Customer Order Complaints &amp; Seller Warnings ({summary.complaints.length})</h3>
          {summary.complaints.map((c) => {
            const cid = String(c.id);
            return (
              <div key={cid} style={{ borderBottom: '1px solid var(--border-color)', padding: '12px 0' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
                  <strong>{String(c.subject)}</strong>
                  <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                    {c.order_number ? <span style={{ fontSize: 12, color: 'var(--primary)', fontWeight: 700 }}>Order: {String(c.order_number)}</span> : null}
                    <StatusBadge status={String(c.status)} />
                  </div>
                </div>
                <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                  Customer: {String(c.customer_name)} {c.seller_id ? `• Seller ID: ${String(c.seller_id)}` : ''}
                </div>
                <div style={{ fontSize: 13.5, marginTop: 6 }}>{String(c.description)}</div>
                {Boolean(c.warning_message) && (
                  <div style={{ marginTop: 6, padding: '8px 10px', borderRadius: 8, background: 'rgba(245, 158, 11, 0.12)', fontSize: 12.5 }}>
                    <strong>Admin Warning Sent:</strong> {String(c.warning_message)}
                    {c.admin_details ? <div style={{ marginTop: 3 }}>Details: {String(c.admin_details)}</div> : null}
                  </div>
                )}
                {Boolean(c.seller_reply) && (
                  <div style={{ marginTop: 6, padding: '8px 10px', borderRadius: 8, background: 'rgba(16, 185, 129, 0.12)', fontSize: 12.5 }}>
                    <strong>Seller Reply:</strong> {String(c.seller_reply)} {c.seller_replied_at ? `(${formatIST(String(c.seller_replied_at))})` : ''}
                  </div>
                )}
                <div style={{ display: 'grid', gap: 6, marginTop: 8 }}>
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <input
                      placeholder="Warning / Action message to Seller..."
                      value={warnText[cid] ?? ''}
                      onChange={(e) => setWarnText((prev) => ({ ...prev, [cid]: e.target.value }))}
                      style={{ flex: '1 1 240px', padding: 7 }}
                    />
                    <select
                      value={warnStatusChoice[cid] || 'Investigating'}
                      onChange={(e) => setWarnStatusChoice((prev) => ({ ...prev, [cid]: e.target.value as 'Investigating' | 'Resolved' }))}
                      style={{ padding: 7 }}
                    >
                      <option value="Investigating">Await Seller Reply (Investigating)</option>
                      <option value="Resolved">Mark Resolved</option>
                    </select>
                  </div>
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <input
                      placeholder="Detailed Admin Notes / Policy Reference / Deadline for Seller..."
                      value={warnDetailsText[cid] ?? ''}
                      onChange={(e) => setWarnDetailsText((prev) => ({ ...prev, [cid]: e.target.value }))}
                      style={{ flex: '1 1 280px', padding: 7 }}
                    />
                    <button
                      type="button"
                      className="vk-btn-solar"
                      onClick={() =>
                        runAction(
                          () =>
                            api(`/api/v1/admin/complaints/${cid}/warn`, {
                              method: 'POST',
                              headers: { 'Content-Type': 'application/json' },
                              body: JSON.stringify({
                                warningMessage: warnText[cid] || 'Compliance warning issued — please investigate and reply.',
                                adminDetails: warnDetailsText[cid] || undefined,
                                status: warnStatusChoice[cid] || 'Investigating',
                              }),
                            }),
                          'Admin warning & details sent to Seller & Customer!'
                        )
                      }
                    >
                      Send Warning &amp; Details to Seller
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  if (tab === 'sub_admins') {
    const feats = summary.platformFeatures || {};
    return (
      <div>
        <div style={panelStyle}>
          <h3 style={{ marginTop: 0 }}>Create Sub-Admin with Granular Permissions</h3>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const fd = new FormData(e.currentTarget);
              const perms = String(fd.get('permissions') || 'catalog:*,sellers:*,whatsapp:*')
                .split(',')
                .map((x) => x.trim())
                .filter(Boolean);
              void runAction(
                () =>
                  api('/api/v1/admin/sub-admins', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      name: fd.get('name'),
                      username: fd.get('username'),
                      email: fd.get('email'),
                      password: fd.get('password'),
                      permissions: perms,
                    }),
                  }),
                'Sub-Admin created!'
              );
              e.currentTarget.reset();
            }}
            style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 14 }}
          >
            <input name="name" placeholder="Name" required />
            <input name="username" placeholder="Username" required />
            <input name="email" type="email" placeholder="Email" required />
            <input name="password" type="password" minLength={8} placeholder="Password (min 8)" required />
            <input name="permissions" defaultValue="catalog:*,sellers:*,whatsapp:*,banners:*,orders:*" style={{ minWidth: 260 }} />
            <button type="submit" className="vk-btn-grad">Create Sub-Admin</button>
          </form>

          {summary.staffUsers.map((u) => (
            <div key={String(u.id)} style={{ padding: '8px 0', borderBottom: '1px solid var(--border-color)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div>
                <strong>{String(u.name)}</strong> ({String(u.email)}) — <StatusBadge status={String(u.staff_type || u.role_code)} /> <StatusBadge status={u.is_active ? 'ACTIVE' : 'BLOCKED'} />
                <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>Permissions: {String(u.custom_permissions_json || 'role-default')}</div>
              </div>
              <button
                type="button"
                onClick={() => runAction(() => api(`/api/v1/admin/sub-admins/${String(u.id)}/toggle`, { method: 'POST' }), 'Sub-Admin active state toggled.')}
              >
                {u.is_active ? 'Block' : 'Unblock'}
              </button>
            </div>
          ))}
        </div>

        <div style={panelStyle}>
          <h3 style={{ marginTop: 0 }}>🎁 Customer Rewards &amp; Loyalty Points Control</h3>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const fd = new FormData(e.currentTarget);
              void runAction(
                () =>
                  api('/api/v1/admin/rewards/settings', {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      enableRewards: fd.get('enableRewards') === 'on',
                      pointsPer100Inr: Number(fd.get('pointsPer100Inr') ?? 10),
                      pointValuePaise: Number(fd.get('pointValuePaise') ?? 100),
                      maxRedeemPercent: Number(fd.get('maxRedeemPercent') ?? 100),
                      minOrderForRewardsPaise: Number(fd.get('minOrderForRewardsInr') ?? 0) * 100,
                    }),
                  }),
                'Reward & Points rules saved live!'
              );
            }}
            style={{ display: 'flex', gap: 14, flexWrap: 'wrap', alignItems: 'center', marginBottom: 16 }}
          >
            <label><input type="checkbox" name="enableRewards" defaultChecked={summary.rewardSettings?.enableRewards !== false} /> Enable Reward Points</label>
            <label>Earn Pts / ₹100: <input type="number" min={0} max={1000} name="pointsPer100Inr" defaultValue={Number(summary.rewardSettings?.pointsPer100Inr ?? 10)} style={{ width: 70 }} /></label>
            <label>1 Pt Value (paise): <input type="number" min={1} max={10000} name="pointValuePaise" defaultValue={Number(summary.rewardSettings?.pointValuePaise ?? 100)} style={{ width: 80 }} /></label>
            <label>Max Redeem %: <input type="number" min={0} max={100} name="maxRedeemPercent" defaultValue={Number(summary.rewardSettings?.maxRedeemPercent ?? 100)} style={{ width: 70 }} /></label>
            <label>Min Order ₹: <input type="number" min={0} name="minOrderForRewardsInr" defaultValue={Math.round(Number(summary.rewardSettings?.minOrderForRewardsPaise ?? 0) / 100)} style={{ width: 80 }} /></label>
            <button type="submit" className="vk-btn-grad">Save Reward Rules</button>
          </form>

          <div style={{ borderTop: '1px solid var(--border-color)', paddingTop: 12 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10, flexWrap: 'wrap', gap: 8 }}>
              <strong>Grant / Adjust Points to a Customer</strong>
              <button type="button" onClick={() => void loadCustomersForRewards()}>
                🔄 {customerRewardsList ? 'Refresh Customer Balances' : 'Load Customer Balances'}
              </button>
            </div>
            {customerRewardsList && (
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                <select value={grantCustId} onChange={(e) => setGrantCustId(e.target.value)} style={{ padding: 7, minWidth: 240 }}>
                  {customerRewardsList.map((cu) => (
                    <option key={String(cu.id)} value={String(cu.id)}>
                      {String(cu.full_name)} ({String(cu.email)}) — {String(cu.rewardPoints)} pts | Wallet {formatINR(Number(cu.walletBalancePaise || 0))}
                    </option>
                  ))}
                </select>
                <select value={grantTxType} onChange={(e) => setGrantTxType(e.target.value as 'credit' | 'debit')} style={{ padding: 7 }}>
                  <option value="credit">+ Award Points</option>
                  <option value="debit">- Deduct Points</option>
                </select>
                <input type="number" min={1} value={grantPoints} onChange={(e) => setGrantPoints(e.target.value)} placeholder="Points" style={{ width: 90, padding: 7 }} />
                <input value={grantDesc} onChange={(e) => setGrantDesc(e.target.value)} placeholder="Reason / Campaign" style={{ flex: '1 1 200px', padding: 7 }} />
                <button
                  type="button"
                  className="vk-btn-grad"
                  disabled={!grantCustId}
                  onClick={() =>
                    runAction(async () => {
                      await api(`/api/v1/admin/customers/${encodeURIComponent(grantCustId)}/rewards`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ points: Number(grantPoints), txType: grantTxType, description: grantDesc }),
                      });
                      await loadCustomersForRewards();
                    }, 'Customer reward points updated & sent on WhatsApp!')
                  }
                >
                  Apply Points
                </button>
              </div>
            )}
          </div>
        </div>

        <div style={panelStyle}>
          <h3 style={{ marginTop: 0 }}>Platform Feature Flags &amp; Notifications ({notifications.length})</h3>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const fd = new FormData(e.currentTarget);
              void runAction(
                () =>
                  api('/api/v1/admin/platform-features', {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      enableOutForDelivery: fd.get('enableOutForDelivery') === 'on',
                      enableDelivered: fd.get('enableDelivered') === 'on',
                      enableReturns: fd.get('enableReturns') === 'on',
                      enableUpi: fd.get('enableUpi') === 'on',
                      enableCod: fd.get('enableCod') === 'on',
                      taxGstPercentage: Number(fd.get('taxGstPercentage') || 18),
                    }),
                  }),
                'Platform feature flags saved!'
              );
            }}
            style={{ display: 'flex', gap: 16, flexWrap: 'wrap', alignItems: 'center' }}
          >
            <label><input type="checkbox" name="enableOutForDelivery" defaultChecked={feats.enableOutForDelivery !== false} /> Enable Out For Delivery</label>
            <label><input type="checkbox" name="enableDelivered" defaultChecked={feats.enableDelivered !== false} /> Enable Delivered</label>
            <label><input type="checkbox" name="enableReturns" defaultChecked={feats.enableReturns !== false} /> Enable Returns</label>
            <label><input type="checkbox" name="enableUpi" defaultChecked={feats.enableUpi !== false} /> Enable UPI</label>
            <label><input type="checkbox" name="enableCod" defaultChecked={feats.enableCod !== false} /> Enable COD</label>
            <label>GST %: <input type="number" name="taxGstPercentage" defaultValue={Number(feats.taxGstPercentage ?? 18)} style={{ width: 65 }} /></label>
            <button type="submit" className="vk-btn-grad">Save Settings</button>
          </form>

          <div style={{ marginTop: 16 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 8 }}>
              <strong>Recent Admin Notifications ({summary.unreadNotifications} unread)</strong>
              <button type="button" onClick={() => runAction(() => api('/api/v1/admin/notifications/read-all', { method: 'POST' }), 'Notifications marked read')}>Mark All Read</button>
            </div>
            {notifications.slice(0, 8).map((n) => (
              <div key={String(n.id)} style={{ fontSize: 12.5, padding: '5px 0', borderBottom: '1px solid var(--border-color)' }}>
                <strong>{String(n.title)}:</strong> {String(n.message)} ({formatIST(String(n.created_at))})
              </div>
            ))}
          </div>
        </div>
      </div>
    );
  }

  return null;
}
