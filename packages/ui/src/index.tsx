import React, { createContext, useContext, useEffect, useState } from 'react';
import { formatINR, I18N_DICTIONARY, type LanguageCode, type UserRole } from '@vkshop/shared';
import './theme.css';

interface I18nCtx {
  lang: LanguageCode;
  setLang: (l: LanguageCode) => void;
  t: (key: string) => string;
}

const I18nContext = createContext<I18nCtx>({
  lang: 'en',
  setLang: () => {},
  t: (k) => k,
});

export function I18nProvider({ children }: { children: React.ReactNode }) {
  const [lang, setLangState] = useState<LanguageCode>(() => {
    try {
      const saved = localStorage.getItem('vkshop_lang');
      return saved === 'ta' ? 'ta' : 'en';
    } catch {
      return 'en';
    }
  });

  const setLang = (l: LanguageCode) => {
    setLangState(l);
    try {
      localStorage.setItem('vkshop_lang', l);
    } catch {
      // ignore
    }
  };

  const t = (key: string) => I18N_DICTIONARY[lang]?.[key] ?? I18N_DICTIONARY.en[key] ?? key;

  return <I18nContext.Provider value={{ lang, setLang, t }}>{children}</I18nContext.Provider>;
}

export function useI18n() {
  return useContext(I18nContext);
}

/* ---------- Light / Dark Theme Provider (matching VKShop theme toggle) ---------- */
interface ThemeCtx {
  theme: 'light' | 'dark';
  toggleTheme: () => void;
}

const ThemeContext = createContext<ThemeCtx>({
  theme: 'light',
  toggleTheme: () => {},
});

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    try {
      const saved = localStorage.getItem('vkshop-theme');
      return saved === 'dark' ? 'dark' : 'light';
    } catch {
      return 'light';
    }
  });

  useEffect(() => {
    try {
      document.documentElement.setAttribute('data-theme', theme);
      localStorage.setItem('vkshop-theme', theme);
    } catch {
      // ignore
    }
  }, [theme]);

  useEffect(() => {
    if (!isNativeAndroidApp()) return;
    let cleanup: (() => void) | null = null;
    void import('@capacitor/app')
      .then(({ App }) =>
        App.addListener('backButton', ({ canGoBack }) => {
          const ev = new CustomEvent('vk-hardware-back', { cancelable: true });
          const notCancelled = window.dispatchEvent(ev);
          if (!notCancelled) return;
          if (canGoBack && window.history.length > 1) {
            window.history.back();
          } else {
            void App.exitApp();
          }
        })
      )
      .then((handle) => {
        cleanup = () => void handle.remove();
      })
      .catch(() => {});
    return () => {
      cleanup?.();
    };
  }, []);

  const toggleTheme = () => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'));

  return <ThemeContext.Provider value={{ theme, toggleTheme }}>{children}</ThemeContext.Provider>;
}

export function useTheme() {
  return useContext(ThemeContext);
}

export interface CachedSessionUser {
  sub?: string;
  id?: string;
  name: string;
  email: string;
  role: string;
  storeId?: string | null;
  storeStatus?: string | null;
  mustChangePassword?: boolean;
}

export function getSessionToken(): string | null {
  try {
    const persisted = localStorage.getItem('vkshop_token');
    if (persisted) return persisted;
    const legacy = sessionStorage.getItem('vkshop_token');
    if (legacy) {
      localStorage.setItem('vkshop_token', legacy);
      localStorage.setItem('vkshop_logged_in', '1');
      return legacy;
    }
    return null;
  } catch {
    return null;
  }
}

export function saveCachedSessionUser(user: CachedSessionUser | null | undefined): void {
  if (!user) return;
  try {
    localStorage.setItem('vkshop_user_cache', JSON.stringify(user));
    localStorage.setItem('vkshop_logged_in', '1');
  } catch {
    // ignore
  }
}

export function getCachedSessionUser(): CachedSessionUser | null {
  try {
    const raw = localStorage.getItem('vkshop_user_cache');
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CachedSessionUser | null;
    return parsed && typeof parsed === 'object' && parsed.role ? parsed : null;
  } catch {
    return null;
  }
}

export function saveSessionToken(
  token: string | null | undefined,
  user?: CachedSessionUser | null
): void {
  if (!token) return;
  try {
    localStorage.setItem('vkshop_token', token);
    localStorage.setItem('vkshop_logged_in', '1');
    sessionStorage.setItem('vkshop_token', token);
    if (user) saveCachedSessionUser(user);
  } catch {
    // ignore
  }
}

export function clearSessionToken(): void {
  try {
    localStorage.removeItem('vkshop_token');
    localStorage.removeItem('vkshop_logged_in');
    localStorage.removeItem('vkshop_user_cache');
    sessionStorage.removeItem('vkshop_token');
  } catch {
    // ignore
  }
}

let activeFetchCount = 0;
const loadingListeners = new Set<(count: number) => void>();

export function beginGlobalLoading(): () => void {
  activeFetchCount += 1;
  loadingListeners.forEach((cb) => cb(activeFetchCount));
  let done = false;
  return () => {
    if (done) return;
    done = true;
    activeFetchCount = Math.max(0, activeFetchCount - 1);
    loadingListeners.forEach((cb) => cb(activeFetchCount));
  };
}

export function useGlobalLoading(): boolean {
  const [count, setCount] = useState(activeFetchCount);
  useEffect(() => {
    const listener = (next: number) => setCount(next);
    loadingListeners.add(listener);
    setCount(activeFetchCount);
    return () => {
      loadingListeners.delete(listener);
    };
  }, []);
  return count > 0;
}

export function GlobalLoadingIndicator({ forceShow: _forceShow = false, label: _label = '' }: { forceShow?: boolean; label?: string }) {
  return null;
}

let activeClusterWorkerBase = '';
let knownClusterWorkers: string[] = [];
let clusterPoolLoadedAt = 0;

const CLUSTER_STORAGE_KEY = 'vkshop_cluster_failover_v1';

function getIstDayKeyClient(): string {
  const nowIst = new Date(Date.now() + 5.5 * 3600_000);
  return nowIst.toISOString().slice(0, 10);
}

const BUILTIN_CLUSTER_SEEDS = [
  'https://static-cloudflare-website.www-vasanth507.workers.dev',
  'https://vkshop-edge-2.vkshop.workers.dev',
];

