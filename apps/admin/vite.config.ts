import path from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  root: __dirname,
  base: '/admin/',
  plugins: [react()],
  resolve: {
    alias: {
      '@vkshop/shared': path.resolve(__dirname, '../../packages/shared/src/index.ts'),
      '@vkshop/ui': path.resolve(__dirname, '../../packages/ui/src/index.tsx'),
    },
  },
  build: {
    outDir: path.resolve(__dirname, '../../dist/client/admin'),
    emptyOutDir: true,
  },
  server: {
    port: 5174,
    proxy: {
      '/api': 'http://127.0.0.1:8787',
    },
  },
});
