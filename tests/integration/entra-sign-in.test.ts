import { createHash } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { createApp, loadConfig } from '@unyzo/api';
import { deriveFlowValues } from '@unyzo/auth';
import { provisionEntraUser } from '@unyzo/database';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testEnv } from '../support/env.js';
import { FAKE_CLIENT_ID, FAKE_CLIENT_SECRET, FakeEntra } from '../support/fake-entra.js';
import { appPool, Fixtures, uuidSequence } from '../support/fixtures.js';

const fixtures = new Fixtures(uuidSequence('d0000000'));
const WEB = 'https://app.example.test';
const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_TENANT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

let app: NestExpressApplication;
let entra: FakeEntra;
let organizationId: string;
let objectId: string;

const api = () => request(app.getHttpServer());

async function provision(
  tenantId: string,
  oid: string,
  email = 'person@example.test',
  orgId = organizationId,
) {
  return provisionEntraUser(testEnv.adminDatabaseUrl, {
    tenantId,
    objectId: oid,
    email,
    displayName: 'Provisioned person',
    organizationId: orgId,
    roleCode: 'business_owner',
    operator: 'test',
  });
}

/** Starts a real flow, then has the fake Entra answer the callback with the given identity. */
async function signIn(tenantId: string, oid: string, amr: string[] | null = ['pwd', 'mfa']) {
  const started = await api().post('/v1/auth/entra/start').expect(200);
  const flowSecret: string = started.body.flowSecret;
  entra.respondWithToken(flowSecret, { tenantId, objectId: oid, amr });
  return api()
    .post('/v1/auth/entra/callback')
    .send({ code: 'auth-code', state: deriveFlowValues(flowSecret).state, flowSecret });
}

beforeAll(async () => {
  entra = await FakeEntra.create();
  app = await createApp(
    loadConfig({
      NODE_ENV: 'test',
      DATABASE_URL: testEnv.appUrl,
      AUTH_PROVIDER: 'entra',
      ENTRA_CLIENT_ID: FAKE_CLIENT_ID,
      ENTRA_CLIENT_SECRET: FAKE_CLIENT_SECRET,
      WEB_BASE_URL: WEB,
    }),
    false,
    { entraFetch: entra.fetch },
  );
  await app.init();
  organizationId = await fixtures.organization('BUSINESS', 'Entra org');
  objectId = fixtures.id();
  await provision(TENANT, objectId);
});

afterAll(async () => {
  await app.close();
  await fixtures.close();
});

describe('starting sign-in', () => {
  it('tells the web app that Entra is the sign-in method', async () => {
    await api().get('/v1/auth/options').expect(200, { provider: 'entra' });
  });

  it('returns an authorize address bound to a fresh secret, using the configured callback', async () => {
    const first = await api().post('/v1/auth/entra/start').expect(200);
    const second = await api().post('/v1/auth/entra/start').expect(200);
    expect(first.body.flowSecret).not.toBe(second.body.flowSecret);
    const url = new URL(first.body.authorizeUrl);
    expect(url.searchParams.get('redirect_uri')).toBe(`${WEB}/auth/callback`);
    expect(url.searchParams.get('state')).toBe(deriveFlowValues(first.body.flowSecret).state);
  });

  it('does not expose dev sign-in routes', async () => {
    await api().get('/v1/dev-auth/users').expect(404);
    await api().post('/v1/dev-auth/token').send({ subject: 'acme-owner' }).expect(404);
  });
});

