import type { NestExpressApplication } from '@nestjs/platform-express';
import { grantPlatformRole } from '@unyzo/database';
import { FEATURE_FLAGS } from '@unyzo/feature-flags';
import { trustTenantContext, withTenantTransaction } from '@unyzo/tenancy';
import { sql } from 'drizzle-orm';
import type pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testEnv } from '../support/env.js';
import { appPool, Fixtures, startApi, uuidSequence, type TestUser } from '../support/fixtures.js';

const fixtures = new Fixtures(uuidSequence('e0000000'));
let app: NestExpressApplication;
let pool: pg.Pool;
let admin: TestUser;
let owner: TestUser;
let otherOwner: TestUser;
let orgA: string;
let orgB: string;

const api = () => request(app.getHttpServer());
const as = (user: TestUser, organizationId?: string) => ({
  authorization: `Bearer ${user.token}`,
  ...(organizationId ? { 'x-organization-id': organizationId } : {}),
});

async function platformEvents(action: string, targetId?: string) {
  const { rows } = await fixtures.admin.query<{
    actor_user_id: string | null;
    outcome: string;
    metadata: Record<string, unknown>;
  }>(
    `SELECT actor_user_id, outcome, metadata FROM platform_audit_events
     WHERE action = $1 AND ($2::text IS NULL OR target_id = $2) ORDER BY occurred_at, id`,
    [action, targetId ?? null],
  );
  return rows;
}

const setOverride = (flag: string, targetType: string, targetValue: string, enabled: boolean) =>
  api()
    .put(`/v1/platform/feature-flags/${flag}/overrides`)
    .set(as(admin))
    .send({ targetType, targetValue, enabled });

const enrollmentBody = (countryCode: string, type = 'BUSINESS') => ({
  name: 'New Co',
  type,
  countryCode,
  currency: 'INR',
});

async function features(user: TestUser, organizationId: string): Promise<string[]> {
  const response = await api()
    .get('/v1/organizations/current')
    .set(as(user, organizationId))
    .expect(200);
  return response.body.features;
}

beforeAll(async () => {
  app = await startApi();
  pool = appPool();
  admin = await fixtures.user('Platform admin');
  await grantPlatformRole(testEnv.adminDatabaseUrl, {
    userId: admin.id,
    roleCode: 'platform_admin',
    operator: 'test',
  });
  owner = await fixtures.user('Org owner');
  otherOwner = await fixtures.user('Other owner');
  orgA = await fixtures.organization('BUSINESS', 'Flag org A');
  orgB = await fixtures.organization('BUSINESS', 'Flag org B');
  await fixtures.member(orgA, owner.id, 'business_owner');
  await fixtures.member(orgB, otherOwner.id, 'business_owner');
});

afterAll(async () => {
  await app.close();
  await pool.end();
  await fixtures.close();
});

describe('flag list', () => {
  it('matches the registry exactly, with everything off after migration', async () => {
    const { rows } = await fixtures.admin.query<{ key: string; enabled: boolean }>(
      'SELECT key, enabled FROM feature_flags ORDER BY key',
    );
    expect(rows).toEqual(
      Object.keys(FEATURE_FLAGS)
        .sort()
        .map((key) => ({ key, enabled: false })),
    );
  });
});

describe('who can manage flags', () => {
  it('requires sign-in', async () => {
    await api().get('/v1/platform/feature-flags').expect(401);
  });

  it('refuses an organization owner, and records the attempt', async () => {
    const before = (await platformEvents('platform.access.denied')).length;
    for (const attempt of [
      () => api().get('/v1/platform/feature-flags').set(as(owner, orgA)),
      () =>
        api()
          .put('/v1/platform/feature-flags/public_enrollment')
          .set(as(owner, orgA))
          .send({ enabled: true }),
      () =>
        api()
          .put('/v1/platform/feature-flags/public_enrollment/overrides')
          .set(as(owner, orgA))
          .send({ targetType: 'ORGANIZATION', targetValue: orgA, enabled: true }),
    ]) {
      const response = await attempt().expect(403);
      expect(response.body.error.code).toBe('PERMISSION_DENIED');
    }
    const events = await platformEvents('platform.access.denied');
    expect(events.length).toBe(before + 3);
    expect(events.at(-1)).toMatchObject({ actor_user_id: owner.id, outcome: 'DENIED' });
  });

  it('allows a platform admin, and tells the web app about the permission', async () => {
    const list = await api().get('/v1/platform/feature-flags').set(as(admin)).expect(200);
    expect(list.body.data.map((flag: { key: string }) => flag.key)).toContain('public_enrollment');
    const me = await api().get('/v1/me').set(as(admin)).expect(200);
    expect(me.body.platformPermissions).toEqual(['platform.feature.manage']);
    const ownerMe = await api().get('/v1/me').set(as(owner)).expect(200);
    expect(ownerMe.body.platformPermissions).toEqual([]);
  });

  it('removes access as soon as the platform role is removed', async () => {
    const temporary = await fixtures.user('Temporary admin');
    await grantPlatformRole(testEnv.adminDatabaseUrl, {
      userId: temporary.id,
      roleCode: 'platform_admin',
      operator: 'test',
    });
    await api().get('/v1/platform/feature-flags').set(as(temporary)).expect(200);
    await fixtures.admin.query('DELETE FROM platform_role_assignments WHERE user_id = $1', [
      temporary.id,
    ]);
    await api().get('/v1/platform/feature-flags').set(as(temporary)).expect(403);
  });
});

