import { applyDevSeed, runMigrations } from '@unyzo/database';
import { afterAll, describe, expect, it } from 'vitest';
import { testEnv } from '../support/env.js';
import { Fixtures, uuidSequence } from '../support/fixtures.js';

const fixtures = new Fixtures(uuidSequence('a0000000'));

afterAll(() => fixtures.close());

describe('migration runner', () => {
  it('applies nothing the second time', async () => {
    const result = await runMigrations(testEnv.migratorUrl);
    expect(result.applied).toEqual([]);
    expect(result.alreadyApplied.length).toBeGreaterThanOrEqual(3);
  });

  it('refuses to run after an applied migration has changed', async () => {
    const name = '0001_tenancy_core.sql';
    const { rows } = await fixtures.admin.query<{ checksum: string }>(
      'SELECT checksum FROM schema_migrations WHERE name = $1',
      [name],
    );
    const original = rows[0]?.checksum;
    await fixtures.admin.query('UPDATE schema_migrations SET checksum = $1 WHERE name = $2', [
      'tampered',
      name,
    ]);
    try {
      await expect(runMigrations(testEnv.migratorUrl)).rejects.toThrow(/was modified/);
    } finally {
      await fixtures.admin.query('UPDATE schema_migrations SET checksum = $1 WHERE name = $2', [
        original,
        name,
      ]);
    }
  });
});

describe('development seed', () => {
  it('can be applied repeatedly', async () => {
    await applyDevSeed(testEnv.adminDatabaseUrl);
    await applyDevSeed(testEnv.adminDatabaseUrl);
    const { rows } = await fixtures.admin.query<{ count: string }>(
      `SELECT count(*) FROM external_identities WHERE issuer = 'urn:unyzo:dev'
       AND subject = 'acme-owner'`,
    );
    expect(rows[0]?.count).toBe('1');
  });

  it('refuses to run in production', async () => {
    const original = process.env['NODE_ENV'];
    process.env['NODE_ENV'] = 'production';
    try {
      await expect(applyDevSeed(testEnv.adminDatabaseUrl)).rejects.toThrow(/production/);
    } finally {
      process.env['NODE_ENV'] = original;
    }
  });
});
