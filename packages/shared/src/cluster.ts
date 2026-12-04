import { getIstDateKeys } from './free-tier.ts';

export interface WorkerClusterNode {
  id: string;
  account_uuid: string;
  account_name?: string;
  cloudflare_account_id?: string;
  service_name: string;
  worker_endpoint: string | null;
  node_key?: string | null;
  health_status: string;
  priority: number;
  requests_today: number;
  max_requests_daily: number;
  observability_events_today: number;
  max_observability_daily: number;
  usage_date_ist?: string | null;
  last_latency_ms: number;
  is_enabled: number;
  is_primary_hub?: number;
  cluster_role?: string;
  r2_bucket_id?: string | null;
}

export interface SelectedWorkerRoute {
  node: WorkerClusterNode;
  effectiveRequestsToday: number;
  effectiveObsToday: number;
  remainingRequests: number;
  remainingObsEvents: number;
  usageRatio: number;
}

/**
 * Selects the optimal enabled Cloudflare Worker node across N accounts so:
 * 1) Every account stays safely below 100,000 req/day and 200,000 observability events/day ($0 free limit),
 * 2) When a worker hits the soft switch threshold (default 85%), traffic seamlessly shifts to peer workers,
 * 3) Users experience minimum latency (no lag) under one canonical frontend domain.
 */
export function selectHealthyWorkerNode(
  nodes: WorkerClusterNode[],
  options: {
    excludeNodeIds?: string[];
    excludeEndpoints?: string[];
    softSwitchThresholdPct?: number;
    strategy?: 'priority' | 'least_used';
  } = {}
): SelectedWorkerRoute | null {
  const { dayKey } = getIstDateKeys();
  const excludedIds = new Set(options.excludeNodeIds ?? []);
  const excludedUrls = new Set((options.excludeEndpoints ?? []).map((u) => u.replace(/\/+$/, '').toLowerCase()));
  const softPct = Math.min(99, Math.max(50, options.softSwitchThresholdPct ?? 85)) / 100;

  const eligible = nodes
    .filter((n) => {
      if (!n.worker_endpoint || n.is_enabled === 0 || n.health_status === 'offline') return false;
      if (excludedIds.has(n.id)) return false;
      if (excludedUrls.has(n.worker_endpoint.replace(/\/+$/, '').toLowerCase())) return false;
      return true;
    })
    .map((n) => {
      const sameDay = !n.usage_date_ist || n.usage_date_ist === dayKey;
      const reqs = sameDay ? Math.max(0, Number(n.requests_today ?? 0)) : 0;
      const obs = sameDay ? Math.max(0, Number(n.observability_events_today ?? 0)) : 0;
      const maxReqs = Math.max(1000, Number(n.max_requests_daily ?? 95000));
      const maxObs = Math.max(1000, Number(n.max_observability_daily ?? 180000));
      const reqRatio = reqs / maxReqs;
      const obsRatio = obs / maxObs;
      const usageRatio = Math.max(reqRatio, obsRatio);
      return {
        node: n,
        effectiveRequestsToday: reqs,
        effectiveObsToday: obs,
        remainingRequests: Math.max(0, maxReqs - reqs),
        remainingObsEvents: Math.max(0, maxObs - obs),
        usageRatio,
        underSoftCap: usageRatio < softPct,
      };
    })
    .filter((entry) => entry.remainingRequests > 0 && entry.remainingObsEvents > 0);

  if (eligible.length === 0) return null;

  eligible.sort((a, b) => {
    // 1. Prefer healthy over degraded
    if (a.node.health_status === 'healthy' && b.node.health_status !== 'healthy') return -1;
    if (b.node.health_status === 'healthy' && a.node.health_status !== 'healthy') return 1;
    // 2. Prefer nodes comfortably under soft failover threshold
    if (a.underSoftCap !== b.underSoftCap) return a.underSoftCap ? -1 : 1;
    // 3. Load-balance across workers or follow strict priority
    if (options.strategy !== 'priority') {
      const diff = a.usageRatio - b.usageRatio;
      if (Math.abs(diff) > 0.05) return diff;
      const latA = Number(a.node.last_latency_ms || 0);
      const latB = Number(b.node.last_latency_ms || 0);
      if (latA > 0 && latB > 0 && Math.abs(latA - latB) > 40) return latA - latB;
    }
    return Number(a.node.priority || 100) - Number(b.node.priority || 100);
  });

  const best = eligible[0]!;
  return {
    node: best.node,
    effectiveRequestsToday: best.effectiveRequestsToday,
    effectiveObsToday: best.effectiveObsToday,
    remainingRequests: best.remainingRequests,
    remainingObsEvents: best.remainingObsEvents,
    usageRatio: Number(best.usageRatio.toFixed(4)),
  };
}
