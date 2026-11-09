import { randomUUID } from 'node:crypto';
import { MicrosoftError, type GraphClient } from '@unyzo/microsoft-graph';
import { withSystemTenantTransaction } from '@unyzo/tenancy';
import type pg from 'pg';
import { z } from 'zod';

/**
 * License inventory sync (ADR-010). `sync_runs` is both the record of each sync and its queue.
 * Microsoft is called outside any transaction. Tenant data is written through the application role
 * in the run's tenant context, so row-level security applies throughout.
 */

export type SyncTrigger = 'CONNECTED' | 'MANUAL' | 'SCHEDULED';
const ACTIVE_RUN = `status IN ('QUEUED', 'RUNNING')`;

/**
 * Queues a sync unless one is already queued or running for the connection, and returns whichever
 * run will happen. Call it inside the tenant transaction that justifies the sync.
 */
export async function queueSync(
  client: pg.PoolClient,
  input: {
    organizationId: string;
    connectionId: string;
    trigger: SyncTrigger;
    userId: string | null;
  },
): Promise<string> {
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO sync_runs (id, organization_id, connection_id, trigger, requested_by_user_id)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (connection_id) WHERE ${ACTIVE_RUN} DO NOTHING
     RETURNING id`,
    [randomUUID(), input.organizationId, input.connectionId, input.trigger, input.userId],
  );
  if (inserted.rows[0]) return inserted.rows[0].id;
  const existing = await client.query<{ id: string }>(
    `SELECT id FROM sync_runs WHERE connection_id = $1 AND ${ACTIVE_RUN}`,
    [input.connectionId],
  );
  const id = existing.rows[0]?.id;
  if (!id) throw new Error('No sync run could be queued or found');
  return id;
}

/** The documented subscribedSku shape, keeping only what the inventory stores. */
const subscribedSku = z.object({
  skuId: z.uuid(),
  skuPartNumber: z.string().min(1).max(200),
  appliesTo: z.string().max(40),
  capabilityStatus: z.string().max(40),
  consumedUnits: z.number().int().min(0),
  prepaidUnits: z.object({
    enabled: z.number().int().min(0),
    warning: z.number().int().min(0),
    suspended: z.number().int().min(0),
    lockedOut: z.number().int().min(0),
  }),
});
const subscribedSkus = z.object({ value: z.array(subscribedSku) });
type Sku = z.output<typeof subscribedSku>;

const SKU_FIELDS = 'skuId,skuPartNumber,appliesTo,capabilityStatus,consumedUnits,prepaidUnits';

export interface ClaimedRun {
  id: string;
  organizationId: string;
  connectionId: string;
  attempts: number;
  claimToken: string;
}

export type RunOutcome = 'complete' | 'retry' | 'failed' | 'cancelled' | 'stale';

type ConnectionStatus = 'ACTIVE' | 'DEGRADED' | 'REVOKED' | 'DISCONNECTED';

export interface SyncEngineOptions {
  /** unyzo_worker: claims, schedules and purges runs. */
  workerPool: pg.Pool;
  /** unyzo_app: reads connections and writes inventory in each run's tenant context. */
  appPool: pg.Pool;
  graph: GraphClient;
  batchSize?: number;
  leaseMs?: number;
  maxAttempts?: number;
  retryBaseMs?: number;
}

/** A run's outcome, written together with any connection change, while it still holds its claim. */
class StaleClaim extends Error {}
/** The connection stopped being live while Microsoft was being called. */
class ConnectionInactive extends Error {}

export class InventorySyncEngine {
  private readonly batchSize: number;
  private readonly leaseMs: number;
  private readonly maxAttempts: number;
  private readonly retryBaseMs: number;

  constructor(private readonly options: SyncEngineOptions) {
    this.batchSize = options.batchSize ?? 5;
    this.leaseMs = options.leaseMs ?? 5 * 60_000;
    this.maxAttempts = options.maxAttempts ?? 5;
    this.retryBaseMs = options.retryBaseMs ?? 60_000;
  }

  /** Claims due runs, including running ones whose worker's lease has expired (AT-020). */
  async claim(): Promise<ClaimedRun[]> {
    const claimToken = randomUUID();
    const { rows } = await this.options.workerPool.query<{
      id: string;
      organization_id: string;
      connection_id: string;
      attempts: number;
    }>(
      `UPDATE sync_runs
       SET status = 'RUNNING', attempts = attempts + 1, claim_token = $3,
           locked_until = now() + ($2 * interval '1 millisecond'),
           started_at = COALESCE(started_at, now())
       WHERE id IN (
         SELECT id FROM sync_runs
         WHERE (status = 'QUEUED' AND available_at <= now())
            OR (status = 'RUNNING' AND locked_until < now())
         ORDER BY available_at
         LIMIT $1
         FOR UPDATE SKIP LOCKED
       )
       RETURNING id, organization_id, connection_id, attempts`,
      [this.batchSize, this.leaseMs, claimToken],
    );
    return rows.map((row) => ({
      id: row.id,
      organizationId: row.organization_id,
      connectionId: row.connection_id,
      attempts: row.attempts,
      claimToken,
    }));
  }

  async process(run: ClaimedRun): Promise<RunOutcome> {
    const connection = await withSystemTenantTransaction(
      this.options.appPool,
      run.organizationId,
      async (_db, client) => {
        const { rows } = await client.query<{
          external_tenant_id: string;
          status: ConnectionStatus;
        }>('SELECT external_tenant_id, status FROM provider_connections WHERE id = $1', [
          run.connectionId,
        ]);
        return rows[0];
      },
    );
    if (!connection || (connection.status !== 'ACTIVE' && connection.status !== 'DEGRADED')) {
      return this.finish(run, { status: 'CANCELLED', errorCode: 'CONNECTION_INACTIVE' });
    }

    let skus: Sku[];
    try {
      const body = await this.options.graph.get<unknown>(
        connection.external_tenant_id,
        `/subscribedSkus?$select=${SKU_FIELDS}`,
      );
      const parsed = subscribedSkus.safeParse(body);
      if (!parsed.success) throw new MicrosoftError('invalid_response');
      skus = parsed.data.value;
    } catch (error) {
      if (!(error instanceof MicrosoftError)) throw error;
      return this.handleFailure(run, error);
    }
    return this.complete(run, skus);
  }

  /** Claims one batch and processes it. Returns how many runs were claimed and their outcomes. */
  async runOnce(): Promise<{ claimed: number; outcomes: RunOutcome[] }> {
    const runs = await this.claim();
    const outcomes: RunOutcome[] = [];
    for (const run of runs) outcomes.push(await this.process(run));
    return { claimed: runs.length, outcomes };
  }

  /**
   * Queues a sync for every live connection not synced within the interval (plan D6). A connection
   * with a run created in the last hour is skipped, so a failing tenant isn't retried in a tight loop.
   */
  async scheduleDue(intervalMs = 24 * 60 * 60_000): Promise<number> {
    const { rowCount } = await this.options.workerPool.query(
      `INSERT INTO sync_runs (id, organization_id, connection_id, trigger)
       SELECT gen_random_uuid(), c.organization_id, c.id, 'SCHEDULED'
       FROM provider_connections c
       WHERE c.status IN ('ACTIVE', 'DEGRADED')
         AND (c.last_synced_at IS NULL OR c.last_synced_at < now() - ($1 * interval '1 millisecond'))
         AND NOT EXISTS (
           SELECT 1 FROM sync_runs r
           WHERE r.connection_id = c.id
             AND (r.${ACTIVE_RUN} OR r.created_at > now() - interval '1 hour')
         )
       ON CONFLICT DO NOTHING`,
      [intervalMs],
    );
    return rowCount ?? 0;
  }

  /** Deletes finished runs older than the cutoff, and their snapshots, but never a current one. */
  async purge(olderThanMs = 30 * 24 * 60 * 60_000): Promise<number> {
    const { rowCount } = await this.options.workerPool.query(
      `DELETE FROM sync_runs r
       WHERE r.finished_at < now() - ($1 * interval '1 millisecond')
         AND NOT EXISTS (
           SELECT 1 FROM provider_connections c WHERE c.current_sync_run_id = r.id
         )`,
      [olderThanMs],
    );
    return rowCount ?? 0;
  }

  private async complete(run: ClaimedRun, skus: Sku[]): Promise<RunOutcome> {
    try {
      await withSystemTenantTransaction(
        this.options.appPool,
        run.organizationId,
        async (_db, client) => {
          // Claim first: a stale worker's transaction stops here and changes nothing.
          await this.markFinished(client, run, {
            status: 'COMPLETE',
            errorCode: null,
            skuCount: skus.length,
          });
          for (const sku of skus) {
            await client.query(
              `INSERT INTO tenant_skus (id, organization_id, connection_id, sync_run_id, sku_id,
               sku_part_number, applies_to, capability_status, enabled_units, warning_units,
               suspended_units, locked_out_units, consumed_units)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
              [
                randomUUID(),
                run.organizationId,
                run.connectionId,
                run.id,
                sku.skuId,
                sku.skuPartNumber,
                sku.appliesTo,
                sku.capabilityStatus,
                sku.prepaidUnits.enabled,
                sku.prepaidUnits.warning,
                sku.prepaidUnits.suspended,
                sku.prepaidUnits.lockedOut,
                sku.consumedUnits,
              ],
            );
          }
          // Re-read under a lock: the customer may have disconnected while Microsoft was being called,
          // and a sync must never bring a disconnected or revoked connection back.
          const current = await this.lockConnection(client, run.connectionId);
          if (current !== 'ACTIVE' && current !== 'DEGRADED') throw new ConnectionInactive();
          // A successful read proves the permissions, so a degraded connection is healthy again.
          await client.query(
            `UPDATE provider_connections
           SET last_synced_at = now(), current_sync_run_id = $2, last_sync_error = NULL,
               status = 'ACTIVE', updated_at = now()
           WHERE id = $1`,
            [run.connectionId, run.id],
          );
          if (current !== 'ACTIVE') await this.auditStatusChange(client, run, current, 'ACTIVE');
        },
      );
    } catch (error) {
      if (error instanceof StaleClaim) return 'stale';
      if (error instanceof ConnectionInactive) {
        return this.finish(run, { status: 'CANCELLED', errorCode: 'CONNECTION_INACTIVE' });
      }
      throw error;
    }
    return 'complete';
  }

  private async lockConnection(client: pg.PoolClient, connectionId: string) {
    const { rows } = await client.query<{ status: ConnectionStatus }>(
      'SELECT status FROM provider_connections WHERE id = $1 FOR UPDATE',
      [connectionId],
    );
    return rows[0]?.status;
  }

  private async handleFailure(run: ClaimedRun, error: MicrosoftError): Promise<RunOutcome> {
    const transient = error.kind === 'throttled' || error.kind === 'unavailable';
    if (transient && run.attempts < this.maxAttempts) {
      return this.retryLater(run, error.kind.toUpperCase());
    }
    const outcome = {
      not_consented: { code: 'NOT_CONSENTED', connection: 'REVOKED' as const },
      forbidden: { code: 'PERMISSION_MISSING', connection: 'DEGRADED' as const },
      misconfigured: { code: 'MISCONFIGURED', connection: null },
      invalid_response: { code: 'INVALID_RESPONSE', connection: null },
      throttled: { code: 'THROTTLED', connection: null },
      unavailable: { code: 'UNAVAILABLE', connection: null },
    }[error.kind];
    return this.finish(run, {
      status: 'FAILED',
      errorCode: outcome.code,
      connectionStatus: outcome.connection,
    });
  }

  private async retryLater(run: ClaimedRun, errorCode: string): Promise<RunOutcome> {
    const delayMs = this.retryBaseMs * 2 ** (run.attempts - 1);
    try {
      await withSystemTenantTransaction(
        this.options.appPool,
        run.organizationId,
        async (_db, client) => {
          const { rowCount } = await client.query(
            `UPDATE sync_runs
           SET status = 'QUEUED', available_at = now() + ($3 * interval '1 millisecond'),
               locked_until = NULL, claim_token = NULL, error_code = $4
           WHERE id = $1 AND claim_token = $2 AND status = 'RUNNING'`,
            [run.id, run.claimToken, delayMs, errorCode],
          );
          if (rowCount === 0) throw new StaleClaim();
          await client.query('UPDATE provider_connections SET last_sync_error = $2 WHERE id = $1', [
            run.connectionId,
            errorCode,
          ]);
        },
      );
    } catch (error) {
      if (error instanceof StaleClaim) return 'stale';
      throw error;
    }
    return 'retry';
  }

  private async finish(
    run: ClaimedRun,
    result: {
      status: 'FAILED' | 'CANCELLED';
      errorCode: string;
      connectionStatus?: 'REVOKED' | 'DEGRADED' | null;
    },
  ): Promise<RunOutcome> {
    try {
      await withSystemTenantTransaction(
        this.options.appPool,
        run.organizationId,
        async (_db, client) => {
          await this.markFinished(client, run, {
            status: result.status,
            errorCode: result.errorCode,
            skuCount: null,
          });
          if (result.status === 'CANCELLED') return;
          const current = await this.lockConnection(client, run.connectionId);
          if (current !== 'ACTIVE' && current !== 'DEGRADED') return;
          // REVOKED outranks DEGRADED, so a later permission error can't soften a revocation.
          const next = result.connectionStatus ?? current;
          await client.query(
            `UPDATE provider_connections SET last_sync_error = $2, status = $3, updated_at = now()
           WHERE id = $1`,
            [run.connectionId, result.errorCode, next],
          );
          if (next !== current) await this.auditStatusChange(client, run, current, next);
        },
      );
    } catch (error) {
      if (error instanceof StaleClaim) return 'stale';
      throw error;
    }
    return result.status === 'CANCELLED' ? 'cancelled' : 'failed';
  }

  private async markFinished(
    client: pg.PoolClient,
    run: ClaimedRun,
    result: {
      status: 'COMPLETE' | 'FAILED' | 'CANCELLED';
      errorCode: string | null;
      skuCount: number | null;
    },
  ): Promise<void> {
    const { rowCount } = await client.query(
      `UPDATE sync_runs
       SET status = $3, error_code = $4, sku_count = $5, finished_at = now(),
           locked_until = NULL, claim_token = NULL
       WHERE id = $1 AND claim_token = $2 AND status = 'RUNNING'`,
      [run.id, run.claimToken, result.status, result.errorCode, result.skuCount],
    );
    if (rowCount === 0) throw new StaleClaim();
  }

  private async auditStatusChange(
    client: pg.PoolClient,
    run: ClaimedRun,
    from: ConnectionStatus,
    to: ConnectionStatus,
  ): Promise<void> {
    await client.query(
      `INSERT INTO audit_events (id, organization_id, actor_user_id, action, outcome, target_type,
         target_id, correlation_id, metadata)
       VALUES ($1, $2, NULL, 'connection.status_changed', 'ALLOWED', 'connection', $3, $4, $5)`,
      [
        randomUUID(),
        run.organizationId,
        run.connectionId,
        `sync-${run.id}`,
        JSON.stringify({ from, to, syncRunId: run.id }),
      ],
    );
  }
}
