import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { createApp, loadConfig } from '@unyzo/api';
import { grantPlatformRole } from '@unyzo/database';
import {
  InventorySyncEngine,
  purgeInactiveInventory,
  queueSync,
  USERS_FIRST_PAGE,
} from '@unyzo/inventory';
import { GraphClient } from '@unyzo/microsoft-graph';
import { DOWNGRADE_PAIRS } from '@unyzo/optimization';
import { withSystemTenantTransaction } from '@unyzo/tenancy';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SessionsService } from '../../apps/api/src/modules/sessions.service.js';
import { testEnv } from '../support/env.js';
import {
  FakeMicrosoft,
  INVENTORY_CLIENT_ID,
  INVENTORY_CLIENT_SECRET,
  sku,
  subscription,
  user,
} from '../support/fake-microsoft.js';
import { appPool, Fixtures, uuidSequence } from '../support/fixtures.js';

const fixtures = new Fixtures(uuidSequence('a3000000'));
const E3 = '6fd2c87f-b296-42f0-b197-1e91e994b900';
const VISIO = 'c5928f49-12ba-48f7-ada3-0d743a3601d5';

let app: NestExpressApplication;
let microsoft: FakeMicrosoft;
let app_pool: pg.Pool;
let worker: pg.Pool;
let tenantCounter = 0;

interface Setup {
  organizationId: string;
  tenantId: string;
  connectionId: string;
  token: string;
}

const api = () => request(app.getHttpServer());
const headers = (setup: Setup) => ({
  authorization: `Bearer ${setup.token}`,
  'x-organization-id': setup.organizationId,
});

function engine(options: Partial<ConstructorParameters<typeof InventorySyncEngine>[0]> = {}) {
  return new InventorySyncEngine({
    workerPool: worker,
    appPool: app_pool,
    graph: new GraphClient(
      microsoft.fetch,
      { clientId: INVENTORY_CLIENT_ID, clientSecret: INVENTORY_CLIENT_SECRET },
      { sleep: async () => undefined },
    ),
    ...options,
  });
}

/** An organization with an owner signed in from its tenant, and a connection made through the API. */
async function connected(
  role: 'business_owner' | 'business_auditor' = 'business_owner',
): Promise<Setup> {
  tenantCounter += 1;
  const tenantId = `dddddddd-dddd-4ddd-8ddd-${tenantCounter.toString(16).padStart(12, '0')}`;
  const organizationId = await fixtures.organization('BUSINESS', `Sync org ${tenantCounter}`);
  await fixtures.admin.query(
    `INSERT INTO feature_flag_overrides (id, flag_key, target_type, target_value, enabled)
     VALUES ($1, 'microsoft_connect', 'ORGANIZATION', $2, true)`,
    [fixtures.id(), organizationId],
  );
  const user = await fixtures.user('Sync owner');
  await fixtures.member(
    organizationId,
    user.id,
    role === 'business_owner' ? role : 'business_owner',
  );
  const identity = {
    issuer: `https://login.microsoftonline.com/${tenantId}/v2.0`,
    subject: fixtures.id(),
  };
  await fixtures.admin.query(
    'INSERT INTO external_identities (issuer, subject, user_id) VALUES ($1, $2, $3)',
    [identity.issuer, identity.subject, user.id],
  );
  const { token } = await app.get(SessionsService).create(user.id, identity);
  microsoft.consent(tenantId);

  const started = await api()
    .post('/v1/connections/microsoft/consent-session')
    .set({ authorization: `Bearer ${token}`, 'x-organization-id': organizationId })
    .expect(200);
  const state = new URL(started.body.consentUrl).searchParams.get('state');
  const done = await api()
    .post('/v1/connections/microsoft/callback')
    .set({ authorization: `Bearer ${token}`, 'x-organization-id': organizationId })
    .send({ tenantId, state, flowSecret: started.body.flowSecret })
    .expect(200);
  return { organizationId, tenantId, connectionId: done.body.id, token };
}

async function runs(connectionId: string) {
  const { rows } = await fixtures.admin.query<{
    id: string;
    status: string;
    trigger: string;
    attempts: number;
    error_code: string | null;
    future: boolean;
  }>(
    `SELECT id, status, trigger, attempts, error_code, available_at > now() AS future
     FROM sync_runs WHERE connection_id = $1 ORDER BY created_at`,
    [connectionId],
  );
  return rows;
}

async function connectionRow(connectionId: string) {
  const { rows } = await fixtures.admin.query<{
    status: string;
    last_sync_error: string | null;
    current_sync_run_id: string | null;
    last_synced_at: Date | null;
  }>(
    `SELECT status, last_sync_error, current_sync_run_id, last_synced_at
     FROM provider_connections WHERE id = $1`,
    [connectionId],
  );
  return rows[0];
}

const licenses = (setup: Setup) =>
  api().get(`/v1/connections/${setup.connectionId}/licenses`).set(headers(setup)).expect(200);

/** Each test sees only its own runs, so stray runs from other tests can't be claimed. */
async function isolateRuns(setup: Setup) {
  await fixtures.admin.query(
    `UPDATE sync_runs SET status = 'CANCELLED', finished_at = now()
     WHERE status IN ('QUEUED', 'RUNNING') AND connection_id <> $1`,
    [setup.connectionId],
  );
}

const makeDue = (connectionId: string) =>
  fixtures.admin.query(
    `UPDATE sync_runs SET available_at = now() - interval '1 second',
       locked_until = CASE WHEN status = 'RUNNING' THEN now() - interval '1 second' END
     WHERE connection_id = $1 AND status IN ('QUEUED', 'RUNNING')`,
    [connectionId],
  );

beforeAll(async () => {
  microsoft = new FakeMicrosoft();
  app = await createApp(
    loadConfig({
      NODE_ENV: 'test',
      DATABASE_URL: testEnv.appUrl,
      AUTH_PROVIDER: 'entra',
      ENTRA_CLIENT_ID: '11111111-1111-4111-8111-111111111111',
      ENTRA_CLIENT_SECRET: 'fake',
      MICROSOFT_INVENTORY_CLIENT_ID: INVENTORY_CLIENT_ID,
      MICROSOFT_INVENTORY_CLIENT_SECRET: INVENTORY_CLIENT_SECRET,
    }),
    false,
    { entraFetch: microsoft.fetch, graphOptions: { sleep: async () => undefined } },
  );
  await app.init();
  app_pool = appPool();
  worker = new pg.Pool({ connectionString: testEnv.workerUrl, max: 4 });
});

beforeEach(() => {
  microsoft.queued.length = 0;
  microsoft.tokenEndpointDown = false;
  microsoft.intercept = null;
  microsoft.rewriteNextLink = null;
  microsoft.usersPageSize = 999;
  microsoft.reportLocation = null;
  microsoft.reportDownloadStatus = 200;
  microsoft.downloads.length = 0;
  microsoft.reportRefreshDate = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
});

afterAll(async () => {
  await app.close();
  await Promise.all([app_pool.end(), worker.end()]);
  await fixtures.close();
});

describe('the first sync', () => {
  it('is queued when the tenant is connected, and fills the license inventory', async () => {
    const setup = await connected();
    await isolateRuns(setup);
    expect((await runs(setup.connectionId)).map((r) => [r.trigger, r.status])).toEqual([
      ['CONNECTED', 'QUEUED'],
    ]);

    const before = await licenses(setup);
    expect(before.body).toMatchObject({ syncedAt: null, data: [] });

    microsoft.setSkus(setup.tenantId, [
      sku(E3, 'SPE_E3', { enabled: 50, consumed: 42, warning: 5 }),
      sku(VISIO, 'VISIOCLIENT', { enabled: 3, consumed: 5 }),
    ]);
    expect((await engine().runOnce()).outcomes).toEqual(['complete']);

    const after = await licenses(setup);
    expect(after.body.syncedAt).not.toBeNull();
    expect(after.body.lastSyncError).toBeNull();
    expect(after.body.data).toEqual([
      {
        skuId: E3,
        skuPartNumber: 'SPE_E3',
        appliesTo: 'User',
        capabilityStatus: 'Enabled',
        enabled: 50,
        warning: 5,
        suspended: 0,
        lockedOut: 0,
        assigned: 42,
        available: 8,
      },
      {
        skuId: VISIO,
        skuPartNumber: 'VISIOCLIENT',
        appliesTo: 'User',
        capabilityStatus: 'Enabled',
        enabled: 3,
        warning: 0,
        suspended: 0,
        lockedOut: 0,
        assigned: 5,
        available: -2,
      },
    ]);
    const status = await api()
      .get(`/v1/connections/${setup.connectionId}/status`)
      .set(headers(setup))
      .expect(200);
    expect(status.body.activeRun).toBeNull();
    expect(status.body.lastFinishedRun).toMatchObject({ status: 'COMPLETE', skuCount: 2 });
  });
});

describe('Sync now', () => {
  it('returns the pending sync rather than starting a second one', async () => {
    const setup = await connected();
    const first = await api()
      .post(`/v1/connections/${setup.connectionId}/sync-runs`)
      .set(headers(setup))
      .expect(200);
    const second = await api()
      .post(`/v1/connections/${setup.connectionId}/sync-runs`)
      .set(headers(setup))
      .expect(200);
    expect(second.body.id).toBe(first.body.id);
    expect((await runs(setup.connectionId)).filter((r) => r.status === 'QUEUED')).toHaveLength(1);
  });

  it('requires connection.authorize, and the connection to be in this organization', async () => {
    const setup = await connected();
    const other = await connected();
    const auditor = await fixtures.user('Sync auditor');
    await fixtures.member(setup.organizationId, auditor.id, 'business_auditor');
    const { token } = await app.get(SessionsService).create(auditor.id, {
      issuer: 'urn:unyzo:dev',
      subject: auditor.subject,
    });
    await api()
      .post(`/v1/connections/${setup.connectionId}/sync-runs`)
      .set({ authorization: `Bearer ${token}`, 'x-organization-id': setup.organizationId })
      .expect(403);
    // Another organization's connection ID is simply not found.
    await api()
      .post(`/v1/connections/${other.connectionId}/sync-runs`)
      .set(headers(setup))
      .expect(404);
    await api()
      .get(`/v1/connections/${other.connectionId}/licenses`)
      .set(headers(setup))
      .expect(404);
  });

  it('is refused for a disconnected connection', async () => {
    const setup = await connected();
    await fixtures.admin.query(
      `UPDATE provider_connections SET status = 'DISCONNECTED' WHERE id = $1`,
      [setup.connectionId],
    );
    const response = await api()
      .post(`/v1/connections/${setup.connectionId}/sync-runs`)
      .set(headers(setup))
      .expect(409);
    expect(response.body.error.code).toBe('CONNECTION_INACTIVE');
  });
});

describe('snapshots', () => {
  it('replaces the inventory only when a sync completes', async () => {
    const setup = await connected();
    await isolateRuns(setup);
    microsoft.setSkus(setup.tenantId, [sku(E3, 'SPE_E3', { enabled: 10, consumed: 4 })]);
    await engine().runOnce();
    const first = await licenses(setup);

    // A failing sync leaves the last complete inventory and its timestamp in place.
    microsoft.setSkus(setup.tenantId, [{ broken: true }]);
    await api()
      .post(`/v1/connections/${setup.connectionId}/sync-runs`)
      .set(headers(setup))
      .expect(200);
    expect((await engine().runOnce()).outcomes).toEqual(['failed']);
    const afterFailure = await licenses(setup);
    expect(afterFailure.body.data).toEqual(first.body.data);
    expect(afterFailure.body.syncedAt).toBe(first.body.syncedAt);
    expect(afterFailure.body.lastSyncError).toBe('INVALID_RESPONSE');

    // The next good sync replaces it and clears the error.
    microsoft.setSkus(setup.tenantId, [sku(E3, 'SPE_E3', { enabled: 20, consumed: 4 })]);
    await api()
      .post(`/v1/connections/${setup.connectionId}/sync-runs`)
      .set(headers(setup))
      .expect(200);
    await engine().runOnce();
    const replaced = await licenses(setup);
    expect(replaced.body.data[0].enabled).toBe(20);
    expect(replaced.body.lastSyncError).toBeNull();
  });

  it('never shows an organization another organization’s licenses', async () => {
    const a = await connected();
    const b = await connected();
    await fixtures.admin.query(
      `UPDATE sync_runs SET status = 'CANCELLED' WHERE status = 'QUEUED' AND connection_id <> ALL($1)`,
      [[a.connectionId, b.connectionId]],
    );
    microsoft.setSkus(a.tenantId, [sku(E3, 'A_ONLY', { enabled: 1 })]);
    microsoft.setSkus(b.tenantId, [sku(VISIO, 'B_ONLY', { enabled: 1 })]);
    await engine({ batchSize: 10 }).runOnce();
    expect(
      (await licenses(a)).body.data.map((l: { skuPartNumber: string }) => l.skuPartNumber),
    ).toEqual(['A_ONLY']);
    expect(
      (await licenses(b)).body.data.map((l: { skuPartNumber: string }) => l.skuPartNumber),
    ).toEqual(['B_ONLY']);
  });
});

describe('failures', () => {
  it('AT-019: marks the connection revoked when consent is removed, and stops syncing', async () => {
    const setup = await connected();
    await isolateRuns(setup);
    microsoft.revoke(setup.tenantId);
    expect((await engine().runOnce()).outcomes).toEqual(['failed']);
    expect(await connectionRow(setup.connectionId)).toMatchObject({
      status: 'REVOKED',
      last_sync_error: 'NOT_CONSENTED',
    });
    expect((await fixtures.auditEvents(setup.organizationId)).at(-1)).toMatchObject({
      action: 'connection.status_changed',
      actor_user_id: null,
      metadata: { from: 'ACTIVE', to: 'REVOKED' },
    });
    await api()
      .post(`/v1/connections/${setup.connectionId}/sync-runs`)
      .set(headers(setup))
      .expect(409);
  });

  it('AT-004: cancels a queued sync once the connection is no longer live', async () => {
    const setup = await connected();
    await isolateRuns(setup);
    await fixtures.admin.query(
      `UPDATE provider_connections SET status = 'DISCONNECTED' WHERE id = $1`,
      [setup.connectionId],
    );
    const graphCalls = microsoft.graphRequests.length;
    expect((await engine().runOnce()).outcomes).toEqual(['cancelled']);
    expect(microsoft.graphRequests.length).toBe(graphCalls);
    expect((await runs(setup.connectionId)).at(-1)).toMatchObject({
      status: 'CANCELLED',
      error_code: 'CONNECTION_INACTIVE',
    });
  });

  it('never brings a connection back if it was disconnected during the sync', async () => {
    const setup = await connected();
    await isolateRuns(setup);
    const sync = engine();
    const [run] = await sync.claim();
    if (!run) throw new Error('expected a run');
    // The customer disconnects while Microsoft is being called, after the sync's first check.
    microsoft.queued.push(async () => {
      await fixtures.admin.query(
        `UPDATE provider_connections SET status = 'DISCONNECTED' WHERE id = $1`,
        [setup.connectionId],
      );
      return Response.json({ value: [sku(E3, 'SPE_E3', { enabled: 1 })] });
    });
    expect(await sync.process(run)).toBe('cancelled');
    expect(await connectionRow(setup.connectionId)).toMatchObject({
      status: 'DISCONNECTED',
      current_sync_run_id: null,
    });
    const { rows } = await fixtures.admin.query(
      'SELECT 1 FROM tenant_skus WHERE sync_run_id = $1',
      [run.id],
    );
    expect(rows).toEqual([]);
  });

  it('marks the connection degraded when a permission is removed, and recovers', async () => {
    const setup = await connected();
    await isolateRuns(setup);
    microsoft.consent(setup.tenantId, ['User.Read.All']);
    await engine().runOnce();
    expect((await connectionRow(setup.connectionId))?.status).toBe('DEGRADED');

    microsoft.consent(setup.tenantId);
    await api()
      .post(`/v1/connections/${setup.connectionId}/sync-runs`)
      .set(headers(setup))
      .expect(200);
    await engine().runOnce();
    expect(await connectionRow(setup.connectionId)).toMatchObject({
      status: 'ACTIVE',
      last_sync_error: null,
    });
  });

  it('AT-008: retries an outage later with backoff, then gives up after the limit', async () => {
    const setup = await connected();
    await isolateRuns(setup);
    const sync = engine({ maxAttempts: 2, retryBaseMs: 60_000 });
    for (let i = 0; i < 4; i += 1) microsoft.queued.push(() => new Response('', { status: 503 }));
    expect((await sync.runOnce()).outcomes).toEqual(['retry']);
    expect((await runs(setup.connectionId)).at(-1)).toMatchObject({
      status: 'QUEUED',
      attempts: 1,
      error_code: 'UNAVAILABLE',
      future: true,
    });
    expect((await connectionRow(setup.connectionId))?.last_sync_error).toBe('UNAVAILABLE');
    // Not due yet, so nothing is claimed.
    expect((await sync.runOnce()).claimed).toBe(0);

    await makeDue(setup.connectionId);
    for (let i = 0; i < 4; i += 1) microsoft.queued.push(() => new Response('', { status: 429 }));
    expect((await sync.runOnce()).outcomes).toEqual(['failed']);
    expect((await runs(setup.connectionId)).at(-1)).toMatchObject({
      status: 'FAILED',
      attempts: 2,
      error_code: 'THROTTLED',
    });
    // The connection itself is still live: only the sync failed.
    expect((await connectionRow(setup.connectionId))?.status).toBe('ACTIVE');
  });
});

describe('crashes and concurrency', () => {
  it('AT-020: resumes a sync after its worker crashed, and a stale worker cannot overwrite it', async () => {
    const setup = await connected();
    await isolateRuns(setup);
    microsoft.setSkus(setup.tenantId, [sku(E3, 'SPE_E3', { enabled: 7 })]);
    const crashed = engine();
    const [stale] = await crashed.claim();
    if (!stale) throw new Error('expected a run');
    expect((await engine().runOnce()).claimed).toBe(0);

    await makeDue(setup.connectionId);
    expect((await engine().runOnce()).outcomes).toEqual(['complete']);
    expect(await crashed.process(stale)).toBe('stale');
    const { rows } = await fixtures.admin.query(
      'SELECT 1 FROM tenant_skus WHERE connection_id = $1',
      [setup.connectionId],
    );
    expect(rows).toHaveLength(1);
  });

  it('allows only one queued or running sync per connection, enforced by the database', async () => {
    const setup = await connected();
    await expect(
      fixtures.admin.query(
        `INSERT INTO sync_runs (id, organization_id, connection_id, trigger)
         VALUES ($1, $2, $3, 'MANUAL')`,
        [randomUUID(), setup.organizationId, setup.connectionId],
      ),
    ).rejects.toMatchObject({ code: '23505' });
    const queued = await withSystemTenantTransaction(
      app_pool,
      setup.organizationId,
      (_db, client) =>
        queueSync(client, {
          organizationId: setup.organizationId,
          connectionId: setup.connectionId,
          trigger: 'MANUAL',
          userId: null,
        }),
    );
    expect(queued).toBe((await runs(setup.connectionId))[0]?.id);
  });
});

