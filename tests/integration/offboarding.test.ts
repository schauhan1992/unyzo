import type { NestExpressApplication } from '@nestjs/platform-express';
import { createApp, loadConfig } from '@unyzo/api';
import type { RoleCode } from '@unyzo/authorization';
import { OffboardingEngine } from '@unyzo/inventory';
import { GraphClient } from '@unyzo/microsoft-graph';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { testEnv } from '../support/env.js';
import {
  ACTIONS_CLIENT_ID,
  ACTIONS_CLIENT_SECRET,
  FakeMicrosoft,
  INVENTORY_CLIENT_ID,
  INVENTORY_CLIENT_SECRET,
  sku,
  user,
} from '../support/fake-microsoft.js';
import { Fixtures, uuidSequence } from '../support/fixtures.js';

/**
 * Offboarding (ADR-029, plan section 13, D47 to D50): request, approval by someone else, cutting off
 * access in Microsoft (checked), a checklist a person confirms, then a license change.
 */

const fixtures = new Fixtures(uuidSequence('e3000000'));
const E5 = '06ebc4ee-1bb5-47dd-8120-11324bc54e06';
const E3 = '05e9a617-0261-4cee-bb44-138d3ef5d965';
const GROUP = 'abababab-abab-4bab-8bab-abababababab';
const ALL_ACTIONS = [
  'LicenseAssignment.ReadWrite.All',
  'User.EnableDisableAccount.All',
  'User.RevokeSessions.All',
  'User.Read.All',
];

let app: NestExpressApplication;
let microsoft: FakeMicrosoft;
const workers = new pg.Pool({ connectionString: testEnv.workerUrl, max: 2 });
const appDb = new pg.Pool({ connectionString: testEnv.appUrl, max: 3 });

interface Person {
  userId: string;
  token: string;
  membershipId: string;
}

const api = () => request(app.getHttpServer());
const as = (who: Person, organizationId: string) => ({
  authorization: `Bearer ${who.token}`,
  'x-organization-id': organizationId,
});

async function person(organizationId: string, role: RoleCode) {
  const u = await fixtures.user(role);
  const membershipId = await fixtures.member(organizationId, u.id, role);
  return { userId: u.id, token: u.token, membershipId };
}

interface Tenant {
  organizationId: string;
  tenantId: string;
  connectionId: string;
  owner: Person;
  itAdmin: Person;
  hr: Person;
  users: Record<string, string>;
}

