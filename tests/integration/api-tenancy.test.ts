import type { NestExpressApplication } from '@nestjs/platform-express';
import { createApp } from '@unyzo/api';
import { errorResponse } from '@unyzo/contracts';
import { DevAuthProvider } from '@unyzo/auth';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testEnv } from '../support/env.js';
import {
  Fixtures,
  startApi,
  testConfig,
  tokens,
  uuidSequence,
  type TestUser,
} from '../support/fixtures.js';

const fixtures = new Fixtures(uuidSequence('c0000000'));
let app: NestExpressApplication;

let acme: string;
let northwind: string;
let msp: string;
let acmeOwner: TestUser;
let acmeAuditor: TestUser;
let northwindOwner: TestUser;
let mspTech: TestUser;
let acmeOwnerMember: string;
let acmeAuditorMember: string;
let northwindOwnerMember: string;

const api = () => request(app.getHttpServer());

function as(user: TestUser, organizationId?: string) {
  const headers: Record<string, string> = { authorization: `Bearer ${user.token}` };
  if (organizationId) headers['x-organization-id'] = organizationId;
  return headers;
}

beforeAll(async () => {
  acme = await fixtures.organization('BUSINESS', 'Acme');
  northwind = await fixtures.organization('BUSINESS', 'Northwind');
  msp = await fixtures.organization('MSP', 'Bluebridge');
  acmeOwner = await fixtures.user('Acme owner');
  acmeAuditor = await fixtures.user('Acme auditor');
  northwindOwner = await fixtures.user('Northwind owner');
  mspTech = await fixtures.user('MSP technician');
  acmeOwnerMember = await fixtures.member(acme, acmeOwner.id, 'business_owner');
  acmeAuditorMember = await fixtures.member(acme, acmeAuditor.id, 'business_auditor');
  northwindOwnerMember = await fixtures.member(northwind, northwindOwner.id, 'business_owner');
  await fixtures.member(msp, mspTech.id, 'partner_technician');
  // Enrollment opens only for this test-only country, so that other tests still see it closed.
  await fixtures.admin.query(
    `INSERT INTO feature_flag_overrides (id, flag_key, target_type, target_value, enabled)
     VALUES ($1, 'public_enrollment', 'COUNTRY', 'ZZ', true)`,
    [fixtures.id()],
  );
  app = await startApi();
});

afterAll(async () => {
  await app.close();
  await fixtures.close();
});

describe('authentication', () => {
  it('leaves only the health check public', async () => {
    await api().get('/v1/health').expect(200, { status: 'ok' });
    await api().get('/v1/me').expect(401);
    await api().get('/v1/organizations/current').expect(401);
    await api().get('/v1/audit-events').expect(401);
  });

  it('rejects malformed, forged and expired tokens', async () => {
    const forged = await new DevAuthProvider('z'.repeat(40), 'test').issue(acmeOwner.subject);
    const expired = await new DevAuthProvider(testEnv.devAuthSecret, 'test', '-1m').issue(
      acmeOwner.subject,
    );
    for (const header of [
      'Bearer not-a-token',
      `Bearer ${forged}`,
      `Bearer ${expired}`,
      `Basic ${acmeOwner.token}`,
      `Bearer ${acmeOwner.token} extra`,
    ]) {
      const response = await api().get('/v1/me').set('authorization', header).expect(401);
      expect(response.body.error.code).toBe('UNAUTHENTICATED');
    }
  });

  it('rejects a valid token for an identity Unyzo does not know', async () => {
    const token = await tokens.issue('never-provisioned');
    await api().get('/v1/me').set('authorization', `Bearer ${token}`).expect(401);
  });

  it('rejects a disabled user immediately', async () => {
    const user = await fixtures.user('To be disabled');
    await api().get('/v1/me').set(as(user)).expect(200);
    await fixtures.admin.query(`UPDATE users SET status = 'DISABLED' WHERE id = $1`, [user.id]);
    await api().get('/v1/me').set(as(user)).expect(401);
  });

  it('shows a signed-in user only their own memberships', async () => {
    const response = await api().get('/v1/me').set(as(acmeOwner)).expect(200);
    expect(response.body.user.id).toBe(acmeOwner.id);
    expect(response.body.memberships).toEqual([
      { organizationId: acme, organizationName: 'Acme', organizationType: 'BUSINESS' },
    ]);
  });
});