describe('the schedule (plan D6)', () => {
  it('queues only live connections that are due and have no recent run', async () => {
    const due = await connected();
    const recent = await connected();
    const revoked = await connected();
    // Finish every pending run, then age them so only the clock decides.
    await fixtures.admin.query(
      `UPDATE sync_runs SET status = 'COMPLETE', finished_at = now(), created_at = now() - interval '2 days'
       WHERE status IN ('QUEUED', 'RUNNING')`,
    );
    await fixtures.admin.query(
      `UPDATE provider_connections SET last_synced_at = now() - interval '25 hours' WHERE id = ANY($1)`,
      [[due.connectionId, revoked.connectionId]],
    );
    await fixtures.admin.query(
      `UPDATE provider_connections SET last_synced_at = now() - interval '1 hour' WHERE id = $1`,
      [recent.connectionId],
    );
    await fixtures.admin.query(`UPDATE provider_connections SET status = 'REVOKED' WHERE id = $1`, [
      revoked.connectionId,
    ]);

    await engine().scheduleDue();
    const scheduled = async (connectionId: string) =>
      (await runs(connectionId)).filter((r) => r.trigger === 'SCHEDULED').length;
    expect(await scheduled(due.connectionId)).toBe(1);
    expect(await scheduled(recent.connectionId)).toBe(0);
    expect(await scheduled(revoked.connectionId)).toBe(0);

    // Running the scheduler again doesn't queue a second run.
    await engine().scheduleDue();
    expect(await scheduled(due.connectionId)).toBe(1);
  });

  it('waits an hour after a failed sync before scheduling another, so failures don’t loop', async () => {
    const failing = await connected();
    await fixtures.admin.query(
      `UPDATE sync_runs SET status = 'FAILED', finished_at = now(), error_code = 'UNAVAILABLE'
       WHERE connection_id = $1 AND status IN ('QUEUED', 'RUNNING')`,
      [failing.connectionId],
    );
    await fixtures.admin.query(
      `UPDATE provider_connections SET last_synced_at = now() - interval '25 hours' WHERE id = $1`,
      [failing.connectionId],
    );
    const scheduled = async () =>
      (await runs(failing.connectionId)).filter((r) => r.trigger === 'SCHEDULED').length;

    await engine().scheduleDue();
    expect(await scheduled()).toBe(0);

    await fixtures.admin.query(
      `UPDATE sync_runs SET created_at = now() - interval '2 hours' WHERE connection_id = $1`,
      [failing.connectionId],
    );
    await engine().scheduleDue();
    expect(await scheduled()).toBe(1);
  });

  it('purges old runs and their snapshots, but never the current one', async () => {
    const setup = await connected();
    await isolateRuns(setup);
    microsoft.setSkus(setup.tenantId, [sku(E3, 'SPE_E3', { enabled: 1 })]);
    await engine().runOnce();
    await api()
      .post(`/v1/connections/${setup.connectionId}/sync-runs`)
      .set(headers(setup))
      .expect(200);
    await engine().runOnce();
    await fixtures.admin.query(
      `UPDATE sync_runs SET finished_at = now() - interval '40 days' WHERE connection_id = $1`,
      [setup.connectionId],
    );
    await engine().purge();
    const remaining = await runs(setup.connectionId);
    const current = await connectionRow(setup.connectionId);
    expect(remaining.map((r) => r.id)).toEqual([current?.current_sync_run_id]);
    expect((await licenses(setup)).body.data).toHaveLength(1);
  });
});

describe('database protection', () => {
  it('keeps license data away from the worker role and from requests with no tenant', async () => {
    const { rows } = await fixtures.admin.query<{ allowed: boolean }>(
      `SELECT has_table_privilege('unyzo_worker', 'tenant_skus', 'SELECT') AS allowed`,
    );
    expect(rows[0]?.allowed).toBe(false);
    expect((await app_pool.query('SELECT 1 FROM tenant_skus')).rows).toEqual([]);
    expect((await app_pool.query('SELECT 1 FROM sync_runs')).rows).toEqual([]);
  });

  it('refuses a snapshot row that points at another organization’s run', async () => {
    const a = await connected();
    const b = await connected();
    const [bRun] = await runs(b.connectionId);
    await expect(
      fixtures.admin.query(
        `INSERT INTO tenant_skus (id, organization_id, connection_id, sync_run_id, sku_id,
           sku_part_number, applies_to, capability_status, enabled_units, warning_units,
           suspended_units, locked_out_units, consumed_units)
         VALUES ($1, $2, $3, $4, $5, 'X', 'User', 'Enabled', 1, 0, 0, 0, 0)`,
        [randomUUID(), a.organizationId, a.connectionId, bRun?.id, E3],
      ),
    ).rejects.toMatchObject({ code: '23503' });
  });
});

// Slice 3 (ADR-011): users and their license assignments.

const GROUP = '0f0f0f0f-1111-4222-8333-444444444444';
const oid = (n: number) => `eeeeeeee-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;

const users = (setup: Setup, query = '') =>
  api().get(`/v1/connections/${setup.connectionId}/users${query}`).set(headers(setup));

async function runRow(runId: string) {
  const { rows } = await fixtures.admin.query<{
    status: string;
    stage: string;
    pages_fetched: number;
    user_count: number | null;
    assignment_count: number | null;
    error_code: string | null;
  }>(
    `SELECT status, stage, pages_fetched, user_count, assignment_count, error_code
     FROM sync_runs WHERE id = $1`,
    [runId],
  );
  return rows[0];
}

async function storedCounts(runId: string) {
  const { rows } = await fixtures.admin.query<{ users: number; assignments: number }>(
    `SELECT (SELECT count(*)::int FROM provider_users WHERE sync_run_id = $1) AS users,
            (SELECT count(*)::int FROM license_assignments WHERE sync_run_id = $1) AS assignments`,
    [runId],
  );
  return rows[0];
}

/** Users named "User 00001" and so on, each holding E3 directly. */
const generated = (count: number) =>
  Array.from({ length: count }, (_, i) =>
    user(oid(i + 1), `User ${String(i + 1).padStart(5, '0')}`, [{ skuId: E3 }]),
  );

const usersRequests = () => microsoft.graphRequests.filter((path) => path.startsWith('/users'));

/** Holds a request until released, and says when one has arrived. */
function gate() {
  let arrive: () => void = () => undefined;
  let release: () => void = () => undefined;
  const reached = new Promise<void>((resolve) => {
    arrive = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    reached,
    release: () => release(),
    hold: () => {
      arrive();
      return released;
    },
  };
}

describe('users and assignments', () => {
  it('AT-009: stores each license as direct or inherited from a group, with its state', async () => {
    const setup = await connected();
    await isolateRuns(setup);
    microsoft.setSkus(setup.tenantId, [
      sku(E3, 'SPE_E3', { enabled: 10, consumed: 3 }),
      sku(VISIO, 'VISIOCLIENT', { enabled: 2, consumed: 1 }),
    ]);
    const onlyAssignedLicenses = {
      ...user(oid(4), 'Dee Park'),
      assignedLicenses: [{ skuId: E3.toUpperCase(), disabledPlans: [oid(99)] }],
      licenseAssignmentStates: null,
    };
    microsoft.setUsers(setup.tenantId, [
      user(oid(2), 'Bob Lee', [{ skuId: E3 }, { skuId: E3, group: GROUP }]),
      onlyAssignedLicenses,
      user(oid(3), 'Cy Moss', [], false),
      user(oid(1), 'Ann Diaz', [
        { skuId: E3 },
        { skuId: VISIO, group: GROUP, state: 'ActiveWithError', error: 'CountViolation' },
      ]),
    ]);
    expect((await engine().runOnce()).outcomes).toEqual(['complete']);

    const status = await api()
      .get(`/v1/connections/${setup.connectionId}/status`)
      .set(headers(setup))
      .expect(200);
    expect(status.body.lastFinishedRun).toMatchObject({
      status: 'COMPLETE',
      skuCount: 2,
      userCount: 4,
      assignmentCount: 5,
    });

    const listed = await users(setup).expect(200);
    expect(listed.body.nextCursor).toBeNull();
    expect(listed.body.data).toEqual([
      {
        objectId: oid(1),
        userPrincipalName: 'ann.diaz@contoso.example',
        displayName: 'Ann Diaz',
        accountEnabled: true,
        activity: null,
        licenses: [
          {
            skuId: E3,
            skuPartNumber: 'SPE_E3',
            source: 'DIRECT',
            groupId: null,
            state: 'Active',
            errorCode: null,
            disabledPlanCount: 0,
          },
          {
            skuId: VISIO,
            skuPartNumber: 'VISIOCLIENT',
            source: 'GROUP',
            groupId: GROUP,
            state: 'ActiveWithError',
            errorCode: 'CountViolation',
            disabledPlanCount: 0,
          },
        ],
      },
      {
        objectId: oid(2),
        userPrincipalName: 'bob.lee@contoso.example',
        displayName: 'Bob Lee',
        accountEnabled: true,
        activity: null,
        // The same license held directly and from a group is two assignments.
        licenses: [
          expect.objectContaining({ skuId: E3, source: 'DIRECT', groupId: null }),
          expect.objectContaining({ skuId: E3, source: 'GROUP', groupId: GROUP }),
        ],
      },
      {
        objectId: oid(3),
        userPrincipalName: 'cy.moss@contoso.example',
        displayName: 'Cy Moss',
        accountEnabled: false,
        activity: null,
        licenses: [],
      },
      {
        objectId: oid(4),
        userPrincipalName: 'dee.park@contoso.example',
        displayName: 'Dee Park',
        accountEnabled: true,
        activity: null,
        // Listed only in assignedLicenses: recorded as direct, with no state.
        licenses: [
          {
            skuId: E3,
            skuPartNumber: 'SPE_E3',
            source: 'DIRECT',
            groupId: null,
            state: null,
            errorCode: null,
            disabledPlanCount: 1,
          },
        ],
      },
    ]);

    const visio = await users(setup, `?skuId=${VISIO}`).expect(200);
    expect(visio.body.data.map((u: { displayName: string }) => u.displayName)).toEqual([
      'Ann Diaz',
    ]);
  });

  it('pages through a 50,000-user tenant, following every nextLink to the end', async () => {
    const setup = await connected();
    await isolateRuns(setup);
    microsoft.setSkus(setup.tenantId, [sku(E3, 'SPE_E3', { enabled: 50_000, consumed: 50_000 })]);
    microsoft.setUsers(setup.tenantId, generated(50_000));
    microsoft.graphRequests = [];

    expect((await engine().runOnce()).outcomes).toEqual(['complete']);
    const [run] = await runs(setup.connectionId);
    if (!run) throw new Error('expected a run');
    expect(await runRow(run.id)).toMatchObject({
      status: 'COMPLETE',
      pages_fetched: 51,
      user_count: 50_000,
      assignment_count: 50_000,
    });
    const requests = usersRequests();
    expect(requests).toHaveLength(51);
    expect(requests[0]).toBe(USERS_FIRST_PAGE);
    expect(requests.slice(1).every((path) => path.includes('skiptoken'))).toBe(true);

    const first = await users(setup, '?limit=200').expect(200);
    const second = await users(setup, `?limit=200&cursor=${first.body.nextCursor}`).expect(200);
    const names = [...first.body.data, ...second.body.data].map(
      (u: { displayName: string }) => u.displayName,
    );
    expect(names).toEqual(
      Array.from({ length: 400 }, (_, i) => `User ${String(i + 1).padStart(5, '0')}`),
    );
  }, 120_000);

  it('AT-007: resumes from the last saved page after a crash, without duplicates', async () => {
    const setup = await connected();
    await isolateRuns(setup);
    microsoft.setSkus(setup.tenantId, [sku(E3, 'SPE_E3', { enabled: 35 })]);
    microsoft.setUsers(setup.tenantId, generated(35));
    microsoft.usersPageSize = 10;

    // The first worker stalls fetching the third page, as if it had crashed.
    let release: () => void = () => undefined;
    const stalled = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached: () => void = () => undefined;
    const atThirdPage = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const thirdPage = `skiptoken=${Buffer.from('20').toString('base64url')}`;
    let stalls = 1;
    microsoft.intercept = async (path) => {
      if (path.includes(thirdPage) && stalls > 0) {
        stalls -= 1;
        reached();
        await stalled;
      }
      return undefined;
    };
    const crashed = engine();
    const [stale] = await crashed.claim();
    if (!stale) throw new Error('expected a run');
    const crashedOutcome = crashed.process(stale);
    await atThirdPage;
    expect(await runRow(stale.id)).toMatchObject({ stage: 'USERS', pages_fetched: 2 });

    // Its lease runs out, and another worker carries on from the third page.
    await makeDue(setup.connectionId);
    microsoft.graphRequests = [];
    expect((await engine().runOnce()).outcomes).toEqual(['complete']);
    expect(microsoft.graphRequests.some((path) => path.startsWith('/subscribedSkus'))).toBe(false);
    expect(microsoft.graphRequests[0]).toContain(thirdPage);
    expect(usersRequests()).toHaveLength(2);

    // The first worker wakes up, and its page is refused.
    release();
    expect(await crashedOutcome).toBe('stale');
    expect(await storedCounts(stale.id)).toEqual({ users: 35, assignments: 35 });
    expect(await runRow(stale.id)).toMatchObject({
      status: 'COMPLETE',
      pages_fetched: 4,
      user_count: 35,
    });
  });

  it('refuses a stale worker’s page while another worker still holds the run', async () => {
    const setup = await connected();
    await isolateRuns(setup);
    microsoft.setUsers(setup.tenantId, generated(35));
    microsoft.usersPageSize = 10;

    // Each worker stalls on the third page until its gate is released.
    const thirdPage = `skiptoken=${Buffer.from('20').toString('base64url')}`;
    const firstGate = gate();
    const secondGate = gate();
    const pending = [firstGate, secondGate];
    microsoft.intercept = async (path) => {
      const next = path.includes(thirdPage) ? pending.shift() : undefined;
      if (next) await next.hold();
      return undefined;
    };

    const first = engine();
    const [staleRun] = await first.claim();
    if (!staleRun) throw new Error('expected a run');
    const firstOutcome = first.process(staleRun);
    await firstGate.reached;

    await makeDue(setup.connectionId);
    const second = engine();
    const [liveRun] = await second.claim();
    if (!liveRun) throw new Error('expected the run to be reclaimed');
    const secondOutcome = second.process(liveRun);
    await secondGate.reached;

    // Both workers now hold page three. The one whose lease ran out must be refused.
    firstGate.release();
    expect(await firstOutcome).toBe('stale');
    expect(await runRow(staleRun.id)).toMatchObject({ status: 'RUNNING', pages_fetched: 2 });

    secondGate.release();
    expect(await secondOutcome).toBe('complete');
    expect(await runRow(liveRun.id)).toMatchObject({
      status: 'COMPLETE',
      pages_fetched: 4,
      user_count: 35,
    });
  });

  it('retries a throttled page later from that page, showing the last complete data meanwhile', async () => {
    const setup = await connected();
    await isolateRuns(setup);
    microsoft.setSkus(setup.tenantId, [sku(E3, 'SPE_E3', { enabled: 9 })]);
    microsoft.setUsers(setup.tenantId, generated(5));
    microsoft.usersPageSize = 2;
    await engine().runOnce();
    expect((await users(setup)).body.data).toHaveLength(5);

    microsoft.setUsers(setup.tenantId, generated(7));
    await api()
      .post(`/v1/connections/${setup.connectionId}/sync-runs`)
      .set(headers(setup))
      .expect(200);
    const secondPage = `skiptoken=${Buffer.from('2').toString('base64url')}`;
    microsoft.intercept = (path) =>
      path.includes(secondPage)
        ? new Response('', { status: 429, headers: { 'retry-after': '1' } })
        : undefined;
    const sync = engine({ maxAttempts: 3 });
    expect((await sync.runOnce()).outcomes).toEqual(['retry']);
    // Still the first sync's five users, not a mix.
    expect((await users(setup)).body.data).toHaveLength(5);

    microsoft.intercept = null;
    microsoft.graphRequests = [];
    await makeDue(setup.connectionId);
    expect((await sync.runOnce()).outcomes).toEqual(['complete']);
    expect(microsoft.graphRequests.some((path) => path.startsWith('/subscribedSkus'))).toBe(false);
    expect(microsoft.graphRequests[0]).toContain(secondPage);
    expect((await users(setup)).body.data).toHaveLength(7);
  });

  it('refuses a nextLink that leaves Microsoft Graph, so the token is never sent there', async () => {
    const setup = await connected();
    await isolateRuns(setup);
    microsoft.setUsers(setup.tenantId, generated(3));
    microsoft.usersPageSize = 2;
    microsoft.rewriteNextLink = (link) =>
      link.replace('https://graph.microsoft.com/', 'https://graph.microsoft.com.evil.example/');
    microsoft.graphRequests = [];

    expect((await engine().runOnce()).outcomes).toEqual(['failed']);
    expect(usersRequests()).toHaveLength(1);
    const [run] = await runs(setup.connectionId);
    expect(run).toMatchObject({ status: 'FAILED', error_code: 'INVALID_RESPONSE' });
    expect(await connectionRow(setup.connectionId)).toMatchObject({
      status: 'ACTIVE',
      current_sync_run_id: null,
    });
    expect((await users(setup)).body.data).toEqual([]);
  });

  it('fails a run on a malformed user, and never counts its partial rows', async () => {
    const setup = await connected();
    await isolateRuns(setup);
    microsoft.setUsers(setup.tenantId, [
      ...generated(2),
      { ...user(oid(9), 'Bad Id'), id: 'not-a-guid' },
    ]);
    microsoft.usersPageSize = 2;
    expect((await engine().runOnce()).outcomes).toEqual(['failed']);
    const [run] = await runs(setup.connectionId);
    if (!run) throw new Error('expected a run');
    expect(await runRow(run.id)).toMatchObject({
      status: 'FAILED',
      error_code: 'INVALID_RESPONSE',
      user_count: null,
      assignment_count: null,
    });
    expect((await connectionRow(setup.connectionId))?.current_sync_run_id).toBeNull();
  });

  it('stops at the next page when the connection is disconnected mid-sync', async () => {
    const setup = await connected();
    await isolateRuns(setup);
    microsoft.setUsers(setup.tenantId, generated(5));
    microsoft.usersPageSize = 2;
    microsoft.intercept = async (path) => {
      if (path.includes('skiptoken')) {
        await fixtures.admin.query(
          `UPDATE provider_connections SET status = 'DISCONNECTED' WHERE id = $1`,
          [setup.connectionId],
        );
      }
      return undefined;
    };
    microsoft.graphRequests = [];
    expect((await engine().runOnce()).outcomes).toEqual(['cancelled']);
    expect(usersRequests()).toHaveLength(2);
    expect(await connectionRow(setup.connectionId)).toMatchObject({
      status: 'DISCONNECTED',
      current_sync_run_id: null,
    });
  });

  it('stores a user once when Graph lists them on two pages', async () => {
    const setup = await connected();
    await isolateRuns(setup);
    const [first, second, third] = generated(3);
    // The directory changed while paging, so the second page repeats a user from the first.
    microsoft.setUsers(setup.tenantId, [first, second, second, third]);
    microsoft.usersPageSize = 2;
    expect((await engine().runOnce()).outcomes).toEqual(['complete']);
    const [run] = await runs(setup.connectionId);
    if (!run) throw new Error('expected a run');
    expect(await storedCounts(run.id)).toEqual({ users: 3, assignments: 3 });
    expect(await runRow(run.id)).toMatchObject({ user_count: 3, assignment_count: 3 });
  });

  it('stops a run whose pages never end', async () => {
    const setup = await connected();
    await isolateRuns(setup);
    microsoft.setUsers(setup.tenantId, generated(10));
    microsoft.usersPageSize = 1;
    microsoft.graphRequests = [];
    expect((await engine({ maxPages: 3 }).runOnce()).outcomes).toEqual(['failed']);
    expect(usersRequests()).toHaveLength(3);
    expect((await runs(setup.connectionId)).at(-1)?.error_code).toBe('INVALID_RESPONSE');
  });
});

describe('the users list', () => {
  it('pages with a cursor, refuses a forged one, and stays within the organization', async () => {
    const setup = await connected();
    await isolateRuns(setup);
    microsoft.setUsers(setup.tenantId, generated(5));
    await engine().runOnce();

    const seen: string[] = [];
    let cursor: string | null = '';
    while (cursor !== null) {
      const page = await users(setup, `?limit=2${cursor ? `&cursor=${cursor}` : ''}`).expect(200);
      const body = page.body as { data: { objectId: string }[]; nextCursor: string | null };
      seen.push(...body.data.map((u) => u.objectId));
      cursor = body.nextCursor;
    }
    expect(seen).toEqual([1, 2, 3, 4, 5].map(oid));

    await users(setup, '?cursor=not-a-cursor').expect(400);
    await users(setup, '?skuId=nope').expect(400);
    // The cursor carries only an object ID, never a name.
    expect((await users(setup, '?limit=2').expect(200)).body.nextCursor).toBe(oid(2));
    // A user who isn't in the current snapshot, as after a newer sync replaced the list.
    const refreshed = await users(setup, `?cursor=${oid(99)}`).expect(400);
    expect(refreshed.body.error.message).toContain('Start again from the first page');
    const other = await connected();
    await api().get(`/v1/connections/${setup.connectionId}/users`).set(headers(other)).expect(404);
  });

  it('is empty before the first complete sync', async () => {
    const setup = await connected();
    const listed = await users(setup).expect(200);
    expect(listed.body).toMatchObject({ syncedAt: null, data: [], nextCursor: null });
  });
});

describe('users database protection', () => {
  it('keeps users and assignments away from the worker role and requests with no tenant', async () => {
    for (const table of ['provider_users', 'license_assignments']) {
      const { rows } = await fixtures.admin.query<{ allowed: boolean }>(
        `SELECT has_table_privilege('unyzo_worker', $1, 'SELECT') AS allowed`,
        [table],
      );
      expect(rows[0]?.allowed).toBe(false);
      expect((await app_pool.query(`SELECT 1 FROM ${table}`)).rows).toEqual([]);
    }
  });

  it('refuses an assignment that points at another organization’s user', async () => {
    const a = await connected();
    await isolateRuns(a);
    microsoft.setUsers(a.tenantId, generated(1));
    await engine().runOnce();
    const [aRun] = await runs(a.connectionId);
    const b = await connected();
    await expect(
      fixtures.admin.query(
        `INSERT INTO license_assignments (id, organization_id, connection_id, sync_run_id,
           user_object_id, sku_id)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [randomUUID(), b.organizationId, b.connectionId, aRun?.id, oid(1), VISIO],
      ),
    ).rejects.toMatchObject({ code: '23503' });
  });
});

