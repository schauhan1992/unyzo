import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  trustGrantedTenantContext,
  trustTenantContext,
  withTenantTransaction,
} from '@unyzo/tenancy';
import { appPool, Fixtures, startApi, uuidSequence, type TestUser } from '../support/fixtures.js';

/**
 * Partners and grants (ADR-024, Phase 3 slice 2): a partner's staff work inside a customer only
 * through a live grant, for exactly what it grants (AT-003, AT-004, AT-016).
 */

const fixtures = new Fixtures(uuidSequence('d1000000'));
let app: NestExpressApplication;

let acme: string;
let globex: string;
let bluebridge: string;
let redwood: string;
let acmeOwner: TestUser;
let globexOwner: TestUser;
let blueAdmin: TestUser;
let blueTech: TestUser;
let redAdmin: TestUser;
let redTech: TestUser;
let blueTechMember: string;
let redTechMember: string;

const api = () => request(app.getHttpServer());

function as(user: TestUser, organizationId: string) {
  return { authorization: `Bearer ${user.token}`, 'x-organization-id': organizationId };
}

const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();

/** A customer invites, the partner requests with the code, the customer approves. */
async function connect(customer: string, owner: TestUser, partner: string, admin: TestUser) {
  const invitation = await api()
    .post('/v1/partner-invitations')
    .set(as(owner, customer))
    .expect(201);
  const requested = await api()
    .post('/v1/relationships')
    .set(as(admin, partner))
    .send({ code: invitation.body.code })
    .expect(201);
  await api()
    .post(`/v1/relationships/${requested.body.id}/approve`)
    .set(as(owner, customer))
    .expect(200);
  return requested.body.id as string;
}

async function grant(
  customer: string,
  owner: TestUser,
  relationshipId: string,
  membershipId: string,
  permissions: string[] = ['org.read', 'license.read'],
) {
  const response = await api()
    .post(`/v1/relationships/${relationshipId}/grants`)
    .set(as(owner, customer))
    .send({ membershipId, permissions, validUntil: inDays(30) })
    .expect(201);
  return response.body.id as string;
}

const current = (user: TestUser, organizationId: string) =>
  api().get('/v1/organizations/current').set(as(user, organizationId));

beforeAll(async () => {
  acme = await fixtures.organization('BUSINESS', 'Acme Grants');
  globex = await fixtures.organization('BUSINESS', 'Globex Grants');
  bluebridge = await fixtures.organization('MSP', 'Bluebridge Grants');
  redwood = await fixtures.organization('RESELLER', 'Redwood Grants');
  acmeOwner = await fixtures.user('Acme owner');
  globexOwner = await fixtures.user('Globex owner');
  blueAdmin = await fixtures.user('Blue admin');
  blueTech = await fixtures.user('Blue technician');
  redAdmin = await fixtures.user('Red admin');
  redTech = await fixtures.user('Red technician');
  await fixtures.member(acme, acmeOwner.id, 'business_owner');
  await fixtures.member(globex, globexOwner.id, 'business_owner');
  await fixtures.member(bluebridge, blueAdmin.id, 'partner_admin');
  blueTechMember = await fixtures.member(bluebridge, blueTech.id, 'partner_technician');
  await fixtures.member(redwood, redAdmin.id, 'partner_admin');
  redTechMember = await fixtures.member(redwood, redTech.id, 'partner_technician');
  app = await startApi();
});

afterAll(async () => {
  await app.close();
  await fixtures.close();
});