describe('same-organization access', () => {
  it('returns the organization and the caller permissions', async () => {
    const response = await api()
      .get('/v1/organizations/current')
      .set(as(acmeOwner, acme))
      .expect(200);
    expect(response.body.id).toBe(acme);
    expect(response.body.permissions).toContain('org.members.manage');
  });

  it('lists only that organization members, with their roles', async () => {
    const response = await api()
      .get('/v1/organizations/current/members')
      .set(as(acmeAuditor, acme))
      .expect(200);
    const summary = response.body.data.map((m: { id: string; roles: string[] }) => [m.id, m.roles]);
    expect(summary).toEqual([
      [acmeAuditorMember, ['business_auditor']],
      [acmeOwnerMember, ['business_owner']],
    ]);
  });
});

describe('AT-001: cross-organization access', () => {
  it('denies a member of another organization, returning no data', async () => {
    for (const path of ['current', 'current/members']) {
      const response = await api()
        .get(`/v1/organizations/${path}`)
        .set(as(northwindOwner, acme))
        .expect(403);
      expect(response.body.error.code).toBe('ORGANIZATION_ACCESS_DENIED');
      expect(JSON.stringify(response.body)).not.toContain('Acme');
    }
  });

  it('gives the same response for an organization that does not exist', async () => {
    const real = await api()
      .get('/v1/organizations/current')
      .set(as(northwindOwner, acme))
      .expect(403);
    const missing = await api()
      .get('/v1/organizations/current')
      .set(as(northwindOwner, fixtures.id()))
      .expect(403);
    expect(missing.body.error.code).toBe(real.body.error.code);
    expect(missing.body.error.message).toBe(real.body.error.message);
  });

  it('cannot act on another organization record using its own context', async () => {
    const response = await api()
      .post(`/v1/organizations/current/members/${acmeAuditorMember}/suspend`)
      .set(as(northwindOwner, northwind))
      .expect(404);
    expect(response.body.error.code).toBe('NOT_FOUND');
    const { rows } = await fixtures.admin.query<{ status: string }>(
      'SELECT status FROM organization_members WHERE id = $1',
      [acmeAuditorMember],
    );
    expect(rows[0]?.status).toBe('ACTIVE');
  });

  it('requires a well-formed organization header', async () => {
    await api().get('/v1/organizations/current').set(as(acmeOwner)).expect(400);
    const response = await api()
      .get('/v1/organizations/current')
      .set(as(acmeOwner, "' OR 1=1 --"))
      .expect(400);
    expect(response.body.error.code).toBe('ORGANIZATION_REQUIRED');
  });

  it('records the denied attempt for the targeted organization', async () => {
    const before = (await fixtures.auditEvents(acme)).length;
    await api().get('/v1/organizations/current').set(as(northwindOwner, acme)).expect(403);
    const events = await fixtures.auditEvents(acme);
    expect(events.length).toBe(before + 1);
    expect(events.at(-1)).toMatchObject({
      action: 'access.denied',
      outcome: 'DENIED',
      actor_user_id: northwindOwner.id,
      metadata: { reason: 'NOT_A_MEMBER', requiredPermission: 'org.read' },
    });
  });

  it('keeps denied attempts out of the attacker view of the audit log', async () => {
    const attackerOrg = await fixtures.organization('BUSINESS', 'Attacker org');
    const attacker = await fixtures.user('Attacker');
    await fixtures.member(attackerOrg, attacker.id, 'business_owner');
    await api().get('/v1/organizations/current').set(as(attacker, acme)).expect(403);

    const victimEvents = await fixtures.auditEvents(acme);
    expect(victimEvents.at(-1)?.actor_user_id).toBe(attacker.id);
    const response = await api().get('/v1/audit-events').set(as(attacker, attackerOrg)).expect(200);
    expect(response.body.data).toEqual([]);
  });
});

