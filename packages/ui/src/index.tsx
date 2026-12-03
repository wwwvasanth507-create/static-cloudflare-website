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

  const toggleTheme = () => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'));

  return <ThemeContext.Provider value={{ theme, toggleTheme }}>{children}</ThemeContext.Provider>;
}

export function useTheme() {
  return useContext(ThemeContext);
}

export function getSessionToken(): string | null {
  try {
    return sessionStorage.getItem('vkshop_token');
  } catch {
    return null;
  }
}

export function saveSessionToken(token: string | null | undefined): void {
  if (!token) return;
  try {
    sessionStorage.setItem('vkshop_token', token);
  } catch {
    // ignore
  }
}

export function clearSessionToken(): void {
  try {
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

export function GlobalLoadingIndicator({ forceShow = false, label = 'Loading...' }: { forceShow?: boolean; label?: string }) {
  const isNetworkLoading = useGlobalLoading();
  if (!isNetworkLoading && !forceShow) return null;
  return (
    <>
      <div className="vk-global-loading-bar" aria-hidden="true" />
      <div className="vk-global-loading-pill" role="status" aria-live="polite">
        <span className="vk-spinner vk-spinner-sm" />
        <span>{label}</span>
      </div>
    </>
  );
}

export async function vkApiFetch<T>(url: string, opts?: RequestInit): Promise<T> {
  const endLoading = beginGlobalLoading();
  try {
    const token = getSessionToken();
    const headers = new Headers(opts?.headers);
    if (token && !headers.has('Authorization')) {
      headers.set('Authorization', `Bearer ${token}`);
    }
    const res = await fetch(url, { credentials: 'include', ...opts, headers });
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
  } finally {
    endLoading();
  }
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
    const t1 = setTimeout(() => setFading(true), 1050);
    const t2 = setTimeout(() => setVisible(false), 1500);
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

export function LoadingPanel({ label = 'Loading...' }: { label?: string }) {
  return (
    <div
      role="status"
      aria-live="polite"
      style={{
        padding: 28,
        textAlign: 'center',
        color: 'var(--text-secondary)',
        background: 'var(--bg-secondary)',
        borderRadius: 14,
        border: '1px solid var(--border-color)',
        boxShadow: 'var(--shadow-sm)',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 10,
        fontWeight: 600,
      }}
    >
      <span className="vk-spinner" />
      <span>{label}</span>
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
  const [mode, setMode] = useState<'login' | 'register' | 'reset' | 'bootstrap'>(
    !superAdminExists && portalContext === 'admin' ? 'bootstrap' : 'login'
  );
  const [regRole, setRegRole] = useState<'customer' | 'seller'>('customer');
  const [needMfa, setNeedMfa] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  const handleLoginSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setInfo(null);
    const fd = new FormData(e.currentTarget);

    const endLoading = beginGlobalLoading();
    try {
      const res = await fetch('/api/v1/auth/unified-login', {
        method: 'POST',
        credentials: 'include',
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
      saveSessionToken(json.data.token);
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
        const res = await fetch('/api/v1/sellers/register', {
          method: 'POST',
          credentials: 'include',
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
        saveSessionToken(json.data.token);
        onAuthenticated({
          user: {
            id: json.data.storeId,
            name: json.data.storeName,
            email: String(fd.get('email') || ''),
            role: 'seller',
            storeId: json.data.storeId,
            storeStatus: json.data.status,
          },
          token: json.data.token,
          redirectTo: '/?view=seller',
        });
        return;
      }

      const res = await fetch('/api/v1/auth/register', {
        method: 'POST',
        credentials: 'include',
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
      saveSessionToken(json.data.token);
      onAuthenticated({
        user: {
          id: json.data.user.id,
          name: json.data.user.fullName,
          email: json.data.user.email,
          role: 'customer',
        },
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
      const res = await fetch('/api/v1/auth/staff/bootstrap', {
        method: 'POST',
        credentials: 'include',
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
      saveSessionToken(json.data.token);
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
      const res = await fetch('/api/v1/auth/password-reset/request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: String(fd.get('email') || '') }),
      });
      const json = (await res.json()) as { data?: { message?: string } };
      setInfo(json.data?.message || 'If your email exists, reset instructions have been issued.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Reset request failed');
    } finally {
      endLoading();
      setBusy(false);
    }
  };

  return (
    <div className="vk-auth-shell">
      <div className="vk-auth-grid">
        <div className="vk-auth-showcase">
          <div>
            <VkLogo size={54} lightText subtitle="Unified Cloudflare Edge Identity" />
            <h1>Sign In to VKSHOP</h1>
            <p>
              Enter your Username or Email and Password. Our edge gateway automatically routes Customers, Sellers, Verifiers, Sub-Admins, and Super Admin to their exact dashboard.
            </p>
          </div>

          <div className="vk-role-cards">
            <div className="vk-role-chip">
              <span><span className="vk-role-dot" style={{ background: '#06b6d4' }} /><strong>Customers</strong></span>
              <span style={{ color: '#93c5fd' }}>Storefront, Wallet &amp; Orders → /</span>
            </div>
            <div className="vk-role-chip">
              <span><span className="vk-role-dot" style={{ background: '#10b981' }} /><strong>Sellers (KYC Verified)</strong></span>
              <span style={{ color: '#6ee7b7' }}>Seller Portal &amp; Catalog → /?view=seller</span>
            </div>
            <div className="vk-role-chip">
              <span><span className="vk-role-dot" style={{ background: '#ec4899' }} /><strong>Payment Verifiers</strong></span>
              <span style={{ color: '#f9a8d4' }}>Live UPI Queue → /verifier/</span>
            </div>
            <div className="vk-role-chip">
              <span><span className="vk-role-dot" style={{ background: '#f59e0b' }} /><strong>Super Admin &amp; Sub-Admins</strong></span>
              <span style={{ color: '#fcd34d' }}>Admin Control Center → /admin/</span>
            </div>
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12.5, color: '#94a3b8' }}>
            <span>🇮🇳 INR (₹) • Asia/Kolkata • English &amp; Tamil</span>
            {onCancel && (
              <button
                type="button"
                onClick={onCancel}
                style={{ background: 'none', border: 'none', color: '#38bdf8', cursor: 'pointer', fontWeight: 700 }}
              >
                ← Back to VKSHOP
              </button>
            )}
          </div>
        </div>

        <div className="vk-auth-card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <VkLogo size={36} subtitle="Single Sign-On" />
            <span
              style={{
                fontSize: 11,
                fontWeight: 700,
                padding: '4px 10px',
                borderRadius: 999,
                background: 'var(--primary-light)',
                color: 'var(--primary)',
              }}
            >
              Serverless Edge Auth
            </span>
          </div>

          <div className="vk-auth-tabs" role="tablist">
            <button
              type="button"
              className={`vk-auth-tab ${mode === 'login' ? 'active' : ''}`}
              onClick={() => { setMode('login'); setError(null); }}
            >
              Sign In
            </button>
            <button
              type="button"
              className={`vk-auth-tab ${mode === 'register' ? 'active' : ''}`}
              onClick={() => { setMode('register'); setError(null); }}
            >
              Create Account
            </button>
            {!superAdminExists && (
              <button
                type="button"
                className={`vk-auth-tab ${mode === 'bootstrap' ? 'active' : ''}`}
                onClick={() => { setMode('bootstrap'); setError(null); }}
              >
                Setup Admin
              </button>
            )}
          </div>

          {error && <ErrorPanel message={error} />}
          {info && (
            <div style={{ padding: 12, borderRadius: 10, background: '#ecfdf5', color: '#065f46', fontSize: 13.5, fontWeight: 600 }}>
              {info}
            </div>
          )}

          {mode === 'login' && (
            <form onSubmit={handleLoginSubmit}>
              <div className="vk-input-group">
                <label>Username or Email</label>
                <input name="email" type="text" required placeholder="Enter your username or email" autoComplete="username" />
              </div>
              <div className="vk-input-group">
                <label>Password</label>
                <input name="password" type="password" required placeholder="••••••••" autoComplete="current-password" />
              </div>
              {needMfa && (
                <div className="vk-input-group">
                  <label>Authenticator TOTP Code (6 digits)</label>
                  <input name="totpCode" pattern="[0-9]{6}" maxLength={6} required placeholder="123456" />
                </div>
              )}
              <button type="submit" className="vk-btn-grad" style={{ width: '100%' }} disabled={busy}>
                {busy ? 'Signing In...' : 'Sign In'}
              </button>
              <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 12, fontSize: 12.5 }}>
                <button
                  type="button"
                  onClick={() => setMode('reset')}
                  style={{ background: 'none', border: 'none', color: 'var(--primary)', cursor: 'pointer', padding: 0, fontWeight: 600 }}
                >
                  Forgot password?
                </button>
                <button
                  type="button"
                  onClick={() => setNeedMfa((v) => !v)}
                  style={{ background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer', padding: 0 }}
                >
                  {needMfa ? 'Hide MFA code' : 'Have an MFA code?'}
                </button>
              </div>
            </form>
          )}

          {mode === 'register' && (
            <form onSubmit={handleRegisterSubmit}>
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
                <input name="email" type="email" required placeholder="Enter your email" />
              </div>
              <div className="vk-grid-2">
                <div className="vk-input-group">
                  <label>Password (min 8 chars) *</label>
                  <input name="password" type="password" minLength={8} required placeholder="At least 8 characters" />
                </div>
                <div className="vk-input-group">
                  <label>Confirm Password *</label>
                  <input name="confirm_password" type="password" minLength={8} required placeholder="Re-enter password" />
                </div>
              </div>

              <div className="vk-input-group">
                <label>Select Account Type</label>
                <select name="role" value={regRole} onChange={(e) => setRegRole(e.target.value as 'customer' | 'seller')}>
                  <option value="customer">Customer (Buy products)</option>
                  <option value="seller">Seller (Sell products &amp; manage inventory)</option>
                </select>
              </div>

              {regRole === 'customer' ? (
                <div style={{ borderTop: '1px solid var(--border-color)', paddingTop: 12, marginTop: 8 }}>
                  <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 8 }}>Optional Delivery Address (CID)</div>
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
                  </div>
                  <div className="vk-input-group"><label>Contact Number</label><input name="contact_number" placeholder="9876543210" /></div>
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
                  </div>
                  <div
                    style={{
                      border: '1px solid #fecaca',
                      borderRadius: 10,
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

              <button type="submit" className="vk-btn-solar" style={{ width: '100%' }} disabled={busy}>
                {busy ? 'Creating Account...' : 'Sign Up'}
              </button>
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
              <button type="submit" className="vk-btn-grad" style={{ width: '100%' }} disabled={busy}>
                {busy ? 'Initializing...' : 'Create Initial Super Admin'}
              </button>
            </form>
          )}

          {mode === 'reset' && (
            <form onSubmit={handleResetRequest}>
              <div className="vk-input-group">
                <label>Registered Email Address</label>
                <input name="email" type="email" required placeholder="you@example.com" />
              </div>
              <button type="submit" className="vk-btn-grad" style={{ width: '100%' }} disabled={busy}>
                Send Reset Link
              </button>
              <button
                type="button"
                onClick={() => setMode('login')}
                style={{ marginTop: 10, background: 'none', border: 'none', color: 'var(--primary)', cursor: 'pointer', fontWeight: 600 }}
              >
                ← Back to Sign In
              </button>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
