import { organizationMembers, organizations } from '@unyzo/database';
import { trustTenantContext, withTenantTransaction } from '@unyzo/tenancy';
import { eq } from 'drizzle-orm';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appPool, Fixtures, uuidSequence, type TestUser } from '../support/fixtures.js';

const fixtures = new Fixtures(uuidSequence('b0000000'));
let pool: pg.Pool;
let orgA: string;
let orgB: string;
let userA: TestUser;
let userB: TestUser;
let memberB: string;

const INSUFFICIENT_PRIVILEGE = '42501';
const FOREIGN_KEY_VIOLATION = '23503';

/** Drizzle wraps driver errors, so the Postgres error code may be on the cause. */
function postgresCode(error: unknown): string | undefined {
  const value = error as { code?: string; cause?: { code?: string } };
  return value.code ?? value.cause?.code;
}

async function failureCode(action: Promise<unknown>): Promise<string | undefined> {
  try {
    await action;
    return undefined;
  } catch (error) {
    return postgresCode(error);
  }
}

beforeAll(async () => {
  pool = appPool();
  orgA = await fixtures.organization('BUSINESS', 'Org A');
  orgB = await fixtures.organization('BUSINESS', 'Org B');
  userA = await fixtures.user('User A');
  userB = await fixtures.user('User B');
  await fixtures.member(orgA, userA.id, 'business_owner');
  memberB = await fixtures.member(orgB, userB.id, 'business_owner');
});

afterAll(async () => {
  await pool.end();
  await fixtures.close();
});

describe('row-level security coverage', () => {
  // Every table outside this list must be protected. A new table fails here until decided.
  const NOT_TENANT_OWNED = ['permissions', 'role_permissions', 'roles', 'schema_migrations'];

  it('forces RLS, with a policy, on every other table', async () => {
    const { rows } = await fixtures.admin.query<{
      table: string;
      enabled: boolean;
      forced: boolean;
      policies: string;
    }>(
      `SELECT c.relname AS table, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
         (SELECT count(*) FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')`,
    );
    const tenantTables = rows.filter((row) => !NOT_TENANT_OWNED.includes(row.table));
    expect(tenantTables.length).toBeGreaterThanOrEqual(8);
    for (const row of tenantTables) {
      expect({ table: row.table, enabled: row.enabled, forced: row.forced }).toEqual({
        table: row.table,
        enabled: true,
        forced: true,
      });
      expect(Number(row.policies), row.table).toBeGreaterThan(0);
    }
  });

  it('runs the application as a role that cannot bypass RLS', async () => {
    const { rows } = await pool.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
      'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user',
    );
    expect(rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
  });

  it('does not let the migration owner bypass RLS either', async () => {
    const { rows } = await fixtures.admin.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
      `SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'unyzo_migrator'`,
    );
    expect(rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
  });
});

describe('with no tenant context', () => {
  it.each([
    'organizations',
    'users',
    'external_identities',
    'organization_members',
    'role_assignments',
    'organization_relationships',
    'access_grants',
    'audit_events',
  ])('%s returns no rows', async (table) => {
    const { rows } = await pool.query(`SELECT * FROM ${table}`);
    expect(rows).toEqual([]);
  });
});

describe('within tenant context', () => {
  it('reads only its own organization, even when asking for another by ID', async () => {
    const tenant = trustTenantContext(orgA, userA.id);
    await withTenantTransaction(pool, tenant, async (db) => {
      const all = await db.select({ id: organizations.id }).from(organizations);
      expect(all.map((row) => row.id)).toEqual([orgA]);
      const other = await db.select().from(organizations).where(eq(organizations.id, orgB));
      expect(other).toEqual([]);
    });
  });

  it('cannot insert a row into another organization', async () => {
    const tenant = trustTenantContext(orgA, userA.id);
    const code = await failureCode(
      withTenantTransaction(pool, tenant, (db) =>
        db.insert(organizationMembers).values({
          id: fixtures.id(),
          organizationId: orgB,
          userId: userA.id,
        }),
      ),
    );
    expect(code).toBe(INSUFFICIENT_PRIVILEGE);
  });

  it('cannot update a row in another organization', async () => {
    const tenant = trustTenantContext(orgA, userA.id);
    const updated = await withTenantTransaction(pool, tenant, (db) =>
      db
        .update(organizationMembers)
        .set({ status: 'SUSPENDED' })
        .where(eq(organizationMembers.id, memberB))
        .returning({ id: organizationMembers.id }),
    );
    expect(updated).toEqual([]);
    const { rows } = await fixtures.admin.query<{ status: string }>(
      'SELECT status FROM organization_members WHERE id = $1',
      [memberB],
    );
    expect(rows[0]?.status).toBe('ACTIVE');
  });

  it('cannot move its own row into another organization', async () => {
    const code = await failureCode(
      pool.query(`UPDATE organization_members SET organization_id = '${orgB}'`),
    );
    expect(code).toBe(INSUFFICIENT_PRIVILEGE);
  });
});

