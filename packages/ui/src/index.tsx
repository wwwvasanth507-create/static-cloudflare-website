import React, { createContext, useContext, useState } from 'react';
import { I18N_DICTIONARY, type LanguageCode } from '@vkshop/shared';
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
            <small style={{ fontSize: 10.5, fontWeight: 600, color: lightText ? '#cbd5e1' : '#64748b' }}>
              {subtitle}
            </small>
          )}
        </span>
      )}
    </span>
  );
}

export function StatusBadge({ status }: { status: string }) {
  const upper = status.toUpperCase();
  let bg = '#e2e8f0';
  let color = '#0f172a';
  if (['PAID', 'APPROVED', 'ACTIVE', 'HEALTHY', 'DELIVERED', 'VERIFIED', 'CONFIRMED'].includes(upper)) {
    bg = 'linear-gradient(135deg, #dcfce7, #d1fae5)';
    color = '#065f46';
  } else if (
    ['PENDING', 'PENDING_VERIFICATION', 'CREATED', 'DEGRADED', 'ESCALATED', 'PACKED', 'SHIPPED'].includes(upper)
  ) {
    bg = 'linear-gradient(135deg, #fef3c7, #ffedd5)';
    color = '#9a3412';
  } else if (['FAILED', 'REJECTED', 'OFFLINE', 'DISPUTED', 'CANCELLED'].includes(upper)) {
    bg = 'linear-gradient(135deg, #fee2e2, #fce7f3)';
    color = '#9f1239';
  } else if (upper === 'SUPER_ADMIN' || upper === 'ADMIN') {
    bg = 'linear-gradient(135deg, #ede9fe, #fae8ff)';
    color = '#6b21a8';
  } else if (upper === 'PAYMENT_VERIFIER') {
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
      style={{
        padding: 28,
        textAlign: 'center',
        color: '#475569',
        background: '#ffffff',
        borderRadius: 14,
        border: '1px solid #e2e8f0',
        boxShadow: '0 4px 14px rgba(15, 23, 42, 0.06)',
      }}
    >
      {label}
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

export interface UnifiedUserPayload {
  id: string;
  name: string;
  email: string;
  role: 'customer' | 'payment_verifier' | 'admin' | 'super_admin';
}

/**
 * Unified Role-Based Login Page used consistently across Storefront (/), Admin (/admin/), and Verifier (/verifier/).
 * Server determines the authoritative role & redirect target; browser never chooses or escalates roles.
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

    try {
      const res = await fetch('/api/v1/auth/unified-login', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: String(fd.get('email') || ''),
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
        if (json.error?.code === 'MFA_REQUIRED') {
          setNeedMfa(true);
        }
        throw new Error(json.error?.message || 'Sign in failed');
      }
      onAuthenticated(json.data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign in failed');
    } finally {
      setBusy(false);
    }
  };

  const handleRegisterSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const fd = new FormData(e.currentTarget);
    try {
      const res = await fetch('/api/v1/auth/register', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fullName: String(fd.get('fullName') || ''),
          email: String(fd.get('email') || ''),
          phone: String(fd.get('phone') || '').trim() || undefined,
          password: String(fd.get('password') || ''),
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
      setBusy(false);
    }
  };

  const handleBootstrapSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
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
      onAuthenticated({
        user: json.data.user,
        token: json.data.token,
        redirectTo: '/admin/',
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Bootstrap failed');
    } finally {
      setBusy(false);
    }
  };

  const handleResetRequest = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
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
      setBusy(false);
    }
  };

  return (
    <div className="vk-auth-shell">
      <div className="vk-auth-grid">
        <div className="vk-auth-showcase">
          <div>
            <VkLogo size={54} lightText subtitle="Unified Edge Identity Portal" />
            <h1>One Sign-In for Every VKSHOP Experience</h1>
            <p>
              Enter your VKSHOP email and password. Our Cloudflare edge gateway automatically verifies your role, MFA status, and routes you to your authorized workspace.
            </p>
          </div>

          <div className="vk-role-cards">
            <div className="vk-role-chip">
              <span>
                <span className="vk-role-dot" style={{ background: '#06b6d4' }} />
                <strong>Customers</strong>
              </span>
              <span style={{ color: '#93c5fd' }}>Storefront &amp; Orders → /</span>
            </div>
            <div className="vk-role-chip">
              <span>
                <span className="vk-role-dot" style={{ background: '#f59e0b' }} />
                <strong>Super Admin &amp; Admins</strong>
              </span>
              <span style={{ color: '#fcd34d' }}>Command Center → /admin/</span>
            </div>
            <div className="vk-role-chip">
              <span>
                <span className="vk-role-dot" style={{ background: '#ec4899' }} />
                <strong>Payment Verifiers</strong>
              </span>
              <span style={{ color: '#f9a8d4' }}>Live UPI Queue → /verifier/</span>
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
                ← Back to Store
              </button>
            )}
          </div>
        </div>

        <div className="vk-auth-card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <VkLogo size={38} subtitle="Single Sign-On" />
            <span
              style={{
                fontSize: 11,
                fontWeight: 700,
                padding: '4px 10px',
                borderRadius: 999,
                background: '#eff6ff',
                color: '#1d4ed8',
              }}
            >
              TLS • PBKDF2 • MFA
            </span>
          </div>

          <div className="vk-auth-tabs" role="tablist">
            <button
              type="button"
              className={`vk-auth-tab ${mode === 'login' ? 'active' : ''}`}
              onClick={() => {
                setMode('login');
                setError(null);
              }}
            >
              Sign In
            </button>
            <button
              type="button"
              className={`vk-auth-tab ${mode === 'register' ? 'active' : ''}`}
              onClick={() => {
                setMode('register');
                setError(null);
              }}
            >
              Register
            </button>
            {!superAdminExists && (
              <button
                type="button"
                className={`vk-auth-tab ${mode === 'bootstrap' ? 'active' : ''}`}
                onClick={() => {
                  setMode('bootstrap');
                  setError(null);
                }}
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
                <label>Email Address</label>
                <input name="email" type="email" required placeholder="you@vkshop.in" autoComplete="email" />
              </div>
              <div className="vk-input-group">
                <label>Password</label>
                <input name="password" type="password" required placeholder="Enter password" autoComplete="current-password" />
              </div>
              {needMfa && (
                <div className="vk-input-group">
                  <label>Authenticator TOTP Code (6 digits)</label>
                  <input name="totpCode" pattern="[0-9]{6}" maxLength={6} required placeholder="123456" />
                </div>
              )}
              <button type="submit" className="vk-btn-grad" style={{ width: '100%' }} disabled={busy}>
                {busy ? 'Authenticating...' : 'Sign In to VKSHOP'}
              </button>
              <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 12, fontSize: 12.5 }}>
                <button
                  type="button"
                  onClick={() => setMode('reset')}
                  style={{ background: 'none', border: 'none', color: '#1d4ed8', cursor: 'pointer', padding: 0, fontWeight: 600 }}
                >
                  Forgot password?
                </button>
                <button
                  type="button"
                  onClick={() => setNeedMfa((v) => !v)}
                  style={{ background: 'none', border: 'none', color: '#64748b', cursor: 'pointer', padding: 0 }}
                >
                  {needMfa ? 'Hide MFA code' : 'Have an MFA code?'}
                </button>
              </div>
            </form>
          )}

          {mode === 'register' && (
            <form onSubmit={handleRegisterSubmit}>
              <div className="vk-input-group">
                <label>Full Name *</label>
                <input name="fullName" required placeholder="Arun Kumar" />
              </div>
              <div className="vk-input-group">
                <label>10-Digit Indian Mobile</label>
                <input name="phone" pattern="[6-9][0-9]{9}" placeholder="9876543210" />
              </div>
              <div className="vk-input-group">
                <label>Email Address *</label>
                <input name="email" type="email" required placeholder="arun@example.com" />
              </div>
              <div className="vk-input-group">
                <label>Password (min 8 characters) *</label>
                <input name="password" type="password" minLength={8} required />
              </div>
              <button type="submit" className="vk-btn-solar" style={{ width: '100%' }} disabled={busy}>
                {busy ? 'Creating Account...' : 'Create VKSHOP Account'}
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
                style={{ marginTop: 10, background: 'none', border: 'none', color: '#1d4ed8', cursor: 'pointer', fontWeight: 600 }}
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
