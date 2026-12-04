import { defineConfig } from 'vitest/config';
import path from 'node:path';

export default defineConfig({
  resolve: {
    alias: {
      '@gto/shared': path.resolve(__dirname, 'shared/src/index.ts'),
    },
  },
  test: {
    environment: 'node',
    include: ['server/tests/**/*.test.ts', 'shared/tests/**/*.test.ts'],
    testTimeout: 30000,
  },
});
