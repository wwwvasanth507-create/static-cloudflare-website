import path from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  root: __dirname,
  base: '/verifier/',
  plugins: [react()],
  resolve: {
    alias: {
      '@vkshop/shared': path.resolve(__dirname, '../../packages/shared/src/index.ts'),
      '@vkshop/ui': path.resolve(__dirname, '../../packages/ui/src/index.tsx'),
    },
  },
  build: {
    outDir: path.resolve(__dirname, '../../dist/client/verifier'),
    emptyOutDir: true,
  },
  server: {
    port: 5175,
    proxy: {
      '/api': 'http://127.0.0.1:8787',
      '/ws': { target: 'ws://127.0.0.1:8787', ws: true },
    },
  },
});
