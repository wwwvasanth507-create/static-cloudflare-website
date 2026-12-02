import path from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@vkshop/shared': path.resolve(__dirname, 'packages/shared/src/index.ts'),
      '@vkshop/validation': path.resolve(__dirname, 'packages/validation/src/index.ts'),
      '@vkshop/auth': path.resolve(__dirname, 'packages/auth/src/index.ts'),
      '@vkshop/database/sqlite-d1': path.resolve(__dirname, 'packages/database/src/sqlite-d1.ts'),
      '@vkshop/database': path.resolve(__dirname, 'packages/database/src/index.ts'),
      '@vkshop/storage/sigv4': path.resolve(__dirname, 'packages/storage/src/sigv4.ts'),
      '@vkshop/storage': path.resolve(__dirname, 'packages/storage/src/index.ts'),
      '@vkshop/payments': path.resolve(__dirname, 'packages/payments/src/index.ts'),
      '@vkshop/ui': path.resolve(__dirname, 'packages/ui/src/index.ts'),
    },
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    testTimeout: 15000,
  },
});
