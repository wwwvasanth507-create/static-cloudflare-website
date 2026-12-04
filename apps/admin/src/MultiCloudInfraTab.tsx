import React, { useEffect, useState } from 'react';
import { STRICT_R2_BUCKET_CAP_MB } from '@vkshop/shared';
import { StatusBadge } from '@vkshop/ui';

export interface EdgeFirewallPolicyView {
  enabled: boolean;
  blockExploitPaths: boolean;
  blockScannerAgents: boolean;
  blockEmptyUserAgent: boolean;
  blockInvalidMethods: boolean;
  perIpRpmLimit: number;
  authRpmLimit: number;
  maxJsonBodyBytes: number;
  autoBanStrikes: number;
  autoBanMinutes: number;
  blockedIps: string[];
  blockedCountries: string[];
  blockedPaths: string[];
  blockedUaPatterns: string[];
  allowlistIps: string[];
  updatedAt?: string;
}

export interface FirewallNodeStat {
  serviceName: string;
  role: string;
  blockedToday: number;
  byReason: Record<string, number>;
  activeBans: Array<{ ip: string; reason: string; path: string; expiresAt: string }>;
  recentEvents: Array<{ timestamp: string; ip: string; country: string; method: string; path: string; userAgent: string; reason: string; status: number }>;
}

export interface InfraOverview {
  accounts: Array<Record<string, unknown>>;
  buckets: Array<Record<string, unknown>>;
  d1Shards: Array<Record<string, unknown>>;
  workers: Array<Record<string, unknown>>;
  clusterConfig?: {
    primaryDomain?: string;
    autoFailoverEnabled?: boolean;
    autoSwitchThresholdPct?: number;
    loadBalanceStrategy?: 'least_used' | 'priority';
    autoReplicateOnWrite?: boolean;
  };
  edgeFirewallPolicy?: EdgeFirewallPolicyView;
  localFirewallStats?: FirewallNodeStat;
  recentSyncLogs?: Array<Record<string, unknown>>;
  pooledTotals: {
    totalAccounts: number;
    totalBuckets: number;
    totalR2CapacityBytes: number;
    totalR2UsedBytes: number;
    totalD1Databases: number;
    totalD1ReadCapacityDaily: number;
    totalD1WriteCapacityDaily: number;
    totalWorkers: number;
    pooledWorkersDailyRequestsCap?: number;
    pooledWorkersRequestsToday?: number;
    pooledWorkersObsCap?: number;
    pooledWorkersObsToday?: number;
  };
}

const cardStyle: React.CSSProperties = {
  background: 'var(--bg-secondary)',
  border: '1px solid var(--border-color)',
  borderRadius: 16,
  padding: 18,
  marginBottom: 16,
  boxShadow: '0 6px 20px rgba(15, 23, 42, 0.05)',
};

