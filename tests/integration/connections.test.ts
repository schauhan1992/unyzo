import { createHmac } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { createApp, loadConfig } from '@unyzo/api';
import type { RoleCode } from '@unyzo/authorization';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SessionsService } from '../../apps/api/src/modules/sessions.service.js';
import { testEnv } from '../support/env.js';
import {
  FakeMicrosoft,
  INVENTORY_CLIENT_ID,
  INVENTORY_CLIENT_SECRET,
} from '../support/fake-microsoft.js';
import { appPool, Fixtures, uuidSequence } from '../support/fixtures.js';

const fixtures = new Fixtures(uuidSequence('a2000000'));
const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01';
const OTHER_TENANT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb01';
const WEB = 'https://app.example.test';

let app: NestExpressApplication;
let microsoft: FakeMicrosoft;
let orgA: string;
let orgB: string;

interface Person {
  userId: string;
  token: string;
}

const api = () => request(app.getHttpServer());
const as = (person: Person, organizationId: string) => ({
  authorization: `Bearer ${person.token}`,
  'x-organization-id': organizationId,
});

/** A user signed in with an Entra identity from the given tenant, holding a role in an organization. */
async function person(
  organizationId: string,
  tenantId: string | null,
  role: RoleCode = 'business_owner',
) {
  const user = await fixtures.user(`Person in ${tenantId ?? 'dev'}`);
  await fixtures.member(organizationId, user.id, role);
  let identity = { issuer: 'urn:unyzo:dev', subject: user.subject };
  if (tenantId) {
    identity = {
      issuer: `https://login.microsoftonline.com/${tenantId}/v2.0`,
      subject: fixtures.id(),
    };
    await fixtures.admin.query(
      'INSERT INTO external_identities (issuer, subject, user_id) VALUES ($1, $2, $3)',
      [identity.issuer, identity.subject, user.id],
    );
  }
  const session = await app.get(SessionsService).create(user.id, identity);
  return { userId: user.id, token: session.token };
}

async function enableConnections(organizationId: string) {
  await fixtures.admin.query(
    `INSERT INTO feature_flag_overrides (id, flag_key, target_type, target_value, enabled)
     VALUES ($1, 'microsoft_connect', 'ORGANIZATION', $2, true)`,
    [fixtures.id(), organizationId],
  );
}

async function start(who: Person, organizationId: string) {
  const response = await api()
    .post('/v1/connections/microsoft/consent-session')
    .set(as(who, organizationId))
    .expect(200);
  const state = new URL(response.body.consentUrl).searchParams.get('state') ?? '';
  return { flowSecret: response.body.flowSecret as string, state };
}

async function connect(who: Person, organizationId: string, tenantId = TENANT) {
  const flow = await start(who, organizationId);
  return api()
    .post('/v1/connections/microsoft/callback')
    .set(as(who, organizationId))
    .send({ tenantId, ...flow });
}

async function connections(organizationId: string) {
  const { rows } = await fixtures.admin.query<{ id: string; status: string; tenant: string }>(
    `SELECT id, status, external_tenant_id AS tenant FROM provider_connections
     WHERE organization_id = $1`,
    [organizationId],
  );
  return rows;
}

beforeAll(async () => {
  microsoft = new FakeMicrosoft();
  app = await createApp(
    loadConfig({
      NODE_ENV: 'test',
      DATABASE_URL: testEnv.appUrl,
      AUTH_PROVIDER: 'entra',
      ENTRA_CLIENT_ID: '11111111-1111-4111-8111-111111111111',
      ENTRA_CLIENT_SECRET: 'fake',
      WEB_BASE_URL: WEB,
      MICROSOFT_INVENTORY_CLIENT_ID: INVENTORY_CLIENT_ID,
      MICROSOFT_INVENTORY_CLIENT_SECRET: INVENTORY_CLIENT_SECRET,
    }),
    false,
    { entraFetch: microsoft.fetch, graphOptions: { sleep: async () => undefined } },
  );
  await app.init();
  orgA = await fixtures.organization('BUSINESS', 'Connect A');
  orgB = await fixtures.organization('BUSINESS', 'Connect B');
  await enableConnections(orgA);
  await enableConnections(orgB);
});

