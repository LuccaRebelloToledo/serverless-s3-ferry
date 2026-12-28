import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    tsconfigPaths: true,
  },
  test: {
    include: ['src/**/*.test.ts'],
    restoreMocks: true,
    coverage: {
      include: ['src/**/*.ts'],
      exclude: [
        'src/shared/testing/**',
        'src/shared/index.ts',
        'src/shared/*/index.ts',
        'src/core/**/index.ts',
        'src/shared/types/*.ts',
      ],
      thresholds: {
        statements: 100,
        branches: 100,
        functions: 100,
        lines: 100,
      },
    },
  },
});
