import { readFile } from 'node:fs/promises';
import pg from 'pg';

/** Applies synthetic data through a privileged connection. Never runs in production. */
export async function applyDevSeed(adminDatabaseUrl: string): Promise<void> {
  if (process.env['NODE_ENV'] === 'production') {
    throw new Error('Refusing to seed development data with NODE_ENV=production');
  }
  const sql = await readFile(new URL('../seeds/dev.sql', import.meta.url), 'utf8');
  const client = new pg.Client({ connectionString: adminDatabaseUrl });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query(sql);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    await client.end();
  }
}