describe('connecting a partner (D27)', () => {
  it('needs a code from the customer, used once, then the customer’s approval', async () => {
    const invitation = await api()
      .post('/v1/partner-invitations')
      .set(as(acmeOwner, acme))
      .expect(201);
    expect(invitation.body.code).toMatch(/^[A-Z2-9]{5}-[A-Z2-9]{5}-[A-Z2-9]{5}-[A-Z2-9]{5}$/);
    // The code is shown once and never stored: only its hash.
    const listed = await api().get('/v1/partner-invitations').set(as(acmeOwner, acme)).expect(200);
    expect(JSON.stringify(listed.body)).not.toContain(invitation.body.code);
    const { rows } = await fixtures.admin.query(
      'SELECT code_hash FROM partner_invitations WHERE id = $1',
      [invitation.body.id],
    );
    expect(rows[0]?.code_hash).toMatch(/^[0-9a-f]{64}$/);

    // Typed in lower case, without dashes: still the same code.
    const requested = await api()
      .post('/v1/relationships')
      .set(as(blueAdmin, bluebridge))
      .send({ code: invitation.body.code.replaceAll('-', '').toLowerCase() })
      .expect(201);
    expect(requested.body).toMatchObject({
      status: 'PENDING',
      side: 'PARTNER',
      type: 'MSP',
      customer: { id: acme, name: 'Acme Grants' },
    });
    // Used once.
    const again = await api()
      .post('/v1/relationships')
      .set(as(redAdmin, redwood))
      .send({ code: invitation.body.code })
      .expect(404);
    expect(again.body.error.code).toBe('INVITATION_INVALID');

    // Pending grants nothing, and only the customer decides.
    await api()
      .post(`/v1/relationships/${requested.body.id}/approve`)
      .set(as(blueAdmin, bluebridge))
      .expect(409);
    const seen = await api().get('/v1/relationships').set(as(acmeOwner, acme)).expect(200);
    expect(seen.body.data).toContainEqual(
      expect.objectContaining({ id: requested.body.id, side: 'CUSTOMER', status: 'PENDING' }),
    );
    const approved = await api()
      .post(`/v1/relationships/${requested.body.id}/approve`)
      .set(as(acmeOwner, acme))
      .expect(200);
    expect(approved.body.status).toBe('ACTIVE');

    // A relationship alone grants nothing (ADR-002).
    await current(blueTech, acme).expect(403);
    await current(blueAdmin, acme).expect(403);

    const actions = (await fixtures.auditEvents(acme)).map((e) => e.action);
    expect(actions).toEqual(
      expect.arrayContaining(['partner.invitation_created', 'partner.relationship_approved']),
    );
    expect(JSON.stringify(await fixtures.auditEvents(acme))).not.toContain(invitation.body.code);
  });

  it('refuses unknown, expired and wrong-way codes, and a second relationship', async () => {
    const unknown = await api()
      .post('/v1/relationships')
      .set(as(redAdmin, redwood))
      .send({ code: 'AAAAA-BBBBB-CCCCC-DDDDD' })
      .expect(404);
    expect(unknown.body.error.code).toBe('INVITATION_INVALID');

    const expired = await api()
      .post('/v1/partner-invitations')
      .set(as(globexOwner, globex))
      .expect(201);
    await fixtures.admin.query(
      `UPDATE partner_invitations SET created_at = now() - interval '8 days',
         expires_at = now() - interval '1 day' WHERE id = $1`,
      [expired.body.id],
    );
    await api()
      .post('/v1/relationships')
      .set(as(redAdmin, redwood))
      .send({ code: expired.body.code })
      .expect(404);

    // A partner doesn't invite, and a business doesn't ask to work for others.
    const wrongWay = await api()
      .post('/v1/partner-invitations')
      .set(as(blueAdmin, bluebridge))
      .expect(400);
    expect(wrongWay.body.error.code).toBe('WRONG_ORGANIZATION_TYPE');
    const fresh = await api()
      .post('/v1/partner-invitations')
      .set(as(globexOwner, globex))
      .expect(201);
    await api()
      .post('/v1/relationships')
      .set(as(acmeOwner, acme))
      .send({ code: fresh.body.code })
      .expect(400);

    // One pending or active relationship per partner and customer.
    await connect(globex, globexOwner, redwood, redAdmin);
    const second = await api()
      .post('/v1/partner-invitations')
      .set(as(globexOwner, globex))
      .expect(201);
    const duplicate = await api()
      .post('/v1/relationships')
      .set(as(redAdmin, redwood))
      .send({ code: second.body.code })
      .expect(409);
    expect(duplicate.body.error.code).toBe('RELATIONSHIP_EXISTS');
  });
});