// Slice 4 (ADR-012): disconnect, reconnect, deleting inactive data, the dashboard summary and filters.

const DAY_MS = 24 * 60 * 60_000;

const disconnect = (setup: Setup) =>
  api().post(`/v1/connections/${setup.connectionId}/disconnect`).set(headers(setup)).send({});

/** Runs the consent flow again for an organization's existing tenant. */
async function reconnect(setup: Setup) {
  const started = await api()
    .post('/v1/connections/microsoft/consent-session')
    .set(headers(setup))
    .expect(200);
  const state = new URL(started.body.consentUrl).searchParams.get('state');
  return api()
    .post('/v1/connections/microsoft/callback')
    .set(headers(setup))
    .send({ tenantId: setup.tenantId, state, flowSecret: started.body.flowSecret });
}

/** The AT-009 tenant: two products, one over-assigned, and four users of every kind. */
async function syncedSample(setup: Setup) {
  await isolateRuns(setup);
  microsoft.setSkus(setup.tenantId, [
    sku(E3, 'SPE_E3', { enabled: 10, consumed: 3 }),
    sku(VISIO, 'VISIOCLIENT', { enabled: 2, consumed: 3 }),
  ]);
  microsoft.setUsers(setup.tenantId, [
    user(oid(1), 'Ann Diaz', [
      { skuId: E3 },
      { skuId: VISIO, group: GROUP, state: 'Error', error: 'CountViolation' },
    ]),
    user(oid(2), 'Bob Lee', [{ skuId: E3 }, { skuId: E3, group: GROUP }]),
    user(oid(3), 'Cy Moss', [], false),
    user(oid(4), 'Dee Park', [{ skuId: E3 }], false),
  ]);
  expect((await engine().runOnce()).outcomes).toEqual(['complete']);
}

const names = (response: { body: { data: { displayName: string }[] } }) =>
  response.body.data.map((u) => u.displayName);

describe('disconnecting (UNY-020)', () => {
  it('stops syncing, keeps the data marked as disconnected, and is audited once', async () => {
    const setup = await connected();
    await syncedSample(setup);
    await api()
      .post(`/v1/connections/${setup.connectionId}/sync-runs`)
      .set(headers(setup))
      .expect(200);

    const response = await disconnect(setup).expect(200);
    expect(response.body.status).toBe('DISCONNECTED');
    const inactiveSince = new Date(response.body.inactiveSince).getTime();
    expect(Date.now() - inactiveSince).toBeLessThan(60_000);
    expect(new Date(response.body.dataDeletedAfter).getTime() - inactiveSince).toBe(30 * DAY_MS);

    // The queued sync is cancelled, and no new one can be requested.
    expect((await runs(setup.connectionId)).at(-1)).toMatchObject({
      status: 'CANCELLED',
      error_code: 'CONNECTION_INACTIVE',
    });
    await api()
      .post(`/v1/connections/${setup.connectionId}/sync-runs`)
      .set(headers(setup))
      .expect(409);
    // The last complete data is still there, and says the connection is disconnected.
    const listed = await licenses(setup);
    expect(listed.body).toMatchObject({ connectionStatus: 'DISCONNECTED' });
    expect(listed.body.data).toHaveLength(2);
    expect((await users(setup).expect(200)).body.data).toHaveLength(4);

    await disconnect(setup).expect(200);
    const events = (await fixtures.auditEvents(setup.organizationId)).filter(
      (event) => event.action === 'connection.disconnected',
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      outcome: 'ALLOWED',
      target_id: setup.connectionId,
      metadata: { previousStatus: 'ACTIVE', cancelledSyncs: 1, tenantId: setup.tenantId },
    });
  });

  it('requires connection.authorize, and the connection to be in this organization', async () => {
    const setup = await connected();
    const other = await connected();
    const auditor = await fixtures.user('Lifecycle auditor');
    await fixtures.member(setup.organizationId, auditor.id, 'business_auditor');
    const { token } = await app.get(SessionsService).create(auditor.id, {
      issuer: 'urn:unyzo:dev',
      subject: auditor.subject,
    });
    await api()
      .post(`/v1/connections/${setup.connectionId}/disconnect`)
      .set({ authorization: `Bearer ${token}`, 'x-organization-id': setup.organizationId })
      .send({})
      .expect(403);
    await api()
      .post(`/v1/connections/${setup.connectionId}/disconnect`)
      .set(headers(other))
      .send({})
      .expect(404);
    expect((await connectionRow(setup.connectionId))?.status).toBe('ACTIVE');
  });

  it('stops a sync that is already running at its next page', async () => {
    const setup = await connected();
    await isolateRuns(setup);
    microsoft.setUsers(setup.tenantId, generated(5));
    microsoft.usersPageSize = 2;
    const hold = gate();
    let held = false;
    microsoft.intercept = async (path) => {
      if (path.includes('skiptoken') && !held) {
        held = true;
        await hold.hold();
      }
      return undefined;
    };
    const sync = engine();
    const [run] = await sync.claim();
    if (!run) throw new Error('expected a run');
    const outcome = sync.process(run);
    await hold.reached;
    await disconnect(setup).expect(200);
    hold.release();
    expect(await outcome).toBe('cancelled');
    expect(await connectionRow(setup.connectionId)).toMatchObject({
      status: 'DISCONNECTED',
      current_sync_run_id: null,
    });
  });
});

describe('reconnecting (UNY-020)', () => {
  it('brings a disconnected tenant back, audited as a reconnection, keeping data until it syncs', async () => {
    const setup = await connected();
    await syncedSample(setup);
    await disconnect(setup).expect(200);

    const response = await reconnect(setup);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      id: setup.connectionId,
      status: 'ACTIVE',
      inactiveSince: null,
      dataDeletedAfter: null,
    });
    expect((await fixtures.auditEvents(setup.organizationId)).at(-1)).toMatchObject({
      action: 'connection.reconnected',
      outcome: 'ALLOWED',
      metadata: { previousStatus: 'DISCONNECTED', tenantId: setup.tenantId },
    });
    expect((await runs(setup.connectionId)).at(-1)).toMatchObject({
      trigger: 'CONNECTED',
      status: 'QUEUED',
    });
    // Until the new sync finishes, the previous data is still shown.
    expect((await licenses(setup)).body.data).toHaveLength(2);
  });

  it('AT-006: reconnects after Microsoft access was removed, with no credentials exposed', async () => {
    const setup = await connected();
    await isolateRuns(setup);
    microsoft.revoke(setup.tenantId);
    await engine().runOnce();
    const revoked = await api().get('/v1/connections').set(headers(setup)).expect(200);
    expect(revoked.body.data[0]).toMatchObject({ status: 'REVOKED' });
    expect(revoked.body.data[0].inactiveSince).not.toBeNull();

    // Still revoked in Microsoft: reconnecting is refused, and nothing changes.
    expect((await reconnect(setup)).status).toBe(400);
    expect((await connectionRow(setup.connectionId))?.status).toBe('REVOKED');

    microsoft.consent(setup.tenantId);
    const response = await reconnect(setup);
    expect(response.status).toBe(200);
    expect(response.body.status).toBe('ACTIVE');
    const text = JSON.stringify(response.body);
    expect(text).not.toContain(INVENTORY_CLIENT_SECRET);
    expect(text).not.toContain('fake-graph-token');
  });
});

describe('deleting inactive data (plan D7)', () => {
  it('keeps the 30-day clock from the first time a connection stopped being live', async () => {
    const setup = await connected();
    await isolateRuns(setup);
    microsoft.revoke(setup.tenantId);
    await engine().runOnce();
    await fixtures.admin.query(
      `UPDATE provider_connections SET inactive_since = now() - interval '10 days' WHERE id = $1`,
      [setup.connectionId],
    );
    const response = await disconnect(setup).expect(200);
    expect(Date.now() - new Date(response.body.inactiveSince).getTime()).toBeGreaterThan(
      9 * DAY_MS,
    );
  });

  it('deletes the inventory of connections inactive for over 30 days, and nothing else', async () => {
    const old = await connected();
    await syncedSample(old);
    await disconnect(old).expect(200);
    await fixtures.admin.query(
      `UPDATE provider_connections SET inactive_since = now() - interval '31 days' WHERE id = $1`,
      [old.connectionId],
    );
    const recent = await connected();
    await syncedSample(recent);
    await disconnect(recent).expect(200);
    const live = await connected();
    await syncedSample(live);
    const oldRuns = (await runs(old.connectionId)).map((r) => r.id);

    expect(await purgeInactiveInventory(worker)).toBeGreaterThanOrEqual(oldRuns.length);

    const { rows } = await fixtures.admin.query<{ n: number }>(
      `SELECT (SELECT count(*) FROM sync_runs WHERE connection_id = $1)
            + (SELECT count(*) FROM tenant_skus WHERE connection_id = $1)
            + (SELECT count(*) FROM provider_users WHERE connection_id = $1)
            + (SELECT count(*) FROM license_assignments WHERE connection_id = $1) AS n`,
      [old.connectionId],
    );
    expect(Number(rows[0]?.n)).toBe(0);
    // The connection itself stays, for its history, and says its data is gone.
    expect(await connectionRow(old.connectionId)).toMatchObject({
      status: 'DISCONNECTED',
      current_sync_run_id: null,
    });
    expect((await licenses(old)).body).toMatchObject({ syncedAt: null, data: [] });
    expect((await users(old).expect(200)).body).toMatchObject({ syncedAt: null, data: [] });

    expect((await users(recent).expect(200)).body.data).toHaveLength(4);
    expect((await users(live).expect(200)).body.data).toHaveLength(4);
  });
});

describe('the dashboard summary (UNY-019)', () => {
  const summary = (setup: Setup) =>
    api().get(`/v1/connections/${setup.connectionId}/summary`).set(headers(setup));

  it('totals the last complete sync', async () => {
    const setup = await connected();
    expect((await summary(setup).expect(200)).body).toMatchObject({
      syncedAt: null,
      licenses: null,
      users: null,
    });

    await syncedSample(setup);
    const response = await summary(setup).expect(200);
    expect(response.body.syncedAt).not.toBeNull();
    expect(response.body.licenses).toEqual({
      products: 2,
      purchased: 12,
      assigned: 6,
      // E3 has 7 free. VISIO is over-assigned, which doesn't make E3's free licenses fewer.
      available: 7,
      overAssignedProducts: 1,
    });
    expect(response.body.users).toEqual({
      total: 4,
      disabled: 2,
      licensed: 3,
      disabledWithLicenses: 1,
      withInheritedLicenses: 2,
      withLicenseErrors: 1,
    });
  });

  it('stays within the organization', async () => {
    const setup = await connected();
    const other = await connected();
    await api()
      .get(`/v1/connections/${setup.connectionId}/summary`)
      .set(headers(other))
      .expect(404);
  });
});

describe('user search and filters', () => {
  it('searches names and user principal names, as plain text', async () => {
    const setup = await connected();
    await syncedSample(setup);
    expect(names(await users(setup, '?q=ANN').expect(200))).toEqual(['Ann Diaz']);
    expect(names(await users(setup, '?q=lee@contoso').expect(200))).toEqual(['Bob Lee']);
    // % and _ are matched literally, not as wildcards.
    expect(names(await users(setup, '?q=%25%25').expect(200))).toEqual([]);
    expect(names(await users(setup, '?q=__').expect(200))).toEqual([]);
    await users(setup, '?q=a').expect(400);
  });

  it('filters by account status, licensing and license source, and combines filters', async () => {
    const setup = await connected();
    await syncedSample(setup);
    expect(names(await users(setup, '?account=disabled').expect(200))).toEqual([
      'Cy Moss',
      'Dee Park',
    ]);
    expect(names(await users(setup, '?licensed=no').expect(200))).toEqual(['Cy Moss']);
    expect(names(await users(setup, '?account=disabled&licensed=yes').expect(200))).toEqual([
      'Dee Park',
    ]);
    expect(names(await users(setup, '?source=GROUP').expect(200))).toEqual(['Ann Diaz', 'Bob Lee']);
    expect(names(await users(setup, `?skuId=${VISIO}&source=DIRECT`).expect(200))).toEqual([]);
    expect(names(await users(setup, `?skuId=${E3}&source=GROUP`).expect(200))).toEqual(['Bob Lee']);
    await users(setup, '?account=maybe').expect(400);

    // Paging keeps the filter.
    const first = await users(setup, '?licensed=yes&limit=2').expect(200);
    const second = await users(
      setup,
      `?licensed=yes&limit=2&cursor=${first.body.nextCursor}`,
    ).expect(200);
    expect([...names(first), ...names(second)]).toEqual(['Ann Diaz', 'Bob Lee', 'Dee Park']);
  });
});

// CSV export (ADR-013).

const download = (setup: Setup, kind: 'licenses' | 'users', query = '') =>
  api()
    .get(`/v1/connections/${setup.connectionId}/exports/${kind}${query}`)
    .set(headers(setup))
    .buffer(true)
    .parse((response, done) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => (text += chunk));
      response.on('end', () => done(null, text));
    });

/** The file's lines, without the byte order mark or the final line end. */
const lines = (body: unknown) => {
  const text = String(body);
  expect(text.startsWith('\uFEFF')).toBe(true);
  return text.slice(1).replace(/\r\n$/, '').split('\r\n');
};

