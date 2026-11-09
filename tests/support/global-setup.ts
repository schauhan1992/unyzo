import { bootstrapDatabase, runMigrations } from '@unyzo/database';
import pg from 'pg';
import { testEnv } from './env.js';

/** Recreates the disposable test database from migrations, proving they apply to an empty one. */
export default async function setup(): Promise<void> {
  const { hostname } = new URL(testEnv.adminServerUrl);
  if (hostname !== '127.0.0.1' && hostname !== 'localhost') {
    throw new Error('Refusing to recreate a test database on a non-local server');
  }
  const admin = new pg.Client({ connectionString: testEnv.adminServerUrl });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${testEnv.databaseName} WITH (FORCE)`);
  } finally {
    await admin.end();
  }
  await bootstrapDatabase({
    adminUrl: testEnv.adminServerUrl,
    databaseName: testEnv.databaseName,
    migratorPassword: testEnv.migratorPassword,
    appPassword: testEnv.appPassword,
    workerPassword: testEnv.workerPassword,
  });
  await runMigrations(testEnv.migratorUrl);
}
