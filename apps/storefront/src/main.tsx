import React from 'react';
import { createRoot } from 'react-dom/client';
import { I18nProvider, ThemeProvider, VkPreloader } from '@vkshop/ui';
import { App } from './App.tsx';
import './styles.css';

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ThemeProvider>
      <I18nProvider>
        <VkPreloader />
        <App />
      </I18nProvider>
    </ThemeProvider>
  </React.StrictMode>
);