describe('AT-002: forged organization in the request body', () => {
  it('rejects organization_id on a tenant mutation and changes nothing', async () => {
    const target = await fixtures.user('Forgery target');
    const targetMember = await fixtures.member(northwind, target.id, 'license_manager');
    for (const field of ['organization_id', 'organizationId']) {
      const response = await api()
        .post(`/v1/organizations/current/members/${targetMember}/suspend`)
        .set(as(northwindOwner, northwind))
        .send({ [field]: acme })
        .expect(400);
      expect(response.body.error.code).toBe('VALIDATION_FAILED');
    }
    const { rows } = await fixtures.admin.query<{ status: string }>(
      'SELECT status FROM organization_members WHERE id = $1',
      [targetMember],
    );
    expect(rows[0]?.status).toBe('ACTIVE');
  });

  it('ignores an organization named in a query string', async () => {
    const response = await api()
      .get(`/v1/organizations/current?organization_id=${acme}`)
      .set(as(northwindOwner, northwind))
      .expect(200);
    expect(response.body.id).toBe(northwind);
  });

  it('rejects a forged ID when creating an organization', async () => {
    const self = await startApi();
    try {
      await request(self.getHttpServer())
        .post('/v1/organizations')
        .set(as(acmeOwner))
        .send({ id: acme, name: 'Forged', type: 'BUSINESS', countryCode: 'IN', currency: 'INR' })
        .expect(400);
    } finally {
      await self.close();
    }
  });
});

describe('AT-003 and partner relationships', () => {
  it('denies a technician with no relationship to the customer, and audits it', async () => {
    const response = await api()
      .get('/v1/organizations/current')
      .set(as(mspTech, northwind))
      .expect(403);
    expect(response.body.error.code).toBe('ORGANIZATION_ACCESS_DENIED');
    expect((await fixtures.auditEvents(northwind)).at(-1)).toMatchObject({
      outcome: 'DENIED',
      actor_user_id: mspTech.id,
    });
  });

  it('denies a technician whose organization has an active relationship but no grant', async () => {
    await fixtures.relationship(msp, acme);
    await api().get('/v1/organizations/current').set(as(mspTech, acme)).expect(403);
    await api().get('/v1/organizations/current/members').set(as(mspTech, acme)).expect(403);
    await api().get('/v1/audit-events').set(as(mspTech, acme)).expect(403);
  });

  it('lets a technician in through a live grant, only for what it grants (ADR-024)', async () => {
    const provider = await fixtures.organization('MSP', 'Granted MSP');
    const tech = await fixtures.user('Granted technician');
    const techMember = await fixtures.member(provider, tech.id, 'partner_technician');
    const relationship = await fixtures.relationship(provider, northwind);
    const grant = await fixtures.grant(
      relationship,
      provider,
      northwind,
      techMember,
      northwindOwner.id,
    );
    // The grant holds org.read and license.read: reading the organization works.
    await api().get('/v1/organizations/current').set(as(tech, northwind)).expect(200);
    // Audit is never grantable.
    const denied = await api().get('/v1/audit-events').set(as(tech, northwind)).expect(403);
    expect(denied.body.error.code).toBe('PERMISSION_DENIED');
    const { rows } = await fixtures.admin.query(
      `SELECT via_grant_id, via_organization_id FROM audit_events
       WHERE organization_id = $1 AND actor_user_id = $2 ORDER BY occurred_at DESC, id LIMIT 1`,
      [northwind, tech.id],
    );
    expect(rows[0]).toEqual({ via_grant_id: grant, via_organization_id: provider });
  });

  it('does not extend partner-admin rights to customers', async () => {
    const provider = await fixtures.organization('MSP', 'Admin MSP');
    const admin = await fixtures.user('MSP admin');
    await fixtures.member(provider, admin.id, 'partner_admin');
    await fixtures.relationship(provider, northwind);
    await api().get('/v1/organizations/current').set(as(admin, provider)).expect(200);
    await api().get('/v1/organizations/current').set(as(admin, northwind)).expect(403);
  });

  it('lets a technician into their own organization, limited by their role', async () => {
    await api().get('/v1/organizations/current').set(as(mspTech, msp)).expect(200);
    const response = await api().get('/v1/audit-events').set(as(mspTech, msp)).expect(403);
    expect(response.body.error.code).toBe('PERMISSION_DENIED');
    expect((await fixtures.auditEvents(msp)).at(-1)).toMatchObject({
      outcome: 'DENIED',
      metadata: { reason: 'MISSING_PERMISSION', requiredPermission: 'audit.read' },
    });
  });
});