describe('completing sign-in', () => {
  it('creates a working session for a provisioned user', async () => {
    const response = await signIn(TENANT, objectId);
    expect(response.status).toBe(200);
    expect(new Date(response.body.expiresAt).getTime()).toBeGreaterThan(Date.now());

    const me = await api()
      .get('/v1/me')
      .set('authorization', `Bearer ${response.body.sessionToken}`)
      .expect(200);
    expect(me.body.memberships.map((m: { organizationId: string }) => m.organizationId)).toEqual([
      organizationId,
    ]);
    await api()
      .get('/v1/organizations/current')
      .set('authorization', `Bearer ${response.body.sessionToken}`)
      .set('x-organization-id', organizationId)
      .expect(200);
  });

  it('sends the PKCE verifier for this flow and the client secret to Entra', async () => {
    const started = await api().post('/v1/auth/entra/start').expect(200);
    const flowSecret: string = started.body.flowSecret;
    entra.respondWithToken(flowSecret, { tenantId: TENANT, objectId });
    await api()
      .post('/v1/auth/entra/callback')
      .send({ code: 'auth-code', state: deriveFlowValues(flowSecret).state, flowSecret })
      .expect(200);
    expect(entra.lastTokenRequest?.get('code_verifier')).toBe(
      deriveFlowValues(flowSecret).codeVerifier,
    );
    expect(entra.lastTokenRequest?.get('client_secret')).toBe(FAKE_CLIENT_SECRET);
    expect(entra.lastTokenRequest?.get('redirect_uri')).toBe(`${WEB}/auth/callback`);
  });

  it('stores only a hash of the session token, and no Microsoft tokens', async () => {
    const response = await signIn(TENANT, objectId);
    const token: string = response.body.sessionToken;
    const { rows } = await fixtures.admin.query<Record<string, unknown>>(
      'SELECT * FROM sessions WHERE token_hash = $1',
      [createHash('sha256').update(token).digest('hex')],
    );
    expect(rows).toHaveLength(1);
    const stored = JSON.stringify(rows[0]);
    expect(stored).not.toContain(token);
    expect(stored).not.toContain('opaque-microsoft-graph-token');
    expect(JSON.stringify(response.body)).not.toContain('opaque-microsoft-graph-token');
  });

  it.each([
    ['no amr claim', null],
    ['password only', ['pwd']],
  ])('refuses a session without MFA: %s', async (_name, amr) => {
    const before = await fixtures.admin.query('SELECT count(*) FROM sessions');
    const response = await signIn(TENANT, objectId, amr);
    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('MFA_REQUIRED');
    expect(response.body.sessionToken).toBeUndefined();
    const after = await fixtures.admin.query('SELECT count(*) FROM sessions');
    expect(after.rows[0].count).toBe(before.rows[0].count);
  });

  it('refuses an identity with no access, and gives its IDs for the access request', async () => {
    const unknown = fixtures.id();
    const response = await signIn(TENANT, unknown);
    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('IDENTITY_NOT_PROVISIONED');
    expect(response.body.error.details).toEqual({ tenantId: TENANT, objectId: unknown });
    expect(response.body.sessionToken).toBeUndefined();
  });

  it('does not create any user for an unknown identity', async () => {
    const unknown = fixtures.id();
    await signIn(TENANT, unknown);
    const { rows } = await fixtures.admin.query(
      'SELECT 1 FROM external_identities WHERE subject = $1',
      [unknown],
    );
    expect(rows).toEqual([]);
  });

  it('never links accounts by email, even when the token shows a matching address', async () => {
    const victimOid = fixtures.id();
    await provision(TENANT, victimOid, 'victim@example.test');
    const attackerOid = fixtures.id();
    const started = await api().post('/v1/auth/entra/start').expect(200);
    const flowSecret: string = started.body.flowSecret;
    entra.respondWithToken(flowSecret, {
      tenantId: OTHER_TENANT,
      objectId: attackerOid,
      overrides: {
        email: 'victim@example.test',
        preferred_username: 'victim@example.test',
        upn: 'victim@example.test',
      },
    });
    const response = await api()
      .post('/v1/auth/entra/callback')
      .send({ code: 'auth-code', state: deriveFlowValues(flowSecret).state, flowSecret });
    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('IDENTITY_NOT_PROVISIONED');
  });

  it('treats the same object ID in another tenant as a different person', async () => {
    const response = await signIn(OTHER_TENANT, objectId);
    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('IDENTITY_NOT_PROVISIONED');
  });

  it('refuses a disabled user', async () => {
    const oid = fixtures.id();
    const { userId } = await provision(TENANT, oid);
    await fixtures.admin.query(`UPDATE users SET status = 'DISABLED' WHERE id = $1`, [userId]);
    const response = await signIn(TENANT, oid);
    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('IDENTITY_NOT_PROVISIONED');
  });
});

