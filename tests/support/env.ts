import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const envFile = fileURLToPath(new URL('../../.env', import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);

const TEST_DATABASE = 'unyzo_test';

function withDatabase(url: string, database: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

const adminServerUrl =
  process.env['DATABASE_ADMIN_URL'] ??
  'postgres://postgres:local-dev-only@127.0.0.1:55432/postgres';

export const testEnv = {
  databaseName: TEST_DATABASE,
  adminServerUrl,
  adminDatabaseUrl: withDatabase(adminServerUrl, TEST_DATABASE),
  migratorUrl: withDatabase(
    process.env['DATABASE_MIGRATOR_URL'] ??
      'postgres://unyzo_migrator:local-migrator-only@127.0.0.1:55432/unyzo',
    TEST_DATABASE,
  ),
  appUrl: withDatabase(
    process.env['DATABASE_URL'] ?? 'postgres://unyzo_app:local-app-only@127.0.0.1:55432/unyzo',
    TEST_DATABASE,
  ),
  workerUrl: withDatabase(
    process.env['DATABASE_WORKER_URL'] ??
      'postgres://unyzo_worker:local-worker-only@127.0.0.1:55432/unyzo',
    TEST_DATABASE,
  ),
  workerPassword: process.env['UNYZO_WORKER_DB_PASSWORD'] ?? 'local-worker-only',
  migratorPassword: process.env['UNYZO_MIGRATOR_DB_PASSWORD'] ?? 'local-migrator-only',
  appPassword: process.env['UNYZO_APP_DB_PASSWORD'] ?? 'local-app-only',
  devAuthSecret: 'test-only-dev-auth-secret-0123456789abcdef',
};
