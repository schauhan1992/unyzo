import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Fixtures, startApi, uuidSequence, type TestUser } from '../support/fixtures.js';

/**
 * A partner's portfolio (ADR-025, Phase 3 slice 3): each person's own customers, read through each
 * grant, each figure only where granted (D31 to D34).
 */

const fixtures = new Fixtures(uuidSequence('d2000000'));
let app: NestExpressApplication;

const E3 = '6fd2c87f-b296-42f0-b197-1e91e994b900';
const api = () => request(app.getHttpServer());
const signedIn = (user: TestUser) => ({ authorization: `Bearer ${user.token}` });

let partner: string;
let tech: TestUser;
let techMember: string;
let otherTech: TestUser;
let otherTechMember: string;

/** A customer whose owner approved the partner. Returns the customer and relationship. */
async function customer(name: string) {
  const id = await fixtures.organization('BUSINESS', name);
  const owner = await fixtures.user(`${name} owner`);
  await fixtures.member(id, owner.id, 'business_owner');
  const relationship = await fixtures.relationship(partner, id);
  return { id, owner, relationship };
}

async function grant(
  c: { id: string; owner: TestUser; relationship: string },
  membershipId: string,
  actions: string[],
) {
  const id = fixtures.id();
  await fixtures.admin.query(
    `INSERT INTO access_grants (id, relationship_id, provider_org_id, customer_org_id,
       principal_membership_id, actions, valid_until, granted_by_user_id)
     VALUES ($1, $2, $3, $4, $5, $6, now() + interval '30 days', $7)`,
    [id, c.relationship, partner, c.id, membershipId, actions, c.owner.id],
  );
  return id;
}

/**
 * A synced connection with E3 (10 bought, 7 assigned), a subscription renewing in 20 days with
 * 5 days' notice, and an assessment saving 4160 now and 2080 at renewal.
 */
async function seedData(organizationId: string, ownerId: string) {
  const connection = fixtures.id();
  const run = fixtures.id();
  await fixtures.admin.query(
    `INSERT INTO provider_connections (id, organization_id, provider, external_tenant_id, status,
       connected_by_user_id, last_synced_at)
     VALUES ($1, $2, 'MICROSOFT_365', $3, 'ACTIVE', $4, now())`,
    [connection, organizationId, fixtures.id(), ownerId],
  );
  await fixtures.admin.query(
    `INSERT INTO sync_runs (id, organization_id, connection_id, trigger, status, stage,
       started_at, finished_at, subscriptions_status, subscription_count)
     VALUES ($1, $2, $3, 'MANUAL', 'COMPLETE', 'FINALIZING', now(), now(), 'AVAILABLE', 1)`,
    [run, organizationId, connection],
  );
  await fixtures.admin.query(
    `INSERT INTO tenant_skus (id, organization_id, connection_id, sync_run_id, sku_id,
       sku_part_number, applies_to, capability_status, enabled_units, warning_units,
       suspended_units, locked_out_units, consumed_units)
     VALUES ($1, $2, $3, $4, $5, 'ENTERPRISEPACK', 'User', 'Enabled', 10, 0, 0, 0, 7)`,
    [fixtures.id(), organizationId, connection, run, E3],
  );
  const subscription = fixtures.id();
  await fixtures.admin.query(
    `INSERT INTO commercial_subscriptions (id, organization_id, connection_id, sync_run_id,
       subscription_id, sku_id, sku_part_number, status, is_trial, total_licenses,
       next_lifecycle_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'ENTERPRISEPACK', 'Enabled', false, 10,
       now() + interval '20 days')`,
    [fixtures.id(), organizationId, connection, run, subscription, E3],
  );
  await fixtures.admin.query(
    `INSERT INTO subscription_terms (id, organization_id, connection_id, subscription_id,
       commitment, billing_frequency, notice_days)
     VALUES ($1, $2, $3, $4, 'ANNUAL', 'MONTHLY', 5)`,
    [fixtures.id(), organizationId, connection, subscription],
  );
  await fixtures.admin.query(
    'UPDATE provider_connections SET current_sync_run_id = $2 WHERE id = $1',
    [connection, run],
  );
  const assessment = fixtures.id();
  await fixtures.admin.query(
    `INSERT INTO optimization_runs (id, organization_id, connection_id, sync_run_id,
       inactive_days, rule_versions, recommendation_count)
     VALUES ($1, $2, $3, $4, 90, '{}', 3)`,
    [assessment, organizationId, connection, run],
  );
  for (const [potential, realization] of [
    ['4160', 'NOW'],
    ['2080', 'AT_RENEWAL'],
    // OPT-009's possible saving: never in the totals (ADR-022).
    ['999', 'UNCONFIRMED'],
  ] as const) {
    const recommendation = fixtures.id();
    await fixtures.admin.query(
      `INSERT INTO recommendations (id, organization_id, optimization_run_id, rule_code,
         rule_version, target_type, sku_id, seats, confidence, risk, evidence)
       VALUES ($1, $2, $3, 'OPT-001', 1, 'SKU', $4, 1, 'HIGH', 'LOW', '[]')`,
      [recommendation, organizationId, assessment, E3],
    );
    await fixtures.admin.query(
      `INSERT INTO savings_estimates (recommendation_id, organization_id, currency,
         potential_monthly, realizable_monthly, billing_realization, realization_date, basis)
       VALUES ($1, $2, 'INR', $3, $4, $5, $6, '[]')`,
      [
        recommendation,
        organizationId,
        potential,
        realization === 'UNCONFIRMED' ? null : potential,
        realization,
        realization === 'AT_RENEWAL' ? '2027-01-01' : null,
      ],
    );
  }
  return { connection, assessment };
}

