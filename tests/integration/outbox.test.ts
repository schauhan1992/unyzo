import { auditEvents, organizations } from '@unyzo/database';
import {
  enqueueOutboxEvent,
  OutboxDispatcher,
  PermanentEventError,
  type OutboxHandler,
} from '@unyzo/outbox';
import { trustTenantContext, withTenantTransaction } from '@unyzo/tenancy';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { testEnv } from '../support/env.js';
import { appPool, Fixtures, uuidSequence, type TestUser } from '../support/fixtures.js';

const fixtures = new Fixtures(uuidSequence('f0000000'));
let app: pg.Pool;
let worker: pg.Pool;
let orgA: string;
let orgB: string;
let userA: TestUser;

/** A handler with a real database effect: it writes an audit event in the event's tenant. */
function recordingHandler(calls: string[]): OutboxHandler {
  return async (db, event) => {
    calls.push(event.id);
    await db.insert(auditEvents).values({
      id: randomUUID(),
      organizationId: event.organizationId,
      action: 'test.outbox.handled',
      outcome: 'ALLOWED',
      targetId: event.id,
      correlationId: `outbox-${event.id}`,
    });
  };
}

function dispatcher(handlers: Record<string, OutboxHandler>, options = {}) {
  return new OutboxDispatcher({ workerPool: worker, appPool: app, handlers, ...options });
}

async function enqueue(organizationId: string, type = 'test.thing_happened', key?: string) {
  await withTenantTransaction(app, trustTenantContext(organizationId, userA.id), (db) =>
    enqueueOutboxEvent(db, organizationId, {
      type,
      payload: { ref: 'x' },
      ...(key ? { deduplicationKey: key } : {}),
    }),
  );
  const { rows } = await fixtures.admin.query<{ id: string }>(
    'SELECT id FROM outbox_events WHERE organization_id = $1 ORDER BY created_at DESC LIMIT 1',
    [organizationId],
  );
  return rows[0]?.id ?? '';
}

async function event(id: string) {
  const { rows } = await fixtures.admin.query<{
    status: string;
    attempts: number;
    last_error: string | null;
    due_in_future: boolean;
  }>(
    `SELECT status, attempts, last_error, available_at > now() AS due_in_future
     FROM outbox_events WHERE id = $1`,
    [id],
  );
  return rows[0];
}

const effects = async (eventId: string) =>
  (
    await fixtures.admin.query(
      `SELECT 1 FROM audit_events WHERE action = 'test.outbox.handled' AND target_id = $1`,
      [eventId],
    )
  ).rowCount;

/** Makes an event due now, as if its retry delay or lease had passed. */
const makeDue = (id: string) =>
  fixtures.admin.query(
    `UPDATE outbox_events SET available_at = now() - interval '1 second',
       locked_until = CASE WHEN locked_until IS NULL THEN NULL ELSE now() - interval '1 second' END
     WHERE id = $1`,
    [id],
  );

beforeAll(async () => {
  app = appPool();
  worker = new pg.Pool({ connectionString: testEnv.workerUrl, max: 4 });
  orgA = await fixtures.organization('BUSINESS', 'Outbox A');
  orgB = await fixtures.organization('BUSINESS', 'Outbox B');
  userA = await fixtures.user('Outbox user');
  await fixtures.member(orgA, userA.id, 'business_owner');
});

// Each test starts with no pending events, so that dispatchers only see their own.
beforeEach(async () => {
  await fixtures.admin.query(`UPDATE outbox_events SET status = 'DEAD' WHERE status = 'PENDING'`);
});

afterAll(async () => {
  await Promise.all([app.end(), worker.end()]);
  await fixtures.close();
});

describe('recording events', () => {
  it('commits an event only with the change that caused it', async () => {
    const before = await fixtures.admin.query('SELECT count(*) FROM outbox_events');
    await expect(
      withTenantTransaction(app, trustTenantContext(orgA, userA.id), async (db) => {
        await enqueueOutboxEvent(db, orgA, { type: 'test.rolled_back' });
        throw new Error('the change failed');
      }),
    ).rejects.toThrow('the change failed');
    const after = await fixtures.admin.query('SELECT count(*) FROM outbox_events');
    expect(after.rows[0].count).toBe(before.rows[0].count);
  });

  it('cannot record an event for another organization', async () => {
    await expect(
      withTenantTransaction(app, trustTenantContext(orgA, userA.id), (db) =>
        enqueueOutboxEvent(db, orgB, { type: 'test.cross_tenant' }),
      ),
    ).rejects.toMatchObject({ cause: { code: '42501' } });
  });

  it('ignores a repeat with the same deduplication key', async () => {
    const key = `dedupe-${randomUUID()}`;
    await enqueue(orgA, 'test.deduplicated', key);
    await enqueue(orgA, 'test.deduplicated', key);
    const { rows } = await fixtures.admin.query(
      'SELECT 1 FROM outbox_events WHERE deduplication_key = $1',
      [key],
    );
    expect(rows).toHaveLength(1);
  });

  it('rejects malformed event types', async () => {
    await expect(enqueue(orgA, 'NotDotted')).rejects.toBeDefined();
  });
});