describe('member suspension', () => {
  it('requires the manage permission', async () => {
    const response = await api()
      .post(`/v1/organizations/current/members/${acmeOwnerMember}/suspend`)
      .set(as(acmeAuditor, acme))
      .expect(403);
    expect(response.body.error.code).toBe('PERMISSION_DENIED');
  });

  it('removes access on the next request, and repeating it adds no second audit event', async () => {
    const organization = await fixtures.organization('BUSINESS', 'Suspension org');
    const owner = await fixtures.user('Suspending owner');
    const member = await fixtures.user('Suspended member');
    await fixtures.member(organization, owner.id, 'business_owner');
    const memberId = await fixtures.member(organization, member.id, 'business_auditor');

    await api().get('/v1/organizations/current').set(as(member, organization)).expect(200);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await api()
        .post(`/v1/organizations/current/members/${memberId}/suspend`)
        .set(as(owner, organization))
        .expect(200);
      expect(response.body).toEqual({ id: memberId, status: 'SUSPENDED' });
    }
    await api().get('/v1/organizations/current').set(as(member, organization)).expect(403);

    const suspensions = (await fixtures.auditEvents(organization)).filter(
      (event) => event.action === 'organization.member.suspended',
    );
    expect(suspensions).toHaveLength(1);
    expect(suspensions[0]).toMatchObject({ actor_user_id: owner.id, target_id: memberId });
  });

  it('refuses to suspend yourself', async () => {
    const response = await api()
      .post(`/v1/organizations/current/members/${northwindOwnerMember}/suspend`)
      .set(as(northwindOwner, northwind))
      .expect(409);
    expect(response.body.error.code).toBe('CANNOT_SUSPEND_SELF');
  });

  it('leaves one owner active when two owners suspend each other at once', async () => {
    const organization = await fixtures.organization('BUSINESS', 'Mutual suspension org');
    const first = await fixtures.user('First owner');
    const second = await fixtures.user('Second owner');
    const firstMember = await fixtures.member(organization, first.id, 'business_owner');
    const secondMember = await fixtures.member(organization, second.id, 'business_owner');

    // Holding the lock lets both requests pass the access guard and then queue, forcing a real race.
    const lockHolder = await fixtures.admin.connect();
    let results: { status: number }[];
    try {
      await lockHolder.query('BEGIN');
      await lockHolder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `membership:${organization}`,
      ]);
      const pending = Promise.all([
        api()
          .post(`/v1/organizations/current/members/${secondMember}/suspend`)
          .set(as(first, organization)),
        api()
          .post(`/v1/organizations/current/members/${firstMember}/suspend`)
          .set(as(second, organization)),
      ]);
      await expect
        .poll(
          async () => {
            const waiting = await fixtures.admin.query<{ count: string }>(
              `SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`,
            );
            return waiting.rows[0]?.count;
          },
          { timeout: 10_000 },
        )
        .toBe('2');
      await lockHolder.query('COMMIT');
      results = await pending;
    } finally {
      await lockHolder.query('ROLLBACK');
      lockHolder.release();
    }
    expect(results.map((r) => r.status).sort()).toEqual([200, 403]);
    const { rows } = await fixtures.admin.query<{ active: string }>(
      `SELECT count(*) AS active FROM organization_members
       WHERE organization_id = $1 AND status = 'ACTIVE'`,
      [organization],
    );
    expect(rows[0]?.active).toBe('1');
  });
});