export function isNativeAndroidApp(): boolean {
  if (typeof window === 'undefined') return false;
  const cap = (window as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor;
  if (cap?.isNativePlatform?.()) return true;
  if (window.location.origin === 'capacitor://localhost') return true;
  if (window.location.protocol === 'https:' && window.location.hostname === 'localhost' && !window.location.port) return true;
  return false;
}

function hydrateClusterFromStorage(): void {
  if (typeof window === 'undefined' || knownClusterWorkers.length > 0) return;
  try {
    const raw = window.localStorage.getItem(CLUSTER_STORAGE_KEY);
    if (raw) {
      const saved = JSON.parse(raw) as {
        dayKey?: string;
        activeBase?: string;
        pool?: string[];
        savedAt?: number;
      };
      const today = getIstDayKeyClient();
      if (Array.isArray(saved.pool) && saved.pool.length > 0) {
        knownClusterWorkers = saved.pool.filter((u) => typeof u === 'string' && u.startsWith('https://'));
      }
      if (saved.dayKey === today && saved.activeBase && saved.activeBase.startsWith('https://')) {
        activeClusterWorkerBase = saved.activeBase.replace(/\/+$/, '');
        clusterPoolLoadedAt = saved.savedAt ?? Date.now();
      }
    }
  } catch {
    // ignore storage errors (incognito restrictions)
  }

  // Inside standalone Android APK (https://localhost), always default API/media/WS traffic to live Cloudflare Cluster
  if (isNativeAndroidApp()) {
    if (knownClusterWorkers.length === 0) knownClusterWorkers = [...BUILTIN_CLUSTER_SEEDS];
    if (!activeClusterWorkerBase) activeClusterWorkerBase = BUILTIN_CLUSTER_SEEDS[0]!;
  }
}

function persistClusterToStorage(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(
      CLUSTER_STORAGE_KEY,
      JSON.stringify({
        dayKey: getIstDayKeyClient(),
        activeBase: activeClusterWorkerBase,
        pool: knownClusterWorkers,
        savedAt: Date.now(),
      })
    );
  } catch {
    // ignore storage errors
  }
}

export function getActiveApiBaseUrl(): string {
  hydrateClusterFromStorage();
  return activeClusterWorkerBase;
}

export function resolveApiUrl(urlPath: string): string {
  const base = getActiveApiBaseUrl();
  if (!base || !urlPath.startsWith('/api/')) return urlPath;
  return `${base}${urlPath}`;
}