describe('protecting the flow', () => {
  it('refuses a callback whose state does not match this browser (login CSRF)', async () => {
    const attacker = await api().post('/v1/auth/entra/start').expect(200);
    const victim = await api().post('/v1/auth/entra/start').expect(200);
    entra.respondWithToken(attacker.body.flowSecret, { tenantId: TENANT, objectId });
    const before = entra.lastTokenRequest;
    const response = await api()
      .post('/v1/auth/entra/callback')
      .send({
        code: 'attacker-code',
        state: deriveFlowValues(attacker.body.flowSecret).state,
        flowSecret: victim.body.flowSecret,
      })
      .expect(400);
    expect(response.body.error.code).toBe('AUTH_FLOW_INVALID');
    // It stops before contacting Microsoft.
    expect(entra.lastTokenRequest).toBe(before);
  });

  it('refuses an ID token issued for a different sign-in (replay)', async () => {
    const first = await api().post('/v1/auth/entra/start').expect(200);
    const second = await api().post('/v1/auth/entra/start').expect(200);
    entra.respondWithToken(first.body.flowSecret, { tenantId: TENANT, objectId });
    const response = await api()
      .post('/v1/auth/entra/callback')
      .send({
        code: 'auth-code',
        state: deriveFlowValues(second.body.flowSecret).state,
        flowSecret: second.body.flowSecret,
      })
      .expect(400);
    expect(response.body.error.code).toBe('AUTH_FLOW_INVALID');
  });

  it('refuses unexpected fields', async () => {
    await api()
      .post('/v1/auth/entra/callback')
      .send({ code: 'c', state: 's', flowSecret: 'f', organization_id: organizationId })
      .expect(400);
  });

  it('reports a rejected code as a failed flow', async () => {
    const started = await api().post('/v1/auth/entra/start').expect(200);
    const flowSecret: string = started.body.flowSecret;
    entra.tokenResponse = () =>
      Response.json(
        { error: 'invalid_grant', error_description: 'AADSTS70008 private detail' },
        { status: 400 },
      );
    const response = await api()
      .post('/v1/auth/entra/callback')
      .send({ code: 'expired', state: deriveFlowValues(flowSecret).state, flowSecret })
      .expect(400);
    expect(response.body.error.code).toBe('AUTH_FLOW_INVALID');
    expect(JSON.stringify(response.body)).not.toContain('AADSTS70008');
  });

  it('reports an Entra outage as upstream failure, not as a bad sign-in', async () => {
    const started = await api().post('/v1/auth/entra/start').expect(200);
    const flowSecret: string = started.body.flowSecret;
    entra.tokenResponse = () => new Response('', { status: 503 });
    const response = await api()
      .post('/v1/auth/entra/callback')
      .send({ code: 'auth-code', state: deriveFlowValues(flowSecret).state, flowSecret })
      .expect(502);
    expect(response.body.error.code).toBe('AUTH_UPSTREAM_FAILED');
  });
});

describe('sessions', () => {
  async function session(): Promise<string> {
    const response = await signIn(TENANT, objectId);
    expect(response.status).toBe(200);
    return response.body.sessionToken;
  }

  it('rejects made-up tokens and the hash of a real one', async () => {
    const token = await session();
    for (const value of [
      'not-a-session',
      'A'.repeat(43),
      createHash('sha256').update(token).digest('hex'),
    ]) {
      await api().get('/v1/me').set('authorization', `Bearer ${value}`).expect(401);
    }
  });

  it('ends on sign-out, and returns the Microsoft logout address', async () => {
    const token = await session();
    const response = await api()
      .post('/v1/auth/sign-out')
      .set('authorization', `Bearer ${token}`)
      .expect(200);
    expect(response.body.logoutUrl).toBe(
      `https://login.microsoftonline.com/organizations/oauth2/v2.0/logout?post_logout_redirect_uri=${encodeURIComponent(`${WEB}/sign-in`)}`,
    );
    await api().get('/v1/me').set('authorization', `Bearer ${token}`).expect(401);
  });

  it('signing out one session leaves others active', async () => {
    const [first, second] = [await session(), await session()];
    await api().post('/v1/auth/sign-out').set('authorization', `Bearer ${first}`).expect(200);
    await api().get('/v1/me').set('authorization', `Bearer ${second}`).expect(200);
  });

  it('stops working once expired', async () => {
    const token = await session();
    await fixtures.admin.query(
      `UPDATE sessions SET created_at = now() - interval '9 hours',
         expires_at = now() - interval '1 hour' WHERE token_hash = $1`,
      [createHash('sha256').update(token).digest('hex')],
    );
    await api().get('/v1/me').set('authorization', `Bearer ${token}`).expect(401);
  });

  it('stops working when the user is disabled, even before it expires', async () => {
    const oid = fixtures.id();
    const { userId } = await provision(TENANT, oid);
    const response = await signIn(TENANT, oid);
    const token: string = response.body.sessionToken;
    await api().get('/v1/me').set('authorization', `Bearer ${token}`).expect(200);
    await fixtures.admin.query(`UPDATE users SET status = 'DISABLED' WHERE id = $1`, [userId]);
    await api().get('/v1/me').set('authorization', `Bearer ${token}`).expect(401);
  });

  it('still respects tenant isolation once signed in', async () => {
    const other = await fixtures.organization('BUSINESS', 'Another org');
    const token = await session();
    await api()
      .get('/v1/organizations/current')
      .set('authorization', `Bearer ${token}`)
      .set('x-organization-id', other)
      .expect(403);
  });
});

