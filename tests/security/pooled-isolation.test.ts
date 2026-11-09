import { organizationMembers, organizations } from '@unyzo/database';
import {
  trustTenantContext,
  withTenantTransaction,
  withUserTransaction,
  type TrustedTenantContext,
} from '@unyzo/tenancy';
import { sql } from 'drizzle-orm';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appPool, Fixtures, uuidSequence } from '../support/fixtures.js';

const fixtures = new Fixtures(uuidSequence('b1000000'));

interface Tenant {
  organizationId: string;
  context: TrustedTenantContext;
}

const tenants: Tenant[] = [];

beforeAll(async () => {
  for (let index = 0; index < 3; index += 1) {
    const organizationId = await fixtures.organization('BUSINESS', `Pooled ${index}`);
    const user = await fixtures.user(`Pooled user ${index}`);
    await fixtures.member(organizationId, user.id, 'business_owner');
    tenants.push({ organizationId, context: trustTenantContext(organizationId, user.id) });
  }
});

afterAll(() => fixtures.close());

function tenantAt(index: number): Tenant {
  const tenant = tenants[index];
  if (!tenant) throw new Error('Missing test tenant');
  return tenant;
}

async function contextOnConnection(pool: pg.Pool) {
  const { rows } = await pool.query<{ organization: string | null; user_id: string | null }>(
    `SELECT current_setting('app.organization_id', true) AS organization,
            current_setting('app.user_id', true) AS user_id`,
  );
  return { organization: rows[0]?.organization || null, userId: rows[0]?.user_id || null };
}

describe('a single pooled connection reused between tenants', () => {
  let pool: pg.Pool;

  beforeAll(() => {
    pool = appPool(1);
  });

  afterAll(() => pool.end());

  it('reuses the same backend connection, so these tests prove what they claim', async () => {
    const first = await pool.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    await withTenantTransaction(pool, tenantAt(0).context, async () => undefined);
    const second = await pool.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    expect(second.rows[0]?.pid).toBe(first.rows[0]?.pid);
  });

  it('clears context after a commit', async () => {
    await withTenantTransaction(pool, tenantAt(0).context, async (db) => {
      await db.select().from(organizations);
    });
    expect(await contextOnConnection(pool)).toEqual({ organization: null, userId: null });
    const { rows } = await pool.query('SELECT * FROM organization_members');
    expect(rows).toEqual([]);
  });

  it('clears context after a failed transaction, and the connection stays usable', async () => {
    await expect(
      withTenantTransaction(pool, tenantAt(0).context, async (db) => {
        await db.execute(sql`SELECT 1 / 0`);
      }),
    ).rejects.toThrow();
    expect(await contextOnConnection(pool)).toEqual({ organization: null, userId: null });
    const { rows } = await pool.query('SELECT * FROM organizations');
    expect(rows).toEqual([]);
  });

  it('clears context after application code throws', async () => {
    await expect(
      withTenantTransaction(pool, tenantAt(0).context, async () => {
        throw new Error('application failure');
      }),
    ).rejects.toThrow('application failure');
    expect(await contextOnConnection(pool)).toEqual({ organization: null, userId: null });
  });

  it('never shows the previous tenant to the next one', async () => {
    const seen: string[][] = [];
    for (const index of [0, 1, 2, 0, 2, 1]) {
      const rows = await withTenantTransaction(pool, tenantAt(index).context, (db) =>
        db.select({ organizationId: organizationMembers.organizationId }).from(organizationMembers),
      );
      seen.push([...new Set(rows.map((row) => row.organizationId))]);
    }
    expect(seen).toEqual([0, 1, 2, 0, 2, 1].map((index) => [tenantAt(index).organizationId]));
  });

  it('does not carry tenant context into a user-only transaction', async () => {
    await withTenantTransaction(pool, tenantAt(0).context, async () => undefined);
    const rows = await withUserTransaction(pool, tenantAt(1).context.userId, (db) =>
      db.select({ id: organizations.id }).from(organizations),
    );
    expect(rows.map((row) => row.id)).toEqual([tenantAt(1).organizationId]);
  });
});

describe('concurrent tenants sharing a pool', () => {
  it('never leaks rows between interleaved transactions', async () => {
    const pool = appPool(4);
    try {
      const work = Array.from({ length: 60 }, async (_, attempt) => {
        const tenant = tenantAt(attempt % tenants.length);
        return withTenantTransaction(pool, tenant.context, async (db) => {
          // Sleeping holds transactions open so that they overlap on different connections.
          const before = await db.select({ id: organizations.id }).from(organizations);
          await db.execute(sql`SELECT pg_sleep(${(attempt % 4) * 0.005})`);
          const after = await db
            .select({ organizationId: organizationMembers.organizationId })
            .from(organizationMembers);
          return {
            expected: tenant.organizationId,
            seen: [...before.map((r) => r.id), ...after.map((r) => r.organizationId)],
          };
        });
      });
      const results = await Promise.all(work);
      expect(results).toHaveLength(60);
      for (const result of results) {
        expect(new Set(result.seen)).toEqual(new Set([result.expected]));
      }
    } finally {
      await pool.end();
    }
  });
});