describe('a platform role gives no customer access', () => {
  it('denies a platform admin every tenant route', async () => {
    for (const path of [
      '/v1/organizations/current',
      '/v1/organizations/current/members',
      '/v1/audit-events',
    ]) {
      const response = await api().get(path).set(as(admin, orgA)).expect(403);
      expect(response.body.error.code).toBe('ORGANIZATION_ACCESS_DENIED');
    }
  });

  it('cannot be turned into organization access by enabling a flag', async () => {
    await setOverride('partner_portal', 'ORGANIZATION', orgA, true).expect(200);
    await api().get('/v1/organizations/current').set(as(admin, orgA)).expect(403);
    await api().get('/v1/organizations/current').set(as(otherOwner, orgA)).expect(403);
  });

  it('cannot be granted through an organization role, or vice versa', async () => {
    await expect(
      grantPlatformRole(testEnv.adminDatabaseUrl, {
        userId: owner.id,
        roleCode: 'business_owner',
        operator: 'test',
      }),
    ).rejects.toThrow(/Unknown platform role/);
    await expect(
      fixtures.admin.query(
        `INSERT INTO platform_role_assignments (id, user_id, role_id, granted_by)
         SELECT $1::uuid, $2::uuid, id, 'test' FROM roles WHERE code = 'business_owner'`,
        [fixtures.id(), owner.id],
      ),
    ).rejects.toMatchObject({ code: '23503' });
  });
});