export function MultiCloudInfraTab({
  infra,
  initialFirewall,
  actionBusy,
  runAdminTask,
  api,
  onRefresh,
  setNotice,
}: {
  infra: InfraOverview | null;
  initialFirewall?: { nodeStats: FirewallNodeStat[]; totalBlockedTodayCluster: number } | null;
  actionBusy: string | null;
  runAdminTask: (label: string, fn: () => Promise<void>) => Promise<void>;
  api: <T>(url: string, opts?: RequestInit) => Promise<T>;
  onRefresh: () => Promise<void>;
  setNotice: (msg: string) => void;
}) {
  const [capMbEdit, setCapMbEdit] = useState<Record<string, string>>({});
  const [fwNodeStats, setFwNodeStats] = useState<FirewallNodeStat[]>(() => initialFirewall?.nodeStats ?? []);
  const [fwTotalClusterBlocked, setFwTotalClusterBlocked] = useState<number | null>(
    () => initialFirewall?.totalBlockedTodayCluster ?? null
  );

  useEffect(() => {
    if (initialFirewall) {
      setFwNodeStats(initialFirewall.nodeStats ?? []);
      setFwTotalClusterBlocked(initialFirewall.totalBlockedTodayCluster ?? 0);
      return;
    }
    if (!infra) return;
    let active = true;
    void api<{ nodeStats: FirewallNodeStat[]; totalBlockedTodayCluster: number }>('/api/v1/admin/infra/firewall')
      .then((res) => {
        if (!active) return;
        setFwNodeStats(res.nodeStats ?? []);
        setFwTotalClusterBlocked(res.totalBlockedTodayCluster ?? 0);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [infra?.accounts?.length, infra?.workers?.length, initialFirewall]);

  if (!infra) return null;

  const { accounts, buckets, d1Shards, workers, pooledTotals, clusterConfig, recentSyncLogs, edgeFirewallPolicy, localFirewallStats } = infra;
  const displayedNodeStats = fwNodeStats.length > 0 ? fwNodeStats : localFirewallStats ? [localFirewallStats] : [];
  const totalBlockedToday = fwTotalClusterBlocked ?? localFirewallStats?.blockedToday ?? 0;

  return (
    <div>
      {/* Unified Multi-Account Pool KPIs */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 12, marginBottom: 18 }}>
        <div style={{ ...cardStyle, marginBottom: 0, background: 'linear-gradient(135deg, #1d4ed8, #0284c7)', color: '#fff', border: 'none' }}>
          <small style={{ opacity: 0.85 }}>Cloudflare Accounts</small>
          <h2 style={{ margin: '6px 0 2px', color: '#fff' }}>{pooledTotals.totalAccounts} Accounts</h2>
          <small style={{ opacity: 0.85 }}>Multi-account $0 pool</small>
        </div>
        <div style={{ ...cardStyle, marginBottom: 0, background: 'linear-gradient(135deg, #059669, #0d9488)', color: '#fff', border: 'none' }}>
          <small style={{ opacity: 0.85 }}>Pooled R2 Free Storage</small>
          <h2 style={{ margin: '6px 0 2px', color: '#fff' }}>
            {(pooledTotals.totalR2UsedBytes / 1073741824).toFixed(2)} / {(pooledTotals.totalR2CapacityBytes / 1073741824).toFixed(1)} GB
          </h2>
          <small style={{ opacity: 0.85 }}>{pooledTotals.totalBuckets} buckets (strictly 1/acct, ≤ 9.5 GB each)</small>
        </div>
        <div style={{ ...cardStyle, marginBottom: 0, background: 'linear-gradient(135deg, #7c3aed, #db2777)', color: '#fff', border: 'none' }}>
          <small style={{ opacity: 0.85 }}>Connected D1 SQL DBs</small>
          <h2 style={{ margin: '6px 0 2px', color: '#fff' }}>{pooledTotals.totalD1Databases} Databases</h2>
          <small style={{ opacity: 0.85 }}>
            {(pooledTotals.totalD1ReadCapacityDaily / 1_000_000).toFixed(1)}M reads • {(pooledTotals.totalD1WriteCapacityDaily / 1000).toFixed(0)}k writes/day
          </small>
        </div>
        <div style={{ ...cardStyle, marginBottom: 0, background: 'linear-gradient(135deg, #d97706, #ea580c)', color: '#fff', border: 'none' }}>
          <small style={{ opacity: 0.85 }}>Pooled Edge Workers ({pooledTotals.totalWorkers})</small>
          <h2 style={{ margin: '6px 0 2px', color: '#fff' }}>
            {(pooledTotals.pooledWorkersRequestsToday ?? 0).toLocaleString()} / {(pooledTotals.pooledWorkersDailyRequestsCap ?? 100000).toLocaleString()}
          </h2>
          <small style={{ opacity: 0.85 }}>
            Obs: {(pooledTotals.pooledWorkersObsToday ?? 0).toLocaleString()} / {(pooledTotals.pooledWorkersObsCap ?? 200000).toLocaleString()} • Single Domain Auto-Switch
          </small>
        </div>
      </div>

      {/* 1. Register N Cloudflare Accounts */}
      <div style={cardStyle}>
        <h3 style={{ marginTop: 0 }}>1. Connect Cloudflare Accounts ({accounts.length})</h3>
        <p style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: 0 }}>
          Connect unlimited Cloudflare Accounts. Each account contributes up to <strong>9.5 GB free R2 storage (strictly 1 bucket)</strong> + up to <strong>10 free D1 SQL databases</strong>.
        </p>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const formEl = e.currentTarget;
            const fd = new FormData(formEl);
            void runAdminTask('Connecting Cloudflare Account...', async () => {
              await api('/api/v1/admin/storage/accounts', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  accountName: fd.get('accountName'),
                  cloudflareAccountId: fd.get('cloudflareAccountId'),
                  credentialRef: fd.get('credentialRef'),
                  workerUrl: fd.get('workerUrl') || '',
                  priority: Number(fd.get('priority') || 100),
                }),
              });
              setNotice('Cloudflare account connected to unified registry!');
              formEl.reset();
              await onRefresh();
            });
          }}
          style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 14 }}
        >
          <input name="accountName" placeholder="Account Label (e.g. Account-2)" required />
          <input name="cloudflareAccountId" placeholder="32-char CF Account ID" required />
          <input name="credentialRef" placeholder="Credential Ref (e.g. acc_2)" required />
          <input name="workerUrl" placeholder="Optional Worker URL (https://...)" />
          <input name="priority" type="number" defaultValue="10" style={{ width: 85 }} />
          <button type="submit" className="vk-btn-grad" disabled={Boolean(actionBusy)}>Connect Account</button>
        </form>

        {accounts.map((a) => {
          const accBuckets = buckets.filter((b) => b.account_uuid === a.id).length;
          const accD1s = d1Shards.filter((d) => d.account_uuid === a.id).length;
          return (
            <div key={String(a.id)} style={{ padding: '10px 0', borderBottom: '1px solid var(--border-color)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
              <div>
                <strong>{String(a.account_name)}</strong> (<code>{String(a.cloudflare_account_id)}</code>) • Ref: <code>{String(a.credential_ref)}</code>
                <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                  R2 Buckets: {accBuckets} / 1 (9.5 GB max) • D1 Databases: {accD1s} / 10 free • Priority: {Number(a.priority)}
                </div>
              </div>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <StatusBadge status={String(a.health_status)} />
                {a.id !== 'acc-primary' && (
                  <button
                    type="button"
                    disabled={Boolean(actionBusy)}
                    onClick={() =>
                      void runAdminTask(`Verifying ${String(a.account_name)} via Cloudflare API...`, async () => {
                        const res = await api<{ discoveredD1Count: number }>(`/api/v1/admin/infra/accounts/${String(a.id)}/verify`, {
                          method: 'POST',
                        });
                        setNotice(`Verified ${String(a.account_name)}! Found ${res.discoveredD1Count} D1 database(s).`);
                        await onRefresh();
                      })
                    }
                  >
                    Verify CF API
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* 2. Connect N D1 SQL Databases Across Accounts */}
      <div style={cardStyle}>
        <h3 style={{ marginTop: 0 }}>2. Shared D1 SQL Databases Across Accounts ({d1Shards.length})</h3>
        <p style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: 0 }}>
          Connect N Cloudflare D1 databases across any connected Cloudflare account. Each D1 stays within free limits (4.5M reads/day, 85k writes/day, 4.5 GB) with health checks &amp; one-click SQL migrations.
        </p>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const formEl = e.currentTarget;
            const fd = new FormData(formEl);
            void runAdminTask('Connecting Shared D1 Database...', async () => {
              await api('/api/v1/admin/infra/d1-shards', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  accountUuid: fd.get('accountUuid'),
                  domainName: fd.get('domainName'),
                  d1DatabaseId: fd.get('d1DatabaseId'),
                  bindingName: fd.get('bindingName') || 'REMOTE_HTTP_D1',
                  priority: Number(fd.get('priority') || 10),
                  maxRowsReadDaily: Number(fd.get('maxReads') || 4500000),
                  maxRowsWrittenDaily: Number(fd.get('maxWrites') || 85000),
                  isPrimary: fd.get('isPrimary') === 'on',
                }),
              });
              setNotice('D1 SQL Database connected! Run "Migrate Schema" below to initialize tables.');
              formEl.reset();
              await onRefresh();
            });
          }}
          style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 14, alignItems: 'center' }}
        >
          <select name="accountUuid" required>
            {accounts.map((a) => <option key={String(a.id)} value={String(a.id)}>{String(a.account_name)}</option>)}
          </select>
          <select name="domainName" required>
            {['catalog', 'orders', 'customers', 'inventory', 'analytics', 'control'].map((d) => (
              <option key={d} value={d}>{d}</option>
            ))}
          </select>
          <input name="d1DatabaseId" placeholder="D1 Database UUID" required />
          <input name="bindingName" defaultValue="REMOTE_HTTP_D1" placeholder="Binding / REMOTE_HTTP_D1" />
          <input name="maxReads" type="number" defaultValue="4500000" max={5000000} title="Daily Read Cap (Max 5M)" style={{ width: 110 }} />
          <input name="maxWrites" type="number" defaultValue="85000" max={100000} title="Daily Write Cap (Max 100k)" style={{ width: 95 }} />
          <input name="priority" type="number" defaultValue="10" style={{ width: 70 }} />
          <label style={{ fontSize: 12.5, display: 'flex', alignItems: 'center', gap: 4 }}>
            <input type="checkbox" name="isPrimary" /> Primary
          </label>
          <button type="submit" className="vk-btn-grad" disabled={Boolean(actionBusy)}>Connect D1 DB</button>
        </form>

        {d1Shards.map((d) => (
          <div key={String(d.id)} style={{ padding: '10px 0', borderBottom: '1px solid var(--border-color)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
            <div>
              <strong>[{String(d.domain_name).toUpperCase()}] {String(d.binding_name)}</strong> ({String(d.account_name)}) • UUID: <code>{String(d.d1_database_id)}</code>{' '}
              {Boolean(d.is_primary) && <StatusBadge status="PRIMARY" />}
              <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                Reads: {Number(d.rows_read_today).toLocaleString()} / {Number(d.max_rows_read_daily).toLocaleString()} • Writes: {Number(d.rows_written_today).toLocaleString()} / {Number(d.max_rows_written_daily).toLocaleString()} • Priority {Number(d.priority)}
              </div>
            </div>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
              <StatusBadge status={String(d.health_status)} />
              <button
                type="button"
                disabled={Boolean(actionBusy)}
                onClick={() =>
                  void runAdminTask(`Checking health of ${String(d.d1_database_id)}...`, async () => {
                    const r = await api<{ status: string; latencyMs: number; errorMessage?: string }>(
                      `/api/v1/admin/infra/d1-shards/${String(d.id)}/health-check`,
                      { method: 'POST' }
                    );
                    setNotice(`D1 Health: ${r.status} (${r.latencyMs}ms)${r.errorMessage ? ` — ${r.errorMessage}` : ''}`);
                    await onRefresh();
                  })
                }
              >
                Health Check
              </button>
              <button
                type="button"
                disabled={Boolean(actionBusy)}
                onClick={() =>
                  void runAdminTask(`Running migrations on ${String(d.d1_database_id)}...`, async () => {
                    const r = await api<{ applied: string[]; skipped: string[] }>(
                      `/api/v1/admin/infra/d1-shards/${String(d.id)}/migrate`,
                      { method: 'POST' }
                    );
                    setNotice(`D1 Migrated! Applied: ${r.applied.length}, Already up-to-date: ${r.skipped.length}`);
                    await onRefresh();
                  })
                }
              >
                Migrate Schema
              </button>
              <button
                type="button"
                disabled={Boolean(actionBusy)}
                onClick={() =>
                  void runAdminTask(`Updating shard ${String(d.id)}...`, async () => {
                    await api(`/api/v1/admin/infra/d1-shards/${String(d.id)}`, {
                      method: 'PATCH',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ isEnabled: !d.is_enabled }),
                    });
                    await onRefresh();
                  })
                }
              >
                {d.is_enabled ? 'Disable' : 'Enable'}
              </button>
            </div>
          </div>
        ))}
      </div>

      {/* 3. Shared R2 Buckets (1 per Account, Strictly <= 9.5 GB = 9,728 MB) */}
      <div style={cardStyle}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
          <div>
            <h3 style={{ margin: 0 }}>3. Shared R2 Buckets Pool ({buckets.length} Buckets — Strict 9.5 GB / Bucket Max)</h3>
            <small style={{ color: 'var(--text-secondary)' }}>
              Strictly 1 R2 bucket per Cloudflare account (max {STRICT_R2_BUCKET_CAP_MB.toLocaleString()} MB = 9.5 GB) so every account stays 100% free.
            </small>
          </div>
          <button
            disabled={Boolean(actionBusy)}
            onClick={() =>
              void runAdminTask('Cleaning Up Expired Reservations...', async () => {
                const r = await api<{ released: number }>('/api/v1/admin/storage/reservations/cleanup', { method: 'POST' });
                setNotice(`Released ${r.released} expired R2 reservations.`);
                await onRefresh();
              })
            }
          >
            Cleanup Expired Reservations
          </button>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            const formEl = e.currentTarget;
            const fd = new FormData(formEl);
            const capBytes = Math.min(STRICT_R2_BUCKET_CAP_MB, Number(fd.get('maxMb') || STRICT_R2_BUCKET_CAP_MB)) * 1024 * 1024;
            void runAdminTask('Connecting 9.5 GB R2 Bucket...', async () => {
              await api('/api/v1/admin/storage/buckets', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  accountUuid: fd.get('accountUuid'),
                  bucketName: fd.get('bucketName'),
                  endpointUrl: fd.get('endpointUrl'),
                  credentialRef: fd.get('credentialRef'),
                  maxCapacityBytes: capBytes,
                  priority: Number(fd.get('priority') || 10),
                }),
              });
              setNotice('9.5 GB R2 Bucket connected cleanly!');
              formEl.reset();
              await onRefresh();
            });
          }}
          style={{ display: 'flex', gap: 8, flexWrap: 'wrap', margin: '14px 0' }}
        >
          <select name="accountUuid" required>
            {accounts.map((a) => <option key={String(a.id)} value={String(a.id)}>{String(a.account_name)}</option>)}
          </select>
          <input name="bucketName" placeholder="Bucket Name" required />
          <input name="endpointUrl" placeholder="https://<account_id>.r2.cloudflarestorage.com" required />
          <input name="credentialRef" placeholder="Credential Ref" required />
          <input name="maxMb" type="number" max={STRICT_R2_BUCKET_CAP_MB} defaultValue={STRICT_R2_BUCKET_CAP_MB} title="Max 9728 MB (9.5 GB)" style={{ width: 110 }} required />
          <input name="priority" type="number" defaultValue="10" style={{ width: 70 }} />
          <button type="submit" className="vk-btn-grad" disabled={Boolean(actionBusy)}>Add 9.5 GB Bucket</button>
        </form>

        {buckets.map((b) => (
          <div key={String(b.id)} style={{ padding: '10px 0', borderBottom: '1px solid var(--border-color)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
            <div>
              <strong>{String(b.bucket_name)}</strong> ({String(b.account_name)}) • Priority {Number(b.priority)}
              <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                Used: {(Number(b.used_bytes) / 1048576).toFixed(2)} MB | Reserved: {(Number(b.reserved_bytes) / 1048576).toFixed(2)} MB | Cap: {(Number(b.max_capacity_bytes) / 1073741824).toFixed(2)} GB ({(Number(b.max_capacity_bytes) / 1048576).toFixed(0)} MB)
              </div>
            </div>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
              <input
                type="number"
                max={STRICT_R2_BUCKET_CAP_MB}
                placeholder="MB ≤ 9728"
                value={capMbEdit[String(b.id)] ?? ''}
                onChange={(e) => setCapMbEdit((p) => ({ ...p, [String(b.id)]: e.target.value }))}
                style={{ width: 95, padding: 5 }}
              />
              <button
                type="button"
                disabled={Boolean(actionBusy)}
                onClick={() => {
                  const mb = Number(capMbEdit[String(b.id)] || STRICT_R2_BUCKET_CAP_MB);
                  void runAdminTask(`Updating quota for ${String(b.bucket_name)}...`, async () => {
                    await api(`/api/v1/admin/storage/buckets/${String(b.id)}`, {
                      method: 'PATCH',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ maxCapacityBytes: Math.round(mb * 1024 * 1024) }),
                    });
                    setNotice(`Updated ${String(b.bucket_name)} quota to ${mb} MB.`);
                    await onRefresh();
                  });
                }}
              >
                Set MB
              </button>
              <StatusBadge status={String(b.health_status)} />
              <button
                disabled={Boolean(actionBusy)}
                onClick={() =>
                  void runAdminTask(`Toggling Bucket ${String(b.bucket_name)}...`, async () => {
                    await api(`/api/v1/admin/storage/buckets/${b.id}`, {
                      method: 'PATCH',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ isEnabled: !b.is_enabled }),
                    });
                    await onRefresh();
                  })
                }
              >
                {b.is_enabled ? 'Disable' : 'Enable'}
              </button>
            </div>
          </div>
        ))}
      </div>

      {/* 4. Connected Cloudflare Workers Cluster & Automatic Single-Domain Free-Limit Failover */}
      <div style={cardStyle}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10, marginBottom: 10 }}>
          <div>
            <h3 style={{ margin: 0 }}>4. Multi-Account Workers Pool &amp; Auto-Switch ({workers.length})</h3>
            <small style={{ color: 'var(--text-secondary)' }}>
              All users visit ONE domain. Each Worker maintains its own D1 &amp; R2 (≤ 9.5 GB), syncs data cleanly, and auto-switches before hitting 100k req/day or 200k observability/day!
            </small>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="vk-btn-grad"
              disabled={Boolean(actionBusy)}
              onClick={() =>
                void runAdminTask('Syncing D1 & R2 across Workers...', async () => {
                  const res = await api<{ peersSynced: number; domainsSynced: number }>('/api/v1/admin/infra/cluster/sync-all', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: '{}',
                  });
                  setNotice(`Synced ${res.domainsSynced} domains across ${res.peersSynced} connected Worker(s)!`);
                  await onRefresh();
                })
              }
            >
              ⚡ Sync All Worker Data Now
            </button>
            <button
              type="button"
              disabled={Boolean(actionBusy)}
              onClick={() =>
                void runAdminTask('Checking all Worker nodes...', async () => {
                  const res = await api<{ checked: number }>('/api/v1/admin/infra/workers/health-all', { method: 'POST' });
                  setNotice(`Checked ${res.checked} Worker node(s) health & latency.`);
                  await onRefresh();
                })
              }
            >
              🩺 Check All Workers
            </button>
          </div>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            const fd = new FormData(e.currentTarget);
            void runAdminTask('Saving Cluster Auto-Switch Rules...', async () => {
              await api('/api/v1/admin/infra/cluster/config', {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  primaryDomain: String(fd.get('primaryDomain') || ''),
                  autoFailoverEnabled: fd.get('autoFailoverEnabled') === 'on',
                  autoSwitchThresholdPct: Number(fd.get('autoSwitchThresholdPct') || 85),
                  loadBalanceStrategy: String(fd.get('loadBalanceStrategy') || 'least_used'),
                }),
              });
              setNotice('Single-domain auto-failover settings saved!');
              await onRefresh();
            });
          }}
          style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', padding: 12, borderRadius: 12, background: 'var(--bg-tertiary)', marginBottom: 14 }}
        >
          <input name="primaryDomain" defaultValue={clusterConfig?.primaryDomain || ''} placeholder="Single Entry Domain (e.g. https://vkshop.in)" style={{ minWidth: 230 }} />
          <label style={{ fontSize: 12.5 }}>
            Auto-Switch %:
            <input name="autoSwitchThresholdPct" type="number" min={50} max={99} defaultValue={Number(clusterConfig?.autoSwitchThresholdPct ?? 85)} style={{ width: 65, marginLeft: 4 }} />
          </label>
          <select name="loadBalanceStrategy" defaultValue={clusterConfig?.loadBalanceStrategy || 'least_used'}>
            <option value="least_used">Least Used / Lowest Latency</option>
            <option value="priority">Strict Priority Order</option>
          </select>
          <label style={{ fontSize: 12.5, display: 'flex', alignItems: 'center', gap: 4 }}>
            <input type="checkbox" name="autoFailoverEnabled" defaultChecked={clusterConfig?.autoFailoverEnabled !== false} /> Auto-Switch Enabled
          </label>
          <button type="submit" className="vk-btn-grad">Save Cluster Policy</button>
        </form>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            const formEl = e.currentTarget;
            const fd = new FormData(formEl);
            void runAdminTask('Connecting Edge Worker...', async () => {
              await api('/api/v1/admin/infra/workers', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  accountUuid: fd.get('accountUuid'),
                  serviceName: fd.get('serviceName'),
                  workerEndpoint: fd.get('workerEndpoint'),
                  credentialRef: fd.get('credentialRef'),
                  priority: Number(fd.get('priority') || 100),
                }),
              });
              setNotice('Cloudflare Worker node connected!');
              formEl.reset();
              await onRefresh();
            });
          }}
          style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 14 }}
        >
          <select name="accountUuid" required>
            {accounts.map((a) => <option key={String(a.id)} value={String(a.id)}>{String(a.account_name)}</option>)}
          </select>
          <input name="serviceName" placeholder="Worker Name (e.g. vkshop-edge-2)" required />
          <input name="workerEndpoint" placeholder="https://vkshop-edge-2.vasanthofficial.workers.dev" required />
          <input name="credentialRef" placeholder="Credential Ref" required />
          <input name="priority" type="number" defaultValue="100" style={{ width: 80 }} />
          <button type="submit" className="vk-btn-grad" disabled={Boolean(actionBusy)}>Connect Worker</button>
        </form>

        {workers.map((w) => {
          const reqs = Number(w.requests_today ?? 0);
          const maxReqs = Number(w.max_requests_daily ?? 95000);
          const obs = Number(w.observability_events_today ?? 0);
          const maxObs = Number(w.max_observability_daily ?? 180000);
          return (
            <div key={String(w.id)} style={{ padding: '10px 0', borderBottom: '1px solid var(--border-color)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
              <div>
                <strong>{String(w.service_name)}</strong> <StatusBadge status={String(w.cluster_role || 'peer').toUpperCase()} /> ({String(w.account_name)}) • <code>{String(w.worker_endpoint)}</code>
                <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 3 }}>
                  Requests Today: <strong>{reqs.toLocaleString()}</strong> / {maxReqs.toLocaleString()} (100k limit) • Obs Events: <strong>{obs.toLocaleString()}</strong> / {maxObs.toLocaleString()} (200k limit) • Latency: {Number(w.last_latency_ms || 0)}ms • Priority {Number(w.priority)}
                </div>
              </div>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <StatusBadge status={String(w.health_status)} />
                <button
                  type="button"
                  disabled={Boolean(actionBusy)}
                  onClick={() =>
                    void runAdminTask(`Pinging ${String(w.service_name)}...`, async () => {
                      const p = await api<{ status: string; latencyMs: number }>(`/api/v1/admin/infra/workers/${String(w.id)}/ping`, {
                        method: 'POST',
                      });
                      setNotice(`Worker ${String(w.service_name)}: ${p.status} (${p.latencyMs}ms)`);
                      await onRefresh();
                    })
                  }
                >
                  Ping /health
                </button>
                <button
                  type="button"
                  style={{ color: 'var(--danger)' }}
                  disabled={Boolean(actionBusy)}
                  onClick={() =>
                    void runAdminTask('Removing Worker node...', async () => {
                      await api(`/api/v1/admin/infra/workers/${String(w.id)}`, { method: 'DELETE' });
                      await onRefresh();
                    })
                  }
                >
                  Remove
                </button>
              </div>
            </div>
          );
        })}

        {recentSyncLogs && recentSyncLogs.length > 0 && (
          <div style={{ marginTop: 14, paddingTop: 10, borderTop: '1px solid var(--border-color)' }}>
            <strong style={{ fontSize: 12.5 }}>Recent Cross-Worker Replication Logs ({recentSyncLogs.length})</strong>
            {recentSyncLogs.slice(0, 6).map((l) => (
              <div key={String(l.id)} style={{ fontSize: 12, color: 'var(--text-secondary)', padding: '3px 0' }}>
                [{String(l.domain_name).toUpperCase()}] {String(l.direction)} • {String(l.rows_synced)} rows • <StatusBadge status={String(l.status)} />
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 5. Multi-Account Edge Firewall & Unwanted Request Blocker */}
      <div style={cardStyle}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
          <div>
            <h3 style={{ margin: 0 }}>5. Edge Firewall & Unwanted Request Blocker (Primary + All Accounts)</h3>
            <p style={{ fontSize: 13, color: 'var(--text-secondary)', margin: '4px 0 0' }}>
              Drops exploit scanners (<code>.env</code>, <code>.git</code>, <code>wp-login.php</code>, <code>*.php</code>), aggressive scrapers, blocked IPs/countries & burst floods with <strong>0 D1 / KV / R2 usage</strong> across every connected Cloudflare account.
            </p>
          </div>
          <div style={{ textAlign: 'right' }}>
            <div style={{ fontSize: 20, fontWeight: 700, color: '#dc2626' }}>{totalBlockedToday.toLocaleString()} blocked today</div>
            <small style={{ color: 'var(--text-secondary)' }}>Across {displayedNodeStats.length} active node(s)</small>
          </div>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            const fd = new FormData(e.currentTarget);
            const splitCsv = (name: string) =>
              String(fd.get(name) || '')
                .split(/[\n,]+/)
                .map((s) => s.trim())
                .filter(Boolean);
            void runAdminTask('Syncing Edge Firewall to Primary & All Peer Accounts...', async () => {
              const res = await api<{ peerSync: Array<{ serviceName: string; synced: boolean; status: number }> }>('/api/v1/admin/infra/firewall', {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  enabled: fd.get('enabled') === 'on',
                  blockExploitPaths: fd.get('blockExploitPaths') === 'on',
                  blockScannerAgents: fd.get('blockScannerAgents') === 'on',
                  blockEmptyUserAgent: fd.get('blockEmptyUserAgent') === 'on',
                  blockInvalidMethods: fd.get('blockInvalidMethods') === 'on',
                  perIpRpmLimit: Number(fd.get('perIpRpmLimit') || 240),
                  authRpmLimit: Number(fd.get('authRpmLimit') || 30),
                  autoBanStrikes: Number(fd.get('autoBanStrikes') || 5),
                  autoBanMinutes: Number(fd.get('autoBanMinutes') || 30),
                  blockedIps: splitCsv('blockedIps'),
                  blockedCountries: splitCsv('blockedCountries'),
                  blockedPaths: splitCsv('blockedPaths'),
                  blockedUaPatterns: splitCsv('blockedUaPatterns'),
                  allowlistIps: splitCsv('allowlistIps'),
                }),
              });
              const okCount = (res.peerSync ?? []).filter((p) => p.synced).length;
              setNotice(`Firewall saved on Primary & synced to ${okCount}/${(res.peerSync ?? []).length} Peer account(s)!`);
              await onRefresh();
            });
          }}
        >
          <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', marginBottom: 10, fontSize: 12.5 }}>
            <label><input type="checkbox" name="enabled" defaultChecked={edgeFirewallPolicy?.enabled !== false} /> Edge Shield Active</label>
            <label><input type="checkbox" name="blockExploitPaths" defaultChecked={edgeFirewallPolicy?.blockExploitPaths !== false} /> Block Scanner Paths (<code>.env/.git/wp/*.php</code>)</label>
            <label><input type="checkbox" name="blockScannerAgents" defaultChecked={edgeFirewallPolicy?.blockScannerAgents !== false} /> Block Exploit/Scraper Bots</label>
            <label><input type="checkbox" name="blockEmptyUserAgent" defaultChecked={Boolean(edgeFirewallPolicy?.blockEmptyUserAgent)} /> Block Empty User-Agent API Calls</label>
            <label><input type="checkbox" name="blockInvalidMethods" defaultChecked={edgeFirewallPolicy?.blockInvalidMethods !== false} /> Block Invalid Methods (TRACE/WebDAV)</label>
          </div>

          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 10, fontSize: 12.5 }}>
            <label>API Req/Min/IP: <input name="perIpRpmLimit" type="number" min={10} max={2000} defaultValue={edgeFirewallPolicy?.perIpRpmLimit ?? 240} style={{ width: 70 }} /></label>
            <label>Auth Req/Min/IP: <input name="authRpmLimit" type="number" min={5} max={500} defaultValue={edgeFirewallPolicy?.authRpmLimit ?? 30} style={{ width: 65 }} /></label>
            <label>Auto-Ban Strikes: <input name="autoBanStrikes" type="number" min={0} max={50} defaultValue={edgeFirewallPolicy?.autoBanStrikes ?? 5} style={{ width: 60 }} /></label>
            <label>Ban Minutes: <input name="autoBanMinutes" type="number" min={1} max={1440} defaultValue={edgeFirewallPolicy?.autoBanMinutes ?? 30} style={{ width: 65 }} /></label>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 8, marginBottom: 10 }}>
            <input name="blockedIps" placeholder="Blocked IPs / prefixes (comma separated)" defaultValue={(edgeFirewallPolicy?.blockedIps ?? []).join(', ')} />
            <input name="blockedCountries" placeholder="Blocked Country Codes (e.g. KP, RU)" defaultValue={(edgeFirewallPolicy?.blockedCountries ?? []).join(', ')} />
            <input name="blockedPaths" placeholder="Blocked Custom Paths (e.g. /secret, /private)" defaultValue={(edgeFirewallPolicy?.blockedPaths ?? []).join(', ')} />
            <input name="blockedUaPatterns" placeholder="Blocked UA Substrings (e.g. BadBot)" defaultValue={(edgeFirewallPolicy?.blockedUaPatterns ?? []).join(', ')} />
            <input name="allowlistIps" placeholder="Trusted Allowlist IPs (never blocked)" defaultValue={(edgeFirewallPolicy?.allowlistIps ?? []).join(', ')} />
          </div>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button type="submit" className="vk-btn-grad" disabled={Boolean(actionBusy)}>Save &amp; Sync Firewall to All Accounts</button>
            <button
              type="button"
              disabled={Boolean(actionBusy)}
              onClick={() =>
                void runAdminTask('Clearing temporary auto-bans...', async () => {
                  await api('/api/v1/admin/infra/firewall/clear-bans', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
                  setNotice('Temporary auto-bans cleared across all accounts.');
                  await onRefresh();
                })
              }
            >
              Clear Auto-Bans
            </button>
            <button
              type="button"
              disabled={Boolean(actionBusy)}
              onClick={() =>
                void runAdminTask('Applying Cloudflare Zone WAF rules across accounts...', async () => {
                  const res = await api<{ accounts: Array<{ accountName: string; status: string }> }>('/api/v1/admin/infra/firewall/push-cf-waf', { method: 'POST' });
                  const summary = (res.accounts ?? []).map((a) => `${a.accountName}: ${a.status}`).join(' | ');
                  setNotice(`CF WAF Check: ${summary || 'Active on Workers'}`);
                })
              }
            >
              Push CF Zone WAF (All Accounts)
            </button>
          </div>
        </form>

        {displayedNodeStats.map((ns) => (
          <div key={ns.serviceName} style={{ marginTop: 12, paddingTop: 10, borderTop: '1px solid var(--border-color)' }}>
            <div style={{ fontSize: 12.5 }}>
              <strong>{ns.serviceName}</strong> ({ns.role}) — Blocked today: <strong>{ns.blockedToday}</strong> • Active auto-bans: <strong>{ns.activeBans.length}</strong>
            </div>
            {ns.recentEvents.slice(0, 5).map((ev, i) => (
              <div key={`${ns.serviceName}-${i}`} style={{ fontSize: 11.5, color: 'var(--text-secondary)', padding: '2px 0' }}>
                [{ev.status}] <code>{ev.method} {ev.path}</code> • IP: <code>{ev.ip}</code> {ev.country ? `(${ev.country})` : ''} • Reason: <strong>{ev.reason}</strong>
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}
