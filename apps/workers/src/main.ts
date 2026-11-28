import { setTimeout as sleep } from 'node:timers/promises';
import {
  InventorySyncEngine,
  LicenseRunEngine,
  OffboardingEngine,
  purgeInactiveInventory,
} from '@unyzo/inventory';
import { GraphClient } from '@unyzo/microsoft-graph';
import { OutboxDispatcher } from '@unyzo/outbox';
import { resolveSecrets, WORKER_SECRETS } from '@unyzo/secrets';
import { assertRlsEnforceable } from '@unyzo/tenancy';
import pg from 'pg';
import { handlers } from './handlers.js';

const IDLE_POLL_MS = 1_000;
const HOUSEKEEPING_EVERY_MS = 60 * 60_000;
const SCHEDULE_EVERY_MS = 5 * 60_000;
const KEEP_DELIVERED_MS = 7 * 24 * 60 * 60_000;

function log(level: 'info' | 'error', message: string, fields: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ level, time: new Date().toISOString(), message, ...fields }));
}

// Secrets come from Key Vault when deployed, the environment locally (ADR-023).
// Production must use Key Vault: resolveSecrets refuses anything else.
const env = await resolveSecrets(process.env, WORKER_SECRETS);

function requireEnv(name: string): string {
  const value = env[name];
  if (!value) throw new Error(`Missing required environment variable ${name}. See .env.example.`);
  return value;
}

const workerPool = new pg.Pool({ connectionString: requireEnv('DATABASE_WORKER_URL') });
const appPool = new pg.Pool({ connectionString: requireEnv('DATABASE_URL') });
await assertRlsEnforceable(workerPool);
await assertRlsEnforceable(appPool);

const dispatcher = new OutboxDispatcher({ workerPool, appPool, handlers });

// Syncing needs the inventory app (ADR-009). Without it, sync runs simply wait in the queue.
const clientId = env['MICROSOFT_INVENTORY_CLIENT_ID'];
const clientSecret = env['MICROSOFT_INVENTORY_CLIENT_SECRET'];
const sync =
  clientId && clientSecret
    ? new InventorySyncEngine({
        workerPool,
        appPool,
        graph: new GraphClient((url, init) => fetch(url, init), { clientId, clientSecret }),
      })
    : null;

// Running approved license changes needs both apps: the inventory app reads, the separate actions
// app writes (D22, ADR-027). Without the actions app, started runs wait in the queue.
const actionsId = env['MICROSOFT_ACTIONS_CLIENT_ID'];
const actionsSecret = env['MICROSOFT_ACTIONS_CLIENT_SECRET'];
const licenseRuns =
  clientId && clientSecret && actionsId && actionsSecret
    ? new LicenseRunEngine({
        workerPool,
        appPool,
        graph: new GraphClient((url, init) => fetch(url, init), { clientId, clientSecret }),
        actionsGraph: new GraphClient((url, init) => fetch(url, init), {
          clientId: actionsId,
          clientSecret: actionsSecret,
        }),
      })
    : null;
// Offboarding (ADR-029) cuts off access with the same two apps.
const offboarding =
  clientId && clientSecret && actionsId && actionsSecret
    ? new OffboardingEngine({
        workerPool,
        appPool,
        graph: new GraphClient((url, init) => fetch(url, init), { clientId, clientSecret }),
        actionsGraph: new GraphClient((url, init) => fetch(url, init), {
          clientId: actionsId,
          clientSecret: actionsSecret,
        }),
      })
    : null;

const stop = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    log('info', 'Stopping after the current batch', { signal });
    stop.abort();
  });
}

log('info', 'Worker started', {
  handlers: Object.keys(handlers),
  inventorySync: sync ? 'enabled' : 'disabled: inventory app not configured',
  licenseChanges: licenseRuns ? 'enabled' : 'disabled: inventory or actions app not configured',
});
let lastHousekeeping = 0;
let lastSchedule = 0;
while (!stop.signal.aborted) {
  try {
    if (Date.now() - lastHousekeeping > HOUSEKEEPING_EVERY_MS) {
      const purgedEvents = await dispatcher.purgeDelivered(KEEP_DELIVERED_MS);
      const purgedRuns = sync ? await sync.purge() : 0;
      // Plan D7: always runs, even without the inventory app configured.
      const purgedInactive = await purgeInactiveInventory(workerPool);
      lastHousekeeping = Date.now();
      if (purgedEvents + purgedRuns + purgedInactive > 0)
        log('info', 'Purged old records', { purgedEvents, purgedRuns, purgedInactive });
    }
    if (sync && Date.now() - lastSchedule > SCHEDULE_EVERY_MS) {
      const queued = await sync.scheduleDue();
      lastSchedule = Date.now();
      if (queued > 0) log('info', 'Queued scheduled syncs', { queued });
    }

    const outbox = await dispatcher.dispatchOnce();
    if (outbox.claimed > 0) log('info', 'Processed outbox batch', outbox);
    const syncs = sync ? await sync.runOnce() : { claimed: 0, outcomes: [] };
    if (syncs.claimed > 0) log('info', 'Processed sync runs', syncs);
    const changes = licenseRuns ? await licenseRuns.runOnce() : { claimed: 0, outcomes: [] };
    if (changes.claimed > 0) log('info', 'Processed license changes', changes);

    const leavers = offboarding ? await offboarding.runOnce() : { claimed: 0, outcomes: [] };
    if (leavers.claimed > 0) log('info', 'Processed offboarding steps', leavers);

    if (
      outbox.claimed === 0 &&
      syncs.claimed === 0 &&
      changes.claimed === 0 &&
      leavers.claimed === 0
    ) {
      await sleep(IDLE_POLL_MS, undefined, { signal: stop.signal });
    }
  } catch (error) {
    if (stop.signal.aborted) break;
    log('error', 'Worker batch failed', { error: error instanceof Error ? error.name : 'Unknown' });
    await sleep(IDLE_POLL_MS * 5, undefined, { signal: stop.signal }).catch(() => undefined);
  }
}
await Promise.all([workerPool.end(), appPool.end()]);
log('info', 'Worker stopped');