const ALL = ['org.read', 'connection.read', 'license.read', 'optimization.read', 'contract.read'];

beforeAll(async () => {
  partner = await fixtures.organization('MSP', 'Portfolio MSP');
  tech = await fixtures.user('Portfolio tech');
  techMember = await fixtures.member(partner, tech.id, 'partner_technician');
  otherTech = await fixtures.user('Other tech');
  otherTechMember = await fixtures.member(partner, otherTech.id, 'partner_technician');
  app = await startApi();
});

afterAll(async () => {
  await app.close();
  await fixtures.close();
});

describe('the portfolio (ADR-025, D31, D32)', () => {
  it('shows each customer that granted this person access, each figure only where granted', async () => {
    const alpha = await customer('Alpha Portfolio');
    const beta = await customer('Beta Portfolio');
    const gamma = await customer('Gamma Portfolio');
    const { connection, assessment } = await seedData(alpha.id, alpha.owner.id);
    await seedData(beta.id, beta.owner.id);
    await seedData(gamma.id, gamma.owner.id);
    await grant(alpha, techMember, ALL);
    await grant(beta, techMember, ['org.read']);
    // Granted to a colleague, not to this person (D31).
    await grant(gamma, otherTechMember, ALL);

    const response = await api().get('/v1/portfolio').set(signedIn(tech)).expect(200);
    expect(response.body.data.map((c: { customer: { name: string } }) => c.customer.name)).toEqual([
      'Alpha Portfolio',
      'Beta Portfolio',
    ]);
    const [a, b] = response.body.data;
    expect(a).toMatchObject({
      customer: { id: alpha.id, currency: 'INR' },
      partner: { id: partner, name: 'Portfolio MSP' },
      grant: { permissions: [...ALL].sort() },
      connection: { granted: true, connection: { id: connection, status: 'ACTIVE' } },
      licenses: { granted: true, totals: { purchased: 10, assigned: 7, available: 3 } },
      assessment: {
        granted: true,
        assessment: {
          id: assessment,
          signedOff: false,
          potentialMonthly: '6240.0000',
          realizableNowMonthly: '4160.0000',
          realizableAtRenewalMonthly: '2080.0000',
        },
      },
      renewals: { granted: true, dueIn90Days: 1 },
    });
    expect(a.renewals.nextDecideBy).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    // Not granted is said so, never shown as zero.
    expect(b).toMatchObject({
      connection: { granted: false },
      licenses: { granted: false },
      assessment: { granted: false },
      renewals: { granted: false },
    });

    // The colleague sees only Gamma.
    const other = await api().get('/v1/portfolio').set(signedIn(otherTech)).expect(200);
    expect(other.body.data.map((c: { customer: { id: string } }) => c.customer.id)).toEqual([
      gamma.id,
    ]);
    // A customer's own owner, with no grants, has an empty portfolio.
    const owner = await api().get('/v1/portfolio').set(signedIn(alpha.owner)).expect(200);
    expect(owner.body.data).toEqual([]);
    await api().get('/v1/portfolio').expect(401);
  });

  it('drops a customer at once when its grant is revoked or its relationship ends', async () => {
    const delta = await customer('Delta Portfolio');
    const epsilon = await customer('Epsilon Portfolio');
    const viewer = await fixtures.user('Drop viewer');
    const viewerMember = await fixtures.member(partner, viewer.id, 'partner_technician');
    const deltaGrant = await grant(delta, viewerMember, ['org.read']);
    await grant(epsilon, viewerMember, ['org.read']);
    const names = async () =>
      (await api().get('/v1/portfolio').set(signedIn(viewer)).expect(200)).body.data.map(
        (c: { customer: { name: string } }) => c.customer.name,
      );
    expect(await names()).toEqual(['Delta Portfolio', 'Epsilon Portfolio']);

    await fixtures.admin.query('UPDATE access_grants SET revoked_at = now() WHERE id = $1', [
      deltaGrant,
    ]);
    expect(await names()).toEqual(['Epsilon Portfolio']);
    // Ended outside the API, with the grant left in place: still dropped.
    await fixtures.admin.query(
      "UPDATE organization_relationships SET status = 'REVOKED' WHERE id = $1",
      [epsilon.relationship],
    );
    expect(await names()).toEqual([]);
  });
});

