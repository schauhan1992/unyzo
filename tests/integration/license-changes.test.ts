import type { NestExpressApplication } from '@nestjs/platform-express';
import { createApp, loadConfig } from '@unyzo/api';
import { LicenseRunEngine } from '@unyzo/inventory';
import { GraphClient } from '@unyzo/microsoft-graph';
import pg from 'pg';
import type { RoleCode } from '@unyzo/authorization';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SessionsService } from '../../apps/api/src/modules/sessions.service.js';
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
 * License change requests (ADR-026, Phase 3 slice 4): separate write consent, dry runs against
 * Microsoft, and approval by someone else (D22, D23, D35 to D38). Then running them (ADR-027, slice
 * 5): one write per user with the actions app, read back, never repeated blindly (D39 to D41).
 */

const fixtures = new Fixtures(uuidSequence('e1000000'));
const WEB = 'https://app.example.test';
const E5 = '06ebc4ee-1bb5-47dd-8120-11324bc54e06';
const E3 = '05e9a617-0261-4cee-bb44-138d3ef5d965';
const VISIO = 'c5928f49-12ba-48f7-ada3-0d743a3601d5';
const GROUP = 'abababab-abab-4bab-8bab-abababababab';
const WRITE = 'LicenseAssignment.ReadWrite.All';

let app: NestExpressApplication;
let microsoft: FakeMicrosoft;
const workers = new pg.Pool({ connectionString: testEnv.workerUrl, max: 2 });
const appDb = new pg.Pool({ connectionString: testEnv.appUrl, max: 3 });

interface Person {
  userId: string;
  token: string;
}

const api = () => request(app.getHttpServer());
const as = (person: Person, organizationId: string) => ({
  authorization: `Bearer ${person.token}`,
  'x-organization-id': organizationId,
});

/** Signed in with Entra in `tenantId`, or with development sign-in when null. */
async function person(organizationId: string, role: RoleCode, tenantId: string | null) {
  const u = await fixtures.user(role);
  const membershipId = await fixtures.member(organizationId, u.id, role);
  let identity = { issuer: 'urn:unyzo:dev', subject: u.subject };
  if (tenantId) {
    identity = {
      issuer: `https://login.microsoftonline.com/${tenantId}/v2.0`,
      subject: fixtures.id(),
    };
    await fixtures.admin.query(
      'INSERT INTO external_identities (issuer, subject, user_id) VALUES ($1, $2, $3)',
      [identity.issuer, identity.subject, u.id],
    );
  }
  const session = await app.get(SessionsService).create(u.id, identity);
  return { userId: u.id, token: session.token, membershipId };
}

interface SyncedUser {
  id: string;
  name: string;
  /** Licenses in the last sync: a group marks an inherited copy. */
  synced: { skuId: string; group?: string }[];
  /** Licenses in Microsoft now, when different from the sync. Absent: the user was deleted. */
  live?: { skuId: string; group?: string }[] | null;
  enabled?: boolean;
  usageLocation?: string | null;
}

interface Tenant {
  organizationId: string;
  tenantId: string;
  connectionId: string;
  syncRunId: string;
  owner: Person;
  approver: Person;
  itAdmin: Person;
  users: Record<string, string>;
}

/**
 * A customer with a synced connection that allowed write access, and the same tenant in the fake
 * Microsoft: E5 (5 bought, 3 used), E3 (10 bought, 9 used), Visio bought by nobody.
 */
async function tenant(people: SyncedUser[], writeAccess = 'ALLOWED'): Promise<Tenant> {
  const organizationId = await fixtures.organization('BUSINESS', 'Contoso');
  const tenantId = fixtures.id();
  const owner = await person(organizationId, 'business_owner', tenantId);
  const approver = await person(organizationId, 'business_owner', tenantId);
  const itAdmin = await person(organizationId, 'business_it_admin', tenantId);
  const connectionId = fixtures.id();
  const syncRunId = fixtures.id();
  await fixtures.admin.query(
    `INSERT INTO provider_connections (id, organization_id, provider, external_tenant_id, status,
       connected_by_user_id, last_synced_at, write_access, write_allowed_by_user_id,
       write_allowed_at)
     VALUES ($1, $2, 'MICROSOFT_365', $3, 'ACTIVE', $4, now(), $5,
       CASE WHEN $5 = 'NONE' THEN NULL ELSE $4::uuid END,
       CASE WHEN $5 = 'NONE' THEN NULL ELSE now() END)`,
    [connectionId, organizationId, tenantId, owner.userId, writeAccess],
  );
  await fixtures.admin.query(
    `INSERT INTO sync_runs (id, organization_id, connection_id, trigger, status, stage, started_at,
       finished_at)
     VALUES ($1, $2, $3, 'MANUAL', 'COMPLETE', 'FINALIZING', now(), now())`,
    [syncRunId, organizationId, connectionId],
  );
  for (const [skuId, part, enabled, consumed] of [
    [E5, 'SPE_E5', 5, 3],
    [E3, 'SPE_E3', 10, 9],
    [VISIO, 'VISIOCLIENT', 0, 0],
  ] as const) {
    await fixtures.admin.query(
      `INSERT INTO tenant_skus (id, organization_id, connection_id, sync_run_id, sku_id,
         sku_part_number, applies_to, capability_status, enabled_units, warning_units,
         suspended_units, locked_out_units, consumed_units)
       VALUES ($1, $2, $3, $4, $5, $6, 'User', 'Enabled', $7, 0, 0, 0, $8)`,
      [fixtures.id(), organizationId, connectionId, syncRunId, skuId, part, enabled, consumed],
    );
  }
  const users: Record<string, string> = {};
  const graphUsers: unknown[] = [];
  for (const p of people) {
    users[p.name] = p.id;
    await fixtures.admin.query(
      `INSERT INTO provider_users (id, organization_id, connection_id, sync_run_id, object_id,
         user_principal_name, display_name, account_enabled)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        fixtures.id(),
        organizationId,
        connectionId,
        syncRunId,
        p.id,
        `${p.name.toLowerCase()}@contoso.example`,
        p.name,
        p.enabled ?? true,
      ],
    );
    for (const l of p.synced) {
      await fixtures.admin.query(
        `INSERT INTO license_assignments (id, organization_id, connection_id, sync_run_id,
           user_object_id, sku_id, assigned_by_group)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [fixtures.id(), organizationId, connectionId, syncRunId, p.id, l.skuId, l.group ?? null],
      );
    }
    if (p.live !== null) {
      graphUsers.push({
        ...user(p.id, p.name, p.live ?? p.synced, p.enabled ?? true),
        usageLocation: p.usageLocation === undefined ? 'IN' : p.usageLocation,
      });
    }
  }
  await fixtures.admin.query(
    'UPDATE provider_connections SET current_sync_run_id = $2 WHERE id = $1',
    [connectionId, syncRunId],
  );
  microsoft.consent(tenantId);
  microsoft.setSkus(tenantId, [
    sku(E5, 'SPE_E5', { enabled: 5, consumed: 3 }),
    sku(E3, 'SPE_E3', { enabled: 10, consumed: 9 }),
    sku(VISIO, 'VISIOCLIENT', { enabled: 0, consumed: 0 }),
  ]);
  microsoft.setUsers(tenantId, graphUsers);
  if (writeAccess === 'ALLOWED') microsoft.actionsConsent.set(tenantId, [WRITE]);
  return { organizationId, tenantId, connectionId, syncRunId, owner, approver, itAdmin, users };
}