describe('organization creation', () => {
  const newOrganization = {
    name: 'Fresh Co',
    type: 'BUSINESS',
    countryCode: 'ZZ',
    currency: 'INR',
  };

  it('is blocked by default during the invite-only beta', async () => {
    const response = await api()
      .post('/v1/organizations')
      .set(as(acmeOwner))
      .send({ ...newOrganization, countryCode: 'IN' })
      .expect(403);
    expect(response.body.error.code).toBe('FEATURE_DISABLED');
  });

  it('creates an isolated organization with the creator as owner when enabled', async () => {
    const self = await startApi();
    try {
      const creator = await fixtures.user('Creator');
      const created = await request(self.getHttpServer())
        .post('/v1/organizations')
        .set(as(creator))
        .send(newOrganization)
        .expect(201);
      const id: string = created.body.id;

      const current = await request(self.getHttpServer())
        .get('/v1/organizations/current')
        .set(as(creator, id))
        .expect(200);
      expect(current.body.permissions).toContain('org.members.manage');
      await request(self.getHttpServer())
        .get('/v1/organizations/current')
        .set(as(acmeOwner, id))
        .expect(403);
      // Creation, then the outsider's denied attempt just above.
      expect((await fixtures.auditEvents(id)).map((event) => event.action)).toEqual([
        'organization.created',
        'access.denied',
      ]);
    } finally {
      await self.close();
    }
  });

  it('gives partner organizations a partner admin, not a business owner', async () => {
    const self = await startApi();
    try {
      const creator = await fixtures.user('MSP creator');
      const created = await request(self.getHttpServer())
        .post('/v1/organizations')
        .set(as(creator))
        .send({ ...newOrganization, type: 'MSP' })
        .expect(201);
      const members = await request(self.getHttpServer())
        .get('/v1/organizations/current/members')
        .set(as(creator, created.body.id))
        .expect(200);
      expect(members.body.data[0].roles).toEqual(['partner_admin']);
    } finally {
      await self.close();
    }
  });

  it('rolls everything back when one step fails', async () => {
    const self = await startApi();
    const nonexistentUser = fixtures.id();
    try {
      const { rows: before } = await fixtures.admin.query<{ count: string }>(
        'SELECT count(*) FROM organizations',
      );
      const { OrganizationsService } =
        await import('../../apps/api/src/modules/organizations.service.js');
      const service = self.get(OrganizationsService);
      // The membership insert fails its foreign key after the organization insert succeeded.
      await expect(
        service.create(
          nonexistentUser,
          { name: 'Rollback', type: 'BUSINESS', countryCode: 'IN', currency: 'INR' },
          'test-correlation',
        ),
      ).rejects.toThrow();
      const { rows: after } = await fixtures.admin.query<{ count: string }>(
        'SELECT count(*) FROM organizations',
      );
      expect(after[0]?.count).toBe(before[0]?.count);
    } finally {
      await self.close();
    }
  });
});