describe('renewals across customers (UNY-034)', () => {
  it('lists renewals only from customers that granted contract.read', async () => {
    const viewer = await fixtures.user('Renewals viewer');
    const viewerMember = await fixtures.member(partner, viewer.id, 'partner_technician');
    const zeta = await customer('Zeta Portfolio');
    const eta = await customer('Eta Portfolio');
    await seedData(zeta.id, zeta.owner.id);
    await seedData(eta.id, eta.owner.id);
    await grant(zeta, viewerMember, ['org.read', 'contract.read']);
    await grant(eta, viewerMember, ['org.read', 'license.read']);

    const response = await api().get('/v1/portfolio/renewals').set(signedIn(viewer)).expect(200);
    expect(response.body.today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(response.body.data).toEqual([
      expect.objectContaining({
        customer: { id: zeta.id, name: 'Zeta Portfolio' },
        currency: 'INR',
        skuPartNumber: 'ENTERPRISEPACK',
        daysToDecide: 15,
        stage: 'DECIDE_SOON',
      }),
    ]);
  });
});

describe('portfolio exports (UNY-042, D33)', () => {
  it('records each export in every included customer’s audit log, through the grant', async () => {
    const viewer = await fixtures.user('Export viewer');
    const viewerMember = await fixtures.member(partner, viewer.id, 'partner_technician');
    const theta = await customer('Theta Portfolio');
    const iota = await customer('Iota Portfolio');
    await seedData(theta.id, theta.owner.id);
    const thetaGrant = await grant(theta, viewerMember, ALL);
    const iotaGrant = await grant(iota, viewerMember, ['org.read']);

    const text = (path: string) =>
      api()
        .get(path)
        .set(signedIn(viewer))
        .buffer(true)
        .parse((res, done) => {
          let body = '';
          res.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
          res.on('end', () => done(null, body));
        })
        .expect(200);

    const customers = await text('/v1/portfolio/exports/customers');
    expect(customers.headers['content-type']).toContain('text/csv');
    const lines = (customers.body as string).trimEnd().split('\r\n');
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain('Iota Portfolio,Portfolio MSP');
    expect(lines[1]).toContain('not granted');
    expect(lines[2]).toContain('Theta Portfolio,Portfolio MSP');
    expect(lines[2]).toContain(',10,7,3,');

    const renewals = await text('/v1/portfolio/exports/renewals');
    expect((renewals.body as string).trimEnd().split('\r\n')).toHaveLength(2);

    const audited = async (organizationId: string) =>
      (
        await fixtures.admin.query<{ metadata: { export: string }; via_grant_id: string }>(
          `SELECT metadata, via_grant_id FROM audit_events
           WHERE organization_id = $1 AND action = 'partner.portfolio_exported'
           ORDER BY occurred_at, id`,
          [organizationId],
        )
      ).rows;
    expect(await audited(theta.id)).toEqual([
      { metadata: { export: 'customers' }, via_grant_id: thetaGrant },
      { metadata: { export: 'renewals' }, via_grant_id: thetaGrant },
    ]);
    // Iota granted no contract.read, so its renewals weren't exported, or recorded.
    expect(await audited(iota.id)).toEqual([
      { metadata: { export: 'customers' }, via_grant_id: iotaGrant },
    ]);
  });
});