describe('changing a flag', () => {
  it('audits a real change once, and treats a repeat as no change', async () => {
    const key = 'google_workspace';
    const before = (await platformEvents('platform.feature_flag.default_changed', key)).length;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await api()
        .put(`/v1/platform/feature-flags/${key}`)
        .set(as(admin))
        .send({ enabled: true })
        .expect(200, { key, enabled: true });
    }
    const events = await platformEvents('platform.feature_flag.default_changed', key);
    expect(events.length).toBe(before + 1);
    expect(events.at(-1)).toMatchObject({
      actor_user_id: admin.id,
      outcome: 'ALLOWED',
      metadata: { from: false, to: true },
    });
    await api()
      .put(`/v1/platform/feature-flags/${key}`)
      .set(as(admin))
      .send({ enabled: false })
      .expect(200);
  });

  it('refuses flags that are not in the registry', async () => {
    await api()
      .put('/v1/platform/feature-flags/made_up_flag')
      .set(as(admin))
      .send({ enabled: true })
      .expect(400);
    const { rows } = await fixtures.admin.query(
      `SELECT 1 FROM feature_flags WHERE key = 'made_up_flag'`,
    );
    expect(rows).toEqual([]);
  });

  it.each([
    ['extra fields', { enabled: true, organization_id: '00000000-0000-4000-8000-000000000000' }],
    ['a non-boolean', { enabled: 'yes' }],
    ['nothing', {}],
  ])('refuses %s', async (_name, body) => {
    await api()
      .put('/v1/platform/feature-flags/google_workspace')
      .set(as(admin))
      .send(body)
      .expect(400);
  });

  it.each([
    ['a lowercase country', 'COUNTRY', 'in'],
    ['a country name', 'COUNTRY', 'India'],
    ['an unknown organization type', 'ORGANIZATION_TYPE', 'PARTNER'],
    ['a non-GUID organization', 'ORGANIZATION', 'acme'],
    ['an unknown target type', 'USER', 'someone'],
  ])('refuses an override with %s', async (_name, targetType, targetValue) => {
    const response = await setOverride('partner_portal', targetType, targetValue, true);
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('updates an existing override rather than duplicating it', async () => {
    const first = await setOverride('migration_studio', 'COUNTRY', 'DE', true).expect(200);
    const second = await setOverride('migration_studio', 'COUNTRY', 'DE', false).expect(200);
    expect(second.body.id).toBe(first.body.id);
    expect(second.body.enabled).toBe(false);
  });

  it('removes an override once, and only under its own flag', async () => {
    const created = await setOverride('migration_studio', 'COUNTRY', 'FR', true).expect(200);
    const id: string = created.body.id;
    await api()
      .delete(`/v1/platform/feature-flags/partner_portal/overrides/${id}`)
      .set(as(admin))
      .expect(404);
    await api()
      .delete(`/v1/platform/feature-flags/migration_studio/overrides/${id}`)
      .set(as(admin))
      .expect(204);
    await api()
      .delete(`/v1/platform/feature-flags/migration_studio/overrides/${id}`)
      .set(as(admin))
      .expect(404);
  });
});

describe('public enrollment', () => {
  it('stays closed by default', async () => {
    const response = await api()
      .post('/v1/organizations')
      .set(as(owner))
      .send(enrollmentBody('US'))
      .expect(403);
    expect(response.body.error.code).toBe('FEATURE_DISABLED');
  });

  it('can open for one country, and closes on the next request when removed', async () => {
    const created = await setOverride('public_enrollment', 'COUNTRY', 'AE', true).expect(200);
    await api().post('/v1/organizations').set(as(owner)).send(enrollmentBody('AE')).expect(201);
    await api().post('/v1/organizations').set(as(owner)).send(enrollmentBody('US')).expect(403);

    await api()
      .delete(`/v1/platform/feature-flags/public_enrollment/overrides/${created.body.id}`)
      .set(as(admin))
      .expect(204);
    await api().post('/v1/organizations').set(as(owner)).send(enrollmentBody('AE')).expect(403);
  });

  it('can open for one organization type, with country taking priority', async () => {
    await setOverride('public_enrollment', 'ORGANIZATION_TYPE', 'RESELLER', true).expect(200);
    await setOverride('public_enrollment', 'COUNTRY', 'SG', false).expect(200);
    const post = (country: string, type: string) =>
      api().post('/v1/organizations').set(as(owner)).send(enrollmentBody(country, type));

    await post('US', 'RESELLER').expect(201);
    await post('US', 'BUSINESS').expect(403);
    await post('SG', 'RESELLER').expect(403);
  });
});

describe('features reported to an organization', () => {
  it('reports only what applies to that organization', async () => {
    expect(await features(owner, orgA)).toEqual([]);
    const created = await setOverride('public_enrollment', 'ORGANIZATION', orgA, true).expect(200);
    expect(await features(owner, orgA)).toEqual(['public_enrollment']);
    expect(await features(otherOwner, orgB)).toEqual([]);
    await api()
      .delete(`/v1/platform/feature-flags/public_enrollment/overrides/${created.body.id}`)
      .set(as(admin))
      .expect(204);
  });

  it('lets an organization setting beat its country', async () => {
    const off = await setOverride('public_enrollment', 'ORGANIZATION', orgB, false).expect(200);
    const on = await setOverride('public_enrollment', 'COUNTRY', 'IN', true).expect(200);
    expect(await features(owner, orgA)).toEqual(['public_enrollment']);
    expect(await features(otherOwner, orgB)).toEqual([]);
    for (const id of [off.body.id, on.body.id]) {
      await api()
        .delete(`/v1/platform/feature-flags/public_enrollment/overrides/${id}`)
        .set(as(admin))
        .expect(204);
    }
  });

  it('never reports a feature that has not shipped, even when turned on', async () => {
    const created = await setOverride('microsoft_connect', 'ORGANIZATION', orgA, true).expect(200);
    expect(await features(owner, orgA)).not.toContain('microsoft_connect');
    await api()
      .delete(`/v1/platform/feature-flags/microsoft_connect/overrides/${created.body.id}`)
      .set(as(admin))
      .expect(204);
  });
});

describe('database enforcement, in case the API layer has a bug', () => {
  const asOrdinaryOwner = () => trustTenantContext(orgA, owner.id);

  it('blocks an ordinary user from changing a flag, even within tenant context', async () => {
    const updated = await withTenantTransaction(pool, asOrdinaryOwner(), (db) =>
      db.execute(sql`UPDATE feature_flags SET enabled = true WHERE key = 'public_enrollment'`),
    );
    expect(updated.rowCount).toBe(0);
    const { rows } = await fixtures.admin.query<{ enabled: boolean }>(
      `SELECT enabled FROM feature_flags WHERE key = 'public_enrollment'`,
    );
    expect(rows[0]?.enabled).toBe(false);
  });

  const failureCode = (error: unknown) => {
    const value = error as { code?: string; cause?: { code?: string } };
    return value.code ?? value.cause?.code;
  };
  const code = (action: Promise<unknown>) => action.then(() => 'succeeded', failureCode);

  it('blocks an ordinary user from adding an override for their organization', async () => {
    const result = await code(
      withTenantTransaction(pool, asOrdinaryOwner(), (db) =>
        db.execute(sql`INSERT INTO feature_flag_overrides
          (id, flag_key, target_type, target_value, enabled)
          VALUES (${fixtures.id()}, 'public_enrollment', 'ORGANIZATION', ${orgA}, true)`),
      ),
    );
    expect(result).toBe('42501');
  });

  it('blocks an ordinary user from granting themselves a platform role', async () => {
    const result = await code(
      withTenantTransaction(pool, asOrdinaryOwner(), (db) =>
        db.execute(sql`INSERT INTO platform_role_assignments (id, user_id, role_id, granted_by)
          SELECT ${fixtures.id()}, ${owner.id}, id, 'me' FROM roles WHERE code = 'platform_admin'`),
      ),
    );
    expect(result).toBe('42501');
  });

  it('hides organization-specific overrides from other customers', async () => {
    await setOverride('partner_portal', 'ORGANIZATION', orgB, true).expect(200);
    const seen = async (organizationId: string, userId: string) => {
      const result = await withTenantTransaction(
        pool,
        trustTenantContext(organizationId, userId),
        (db) =>
          db.execute<{ target_value: string }>(
            sql`SELECT target_value FROM feature_flag_overrides WHERE target_type = 'ORGANIZATION'`,
          ),
      );
      return result.rows.map((row) => row.target_value);
    };
    expect(await seen(orgA, owner.id)).not.toContain(orgB);
    expect(await seen(orgB, otherOwner.id)).toContain(orgB);
    const noContext = await pool.query(
      `SELECT 1 FROM feature_flag_overrides WHERE target_type = 'ORGANIZATION'`,
    );
    expect(noContext.rows).toEqual([]);
  });

  it('stops a user forging an allowed platform audit event, or someone else denied one', async () => {
    const insert = (actor: string, outcome: string) =>
      code(
        withTenantTransaction(pool, asOrdinaryOwner(), (db) =>
          db.execute(sql`INSERT INTO platform_audit_events
            (id, actor_user_id, action, outcome, correlation_id)
            VALUES (${fixtures.id()}, ${actor}, 'forged', ${outcome}, 'forged')`),
        ),
      );
    expect(await insert(owner.id, 'ALLOWED')).toBe('42501');
    expect(await insert(admin.id, 'DENIED')).toBe('42501');
    expect(await insert(owner.id, 'DENIED')).toBe('succeeded');
  });

  it('does not let an ordinary user read the platform audit log', async () => {
    const result = await withTenantTransaction(pool, asOrdinaryOwner(), (db) =>
      db.execute(sql`SELECT * FROM platform_audit_events`),
    );
    expect(result.rows).toEqual([]);
  });

  it.each([
    ['UPDATE', `UPDATE platform_audit_events SET action = 'changed'`],
    ['DELETE', 'DELETE FROM platform_audit_events'],
    ['TRUNCATE', 'TRUNCATE platform_audit_events'],
  ])('keeps the platform audit log append-only: %s, even for a superuser', async (_name, query) => {
    await expect(fixtures.admin.query(query)).rejects.toThrow(/append-only/);
  });
});

describe('granting a platform role', () => {
  it('refuses an unknown user', async () => {
    await expect(
      grantPlatformRole(testEnv.adminDatabaseUrl, {
        userId: fixtures.id(),
        roleCode: 'platform_admin',
        operator: 'test',
      }),
    ).rejects.toThrow(/User not found/);
  });

  it('is repeatable, and records each run', async () => {
    const user = await fixtures.user('Repeat admin');
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await grantPlatformRole(testEnv.adminDatabaseUrl, {
        userId: user.id,
        roleCode: 'platform_admin',
        operator: 'test',
      });
    }
    expect(await platformEvents('platform.role.granted', user.id)).toHaveLength(2);
    const { rows } = await fixtures.admin.query(
      'SELECT 1 FROM platform_role_assignments WHERE user_id = $1',
      [user.id],
    );
    expect(rows).toHaveLength(1);
  });
});
