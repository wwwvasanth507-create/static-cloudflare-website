import React, { createContext, useContext, useState } from 'react';
import { I18N_DICTIONARY, type LanguageCode } from '@vkshop/shared';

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

export function StatusBadge({ status }: { status: string }) {
  const upper = status.toUpperCase();
  let bg = '#e2e8f0';
  let color = '#0f172a';
  if (['PAID', 'APPROVED', 'ACTIVE', 'HEALTHY', 'DELIVERED', 'VERIFIED', 'CONFIRMED'].includes(upper)) {
    bg = '#dcfce7';
    color = '#166534';
  } else if (['PENDING', 'PENDING_VERIFICATION', 'CREATED', 'DEGRADED', 'ESCALATED', 'PACKED', 'SHIPPED'].includes(upper)) {
    bg = '#fef3c7';
    color = '#92400e';
  } else if (['FAILED', 'REJECTED', 'OFFLINE', 'DISPUTED', 'CANCELLED'].includes(upper)) {
    bg = '#fee2e2';
    color = '#991b1b';
  }
  return (
    <span
      style={{
        display: 'inline-block',
        padding: '3px 9px',
        borderRadius: 999,
        fontSize: 11.5,
        fontWeight: 700,
        backgroundColor: bg,
        color,
      }}
    >
      {status}
    </span>
  );
}

export function LoadingPanel({ label = 'Loading...' }: { label?: string }) {
  return (
    <div style={{ padding: 24, textAlign: 'center', color: '#475569', background: '#fff', borderRadius: 10 }}>
      {label}
    </div>
  );
}

export function ErrorPanel({ message }: { message: string }) {
  return (
    <div
      role="alert"
      style={{
        padding: 14,
        borderRadius: 8,
        background: '#fef2f2',
        border: '1px solid #fecaca',
        color: '#991b1b',
        fontSize: 13.5,
      }}
    >
      {message}
    </div>
  );
}