describe('the worker role', () => {
  it('cannot bypass row-level security', async () => {
    const { rows } = await worker.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
      'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user',
    );
    expect(rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
  });

  it.each([
    ['organizations', 'SELECT'],
    ['users', 'SELECT'],
    ['audit_events', 'SELECT'],
    ['sessions', 'SELECT'],
    ['outbox_deliveries', 'SELECT'],
    ['outbox_events', 'INSERT'],
  ])('has no access to %s (%s)', async (table, privilege) => {
    const { rows } = await fixtures.admin.query<{ allowed: boolean }>(
      `SELECT has_table_privilege('unyzo_worker', $1, $2) AS allowed`,
      [table, privilege],
    );
    expect(rows[0]?.allowed).toBe(false);
  });

  it('cannot change what an event says, only its delivery state', async () => {
    const { rows } = await fixtures.admin.query<{
      payload: boolean;
      org: boolean;
      status: boolean;
    }>(
      `SELECT has_column_privilege('unyzo_worker', 'outbox_events', 'payload', 'UPDATE') AS payload,
              has_column_privilege('unyzo_worker', 'outbox_events', 'organization_id', 'UPDATE') AS org,
              has_column_privilege('unyzo_worker', 'outbox_events', 'status', 'UPDATE') AS status`,
    );
    expect(rows[0]).toEqual({ payload: false, org: false, status: true });
  });

  it('is the only role that can see every organization’s events', async () => {
    await enqueue(orgA);
    await enqueue(orgB);
    const asApp = await app.query('SELECT 1 FROM outbox_events');
    expect(asApp.rows).toEqual([]);
    const asTenant = await withTenantTransaction(app, trustTenantContext(orgA, userA.id), (db) =>
      db.execute(sql`SELECT organization_id FROM outbox_events`),
    );
    expect(new Set(asTenant.rows.map((row) => row['organization_id']))).toEqual(new Set([orgA]));
  });
});

describe('delivering events', () => {
  it('runs the handler once, inside the event’s own organization', async () => {
    const seen: string[][] = [];
    const id = await enqueue(orgA);
    const result = await dispatcher({
      'test.thing_happened': async (db) => {
        seen.push((await db.select({ id: organizations.id }).from(organizations)).map((r) => r.id));
      },
    }).dispatchOnce();
    expect(result.outcomes).toEqual(['delivered']);
    expect(seen).toEqual([[orgA]]);
    expect(await event(id)).toMatchObject({ status: 'DELIVERED', attempts: 1 });
  });

  it('AT-024: does not apply effects twice when an event is replayed', async () => {
    const calls: string[] = [];
    const id = await enqueue(orgA);
    const handlers = { 'test.thing_happened': recordingHandler(calls) };
    await dispatcher(handlers).dispatchOnce();
    // As if the worker crashed after committing the effects but before marking the event.
    await fixtures.admin.query(
      `UPDATE outbox_events SET status = 'PENDING', delivered_at = NULL WHERE id = $1`,
      [id],
    );
    const replay = await dispatcher(handlers).dispatchOnce();
    expect(replay.outcomes).toEqual(['duplicate']);
    expect(calls).toEqual([id]);
    expect(await effects(id)).toBe(1);
    expect((await event(id))?.status).toBe('DELIVERED');
  });

  it('AT-020: resumes after a worker crashes mid-event, once its lease expires', async () => {
    const calls: string[] = [];
    const id = await enqueue(orgA);
    const crashed = dispatcher({}, { leaseMs: 60_000 });
    const [claimed] = await crashed.claim();
    expect(claimed?.id).toBe(id);

    const other = dispatcher({ 'test.thing_happened': recordingHandler(calls) });
    expect((await other.dispatchOnce()).claimed).toBe(0);
    await makeDue(id);
    expect((await other.dispatchOnce()).outcomes).toEqual(['delivered']);
    expect(await event(id)).toMatchObject({ status: 'DELIVERED', attempts: 2 });
  });

  it('stops an older worker without the handler from marking a delivered event dead', async () => {
    // For example, during a deployment where one worker still runs the previous version.
    const id = await enqueue(orgA);
    const outdated = dispatcher({});
    const [stale] = await outdated.claim();
    await makeDue(id);
    await dispatcher({ 'test.thing_happened': recordingHandler([]) }).dispatchOnce();

    if (!stale) throw new Error('expected a claimed event');
    await outdated.process(stale);
    expect(await event(id)).toMatchObject({ status: 'DELIVERED', last_error: null });
  });

  it('stops a worker whose lease expired from overwriting the newer outcome', async () => {
    const calls: string[] = [];
    const id = await enqueue(orgA);
    const slow = dispatcher({ 'test.thing_happened': recordingHandler(calls) });
    const [stale] = await slow.claim();
    await makeDue(id);
    const fast = dispatcher({ 'test.thing_happened': recordingHandler(calls) });
    await fast.dispatchOnce();

    // The slow worker finally gets to its copy.
    if (!stale) throw new Error('expected a claimed event');
    expect(await slow.process(stale)).toBe('duplicate');
    expect(calls).toEqual([id]);
    expect(await event(id)).toMatchObject({ status: 'DELIVERED', attempts: 2 });
  });

  it('never processes an event twice when workers run at the same time', async () => {
    const calls: string[] = [];
    const ids = new Set<string>();
    for (let index = 0; index < 40; index += 1) ids.add(await enqueue(index % 2 ? orgA : orgB));
    const handler: OutboxHandler = async (db, outboxEvent) => {
      await db.execute(sql`SELECT pg_sleep(0.002)`);
      await recordingHandler(calls)(db, outboxEvent);
    };
    const drain = async () => {
      const worker = dispatcher({ 'test.thing_happened': handler }, { batchSize: 3 });
      while ((await worker.dispatchOnce()).claimed > 0);
    };
    await Promise.all([drain(), drain(), drain()]);
    expect(calls.length).toBe(40);
    expect(new Set(calls)).toEqual(ids);
  });
});

