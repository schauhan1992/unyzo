import { setTimeout as sleep } from 'node:timers/promises';
import { OutboxDispatcher } from '@unyzo/outbox';
import { assertRlsEnforceable } from '@unyzo/tenancy';
import pg from 'pg';
import { handlers } from './handlers.js';

const IDLE_POLL_MS = 1_000;
const PURGE_EVERY_MS = 60 * 60_000;
const KEEP_DELIVERED_MS = 7 * 24 * 60 * 60_000;

function log(level: 'info' | 'error', message: string, fields: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ level, time: new Date().toISOString(), message, ...fields }));
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable ${name}. See .env.example.`);
  return value;
}

const workerPool = new pg.Pool({ connectionString: requireEnv('DATABASE_WORKER_URL') });
const appPool = new pg.Pool({ connectionString: requireEnv('DATABASE_URL') });
await assertRlsEnforceable(workerPool);
await assertRlsEnforceable(appPool);

const dispatcher = new OutboxDispatcher({ workerPool, appPool, handlers });
const stop = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    log('info', 'Stopping after the current batch', { signal });
    stop.abort();
  });
}

log('info', 'Outbox worker started', { handlers: Object.keys(handlers) });
let lastPurge = 0;
while (!stop.signal.aborted) {
  try {
    if (Date.now() - lastPurge > PURGE_EVERY_MS) {
      const purged = await dispatcher.purgeDelivered(KEEP_DELIVERED_MS);
      lastPurge = Date.now();
      if (purged > 0) log('info', 'Purged delivered events', { purged });
    }
    const { claimed, outcomes } = await dispatcher.dispatchOnce();
    if (claimed > 0) log('info', 'Processed outbox batch', { claimed, outcomes });
    if (claimed === 0) await sleep(IDLE_POLL_MS, undefined, { signal: stop.signal });
  } catch (error) {
    if (stop.signal.aborted) break;
    log('error', 'Outbox batch failed', { error: error instanceof Error ? error.name : 'Unknown' });
    await sleep(IDLE_POLL_MS * 5, undefined, { signal: stop.signal }).catch(() => undefined);
  }
}
await Promise.all([workerPool.end(), appPool.end()]);
log('info', 'Outbox worker stopped');