export function resolveWsUrl(wsPath: string): string {
  if (typeof window === 'undefined') return wsPath;
  const active = getActiveApiBaseUrl();
  const originUrl = new URL(active && active.startsWith('http') ? active : window.location.origin);
  const proto = originUrl.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${originUrl.host}${wsPath}`;
}

async function fetchStaticClusterManifest(): Promise<string[]> {
  if (typeof window === 'undefined') return [];
  try {
    const res = await fetch('/cluster-nodes.json', { cache: 'no-cache' });
    if (!res.ok) return [];
    const manifest = (await res.json()) as {
      primaryDomain?: string;
      workers?: Array<{ url?: string }>;
    };
    const urls: string[] = [];
    if (manifest.primaryDomain?.startsWith('https://')) {
      urls.push(manifest.primaryDomain.replace(/\/+$/, ''));
    }
    for (const w of manifest.workers ?? []) {
      if (w.url && w.url.startsWith('https://')) {
        const clean = w.url.replace(/\/+$/, '');
        if (!urls.includes(clean)) urls.push(clean);
      }
    }
    return urls;
  } catch {
    return [];
  }
}

async function discoverClusterFailoverPool(forceRefresh = false, excludeBase?: string): Promise<string[]> {
  if (typeof window === 'undefined') return [];
  hydrateClusterFromStorage();
  if (!forceRefresh && Date.now() - clusterPoolLoadedAt < 30_000 && knownClusterWorkers.length > 0) {
    return knownClusterWorkers;
  }

  // 1. Always merge zero-cost static CDN manifest (works even if Account 1 is at 100k/100k!)
  const manifestUrls = await fetchStaticClusterManifest();
  const seedPool = Array.from(
    new Set([
      ...knownClusterWorkers,
      ...manifestUrls,
      ...(window.location.origin.startsWith('https://') ? [window.location.origin.replace(/\/+$/, '')] : []),
    ])
  );
  if (seedPool.length > 0) knownClusterWorkers = seedPool;

  // 2. Query /api/v1/cluster/route across candidate bases (skipping failed base first)
  const candidates = [
    ...seedPool.filter((u) => u !== excludeBase),
    ...(excludeBase ? [excludeBase] : []),
  ];
  for (const base of candidates) {
    try {
      const routeUrl = base === window.location.origin.replace(/\/+$/, '') ? '/api/v1/cluster/route' : `${base}/api/v1/cluster/route`;
      const res = await fetch(routeUrl, { credentials: 'include' });
      const ct = res.headers.get('content-type') || '';
      if (!res.ok || !ct.includes('application/json')) continue;
      const json = (await res.json()) as {
        ok?: boolean;
        data?: {
          activeWorkerUrl?: string | null;
          nodes?: Array<{ workerEndpoint?: string | null; healthStatus?: string; remainingRequests?: number }>;
        };
      };
      if (!json?.ok || !json.data) continue;
      const liveUrls = (json.data.nodes ?? [])
        .filter((n) => n.workerEndpoint && n.workerEndpoint.startsWith('https://') && n.healthStatus !== 'offline' && (n.remainingRequests ?? 1) > 0)
        .map((n) => String(n.workerEndpoint).replace(/\/+$/, ''));
      const combined = Array.from(new Set([...liveUrls, ...seedPool]));
      knownClusterWorkers = combined;
      clusterPoolLoadedAt = Date.now();
      const preferred =
        json.data.activeWorkerUrl && json.data.activeWorkerUrl.startsWith('https://') && json.data.activeWorkerUrl.replace(/\/+$/, '') !== excludeBase
          ? json.data.activeWorkerUrl.replace(/\/+$/, '')
          : combined.find((u) => u !== excludeBase) ?? '';
      if (preferred) activeClusterWorkerBase = preferred;
      persistClusterToStorage();
      return combined;
    } catch {
      // try next node in cluster
    }
  }

  persistClusterToStorage();
  return knownClusterWorkers;
}

function shouldFailoverResponse(res: Response | null, contentType: string, expectJson = false): boolean {
  if (!res) return true;
  if ([429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 530].includes(res.status)) return true;
  if (!contentType.toLowerCase().includes('application/json') && (expectJson || res.status >= 400)) return true;
  return false;
}

export async function vkRawFetch(url: string, opts?: RequestInit, expectJson = false): Promise<Response> {
  const endLoading = beginGlobalLoading();
  try {
    hydrateClusterFromStorage();
    const token = getSessionToken();
    const headers = new Headers(opts?.headers);
    if (token && !headers.has('Authorization')) {
      headers.set('Authorization', `Bearer ${token}`);
    }

    const canRouteCluster =
      typeof window !== 'undefined' && url.startsWith('/api/v1/') && !url.startsWith('/api/v1/cluster/');
    const primaryTarget = canRouteCluster && activeClusterWorkerBase ? `${activeClusterWorkerBase}${url}` : url;

    const executeFetch = async (targetUrl: string): Promise<Response> =>
      fetch(targetUrl, { credentials: 'include', ...opts, headers });

    let res: Response | null = null;
    let firstErr: unknown = null;
    try {
      res = await executeFetch(primaryTarget);
    } catch (e) {
      firstErr = e;
    }

    const firstCt = res?.headers.get('content-type') || '';
    if (canRouteCluster && shouldFailoverResponse(res, firstCt, expectJson)) {
      const failedBase = (activeClusterWorkerBase || window.location.origin).replace(/\/+$/, '');
      const pool = await discoverClusterFailoverPool(true, failedBase);
      const candidates = pool.filter((u) => u !== failedBase);
      for (const alt of candidates) {
        try {
          const retryRes = await executeFetch(`${alt}${url}`);
          const retryCt = retryRes.headers.get('content-type') || '';
          if (!shouldFailoverResponse(retryRes, retryCt, expectJson)) {
            activeClusterWorkerBase = alt;
            persistClusterToStorage();
            res = retryRes;
            firstErr = null;
            break;
          }
        } catch {
          // try next worker in pool
        }
      }
    }

    if (!res) {
      throw firstErr instanceof Error ? firstErr : new Error(`Network failure for ${url}`);
    }

    const hintedNext = res.headers.get('X-VKSHOP-Active-Worker');
    if (canRouteCluster && hintedNext && hintedNext.startsWith('https://')) {
      activeClusterWorkerBase = hintedNext.replace(/\/+$/, '');
      persistClusterToStorage();
    }

    return res;
  } finally {
    endLoading();
  }
}

export async function vkApiFetch<T>(url: string, opts?: RequestInit): Promise<T> {
  const res = await vkRawFetch(url, opts, true);
  const rawText = await res.text();
  if (!rawText) {
    throw new Error(`Empty response from ${url} (HTTP ${res.status})`);
  }
  let json: { ok: boolean; data: T; error?: { message: string } };
  try {
    json = JSON.parse(rawText) as { ok: boolean; data: T; error?: { message: string } };
  } catch {
    throw new Error(`Invalid JSON response from ${url} (HTTP ${res.status})`);
  }
  if (!res.ok || !json.ok) throw new Error(json.error?.message || `HTTP ${res.status}`);
  return json.data;
}

export function getLogoUrl(): string {
  const base =
    typeof import.meta !== 'undefined' && (import.meta as { env?: { BASE_URL?: string } }).env?.BASE_URL
      ? (import.meta as { env?: { BASE_URL?: string } }).env!.BASE_URL!
      : '/';
  return `${base.replace(/\/?$/, '/')}vkshop-logo.jpg`;
}

export function VkLogo({
  size = 40,
  showWordmark = true,
  subtitle,
  lightText = false,
}: {
  size?: number;
  showWordmark?: boolean;
  subtitle?: string;
  lightText?: boolean;
}) {
  return (
    <span className="vk-logo-wrap">
      <img
        src={getLogoUrl()}
        alt="VKSHOP Logo"
        width={size}
        height={size}
        className="vk-logo-img"
      />
      {showWordmark && (
        <span style={{ display: 'flex', flexDirection: 'column', lineHeight: 1.08, textAlign: 'left' }}>
          <span
            className="vk-wordmark"
            style={{
              fontSize: Math.max(16, Math.round(size * 0.48)),
              ...(lightText
                ? {
                    background: 'linear-gradient(135deg, #38bdf8 0%, #fbbf24 55%, #f472b6 100%)',
                    WebkitBackgroundClip: 'text',
                    backgroundClip: 'text',
                  }
                : {}),
            }}
          >
            VKSHOP
          </span>
          {subtitle && (
            <small style={{ fontSize: 10.5, fontWeight: 600, color: lightText ? '#cbd5e1' : 'var(--text-muted)' }}>
              {subtitle}
            </small>
          )}
        </span>
      )}
    </span>
  );
}

/* ---------- First-Visit Splash Preloader (ported from VKShop base.html) ---------- */
export function VkPreloader() {
  const [visible, setVisible] = useState<boolean>(() => {
    try {
      return !sessionStorage.getItem('vkshop_splash_shown');
    } catch {
      return false;
    }
  });
  const [fading, setFading] = useState(false);

  useEffect(() => {
    if (!visible) return;
    try {
      sessionStorage.setItem('vkshop_splash_shown', 'true');
    } catch {
      // ignore
    }
    const t1 = setTimeout(() => setFading(true), 140);
    const t2 = setTimeout(() => setVisible(false), 300);
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
    };
  }, [visible]);

  if (!visible) return null;

  return (
    <div className={`vk-preloader-overlay ${fading ? 'fade-out' : ''}`} id="vkshop-preloader">
      <div className="vk-preloader-ring">
        <img src={getLogoUrl()} alt="VKSHOP Logo" />
      </div>
      <div style={{ marginTop: 18, textAlign: 'center' }}>
        <div className="vk-wordmark" style={{ fontSize: 28 }}>VKSHOP</div>
        <div style={{ color: 'var(--text-secondary)', fontSize: 13.5, fontWeight: 600, marginTop: 4 }}>
          Your Smart Shopping Destination • Seamless Shopping &amp; Trusted Sellers
        </div>
      </div>
      <div className="vk-preloader-bar">
        <div className="vk-preloader-fill" />
      </div>
    </div>
  );
}

export function StatusBadge({ status }: { status: string }) {
  const upper = status.toUpperCase();
  let bg = 'var(--bg-tertiary)';
  let color = 'var(--text-primary)';
  if (['PAID', 'APPROVED', 'ACTIVE', 'HEALTHY', 'DELIVERED', 'VERIFIED', 'CONFIRMED', 'SENT', 'RESOLVED'].includes(upper)) {
    bg = 'linear-gradient(135deg, #dcfce7, #d1fae5)';
    color = '#065f46';
  } else if (
    ['PENDING', 'PENDING_VERIFICATION', 'CREATED', 'DEGRADED', 'ESCALATED', 'PACKED', 'SHIPPED', 'ORDERED', 'REQUESTED', 'SUBMITTED', 'SENDING', 'IN PROGRESS', 'IN_PROGRESS', 'OUT FOR DELIVERY'].includes(upper)
  ) {
    bg = 'linear-gradient(135deg, #fef3c7, #ffedd5)';
    color = '#9a3412';
  } else if (['FAILED', 'REJECTED', 'OFFLINE', 'DISPUTED', 'CANCELLED', 'SUSPENDED', 'RETURNED', 'REFUNDED'].includes(upper)) {
    bg = 'linear-gradient(135deg, #fee2e2, #fce7f3)';
    color = '#9f1239';
  } else if (upper === 'SUPER_ADMIN' || upper === 'ADMIN' || upper === 'SUB_ADMIN') {
    bg = 'linear-gradient(135deg, #ede9fe, #fae8ff)';
    color = '#6b21a8';
  } else if (upper === 'PAYMENT_VERIFIER' || upper === 'VERIFIER' || upper === 'SELLER') {
    bg = 'linear-gradient(135deg, #cffafe, #dbeafe)';
    color = '#155e75';
  }
  return (
    <span
      style={{
        display: 'inline-block',
        padding: '4px 10px',
        borderRadius: 999,
        fontSize: 11,
        fontWeight: 700,
        letterSpacing: '0.02em',
        background: bg,
        color,
      }}
    >
      {status}
    </span>
  );
}

export function LoadingPanel({ label: _label = '' }: { label?: string }) {
  return (
    <div
      aria-hidden="true"
      style={{
        padding: 20,
        background: 'var(--bg-secondary)',
        borderRadius: 14,
        border: '1px solid var(--border-color)',
        display: 'grid',
        gap: 10,
      }}
    >
      <div style={{ height: 18, width: '42%', borderRadius: 8, background: 'var(--bg-tertiary)', opacity: 0.7 }} />
      <div style={{ height: 14, width: '78%', borderRadius: 8, background: 'var(--bg-tertiary)', opacity: 0.55 }} />
      <div style={{ height: 14, width: '64%', borderRadius: 8, background: 'var(--bg-tertiary)', opacity: 0.45 }} />
    </div>
  );
}

export function ErrorPanel({ message }: { message: string }) {
  return (
    <div
      role="alert"
      style={{
        padding: 12,
        borderRadius: 10,
        background: 'linear-gradient(135deg, #fef2f2, #fff1f2)',
        border: '1px solid #fecdd3',
        color: '#9f1239',
        fontSize: 13.5,
        fontWeight: 600,
      }}
    >
      {message}
    </div>
  );
}

/* ---------- Floating Gemini AI Shopping Assistant Drawer (ported from ai_assistant.js) ---------- */
export function AiAssistantWidget({ onOpenProduct }: { onOpenProduct?: (slug: string) => void }) {
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [messages, setMessages] = useState<
    Array<{
      sender: 'bot' | 'user';
      text: string;
      products?: Array<{ id: string; slug: string; title_en: string; price_paise: number; brand: string }>;
    }>
  >([
    {
      sender: 'bot',
      text: 'Hello! I am your VKShop AI Store Assistant. Ask me for product recommendations, deals under a budget, or delivery options!',
    },
  ]);

  const sendPrompt = async (q: string) => {
    const trimmed = q.trim();
    if (!trimmed || busy) return;
    setMessages((prev) => [...prev, { sender: 'user', text: trimmed }]);
    setInput('');
    setBusy(true);
    const endLoading = beginGlobalLoading();
    try {
      const res = await fetch('/api/v1/ai/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: trimmed }),
      });
      const json = (await res.json()) as {
        data?: {
          reply: string;
          products?: Array<{ id: string; slug: string; title_en: string; price_paise: number; brand: string }>;
        };
      };
      setMessages((prev) => [
        ...prev,
        {
          sender: 'bot',
          text: json.data?.reply || 'Browse our Featured Products section for top deals today!',
          products: json.data?.products,
        },
      ]);
    } catch {
      setMessages((prev) => [
        ...prev,
        { sender: 'bot', text: 'I can help find trending deals across Electronics, Fashion, Home & Books!' },
      ]);
    } finally {
      endLoading();
      setBusy(false);
    }
  };

  return (
    <>
      <button
        type="button"
        id="gemini-ai-floating-btn"
        className="gemini-ai-floating-btn"
        onClick={() => setOpen((v) => !v)}
        aria-label="Open VKShop AI Shopping Assistant"
      >
        <span>✨ Ask VKShop AI</span>
      </button>

      {open && (
        <div id="gemini-ai-drawer" className="gemini-ai-drawer">
          <div className="gemini-ai-header">
            <strong style={{ fontSize: 14 }}>✨ VKShop AI Store Assistant</strong>
            <button
              type="button"
              onClick={() => setOpen(false)}
              style={{ background: 'none', border: 'none', color: '#fff', fontSize: 20, cursor: 'pointer', lineHeight: 1 }}
            >
              ×
            </button>
          </div>

          <div className="gemini-ai-body">
            {messages.map((m, idx) => (
              <div key={idx} className={`gemini-msg ${m.sender}`}>
                <div style={{ whiteSpace: 'pre-wrap' }}>{m.text.replace(/\*\*/g, '').replace(/^###\s*/gm, '')}</div>
                {m.products && m.products.length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 5, marginTop: 8 }}>
                    {m.products.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => {
                          if (onOpenProduct) onOpenProduct(p.slug);
                          setOpen(false);
                        }}
                        style={{
                          textAlign: 'left',
                          padding: '6px 9px',
                          borderRadius: 8,
                          border: '1px solid var(--border-color)',
                          background: 'var(--bg-tertiary)',
                          color: 'var(--primary)',
                          cursor: 'pointer',
                          fontSize: 12,
                          fontWeight: 700,
                        }}
                      >
                        {p.title_en} — {formatINR(p.price_paise)} →
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ))}
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <button type="button" className="gemini-ai-badge-btn" onClick={() => sendPrompt('Top deals under 2000')}>
                🔥 Deals under ₹2,000
              </button>
              <button type="button" className="gemini-ai-badge-btn" onClick={() => sendPrompt('Best electronics')}>
                📱 Electronics
              </button>
              <button type="button" className="gemini-ai-badge-btn" onClick={() => sendPrompt('Traditional gifts')}>
                🎁 Heritage Gifts
              </button>
            </div>
          </div>

          <form
            className="gemini-ai-footer"
            onSubmit={(e) => {
              e.preventDefault();
              sendPrompt(input);
            }}
          >
            <input
              className="gemini-ai-input"
              placeholder="Ask AI (e.g. best deals under 5000)..."
              value={input}
              onChange={(e) => setInput(e.target.value)}
            />
            <button type="submit" className="gemini-ai-send" disabled={busy}>
              {busy ? '...' : 'Send'}
            </button>
          </form>
        </div>
      )}
    </>
  );
}

export interface UnifiedUserPayload {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  storeId?: string | null;
  storeStatus?: string;
  permissions?: string[];
  mustChangePassword?: boolean;
}

/**
 * Mandatory New Password Screen shown immediately after logging in with an Admin-issued one-time WhatsApp temporary password.
 * Applies to ALL roles & portals (Customer, Seller, Verifier, Sub-Admin, Admin, Super Admin).
 */
export function ForcePasswordChangePage({
  userEmail,
  userName,
  userRole,
  onPasswordUpdated,
  onLogout,
}: {
  userEmail: string;
  userName?: string;
  userRole?: string;
  onPasswordUpdated: (data: { user: UnifiedUserPayload; token: string; redirectTo: string }) => void;
  onLogout?: () => void;
}) {
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPass, setShowPass] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (newPassword.length < 8) {
      setError('New password must be at least 8 characters long.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setError('New password and Confirm password do not match.');
      return;
    }
    setBusy(true);
    const endLoading = beginGlobalLoading();
    try {
      const res = await vkRawFetch('/api/v1/auth/force-change-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ newPassword }),
      });
      const json = (await res.json()) as {
        ok: boolean;
        data?: { passwordUpdated: boolean; user: UnifiedUserPayload; token: string; redirectTo: string };
        error?: { message?: string };
      };
      if (!res.ok || !json.ok || !json.data) {
        throw new Error(json.error?.message || 'Unable to update password');
      }
      saveSessionToken(json.data.token, {
        ...json.data.user,
        sub: json.data.user.id,
      });
      onPasswordUpdated({
        user: json.data.user,
        token: json.data.token,
        redirectTo: json.data.redirectTo,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to update password');
    } finally {
      endLoading();
      setBusy(false);
    }
  };

  return (
    <div className="vk-auth-shell">
      <div className="vk-auth-mobile-hero">
        <div className="vk-auth-mobile-logo-ring">
          <img src={getLogoUrl()} alt="VKSHOP" />
        </div>
        <div className="vk-wordmark" style={{ fontSize: 24, marginTop: 10 }}>VKSHOP</div>
        <p className="vk-auth-mobile-sub">Set your new password to continue</p>
      </div>

      <div className="vk-auth-grid">
        <div className="vk-auth-showcase">
          <div>
            <VkLogo size={52} subtitle="Account Security Check" />
            <h1>Create New Password</h1>
            <p>
              You signed in using a one-time temporary WhatsApp password. Choose your own permanent password to unlock your account.
            </p>
          </div>
          <div className="vk-auth-highlights">
            <div className="vk-auth-highlight-item">
              <span>🔐</span>
              <div>
                <strong>One-Time Temp Password Completed</strong>
                <small>All roles require a fresh personal password before accessing features</small>
              </div>
            </div>
          </div>
        </div>

        <div className="vk-auth-card">
          <h2 style={{ marginTop: 0, marginBottom: 6, fontSize: 22 }}>Set Permanent Password</h2>
          <p style={{ marginTop: 0, color: 'var(--text-secondary)', fontSize: 13.5 }}>
            Signed in as <strong>{userName || userEmail}</strong> {userRole ? `(${userRole.replace('_', ' ')})` : ''}
          </p>

          {error && <div style={{ marginBottom: 14 }}><ErrorPanel message={error} /></div>}

          <form onSubmit={(e) => void handleSubmit(e)}>
            <div className="vk-input-group">
              <label>New Password (min 8 characters) *</label>
              <div className="vk-input-pass-wrap">
                <input
                  type={showPass ? 'text' : 'password'}
                  minLength={8}
                  required
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  placeholder="Enter new strong password"
                />
                <button
                  type="button"
                  className="vk-pass-eye"
                  onClick={() => setShowPass((v) => !v)}
                  aria-label="Toggle password visibility"
                >
                  {showPass ? '🙈' : '👁️'}
                </button>
              </div>
            </div>

            <div className="vk-input-group">
              <label>Confirm New Password *</label>
              <input
                type={showPass ? 'text' : 'password'}
                minLength={8}
                required
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                placeholder="Re-enter new password"
              />
            </div>

            <button type="submit" className="vk-btn-google vk-auth-submit" disabled={busy}>
              {busy ? 'Saving New Password...' : 'Save New Password & Continue'}
            </button>

            {onLogout && (
              <div style={{ marginTop: 14, textAlign: 'center' }}>
                <button
                  type="button"
                  onClick={onLogout}
                  style={{ background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer', fontSize: 13 }}
                >
                  Sign out &amp; switch account
                </button>
              </div>
            )}
          </form>
        </div>
      </div>
    </div>
  );
}

/**
 * Unified Role-Based Login + VKShop Customer/Seller KYC Registration Page.
 */
export function UnifiedAuthPage({
  portalContext,
  superAdminExists,
  onAuthenticated,
  onCancel,
}: {
  portalContext: 'storefront' | 'admin' | 'verifier';
  superAdminExists: boolean;
  onAuthenticated: (data: { user: UnifiedUserPayload; token: string; redirectTo: string }) => void;
  onCancel?: () => void;
}) {
  const [mode, setModeState] = useState<'login' | 'register' | 'reset' | 'bootstrap'>(
    !superAdminExists && portalContext === 'admin' ? 'bootstrap' : 'login'
  );
  const [regRole, setRegRole] = useState<'customer' | 'seller'>('customer');
  const [showPass, setShowPass] = useState(false);
  const [showRegAddress, setShowRegAddress] = useState(true);
  const [needMfa, setNeedMfa] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [pendingTempAuth, setPendingTempAuth] = useState<{
    user: UnifiedUserPayload;
    token: string;
    redirectTo: string;
  } | null>(null);

  const setMode = (nextMode: 'login' | 'register' | 'reset' | 'bootstrap') => {
    setModeState(nextMode);
    if (nextMode === 'register' || nextMode === 'reset') {
      try {
        window.history.pushState({ ...(window.history.state || {}), vkAuthMode: nextMode }, '');
      } catch {
        // ignore
      }
    }
  };

  useEffect(() => {
    const onPop = (ev: PopStateEvent) => {
      const m = (ev.state as { vkAuthMode?: string } | null)?.vkAuthMode;
      if (m === 'register' || m === 'reset' || m === 'bootstrap') {
        setModeState(m);
      } else if (mode !== 'login' && !(!superAdminExists && portalContext === 'admin')) {
        setModeState('login');
        setError(null);
      }
    };
    const onHwBack = (ev: Event) => {
      if (mode === 'register' || mode === 'reset') {
        ev.preventDefault();
        window.history.back();
        setModeState('login');
        setError(null);
      }
    };
    window.addEventListener('popstate', onPop);
    window.addEventListener('vk-hardware-back', onHwBack);
    return () => {
      window.removeEventListener('popstate', onPop);
      window.removeEventListener('vk-hardware-back', onHwBack);
    };
  }, [mode, portalContext, superAdminExists]);

  const handleLoginSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setInfo(null);
    const fd = new FormData(e.currentTarget);

    const endLoading = beginGlobalLoading();
    try {
      const res = await vkRawFetch('/api/v1/auth/unified-login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          identifier: String(fd.get('email') || ''),
          password: String(fd.get('password') || ''),
          totpCode: String(fd.get('totpCode') || '').trim() || undefined,
        }),
      });
      const json = (await res.json()) as {
        ok: boolean;
        data?: { user: UnifiedUserPayload; token: string; redirectTo: string };
        error?: { code?: string; message?: string };
      };
      if (!res.ok || !json.ok || !json.data) {
        if (json.error?.code === 'MFA_REQUIRED') setNeedMfa(true);
        throw new Error(json.error?.message || 'Sign in failed');
      }
      saveSessionToken(json.data.token, {
        ...json.data.user,
        sub: json.data.user.id,
      });
      if (json.data.user.mustChangePassword) {
        setPendingTempAuth(json.data);
        return;
      }
      onAuthenticated(json.data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign in failed');
    } finally {
      endLoading();
      setBusy(false);
    }
  };

  const handleRegisterSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const fd = new FormData(e.currentTarget);
    const pass = String(fd.get('password') || '');
    const confirmPass = String(fd.get('confirm_password') || '');
    if (confirmPass && pass !== confirmPass) {
      setBusy(false);
      setError('Password and Confirm Password do not match.');
      return;
    }

    const endLoading = beginGlobalLoading();
    try {
      if (regRole === 'seller') {
        const res = await vkRawFetch('/api/v1/sellers/register', {
          method: 'POST',
          body: fd,
        });
        const json = (await res.json()) as {
          ok: boolean;
          data?: { storeId: string; storeName: string; status: string; token: string };
          error?: { message?: string };
        };
        if (!res.ok || !json.ok || !json.data) {
          throw new Error(json.error?.message || 'Seller registration failed');
        }
        const regUser: UnifiedUserPayload = {
          id: json.data.storeId,
          name: json.data.storeName,
          email: String(fd.get('email') || ''),
          role: 'seller',
          storeId: json.data.storeId,
          storeStatus: json.data.status,
        };
        saveSessionToken(json.data.token, { ...regUser, sub: regUser.id });
        onAuthenticated({
          user: regUser,
          token: json.data.token,
          redirectTo: '/?view=seller',
        });
        return;
      }

      const res = await vkRawFetch('/api/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: String(fd.get('username') || '').trim() || undefined,
          fullName: String(fd.get('fullName') || fd.get('username') || '').trim(),
          email: String(fd.get('email') || ''),
          phone: String(fd.get('contact_number') || fd.get('phone') || '').trim() || undefined,
          password: pass,
          address: {
            doorNo: String(fd.get('door_no') || ''),
            street: String(fd.get('street') || ''),
            villageCity: String(fd.get('village_city') || ''),
            postName: String(fd.get('post_name') || ''),
            talukName: String(fd.get('taluk_name') || ''),
            district: String(fd.get('district') || ''),
            state: String(fd.get('state') || ''),
            country: String(fd.get('country') || 'India'),
            postalCode: String(fd.get('pin_code') || ''),
            landmark: String(fd.get('landmark') || ''),
            contactNumber: String(fd.get('contact_number') || ''),
          },
        }),
      });
      const json = (await res.json()) as {
        ok: boolean;
        data?: { user: { id: string; fullName: string; email: string; role: 'customer' }; token: string };
        error?: { message?: string };
      };
      if (!res.ok || !json.ok || !json.data) {
        throw new Error(json.error?.message || 'Registration failed');
      }
      const custUser: UnifiedUserPayload = {
        id: json.data.user.id,
        name: json.data.user.fullName,
        email: json.data.user.email,
        role: 'customer',
      };
      saveSessionToken(json.data.token, { ...custUser, sub: custUser.id });
      onAuthenticated({
        user: custUser,
        token: json.data.token,
        redirectTo: '/',
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Registration failed');
    } finally {
      endLoading();
      setBusy(false);
    }
  };

  const handleBootstrapSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const endLoading = beginGlobalLoading();
    const fd = new FormData(e.currentTarget);
    try {
      const res = await vkRawFetch('/api/v1/auth/staff/bootstrap', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: String(fd.get('name') || ''),
          email: String(fd.get('email') || ''),
          password: String(fd.get('password') || ''),
        }),
      });
      const json = (await res.json()) as {
        ok: boolean;
        data?: { user: UnifiedUserPayload; token: string };
        error?: { message?: string };
      };
      if (!res.ok || !json.ok || !json.data) {
        throw new Error(json.error?.message || 'Bootstrap failed');
      }
      saveSessionToken(json.data.token, { ...json.data.user, sub: json.data.user.id });
      onAuthenticated({
        user: json.data.user,
        token: json.data.token,
        redirectTo: '/admin/',
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Bootstrap failed');
    } finally {
      endLoading();
      setBusy(false);
    }
  };

  const handleResetRequest = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const endLoading = beginGlobalLoading();
    const fd = new FormData(e.currentTarget);
    try {
      const res = await vkRawFetch('/api/v1/auth/password-reset/request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          identifier: String(fd.get('identifier') || fd.get('email') || ''),
          phone: String(fd.get('phone') || '').trim() || undefined,
        }),
      });
      const json = (await res.json()) as { ok?: boolean; data?: { message?: string }; error?: { message?: string } };
      if (!res.ok || !json.ok) {
        throw new Error(json.error?.message || 'Reset request failed');
      }
      setInfo(
        json.data?.message ||
          'Reset request submitted. Admin will send a one-time temporary password to your WhatsApp number.'
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Reset request failed');
    } finally {
      endLoading();
      setBusy(false);
    }
  };

  const showcaseTitle =
    mode === 'register'
      ? regRole === 'seller'
        ? 'Open your Seller Store'
        : 'Create your account'
      : mode === 'reset'
        ? 'Account recovery'
        : mode === 'bootstrap'
          ? 'Admin setup'
          : 'Sign in';

  const showcaseSubtitle =
    mode === 'register'
      ? regRole === 'seller'
        ? 'Complete KYC once to list products, accept UPI & COD orders, and track payouts live.'
        : 'Save delivery addresses, sync your cart across devices, and track orders in real time.'
      : mode === 'reset'
        ? 'Enter your username or email to request a one-time temporary password on WhatsApp from Admin.'
        : 'Sign in with your username or email to continue to your VKSHOP account.';

  if (pendingTempAuth) {
    return (
      <ForcePasswordChangePage
        userEmail={pendingTempAuth.user.email}
        userName={pendingTempAuth.user.name}
        userRole={pendingTempAuth.user.role}
        onPasswordUpdated={(updated) => {
          setPendingTempAuth(null);
          onAuthenticated(updated);
        }}
        onLogout={() => {
          clearSessionToken();
          setPendingTempAuth(null);
          void vkRawFetch('/api/v1/auth/logout', { method: 'POST' }).catch(() => {});
        }}
      />
    );
  }

  return (
    <div className="vk-auth-shell">
      {/* Dedicated Mobile / App Header (hidden on desktop) */}
      <div className="vk-auth-mobile-hero">
        {onCancel && (
          <button type="button" className="vk-auth-mobile-back" onClick={onCancel} aria-label="Back to Store">
            ← Shop
          </button>
        )}
        <div className="vk-auth-mobile-logo-ring">
          <img src={getLogoUrl()} alt="VKSHOP" />
        </div>
        <div className="vk-wordmark" style={{ fontSize: 24, marginTop: 10 }}>VKSHOP</div>
        <p className="vk-auth-mobile-sub">{showcaseTitle} to continue</p>
      </div>

      <div className="vk-auth-grid">
        <div className="vk-auth-showcase">
          <div>
            <VkLogo size={52} subtitle="India's Smart Marketplace" />
            <h1>{showcaseTitle}</h1>
            <p>{showcaseSubtitle}</p>
          </div>

          <div className="vk-auth-highlights">
            <div className="vk-auth-highlight-item">
              <span>🛍️</span>
              <div>
                <strong>Shop Verified Stores</strong>
                <small>Curated products with live delivery availability</small>
              </div>
            </div>
            <div className="vk-auth-highlight-item">
              <span>⚡</span>
              <div>
                <strong>Instant UPI &amp; COD Checkout</strong>
                <small>Wallet balance, rewards &amp; live order invoices</small>
              </div>
            </div>
            <div className="vk-auth-highlight-item">
              <span>🏪</span>
              <div>
                <strong>Single Sign-In for All Portals</strong>
                <small>Customers, Sellers &amp; Staff seamlessly routed</small>
              </div>
            </div>
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12.5, color: 'var(--text-secondary)', borderTop: '1px solid var(--border-color)', paddingTop: 14 }}>
            <span>🇮🇳 INR (₹) • English &amp; தமிழ்</span>
            {onCancel && (
              <button
                type="button"
                onClick={onCancel}
                style={{ background: 'none', border: 'none', color: '#0b57d0', cursor: 'pointer', fontWeight: 700, padding: 0 }}
              >
                ← Back to Store
              </button>
            )}
          </div>
        </div>

        <div className="vk-auth-card">
          <div className="vk-auth-tabs-row">
            <div className="vk-auth-tabs" role="tablist">
              <button
                type="button"
                className={`vk-auth-tab ${mode === 'login' ? 'active' : ''}`}
                onClick={() => { setMode('login'); setError(null); setInfo(null); }}
              >
                Sign In
              </button>
              <button
                type="button"
                className={`vk-auth-tab ${mode === 'register' ? 'active' : ''}`}
                onClick={() => { setMode('register'); setError(null); setInfo(null); }}
              >
                Create Account
              </button>
              {!superAdminExists && (
                <button
                  type="button"
                  className={`vk-auth-tab ${mode === 'bootstrap' ? 'active' : ''}`}
                  onClick={() => { setMode('bootstrap'); setError(null); }}
                >
                  Admin Setup
                </button>
              )}
            </div>
          </div>

          {error && <ErrorPanel message={error} />}
          {info && (
            <div style={{ padding: 12, borderRadius: 12, background: '#ecfdf5', color: '#065f46', fontSize: 13.5, fontWeight: 600, border: '1px solid #a7f3d0' }}>
              {info}
            </div>
          )}

          {mode === 'login' && (
            <form onSubmit={handleLoginSubmit} style={{ marginTop: 4 }}>
              <div className="vk-input-group">
                <label>Username or Email</label>
                <input name="email" type="text" required placeholder="Enter username or email" autoComplete="username" />
              </div>
              <div className="vk-input-group">
                <label>Password</label>
                <div className="vk-input-pass-wrap">
                  <input
                    name="password"
                    type={showPass ? 'text' : 'password'}
                    required
                    placeholder="Enter password"
                    autoComplete="current-password"
                  />
                  <button
                    type="button"
                    className="vk-pass-eye"
                    onClick={() => setShowPass((v) => !v)}
                    aria-label={showPass ? 'Hide password' : 'Show password'}
                    title={showPass ? 'Hide password' : 'Show password'}
                  >
                    {showPass ? '🙈' : '👁️'}
                  </button>
                </div>
              </div>
              {needMfa && (
                <div className="vk-input-group">
                  <label>Authenticator Code (6 digits)</label>
                  <input name="totpCode" pattern="[0-9]{6}" maxLength={6} required placeholder="123456" />
                </div>
              )}

              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 18, fontSize: 13 }}>
                <button
                  type="button"
                  onClick={() => setMode('reset')}
                  style={{ background: 'none', border: 'none', color: '#0b57d0', cursor: 'pointer', padding: 0, fontWeight: 600 }}
                >
                  Forgot password?
                </button>
                <button
                  type="button"
                  onClick={() => setNeedMfa((v) => !v)}
                  style={{ background: 'none', border: 'none', color: 'var(--text-secondary)', cursor: 'pointer', padding: 0, fontWeight: 500 }}
                >
                  {needMfa ? 'Hide MFA' : 'MFA Code'}
                </button>
              </div>

              <button type="submit" className="vk-btn-google vk-auth-submit" disabled={busy}>
                {busy ? 'Signing in...' : 'Sign In →'}
              </button>

              <div className="vk-auth-switch-hint">
                <span>New to VKSHOP?</span>
                <button
                  type="button"
                  onClick={() => { setMode('register'); setError(null); }}
                  style={{ background: 'none', border: 'none', color: '#0b57d0', cursor: 'pointer', fontWeight: 700, fontSize: 13.5, padding: 0 }}
                >
                  Create an account
                </button>
              </div>
            </form>
          )}

          {mode === 'register' && (
            <form onSubmit={handleRegisterSubmit}>
              <div className="vk-g-role-picker">
                <button
                  type="button"
                  className={`vk-g-role-btn ${regRole === 'customer' ? 'active' : ''}`}
                  onClick={() => setRegRole('customer')}
                >
                  <div style={{ fontWeight: 700, fontSize: 13.5 }}>🛍️ Shopper Account</div>
                  <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 2 }}>Buy products, save addresses &amp; track orders</div>
                </button>
                <button
                  type="button"
                  className={`vk-g-role-btn ${regRole === 'seller' ? 'active' : ''}`}
                  onClick={() => setRegRole('seller')}
                >
                  <div style={{ fontWeight: 700, fontSize: 13.5 }}>🏪 Seller Store (KYC)</div>
                  <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 2 }}>List catalog, UPI payouts &amp; dispatch orders</div>
                </button>
              </div>

              <div className="vk-grid-2">
                <div className="vk-input-group">
                  <label>Username *</label>
                  <input name="username" required placeholder="Choose a username" />
                </div>
                <div className="vk-input-group">
                  <label>{regRole === 'seller' ? 'Store Name *' : 'Full Name *'}</label>
                  <input name={regRole === 'seller' ? 'storeName' : 'fullName'} required placeholder={regRole === 'seller' ? 'My Store' : 'Arun Kumar'} />
                </div>
              </div>
              <div className="vk-input-group">
                <label>Email Address *</label>
                <input name="email" type="email" required placeholder="you@gmail.com" />
              </div>
              <div className="vk-grid-2">
                <div className="vk-input-group">
                  <label>Password (min 8 chars) *</label>
                  <div className="vk-input-pass-wrap">
                    <input name="password" type={showPass ? 'text' : 'password'} minLength={8} required placeholder="At least 8 chars" />
                    <button
                      type="button"
                      className="vk-pass-eye"
                      onClick={() => setShowPass((v) => !v)}
                      aria-label="Toggle password visibility"
                    >
                      {showPass ? '🙈' : '👁️'}
                    </button>
                  </div>
                </div>
                <div className="vk-input-group">
                  <label>Confirm Password *</label>
                  <input name="confirm_password" type={showPass ? 'text' : 'password'} minLength={8} required placeholder="Re-enter password" />
                </div>
              </div>

              {regRole === 'customer' ? (
                <div style={{ borderTop: '1px solid var(--border-color)', paddingTop: 10, marginTop: 6 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                    <span style={{ fontWeight: 700, fontSize: 13 }}>📍 Primary Delivery Address (CID) — Default at Checkout</span>
                    <button
                      type="button"
                      onClick={() => setShowRegAddress((v) => !v)}
                      style={{ background: 'none', border: 'none', color: '#0b57d0', fontWeight: 600, fontSize: 12.5, cursor: 'pointer', padding: 0 }}
                    >
                      {showRegAddress ? 'Collapse ▲' : '+ Add Address Now ▼'}
                    </button>
                  </div>
                  {showRegAddress && (
                    <div className="vk-grid-2">
                      <div className="vk-input-group"><label>Door No</label><input name="door_no" placeholder="e.g. 4B" /></div>
                      <div className="vk-input-group"><label>Street</label><input name="street" placeholder="e.g. MG Road" /></div>
                      <div className="vk-input-group"><label>Village/City name</label><input name="village_city" placeholder="e.g. Chennai" /></div>
                      <div className="vk-input-group"><label>Post name</label><input name="post_name" placeholder="e.g. Anna Salai PO" /></div>
                      <div className="vk-input-group"><label>Taluk name</label><input name="taluk_name" placeholder="e.g. Egmore" /></div>
                      <div className="vk-input-group"><label>District</label><input name="district" placeholder="e.g. Chennai" /></div>
                      <div className="vk-input-group"><label>State</label><input name="state" placeholder="e.g. Tamil Nadu" /></div>
                      <div className="vk-input-group"><label>Country</label><input name="country" defaultValue="India" /></div>
                      <div className="vk-input-group"><label>Pin code</label><input name="pin_code" placeholder="e.g. 600001" /></div>
                      <div className="vk-input-group"><label>Nearby Landmark</label><input name="landmark" placeholder="Near Metro Station" /></div>
                      <div className="vk-input-group"><label>Contact Number</label><input name="contact_number" placeholder="9876543210" /></div>
                    </div>
                  )}
                </div>
              ) : (
                <div style={{ borderTop: '1px solid var(--border-color)', paddingTop: 12, marginTop: 8 }}>
                  <div style={{ fontWeight: 700, fontSize: 13.5, marginBottom: 8 }}>Seller Verification &amp; Payment Details (KYC)</div>
                  <div className="vk-grid-2">
                    <div className="vk-input-group">
                      <label>Seller Contact Phone *</label>
                      <input name="store_contact" required placeholder="10-digit mobile number" />
                    </div>
                    <div className="vk-input-group">
                      <label>Payment Receiving UPI ID *</label>
                      <input name="upi_id" required placeholder="yourname@upi" />
                    </div>
                  </div>
                  <div className="vk-grid-2">
                    <div className="vk-input-group">
                      <label>Aadhaar Number (12 digits) *</label>
                      <input name="aadhaar_number" required placeholder="Enter 12-digit Aadhaar Number" />
                    </div>
                    <div className="vk-input-group">
                      <label>Upload UPI QR Code (Optional)</label>
                      <input name="qr_code" type="file" accept="image/*" />
                    </div>
                    <div className="vk-input-group">
                      <label>Aadhaar Card Front *</label>
                      <input name="aadhaar_front" type="file" accept="image/*" required />
                    </div>
                    <div className="vk-input-group">
                      <label>Aadhaar Card Back *</label>
                      <input name="aadhaar_back" type="file" accept="image/*" required />
                    </div>
                    <div className="vk-input-group">
                      <label>Upload Seller Photo *</label>
                      <input name="photo" type="file" accept="image/*" required />
                    </div>
                    <div className="vk-input-group">
                      <label>Upload Signature *</label>
                      <input name="signature" type="file" accept="image/*" required />
                    </div>
                    <div className="vk-input-group">
                      <label>Store Picture / Logo (Optional — defaults to VKSHOP logo)</label>
                      <input name="store_logo" type="file" accept="image/*" />
                    </div>
                  </div>
                  <div
                    style={{
                      border: '1px solid #fecaca',
                      borderRadius: 12,
                      padding: 10,
                      background: 'var(--bg-tertiary)',
                      marginBottom: 10,
                      fontSize: 12,
                    }}
                  >
                    <strong style={{ color: 'var(--danger)' }}>Legal Agreement:</strong>
                    <p style={{ margin: '4px 0 6px', color: 'var(--text-secondary)' }}>
                      If you do not fulfill orders, collect money outside platform rules, or refuse commission, legal proceedings will be initiated against your registered address and phone number.
                    </p>
                    <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, cursor: 'pointer' }}>
                      <input type="checkbox" name="agreed" required />
                      <span>I read and agree to the consequences of the legal agreement</span>
                    </label>
                  </div>
                </div>
              )}

              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 14, flexWrap: 'wrap', gap: 10 }}>
                <button
                  type="button"
                  onClick={() => { setMode('login'); setError(null); }}
                  style={{ background: 'none', border: 'none', color: '#0b57d0', cursor: 'pointer', fontWeight: 600, fontSize: 13.5, padding: 0 }}
                >
                  Sign in instead
                </button>
                <button type="submit" className="vk-btn-google" disabled={busy}>
                  {busy ? 'Creating Account...' : 'Create account'}
                </button>
              </div>
            </form>
          )}

          {mode === 'bootstrap' && !superAdminExists && (
            <form onSubmit={handleBootstrapSubmit}>
              <div className="vk-input-group">
                <label>Super Admin Name *</label>
                <input name="name" required defaultValue="VKSHOP Super Admin" />
              </div>
              <div className="vk-input-group">
                <label>Super Admin Email *</label>
                <input name="email" type="email" required placeholder="admin@vkshop.in" />
              </div>
              <div className="vk-input-group">
                <label>Password (min 10 characters) *</label>
                <input name="password" type="password" minLength={10} required />
              </div>
              <button type="submit" className="vk-btn-google" style={{ width: '100%' }} disabled={busy}>
                {busy ? 'Initializing...' : 'Create Initial Super Admin'}
              </button>
            </form>
          )}

          {mode === 'reset' && (
            <form onSubmit={handleResetRequest}>
              <div className="vk-input-group">
                <label>Username, Email, or Mobile Number *</label>
                <input name="identifier" type="text" required placeholder="you@example.com or username" />
              </div>
              <div className="vk-input-group">
                <label>WhatsApp Mobile Number (for temporary password delivery)</label>
                <input name="phone" type="tel" placeholder="10-digit WhatsApp number (optional if saved)" />
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 14, flexWrap: 'wrap', gap: 10 }}>
                <button
                  type="button"
                  onClick={() => setMode('login')}
                  style={{ background: 'none', border: 'none', color: '#0b57d0', cursor: 'pointer', fontWeight: 600, padding: 0 }}
                >
                  ← Back to Sign in
                </button>
                <button type="submit" className="vk-btn-google" disabled={busy}>
                  {busy ? 'Requesting...' : 'Request WhatsApp Temp Password'}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>

      <div className="vk-auth-footer">
        <span>© {new Date().getFullYear()} VKSHOP India</span>
        <div style={{ display: 'flex', gap: 18 }}>
          <span>Help</span>
          <span>Privacy</span>
          <span>Terms</span>
        </div>
      </div>
    </div>
  );
}