describe('failures', () => {
  it('retries later with backoff, keeping only the error name', async () => {
    let failures = 1;
    const calls: string[] = [];
    const id = await enqueue(orgA);
    const flaky = dispatcher({
      'test.thing_happened': async (db, outboxEvent) => {
        if (failures-- > 0) throw new Error('alice@example.test could not be reached');
        await recordingHandler(calls)(db, outboxEvent);
      },
    });

    expect((await flaky.dispatchOnce()).outcomes).toEqual(['retry']);
    expect(await event(id)).toMatchObject({
      status: 'PENDING',
      attempts: 1,
      last_error: 'Error',
      due_in_future: true,
    });
    expect(await effects(id)).toBe(0);
    expect((await flaky.dispatchOnce()).claimed).toBe(0);

    await makeDue(id);
    expect((await flaky.dispatchOnce()).outcomes).toEqual(['delivered']);
    expect(await effects(id)).toBe(1);
  });

  it('rolls back a failed handler’s partial effects', async () => {
    const id = await enqueue(orgA);
    await dispatcher({
      'test.thing_happened': async (db, outboxEvent) => {
        await recordingHandler([])(db, outboxEvent);
        throw new Error('failed after writing');
      },
    }).dispatchOnce();
    expect(await effects(id)).toBe(0);
    const { rows } = await fixtures.admin.query(
      'SELECT 1 FROM outbox_deliveries WHERE event_id = $1',
      [id],
    );
    expect(rows).toEqual([]);
  });

  it('gives up after the maximum number of attempts', async () => {
    const id = await enqueue(orgA);
    const failing = dispatcher(
      {
        'test.thing_happened': async () => {
          throw Object.assign(new Error('provider said no'), { code: 'THROTTLED' });
        },
      },
      { maxAttempts: 2 },
    );
    expect((await failing.dispatchOnce()).outcomes).toEqual(['retry']);
    await makeDue(id);
    expect((await failing.dispatchOnce()).outcomes).toEqual(['dead']);
    expect(await event(id)).toMatchObject({
      status: 'DEAD',
      attempts: 2,
      last_error: 'MAX_ATTEMPTS:THROTTLED',
    });
  });

  it('stops at once on a permanent failure', async () => {
    const id = await enqueue(orgA);
    await dispatcher({
      'test.thing_happened': async () => {
        throw new PermanentEventError('CONNECTION_REVOKED');
      },
    }).dispatchOnce();
    expect(await event(id)).toMatchObject({
      status: 'DEAD',
      attempts: 1,
      last_error: 'CONNECTION_REVOKED',
    });
  });

  it('marks an event with no handler as dead rather than dropping it silently', async () => {
    const id = await enqueue(orgA, 'test.nobody_listens');
    expect((await dispatcher({}).dispatchOnce()).outcomes).toEqual(['dead']);
    expect(await event(id)).toMatchObject({ status: 'DEAD', last_error: 'NO_HANDLER' });
  });
});

describe('retention', () => {
  it('purges only old delivered events', async () => {
    const old = await enqueue(orgA);
    const recent = await enqueue(orgA);
    const pending = await enqueue(orgA, 'test.left_pending');
    const handlers = { 'test.thing_happened': recordingHandler([]) };
    const d = dispatcher(handlers);
    while ((await d.dispatchOnce()).outcomes.some((o) => o === 'delivered'));
    await fixtures.admin.query(
      `UPDATE outbox_events SET delivered_at = now() - interval '8 days' WHERE id = $1`,
      [old],
    );
    // The dispatcher marks pending.left_pending dead (no handler); reset it to pending.
    await fixtures.admin.query(`UPDATE outbox_events SET status = 'PENDING' WHERE id = $1`, [
      pending,
    ]);
    expect(await d.purgeDelivered(7 * 24 * 60 * 60_000)).toBe(1);
    const { rows } = await fixtures.admin.query<{ id: string }>(
      'SELECT id FROM outbox_events WHERE id = ANY($1)',
      [[old, recent, pending]],
    );
    expect(rows.map((row) => row.id).sort()).toEqual([recent, pending].sort());
    expect(await effects(old)).toBe(1);
  });
});