beforeEach(() => {
  microsoft.tenants.clear();
  microsoft.queued.length = 0;
  microsoft.tokenEndpointDown = false;
  microsoft.consent(TENANT);
});

afterAll(async () => {
  await app.close();
  await fixtures.close();
});

describe('starting a connection', () => {
  it('returns an admin consent address bound to this organization and user', async () => {
    const owner = await person(orgA, TENANT);
    const response = await api()
      .post('/v1/connections/microsoft/consent-session')
      .set(as(owner, orgA))
      .expect(200);
    const url = new URL(response.body.consentUrl);
    expect(url.searchParams.get('client_id')).toBe(INVENTORY_CLIENT_ID);
    expect(url.searchParams.get('redirect_uri')).toBe(`${WEB}/connections/microsoft/callback`);
    expect(url.searchParams.get('state')).toBe(
      createHmac('sha256', response.body.flowSecret)
        .update(`microsoft-consent|${orgA}|${owner.userId}`)
        .digest('base64url'),
    );
    expect(response.body.consentUrl).not.toContain(response.body.flowSecret);
  });

  it('is refused while the feature is off for the organization', async () => {
    const organization = await fixtures.organization('BUSINESS', 'Flag off');
    const owner = await person(organization, TENANT);
    const response = await api()
      .post('/v1/connections/microsoft/consent-session')
      .set(as(owner, organization))
      .expect(403);
    expect(response.body.error.code).toBe('FEATURE_DISABLED');
  });

  it('is refused for a user without a Microsoft sign-in', async () => {
    const owner = await person(orgA, null);
    const response = await api()
      .post('/v1/connections/microsoft/consent-session')
      .set(as(owner, orgA))
      .expect(403);
    expect(response.body.error.code).toBe('MICROSOFT_ACCOUNT_REQUIRED');
  });

  it('is refused for a role without connection.authorize', async () => {
    const auditor = await person(orgA, TENANT, 'business_auditor');
    const response = await api()
      .post('/v1/connections/microsoft/consent-session')
      .set(as(auditor, orgA))
      .expect(403);
    expect(response.body.error.code).toBe('PERMISSION_DENIED');
  });

  it('says so when the server has no inventory app configured', async () => {
    const unconfigured = await createApp(
      loadConfig({
        NODE_ENV: 'test',
        DATABASE_URL: testEnv.appUrl,
        AUTH_PROVIDER: 'entra',
        ENTRA_CLIENT_ID: '11111111-1111-4111-8111-111111111111',
        ENTRA_CLIENT_SECRET: 'fake',
      }),
    );
    await unconfigured.init();
    try {
      const owner = await person(orgA, TENANT);
      const response = await request(unconfigured.getHttpServer())
        .post('/v1/connections/microsoft/consent-session')
        .set(as(owner, orgA))
        .expect(503);
      expect(response.body.error.code).toBe('MICROSOFT_NOT_CONFIGURED');
    } finally {
      await unconfigured.close();
    }
  });
});

