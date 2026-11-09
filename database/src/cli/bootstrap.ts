import { bootstrapDatabase } from '../bootstrap.js';
import { requireEnv } from './env.js';

await bootstrapDatabase({
  adminUrl: requireEnv('DATABASE_ADMIN_URL'),
  databaseName: requireEnv('UNYZO_DB_NAME'),
  migratorPassword: requireEnv('UNYZO_MIGRATOR_DB_PASSWORD'),
  appPassword: requireEnv('UNYZO_APP_DB_PASSWORD'),
  workerPassword: requireEnv('UNYZO_WORKER_DB_PASSWORD'),
});
console.log('Roles and database are ready.');
