import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';

const MIGRATIONS_DIR = new URL('../migrations/', import.meta.url);
const MIGRATION_FILE = /^\d{4}_[a-z0-9_]+\.sql$/;
const LOCK_KEY = 727_001;

export interface MigrationResult {
  applied: string[];
  alreadyApplied: string[];
}

/**
 * Applies forward-only numbered SQL migrations, each in its own transaction. Editing an applied
 * migration is refused through its recorded checksum. A session advisory lock serializes runners.
 */
export async function runMigrations(migratorUrl: string): Promise<MigrationResult> {
  const client = new pg.Client({ connectionString: migratorUrl });
  await client.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name text PRIMARY KEY,
        checksum text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);
    const recorded = await client.query<{ name: string; checksum: string }>(
      'SELECT name, checksum FROM schema_migrations',
    );
    const checksums = new Map(recorded.rows.map((row) => [row.name, row.checksum]));
    const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort();
    const result: MigrationResult = { applied: [], alreadyApplied: [] };

    for (const file of files) {
      if (!MIGRATION_FILE.test(file)) throw new Error(`Invalid migration filename: ${file}`);
      const source = await readFile(new URL(file, MIGRATIONS_DIR), 'utf8');
      const body = source.replaceAll('\r\n', '\n');
      const checksum = createHash('sha256').update(body).digest('hex');
      const known = checksums.get(file);
      if (known !== undefined) {
        if (known !== checksum) throw new Error(`Applied migration was modified: ${file}`);
        result.alreadyApplied.push(file);
        continue;
      }
      await client.query('BEGIN');
      try {
        await client.query(body);
        await client.query('INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)', [
          file,
          checksum,
        ]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw new Error(`Migration failed: ${file}`, { cause: error });
      }
      result.applied.push(file);
    }
    return result;
  } finally {
    await client.end();
  }
}