describe('application role privileges', () => {
  const denied = [
    ['DELETE', 'organizations'],
    ['UPDATE', 'organizations'],
    ['INSERT', 'users'],
    ['UPDATE', 'users'],
    ['INSERT', 'external_identities'],
    ['DELETE', 'organization_members'],
    // Relationships and grants are inserted and updated under their own policies (ADR-024), never
    // deleted: an ended relationship and a revoked grant stay as evidence.
    ['DELETE', 'organization_relationships'],
    ['DELETE', 'access_grants'],
    ['DELETE', 'partner_invitations'],
    ['UPDATE', 'audit_events'],
    ['DELETE', 'audit_events'],
    ['TRUNCATE', 'audit_events'],
    ['INSERT', 'roles'],
    ['INSERT', 'permissions'],
    ['INSERT', 'role_permissions'],
    ['SELECT', 'schema_migrations'],
  ] as const;

  it.each(denied)('has no %s on %s', async (privilege, table) => {
    const { rows } = await fixtures.admin.query<{ allowed: boolean }>(
      `SELECT has_table_privilege('unyzo_app', $1, $2) AS allowed`,
      [table, privilege],
    );
    expect(rows[0]?.allowed).toBe(false);
  });
});

describe('audit log is append-only', () => {
  let eventId: string;

  beforeAll(async () => {
    eventId = fixtures.id();
    await fixtures.admin.query(
      `INSERT INTO audit_events (id, organization_id, action, outcome, correlation_id)
       VALUES ($1, $2, 'test.event', 'ALLOWED', 'test-correlation')`,
      [eventId, orgA],
    );
  });

  it.each([
    ['UPDATE', () => `UPDATE audit_events SET action = 'changed' WHERE id = '${eventId}'`],
    ['DELETE', () => `DELETE FROM audit_events WHERE id = '${eventId}'`],
    ['TRUNCATE', () => 'TRUNCATE audit_events'],
  ])('rejects %s even for a superuser', async (_name, statement) => {
    await expect(fixtures.admin.query(statement())).rejects.toThrow(/append-only/);
  });
});

describe('foreign keys keep references within one tenant', () => {
  it('rejects a role assignment whose membership belongs to another organization', async () => {
    const code = await failureCode(
      fixtures.admin.query(
        `INSERT INTO role_assignments (id, organization_id, membership_id, role_id)
         SELECT $1::uuid, $2::uuid, $3::uuid, id FROM roles WHERE code = 'license_manager'`,
        [fixtures.id(), orgA, memberB],
      ),
    );
    expect(code).toBe(FOREIGN_KEY_VIOLATION);
  });

  it('rejects assigning a platform role through a membership', async () => {
    const code = await failureCode(
      fixtures.admin.query(
        `INSERT INTO role_assignments (id, organization_id, membership_id, role_id)
         SELECT $1::uuid, $2::uuid, $3::uuid, id FROM roles WHERE code = 'platform_admin'`,
        [fixtures.id(), orgB, memberB],
      ),
    );
    expect(code).toBe(FOREIGN_KEY_VIOLATION);
  });

  it('rejects a grant to a principal outside the provider organization', async () => {
    const msp = await fixtures.organization('MSP', 'MSP');
    const relationship = await fixtures.relationship(msp, orgA);
    const code = await failureCode(fixtures.grant(relationship, msp, orgA, memberB, userA.id));
    expect(code).toBe(FOREIGN_KEY_VIOLATION);
  });

  it('rejects a grant that does not match its relationship', async () => {
    const msp = await fixtures.organization('MSP', 'MSP 2');
    const staff = await fixtures.user('MSP staff');
    const staffMember = await fixtures.member(msp, staff.id, 'partner_technician');
    const relationship = await fixtures.relationship(msp, orgA);
    const code = await failureCode(fixtures.grant(relationship, msp, orgB, staffMember, userB.id));
    expect(code).toBe(FOREIGN_KEY_VIOLATION);
  });
});