describe('session table protection', () => {
  let pool: pg.Pool;

  beforeAll(() => {
    pool = appPool();
  });

  afterAll(() => pool.end());

  it('cannot be listed by the application role', async () => {
    const { rows } = await pool.query('SELECT * FROM sessions');
    expect(rows).toEqual([]);
  });

  it('cannot have a session inserted for another user', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.user_id', $1, true)`, [fixtures.id()]);
      await expect(
        client.query(
          `INSERT INTO sessions (id, token_hash, user_id, issuer, subject, expires_at)
           VALUES ($1, $2, $3, 'i', 's', now() + interval '1 hour')`,
          [fixtures.id(), 'a'.repeat(64), fixtures.id()],
        ),
      ).rejects.toMatchObject({ code: '42501' });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('cannot be tied to an identity belonging to a different user', async () => {
    const oid = fixtures.id();
    await provision(TENANT, oid);
    const someoneElse = await fixtures.user('Someone else');
    await expect(
      fixtures.admin.query(
        `INSERT INTO sessions (id, token_hash, user_id, issuer, subject, expires_at)
         VALUES ($1, $2, $3, $4, $5, now() + interval '1 hour')`,
        [
          fixtures.id(),
          'b'.repeat(64),
          someoneElse.id,
          `https://login.microsoftonline.com/${TENANT}/v2.0`,
          oid,
        ],
      ),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('allows only revocation to change a session', async () => {
    const { rows } = await fixtures.admin.query<{ allowed: boolean; revoked: boolean }>(
      `SELECT has_column_privilege('unyzo_app', 'sessions', 'expires_at', 'UPDATE') AS allowed,
              has_column_privilege('unyzo_app', 'sessions', 'revoked_at', 'UPDATE') AS revoked`,
    );
    expect(rows[0]).toEqual({ allowed: false, revoked: true });
  });
});

describe('provisioning', () => {
  it('is repeatable, and writes an audit event for each run', async () => {
    const org = await fixtures.organization('BUSINESS', 'Provisioning org');
    const oid = fixtures.id();
    const first = await provision(TENANT, oid, 'p@example.test', org);
    const second = await provision(TENANT, oid, 'p@example.test', org);
    expect(second).toEqual(first);
    const events = await fixtures.auditEvents(org);
    expect(events.map((event) => event.action)).toEqual([
      'organization.member.provisioned',
      'organization.member.provisioned',
    ]);
  });

  it('normalizes IDs so that the provisioned identity matches the token', async () => {
    const org = await fixtures.organization('BUSINESS', 'Case org');
    const oid = fixtures.id();
    await provision(TENANT.toUpperCase(), oid.toUpperCase(), 'c@example.test', org);
    const response = await signIn(TENANT, oid);
    expect(response.status).toBe(200);
  });

  it.each([
    ['a non-GUID tenant', { tenantId: 'contoso.onmicrosoft.com' }, /must be GUIDs/],
    ['an unknown role', { roleCode: 'superuser' }, /Unknown organization role/],
    ['a platform role', { roleCode: 'platform_admin' }, /Unknown organization role/],
    [
      'a missing organization',
      { organizationId: '00000000-0000-4000-8000-000000000000' },
      /not found/,
    ],
  ])('refuses %s, and changes nothing', async (_name, changes, message) => {
    const oid = fixtures.id();
    await expect(
      provisionEntraUser(testEnv.adminDatabaseUrl, {
        tenantId: TENANT,
        objectId: oid,
        email: 'x@example.test',
        displayName: 'X',
        organizationId,
        roleCode: 'business_owner',
        operator: 'test',
        ...changes,
      }),
    ).rejects.toThrow(message);
    const { rows } = await fixtures.admin.query(
      'SELECT 1 FROM external_identities WHERE subject = $1',
      [oid],
    );
    expect(rows).toEqual([]);
  });
});
