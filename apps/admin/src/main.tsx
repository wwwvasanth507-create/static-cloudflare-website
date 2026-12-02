import React from 'react';
import { createRoot } from 'react-dom/client';
import { ThemeProvider, VkPreloader } from '@vkshop/ui';
import { App } from './App.tsx';

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ThemeProvider>
      <VkPreloader />
      <App />
    </ThemeProvider>
  </React.StrictMode>
);