function manual(
  t: Tenant,
  lines: { user: string; change: string; removeSkuIds?: string[]; addSkuId?: string | null }[],
) {
  return {
    from: 'MANUAL',
    connectionId: t.connectionId,
    reason: 'Tidy up licenses',
    lines: lines.map((l) => ({
      userObjectId: t.users[l.user] ?? l.user,
      change: l.change,
      removeSkuIds: l.removeSkuIds ?? [],
      addSkuId: l.addSkuId ?? null,
    })),
  };
}

interface Line {
  user: { displayName: string };
  checkResult: string;
  checkReasons: string[];
  change: string;
  remove: { skuId: string; partNumber: string | null }[];
  add: { skuId: string; partNumber: string | null } | null;
  recommendation: { ruleCode: string } | null;
}

/** The line for a user, by name. Fails the test when there's none. */
const line = (body: { lines: Line[] }, name: string): Line => {
  const found = body.lines.find((l) => l.user.displayName === name);
  if (!found) throw new Error(`No line for ${name}`);
  return found;
};

async function createAs(who: Person, t: Tenant, body: object, status = 201) {
  const response = await api()
    .post('/v1/license-changes')
    .set(as(who, t.organizationId))
    .send(body)
    .expect(status);
  return response.body;
}

async function step(who: Person, t: Tenant, id: string, action: string, status = 200, body = {}) {
  const response = await api()
    .post(`/v1/license-changes/${id}/${action}`)
    .set(as(who, t.organizationId))
    .send(body)
    .expect(status);
  return response.body;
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

describe('Write access (D22)', () => {
  async function consent(t: Tenant, who: Person, tenantId = t.tenantId) {
    const started = await api()
      .post(`/v1/connections/${t.connectionId}/write-access/consent-session`)
      .set(as(who, t.organizationId))
      .expect(200);
    const url = new URL(started.body.consentUrl);
    return {
      url,
      complete: () =>
        api()
          .post(`/v1/connections/${t.connectionId}/write-access/callback`)
          .set(as(who, t.organizationId))
          .send({
            tenantId,
            state: url.searchParams.get('state'),
            flowSecret: started.body.flowSecret,
          }),
    };
  }

  it('asks Microsoft to consent to the separate actions app, then records who allowed it', async () => {
    const t = await tenant([], 'NONE');
    const flow = await consent(t, t.owner);
    expect(flow.url.searchParams.get('client_id')).toBe(ACTIONS_CLIENT_ID);
    expect(flow.url.searchParams.get('redirect_uri')).toBe(
      `${WEB}/connections/microsoft/write-callback`,
    );

    // Not approved in Microsoft yet.
    const refused = await flow.complete().expect(400);
    expect(refused.body.error.code).toBe('CONSENT_NOT_GRANTED');

    // Approved, but without the permission.
    microsoft.actionsConsent.set(t.tenantId, []);
    const missing = await flow.complete().expect(400);
    expect(missing.body.error.code).toBe('MISSING_PERMISSIONS');

    microsoft.actionsConsent.set(t.tenantId, [WRITE]);
    const allowed = await flow.complete().expect(200);
    expect(allowed.body).toMatchObject({ connectionId: t.connectionId, writeAccess: 'ALLOWED' });

    const listed = await api()
      .get('/v1/connections')
      .set(as(t.owner, t.organizationId))
      .expect(200);
    expect(listed.body.data[0]).toMatchObject({ writeAccess: 'ALLOWED' });
    const events = await fixtures.auditEvents(t.organizationId);
    expect(events.map((e) => e.action)).toContain('connection.write_access_allowed');
    // Checked from the token alone: nothing was called with the actions app.
    expect(microsoft.graphCalls).toEqual([]);
  });

  it('only for the connected tenant the person signed in with, and only with a valid state', async () => {
    const t = await tenant([], 'NONE');
    microsoft.actionsConsent.set(t.tenantId, [WRITE]);
    const other = fixtures.id();
    const forged = await (await consent(t, t.owner, other)).complete().expect(403);
    expect(forged.body.error.code).toBe('TENANT_MISMATCH');

    const flow = await consent(t, t.owner);
    const replayed = await api()
      .post(`/v1/connections/${t.connectionId}/write-access/callback`)
      .set(as(t.approver, t.organizationId))
      .send({
        tenantId: t.tenantId,
        state: flow.url.searchParams.get('state'),
        flowSecret: 'A'.repeat(43),
      })
      .expect(400);
    expect(replayed.body.error.code).toBe('CONSENT_FLOW_INVALID');

    const devPerson = await person(t.organizationId, 'business_owner', null);
    const noMicrosoft = await api()
      .post(`/v1/connections/${t.connectionId}/write-access/consent-session`)
      .set(as(devPerson, t.organizationId))
      .expect(403);
    expect(noMicrosoft.body.error.code).toBe('MICROSOFT_ACCOUNT_REQUIRED');

    // A license manager can't allow it.
    const manager = await person(t.organizationId, 'license_manager', t.tenantId);
    await api()
      .post(`/v1/connections/${t.connectionId}/write-access/consent-session`)
      .set(as(manager, t.organizationId))
      .expect(403);

    const { rows } = await fixtures.admin.query(
      'SELECT write_access FROM provider_connections WHERE id = $1',
      [t.connectionId],
    );
    expect(rows[0]).toEqual({ write_access: 'NONE' });
  });
});

describe('The dry run', () => {
  it('checks each user against Microsoft now, and refuses what can’t be done', async () => {
    const t = await tenant([
      { id: fixtures.id(), name: 'Alice', synced: [{ skuId: E5 }] },
      { id: fixtures.id(), name: 'Bob', synced: [{ skuId: E3, group: GROUP }] },
      { id: fixtures.id(), name: 'Carol', synced: [{ skuId: E3 }], enabled: false },
      { id: fixtures.id(), name: 'Dave', synced: [], usageLocation: null },
      { id: fixtures.id(), name: 'Erin', synced: [] },
      { id: fixtures.id(), name: 'Frank', synced: [] },
      { id: fixtures.id(), name: 'Gina', synced: [{ skuId: E3 }], live: null },
      {
        id: fixtures.id(),
        name: 'Hank',
        synced: [{ skuId: E5 }],
        live: [{ skuId: E5 }, { skuId: E5, group: GROUP }],
      },
      { id: fixtures.id(), name: 'Ivan', synced: [{ skuId: E5 }] },
    ]);
    const body = await createAs(
      t.itAdmin,
      t,
      manual(t, [
        { user: 'Alice', change: 'REMOVE', removeSkuIds: [E5] },
        { user: 'Bob', change: 'REMOVE', removeSkuIds: [E3] },
        { user: 'Carol', change: 'REMOVE', removeSkuIds: [E3] },
        { user: 'Dave', change: 'ASSIGN', addSkuId: E3 },
        { user: 'Erin', change: 'ASSIGN', addSkuId: E3 },
        { user: 'Frank', change: 'ASSIGN', addSkuId: E3 },
        { user: 'Gina', change: 'REMOVE', removeSkuIds: [E3] },
        { user: 'Hank', change: 'REMOVE', removeSkuIds: [E5] },
        { user: 'Ivan', change: 'SWAP', removeSkuIds: [E5], addSkuId: VISIO },
      ]),
    );

    expect(body.status).toBe('AWAITING_APPROVAL');
    expect(body.counts).toEqual({ ok: 2, warning: 2, refused: 5 });
    const checks = Object.fromEntries(
      ['Alice', 'Bob', 'Carol', 'Dave', 'Erin', 'Frank', 'Gina', 'Hank', 'Ivan'].map((n) => [
        n,
        [line(body, n).checkResult, line(body, n).checkReasons],
      ]),
    );
    expect(checks).toEqual({
      Alice: ['OK', []],
      // AT-009: inherited from a group, so it can't be removed from the user.
      Bob: ['REFUSED', ['GROUP_ONLY']],
      Carol: ['WARNING', ['ACCOUNT_DISABLED']],
      Dave: ['REFUSED', ['NO_USAGE_LOCATION']],
      // E3 has one free seat: the first assignment takes it.
      Erin: ['OK', []],
      Frank: ['REFUSED', ['NO_FREE_SEAT']],
      Gina: ['REFUSED', ['USER_NOT_FOUND']],
      Hank: ['WARNING', ['ALSO_FROM_GROUP', 'CHANGED_SINCE_SYNC']],
      Ivan: ['REFUSED', ['NO_FREE_SEAT']],
    });
    expect(line(body, 'Alice').remove).toEqual([{ skuId: E5, partNumber: 'SPE_E5' }]);
    expect(line(body, 'Ivan').add).toEqual({ skuId: VISIO, partNumber: 'VISIOCLIENT' });

    // Only reads, and never with the actions app's token.
    expect(microsoft.graphCalls.length).toBeGreaterThan(0);
    expect(microsoft.graphCalls.every((c) => c.startsWith('GET '))).toBe(true);
    const actions = (await fixtures.auditEvents(t.organizationId)).map((e) => e.action);
    expect(actions).toEqual(
      expect.arrayContaining(['license_change.requested', 'license_change.dry_run']),
    );
  });
});

describe('Approval (D23, D37)', () => {
  it('needs someone else who can approve, a dry run from the last day, and lasts 14 days', async () => {
    const t = await tenant([
      { id: fixtures.id(), name: 'Alice', synced: [{ skuId: E5 }] },
      { id: fixtures.id(), name: 'Bob', synced: [{ skuId: E5 }] },
    ]);
    const created = await createAs(
      t.owner,
      t,
      manual(t, [{ user: 'Alice', change: 'SWAP', removeSkuIds: [E5], addSkuId: E3 }]),
    );
    expect(line(created, 'Alice').checkResult).toBe('OK');

    // The requester can't approve their own request, and an IT admin can't approve at all.
    const own = await step(t.owner, t, created.id, 'approve', 403);
    expect(own.error.code).toBe('OWN_REQUEST');
    await step(t.itAdmin, t, created.id, 'approve', 403);

    // A dry run older than a day must be repeated first.
    await fixtures.admin.query(
      `UPDATE license_change_requests SET dry_run_at = now() - interval '25 hours' WHERE id = $1`,
      [created.id],
    );
    const stale = await step(t.approver, t, created.id, 'approve', 409);
    expect(stale.error.code).toBe('DRY_RUN_STALE');
    const rerun = await step(t.approver, t, created.id, 'dry-run');
    expect(rerun.dryRunFresh).toBe(true);

    const approved = await step(t.approver, t, created.id, 'approve');
    expect(approved).toMatchObject({
      status: 'APPROVED',
      approvedBy: { id: t.approver.userId },
    });
    const days =
      (Date.parse(approved.approvalExpiresAt) - Date.parse(approved.approvedAt)) / 86_400_000;
    expect(days).toBe(14);

    // An approved request isn't checked again; it's cancelled instead.
    await step(t.approver, t, created.id, 'dry-run', 409);

    // After 14 days it has expired, and a new dry run asks for a new approval.
    await fixtures.admin.query(
      `UPDATE license_change_requests
       SET approved_at = now() - interval '15 days', approval_expires_at = now() - interval '1 day'
       WHERE id = $1`,
      [created.id],
    );
    const expired = await api()
      .get(`/v1/license-changes/${created.id}`)
      .set(as(t.owner, t.organizationId))
      .expect(200);
    expect(expired.body.status).toBe('EXPIRED');
    await step(t.approver, t, created.id, 'approve', 409);
    const again = await step(t.owner, t, created.id, 'dry-run');
    expect(again).toMatchObject({
      status: 'AWAITING_APPROVAL',
      approvedBy: null,
      approvedAt: null,
    });

    const actions = (await fixtures.auditEvents(t.organizationId)).map((e) => e.action);
    expect(actions.filter((a) => a === 'license_change.approved')).toHaveLength(1);
  });

  it('refuses a request where every line was refused, and a rejection needs a note', async () => {
    const t = await tenant([
      { id: fixtures.id(), name: 'Bob', synced: [{ skuId: E3, group: GROUP }] },
    ]);
    const created = await createAs(
      t.owner,
      t,
      manual(t, [{ user: 'Bob', change: 'REMOVE', removeSkuIds: [E3] }]),
    );
    expect(created.status).toBe('REFUSED');
    await step(t.approver, t, created.id, 'approve', 409);

    await step(t.approver, t, created.id, 'reject', 400, {});
    const own = await step(t.owner, t, created.id, 'reject', 403, { note: 'No' });
    expect(own.error.code).toBe('OWN_REQUEST');
    const rejected = await step(t.approver, t, created.id, 'reject', 200, {
      note: 'Change the group instead',
    });
    expect(rejected).toMatchObject({
      status: 'REJECTED',
      closedBy: { id: t.approver.userId },
      closeNote: 'Change the group instead',
    });
    await step(t.approver, t, created.id, 'cancel', 409);
  });
});

describe('One open request per user', () => {
  it('until the first is cancelled, by its requester or an approver', async () => {
    const t = await tenant([
      { id: fixtures.id(), name: 'Alice', synced: [{ skuId: E5 }] },
      { id: fixtures.id(), name: 'Bob', synced: [{ skuId: E5 }] },
    ]);
    const first = await createAs(
      t.itAdmin,
      t,
      manual(t, [{ user: 'Alice', change: 'REMOVE', removeSkuIds: [E5] }]),
    );
    const clash = await createAs(
      t.owner,
      t,
      manual(t, [
        { user: 'Bob', change: 'REMOVE', removeSkuIds: [E5] },
        { user: 'Alice', change: 'REMOVE', removeSkuIds: [E5] },
      ]),
      409,
    );
    expect(clash.error.code).toBe('USER_IN_OPEN_REQUEST');

    // Another IT admin, who can't approve, can't cancel someone else's request.
    const colleague = await person(t.organizationId, 'business_it_admin', t.tenantId);
    const notYours = await step(colleague, t, first.id, 'cancel', 403);
    expect(notYours.error.code).toBe('NOT_YOURS');
    const cancelled = await step(t.owner, t, first.id, 'cancel');
    expect(cancelled.status).toBe('CANCELLED');

    const second = await createAs(
      t.owner,
      t,
      manual(t, [{ user: 'Alice', change: 'REMOVE', removeSkuIds: [E5] }]),
    );
    expect(second.status).toBe('AWAITING_APPROVAL');
    expect(await step(t.owner, t, second.id, 'cancel')).toMatchObject({ status: 'CANCELLED' });
  });

  it('accepts only changes that make sense for users and licenses in the last sync', async () => {
    const t = await tenant([{ id: fixtures.id(), name: 'Alice', synced: [{ skuId: E5 }] }]);
    const bad = async (lines: Parameters<typeof manual>[1]) =>
      (await createAs(t.owner, t, manual(t, lines), 400)).error.code;
    expect(await bad([{ user: 'Alice', change: 'REMOVE' }])).toBe('INVALID_CHANGE');
    expect(await bad([{ user: 'Alice', change: 'ASSIGN', removeSkuIds: [E5], addSkuId: E3 }])).toBe(
      'INVALID_CHANGE',
    );
    expect(await bad([{ user: 'Alice', change: 'SWAP', removeSkuIds: [E5], addSkuId: E5 }])).toBe(
      'INVALID_CHANGE',
    );
    expect(
      await bad([
        { user: 'Alice', change: 'REMOVE', removeSkuIds: [E5] },
        { user: 'Alice', change: 'ASSIGN', addSkuId: E3 },
      ]),
    ).toBe('INVALID_CHANGE');
    expect(await bad([{ user: fixtures.id(), change: 'ASSIGN', addSkuId: E3 }])).toBe(
      'INVALID_CHANGE',
    );
    expect(await bad([{ user: 'Alice', change: 'ASSIGN', addSkuId: fixtures.id() }])).toBe(
      'INVALID_CHANGE',
    );
    const { rows } = await fixtures.admin.query(
      'SELECT count(*)::int AS n FROM license_change_requests WHERE organization_id = $1',
      [t.organizationId],
    );
    expect(rows[0]).toEqual({ n: 0 });
  });
});

describe('Write access in the dry run', () => {
  it('refuses everything without it, and notices when the customer removed it', async () => {
    const none = await tenant(
      [{ id: fixtures.id(), name: 'Alice', synced: [{ skuId: E5 }] }],
      'NONE',
    );
    // Consented in Microsoft, but never allowed in Unyzo: still refused.
    microsoft.actionsConsent.set(none.tenantId, [WRITE]);
    const tokensBefore = microsoft.tokenRequests;
    const refused = await createAs(
      none.owner,
      none,
      manual(none, [{ user: 'Alice', change: 'REMOVE', removeSkuIds: [E5] }]),
    );
    expect(refused.status).toBe('REFUSED');
    expect(line(refused, 'Alice').checkReasons).toEqual(['WRITE_ACCESS_NOT_ALLOWED']);
    // Nothing was read from Microsoft for it, not even a token.
    expect(microsoft.graphCalls).toEqual([]);
    expect(microsoft.tokenRequests).toBe(tokensBefore);

    // Removed in Microsoft: the consent withdrawn, or the permission taken off it.
    for (const remove of [
      (tenantId: string) => microsoft.actionsConsent.delete(tenantId),
      (tenantId: string) => microsoft.actionsConsent.set(tenantId, []),
    ]) {
      const t = await tenant([{ id: fixtures.id(), name: 'Alice', synced: [{ skuId: E5 }] }]);
      remove(t.tenantId);
      const removed = await createAs(
        t.owner,
        t,
        manual(t, [{ user: 'Alice', change: 'REMOVE', removeSkuIds: [E5] }]),
      );
      expect(line(removed, 'Alice').checkReasons).toEqual(['WRITE_ACCESS_NOT_ALLOWED']);
      const { rows } = await fixtures.admin.query(
        'SELECT write_access FROM provider_connections WHERE id = $1',
        [t.connectionId],
      );
      expect(rows[0]).toEqual({ write_access: 'REMOVED' });
      const actions = (await fixtures.auditEvents(t.organizationId)).map((e) => e.action);
      expect(actions).toContain('connection.write_access_removed');
    }
  });

  it('refuses rather than guesses when Microsoft can’t be read', async () => {
    const t = await tenant([{ id: fixtures.id(), name: 'Alice', synced: [{ skuId: E5 }] }]);
    microsoft.intercept = (path) =>
      path.startsWith('/users/') ? new Response('', { status: 400 }) : undefined;
    try {
      const body = await createAs(
        t.owner,
        t,
        manual(t, [{ user: 'Alice', change: 'REMOVE', removeSkuIds: [E5] }]),
      );
      expect(body.status).toBe('REFUSED');
      expect(line(body, 'Alice').checkReasons).toEqual(['COULD_NOT_CHECK']);
    } finally {
      microsoft.intercept = null;
    }
  });
});

describe('From recommendations (D36)', () => {
  async function recommendation(
    t: Tenant,
    rule: string,
    userId: string,
    skuId: string | null,
    status = 'APPROVED',
  ) {
    const runId = fixtures.id();
    await fixtures.admin.query(
      `INSERT INTO optimization_runs (id, organization_id, connection_id, sync_run_id, inactive_days,
         rule_versions, recommendation_count)
       VALUES ($1, $2, $3, $4, 90, '{}', 1)`,
      [runId, t.organizationId, t.connectionId, t.syncRunId],
    );
    const id = fixtures.id();
    await fixtures.admin.query(
      `INSERT INTO recommendations (id, organization_id, optimization_run_id, rule_code,
         rule_version, target_type, provider_user_object_id, sku_id, seats, confidence, risk,
         evidence, status)
       VALUES ($1, $2, $3, $4, 1, 'USER', $5, $6, 1, 'MEDIUM', 'MEDIUM', '[]', $7)`,
      [id, t.organizationId, runId, rule, userId, skuId, status],
    );
    return id;
  }

  it('turns approved recommendations into removals and swaps, each linked to its recommendation', async () => {
    const t = await tenant([
      {
        id: fixtures.id(),
        name: 'Alice',
        synced: [{ skuId: E5 }, { skuId: VISIO }, { skuId: E3, group: GROUP }],
      },
      { id: fixtures.id(), name: 'Bob', synced: [{ skuId: E5 }] },
      { id: fixtures.id(), name: 'Carol', synced: [{ skuId: E5 }] },
    ]);
    const inactive = await recommendation(t, 'OPT-002', t.users['Alice'] ?? '', null);
    const oversized = await recommendation(t, 'OPT-005', t.users['Bob'] ?? '', E5);
    // Would be a valid removal, if it were approved.
    const unapproved = await recommendation(t, 'OPT-002', t.users['Carol'] ?? '', null, 'REVIEW');
    const fromRecommendations = (ids: string[]) => ({
      from: 'RECOMMENDATIONS',
      connectionId: t.connectionId,
      reason: 'Assessment',
      recommendationIds: ids,
    });

    const refused = await createAs(t.owner, t, fromRecommendations([inactive, unapproved]), 400);
    expect(refused.error.code).toBe('INVALID_CHANGE');

    const body = await createAs(t.owner, t, fromRecommendations([inactive, oversized]));
    expect(body.source).toBe('RECOMMENDATIONS');
    // OPT-002: every license held directly, never the group's copy.
    expect(line(body, 'Alice')).toMatchObject({
      change: 'REMOVE',
      remove: expect.arrayContaining([
        { skuId: E5, partNumber: 'SPE_E5' },
        { skuId: VISIO, partNumber: 'VISIOCLIENT' },
      ]),
      recommendation: { ruleCode: 'OPT-002' },
    });
    expect(line(body, 'Alice').remove).toHaveLength(2);
    // OPT-005: the smaller plan in the downgrade catalog.
    expect(line(body, 'Bob')).toMatchObject({
      change: 'SWAP',
      remove: [{ skuId: E5, partNumber: 'SPE_E5' }],
      add: { skuId: E3, partNumber: 'SPE_E3' },
      recommendation: { ruleCode: 'OPT-005' },
    });
  });
});

describe('Partners (D35, AT-016)', () => {
  it('partner staff propose through a grant, see only their partner’s requests, and never approve', async () => {
    const t = await tenant([
      { id: fixtures.id(), name: 'Alice', synced: [{ skuId: E5 }] },
      { id: fixtures.id(), name: 'Bob', synced: [{ skuId: E5 }] },
      { id: fixtures.id(), name: 'Carol', synced: [{ skuId: E5 }] },
    ]);
    async function partnerTech(name: string) {
      const partner = await fixtures.organization('MSP', name);
      const tech = await person(partner, 'partner_technician', null);
      const relationship = await fixtures.relationship(partner, t.organizationId);
      await fixtures.admin.query(
        `INSERT INTO access_grants (id, relationship_id, provider_org_id, customer_org_id,
           principal_membership_id, actions, valid_until, granted_by_user_id)
         VALUES ($1, $2, $3, $4, $5, $6, now() + interval '30 days', $7)`,
        [
          fixtures.id(),
          relationship,
          partner,
          t.organizationId,
          tech.membershipId,
          ['org.read', 'license.read', 'license.action.propose'],
          t.owner.userId,
        ],
      );
      return { partner, tech };
    }
    const first = await partnerTech('Northwind MSP');
    const second = await partnerTech('Fabrikam MSP');

    const proposed = await createAs(
      first.tech,
      t,
      manual(t, [{ user: 'Alice', change: 'REMOVE', removeSkuIds: [E5] }]),
    );
    await createAs(t.owner, t, manual(t, [{ user: 'Bob', change: 'REMOVE', removeSkuIds: [E5] }]));
    await createAs(
      second.tech,
      t,
      manual(t, [{ user: 'Carol', change: 'REMOVE', removeSkuIds: [E5] }]),
    );

    const list = async (who: Person) =>
      (await api().get('/v1/license-changes').set(as(who, t.organizationId)).expect(200)).body
        .data as { id: string; viaPartner: { id: string } | null }[];
    const ownerView = await list(t.owner);
    expect(ownerView).toHaveLength(3);
    expect(ownerView.find((r) => r.id === proposed.id)?.viaPartner).toMatchObject({
      id: first.partner,
    });
    expect((await list(first.tech)).map((r) => r.id)).toEqual([proposed.id]);
    expect(await list(second.tech)).toHaveLength(1);
    await api()
      .get(`/v1/license-changes/${proposed.id}`)
      .set(as(second.tech, t.organizationId))
      .expect(404);

    // Approving isn't grantable, so partner staff never approve (D35).
    await step(first.tech, t, proposed.id, 'approve', 403);
    const approved = await step(t.owner, t, proposed.id, 'approve');
    expect(approved.status).toBe('APPROVED');

    const events = await fixtures.admin.query(
      `SELECT via_organization_id FROM audit_events
       WHERE organization_id = $1 AND action = 'license_change.requested' AND target_id = $2`,
      [t.organizationId, proposed.id],
    );
    expect(events.rows).toEqual([{ via_organization_id: first.partner }]);
  });
});

// ---- Running approved changes (ADR-027, Phase 3 slice 5) ----

function runEngine() {
  const options = { sleep: async () => undefined };
  return new LicenseRunEngine({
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

/** Runs the worker until nothing is left to claim. */
async function drain() {
  const engine = runEngine();
  const outcomes: string[] = [];
  for (let i = 0; i < 50; i += 1) {
    const batch = await engine.runOnce();
    if (batch.claimed === 0) return outcomes;
    outcomes.push(...batch.outcomes);
  }
  throw new Error('The worker never finished');
}

/** Replaces a user's licenses in the fake Microsoft, as if changed there directly. */
function setLive(t: Tenant, name: string, licenses: { skuId: string; group?: string }[]) {
  const users = (microsoft.tenants.get(t.tenantId)?.users ?? []) as { id: string }[];
  const id = t.users[name];
  microsoft.setUsers(
    t.tenantId,
    users.map((u) => (u.id === id ? { ...user(u.id, name, licenses), usageLocation: 'IN' } : u)),
  );
}

function liveLicenses(t: Tenant, name: string) {
  const users = (microsoft.tenants.get(t.tenantId)?.users ?? []) as {
    id: string;
    licenseAssignmentStates: { skuId: string; assignedByGroup: string | null }[];
  }[];
  return (users.find((u) => u.id === t.users[name])?.licenseAssignmentStates ?? [])
    .map(
      (s) =>
        `${s.skuId === E5 ? 'E5' : s.skuId === E3 ? 'E3' : s.skuId}${s.assignedByGroup ? ' (group)' : ''}`,
    )
    .sort();
}

/** Asked by the IT admin, approved by the owner. */
async function approvedRequest(t: Tenant, lines: Parameters<typeof manual>[1]) {
  const created = await createAs(t.itAdmin, t, manual(t, lines));
  return step(t.owner, t, created.id, 'approve');
}

const lineOf = (
  body: { lines: (Line & { runStatus: string; runError: string | null })[] },
  name: string,
) => line(body, name) as Line & { runStatus: string; runError: string | null };

async function detail(t: Tenant, id: string) {
  return (
    await api().get(`/v1/license-changes/${id}`).set(as(t.owner, t.organizationId)).expect(200)
  ).body;
}

describe('Running approved changes (D39 to D41)', () => {
  it('changes each user once, reads it back, and marks its recommendation applied', async () => {
    const t = await tenant([
      { id: fixtures.id(), name: 'Alice', synced: [{ skuId: E5 }] },
      { id: fixtures.id(), name: 'Bob', synced: [{ skuId: E3 }] },
      { id: fixtures.id(), name: 'Kiran', synced: [{ skuId: E3, group: GROUP }] },
    ]);
    const approved = await approvedRequest(t, [
      { user: 'Alice', change: 'SWAP', removeSkuIds: [E5], addSkuId: E3 },
      { user: 'Bob', change: 'REMOVE', removeSkuIds: [E3] },
      // Refused by the dry run: skipped.
      { user: 'Kiran', change: 'REMOVE', removeSkuIds: [E3] },
    ]);

    // The owner can approve but not run; partner staff never can.
    await step(t.owner, t, approved.id, 'run', 403);
    microsoft.graphCalls.length = 0;
    const started = await step(t.itAdmin, t, approved.id, 'run');
    expect(started).toMatchObject({
      status: 'RUNNING',
      runBy: { id: t.itAdmin.userId },
      progress: { pending: 2, done: 0, failed: 0 },
    });
    expect(lineOf(started, 'Kiran').runStatus).toBe('SKIPPED');
    // Starting writes nothing: the worker does, one user at a time.
    expect(microsoft.graphCalls.filter((c) => c.startsWith('POST'))).toEqual([]);

    await drain();
    const finished = await detail(t, approved.id);
    expect(finished).toMatchObject({
      status: 'COMPLETED',
      progress: { pending: 0, done: 2, failed: 0 },
    });
    expect(lineOf(finished, 'Alice').runStatus).toBe('DONE');
    expect(liveLicenses(t, 'Alice')).toEqual(['E3']);
    expect(liveLicenses(t, 'Bob')).toEqual([]);
    expect(liveLicenses(t, 'Kiran')).toEqual(['E3 (group)']);
    expect(microsoft.graphCalls.filter((c) => c.startsWith('POST'))).toHaveLength(2);
    expect(microsoft.assignApplied).toBeGreaterThanOrEqual(2);

    const actions = (await fixtures.auditEvents(t.organizationId)).map((e) => e.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        'license_change.run_started',
        'license_change.user_changed',
        'license_change.finished',
      ]),
    );
    // Done users are free for a new request.
    await createAs(
      t.itAdmin,
      t,
      manual(t, [{ user: 'Alice', change: 'REMOVE', removeSkuIds: [E3] }]),
    );
  });

  it('marks the recommendation applied only once Microsoft shows the change', async () => {
    const t = await tenant([{ id: fixtures.id(), name: 'Bob', synced: [{ skuId: E5 }] }]);
    const runId = fixtures.id();
    await fixtures.admin.query(
      `INSERT INTO optimization_runs (id, organization_id, connection_id, sync_run_id, inactive_days,
         rule_versions, recommendation_count)
       VALUES ($1, $2, $3, $4, 90, '{}', 1)`,
      [runId, t.organizationId, t.connectionId, t.syncRunId],
    );
    const recommendation = fixtures.id();
    await fixtures.admin.query(
      `INSERT INTO recommendations (id, organization_id, optimization_run_id, rule_code,
         rule_version, target_type, provider_user_object_id, sku_id, seats, confidence, risk,
         evidence, status)
       VALUES ($1, $2, $3, 'OPT-005', 1, 'USER', $4, $5, 1, 'MEDIUM', 'MEDIUM', '[]', 'APPROVED')`,
      [recommendation, t.organizationId, runId, t.users['Bob'], E5],
    );
    const created = await createAs(t.itAdmin, t, {
      from: 'RECOMMENDATIONS',
      connectionId: t.connectionId,
      reason: 'Assessment',
      recommendationIds: [recommendation],
    });
    await step(t.owner, t, created.id, 'approve');
    await step(t.itAdmin, t, created.id, 'run');

    // Microsoft answers 200 but shows nothing: not applied (D41).
    microsoft.assignBehaviors.push('ignore');
    await drain();
    const failed = await detail(t, created.id);
    expect(failed.status).toBe('FAILED');
    expect(lineOf(failed, 'Bob').runError).toBe('NOT_SHOWN_IN_MICROSOFT');
    const before = await fixtures.admin.query('SELECT status FROM recommendations WHERE id = $1', [
      recommendation,
    ]);
    expect(before.rows[0]).toEqual({ status: 'APPROVED' });

    // Retried: read first, then written once, then shown.
    await step(t.itAdmin, t, created.id, 'retry');
    await drain();
    expect((await detail(t, created.id)).status).toBe('COMPLETED');
    const after = await fixtures.admin.query(
      `SELECT r.status, e.from_status, e.to_status, e.changed_by_user_id
       FROM recommendations r JOIN recommendation_status_events e ON e.recommendation_id = r.id
       WHERE r.id = $1`,
      [recommendation],
    );
    expect(after.rows).toEqual([
      {
        status: 'APPLIED',
        from_status: 'APPROVED',
        to_status: 'APPLIED',
        changed_by_user_id: t.itAdmin.userId,
      },
    ]);
  });

  it('never writes over a change made after approval, and skips one already made (AT-013, AT-014)', async () => {
    const t = await tenant([
      { id: fixtures.id(), name: 'Alice', synced: [{ skuId: E5 }] },
      { id: fixtures.id(), name: 'Bob', synced: [{ skuId: E5 }] },
    ]);
    const approved = await approvedRequest(t, [
      { user: 'Alice', change: 'SWAP', removeSkuIds: [E5], addSkuId: E3 },
      { user: 'Bob', change: 'REMOVE', removeSkuIds: [E5] },
    ]);
    // In Microsoft, after approval: someone gave Alice Visio, and removed Bob's E5 already.
    setLive(t, 'Alice', [{ skuId: E5 }, { skuId: VISIO }]);
    setLive(t, 'Bob', []);
    await step(t.itAdmin, t, approved.id, 'run');
    microsoft.graphCalls.length = 0;
    await drain();

    const finished = await detail(t, approved.id);
    expect(finished.status).toBe('PARTLY_DONE');
    expect(lineOf(finished, 'Alice')).toMatchObject({
      runStatus: 'FAILED',
      runError: 'CHANGED_SINCE_APPROVAL',
    });
    expect(lineOf(finished, 'Bob').runStatus).toBe('DONE');
    expect(microsoft.graphCalls.filter((c) => c.startsWith('POST'))).toEqual([]);
    expect(liveLicenses(t, 'Alice')).toEqual(['E5', VISIO].sort());
  });

  it('keeps going when Microsoft refuses one user, and retries only the failed ones (D40)', async () => {
    const t = await tenant([
      { id: fixtures.id(), name: 'Erin', synced: [] },
      { id: fixtures.id(), name: 'Bob', synced: [{ skuId: E5 }] },
    ]);
    const approved = await approvedRequest(t, [
      { user: 'Erin', change: 'ASSIGN', addSkuId: E3 },
      { user: 'Bob', change: 'REMOVE', removeSkuIds: [E5] },
    ]);
    // The last E3 seat went elsewhere after the dry run.
    const skus = microsoft.tenants.get(t.tenantId)?.skus as {
      skuId: string;
      consumedUnits: number;
    }[];
    const e3 = skus.find((s) => s.skuId === E3);
    if (e3) e3.consumedUnits = 10;
    await step(t.itAdmin, t, approved.id, 'run');
    await drain();

    const partly = await detail(t, approved.id);
    expect(partly.status).toBe('PARTLY_DONE');
    expect(lineOf(partly, 'Erin')).toMatchObject({
      runStatus: 'FAILED',
      runError: 'NoLicensesAvailable',
    });
    expect(lineOf(partly, 'Bob').runStatus).toBe('DONE');
    const failedEvents = await fixtures.admin.query(
      `SELECT metadata FROM audit_events WHERE organization_id = $1 AND action = 'license_change.user_failed'`,
      [t.organizationId],
    );
    expect(failedEvents.rows[0]?.metadata).toMatchObject({ error: 'NoLicensesAvailable' });

    // Erin is still held: a new request for her is refused until this one is closed or retried.
    await createAs(t.owner, t, manual(t, [{ user: 'Erin', change: 'ASSIGN', addSkuId: E3 }]), 409);

    if (e3) e3.consumedUnits = 9;
    const retried = await step(t.itAdmin, t, approved.id, 'retry');
    expect(retried).toMatchObject({
      status: 'RUNNING',
      progress: { pending: 1, done: 1, failed: 0 },
    });
    await drain();
    expect((await detail(t, approved.id)).status).toBe('COMPLETED');
    expect(liveLicenses(t, 'Erin')).toEqual(['E3']);
    await step(t.itAdmin, t, approved.id, 'retry', 409);
  });

  it('reads Microsoft before trying again when a write’s outcome is unknown (AT-015)', async () => {
    const t = await tenant([
      { id: fixtures.id(), name: 'Alice', synced: [{ skuId: E5 }] },
      { id: fixtures.id(), name: 'Bob', synced: [{ skuId: E5 }] },
      { id: fixtures.id(), name: 'Carol', synced: [{ skuId: E5 }] },
      { id: fixtures.id(), name: 'Dave', synced: [{ skuId: E5 }] },
    ]);
    const approved = await approvedRequest(t, [
      { user: 'Alice', change: 'REMOVE', removeSkuIds: [E5] },
      { user: 'Bob', change: 'REMOVE', removeSkuIds: [E5] },
      { user: 'Carol', change: 'REMOVE', removeSkuIds: [E5] },
      { user: 'Dave', change: 'REMOVE', removeSkuIds: [E5] },
    ]);
    // Applied but unanswered; not applied and failed; applied then timed out; throttled once.
    microsoft.assignBehaviors.push('fail-after', 'fail-before', 'timeout-after', 'throttle');
    microsoft.assignApplied = 0;
    await step(t.itAdmin, t, approved.id, 'run');
    microsoft.graphCalls.length = 0;
    await drain();

    const finished = await detail(t, approved.id);
    expect(finished.status).toBe('COMPLETED');
    for (const name of ['Alice', 'Bob', 'Carol', 'Dave']) expect(liveLicenses(t, name)).toEqual([]);
    // Exactly one applied write per user: the unknown outcomes were read, never repeated blindly.
    expect(microsoft.assignApplied).toBe(4);
    // Alice and Carol: written once each. Bob: twice (the first wasn't applied). Dave: twice (throttled).
    const posts = microsoft.graphCalls.filter((c) => c.startsWith('POST'));
    expect(posts).toHaveLength(6);
  });

  it('a line found mid-write after a crash is read back, never written blindly', async () => {
    const t = await tenant([
      { id: fixtures.id(), name: 'Alice', synced: [{ skuId: E5 }] },
      { id: fixtures.id(), name: 'Bob', synced: [{ skuId: E5 }] },
    ]);
    const approved = await approvedRequest(t, [
      { user: 'Alice', change: 'SWAP', removeSkuIds: [E5], addSkuId: E3 },
      { user: 'Bob', change: 'SWAP', removeSkuIds: [E5], addSkuId: E3 },
    ]);
    await step(t.itAdmin, t, approved.id, 'run');
    // A worker died mid-call: both lines marked as writing, with an expired lease. Microsoft shows
    // Alice changed, and Bob in a third state that's neither before nor after.
    await fixtures.admin.query(
      `UPDATE license_change_lines SET run_status = 'RUNNING', run_step = 'WRITING',
         run_attempts = 1, claim_token = gen_random_uuid(), locked_until = now() - interval '1 minute'
       WHERE request_id = $1`,
      [approved.id],
    );
    setLive(t, 'Alice', [{ skuId: E3 }]);
    setLive(t, 'Bob', [{ skuId: E5 }, { skuId: VISIO }]);
    microsoft.graphCalls.length = 0;
    await drain();

    const finished = await detail(t, approved.id);
    expect(lineOf(finished, 'Alice').runStatus).toBe('DONE');
    expect(lineOf(finished, 'Bob')).toMatchObject({
      runStatus: 'FAILED',
      runError: 'UNEXPECTED_STATE',
    });
    expect(microsoft.graphCalls.filter((c) => c.startsWith('POST'))).toEqual([]);

    // Closing frees the failed user; a closed request can't be retried.
    const closed = await step(t.itAdmin, t, approved.id, 'close');
    expect(closed.closedAt).not.toBeNull();
    await step(t.itAdmin, t, approved.id, 'retry', 409);
    await createAs(t.owner, t, manual(t, [{ user: 'Bob', change: 'REMOVE', removeSkuIds: [E5] }]));
  });

  it('refuses to start an expired approval, or once write access is gone', async () => {
    const t = await tenant([
      { id: fixtures.id(), name: 'Alice', synced: [{ skuId: E5 }] },
      { id: fixtures.id(), name: 'Bob', synced: [{ skuId: E5 }] },
    ]);
    const expired = await approvedRequest(t, [
      { user: 'Alice', change: 'REMOVE', removeSkuIds: [E5] },
    ]);
    await fixtures.admin.query(
      `UPDATE license_change_requests
       SET approved_at = now() - interval '15 days', approval_expires_at = now() - interval '1 day'
       WHERE id = $1`,
      [expired.id],
    );
    expect((await step(t.itAdmin, t, expired.id, 'run', 409)).error.code).toBe('APPROVAL_EXPIRED');

    const live = await approvedRequest(t, [{ user: 'Bob', change: 'REMOVE', removeSkuIds: [E5] }]);
    microsoft.actionsConsent.set(t.tenantId, []);
    expect((await step(t.itAdmin, t, live.id, 'run', 409)).error.code).toBe(
      'WRITE_ACCESS_NOT_ALLOWED',
    );
    const { rows } = await fixtures.admin.query(
      'SELECT write_access FROM provider_connections WHERE id = $1',
      [t.connectionId],
    );
    expect(rows[0]).toEqual({ write_access: 'REMOVED' });
    expect((await detail(t, live.id)).status).toBe('APPROVED');
  });
});

describe('The worker’s safeguards (ADR-027)', () => {
  it('records that it’s writing before calling, so a crash mid-call is known', async () => {
    const t = await tenant([{ id: fixtures.id(), name: 'Alice', synced: [{ skuId: E5 }] }]);
    const approved = await approvedRequest(t, [
      { user: 'Alice', change: 'REMOVE', removeSkuIds: [E5] },
    ]);
    await step(t.itAdmin, t, approved.id, 'run');
    const seen: string[] = [];
    microsoft.onAssign = async () => {
      const { rows } = await fixtures.admin.query<{ run_step: string }>(
        'SELECT run_step FROM license_change_lines WHERE request_id = $1',
        [approved.id],
      );
      seen.push(...rows.map((r) => r.run_step));
    };
    try {
      await drain();
    } finally {
      microsoft.onAssign = null;
    }
    expect(seen).toEqual(['WRITING']);
    expect((await detail(t, approved.id)).status).toBe('COMPLETED');
  });

  it('waits and tries again when Microsoft keeps throttling, rather than failing', async () => {
    const t = await tenant([{ id: fixtures.id(), name: 'Alice', synced: [{ skuId: E5 }] }]);
    const approved = await approvedRequest(t, [
      { user: 'Alice', change: 'REMOVE', removeSkuIds: [E5] },
    ]);
    await step(t.itAdmin, t, approved.id, 'run');
    // More 429s than one call's own retries: the line goes back in the queue, unapplied.
    microsoft.assignBehaviors.push('throttle', 'throttle', 'throttle', 'throttle');
    const outcomes = await drain();
    expect(outcomes).toEqual(['retry', 'done']);
    expect((await detail(t, approved.id)).status).toBe('COMPLETED');
  });

  it('changes one user at a time per tenant, and a worker that lost its claim saves nothing', async () => {
    const t = await tenant([
      { id: fixtures.id(), name: 'Alice', synced: [{ skuId: E5 }] },
      { id: fixtures.id(), name: 'Bob', synced: [{ skuId: E5 }] },
    ]);
    const approved = await approvedRequest(t, [
      { user: 'Alice', change: 'REMOVE', removeSkuIds: [E5] },
      { user: 'Bob', change: 'REMOVE', removeSkuIds: [E5] },
    ]);
    await step(t.itAdmin, t, approved.id, 'run');
    const engine = runEngine();
    const claimed = await engine.claim();
    expect(claimed).toHaveLength(1);
    // While Alice is being changed, nobody can take Bob.
    expect(await engine.claim()).toEqual([]);

    // Its lease passes to another worker while its write is in flight: it saves nothing afterwards.
    const [line] = claimed;
    if (!line) throw new Error('Nothing claimed');
    microsoft.onAssign = async () => {
      await fixtures.admin.query(
        'UPDATE license_change_lines SET claim_token = gen_random_uuid() WHERE id = $1',
        [line.id],
      );
    };
    try {
      expect(await engine.process(line)).toBe('stale');
    } finally {
      microsoft.onAssign = null;
    }
    const { rows } = await fixtures.admin.query(
      'SELECT run_status, run_step FROM license_change_lines WHERE id = $1',
      [line.id],
    );
    // Still the other worker's, mid-write: it reads Microsoft back before deciding anything.
    expect(rows[0]).toEqual({ run_status: 'RUNNING', run_step: 'WRITING' });
  });

  it('retries only while the approval lasts', async () => {
    const t = await tenant([{ id: fixtures.id(), name: 'Erin', synced: [] }]);
    const approved = await approvedRequest(t, [{ user: 'Erin', change: 'ASSIGN', addSkuId: E3 }]);
    const skus = microsoft.tenants.get(t.tenantId)?.skus as {
      skuId: string;
      consumedUnits: number;
    }[];
    const e3 = skus.find((s) => s.skuId === E3);
    if (e3) e3.consumedUnits = 10;
    await step(t.itAdmin, t, approved.id, 'run');
    await drain();
    expect((await detail(t, approved.id)).status).toBe('FAILED');
    await fixtures.admin.query(
      `UPDATE license_change_requests
       SET approved_at = now() - interval '15 days', approval_expires_at = now() - interval '1 day'
       WHERE id = $1`,
      [approved.id],
    );
    expect((await step(t.itAdmin, t, approved.id, 'retry', 409)).error.code).toBe(
      'APPROVAL_EXPIRED',
    );
  });

  it('lets the worker role change only a line’s claim, nothing else', async () => {
    await expect(
      workers.query("UPDATE license_change_lines SET run_error = 'X' WHERE false"),
    ).rejects.toThrow(/permission denied/);
    await expect(
      workers.query("UPDATE license_change_requests SET status = 'COMPLETED' WHERE false"),
    ).rejects.toThrow(/permission denied/);
    await expect(workers.query('SELECT reason FROM license_change_requests')).rejects.toThrow(
      /permission denied/,
    );
  });
});