/** A synced tenant: Leo (E5 direct, E3 from a group), Mia (his manager) and Ada (an administrator). */
async function tenant(writeAccess: 'ALLOWED' | 'NONE' = 'ALLOWED'): Promise<Tenant> {
  const organizationId = await fixtures.organization('BUSINESS', 'Contoso');
  const tenantId = fixtures.id();
  const owner = await person(organizationId, 'business_owner');
  const itAdmin = await person(organizationId, 'business_it_admin');
  const hr = await person(organizationId, 'hr_requester');
  const connectionId = fixtures.id();
  const run = fixtures.id();
  const q = (sql: string, params: unknown[]) => fixtures.admin.query(sql, params);
  await q(
    `INSERT INTO provider_connections (id, organization_id, provider, external_tenant_id, status,
       connected_by_user_id, last_synced_at, write_access, write_allowed_by_user_id,
       write_allowed_at)
     VALUES ($1, $2, 'MICROSOFT_365', $3, 'ACTIVE', $4, now(), $5,
       CASE WHEN $5 = 'NONE' THEN NULL ELSE $4::uuid END,
       CASE WHEN $5 = 'NONE' THEN NULL ELSE now() END)`,
    [connectionId, organizationId, tenantId, owner.userId, writeAccess],
  );
  await q(
    `INSERT INTO sync_runs (id, organization_id, connection_id, trigger, status, stage, started_at,
       finished_at)
     VALUES ($1, $2, $3, 'MANUAL', 'COMPLETE', 'FINALIZING', now(), now())`,
    [run, organizationId, connectionId],
  );
  for (const [skuId, part] of [
    [E5, 'SPE_E5'],
    [E3, 'SPE_E3'],
  ] as const) {
    await q(
      `INSERT INTO tenant_skus (id, organization_id, connection_id, sync_run_id, sku_id,
         sku_part_number, applies_to, capability_status, enabled_units, warning_units,
         suspended_units, locked_out_units, consumed_units)
       VALUES ($1, $2, $3, $4, $5, $6, 'User', 'Enabled', 10, 0, 0, 0, 3)`,
      [fixtures.id(), organizationId, connectionId, run, skuId, part],
    );
  }
  const users: Record<string, string> = {};
  const graphUsers: unknown[] = [];
  for (const [name, licenses, admin] of [
    ['Leo', [{ skuId: E5 }, { skuId: E3, group: GROUP }], false],
    ['Mia', [{ skuId: E3 }], false],
    ['Ada', [{ skuId: E5 }], true],
  ] as const) {
    const id = fixtures.id();
    users[name] = id;
    await q(
      `INSERT INTO provider_users (id, organization_id, connection_id, sync_run_id, object_id,
         user_principal_name, display_name, account_enabled)
       VALUES ($1, $2, $3, $4, $5, $6, $7, true)`,
      [
        fixtures.id(),
        organizationId,
        connectionId,
        run,
        id,
        `${name.toLowerCase()}@contoso.example`,
        name,
      ],
    );
    for (const l of licenses) {
      await q(
        `INSERT INTO license_assignments (id, organization_id, connection_id, sync_run_id,
           user_object_id, sku_id, assigned_by_group)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          fixtures.id(),
          organizationId,
          connectionId,
          run,
          id,
          l.skuId,
          'group' in l ? l.group : null,
        ],
      );
    }
    graphUsers.push({
      ...user(id, name, [...licenses]),
      usageLocation: 'IN',
      ...(admin ? { isAdmin: true } : {}),
    });
  }
  await q('UPDATE provider_connections SET current_sync_run_id = $2 WHERE id = $1', [
    connectionId,
    run,
  ]);
  microsoft.consent(tenantId);
  microsoft.setSkus(tenantId, [
    sku(E5, 'SPE_E5', { enabled: 10, consumed: 3 }),
    sku(E3, 'SPE_E3', { enabled: 10, consumed: 3 }),
  ]);
  microsoft.setUsers(tenantId, graphUsers);
  if (writeAccess === 'ALLOWED') microsoft.actionsConsent.set(tenantId, ALL_ACTIONS);
  return { organizationId, tenantId, connectionId, owner, itAdmin, hr, users };
}

function liveUser(t: Tenant, name: string) {
  const users = (microsoft.tenants.get(t.tenantId)?.users ?? []) as {
    id: string;
    accountEnabled?: boolean;
    signInSessionsValidFromDateTime?: string;
  }[];
  return users.find((u) => u.id === t.users[name]);
}

async function ask(who: Person, t: Tenant, name = 'Leo', overrides: object = {}, status = 201) {
  const response = await api()
    .post('/v1/offboarding')
    .set(as(who, t.organizationId))
    .send({
      connectionId: t.connectionId,
      userObjectId: t.users[name],
      lastDay: new Date().toISOString().slice(0, 10),
      managerObjectId: t.users['Mia'],
      reason: 'Resigned',
      ...overrides,
    })
    .expect(status);
  return response.body;
}

async function act(who: Person, t: Tenant, id: string, action: string, status = 200, body = {}) {
  const response = await api()
    .post(`/v1/offboarding/${id}/${action}`)
    .set(as(who, t.organizationId))
    .send(body)
    .expect(status);
  return response.body;
}

async function confirm(
  who: Person,
  t: Tenant,
  id: string,
  step: string,
  outcome = 'DONE',
  status = 200,
) {
  const response = await api()
    .put(`/v1/offboarding/${id}/checklist`)
    .set(as(who, t.organizationId))
    .send({ step, outcome, note: `${step} checked` })
    .expect(status);
  return response.body;
}

function engine() {
  const options = { sleep: async () => undefined };
  return new OffboardingEngine({
    workerPool: workers,
    appPool: appDb,
    graph: new GraphClient(
      microsoft.fetch,
      { clientId: INVENTORY_CLIENT_ID, clientSecret: INVENTORY_CLIENT_SECRET },
      options,
    ),
    actionsGraph: new GraphClient(
      microsoft.fetch,
      { clientId: ACTIONS_CLIENT_ID, clientSecret: ACTIONS_CLIENT_SECRET },
      options,
    ),
    retryBaseMs: 0,
  });
}

async function drain() {
  const worker = engine();
  const outcomes: string[] = [];
  for (let i = 0; i < 30; i += 1) {
    const batch = await worker.runOnce();
    if (batch.claimed === 0) return outcomes;
    outcomes.push(...batch.outcomes);
  }
  throw new Error('The worker never finished');
}

const stepOf = (
  body: { steps: { step: string; status: string; error: string | null }[] },
  s: string,
) => body.steps.find((x) => x.step === s);

beforeAll(async () => {
  microsoft = new FakeMicrosoft();
  app = await createApp(
    loadConfig({
      NODE_ENV: 'test',
      DATABASE_URL: testEnv.appUrl,
      AUTH_PROVIDER: 'dev',
      DEV_AUTH_SECRET: testEnv.devAuthSecret,
      MICROSOFT_INVENTORY_CLIENT_ID: INVENTORY_CLIENT_ID,
      MICROSOFT_INVENTORY_CLIENT_SECRET: INVENTORY_CLIENT_SECRET,
      MICROSOFT_ACTIONS_CLIENT_ID: ACTIONS_CLIENT_ID,
      MICROSOFT_ACTIONS_CLIENT_SECRET: ACTIONS_CLIENT_SECRET,
    }),
    false,
    { entraFetch: microsoft.fetch, graphOptions: { sleep: async () => undefined } },
  );
  await app.init();
});

afterAll(async () => {
  await app.close();
  await workers.end();
  await appDb.end();
  await fixtures.close();
});

beforeEach(() => {
  microsoft.graphCalls.length = 0;
});

describe('Asking and approving (D49)', () => {
  it('HR asks, an owner approves; HR sees people but not licenses, and never approves', async () => {
    const t = await tenant();
    const found = await api()
      .get(`/v1/offboarding/people?connectionId=${t.connectionId}&q=leo`)
      .set(as(t.hr, t.organizationId))
      .expect(200);
    expect(found.body.data).toEqual([
      expect.objectContaining({ objectId: t.users['Leo'], displayName: 'Leo' }),
    ]);
    // HR can't read connections: without one, the synced tenant is used, and named in the result.
    const anyTenant = await api()
      .get('/v1/offboarding/people?q=mia')
      .set(as(t.hr, t.organizationId))
      .expect(200);
    expect(anyTenant.body.data).toEqual([
      expect.objectContaining({ objectId: t.users['Mia'], connectionId: t.connectionId }),
    ]);
    await api().get('/v1/connections').set(as(t.hr, t.organizationId)).expect(403);
    await api()
      .get(`/v1/connections/${t.connectionId}/users`)
      .set(as(t.hr, t.organizationId))
      .expect(403);

    const asked = await ask(t.hr, t);
    expect(asked).toMatchObject({
      status: 'REQUESTED',
      user: { displayName: 'Leo' },
      manager: { userPrincipalName: 'mia@contoso.example' },
      requestedBy: { id: t.hr.userId },
    });
    expect(
      asked.steps.map((s: { step: string; automatic: boolean }) => [s.step, s.automatic]),
    ).toEqual([
      ['BLOCK_SIGN_IN', true],
      ['REVOKE_SESSIONS', true],
      ['HOLDS_CHECKED', false],
      ['MAILBOX_SHARED', false],
      ['MAILBOX_ACCESS', false],
      ['ONEDRIVE_HANDOVER', false],
    ]);
    // One offboarding at a time per person, and nobody hands over to themselves.
    expect((await ask(t.itAdmin, t, 'Leo', {}, 409)).error.code).toBe('ALREADY_OFFBOARDING');
    expect(
      (await ask(t.itAdmin, t, 'Mia', { managerObjectId: t.users['Mia'] }, 400)).error.code,
    ).toBe('INVALID_CHANGE');

    await act(t.hr, t, asked.id, 'approve', 403);
    await act(t.itAdmin, t, asked.id, 'approve', 403);
    const approved = await act(t.owner, t, asked.id, 'approve');
    expect(approved).toMatchObject({ status: 'APPROVED', approvedBy: { id: t.owner.userId } });
    // Nothing has touched Microsoft yet.
    expect(microsoft.graphCalls.filter((c) => !c.startsWith('GET'))).toEqual([]);
  });

  it('the requester can’t approve their own; rejecting needs a note; cancelling stops before access is cut', async () => {
    const t = await tenant();
    const own = await ask(t.owner, t);
    expect((await act(t.owner, t, own.id, 'approve', 403)).error.code).toBe('OWN_REQUEST');
    const other = await person(t.organizationId, 'business_owner');
    await act(other, t, own.id, 'reject', 400, {});
    const rejected = await act(other, t, own.id, 'reject', 200, { note: 'Not leaving after all' });
    expect(rejected).toMatchObject({ status: 'REJECTED', closeNote: 'Not leaving after all' });

    const again = await ask(t.hr, t);
    const colleague = await person(t.organizationId, 'hr_requester');
    expect((await act(colleague, t, again.id, 'cancel', 403)).error.code).toBe('NOT_YOURS');
    await act(t.owner, t, again.id, 'approve');
    expect((await act(t.hr, t, again.id, 'cancel')).status).toBe('CANCELLED');
  });
});

describe('Cutting off access, checked in Microsoft', () => {
  it('blocks sign-in, then ends sessions, from the last day, then waits for the checklist', async () => {
    const t = await tenant();
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    const early = await ask(t.hr, t, 'Mia', { lastDay: tomorrow, managerObjectId: null });
    await act(t.owner, t, early.id, 'approve');
    expect((await act(t.itAdmin, t, early.id, 'cut-off', 409)).error.code).toBe('TOO_EARLY');

    const asked = await ask(t.hr, t);
    await act(t.owner, t, asked.id, 'approve');
    // Owners approve; IT runs it.
    await act(t.owner, t, asked.id, 'cut-off', 403);
    const started = await act(t.itAdmin, t, asked.id, 'cut-off');
    expect(started.status).toBe('CUTTING_OFF');
    expect(microsoft.graphCalls.filter((c) => !c.startsWith('GET'))).toEqual([]);

    expect(await drain()).toEqual(['done', 'done']);
    expect(liveUser(t, 'Leo')?.accountEnabled).toBe(false);
    expect(liveUser(t, 'Leo')?.signInSessionsValidFromDateTime).toBeDefined();
    const writes = microsoft.graphCalls.filter((c) => !c.startsWith('GET'));
    expect(writes).toEqual([
      `PATCH /users/${t.users['Leo']}`,
      `POST /users/${t.users['Leo']}/revokeSignInSessions`,
    ]);

    const after = await api()
      .get(`/v1/offboarding/${asked.id}`)
      .set(as(t.hr, t.organizationId))
      .expect(200);
    expect(after.body.status).toBe('CHECKLIST');
    expect(stepOf(after.body, 'BLOCK_SIGN_IN')?.status).toBe('DONE');
    // Cut off: it can only be finished now.
    await act(t.hr, t, asked.id, 'cancel', 409);
    const actions = (await fixtures.auditEvents(t.organizationId)).map((e) => e.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        'offboarding.requested',
        'offboarding.approved',
        'offboarding.cut_off_started',
        'offboarding.step_done',
        'offboarding.access_cut_off',
      ]),
    );
  });

  it('turns what Unyzo may not do into checklist items: an administrator, or no write access', async () => {
    const t = await tenant();
    const admin = await ask(t.hr, t, 'Ada', { managerObjectId: null });
    await act(t.owner, t, admin.id, 'approve');
    await act(t.itAdmin, t, admin.id, 'cut-off');
    expect(await drain()).toEqual(['manual', 'done']);
    const body = (
      await api().get(`/v1/offboarding/${admin.id}`).set(as(t.owner, t.organizationId)).expect(200)
    ).body;
    expect(stepOf(body, 'BLOCK_SIGN_IN')).toMatchObject({
      status: 'MANUAL',
      error: 'NOT_PERMITTED',
    });
    expect(liveUser(t, 'Ada')?.accountEnabled).not.toBe(false);
    // A person blocks it by hand and says so.
    const confirmed = await confirm(t.itAdmin, t, admin.id, 'BLOCK_SIGN_IN');
    expect(stepOf(confirmed, 'BLOCK_SIGN_IN')).toMatchObject({
      status: 'DONE',
      error: 'NOT_PERMITTED',
    });

    microsoft.graphCalls.length = 0;
    const none = await tenant('NONE');
    // Consented in Microsoft, but never allowed in Unyzo: still nothing automatic.
    microsoft.actionsConsent.set(none.tenantId, ALL_ACTIONS);
    const asked = await ask(none.hr, none);
    await act(none.owner, none, asked.id, 'approve');
    const cut = await act(none.itAdmin, none, asked.id, 'cut-off');
    expect(cut.status).toBe('CHECKLIST');
    expect(stepOf(cut, 'REVOKE_SESSIONS')).toMatchObject({
      status: 'MANUAL',
      error: 'WRITE_ACCESS_NOT_ALLOWED',
    });
    expect(await drain()).toEqual([]);
    expect(microsoft.graphCalls.filter((c) => !c.startsWith('GET'))).toEqual([]);
  });

  it('reads Microsoft before trying again when a write had no answer', async () => {
    const t = await tenant();
    const asked = await ask(t.hr, t);
    await act(t.owner, t, asked.id, 'approve');
    await act(t.itAdmin, t, asked.id, 'cut-off');
    microsoft.offboardingBehaviors.push('fail-after');
    expect(await drain()).toEqual(['retry', 'done', 'done']);
    // Blocked once: the retry found it already blocked and wrote nothing.
    expect(microsoft.graphCalls.filter((c) => c === `PATCH /users/${t.users['Leo']}`)).toHaveLength(
      1,
    );
    // Sessions end only after sign-in is blocked, even when blocking needed a second go.
    const { rows } = await fixtures.admin.query<{ step: string }>(
      `SELECT step FROM offboarding_steps WHERE request_id = $1 AND automatic ORDER BY done_at`,
      [asked.id],
    );
    expect(rows.map((r) => r.step)).toEqual(['BLOCK_SIGN_IN', 'REVOKE_SESSIONS']);
  });

  it('done only when Microsoft shows it, and a worker that lost its claim saves nothing', async () => {
    const t = await tenant();
    const asked = await ask(t.hr, t);
    await act(t.owner, t, asked.id, 'approve');
    await act(t.itAdmin, t, asked.id, 'cut-off');
    // Microsoft answers success for blocking, but nothing changes.
    microsoft.offboardingBehaviors.push('ignore');
    await drain();
    const body = (
      await api().get(`/v1/offboarding/${asked.id}`).set(as(t.owner, t.organizationId)).expect(200)
    ).body;
    expect(stepOf(body, 'BLOCK_SIGN_IN')).toMatchObject({
      status: 'MANUAL',
      error: 'NOT_SHOWN_IN_MICROSOFT',
    });

    const other = await tenant();
    const second = await ask(other.hr, other);
    await act(other.owner, other, second.id, 'approve');
    await act(other.itAdmin, other, second.id, 'cut-off');
    const worker = engine();
    const [claimed] = await worker.claim();
    if (!claimed) throw new Error('Nothing claimed');
    microsoft.onOffboardingWrite = async () => {
      await fixtures.admin.query(
        'UPDATE offboarding_steps SET claim_token = gen_random_uuid() WHERE id = $1',
        [claimed.id],
      );
    };
    try {
      expect(await worker.process(claimed)).toBe('stale');
    } finally {
      microsoft.onOffboardingWrite = null;
    }
    const { rows } = await fixtures.admin.query(
      'SELECT status FROM offboarding_steps WHERE id = $1',
      [claimed.id],
    );
    expect(rows[0]).toEqual({ status: 'RUNNING' });
  });
});

describe('The checklist, then licenses (D48, D50)', () => {
  it('needs every step confirmed, holds always checked, then asks for a license change for direct licenses', async () => {
    const t = await tenant();
    const asked = await ask(t.hr, t);
    await act(t.owner, t, asked.id, 'approve');
    await confirm(t.itAdmin, t, asked.id, 'HOLDS_CHECKED', 'DONE', 409);
    await act(t.itAdmin, t, asked.id, 'cut-off');
    await drain();

    expect((await act(t.itAdmin, t, asked.id, 'licenses', 409)).error.code).toBe('CHECKLIST_OPEN');
    expect(
      (await confirm(t.itAdmin, t, asked.id, 'HOLDS_CHECKED', 'NOT_NEEDED', 400)).error.code,
    ).toBe('INVALID_CHANGE');
    // HR asks, but doesn't do Exchange steps.
    await confirm(t.hr, t, asked.id, 'HOLDS_CHECKED', 'DONE', 403);
    await confirm(t.itAdmin, t, asked.id, 'HOLDS_CHECKED');
    await confirm(t.itAdmin, t, asked.id, 'MAILBOX_SHARED');
    await confirm(t.itAdmin, t, asked.id, 'MAILBOX_ACCESS');
    const last = await confirm(t.itAdmin, t, asked.id, 'ONEDRIVE_HANDOVER', 'NOT_NEEDED');
    // Automatic steps already done can't be confirmed again.
    await confirm(t.itAdmin, t, asked.id, 'BLOCK_SIGN_IN', 'DONE', 400);
    expect(last.licenses).toEqual([
      { skuId: E3, partNumber: 'SPE_E3', source: 'GROUP' },
      { skuId: E5, partNumber: 'SPE_E5', source: 'DIRECT' },
    ]);

    const completed = await act(t.itAdmin, t, asked.id, 'licenses');
    expect(completed.status).toBe('COMPLETED');
    expect(completed.licenseRequest).toMatchObject({ status: 'AWAITING_APPROVAL' });
    // The license change removes only what's held directly; the group's copy stays with the group.
    const change = await api()
      .get(`/v1/license-changes/${completed.licenseRequest.id}`)
      .set(as(t.owner, t.organizationId))
      .expect(200);
    expect(change.body.lines).toEqual([
      expect.objectContaining({ change: 'REMOVE', remove: [{ skuId: E5, partNumber: 'SPE_E5' }] }),
    ]);
    const events = await fixtures.auditEvents(t.organizationId);
    expect(events.find((e) => e.action === 'offboarding.step_confirmed')?.metadata).toEqual({
      step: 'HOLDS_CHECKED',
      outcome: 'DONE',
    });
  });
});

describe('Partners (D49)', () => {
  it('partner staff granted offboarding.request ask, see only their own, and never approve', async () => {
    const t = await tenant();
    const partner = await fixtures.organization('MSP', 'Northwind MSP');
    const tech = await person(partner, 'partner_technician');
    const relationship = await fixtures.relationship(partner, t.organizationId);
    await fixtures.admin.query(
      `INSERT INTO access_grants (id, relationship_id, provider_org_id, customer_org_id,
         principal_membership_id, actions, valid_until, granted_by_user_id)
       VALUES ($1, $2, $3, $4, $5, ARRAY['org.read', 'offboarding.request'],
         now() + interval '30 days', $6)`,
      [fixtures.id(), relationship, partner, t.organizationId, tech.membershipId, t.owner.userId],
    );
    const theirs = await ask(tech, t);
    expect(theirs.viaPartner).toMatchObject({ id: partner });
    await ask(t.hr, t, 'Mia', { managerObjectId: null });
    const seen = await api().get('/v1/offboarding').set(as(tech, t.organizationId)).expect(200);
    expect(seen.body.data.map((r: { id: string }) => r.id)).toEqual([theirs.id]);
    await act(tech, t, theirs.id, 'approve', 403);
    expect((await act(t.owner, t, theirs.id, 'approve')).status).toBe('APPROVED');
  });
});
