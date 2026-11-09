import { defineConfig } from 'vitest/config';

const resolve = { conditions: ['@unyzo/source', 'node'] };
const ssr = { resolve: { conditions: ['@unyzo/source', 'node'] } };

export default defineConfig({
  test: {
    coverage: {
      provider: 'v8',
      reporter: ['text-summary', 'json-summary', 'html'],
      include: ['apps/api/src/**', 'packages/*/src/**', 'database/src/**'],
      exclude: ['apps/api/src/main.ts', 'database/src/cli/**'],
    },
    projects: [
      {
        resolve,
        ssr,
        test: {
          name: 'unit',
          include: ['tests/unit/**/*.test.ts'],
        },
      },
      {
        resolve,
        ssr,
        test: {
          name: 'integration',
          include: ['tests/integration/**/*.test.ts', 'tests/security/**/*.test.ts'],
          globalSetup: ['tests/support/global-setup.ts'],
          // One shared Postgres database, with data isolated per file by distinct organizations.
          fileParallelism: false,
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
      },
    ],
  },
});