describe('CSV export', () => {
  it('downloads the licenses, as a file the browser won’t cache, and audits it', async () => {
    const setup = await connected();
    await syncedSample(setup);
    const response = await download(setup, 'licenses').expect(200);
    expect(response.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(response.headers['content-disposition']).toMatch(
      /^attachment; filename="unyzo-licenses-\d{8}-\d{4}Z\.csv"$/,
    );
    expect(response.headers['cache-control']).toBe('no-store');
    expect(lines(response.body)).toEqual([
      'Product,SKU ID,Applies to,Status,Purchased,Expiring (warning),Suspended,Locked out,Assigned,Available',
      `SPE_E3,${E3},User,Enabled,10,0,0,0,3,7`,
      `VISIOCLIENT,${VISIO},User,Enabled,2,0,0,0,3,-1`,
    ]);
    expect((await fixtures.auditEvents(setup.organizationId)).at(-1)).toMatchObject({
      action: 'inventory.exported',
      outcome: 'ALLOWED',
      target_id: setup.connectionId,
      metadata: { export: 'licenses', rows: 2 },
    });
  });

  it('downloads users, one row per license held, and a row for users with none', async () => {
    const setup = await connected();
    await syncedSample(setup);
    const rows = lines((await download(setup, 'users').expect(200)).body);
    expect(rows).toEqual([
      'User principal name,Display name,Account,Object ID,License,SKU ID,Assigned,Group ID,State,Error,Plans turned off,Last activity',
      `ann.diaz@contoso.example,Ann Diaz,Enabled,${oid(1)},SPE_E3,${E3},Direct,,Active,,0,`,
      `ann.diaz@contoso.example,Ann Diaz,Enabled,${oid(1)},VISIOCLIENT,${VISIO},Group,${GROUP},Error,CountViolation,0,`,
      `bob.lee@contoso.example,Bob Lee,Enabled,${oid(2)},SPE_E3,${E3},Direct,,Active,,0,`,
      `bob.lee@contoso.example,Bob Lee,Enabled,${oid(2)},SPE_E3,${E3},Group,${GROUP},Active,,0,`,
      `cy.moss@contoso.example,Cy Moss,Disabled,${oid(3)},,,,,,,,`,
      `dee.park@contoso.example,Dee Park,Disabled,${oid(4)},SPE_E3,${E3},Direct,,Active,,0,`,
    ]);
  });

  it('applies the users list’s filters, and audits them without the search text', async () => {
    const setup = await connected();
    await syncedSample(setup);
    const disabled = lines((await download(setup, 'users', '?account=disabled').expect(200)).body);
    expect(disabled.slice(1).map((row) => row.split(',')[1])).toEqual(['Cy Moss', 'Dee Park']);

    const searched = lines((await download(setup, 'users', '?q=ann').expect(200)).body);
    expect(searched).toHaveLength(3);
    const event = (await fixtures.auditEvents(setup.organizationId)).at(-1);
    expect(event).toMatchObject({
      action: 'inventory.exported',
      metadata: { export: 'users', users: 1, searched: true, filterAccount: null },
    });
    expect(JSON.stringify(event?.metadata)).not.toContain('ann');

    await download(setup, 'users', '?account=maybe').expect(400);
  });

  it('stops a spreadsheet running names from the directory as formulas', async () => {
    const setup = await connected();
    await isolateRuns(setup);
    microsoft.setUsers(setup.tenantId, [
      { ...user(oid(1), 'Evil'), displayName: '=HYPERLINK("http://example.test","Click")' },
    ]);
    await engine().runOnce();
    const rows = lines((await download(setup, 'users').expect(200)).body);
    expect(rows[1]).toContain('"\'=HYPERLINK(""http://example.test"",""Click"")"');
  });

  it('streams a large tenant in batches, every user once and in order', async () => {
    const setup = await connected();
    await isolateRuns(setup);
    microsoft.setUsers(setup.tenantId, generated(2_500));
    await engine().runOnce();
    const rows = lines((await download(setup, 'users').expect(200)).body);
    expect(rows).toHaveLength(2_501);
    expect(rows.slice(1).map((row) => row.split(',')[1])).toEqual(
      Array.from({ length: 2_500 }, (_, i) => `User ${String(i + 1).padStart(5, '0')}`),
    );
  });

  it('refuses before the first sync, outside the organization, and without license.read', async () => {
    const setup = await connected();
    const empty = await download(setup, 'users').expect(409);
    expect(JSON.parse(String(empty.body)).error.code).toBe('NO_DATA');
    await download(setup, 'licenses').expect(409);

    const other = await connected();
    await api()
      .get(`/v1/connections/${setup.connectionId}/exports/users`)
      .set(headers(other))
      .expect(404);

    const operator = await fixtures.user('Export operator');
    await fixtures.member(setup.organizationId, operator.id, 'migration_operator');
    const { token } = await app.get(SessionsService).create(operator.id, {
      issuer: 'urn:unyzo:dev',
      subject: operator.subject,
    });
    await api()
      .get(`/v1/connections/${setup.connectionId}/exports/users`)
      .set({ authorization: `Bearer ${token}`, 'x-organization-id': setup.organizationId })
      .expect(403);
    const exported = (await fixtures.auditEvents(setup.organizationId)).filter(
      (event) => event.action === 'inventory.exported',
    );
    expect(exported).toEqual([]);
  });

  it('refuses once an inactive connection’s data has been deleted', async () => {
    const setup = await connected();
    await syncedSample(setup);
    await disconnect(setup).expect(200);
    await download(setup, 'users').expect(200);
    await fixtures.admin.query(
      `UPDATE provider_connections SET inactive_since = now() - interval '31 days' WHERE id = $1`,
      [setup.connectionId],
    );
    await purgeInactiveInventory(worker);
    await download(setup, 'users').expect(409);
  });
});

// Phase 2 slice 1 (ADR-014): user activity from Microsoft 365 usage reports.

const connectionsOf = (setup: Setup) =>
  api().get('/v1/connections').set(headers(setup)).expect(200);

/** Three users: Ann active, Bob listed with no activity, Cy not in the report at all. */
async function syncedWithActivity(setup: Setup) {
  await isolateRuns(setup);
  microsoft.setSkus(setup.tenantId, [sku(E3, 'SPE_E3', { enabled: 5, consumed: 3 })]);
  microsoft.setUsers(setup.tenantId, [
    user(oid(1), 'Ann Diaz', [{ skuId: E3 }]),
    user(oid(2), 'Bob Lee', [{ skuId: E3 }]),
    user(oid(3), 'Cy Moss', [{ skuId: E3 }]),
  ]);
  microsoft.setActivity(setup.tenantId, [
    // Matched whatever the case: principal names aren't case-sensitive.
    { userPrincipalName: 'ANN.DIAZ@contoso.example', exchange: '2026-11-07', teams: '2026-10-30' },
    { userPrincipalName: 'bob.lee@contoso.example' },
    { userPrincipalName: 'gone@contoso.example', exchange: '2026-01-01', deleted: true },
    { userPrincipalName: 'stranger@contoso.example', exchange: '2026-11-01' },
  ]);
}

describe('user activity (ADR-014)', () => {
  it('stores each user’s last activity per workload, with the report’s date', async () => {
    const setup = await connected();
    await syncedWithActivity(setup);
    expect((await engine().runOnce()).outcomes).toEqual(['complete']);

    const listed = await users(setup).expect(200);
    expect(listed.body.activity).toEqual({
      status: 'AVAILABLE',
      reportDate: microsoft.reportRefreshDate,
      matched: 2,
      concealed: 0,
    });
    const byName = Object.fromEntries(
      listed.body.data.map((u: { displayName: string; activity: unknown }) => [
        u.displayName,
        u.activity,
      ]),
    );
    expect(byName).toEqual({
      'Ann Diaz': {
        lastActivity: '2026-11-07',
        exchange: '2026-11-07',
        oneDrive: null,
        sharePoint: null,
        teams: '2026-10-30',
      },
      // In the report, with no activity: a fact, not missing data.
      'Bob Lee': {
        lastActivity: null,
        exchange: null,
        oneDrive: null,
        sharePoint: null,
        teams: null,
      },
      // Not in the report: no evidence either way (DON'T 09).
      'Cy Moss': null,
    });
    expect((await connectionsOf(setup)).body.data[0].activityStatus).toBe('AVAILABLE');

    const rows = lines((await download(setup, 'users').expect(200)).body);
    expect(rows[0]?.endsWith(',Last activity')).toBe(true);
    expect(rows[1]?.endsWith(',2026-11-07')).toBe(true);
    expect(rows[2]?.endsWith(',')).toBe(true);

    // Read with the documented longest period, and downloaded without Unyzo's token.
    expect(microsoft.graphRequests.filter((path) => path.startsWith('/reports/')).at(-1)).toBe(
      "/reports/getOffice365ActiveUserDetail(period='D180')",
    );
    expect(microsoft.downloads.at(-1)?.authorized).toBe(false);
  });

  it('AT-010: a tenant that conceals names gets no activity, and says so', async () => {
    const setup = await connected();
    await syncedWithActivity(setup);
    microsoft.setActivity(
      setup.tenantId,
      [
        { userPrincipalName: 'ann.diaz@contoso.example', exchange: '2026-11-07' },
        { userPrincipalName: 'bob.lee@contoso.example' },
      ],
      { concealed: true },
    );
    expect((await engine().runOnce()).outcomes).toEqual(['complete']);
    const listed = await users(setup).expect(200);
    expect(listed.body.activity).toEqual({
      status: 'CONCEALED',
      reportDate: microsoft.reportRefreshDate,
      matched: 0,
      concealed: 2,
    });
    expect(listed.body.data.every((u: { activity: unknown }) => u.activity === null)).toBe(true);
  });

  it('completes the sync without activity when Reports.Read.All isn’t granted', async () => {
    const setup = await connected();
    await syncedWithActivity(setup);
    microsoft.consent(setup.tenantId, ['LicenseAssignment.Read.All', 'User.Read.All']);
    expect((await engine().runOnce()).outcomes).toEqual(['complete']);
    // Optional permission: the connection stays healthy, and the inventory is complete.
    expect(await connectionRow(setup.connectionId)).toMatchObject({
      status: 'ACTIVE',
      last_sync_error: null,
    });
    const listed = await users(setup).expect(200);
    expect(listed.body.data).toHaveLength(3);
    expect(listed.body.activity).toEqual({
      status: 'PERMISSION_MISSING',
      reportDate: null,
      matched: null,
      concealed: null,
    });
    expect((await connectionsOf(setup)).body.data[0].activityStatus).toBe('PERMISSION_MISSING');
  });

  it('never follows a report download to another host', async () => {
    const setup = await connected();
    await syncedWithActivity(setup);
    microsoft.reportLocation = 'https://attacker.example/collect';
    microsoft.downloads.length = 0;
    expect((await engine().runOnce()).outcomes).toEqual(['complete']);
    expect(microsoft.downloads).toEqual([]);
    expect((await users(setup).expect(200)).body.activity.status).toBe('UNAVAILABLE');
  });

  it('retries a failed download from the activity stage, then completes without it', async () => {
    const setup = await connected();
    await syncedWithActivity(setup);
    microsoft.reportDownloadStatus = 503;
    const sync = engine({ maxAttempts: 2 });
    expect((await sync.runOnce()).outcomes).toEqual(['retry']);
    const [run] = await runs(setup.connectionId);
    if (!run) throw new Error('expected a run');
    expect(await runRow(run.id)).toMatchObject({ status: 'QUEUED', stage: 'ACTIVITY' });

    // The retry starts at the activity stage: no licenses or users are read again.
    microsoft.graphRequests = [];
    await makeDue(setup.connectionId);
    expect((await sync.runOnce()).outcomes).toEqual(['complete']);
    expect(microsoft.graphRequests.every((path) => path.startsWith('/reports/'))).toBe(true);
    expect((await users(setup).expect(200)).body.activity.status).toBe('UNAVAILABLE');
    expect(await runRow(run.id)).toMatchObject({ status: 'COMPLETE', user_count: 3 });
  });

  it('keeps activity away from the worker role and from requests with no tenant', async () => {
    const { rows } = await fixtures.admin.query<{ allowed: boolean }>(
      `SELECT has_table_privilege('unyzo_worker', 'user_activity_snapshots', 'SELECT') AS allowed`,
    );
    expect(rows[0]?.allowed).toBe(false);
    expect((await app_pool.query('SELECT 1 FROM user_activity_snapshots')).rows).toEqual([]);
  });
});

// Phase 2 slice 2 (ADR-015): subscriptions, contract terms and the price book.

const SUB_E3 = '5a5a5a5a-0000-4000-8000-000000000001';
const SUB_VISIO = '5a5a5a5a-0000-4000-8000-000000000002';

const subscriptionsOf = (setup: Setup) =>
  api().get(`/v1/connections/${setup.connectionId}/subscriptions`).set(headers(setup));

const putTerms = (setup: Setup, subscriptionId: string, body: Record<string, unknown>) =>
  api()
    .put(`/v1/connections/${setup.connectionId}/subscriptions/${subscriptionId}/terms`)
    .set(headers(setup))
    .send(body);

const addPrice = (setup: Setup, body: Record<string, unknown>) =>
  api().post('/v1/price-book').set(headers(setup)).send(body);

/** A member of the setup's organization with only the given role, and their headers. */
async function memberAs(
  setup: Setup,
  role: 'business_auditor' | 'license_manager' | 'business_it_admin',
) {
  const member = await fixtures.user(`Commercial ${role}`);
  await fixtures.member(setup.organizationId, member.id, role);
  const { token } = await app.get(SessionsService).create(member.id, {
    issuer: 'urn:unyzo:dev',
    subject: member.subject,
  });
  return { authorization: `Bearer ${token}`, 'x-organization-id': setup.organizationId };
}

async function syncedSubscriptions(setup: Setup) {
  await isolateRuns(setup);
  microsoft.setSkus(setup.tenantId, [
    sku(E3, 'SPE_E3', { enabled: 10, consumed: 4 }),
    sku(VISIO, 'VISIOCLIENT', { enabled: 3, consumed: 1 }),
  ]);
  microsoft.setSubscriptions(setup.tenantId, [
    subscription(SUB_VISIO, VISIO, 'VISIOCLIENT', {
      totalLicenses: 3,
      isTrial: true,
      nextLifecycleDateTime: null,
    }),
    subscription(SUB_E3, E3, 'SPE_E3', {
      totalLicenses: 10,
      nextLifecycleDateTime: '2027-03-01T00:00:00Z',
    }),
  ]);
  expect((await engine().runOnce()).outcomes).toEqual(['complete']);
}

describe('subscriptions (ADR-015)', () => {
  it('reads each subscription with its renewal date, as a stage of the sync', async () => {
    const setup = await connected();
    await syncedSubscriptions(setup);
    const response = await subscriptionsOf(setup).expect(200);
    expect(response.body).toMatchObject({
      subscriptions: { status: 'AVAILABLE', count: 2 },
      currency: 'INR',
    });
    expect(response.body.data).toEqual([
      {
        subscriptionId: SUB_E3,
        commerceSubscriptionId: 'commerce-5a5a5a5a',
        skuId: E3,
        skuPartNumber: 'SPE_E3',
        status: 'Enabled',
        isTrial: false,
        totalLicenses: 10,
        renewsOrEndsAt: '2027-03-01T00:00:00.000Z',
        terms: null,
        termEnd: '2027-03-01',
        decideBy: '2027-03-01',
        price: null,
        monthlyCost: null,
      },
      expect.objectContaining({
        subscriptionId: SUB_VISIO,
        isTrial: true,
        renewsOrEndsAt: null,
        termEnd: null,
        decideBy: null,
      }),
    ]);
  });

  it('completes the sync without subscriptions when Organization.Read.All isn’t granted', async () => {
    const setup = await connected();
    microsoft.consent(setup.tenantId, [
      'LicenseAssignment.Read.All',
      'User.Read.All',
      'Reports.Read.All',
    ]);
    await syncedSubscriptions(setup);
    expect(await connectionRow(setup.connectionId)).toMatchObject({
      status: 'ACTIVE',
      last_sync_error: null,
    });
    const response = await subscriptionsOf(setup).expect(200);
    expect(response.body).toMatchObject({
      subscriptions: { status: 'PERMISSION_MISSING', count: null },
      data: [],
    });
    // The rest of the inventory is complete, and Connections can say what to fix.
    expect((await licenses(setup)).body.data).toHaveLength(2);
    expect((await connectionsOf(setup)).body.data[0].subscriptionsStatus).toBe(
      'PERMISSION_MISSING',
    );
  });

  it('stays within the organization, and is readable by roles with contract.read', async () => {
    const setup = await connected();
    await syncedSubscriptions(setup);
    const other = await connected();
    await api()
      .get(`/v1/connections/${setup.connectionId}/subscriptions`)
      .set(headers(other))
      .expect(404);
    const auditor = await memberAs(setup, 'business_auditor');
    await api().get(`/v1/connections/${setup.connectionId}/subscriptions`).set(auditor).expect(200);
  });
});

describe('contract terms (ADR-015)', () => {
  it('records terms once, then only from the version last read, and audits each change', async () => {
    const setup = await connected();
    await syncedSubscriptions(setup);
    const terms = {
      commitment: 'ANNUAL',
      billingFrequency: 'MONTHLY',
      termEnd: null,
      noticeDays: 30,
    };

    const first = await putTerms(setup, SUB_E3, { ...terms, version: null }).expect(200);
    expect(first.body).toMatchObject({ ...terms, version: 1 });
    // Microsoft's date stands, with the notice period before it.
    expect((await subscriptionsOf(setup)).body.data[0]).toMatchObject({
      terms: { version: 1, noticeDays: 30 },
      termEnd: '2027-03-01',
      decideBy: '2027-01-30',
    });

    // Two people editing at once: the second save is refused.
    await putTerms(setup, SUB_E3, { ...terms, version: null }).expect(409);
    const second = await putTerms(setup, SUB_E3, {
      ...terms,
      termEnd: '2027-04-15',
      noticeDays: 0,
      version: 1,
    }).expect(200);
    expect(second.body.version).toBe(2);
    await putTerms(setup, SUB_E3, { ...terms, version: 1 }).expect(409);
    // The entered date overrides Microsoft's.
    expect((await subscriptionsOf(setup)).body.data[0]).toMatchObject({
      termEnd: '2027-04-15',
      decideBy: '2027-04-15',
    });

    const events = (await fixtures.auditEvents(setup.organizationId)).filter(
      (event) => event.action === 'subscription.terms_updated',
    );
    expect(events.map((event) => event.metadata)).toEqual([
      expect.objectContaining({ version: 1, noticeDays: 30, previousCommitment: null }),
      expect.objectContaining({
        version: 2,
        termEnd: '2027-04-15',
        previousTermEnd: null,
        previousNoticeDays: 30,
      }),
    ]);
  });

  it('keeps terms across syncs, because they follow Microsoft’s subscription ID', async () => {
    const setup = await connected();
    await syncedSubscriptions(setup);
    await putTerms(setup, SUB_E3, {
      commitment: 'TRIENNIAL',
      billingFrequency: 'ANNUAL',
      termEnd: null,
      noticeDays: 7,
      version: null,
    }).expect(200);
    await api()
      .post(`/v1/connections/${setup.connectionId}/sync-runs`)
      .set(headers(setup))
      .expect(200);
    expect((await engine().runOnce()).outcomes).toEqual(['complete']);
    expect((await subscriptionsOf(setup)).body.data[0].terms).toMatchObject({
      commitment: 'TRIENNIAL',
      version: 1,
    });
  });

  it('needs renewal.manage, a subscription in the last sync, and valid terms', async () => {
    const setup = await connected();
    await syncedSubscriptions(setup);
    const valid = {
      commitment: 'ANNUAL',
      billingFrequency: 'ANNUAL',
      termEnd: null,
      noticeDays: 0,
      version: null,
    };
    const auditor = await memberAs(setup, 'business_auditor');
    await api()
      .put(`/v1/connections/${setup.connectionId}/subscriptions/${SUB_E3}/terms`)
      .set(auditor)
      .send(valid)
      .expect(403);
    await putTerms(setup, oid(77), valid).expect(404);
    await putTerms(setup, SUB_E3, { ...valid, commitment: 'WEEKLY' }).expect(400);
    await putTerms(setup, SUB_E3, { ...valid, noticeDays: 400 }).expect(400);
    const other = await connected();
    await api()
      .put(`/v1/connections/${setup.connectionId}/subscriptions/${SUB_E3}/terms`)
      .set(headers(other))
      .send(valid)
      .expect(404);
  });
});

describe('the price book (ADR-015)', () => {
  it('prices subscriptions in exact decimals, from the price in force today', async () => {
    const setup = await connected();
    await syncedSubscriptions(setup);
    const added = await addPrice(setup, {
      skuId: E3,
      unitPriceMonthly: '1234.5',
      effectiveFrom: '2026-01-01',
    }).expect(201);
    expect(added.body).toMatchObject({
      skuId: E3,
      skuPartNumber: 'SPE_E3',
      unitPriceMonthly: '1234.5000',
      currency: 'INR',
      effectiveFrom: '2026-01-01',
    });
    // A future price doesn't apply yet.
    await addPrice(setup, {
      skuId: E3,
      unitPriceMonthly: '1500',
      effectiveFrom: '2099-01-01',
    }).expect(201);
    // Visio: 0.1 × 3 is exactly 0.3, which floating point gets wrong.
    await addPrice(setup, {
      skuId: VISIO,
      unitPriceMonthly: '0.1',
      effectiveFrom: '2026-01-01',
    }).expect(201);

    const data = (await subscriptionsOf(setup)).body.data;
    expect(data[0]).toMatchObject({
      price: { unitPriceMonthly: '1234.5000', currency: 'INR', effectiveFrom: '2026-01-01' },
      monthlyCost: '12345.0000',
    });
    expect(data[1]).toMatchObject({ monthlyCost: '0.3000' });

    const book = await api().get('/v1/price-book').set(headers(setup)).expect(200);
    expect(book.body.currency).toBe('INR');
    expect(
      book.body.data.map((e: { skuPartNumber: string; effectiveFrom: string }) => [
        e.skuPartNumber,
        e.effectiveFrom,
      ]),
    ).toEqual([
      ['SPE_E3', '2099-01-01'],
      ['SPE_E3', '2026-01-01'],
      ['VISIOCLIENT', '2026-01-01'],
    ]);
  });

  it('keeps large amounts exact', async () => {
    const setup = await connected();
    await syncedSubscriptions(setup);
    await addPrice(setup, {
      skuId: E3,
      unitPriceMonthly: '9999999999.9999',
      effectiveFrom: '2026-01-01',
    }).expect(201);
    expect((await subscriptionsOf(setup)).body.data[0].monthlyCost).toBe('99999999999.9990');
  });

  it('refuses a second price for the same day, and anything that isn’t an exact amount', async () => {
    const setup = await connected();
    const price = { skuId: E3, unitPriceMonthly: '10', effectiveFrom: '2026-01-01' };
    await addPrice(setup, price).expect(201);
    const duplicate = await addPrice(setup, { ...price, unitPriceMonthly: '11' }).expect(409);
    expect(duplicate.body.error.code).toBe('PRICE_EXISTS');
    for (const unitPriceMonthly of ['12.34567', '1e3', '-5', '10,5', '', '12345678901']) {
      await addPrice(setup, { ...price, effectiveFrom: '2026-02-01', unitPriceMonthly }).expect(
        400,
      );
    }
    // A number, not a string, is refused too: amounts never travel as floating point.
    await addPrice(setup, { ...price, effectiveFrom: '2026-02-01', unitPriceMonthly: 12.5 }).expect(
      400,
    );
  });

  it('removes a price, audits both changes, and needs renewal.manage to change it', async () => {
    const setup = await connected();
    await syncedSubscriptions(setup);
    const added = await addPrice(setup, {
      skuId: E3,
      unitPriceMonthly: '50',
      effectiveFrom: '2026-01-01',
    }).expect(201);

    const auditor = await memberAs(setup, 'business_auditor');
    await api().get('/v1/price-book').set(auditor).expect(200);
    await api()
      .post('/v1/price-book')
      .set(auditor)
      .send({ skuId: E3, unitPriceMonthly: '1', effectiveFrom: '2026-02-01' })
      .expect(403);
    await api().delete(`/v1/price-book/${added.body.id}`).set(auditor).expect(403);
    const other = await connected();
    await api().delete(`/v1/price-book/${added.body.id}`).set(headers(other)).expect(404);

    await api().delete(`/v1/price-book/${added.body.id}`).set(headers(setup)).expect(204);
    expect((await subscriptionsOf(setup)).body.data[0].monthlyCost).toBeNull();
    const actions = (await fixtures.auditEvents(setup.organizationId))
      .filter((event) => event.action.startsWith('price_book.'))
      .map((event) => [event.action, event.metadata.unitPriceMonthly]);
    expect(actions).toEqual([
      ['price_book.entry_added', '50.0000'],
      ['price_book.entry_removed', '50.0000'],
    ]);
  });
});

describe('commercial data protection', () => {
  it('keeps subscriptions, terms and prices away from the worker role and requests with no tenant', async () => {
    for (const table of ['commercial_subscriptions', 'subscription_terms', 'price_book_entries']) {
      const { rows } = await fixtures.admin.query<{ allowed: boolean }>(
        `SELECT has_table_privilege('unyzo_worker', $1, 'SELECT') AS allowed`,
        [table],
      );
      expect(rows[0]?.allowed).toBe(false);
      expect((await app_pool.query(`SELECT 1 FROM ${table}`)).rows).toEqual([]);
    }
  });
});

// Phase 2 slice 3 (ADR-016): the optimization engine and its first rules.

/** A date `days` before the fake report's date, as Microsoft writes it. */
const beforeReport = (days: number) =>
  new Date(Date.parse(`${microsoft.reportRefreshDate}T00:00:00Z`) - days * 86_400_000)
    .toISOString()
    .slice(0, 10);

const startRun = (setup: Setup) =>
  api()
    .post('/v1/optimization-runs')
    .set(headers(setup))
    .send({ connectionId: setup.connectionId });

const recommendationsOf = (setup: Setup, runId: string, query = '') =>
  api().get(`/v1/optimization-runs/${runId}/recommendations${query}`).set(headers(setup));

interface Recommendation {
  ruleCode: string;
  seats: number;
  confidence: string;
  risk: string;
  user: { displayName: string } | null;
  sku: { skuPartNumber: string } | null;
  blockingReasons: string[];
  evidence: { label: string; value: string }[];
}

/** Every recommendation of a run, following its pages. */
async function allRecommendations(
  setup: Setup,
  runId: string,
  query = '',
): Promise<Recommendation[]> {
  const found: Recommendation[] = [];
  let cursor: string | null = null;
  do {
    const separator = query ? '&' : '?';
    const page = await recommendationsOf(
      setup,
      runId,
      `${query}${cursor ? `${separator}cursor=${cursor}` : ''}`,
    ).expect(200);
    const body = page.body as { data: Recommendation[]; nextCursor: string | null };
    found.push(...body.data);
    cursor = body.nextCursor;
  } while (cursor);
  return found;
}

const brief = (r: Recommendation) => [
  r.ruleCode,
  r.user?.displayName ?? r.sku?.skuPartNumber ?? '-',
];

/**
 * One case for each rule, and the cases each rule must leave alone. With the default 90 days:
 * OPT-001 E3 (4 spare), OPT-002 Bob and Cy, OPT-003 Dee and Eve, OPT-004 Fay, OPT-008 Gus.
 */
async function assessedTenant(setup: Setup) {
  await isolateRuns(setup);
  microsoft.setSkus(setup.tenantId, [
    sku(E3, 'SPE_E3', { enabled: 10, consumed: 6 }),
    sku(VISIO, 'VISIOCLIENT', { enabled: 2, consumed: 2 }),
    {
      ...sku(oid(90), 'SUSPENDED_PLAN', { enabled: 5, consumed: 0 }),
      capabilityStatus: 'Suspended',
    },
  ]);
  microsoft.setUsers(setup.tenantId, [
    user(oid(1), 'Ann Active', [{ skuId: E3 }]),
    user(oid(2), 'Bob Idle', [{ skuId: E3 }]),
    user(oid(3), 'Cy Group', [{ skuId: E3, group: GROUP }]),
    user(oid(4), 'Dee Disabled', [{ skuId: E3 }], false),
    user(oid(5), 'Eve Disabled Active', [{ skuId: E3 }], false),
    user(oid(6), 'Fay Both', [{ skuId: E3 }, { skuId: E3, group: GROUP }]),
    user(oid(7), 'Gus Unreported', [{ skuId: E3 }]),
    user(oid(8), 'Hal Unlicensed'),
    user(oid(9), 'Ida Recent', [{ skuId: E3 }]),
  ]);
  microsoft.setActivity(setup.tenantId, [
    // Ann, Fay and Ida use OneDrive too, so OPT-009 (mail only) leaves them alone.
    {
      userPrincipalName: 'ann.active@contoso.example',
      exchange: beforeReport(5),
      oneDrive: beforeReport(6),
    },
    { userPrincipalName: 'bob.idle@contoso.example', exchange: beforeReport(120) },
    { userPrincipalName: 'cy.group@contoso.example' },
    { userPrincipalName: 'dee.disabled@contoso.example', exchange: beforeReport(150) },
    { userPrincipalName: 'eve.disabled.active@contoso.example', teams: beforeReport(3) },
    {
      userPrincipalName: 'fay.both@contoso.example',
      exchange: beforeReport(1),
      oneDrive: beforeReport(1),
    },
    { userPrincipalName: 'hal.unlicensed@contoso.example' },
    {
      userPrincipalName: 'ida.recent@contoso.example',
      exchange: beforeReport(45),
      oneDrive: beforeReport(45),
    },
  ]);
  expect((await engine().runOnce()).outcomes).toEqual(['complete']);
}

describe('the optimization engine (ADR-016)', () => {
  it('finds each rule’s cases, and leaves alone what it must', async () => {
    const setup = await connected();
    await assessedTenant(setup);
    const run = await startRun(setup).expect(201);
    expect(run.body).toMatchObject({
      inactiveDays: 90,
      activity: { status: 'AVAILABLE', reportDate: microsoft.reportRefreshDate },
      ruleVersions: { 'OPT-001': 1, 'OPT-002': 1, 'OPT-003': 1, 'OPT-004': 1, 'OPT-008': 1 },
      recommendationCount: 7,
      rules: [
        { ruleCode: 'OPT-001', count: 1, seats: 4 },
        { ruleCode: 'OPT-002', count: 2, seats: 2 },
        { ruleCode: 'OPT-003', count: 2, seats: 2 },
        // Held directly and from a group: no seat freed, never double-counted.
        { ruleCode: 'OPT-004', count: 1, seats: 0 },
        { ruleCode: 'OPT-008', count: 1, seats: 1 },
      ],
    });

    const found = await allRecommendations(setup, run.body.id);
    expect(found.map(brief)).toEqual([
      ['OPT-001', 'SPE_E3'],
      ['OPT-002', 'Bob Idle'],
      ['OPT-002', 'Cy Group'],
      ['OPT-003', 'Dee Disabled'],
      ['OPT-003', 'Eve Disabled Active'],
      ['OPT-004', 'Fay Both'],
      ['OPT-008', '-'],
    ]);
    const byName = Object.fromEntries(found.map((r) => [brief(r)[1], r]));
    expect(byName['SPE_E3']).toMatchObject({
      confidence: 'HIGH',
      risk: 'LOW',
      blockingReasons: ['SEAT_REDUCTION_DEPENDS_ON_TERMS'],
    });
    expect(byName['Bob Idle']).toMatchObject({
      confidence: 'MEDIUM',
      blockingReasons: ['CHECK_LEAVE_RETENTION_SECURITY'],
    });
    expect(byName['Bob Idle']?.evidence).toContainEqual({
      label: 'Last activity',
      value: beforeReport(120),
    });
    // AT-009: a group license can't be removed directly, and the evidence says so.
    expect(byName['Cy Group']?.blockingReasons).toEqual([
      'CHECK_LEAVE_RETENTION_SECURITY',
      'INHERITED_FROM_GROUP',
    ]);
    expect(byName['Dee Disabled']).toMatchObject({ confidence: 'MEDIUM', risk: 'HIGH' });
    // Disabled but still active: probably a shared mailbox, so low confidence.
    expect(byName['Eve Disabled Active']).toMatchObject({ confidence: 'LOW', risk: 'HIGH' });
    expect(byName['Fay Both']).toMatchObject({
      seats: 0,
      blockingReasons: ['KEEP_GROUP_ASSIGNMENT'],
    });
    expect(byName['-']?.evidence).toContainEqual({ label: 'Reason', value: 'NOT_IN_REPORT' });
  });

  it('carries the PRD 7.1 evidence object, tied to the snapshot it read', async () => {
    const setup = await connected();
    await assessedTenant(setup);
    const run = await startRun(setup).expect(201);
    const snapshot = (await connectionRow(setup.connectionId))?.current_sync_run_id;
    const [first] = (
      await recommendationsOf(setup, run.body.id, '?ruleCode=OPT-002&limit=1').expect(200)
    ).body.data;
    expect(first).toMatchObject({
      ruleCode: 'OPT-002',
      ruleVersion: 1,
      connectionId: setup.connectionId,
      sourceSnapshotId: snapshot,
      activityAsOf: microsoft.reportRefreshDate,
      targetType: 'USER',
      user: { objectId: oid(2), displayName: 'Bob Idle' },
      status: 'NEW',
      version: 1,
      // No price and no subscription data: nothing is claimed (ADR-020).
      potentialMonthly: null,
      realizableMonthly: null,
      currency: 'INR',
      billingRealization: 'UNKNOWN',
      unpricedLicenses: 1,
    });

    // A newer sync doesn't change an existing assessment.
    microsoft.setUsers(setup.tenantId, []);
    await api()
      .post(`/v1/connections/${setup.connectionId}/sync-runs`)
      .set(headers(setup))
      .expect(200);
    await engine().runOnce();
    const again = await recommendationsOf(setup, run.body.id, '?ruleCode=OPT-002').expect(200);
    expect(again.body.data.map((r: Recommendation) => r.user?.displayName)).toEqual([
      'Bob Idle',
      'Cy Group',
    ]);
  });

  it('applies the organization’s inactivity threshold, guarded and audited', async () => {
    const setup = await connected();
    await assessedTenant(setup);
    expect(
      (await api().get('/v1/optimization-policy').set(headers(setup)).expect(200)).body,
    ).toEqual({
      inactiveDays: 90,
      mailOnlyDays: 90,
      mailOnlyDaysOverride: null,
      platformMailOnlyDays: 90,
      version: null,
    });
    const saved = await api()
      .put('/v1/optimization-policy')
      .set(headers(setup))
      .send({ inactiveDays: 30, version: null })
      .expect(200);
    // The OPT-009 window, left out of the request, stays the platform default.
    expect(saved.body).toEqual({
      inactiveDays: 30,
      mailOnlyDays: 90,
      mailOnlyDaysOverride: null,
      platformMailOnlyDays: 90,
      version: 1,
    });
    await api()
      .put('/v1/optimization-policy')
      .set(headers(setup))
      .send({ inactiveDays: 60, version: null })
      .expect(409);
    await api()
      .put('/v1/optimization-policy')
      .set(headers(setup))
      .send({ inactiveDays: 45, version: 1 })
      .expect(400);

    const run = await startRun(setup).expect(201);
    expect(run.body.inactiveDays).toBe(30);
    const inactive = await allRecommendations(setup, run.body.id, '?ruleCode=OPT-002');
    // Ida, 45 days without activity, counts at 30 days but didn't at 90.
    expect(inactive.map((r) => r.user?.displayName)).toEqual([
      'Bob Idle',
      'Cy Group',
      'Ida Recent',
    ]);
    const actions = (await fixtures.auditEvents(setup.organizationId)).map((e) => e.action);
    expect(actions).toEqual(
      expect.arrayContaining(['optimization.policy_updated', 'optimization.run_completed']),
    );
  });

  it('OPT-008: missing or old activity gives insufficient evidence, never inactivity', async () => {
    const setup = await connected();
    await assessedTenant(setup);
    microsoft.consent(setup.tenantId, [
      'LicenseAssignment.Read.All',
      'User.Read.All',
      'Organization.Read.All',
    ]);
    await api()
      .post(`/v1/connections/${setup.connectionId}/sync-runs`)
      .set(headers(setup))
      .expect(200);
    await engine().runOnce();
    const blind = await startRun(setup).expect(201);
    expect(blind.body.rules.map((r: { ruleCode: string }) => r.ruleCode)).not.toContain('OPT-002');
    const [evidence] = await allRecommendations(setup, blind.body.id, '?ruleCode=OPT-008');
    expect(evidence).toMatchObject({ seats: 6, blockingReasons: ['INSUFFICIENT_EVIDENCE'] });
    expect(evidence?.evidence).toContainEqual({ label: 'Reason', value: 'PERMISSION_MISSING' });

    // A report more than a week old can't show who is inactive now.
    microsoft.consent(setup.tenantId);
    microsoft.reportRefreshDate = beforeReport(30);
    await api()
      .post(`/v1/connections/${setup.connectionId}/sync-runs`)
      .set(headers(setup))
      .expect(200);
    await engine().runOnce();
    const stale = await startRun(setup).expect(201);
    expect(stale.body.rules.map((r: { ruleCode: string }) => r.ruleCode)).not.toContain('OPT-002');
    const [old] = await allRecommendations(setup, stale.body.id, '?ruleCode=OPT-008');
    expect(old?.evidence).toContainEqual({ label: 'Reason', value: 'STALE_REPORT' });
  });

  it('keeps each assessment’s recommendations and cursors apart', async () => {
    const setup = await connected();
    await assessedTenant(setup);
    const first = await startRun(setup).expect(201);
    await api()
      .put('/v1/optimization-policy')
      .set(headers(setup))
      .send({ inactiveDays: 30, version: null })
      .expect(200);
    const second = await startRun(setup).expect(201);
    expect(second.body.recommendationCount).toBe(first.body.recommendationCount + 1);

    const ids = async (runId: string) =>
      (await recommendationsOf(setup, runId, '?limit=200').expect(200)).body.data.map(
        (r: { id: string }) => r.id,
      ) as string[];
    const firstIds = await ids(first.body.id);
    const secondIds = await ids(second.body.id);
    expect(firstIds).toHaveLength(first.body.recommendationCount);
    expect(secondIds).toHaveLength(second.body.recommendationCount);
    expect(firstIds.filter((id) => secondIds.includes(id))).toEqual([]);

    // A cursor from one assessment means nothing in another.
    await recommendationsOf(setup, first.body.id, `?cursor=${secondIds[0]}`).expect(400);
  });

  it('pages by rule and name, and refuses a forged cursor', async () => {
    const setup = await connected();
    await assessedTenant(setup);
    const run = await startRun(setup).expect(201);
    const paged = await allRecommendations(setup, run.body.id, '?limit=2');
    const whole = await allRecommendations(setup, run.body.id);
    expect(paged.map(brief)).toEqual(whole.map(brief));
    await recommendationsOf(setup, run.body.id, `?cursor=${oid(55)}`).expect(400);
    await recommendationsOf(setup, run.body.id, '?ruleCode=SAVE-1').expect(400);
  });

  it('needs a complete sync, optimization.run to start, and stays within the organization', async () => {
    const setup = await connected();
    const empty = await startRun(setup).expect(409);
    expect(empty.body.error.code).toBe('NO_DATA');
    await assessedTenant(setup);
    const run = await startRun(setup).expect(201);

    const auditor = await memberAs(setup, 'business_auditor');
    await api()
      .post('/v1/optimization-runs')
      .set(auditor)
      .send({ connectionId: setup.connectionId })
      .expect(403);
    await api().get(`/v1/optimization-runs/${run.body.id}`).set(auditor).expect(200);
    await api()
      .put('/v1/optimization-policy')
      .set(auditor)
      .send({ inactiveDays: 30, version: null })
      .expect(403);
    const listed = await api()
      .get(`/v1/optimization-runs?connectionId=${setup.connectionId}`)
      .set(auditor)
      .expect(200);
    expect(listed.body.data.map((r: { id: string }) => r.id)).toEqual([run.body.id]);

    const other = await connected();
    await api().get(`/v1/optimization-runs/${run.body.id}`).set(headers(other)).expect(404);
    await recommendationsOf(other, run.body.id).expect(404);
    await api()
      .post('/v1/optimization-runs')
      .set(headers(other))
      .send({ connectionId: setup.connectionId })
      .expect(404);
  });

  it('keeps assessments away from the worker role and requests with no tenant', async () => {
    for (const table of [
      'optimization_policies',
      'optimization_runs',
      'recommendations',
      'savings_estimates',
      'recommendation_status_events',
    ]) {
      const { rows } = await fixtures.admin.query<{ allowed: boolean }>(
        `SELECT has_table_privilege('unyzo_worker', $1, 'SELECT') AS allowed`,
        [table],
      );
      expect(rows[0]?.allowed).toBe(false);
      expect((await app_pool.query(`SELECT 1 FROM ${table}`)).rows).toEqual([]);
    }
  });
});

// Phase 2 slice 4 (ADR-020): savings estimates and the review workflow.

const SUB_E3_LATER = '5a5a5a5a-0000-4000-8000-000000000003';

interface Estimate {
  potentialMonthly: string | null;
  realizableMonthly: string | null;
  billingRealization: string | null;
  realizationDate: string | null;
  unpricedLicenses: number;
}

// OPT-006 reminders carry no amount, and whether one appears depends on today's date, so the
// renewal tests check them instead.
const estimates = async (setup: Setup, runId: string) =>
  ((await allRecommendations(setup, runId)) as (Recommendation & Estimate)[])
    .filter((r) => r.ruleCode !== 'OPT-006')
    .map((r) => ({
      name: brief(r)[1],
      potential: r.potentialMonthly,
      realizable: r.realizableMonthly,
      realization: r.billingRealization,
      date: r.realizationDate,
      unpriced: r.unpricedLicenses,
    }));

const unknown = (name: string, potential: string) => ({
  name,
  potential,
  realizable: null,
  realization: 'UNKNOWN',
  date: null,
  unpriced: 0,
});

/** The assessed tenant, with E3 bought in two subscriptions and priced in exact decimals. */
async function pricedTenant(setup: Setup) {
  microsoft.setSubscriptions(setup.tenantId, [
    subscription(SUB_E3, E3, 'SPE_E3', { nextLifecycleDateTime: '2027-03-01T00:00:00Z' }),
    subscription(SUB_E3_LATER, E3, 'SPE_E3', { nextLifecycleDateTime: '2027-01-15T00:00:00Z' }),
    // A trial costs nothing, so its missing terms don't make the estimate unknown.
    subscription(SUB_VISIO, E3, 'SPE_E3', { isTrial: true }),
  ]);
  await assessedTenant(setup);
  await addPrice(setup, {
    skuId: E3,
    unitPriceMonthly: '1234.5',
    effectiveFrom: '2026-01-01',
  }).expect(201);
  // Not in force yet, so never used.
  await addPrice(setup, {
    skuId: E3,
    unitPriceMonthly: '9999',
    effectiveFrom: '2099-01-01',
  }).expect(201);
}

const terms = (commitment: string, version: number | null, termEnd: string | null = null) => ({
  commitment,
  billingFrequency: 'MONTHLY',
  termEnd,
  noticeDays: 0,
  version,
});

describe('savings estimates (ADR-020)', () => {
  it('claims nothing realizable without terms, and keeps each assessment’s figures', async () => {
    const setup = await connected();
    await pricedTenant(setup);
    const run = await startRun(setup).expect(201);
    // Four spare seats plus four users' licenses, at 1234.5: exact, from the price in force.
    expect(run.body.savings).toEqual({
      currency: 'INR',
      potentialMonthly: '9876.0000',
      realizableNowMonthly: '0',
      realizableAtRenewalMonthly: '0',
      unknownTermsCount: 5,
      unpricedLicenses: 0,
      unconfirmedMonthly: '0',
      unconfirmedCount: 0,
    });
    const found = await estimates(setup, run.body.id);
    expect(found).toEqual([
      unknown('SPE_E3', '4938.0000'),
      unknown('Bob Idle', '1234.5000'),
      unknown('Cy Group', '1234.5000'),
      unknown('Dee Disabled', '1234.5000'),
      unknown('Eve Disabled Active', '1234.5000'),
      // Held from a group too: removing the direct copy frees nothing.
      {
        name: 'Fay Both',
        potential: null,
        realizable: null,
        realization: 'NONE',
        date: null,
        unpriced: 0,
      },
      // Two E3 subscriptions (OPT-007): a review, not a saving.
      {
        name: 'SPE_E3',
        potential: null,
        realizable: null,
        realization: 'NONE',
        date: null,
        unpriced: 0,
      },
      // Missing evidence is not a saving.
      { name: '-', potential: null, realizable: null, realization: null, date: null, unpriced: 0 },
    ]);

    // Terms entered later change later assessments, never this one.
    await putTerms(setup, SUB_E3, terms('MONTHLY', null)).expect(200);
    await putTerms(setup, SUB_E3_LATER, terms('MONTHLY', null)).expect(200);
    expect(await estimates(setup, run.body.id)).toEqual(found);
    const monthly = await startRun(setup).expect(201);
    expect(monthly.body.savings).toMatchObject({
      potentialMonthly: '9876.0000',
      realizableNowMonthly: '9876.0000',
      realizableAtRenewalMonthly: '0',
      unknownTermsCount: 0,
    });
    expect((await estimates(setup, monthly.body.id))[0]).toMatchObject({
      realizable: '4938.0000',
      realization: 'NOW',
      date: null,
    });
  });

  it('blocks any immediate saving under an annual term until it ends (AT-012)', async () => {
    const setup = await connected();
    await pricedTenant(setup);
    await putTerms(setup, SUB_E3, terms('MONTHLY', null)).expect(200);
    await putTerms(setup, SUB_E3_LATER, terms('ANNUAL', null)).expect(200);
    const run = await startRun(setup).expect(201);
    expect(run.body.savings).toMatchObject({
      realizableNowMonthly: '0',
      realizableAtRenewalMonthly: '9876.0000',
      unknownTermsCount: 0,
    });
    // Microsoft's renewal date for the committed subscription.
    expect((await estimates(setup, run.body.id))[0]).toEqual({
      name: 'SPE_E3',
      potential: '4938.0000',
      realizable: '4938.0000',
      realization: 'AT_RENEWAL',
      date: '2027-01-15',
      unpriced: 0,
    });

    // A term end entered in Unyzo overrides Microsoft's date, and the earliest end applies.
    await putTerms(setup, SUB_E3, terms('TRIENNIAL', 1, '2026-12-31')).expect(200);
    const both = await startRun(setup).expect(201);
    expect((await estimates(setup, both.body.id))[0]).toMatchObject({
      realization: 'AT_RENEWAL',
      date: '2026-12-31',
    });
  });

  it('counts a product once for a user who holds it directly and from a group', async () => {
    const setup = await connected();
    await isolateRuns(setup);
    microsoft.setSkus(setup.tenantId, [sku(E3, 'SPE_E3', { enabled: 2, consumed: 2 })]);
    microsoft.setSubscriptions(setup.tenantId, [subscription(SUB_E3, E3, 'SPE_E3')]);
    microsoft.setUsers(setup.tenantId, [
      user(oid(1), 'Idle Twice', [{ skuId: E3 }, { skuId: E3, group: GROUP }]),
      user(oid(2), 'Off Twice', [{ skuId: E3 }, { skuId: E3, group: GROUP }], false),
    ]);
    microsoft.setActivity(setup.tenantId, [
      { userPrincipalName: 'idle.twice@contoso.example' },
      { userPrincipalName: 'off.twice@contoso.example' },
    ]);
    expect((await engine().runOnce()).outcomes).toEqual(['complete']);
    await addPrice(setup, {
      skuId: E3,
      unitPriceMonthly: '100',
      effectiveFrom: '2026-01-01',
    }).expect(201);
    await putTerms(setup, SUB_E3, terms('MONTHLY', null)).expect(200);

    const run = await startRun(setup).expect(201);
    // Microsoft bills one license per user per product, however many ways it's assigned.
    const byRule = Object.fromEntries(
      ((await allRecommendations(setup, run.body.id)) as (Recommendation & Estimate)[]).map((r) => [
        r.ruleCode,
        r.potentialMonthly,
      ]),
    );
    expect(byRule).toMatchObject({ 'OPT-002': '100.0000', 'OPT-003': '100.0000' });
    expect(run.body.savings).toMatchObject({
      potentialMonthly: '200.0000',
      realizableNowMonthly: '200.0000',
    });
  });

  it('counts unpriced licenses instead of guessing their price', async () => {
    const setup = await connected();
    microsoft.setSubscriptions(setup.tenantId, [subscription(SUB_E3, E3, 'SPE_E3')]);
    await assessedTenant(setup);
    await putTerms(setup, SUB_E3, terms('MONTHLY', null)).expect(200);
    const run = await startRun(setup).expect(201);
    expect(run.body.savings).toEqual({
      currency: 'INR',
      potentialMonthly: '0',
      realizableNowMonthly: '0',
      realizableAtRenewalMonthly: '0',
      unknownTermsCount: 0,
      unpricedLicenses: 8,
      unconfirmedMonthly: '0',
      unconfirmedCount: 0,
    });
    expect((await estimates(setup, run.body.id))[0]).toMatchObject({
      potential: null,
      realizable: null,
      realization: 'NOW',
      unpriced: 4,
    });
  });
});

const step = (
  who: Setup | Record<string, string>,
  id: string,
  action: string,
  body: Record<string, unknown>,
) =>
  api()
    .post(`/v1/recommendations/${id}/${action}`)
    .set('connectionId' in who ? headers(who as Setup) : who)
    .send(body);

interface Reviewed {
  id: string;
  status: string;
  version: number;
}

describe('the review workflow (ADR-020)', () => {
  it('moves through review with the version last read, and records every step', async () => {
    const setup = await connected();
    await assessedTenant(setup);
    const run = await startRun(setup).expect(201);
    const found = (await allRecommendations(setup, run.body.id)) as unknown as Reviewed[];
    const bob = found[1] as Reviewed;
    expect(bob).toMatchObject({ status: 'NEW', version: 1 });

    const reviewing = await step(setup, bob.id, 'review', { version: 1 }).expect(200);
    expect(reviewing.body).toMatchObject({ status: 'REVIEW', version: 2, statusNote: null });
    // Two reviewers at once: the second is refused, not silently overwritten.
    const stale = await step(setup, bob.id, 'approve', { version: 1 }).expect(409);
    expect(stale.body.error.code).toBe('VERSION_CONFLICT');
    const noReason = await step(setup, bob.id, 'reject', { version: 2, note: '  ' }).expect(400);
    expect(noReason.body.error.code).toBe('NOTE_REQUIRED');

    const approved = await step(setup, bob.id, 'approve', {
      version: 2,
      note: 'Confirmed with HR: left in August',
    }).expect(200);
    expect(approved.body).toMatchObject({
      status: 'APPROVED',
      version: 3,
      statusNote: 'Confirmed with HR: left in August',
    });
    const backwards = await step(setup, bob.id, 'review', { version: 3 }).expect(409);
    expect(backwards.body.error.code).toBe('INVALID_TRANSITION');
    const applied = await step(setup, bob.id, 'mark-applied', { version: 3 }).expect(200);
    expect(applied.body).toMatchObject({ status: 'APPLIED', version: 4 });
    // Done is final.
    await step(setup, bob.id, 'reopen', { version: 4 }).expect(409);

    // Rejected, then reopened for another look.
    const dee = found[3] as Reviewed;
    await step(setup, dee.id, 'reject', { version: 1, note: 'Legal hold' }).expect(200);
    const reopened = await step(setup, dee.id, 'reopen', { version: 2 }).expect(200);
    expect(reopened.body).toMatchObject({ status: 'REVIEW', version: 3 });

    const { rows: events } = await fixtures.admin.query(
      `SELECT from_status, to_status, note FROM recommendation_status_events
       WHERE recommendation_id = $1 ORDER BY changed_at, id`,
      [bob.id],
    );
    expect(events).toEqual([
      { from_status: 'NEW', to_status: 'REVIEW', note: null },
      { from_status: 'REVIEW', to_status: 'APPROVED', note: 'Confirmed with HR: left in August' },
      { from_status: 'APPROVED', to_status: 'APPLIED', note: null },
    ]);
    const { rows: audits } = await fixtures.admin.query<{ action: string }>(
      `SELECT action, metadata FROM audit_events WHERE target_id = $1 ORDER BY occurred_at, id`,
      [bob.id],
    );
    expect(audits.map((a) => a.action)).toEqual([
      'optimization.recommendation_review',
      'optimization.recommendation_approved',
      'optimization.recommendation_applied',
    ]);
    // The note is kept with the step, never copied into audit metadata.
    expect(JSON.stringify(audits)).not.toContain('HR');

    // The list shows the current state.
    const listed = (await allRecommendations(setup, run.body.id)) as unknown as Reviewed[];
    expect(listed.map((r) => r.status)).toEqual([
      'NEW',
      'APPLIED',
      'NEW',
      'REVIEW',
      'NEW',
      'NEW',
      'NEW',
    ]);
  });

  it('needs approve permission to decide, and stays within the organization', async () => {
    const setup = await connected();
    await assessedTenant(setup);
    const run = await startRun(setup).expect(201);
    const [first] = (await allRecommendations(setup, run.body.id)) as unknown as Reviewed[];
    const id = (first as Reviewed).id;

    const auditor = await memberAs(setup, 'business_auditor');
    await step(auditor, id, 'review', { version: 1 }).expect(403);
    // A license manager may review and record what was done, but not decide.
    const manager = await memberAs(setup, 'license_manager');
    await step(manager, id, 'review', { version: 1 }).expect(200);
    await step(manager, id, 'approve', { version: 2 }).expect(403);
    await step(manager, id, 'reject', { version: 2, note: 'No' }).expect(403);
    const itAdmin = await memberAs(setup, 'business_it_admin');
    await step(itAdmin, id, 'approve', { version: 2 }).expect(403);
    await step(setup, id, 'approve', { version: 2 }).expect(200);
    await step(manager, id, 'mark-applied', { version: 3 }).expect(200);

    const other = await connected();
    await step(other, id, 'reopen', { version: 4 }).expect(404);
    await step(setup, oid(77), 'review', { version: 1 }).expect(404);
    await step(setup, 'not-a-uuid', 'review', { version: 1 }).expect(400);
    await step(setup, id, 'review', { version: 0 }).expect(400);
    await step(setup, id, 'review', { version: 4, note: 'x'.repeat(1001) }).expect(400);
  });
});

// Phase 2 slice 5 (ADR-021): oversized plans, renewals, sign-off and the report export.

/** Office 365 E5 to E3, from Microsoft's published service plans. E3 here is ENTERPRISEPACK. */
const E5_TO_E3 = DOWNGRADE_PAIRS.find(
  (pair) => pair.to.skuId === E3,
) as (typeof DOWNGRADE_PAIRS)[0];
const E5 = E5_TO_E3.from.skuId;
const DEFENDER_P2 = '8e0c0a52-6a6c-4d40-8370-dd62790dcd70';
const PHONE_SYSTEM = '4828c8ec-dc2e-4779-b502-87ac9ce28ab7';
// A premium feature Microsoft adds later, which the catalog doesn't know: it still counts.
const UNKNOWN_FEATURE = 'abababab-0000-4000-8000-000000000001';
const PREMIUM_OFF = [DEFENDER_P2, PHONE_SYSTEM, UNKNOWN_FEATURE];

/** The database's today, so dates are relative to it and the tests don't age. */
async function databaseToday(): Promise<string> {
  const { rows } = await fixtures.admin.query<{ today: string }>(
    'SELECT current_date::text AS today',
  );
  return (rows[0] as { today: string }).today;
}

const inDays = (today: string, days: number) =>
  new Date(Date.parse(`${today}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/**
 * Users on E5 with its premium features in different states. With the default 90 days, Vic is also
 * inactive (OPT-002). Every other user is active, and every seat is assigned.
 */
async function oversizedTenant(setup: Setup) {
  await isolateRuns(setup);
  const today = await databaseToday();
  microsoft.setSkus(setup.tenantId, [
    sku(E5, 'ENTERPRISEPREMIUM', { enabled: 7, consumed: 7 }, [
      // In E3 as well, so never premium.
      [E5_TO_E3.smallerPlanIds[0] as string, 'IN_BOTH'],
      // A newer version of an app E3 also has: ignored, whatever its state.
      [E5_TO_E3.ignoredPlanIds[0] as string, 'IGNORED'],
      [DEFENDER_P2, 'THREAT_INTELLIGENCE'],
      [PHONE_SYSTEM, 'MCOEV'],
      [UNKNOWN_FEATURE, 'SOMETHING_NEW'],
    ]),
  ]);
  microsoft.setSubscriptions(setup.tenantId, [
    subscription(SUB_E3, E5, 'ENTERPRISEPREMIUM', {
      totalLicenses: 7,
      nextLifecycleDateTime: `${inDays(today, 200)}T00:00:00Z`,
    }),
  ]);
  microsoft.setUsers(setup.tenantId, [
    user(oid(1), 'Pat Premium Off', [{ skuId: E5, disabledPlans: PREMIUM_OFF }]),
    // AT-011: one premium feature on, and Unyzo can't see whether it's needed.
    user(oid(2), 'Quin Phone On', [{ skuId: E5, disabledPlans: [DEFENDER_P2, UNKNOWN_FEATURE] }]),
    user(oid(3), 'Rae Unknown On', [{ skuId: E5, disabledPlans: [DEFENDER_P2, PHONE_SYSTEM] }]),
    // Off directly, but on from a group: on.
    user(oid(4), 'Sam Split', [
      { skuId: E5, disabledPlans: PREMIUM_OFF },
      { skuId: E5, group: GROUP, disabledPlans: [DEFENDER_P2, UNKNOWN_FEATURE] },
    ]),
    user(oid(5), 'Tia Group Off', [{ skuId: E5, group: GROUP, disabledPlans: PREMIUM_OFF }]),
    // A disabled account is OPT-003's.
    user(oid(6), 'Uma Disabled', [{ skuId: E5, disabledPlans: PREMIUM_OFF }], false),
    user(oid(7), 'Vic Idle Off', [{ skuId: E5, disabledPlans: PREMIUM_OFF }]),
  ]);
  microsoft.setActivity(setup.tenantId, [
    ...['pat.premium.off', 'quin.phone.on', 'rae.unknown.on', 'sam.split', 'tia.group.off'].map(
      (name) => ({
        userPrincipalName: `${name}@contoso.example`,
        exchange: beforeReport(2),
        // Not mail-only, so OPT-009 leaves OPT-005's cases alone.
        oneDrive: beforeReport(2),
      }),
    ),
    { userPrincipalName: 'uma.disabled@contoso.example', exchange: beforeReport(200) },
    { userPrincipalName: 'vic.idle.off@contoso.example', exchange: beforeReport(120) },
  ]);
  expect((await engine().runOnce()).outcomes).toEqual(['complete']);
}

describe('OPT-005: oversized plans (ADR-021, AT-011)', () => {
  it('suggests the smaller plan only when every premium feature is already off', async () => {
    const setup = await connected();
    await oversizedTenant(setup);
    const run = await startRun(setup).expect(201);
    expect(run.body.ruleVersions).toMatchObject({ 'OPT-005': 1, 'OPT-006': 1, 'OPT-007': 1 });
    const found = await allRecommendations(setup, run.body.id);
    expect(found.map(brief)).toEqual([
      ['OPT-002', 'Vic Idle Off'],
      ['OPT-003', 'Uma Disabled'],
      // Held directly and from a group.
      ['OPT-004', 'Sam Split'],
      ['OPT-005', 'Pat Premium Off'],
      ['OPT-005', 'Tia Group Off'],
      ['OPT-005', 'Vic Idle Off'],
    ]);
    const pat = found.find((r) => r.user?.displayName === 'Pat Premium Off') as Recommendation;
    // Review only, never high confidence (D12).
    expect(pat).toMatchObject({
      confidence: 'MEDIUM',
      risk: 'MEDIUM',
      seats: 1,
      sku: { skuPartNumber: 'ENTERPRISEPREMIUM' },
      blockingReasons: ['CHECK_PREMIUM_FEATURES'],
    });
    expect(pat.evidence).toEqual([
      { label: 'Current plan', value: 'ENTERPRISEPREMIUM' },
      { label: 'Smaller plan', value: E5_TO_E3.to.name },
      {
        label: 'Premium features, all turned off',
        value:
          'Microsoft 365 Phone System, Microsoft Defender for Office 365 (Plan 2), SOMETHING_NEW',
      },
      { label: 'Premium features checked', value: '3' },
    ]);
    const tia = found.find((r) => r.user?.displayName === 'Tia Group Off') as Recommendation;
    expect(tia.blockingReasons).toEqual(['CHECK_PREMIUM_FEATURES', 'INHERITED_FROM_GROUP']);
  });

  it('saves the price difference, never counting an inactive user twice', async () => {
    const setup = await connected();
    await oversizedTenant(setup);
    await addPrice(setup, {
      skuId: E5,
      unitPriceMonthly: '3000',
      effectiveFrom: '2026-01-01',
    }).expect(201);
    const smaller = await addPrice(setup, {
      skuId: E3,
      unitPriceMonthly: '1800.25',
      effectiveFrom: '2026-01-01',
    }).expect(201);
    await putTerms(setup, SUB_E3, terms('MONTHLY', null)).expect(200);

    const byName = (list: Recommendation[]) =>
      Object.fromEntries(
        (list as (Recommendation & Estimate)[]).map((r) => [
          `${r.ruleCode} ${r.user?.displayName}`,
          [r.potentialMonthly, r.realizableMonthly, r.billingRealization, r.unpricedLicenses],
        ]),
      );
    const run = await startRun(setup).expect(201);
    expect(byName(await allRecommendations(setup, run.body.id))).toMatchObject({
      'OPT-005 Pat Premium Off': ['1199.7500', '1199.7500', 'NOW', 0],
      'OPT-005 Tia Group Off': ['1199.7500', '1199.7500', 'NOW', 0],
      // OPT-002 already counts Vic's whole E5: this one would count part of it again.
      'OPT-005 Vic Idle Off': [null, null, 'NONE', 0],
      'OPT-002 Vic Idle Off': ['3000.0000', '3000.0000', 'NOW', 0],
    });
    // Uma's 3000 (OPT-003), Vic's 3000, and two price differences.
    expect(run.body.savings).toMatchObject({
      potentialMonthly: '8399.5000',
      realizableNowMonthly: '8399.5000',
    });

    // Without the smaller plan's price, the difference is unknown: never guessed.
    await api().delete(`/v1/price-book/${smaller.body.id}`).set(headers(setup)).expect(204);
    const unpriced = await startRun(setup).expect(201);
    expect(byName(await allRecommendations(setup, unpriced.body.id))).toMatchObject({
      'OPT-005 Pat Premium Off': [null, null, 'NOW', 1],
    });

    // A smaller plan that costs more saves nothing: never a negative amount.
    await addPrice(setup, {
      skuId: E3,
      unitPriceMonthly: '5000',
      effectiveFrom: '2026-01-01',
    }).expect(201);
    const dearer = await startRun(setup).expect(201);
    expect(byName(await allRecommendations(setup, dearer.body.id))).toMatchObject({
      'OPT-005 Pat Premium Off': ['0.0000', '0.0000', 'NOW', 0],
    });
  });

  it('finds nothing in a snapshot without service plans', async () => {
    const setup = await connected();
    await oversizedTenant(setup);
    // As synced before slice 5: the products' features weren't stored.
    await fixtures.admin.query(
      `UPDATE tenant_skus SET service_plans = '[]' WHERE connection_id = $1`,
      [setup.connectionId],
    );
    const run = await startRun(setup).expect(201);
    expect(run.body.rules.map((r: { ruleCode: string }) => r.ruleCode)).not.toContain('OPT-005');
  });
});

const SUB_EXTRA = '5a5a5a5a-0000-4000-8000-000000000004';
const SUB_NO_DATE = '5a5a5a5a-0000-4000-8000-000000000005';
const SUB_TRIAL = '5a5a5a5a-0000-4000-8000-000000000006';
const SUB_PASSED = '5a5a5a5a-0000-4000-8000-000000000007';

type Who = Setup | Record<string, string>;
const headersOf = (who: Who) => ('connectionId' in who ? headers(who as Setup) : who);

const renewalsOf = (who: Who) => api().get('/v1/renewals').set(headersOf(who));

const decide = (who: Who, setup: Setup, subscriptionId: string, body: Record<string, unknown>) =>
  api()
    .put(`/v1/connections/${setup.connectionId}/subscriptions/${subscriptionId}/renewal-decision`)
    .set(headersOf(who))
    .send(body);

/** Subscriptions renewing at different distances from today, with and without terms. */
async function renewingTenant(setup: Setup) {
  await isolateRuns(setup);
  const today = await databaseToday();
  const at = (days: number) => `${inDays(today, days)}T00:00:00Z`;
  microsoft.setSkus(setup.tenantId, [
    sku(E3, 'SPE_E3', { enabled: 15, consumed: 12 }),
    sku(VISIO, 'VISIOCLIENT', { enabled: 3, consumed: 3 }),
  ]);
  microsoft.setSubscriptions(setup.tenantId, [
    subscription(SUB_E3, E3, 'SPE_E3', { totalLicenses: 10, nextLifecycleDateTime: at(20) }),
    subscription(SUB_E3_LATER, E3, 'SPE_E3', { totalLicenses: 5, nextLifecycleDateTime: at(200) }),
    subscription(SUB_VISIO, VISIO, 'VISIOCLIENT', {
      totalLicenses: 3,
      nextLifecycleDateTime: at(60),
    }),
    // Renews beyond 90 days, but its notice period brings the deadline close.
    subscription(SUB_EXTRA, oid(91), 'EXTRA_PLAN', {
      totalLicenses: 4,
      nextLifecycleDateTime: at(100),
    }),
    // Renews in 5 days, with 30 days' notice: too late to change.
    subscription(SUB_PASSED, oid(95), 'PASSED_PLAN', {
      totalLicenses: 2,
      nextLifecycleDateTime: at(5),
    }),
    subscription(SUB_NO_DATE, oid(92), 'NO_DATE_PLAN', { nextLifecycleDateTime: null }),
    // A trial renews nothing.
    subscription(SUB_TRIAL, oid(93), 'TRIAL_PLAN', { isTrial: true, nextLifecycleDateTime: at(5) }),
  ]);
  microsoft.setUsers(setup.tenantId, []);
  expect((await engine().runOnce()).outcomes).toEqual(['complete']);
  await putTerms(setup, SUB_E3, { ...terms('MONTHLY', null), noticeDays: 10 }).expect(200);
  await putTerms(setup, SUB_EXTRA, { ...terms('ANNUAL', null), noticeDays: 75 }).expect(200);
  await putTerms(setup, SUB_PASSED, { ...terms('ANNUAL', null), noticeDays: 30 }).expect(200);
  await addPrice(setup, {
    skuId: E3,
    unitPriceMonthly: '100.5',
    effectiveFrom: '2026-01-01',
  }).expect(201);
  return today;
}

describe('renewals (ADR-021, OPT-006, OPT-007)', () => {
  it('lists billed subscriptions by notice deadline, with dates never guessed', async () => {
    const setup = await connected();
    const today = await renewingTenant(setup);
    const pipeline = await renewalsOf(setup).expect(200);
    expect(pipeline.body).toMatchObject({ currency: 'INR', today });
    expect(
      pipeline.body.data.map((r: Record<string, unknown>) => [
        r.skuPartNumber,
        r.renewsOn,
        r.decideBy,
        r.daysToDecide,
        r.stage,
      ]),
    ).toEqual([
      ['PASSED_PLAN', inDays(today, 5), inDays(today, -25), -25, 'NOTICE_PASSED'],
      ['SPE_E3', inDays(today, 20), inDays(today, 10), 10, 'DECIDE_SOON'],
      ['EXTRA_PLAN', inDays(today, 100), inDays(today, 25), 25, 'DECIDE_SOON'],
      ['VISIOCLIENT', inDays(today, 60), inDays(today, 60), 60, 'UPCOMING'],
      ['SPE_E3', inDays(today, 200), inDays(today, 200), 200, 'LATER'],
      ['NO_DATE_PLAN', null, null, null, 'NO_DATE'],
    ]);
    expect(pipeline.body.data[1]).toMatchObject({
      connectionId: setup.connectionId,
      subscriptionId: SUB_E3,
      totalLicenses: 10,
      assignedLicenses: 12,
      commitment: 'MONTHLY',
      unitPriceMonthly: '100.5000',
      monthlyCost: '1005.0000',
      decision: null,
    });
    expect(pipeline.body.data[3]).toMatchObject({ commitment: null, monthlyCost: null });
  });

  it('reminds of each renewal in the window, and flags duplicate subscriptions', async () => {
    const setup = await connected();
    const today = await renewingTenant(setup);
    const run = await startRun(setup).expect(201);
    const found = (await allRecommendations(setup, run.body.id)).filter((r) =>
      ['OPT-006', 'OPT-007'].includes(r.ruleCode),
    ) as (Recommendation & Estimate & { subscriptionId: string | null })[];
    expect(found.map((r) => [r.ruleCode, r.sku?.skuPartNumber ?? null, r.subscriptionId])).toEqual([
      // Not in the licenses Microsoft listed, so no product name from the snapshot.
      ['OPT-006', null, SUB_PASSED],
      ['OPT-006', 'SPE_E3', SUB_E3],
      // Not in the licenses Microsoft listed, so no product name from the snapshot.
      ['OPT-006', null, SUB_EXTRA],
      ['OPT-006', 'VISIOCLIENT', SUB_VISIO],
      ['OPT-007', 'SPE_E3', null],
    ]);
    const [passed, e3, extra, visio, duplicate] = found;
    // The deadline has passed: the term renews as it is unless someone acts now.
    expect(passed).toMatchObject({ risk: 'HIGH' });
    expect(passed?.evidence).toContainEqual({
      label: 'Decide by',
      value: `${inDays(today, -25)} (passed)`,
    });
    // Ten days to decide: urgent. Terms entered: a known date.
    expect(e3).toMatchObject({ confidence: 'HIGH', risk: 'HIGH', seats: 10 });
    expect(e3?.evidence).toEqual(
      expect.arrayContaining([
        { label: 'Decide by', value: inDays(today, 10) },
        { label: 'Commitment', value: 'MONTHLY' },
        { label: 'Licenses assigned, for this product', value: '12' },
      ]),
    );
    expect(extra).toMatchObject({ confidence: 'HIGH', risk: 'MEDIUM' });
    // Only Microsoft's date: less sure.
    expect(visio).toMatchObject({ confidence: 'MEDIUM', risk: 'MEDIUM' });
    expect(visio?.evidence).toContainEqual({ label: 'Commitment', value: 'Not entered' });
    expect(duplicate).toMatchObject({
      confidence: 'LOW',
      seats: 15,
      blockingReasons: ['CHECK_COTERMINATION_AND_PRICING'],
    });
    // Reminders and reviews, never savings.
    for (const r of found) {
      expect(r).toMatchObject({ potentialMonthly: null, billingRealization: 'NONE' });
    }
  });

  it('records a renewal decision from the version last read, audited without its note', async () => {
    const setup = await connected();
    await renewingTenant(setup);
    const missing = await decide(setup, setup, SUB_E3, {
      decision: 'REDUCE',
      targetLicenses: null,
      version: null,
    }).expect(400);
    expect(missing.body.error.code).toBe('VALIDATION_FAILED');
    await decide(setup, setup, SUB_E3, {
      decision: 'RENEW',
      targetLicenses: 3,
      version: null,
    }).expect(400);

    const first = await decide(setup, setup, SUB_E3, {
      decision: 'REDUCE',
      targetLicenses: 8,
      note: 'Two leavers in December',
      version: null,
    }).expect(200);
    expect(first.body).toMatchObject({
      decision: 'REDUCE',
      targetLicenses: 8,
      note: 'Two leavers in December',
      version: 1,
    });
    const stale = await decide(setup, setup, SUB_E3, {
      decision: 'CANCEL',
      targetLicenses: null,
      version: null,
    }).expect(409);
    expect(stale.body.error.code).toBe('VERSION_CONFLICT');
    await decide(setup, setup, SUB_E3, {
      decision: 'RENEW',
      targetLicenses: null,
      version: 1,
    }).expect(200);

    const pipeline = await renewalsOf(setup).expect(200);
    const e3Row = pipeline.body.data.find(
      (r: { subscriptionId: string }) => r.subscriptionId === SUB_E3,
    );
    expect(e3Row.decision).toMatchObject({
      decision: 'RENEW',
      note: null,
      version: 2,
    });
    const { rows: audits } = await fixtures.admin.query<{ action: string; metadata: unknown }>(
      `SELECT action, metadata FROM audit_events
       WHERE target_id = $1 AND action LIKE 'renewal.%' ORDER BY occurred_at, id`,
      [SUB_E3],
    );
    expect(audits.map((a) => a.action)).toEqual([
      'renewal.decision_recorded',
      'renewal.decision_recorded',
    ]);
    expect(audits[0]?.metadata).toMatchObject({
      decision: 'REDUCE',
      targetLicenses: 8,
      hasNote: true,
    });
    expect(JSON.stringify(audits)).not.toContain('leavers');
  });

  it('needs renewal.manage to decide, and stays within the organization', async () => {
    const setup = await connected();
    await renewingTenant(setup);
    const body = { decision: 'CANCEL', targetLicenses: null, version: null };
    const auditor = await memberAs(setup, 'business_auditor');
    await renewalsOf(auditor).expect(200);
    await decide(auditor, setup, SUB_E3, body).expect(403);
    const itAdmin = await memberAs(setup, 'business_it_admin');
    await renewalsOf(itAdmin).expect(403);

    const other = await connected();
    expect((await renewalsOf(other).expect(200)).body.data).toEqual([]);
    await decide(other, setup, SUB_E3, body).expect(404);
    // Not a subscription in the last sync, or not an ID at all.
    await decide(setup, setup, oid(94), body).expect(404);
    await decide(setup, setup, 'not-a-guid', body).expect(400);
  });
});

const signOff = (who: Who, runId: string) =>
  api().post(`/v1/optimization-runs/${runId}/sign-off`).set(headersOf(who));

describe('sign-off and the report export (ADR-021, D15, D16)', () => {
  it('signs off only once everything is decided, then locks the decisions', async () => {
    const setup = await connected();
    await assessedTenant(setup);
    const run = await startRun(setup).expect(201);
    expect(run.body).toMatchObject({ undecidedCount: 7, signOff: null });
    const early = await signOff(setup, run.body.id).expect(409);
    expect(early.body.error.code).toBe('NOT_READY');

    const found = (await allRecommendations(setup, run.body.id)) as unknown as Reviewed[];
    const [first, ...rest] = found as [Reviewed, ...Reviewed[]];
    await step(setup, first.id, 'reject', { version: 1, note: 'Seats needed for hires' }).expect(
      200,
    );
    for (const r of rest) await step(setup, r.id, 'approve', { version: 1 }).expect(200);

    const manager = await memberAs(setup, 'license_manager');
    await signOff(manager, run.body.id).expect(403);
    const signed = await signOff(setup, run.body.id).expect(200);
    expect(signed.body).toMatchObject({
      undecidedCount: 0,
      signOff: {
        signedOffBy: { userId: expect.any(String) },
        potentialMonthly: '0',
        approved: 6,
        rejected: 1,
        applied: 0,
      },
    });
    const again = await signOff(setup, run.body.id).expect(409);
    expect(again.body.error.code).toBe('SIGNED_OFF');

    // Locked: no reopening. Approved items can still be marked done.
    const reopen = await step(setup, first.id, 'reopen', { version: 2 }).expect(409);
    expect(reopen.body.error.code).toBe('SIGNED_OFF');
    await step(setup, (rest[0] as Reviewed).id, 'mark-applied', { version: 2 }).expect(200);
    const after = await api()
      .get(`/v1/optimization-runs/${run.body.id}`)
      .set(headers(setup))
      .expect(200);
    // The totals stay as signed.
    expect(after.body.signOff).toMatchObject({ approved: 6, applied: 0 });

    const { rows: audits } = await fixtures.admin.query<{ metadata: unknown }>(
      `SELECT metadata FROM audit_events
       WHERE target_id = $1 AND action = 'optimization.run_signed_off'`,
      [run.body.id],
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]?.metadata).toMatchObject({ approved: 6, rejected: 1, currency: 'INR' });

    const other = await connected();
    await signOff(other, run.body.id).expect(404);
  });

  it('exports the recommendations as CSV, audited, within the organization', async () => {
    const setup = await connected();
    await assessedTenant(setup);
    const run = await startRun(setup).expect(201);
    const auditor = await memberAs(setup, 'business_auditor');
    const file = await api()
      .get(`/v1/optimization-runs/${run.body.id}/exports/recommendations`)
      .set(auditor)
      .buffer(true)
      .parse((res, done) => {
        let text = '';
        res.on('data', (chunk: Buffer) => (text += chunk.toString('utf8')));
        res.on('end', () => done(null, text));
      })
      .expect(200);
    expect(file.headers['content-type']).toContain('text/csv');
    expect(file.headers['cache-control']).toBe('no-store');
    const lines = (file.body as string).trimEnd().split('\r\n');
    expect(lines[0]?.charCodeAt(0)).toBe(0xfeff);
    expect(lines[0]?.slice(1)).toMatch(/^Rule,Rule version,Status,User,/);
    expect(lines).toHaveLength(8);
    // OPT-002 is about a user, so no product or subscription column.
    expect(lines[2]).toContain(
      'OPT-002,1,NEW,Bob Idle,bob.idle@contoso.example,,,1,MEDIUM,MEDIUM,INR',
    );
    const { rows } = await fixtures.admin.query(
      `SELECT metadata FROM audit_events
       WHERE target_id = $1 AND action = 'optimization.exported'`,
      [run.body.id],
    );
    expect(rows).toEqual([{ metadata: { export: 'recommendations', rows: 7 } }]);

    const other = await connected();
    await api()
      .get(`/v1/optimization-runs/${run.body.id}/exports/recommendations`)
      .set(headers(other))
      .expect(404);
  });
});

// OPT-009 (ADR-022): premium plans used only for mail.

const BUSINESS_PREMIUM = 'cbdc14ab-d96c-4c30-b9f4-6ada7cdc1d46';
const OFFICE_E1 = '18181a46-0d4e-45cd-891e-60aabd171b4e';

/**
 * Users on premium plans with different usage. With the default 90-day window: Mo, Tess, Old Files
 * and Gail are mail-only. Fin uses OneDrive, Dora is disabled, Ivy is inactive and Val has no premium
 * plan.
 */
async function mailOnlyTenant(setup: Setup) {
  await isolateRuns(setup);
  microsoft.setSkus(setup.tenantId, [
    sku(E3, 'ENTERPRISEPACK', { enabled: 7, consumed: 7 }),
    sku(BUSINESS_PREMIUM, 'SPB', { enabled: 1, consumed: 1 }),
    sku(VISIO, 'VISIOCLIENT', { enabled: 1, consumed: 1 }),
  ]);
  microsoft.setUsers(setup.tenantId, [
    user(oid(1), 'Mo Mail Only', [{ skuId: E3 }]),
    user(oid(2), 'Tess Teams Too', [{ skuId: BUSINESS_PREMIUM }]),
    user(oid(3), 'Fin Files', [{ skuId: E3 }]),
    user(oid(4), 'Old Files', [{ skuId: E3 }]),
    user(oid(5), 'Gail Group', [{ skuId: E3, group: GROUP }]),
    user(oid(6), 'Dora Disabled', [{ skuId: E3 }], false),
    user(oid(7), 'Ivy Idle', [{ skuId: E3 }]),
    user(oid(8), 'Val Visio', [{ skuId: VISIO }]),
    user(oid(9), 'Mel Older Mail', [{ skuId: E3 }]),
  ]);
  microsoft.setActivity(setup.tenantId, [
    { userPrincipalName: 'mo.mail.only@contoso.example', exchange: beforeReport(3) },
    {
      userPrincipalName: 'tess.teams.too@contoso.example',
      exchange: beforeReport(2),
      teams: beforeReport(1),
    },
    {
      userPrincipalName: 'fin.files@contoso.example',
      exchange: beforeReport(2),
      oneDrive: beforeReport(10),
    },
    // SharePoint 120 days ago: outside a 90-day window, inside a 150-day one.
    {
      userPrincipalName: 'old.files@contoso.example',
      exchange: beforeReport(2),
      sharePoint: beforeReport(120),
    },
    { userPrincipalName: 'gail.group@contoso.example', exchange: beforeReport(5) },
    { userPrincipalName: 'dora.disabled@contoso.example', exchange: beforeReport(2) },
    { userPrincipalName: 'ivy.idle@contoso.example', exchange: beforeReport(120) },
    { userPrincipalName: 'val.visio@contoso.example', exchange: beforeReport(2) },
    { userPrincipalName: 'mel.older.mail@contoso.example', exchange: beforeReport(45) },
  ]);
  expect((await engine().runOnce()).outcomes).toEqual(['complete']);
}

const policyOf = (setup: Setup) => api().get('/v1/optimization-policy').set(headers(setup));
const putPolicy = (setup: Setup, body: Record<string, unknown>) =>
  api().put('/v1/optimization-policy').set(headers(setup)).send(body);

describe('OPT-009: premium plans used only for mail (ADR-022)', () => {
  it('flags mail-only users on premium plans, and leaves alone what other rules cover', async () => {
    const setup = await connected();
    await mailOnlyTenant(setup);
    const run = await startRun(setup).expect(201);
    expect(run.body).toMatchObject({ mailOnlyDays: 90, ruleVersions: { 'OPT-009': 1 } });
    const found = await allRecommendations(setup, run.body.id);
    expect(found.filter((r) => r.ruleCode === 'OPT-009').map(brief)).toEqual([
      ['OPT-009', 'Gail Group'],
      ['OPT-009', 'Mel Older Mail'],
      ['OPT-009', 'Mo Mail Only'],
      ['OPT-009', 'Old Files'],
      ['OPT-009', 'Tess Teams Too'],
    ]);
    // Dora and Ivy are their own rules' cases.
    expect(found.filter((r) => r.ruleCode !== 'OPT-009').map(brief)).toEqual([
      ['OPT-002', 'Ivy Idle'],
      ['OPT-003', 'Dora Disabled'],
    ]);
    const mo = found.find((r) => r.user?.displayName === 'Mo Mail Only') as Recommendation;
    expect(mo).toMatchObject({
      confidence: 'LOW',
      risk: 'HIGH',
      seats: 1,
      sku: { skuPartNumber: 'ENTERPRISEPACK' },
      blockingReasons: ['CHECK_WHAT_REPORTS_CANNOT_SEE'],
    });
    expect(mo.evidence).toEqual([
      { label: 'Current plan', value: 'ENTERPRISEPACK' },
      { label: 'Smaller plan', value: 'Office 365 E1' },
      { label: 'Mail last used', value: beforeReport(3) },
      { label: 'Teams last used', value: 'Not in the report' },
      { label: 'No activity in the window', value: 'OneDrive, SharePoint, Viva Engage, Skype' },
      { label: 'Window', value: '90 days' },
      { label: 'Report date', value: microsoft.reportRefreshDate },
    ]);
    const tess = found.find((r) => r.user?.displayName === 'Tess Teams Too') as Recommendation;
    expect(tess.evidence).toContainEqual({
      label: 'Smaller plan',
      value: 'Microsoft 365 Business Basic',
    });
    const gail = found.find((r) => r.user?.displayName === 'Gail Group') as Recommendation;
    expect(gail.blockingReasons).toEqual(['CHECK_WHAT_REPORTS_CANNOT_SEE', 'INHERITED_FROM_GROUP']);

    // A usage report more than a week old can't show who only uses mail (DON'T 09).
    await fixtures.admin.query(
      `UPDATE sync_runs SET activity_report_date = current_date - 30
       WHERE connection_id = $1 AND status = 'COMPLETE'`,
      [setup.connectionId],
    );
    const stale = await startRun(setup).expect(201);
    const rules = stale.body.rules.map((r: { ruleCode: string }) => r.ruleCode);
    expect(rules).not.toContain('OPT-009');
    expect(rules).toContain('OPT-008');
  });

  it('shows a possible saving needing confirmation, never in the headline totals', async () => {
    const setup = await connected();
    await mailOnlyTenant(setup);
    await addPrice(setup, {
      skuId: E3,
      unitPriceMonthly: '2000',
      effectiveFrom: '2026-01-01',
    }).expect(201);
    await addPrice(setup, {
      skuId: OFFICE_E1,
      unitPriceMonthly: '800.5',
      effectiveFrom: '2026-01-01',
    }).expect(201);
    await addPrice(setup, {
      skuId: BUSINESS_PREMIUM,
      unitPriceMonthly: '1800',
      effectiveFrom: '2026-01-01',
    }).expect(201);
    const run = await startRun(setup).expect(201);
    const byName = Object.fromEntries(
      ((await allRecommendations(setup, run.body.id)) as (Recommendation & Estimate)[]).map((r) => [
        `${r.ruleCode} ${r.user?.displayName}`,
        [r.potentialMonthly, r.realizableMonthly, r.billingRealization, r.unpricedLicenses],
      ]),
    );
    expect(byName).toMatchObject({
      'OPT-009 Mo Mail Only': ['1199.5000', null, 'UNCONFIRMED', 0],
      // Business Basic has no price: unknown, never guessed.
      'OPT-009 Tess Teams Too': [null, null, 'UNCONFIRMED', 1],
    });
    // The headline is only Ivy and Dora (OPT-002, OPT-003). OPT-009 is its own line.
    expect(run.body.savings).toMatchObject({
      potentialMonthly: '4000.0000',
      unpricedLicenses: 0,
      unconfirmedMonthly: '4798.0000',
      unconfirmedCount: 5,
    });

    // A smaller plan that costs more saves nothing: never a negative amount.
    await addPrice(setup, {
      skuId: OFFICE_E1,
      unitPriceMonthly: '2500',
      effectiveFrom: '2026-02-01',
    }).expect(201);
    const dearer = await startRun(setup).expect(201);
    const mo = (
      (await allRecommendations(setup, dearer.body.id, '?ruleCode=OPT-009')) as (Recommendation &
        Estimate)[]
    ).find((r) => r.user?.displayName === 'Mo Mail Only');
    expect(mo?.potentialMonthly).toBe('0.0000');
  });

  it('uses the organization’s own window when set, else the platform default', async () => {
    const setup = await connected();
    await mailOnlyTenant(setup);
    const policy = (await policyOf(setup).expect(200)).body;
    expect(policy).toMatchObject({ mailOnlyDays: 90, mailOnlyDaysOverride: null });

    // 150 days: Old Files' SharePoint use 120 days ago now counts.
    const saved = await putPolicy(setup, {
      inactiveDays: 90,
      mailOnlyDaysOverride: 150,
      version: null,
    }).expect(200);
    expect(saved.body).toMatchObject({ mailOnlyDays: 150, mailOnlyDaysOverride: 150, version: 1 });
    await putPolicy(setup, { inactiveDays: 90, mailOnlyDaysOverride: 13, version: 1 }).expect(400);
    await putPolicy(setup, { inactiveDays: 90, mailOnlyDaysOverride: 181, version: 1 }).expect(400);
    const wider = await startRun(setup).expect(201);
    expect(wider.body.mailOnlyDays).toBe(150);
    const names = (await allRecommendations(setup, wider.body.id, '?ruleCode=OPT-009')).map(
      (r) => r.user?.displayName,
    );
    expect(names).toEqual(['Gail Group', 'Mel Older Mail', 'Mo Mail Only', 'Tess Teams Too']);

    // 30 days: Mel's mail, 45 days ago, is outside the window.
    await putPolicy(setup, { inactiveDays: 90, mailOnlyDaysOverride: 30, version: 1 }).expect(200);
    const narrow = await startRun(setup).expect(201);
    expect(
      (await allRecommendations(setup, narrow.body.id, '?ruleCode=OPT-009')).map(
        (r) => r.user?.displayName,
      ),
    ).toEqual(['Gail Group', 'Mo Mail Only', 'Old Files', 'Tess Teams Too']);
    const { rows } = await fixtures.admin.query<{ metadata: Record<string, unknown> }>(
      `SELECT metadata FROM audit_events
       WHERE organization_id = $1 AND action = 'optimization.policy_updated'
       ORDER BY occurred_at, id`,
      [setup.organizationId],
    );
    expect(rows.map((r) => r.metadata)).toEqual([
      expect.objectContaining({ mailOnlyDaysOverride: 150, previousMailOnlyDaysOverride: null }),
      expect.objectContaining({ mailOnlyDaysOverride: 30, previousMailOnlyDaysOverride: 150 }),
    ]);

    // Back to the platform default.
    const reset = await putPolicy(setup, {
      inactiveDays: 90,
      mailOnlyDaysOverride: null,
      version: 2,
    }).expect(200);
    expect(reset.body).toMatchObject({ mailOnlyDays: 90, mailOnlyDaysOverride: null });
  });

  it('lets only Unyzo’s operators change the platform default, audited', async () => {
    const setup = await connected();
    await mailOnlyTenant(setup);
    const operator = await fixtures.user('Platform operator');
    await grantPlatformRole(testEnv.adminDatabaseUrl, {
      userId: operator.id,
      roleCode: 'platform_admin',
      operator: 'test',
    });
    const { token } = await app.get(SessionsService).create(operator.id, {
      issuer: 'urn:unyzo:dev',
      subject: operator.subject,
    });
    const asOperator = { authorization: `Bearer ${token}` };
    const settings = (
      await api().get('/v1/platform/optimization-settings').set(asOperator).expect(200)
    ).body;
    expect(settings).toMatchObject({ mailOnlyDays: 90 });

    // An organization owner isn't a platform operator.
    await api()
      .put('/v1/platform/optimization-settings')
      .set(headers(setup))
      .send({ mailOnlyDays: 30, version: settings.version })
      .expect(403);

    try {
      const changed = await api()
        .put('/v1/platform/optimization-settings')
        .set(asOperator)
        .send({ mailOnlyDays: 30, version: settings.version })
        .expect(200);
      expect(changed.body).toMatchObject({ mailOnlyDays: 30, version: settings.version + 1 });
      await api()
        .put('/v1/platform/optimization-settings')
        .set(asOperator)
        .send({ mailOnlyDays: 60, version: settings.version })
        .expect(409);

      // An organization without its own window follows the new default.
      expect((await policyOf(setup).expect(200)).body).toMatchObject({
        mailOnlyDays: 30,
        platformMailOnlyDays: 30,
      });
      const run = await startRun(setup).expect(201);
      expect(run.body.mailOnlyDays).toBe(30);
      const { rows } = await fixtures.admin.query<{ metadata: unknown }>(
        `SELECT metadata FROM platform_audit_events
         WHERE action = 'platform.optimization_settings.changed' AND actor_user_id = $1`,
        [operator.id],
      );
      expect(rows).toEqual([
        { metadata: { mailOnlyDays: 30, previousMailOnlyDays: 90, version: settings.version + 1 } },
      ]);
    } finally {
      // The default is shared by every test: put it back.
      await fixtures.admin.query('UPDATE platform_optimization_settings SET mail_only_days = 90');
    }
  });
});
