import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { createApp, loadConfig } from '@unyzo/api';
import { InventorySyncEngine, queueSync } from '@unyzo/inventory';
import { GraphClient } from '@unyzo/microsoft-graph';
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