describe('completing a connection', () => {
  it('verifies access and creates an active connection, audited', async () => {
    const organization = await fixtures.organization('BUSINESS', 'Happy path');
    await enableConnections(organization);
    const owner = await person(organization, TENANT);
    const response = await connect(owner, organization);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      provider: 'MICROSOFT_365',
      tenantId: TENANT,
      status: 'ACTIVE',
    });
    // Both permissions were proven with real reads.
    expect(microsoft.graphRequests).toEqual(
      expect.arrayContaining(['/subscribedSkus?$select=skuId', '/users?$top=1&$select=id']),
    );

    const listed = await api().get('/v1/connections').set(as(owner, organization)).expect(200);
    expect(listed.body.data.map((c: { id: string }) => c.id)).toEqual([response.body.id]);
    expect((await fixtures.auditEvents(organization)).at(-1)).toMatchObject({
      action: 'connection.connected',
      outcome: 'ALLOWED',
      actor_user_id: owner.userId,
    });
    // Freeing the tenant for the other tests in this file.
    await fixtures.admin.query(
      `UPDATE provider_connections SET status = 'DISCONNECTED' WHERE id = $1`,
      [response.body.id],
    );
  });

  it('accepts a tenant ID in upper case', async () => {
    const organization = await fixtures.organization('BUSINESS', 'Upper case');
    await enableConnections(organization);
    const owner = await person(organization, TENANT);
    const response = await connect(owner, organization, TENANT.toUpperCase());
    expect(response.status).toBe(200);
    await fixtures.admin.query(
      `UPDATE provider_connections SET status = 'DISCONNECTED' WHERE id = $1`,
      [response.body.id],
    );
  });

  it('refuses a forged tenant that is not the user’s own, and audits it (plan D2)', async () => {
    microsoft.consent(OTHER_TENANT);
    const owner = await person(orgA, TENANT);
    const graphCallsBefore = microsoft.graphRequests.length;
    const tokenCallsBefore = microsoft.tokenRequests;
    const response = await connect(owner, orgA, OTHER_TENANT);
    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('TENANT_MISMATCH');
    expect(await connections(orgA)).toEqual([]);
    expect((await fixtures.auditEvents(orgA)).at(-1)).toMatchObject({
      action: 'connection.tenant_mismatch',
      outcome: 'DENIED',
      target_id: OTHER_TENANT,
    });
    // Refused before contacting Microsoft about that tenant.
    expect(microsoft.tokenRequests).toBe(tokenCallsBefore);
    expect(microsoft.graphRequests.length).toBe(graphCallsBefore);
  });

  it('refuses a callback whose state belongs to another user or organization', async () => {
    const owner = await person(orgA, TENANT);
    const colleague = await person(orgA, TENANT);
    const flow = await start(owner, orgA);
    for (const [who, organization] of [
      [colleague, orgA],
      [owner, orgB],
    ] as const) {
      if (organization === orgB) await fixtures.member(orgB, owner.userId, 'business_owner');
      const response = await api()
        .post('/v1/connections/microsoft/callback')
        .set(as(who, organization))
        .send({ tenantId: TENANT, ...flow })
        .expect(400);
      expect(response.body.error.code).toBe('CONSENT_FLOW_INVALID');
    }
  });

  it('refuses a tenant that has not granted consent', async () => {
    microsoft.revoke(TENANT);
    const owner = await person(orgA, TENANT);
    const response = await connect(owner, orgA);
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('CONSENT_NOT_GRANTED');
    expect(JSON.stringify(response.body)).not.toContain('AADSTS');
    expect(await connections(orgA)).toEqual([]);
  });

  it('names the permission that was not granted', async () => {
    microsoft.consent(TENANT, ['LicenseAssignment.Read.All']);
    const owner = await person(orgA, TENANT);
    const response = await connect(owner, orgA);
    expect(response.status).toBe(400);
    expect(response.body.error).toMatchObject({
      code: 'MISSING_PERMISSIONS',
      details: { missing: 'User.Read.All' },
    });
  });

  it('reports Microsoft being down as unavailable, and connects nothing', async () => {
    // A cached token can outlive a token-endpoint outage, so Graph itself must be failing too.
    microsoft.tokenEndpointDown = true;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      microsoft.queued.push(() => new Response('', { status: 503 }));
    }
    const owner = await person(orgA, TENANT);
    const response = await connect(owner, orgA);
    expect(response.status).toBe(502);
    expect(response.body.error.code).toBe('MICROSOFT_UNAVAILABLE');
    expect(await connections(orgA)).toEqual([]);
  });

  it('rides out throttling during verification', async () => {
    const organization = await fixtures.organization('BUSINESS', 'Throttled');
    await enableConnections(organization);
    const owner = await person(organization, TENANT);
    microsoft.queued.push(() => new Response('', { status: 429, headers: { 'retry-after': '1' } }));
    const response = await connect(owner, organization);
    expect(response.status).toBe(200);
    await fixtures.admin.query(
      `UPDATE provider_connections SET status = 'DISCONNECTED' WHERE id = $1`,
      [response.body.id],
    );
  });

  it('rejects unexpected fields, including a forged organization', async () => {
    const owner = await person(orgA, TENANT);
    const flow = await start(owner, orgA);
    await api()
      .post('/v1/connections/microsoft/callback')
      .set(as(owner, orgA))
      .send({ tenantId: TENANT, ...flow, organizationId: orgB })
      .expect(400);
  });
});