describe('grants (D28, D29, AT-003)', () => {
  it('lets a named person in for exactly what the customer grants', async () => {
    const customer = await fixtures.organization('BUSINESS', 'Initech Grants');
    const owner = await fixtures.user('Initech owner');
    await fixtures.member(customer, owner.id, 'business_owner');
    const relationshipId = await connect(customer, owner, bluebridge, blueAdmin);

    // The customer sees the partner's staff, to choose whom to grant.
    const staff = await api()
      .get(`/v1/relationships/${relationshipId}/staff`)
      .set(as(owner, customer))
      .expect(200);
    expect(staff.body.data.map((s: { displayName: string }) => s.displayName)).toEqual([
      'Blue admin',
      'Blue technician',
    ]);

    const grantId = await grant(customer, owner, relationshipId, blueTechMember);
    const me = await api()
      .get('/v1/me')
      .set({ authorization: `Bearer ${blueTech.token}` })
      .expect(200);
    expect(me.body.grants).toEqual([
      expect.objectContaining({
        organizationId: customer,
        organizationName: 'Initech Grants',
        partnerOrganizationId: bluebridge,
      }),
    ]);

    await current(blueTech, customer).expect(200);
    // Not granted: connections, partner settings, audit.
    for (const path of ['/v1/connections', '/v1/relationships', '/v1/audit-events']) {
      const denied = await api().get(path).set(as(blueTech, customer)).expect(403);
      expect(denied.body.error.code).toBe('PERMISSION_DENIED');
    }
    // Their colleague has no grant, even though the partner is approved.
    await current(blueAdmin, customer).expect(403);

    // A grant to this customer opens nothing else.
    await current(blueTech, globex).expect(403);
    await current(blueTech, acme).expect(403);

    const denied = (await fixtures.auditEvents(customer)).filter((e) => e.outcome === 'DENIED');
    expect(denied.length).toBeGreaterThan(0);
    const { rows } = await fixtures.admin.query(
      `SELECT DISTINCT via_grant_id, via_organization_id FROM audit_events
       WHERE organization_id = $1 AND actor_user_id = $2`,
      [customer, blueTech.id],
    );
    expect(rows).toEqual([{ via_grant_id: grantId, via_organization_id: bluebridge }]);
  });

  it('never carries the partner’s own roles into the customer', async () => {
    const customer = await fixtures.organization('BUSINESS', 'Umbrella Grants');
    const owner = await fixtures.user('Umbrella owner');
    await fixtures.member(customer, owner.id, 'business_owner');
    const relationshipId = await connect(customer, owner, bluebridge, blueAdmin);
    const adminMember = (
      await api().get(`/v1/relationships/${relationshipId}/staff`).set(as(owner, customer))
    ).body.data.find((s: { displayName: string }) => s.displayName === 'Blue admin').membershipId;
    await grant(customer, owner, relationshipId, adminMember, ['org.read']);
    // partner_admin holds partner.relationship.manage at Bluebridge, never at the customer.
    await current(blueAdmin, customer).expect(200);
    await api().get('/v1/relationships').set(as(blueAdmin, customer)).expect(403);
    await api().post('/v1/partner-invitations').set(as(blueAdmin, customer)).expect(403);
  });

  it('accepts only grantable permissions, for up to a year, to the partner’s own staff', async () => {
    const customer = await fixtures.organization('BUSINESS', 'Hooli Grants');
    const owner = await fixtures.user('Hooli owner');
    await fixtures.member(customer, owner.id, 'business_owner');
    const relationshipId = await connect(customer, owner, bluebridge, blueAdmin);
    const post = (body: Record<string, unknown>) =>
      api()
        .post(`/v1/relationships/${relationshipId}/grants`)
        .set(as(owner, customer))
        .send({ membershipId: blueTechMember, validUntil: inDays(30), ...body });

    for (const permissions of [
      ['audit.read'],
      ['license.action.approve'],
      ['billing.manage'],
      [],
    ]) {
      await post({ permissions }).expect(400);
    }
    await post({ permissions: ['org.read'], validUntil: inDays(-1) }).expect(400);
    await post({ permissions: ['org.read'], validUntil: inDays(400) }).expect(400);
    // Another partner's technician isn't this partner's staff.
    await post({ permissions: ['org.read'], membershipId: redTechMember }).expect(404);

    // The database refuses the same, whatever the API does.
    const id = await grant(customer, owner, relationshipId, blueTechMember, ['org.read']);
    const tooLong = await fixtures.admin
      .query(
        `UPDATE access_grants SET valid_until = created_at + interval '400 days' WHERE id = $1`,
        [id],
      )
      .then(
        () => 'ok',
        (error: { code?: string }) => error.code,
      );
    expect(tooLong).toBe('23514');
    const wider = await fixtures.admin
      .query(`UPDATE access_grants SET actions = ARRAY['audit.read'] WHERE id = $1`, [id])
      .then(
        () => 'ok',
        (error: { code?: string }) => error.code,
      );
    expect(wider).toBe('23514');

    // Renewed and changed by the customer only.
    const renewed = await api()
      .put(`/v1/grants/${id}`)
      .set(as(owner, customer))
      .send({ permissions: ['org.read', 'optimization.read'], validUntil: inDays(200) })
      .expect(200);
    expect(renewed.body).toMatchObject({
      permissions: ['optimization.read', 'org.read'],
      live: true,
    });
    await api()
      .put(`/v1/grants/${id}`)
      .set(as(blueAdmin, bluebridge))
      .send({ permissions: ['org.read'], validUntil: inDays(300) })
      .expect(404);
  });
});