describe('audit log API', () => {
  it('is limited to its organization and paginates without gaps or repeats', async () => {
    const organization = await fixtures.organization('BUSINESS', 'Audit org');
    const auditor = await fixtures.user('Audit reader');
    await fixtures.member(organization, auditor.id, 'business_auditor');
    const ids: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      const id = fixtures.id();
      ids.push(id);
      // A shared timestamp is the hardest case for keyset pagination.
      await fixtures.admin.query(
        `INSERT INTO audit_events (id, organization_id, action, outcome, correlation_id, occurred_at)
         VALUES ($1, $2, 'test.event', 'ALLOWED', 'test', '2026-01-01T00:00:00.123456Z')`,
        [id, organization],
      );
    }

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query: Record<string, string | number> = { limit: 2 };
      if (cursor) query['cursor'] = cursor;
      const response = await api()
        .get('/v1/audit-events')
        .query(query)
        .set(as(auditor, organization))
        .expect(200);
      seen.push(...response.body.data.map((event: { id: string }) => event.id));
      cursor = response.body.nextCursor;
      pages += 1;
    } while (cursor && pages < 10);

    expect(pages).toBe(3);
    expect([...seen].sort()).toEqual([...ids].sort());
  });

  it('rejects an invalid cursor and an out-of-range limit', async () => {
    await api()
      .get('/v1/audit-events')
      .query({ cursor: 'not-a-cursor' })
      .set(as(acmeAuditor, acme))
      .expect(400);
    await api()
      .get('/v1/audit-events')
      .query({ limit: 1000 })
      .set(as(acmeAuditor, acme))
      .expect(400);
  });
});

describe('API error contract', () => {
  it('uses one error shape for unknown routes, with no framework details', async () => {
    const response = await api().get('/v1/does-not-exist').set(as(acmeOwner)).expect(404);
    expect(response.body).toEqual({
      error: {
        code: 'NOT_FOUND',
        message: 'Not found',
        correlationId: expect.any(String),
      },
    });
    expect(response.headers['x-powered-by']).toBeUndefined();
  });

  it('rejects malformed JSON without echoing it', async () => {
    const response = await api()
      .post('/v1/dev-auth/token')
      .set('content-type', 'application/json')
      .send('{"subject": SECRET-INPUT')
      .expect(400);
    expect(response.body.error.code).toBe('BAD_REQUEST');
    expect(JSON.stringify(response.body)).not.toContain('SECRET-INPUT');
  });

  it('reuses a safe correlation ID and replaces an unsafe one', async () => {
    const safe = await api().get('/v1/health').set('x-correlation-id', 'abc-12345').expect(200);
    expect(safe.headers['x-correlation-id']).toBe('abc-12345');
    const unsafe = await api()
      .get('/v1/health')
      .set('x-correlation-id', 'evil value <script>')
      .expect(200);
    expect(unsafe.headers['x-correlation-id']).not.toContain('evil');
  });
});

describe('startup safety', () => {
  it('refuses a database role that bypasses row-level security', async () => {
    await expect(createApp(testConfig({ DATABASE_URL: testEnv.adminDatabaseUrl }))).rejects.toThrow(
      /bypasses row-level security/,
    );
  });

  it('only issues dev tokens for seeded synthetic users', async () => {
    await api().post('/v1/dev-auth/token').send({ subject: acmeOwner.subject }).expect(400);
  });
});

describe('error responses match the documented Error schema', () => {
  it.each([
    ['unauthenticated', () => api().get('/v1/me'), 401],
    ['missing organization', () => api().get('/v1/organizations/current').set(as(acmeOwner)), 400],
    ['forbidden', () => api().get('/v1/organizations/current').set(as(northwindOwner, acme)), 403],
    ['not found', () => api().get('/v1/nowhere').set(as(acmeOwner)), 404],
    [
      'invalid input',
      () => api().get('/v1/audit-events').query({ limit: 0 }).set(as(acmeAuditor, acme)),
      400,
    ],
  ])('%s', async (_name, call, status) => {
    const response = await call().expect(status);
    expect(errorResponse.safeParse(response.body).success).toBe(true);
  });
});