describe('one live connection per tenant (plan D1)', () => {
  it('refuses a second organization claiming a connected tenant, and audits it', async () => {
    const first = await fixtures.organization('BUSINESS', 'First claim');
    const second = await fixtures.organization('BUSINESS', 'Second claim');
    await enableConnections(first);
    await enableConnections(second);
    const firstOwner = await person(first, TENANT);
    const secondOwner = await person(second, TENANT);

    const connected = await connect(firstOwner, first);
    expect(connected.status).toBe(200);
    const refused = await connect(secondOwner, second);
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('TENANT_ALREADY_CONNECTED');
    expect(await connections(second)).toEqual([]);
    expect((await fixtures.auditEvents(second)).at(-1)).toMatchObject({
      action: 'connection.tenant_already_connected',
      outcome: 'DENIED',
    });

    // Reconnecting in the same organization reuses the record rather than duplicating it.
    const again = await connect(firstOwner, first);
    expect(again.status).toBe(200);
    expect(again.body.id).toBe(connected.body.id);
    expect(await connections(first)).toHaveLength(1);

    // Once disconnected, the tenant is free for the other organization.
    await fixtures.admin.query(
      `UPDATE provider_connections SET status = 'DISCONNECTED' WHERE id = $1`,
      [connected.body.id],
    );
    const nowAllowed = await connect(secondOwner, second);
    expect(nowAllowed.status).toBe(200);
    await fixtures.admin.query(
      `UPDATE provider_connections SET status = 'DISCONNECTED' WHERE id = $1`,
      [nowAllowed.body.id],
    );
  });

  it('is enforced by the database, not only the API', async () => {
    const [x, y] = [
      await fixtures.organization('BUSINESS', 'DB X'),
      await fixtures.organization('BUSINESS', 'DB Y'),
    ];
    const user = await fixtures.user('DB user');
    const insert = (organizationId: string) =>
      fixtures.admin.query(
        `INSERT INTO provider_connections (id, organization_id, provider, external_tenant_id,
           status, connected_by_user_id)
         VALUES ($1, $2, 'MICROSOFT_365', 'cccccccc-cccc-4ccc-8ccc-cccccccccc01', 'ACTIVE', $3)`,
        [fixtures.id(), organizationId, user.id],
      );
    await insert(x);
    await expect(insert(y)).rejects.toMatchObject({ code: '23505' });
  });
});

describe('isolation', () => {
  it('shows each organization only its own connections', async () => {
    const organization = await fixtures.organization('BUSINESS', 'Isolated');
    await enableConnections(organization);
    const owner = await person(organization, TENANT);
    const created = await connect(owner, organization);
    const other = await person(orgB, OTHER_TENANT);
    const listed = await api().get('/v1/connections').set(as(other, orgB)).expect(200);
    expect(listed.body.data.map((c: { id: string }) => c.id)).not.toContain(created.body.id);
    await fixtures.admin.query(
      `UPDATE provider_connections SET status = 'DISCONNECTED' WHERE id = $1`,
      [created.body.id],
    );
  });

  it('hides every connection from a request with no tenant context', async () => {
    const pool: pg.Pool = appPool(1);
    try {
      const { rows } = await pool.query('SELECT * FROM provider_connections');
      expect(rows).toEqual([]);
    } finally {
      await pool.end();
    }
  });

  it('stores no credentials for any connection', async () => {
    const { rows } = await fixtures.admin.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'provider_connections'`,
    );
    const columns = rows.map((row) => row.column_name);
    expect(columns.some((name) => /secret|token|password|credential/.test(name))).toBe(false);
  });
});