describe('revocation and expiry (AT-004)', () => {
  it('stops a revoked or expired grant on the next request', async () => {
    const customer = await fixtures.organization('BUSINESS', 'Stark Grants');
    const owner = await fixtures.user('Stark owner');
    await fixtures.member(customer, owner.id, 'business_owner');
    const relationshipId = await connect(customer, owner, bluebridge, blueAdmin);
    const id = await grant(customer, owner, relationshipId, blueTechMember);
    await current(blueTech, customer).expect(200);

    const revoked = await api()
      .post(`/v1/grants/${id}/revoke`)
      .set(as(owner, customer))
      .expect(200);
    expect(revoked.body).toMatchObject({ live: false });
    const denied = await current(blueTech, customer).expect(403);
    expect(denied.body.error.code).toBe('ORGANIZATION_ACCESS_DENIED');

    const expiring = await grant(customer, owner, relationshipId, blueTechMember);
    await current(blueTech, customer).expect(200);
    await fixtures.admin.query(
      `UPDATE access_grants SET valid_until = now() - interval '1 second' WHERE id = $1`,
      [expiring],
    );
    await current(blueTech, customer).expect(403);
  });

  it('stops every grant when either side ends the relationship', async () => {
    const customer = await fixtures.organization('BUSINESS', 'Wayne Grants');
    const owner = await fixtures.user('Wayne owner');
    await fixtures.member(customer, owner.id, 'business_owner');
    const relationshipId = await connect(customer, owner, bluebridge, blueAdmin);
    await grant(customer, owner, relationshipId, blueTechMember);
    await current(blueTech, customer).expect(200);

    // The partner ends it: the customer's grants go with it.
    const ended = await api()
      .post(`/v1/relationships/${relationshipId}/end`)
      .set(as(blueAdmin, bluebridge))
      .expect(200);
    expect(ended.body.status).toBe('REVOKED');
    await current(blueTech, customer).expect(403);
    const grants = await api()
      .get(`/v1/relationships/${relationshipId}/grants`)
      .set(as(owner, customer))
      .expect(200);
    expect(grants.body.data.every((g: { live: boolean }) => !g.live)).toBe(true);
    await api()
      .post(`/v1/relationships/${relationshipId}/end`)
      .set(as(owner, customer))
      .expect(409);
  });

  it('stops at once when the person, the partner or the relationship is suspended', async () => {
    const customer = await fixtures.organization('BUSINESS', 'Tyrell Grants');
    const owner = await fixtures.user('Tyrell owner');
    await fixtures.member(customer, owner.id, 'business_owner');
    const partner = await fixtures.organization('MSP', 'Short-lived MSP');
    const admin = await fixtures.user('Short-lived admin');
    const tech = await fixtures.user('Short-lived tech');
    await fixtures.member(partner, admin.id, 'partner_admin');
    const techMember = await fixtures.member(partner, tech.id, 'partner_technician');
    const relationshipId = await connect(customer, owner, partner, admin);
    await grant(customer, owner, relationshipId, techMember);
    await current(tech, customer).expect(200);

    await fixtures.admin.query(
      "UPDATE organization_members SET status = 'SUSPENDED' WHERE id = $1",
      [techMember],
    );
    await current(tech, customer).expect(403);
    await fixtures.admin.query("UPDATE organization_members SET status = 'ACTIVE' WHERE id = $1", [
      techMember,
    ]);
    await current(tech, customer).expect(200);

    await fixtures.admin.query("UPDATE organizations SET status = 'SUSPENDED' WHERE id = $1", [
      partner,
    ]);
    await current(tech, customer).expect(403);
    await fixtures.admin.query("UPDATE organizations SET status = 'ACTIVE' WHERE id = $1", [
      partner,
    ]);

    // A relationship ended outside the API, with the grant left in place, still stops it.
    await fixtures.admin.query(
      "UPDATE organization_relationships SET status = 'REVOKED' WHERE id = $1",
      [relationshipId],
    );
    await current(tech, customer).expect(403);
  });
});

describe('two partners on one customer (AT-016)', () => {
  it('keeps each partner to its own relationship, grants and staff', async () => {
    const customer = await fixtures.organization('BUSINESS', 'Cyberdyne Grants');
    const owner = await fixtures.user('Cyberdyne owner');
    await fixtures.member(customer, owner.id, 'business_owner');
    const blue = await connect(customer, owner, bluebridge, blueAdmin);
    const red = await connect(customer, owner, redwood, redAdmin);
    await grant(customer, owner, blue, blueTechMember);
    await grant(customer, owner, red, redTechMember);
    await current(blueTech, customer).expect(200);
    await current(redTech, customer).expect(200);

    const blueSees = await api()
      .get('/v1/relationships')
      .set(as(blueAdmin, bluebridge))
      .expect(200);
    expect(blueSees.body.data.map((r: { id: string }) => r.id)).not.toContain(red);
    // Red's relationship, grants and staff are invisible to Bluebridge.
    await api().get(`/v1/relationships/${red}/grants`).set(as(blueAdmin, bluebridge)).expect(404);
    await api().get(`/v1/relationships/${red}/staff`).set(as(blueAdmin, bluebridge)).expect(404);
    await api().post(`/v1/relationships/${red}/end`).set(as(blueAdmin, bluebridge)).expect(404);
    // Neither partner sees the other's staff in the customer's people list.
    const people = await api()
      .get('/v1/organizations/current/members')
      .set(as(blueTech, customer))
      .expect(200);
    expect(JSON.stringify(people.body)).not.toContain('Red technician');
    // Row-level security itself: acting through a grant, other partners' staff and names are
    // invisible; the customer's own owner sees both partners.
    const pool = appPool();
    try {
      const blueGrant = (
        await api().get(`/v1/relationships/${blue}/grants`).set(as(owner, customer))
      ).body.data[0].id as string;
      const seenBy = (tenant: Parameters<typeof withTenantTransaction>[1]) =>
        withTenantTransaction(pool, tenant, async (_db, client) => {
          const staff = await client.query(
            'SELECT 1 FROM organization_members WHERE organization_id = $1',
            [redwood],
          );
          const names = await client.query('SELECT 1 FROM organizations WHERE id = $1', [redwood]);
          const people = await client.query('SELECT 1 FROM users WHERE id = $1', [redTech.id]);
          return [staff.rowCount, names.rowCount, people.rowCount];
        });
      const ownerId = (
        await fixtures.admin.query<{ user_id: string }>(
          'SELECT user_id FROM organization_members WHERE organization_id = $1',
          [customer],
        )
      ).rows[0]?.user_id as string;
      expect(await seenBy(trustTenantContext(customer, ownerId))).toEqual([2, 1, 1]);
      expect(
        await seenBy(
          trustGrantedTenantContext(customer, blueTech.id, {
            id: blueGrant,
            providerOrganizationId: bluebridge,
          }),
        ),
      ).toEqual([0, 0, 0]);
    } finally {
      await pool.end();
    }
    // Ending one leaves the other.
    await api().post(`/v1/relationships/${blue}/end`).set(as(owner, customer)).expect(200);
    await current(blueTech, customer).expect(403);
    await current(redTech, customer).expect(200);
  });
});
