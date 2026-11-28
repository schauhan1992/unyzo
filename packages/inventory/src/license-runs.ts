import { randomUUID } from 'node:crypto';
import { recordAllowed } from '@unyzo/auditing';
import {
  assignLicense,
  MicrosoftError,
  readLiveUser,
  type GraphClient,
  type LiveUser,
} from '@unyzo/microsoft-graph';
import {
  trustTenantContext,
  withTenantTransaction,
  type ContextDb,
  type TrustedTenantContext,
} from '@unyzo/tenancy';
import type pg from 'pg';

/**
 * Running approved license changes (ADR-027, Phase 3 slice 5). The worker claims one line at a time
 * per connection, reads the user in Microsoft, writes once with the actions app, and reads the user
 * back. Microsoft is called outside any transaction; everything is saved in the request's tenant
 * context, as the person who started the run, and only while the line's claim still holds.
 */

export interface ClaimedLine {
  id: string;
  requestId: string;
  organizationId: string;
  runByUserId: string;
  attempts: number;
  claimToken: string;
}

export type LineOutcome = 'done' | 'failed' | 'retry' | 'stale';

export interface LicenseRunEngineOptions {
  /** unyzo_worker: claims lines. */
  workerPool: pg.Pool;
  /** unyzo_app: everything else, in the request's tenant context. */
  appPool: pg.Pool;
  /** The read-only inventory app: reads users. */
  graph: GraphClient;
  /** The separate actions app: the only one that writes (D22). */
  actionsGraph: GraphClient;
  batchSize?: number;
  leaseMs?: number;
  maxAttempts?: number;
  retryBaseMs?: number;
}

/** Why a line failed. Microsoft's own code is used when it refused a write. */
export type RunError =
  | 'CHANGED_SINCE_APPROVAL'
  | 'UNEXPECTED_STATE'
  | 'USER_NOT_FOUND'
  | 'NOT_SHOWN_IN_MICROSOFT'
  | 'WRITE_ACCESS_NOT_ALLOWED'
  | 'CONNECTION_INACTIVE'
  | 'COULD_NOT_CHECK'
  | 'OUTCOME_UNKNOWN'
  | 'THROTTLED'
  | string;

interface LineState {
  user_object_id: string;
  remove_sku_ids: string[];
  add_sku_id: string | null;
  observed: LiveUser | null;
  run_step: 'CHECK' | 'WRITING';
  recommendation_id: string | null;
  request_status: string;
  tenant_id: string;
  connection_status: string;
}

class StaleClaim extends Error {}

/** Every license the user holds and where from, comparable across reads. */
function holdings(user: LiveUser): string {
  return user.licenses
    .map((l) => `${l.skuId}|${l.assignedByGroup ?? ''}`)
    .sort()
    .join(',');
}

/** Microsoft shows the change: no removed license held directly, and the added one held directly. */
export function changeShown(
  user: LiveUser,
  change: { remove: readonly string[]; add: string | null },
): boolean {
  const direct = new Set(user.licenses.filter((l) => !l.assignedByGroup).map((l) => l.skuId));
  return change.remove.every((sku) => !direct.has(sku)) && (!change.add || direct.has(change.add));
}

export class LicenseRunEngine {
  private readonly batchSize: number;
  private readonly leaseMs: number;
  private readonly maxAttempts: number;
  private readonly retryBaseMs: number;

  constructor(private readonly options: LicenseRunEngineOptions) {
    this.batchSize = options.batchSize ?? 5;
    this.leaseMs = options.leaseMs ?? 2 * 60_000;
    this.maxAttempts = options.maxAttempts ?? 5;
    this.retryBaseMs = options.retryBaseMs ?? 60_000;
  }

  /**
   * Claims due lines: at most one per connection, and none for a connection with a line already
   * being worked on, so a tenant's changes go one at a time, in order. A line whose worker's lease
   * expired is claimed again, and resumes from its recorded step.
   */
  async claim(): Promise<ClaimedLine[]> {
    const claimToken = randomUUID();
    const { rows } = await this.options.workerPool.query<{
      id: string;
      request_id: string;
      organization_id: string;
      run_by_user_id: string;
      run_attempts: number;
    }>(
      `WITH due AS (
         SELECT l.id, r.connection_id,
                row_number() OVER (PARTITION BY r.connection_id
                                   ORDER BY l.available_at, l.position) AS n
         FROM license_change_lines l
         JOIN license_change_requests r ON r.id = l.request_id
         WHERE r.status = 'RUNNING'
           AND ((l.run_status = 'QUEUED' AND l.available_at <= now())
             OR (l.run_status = 'RUNNING' AND l.locked_until < now()))
           AND NOT EXISTS (
             SELECT 1 FROM license_change_lines o
             JOIN license_change_requests ro ON ro.id = o.request_id
             WHERE ro.connection_id = r.connection_id AND o.id <> l.id
               AND o.run_status = 'RUNNING' AND o.locked_until >= now())
       )
       UPDATE license_change_lines l
       SET run_status = 'RUNNING', run_attempts = run_attempts + 1, claim_token = $3,
           locked_until = now() + ($2 * interval '1 millisecond')
       FROM license_change_requests r
       WHERE r.id = l.request_id
         AND l.id IN (SELECT id FROM due WHERE n = 1 LIMIT $1)
         -- Checked again under the row lock, so two workers can't both take a line.
         AND ((l.run_status = 'QUEUED' AND l.available_at <= now())
           OR (l.run_status = 'RUNNING' AND l.locked_until < now()))
       RETURNING l.id, l.request_id, l.organization_id, r.run_by_user_id, l.run_attempts`,
      [this.batchSize, this.leaseMs, claimToken],
    );
    return rows.map((row) => ({
      id: row.id,
      requestId: row.request_id,
      organizationId: row.organization_id,
      runByUserId: row.run_by_user_id,
      attempts: row.run_attempts,
      claimToken,
    }));
  }

  async runOnce(): Promise<{ claimed: number; outcomes: LineOutcome[] }> {
    const lines = await this.claim();
    const outcomes: LineOutcome[] = [];
    for (const line of lines) outcomes.push(await this.process(line));
    return { claimed: lines.length, outcomes };
  }

  /** One user's change, from wherever it stopped (ADR-027). */
  async process(line: ClaimedLine): Promise<LineOutcome> {
    const tenant = trustTenantContext(line.organizationId, line.runByUserId);
    try {
      const state = await this.read(tenant, line);
      if (!state || state.request_status !== 'RUNNING') return 'stale';
      if (state.connection_status !== 'ACTIVE' && state.connection_status !== 'DEGRADED') {
        return await this.fail(tenant, line, 'CONNECTION_INACTIVE');
      }
      const change = { remove: state.remove_sku_ids, add: state.add_sku_id };

      // 1. Microsoft now.
      let live: LiveUser | null;
      try {
        live = await readLiveUser(this.options.graph, state.tenant_id, state.user_object_id);
      } catch (error) {
        if (!(error instanceof MicrosoftError)) throw error;
        return await this.later(
          tenant,
          line,
          'CHECK',
          state.run_step === 'WRITING' ? 'OUTCOME_UNKNOWN' : 'COULD_NOT_CHECK',
        );
      }
      if (!live) return await this.fail(tenant, line, 'USER_NOT_FOUND');

      // 2. Already done, by an earlier attempt or by someone in Microsoft: nothing to write (AT-014).
      if (changeShown(live, change)) return await this.done(tenant, line, state);

      // Anything other than what the dry run saw means someone else changed this user (AT-013), or,
      // after an unanswered write, that Microsoft did something unexpected: never written over.
      if (!state.observed || holdings(live) !== holdings(state.observed)) {
        return await this.fail(
          tenant,
          line,
          state.run_step === 'WRITING' ? 'UNEXPECTED_STATE' : 'CHANGED_SINCE_APPROVAL',
        );
      }

      // 3. Write once. Recorded first, so a crash during the call is known and read back.
      await this.setStep(tenant, line, 'WRITING');
      try {
        await assignLicense(
          this.options.actionsGraph,
          state.tenant_id,
          state.user_object_id,
          change,
        );
      } catch (error) {
        if (!(error instanceof MicrosoftError)) throw error;
        if (error.kind === 'rejected')
          return await this.fail(tenant, line, error.code ?? 'Unrecognized');
        if (error.kind === 'throttled') return await this.later(tenant, line, 'CHECK', 'THROTTLED');
        if (error.kind === 'not_consented' || error.kind === 'forbidden') {
          return await this.fail(tenant, line, 'WRITE_ACCESS_NOT_ALLOWED');
        }
        // Unknown: maybe applied. The next attempt reads Microsoft before anything else (AT-015).
        return await this.later(tenant, line, 'WRITING', 'OUTCOME_UNKNOWN');
      }

      // 4. Read back: done only when Microsoft shows it (D41).
      let after: LiveUser | null;
      try {
        after = await readLiveUser(this.options.graph, state.tenant_id, state.user_object_id);
      } catch (error) {
        if (!(error instanceof MicrosoftError)) throw error;
        return await this.later(tenant, line, 'WRITING', 'OUTCOME_UNKNOWN');
      }
      if (after && changeShown(after, change)) return await this.done(tenant, line, state);
      return await this.fail(tenant, line, 'NOT_SHOWN_IN_MICROSOFT');
    } catch (error) {
      if (error instanceof StaleClaim) return 'stale';
      throw error;
    }
  }

  private read(tenant: TrustedTenantContext, line: ClaimedLine) {
    return withTenantTransaction(this.options.appPool, tenant, async (_db, client) => {
      const { rows } = await client.query<LineState>(
        `SELECT l.user_object_id, l.remove_sku_ids, l.add_sku_id, l.observed, l.run_step,
                l.recommendation_id, r.status AS request_status,
                c.external_tenant_id AS tenant_id, c.status AS connection_status
         FROM license_change_lines l
         JOIN license_change_requests r ON r.id = l.request_id
         JOIN provider_connections c ON c.id = r.connection_id
         WHERE l.id = $1 AND l.claim_token = $2 AND l.run_status = 'RUNNING'`,
        [line.id, line.claimToken],
      );
      return rows[0] ?? null;
    });
  }

  /** Runs `work` only while this worker still holds the line, in the request's tenant context. */
  private holding<T>(
    tenant: TrustedTenantContext,
    line: ClaimedLine,
    work: (db: ContextDb, client: pg.PoolClient) => Promise<T>,
  ): Promise<T> {
    return withTenantTransaction(this.options.appPool, tenant, async (db, client) => {
      const held = await client.query(
        `SELECT 1 FROM license_change_lines
         WHERE id = $1 AND claim_token = $2 AND run_status = 'RUNNING' FOR UPDATE`,
        [line.id, line.claimToken],
      );
      if (!held.rowCount) throw new StaleClaim();
      return work(db, client);
    });
  }

  private setStep(tenant: TrustedTenantContext, line: ClaimedLine, step: 'CHECK' | 'WRITING') {
    return this.holding(tenant, line, (_db, client) =>
      client.query('UPDATE license_change_lines SET run_step = $2 WHERE id = $1', [line.id, step]),
    );
  }

  /** Not settled yet: back in the queue, later, from `step`. Fails after the last attempt. */
  private async later(
    tenant: TrustedTenantContext,
    line: ClaimedLine,
    step: 'CHECK' | 'WRITING',
    reason: RunError,
  ): Promise<LineOutcome> {
    if (line.attempts >= this.maxAttempts) return this.fail(tenant, line, reason);
    const delay = this.retryBaseMs * 2 ** (line.attempts - 1);
    await this.holding(tenant, line, (_db, client) =>
      client.query(
        `UPDATE license_change_lines
         SET run_status = 'QUEUED', run_step = $2, claim_token = NULL, locked_until = NULL,
             available_at = now() + ($3 * interval '1 millisecond')
         WHERE id = $1`,
        [line.id, step, delay],
      ),
    );
    return 'retry';
  }

  private fail(tenant: TrustedTenantContext, line: ClaimedLine, error: RunError) {
    return this.settle(tenant, line, 'FAILED', error, null).then(() => 'failed' as const);
  }

  private done(tenant: TrustedTenantContext, line: ClaimedLine, state: LineState) {
    return this.settle(tenant, line, 'DONE', null, state.recommendation_id).then(
      () => 'done' as const,
    );
  }

  /**
   * Records a line's outcome, marks its recommendation applied when it's done (D41), and finishes the
   * request once no line is left to run. All in one transaction, while the claim holds.
   */
  private settle(
    tenant: TrustedTenantContext,
    line: ClaimedLine,
    status: 'DONE' | 'FAILED',
    error: RunError | null,
    recommendationId: string | null,
  ) {
    return this.holding(tenant, line, async (db, client) => {
      await client.query(
        `UPDATE license_change_lines
         SET run_status = $2, run_error = $3, finished_at = now(), claim_token = NULL,
             locked_until = NULL, run_step = 'CHECK',
             -- A done user is free for new requests. A failed one stays held until retried or closed.
             request_open = ($2 = 'FAILED')
         WHERE id = $1`,
        [line.id, status, error],
      );
      await recordAllowed(db, tenant, {
        action: status === 'DONE' ? 'license_change.user_changed' : 'license_change.user_failed',
        correlationId: line.claimToken,
        targetType: 'license_change_request',
        targetId: line.requestId,
        metadata: { lineId: line.id, ...(error ? { error } : {}) },
      });
      if (status === 'DONE' && recommendationId) {
        const applied = await client.query<{ id: string }>(
          `UPDATE recommendations
           SET status = 'APPLIED', version = version + 1, status_changed_by_user_id = $2,
               status_changed_at = now(), status_note = 'Applied by a license change'
           WHERE id = $1 AND status = 'APPROVED'
           RETURNING id`,
          [recommendationId, tenant.userId],
        );
        if (applied.rowCount) {
          await client.query(
            `INSERT INTO recommendation_status_events
               (id, organization_id, recommendation_id, from_status, to_status, note,
                changed_by_user_id)
             VALUES (gen_random_uuid(), $1, $2, 'APPROVED', 'APPLIED', $3, $4)`,
            [tenant.organizationId, recommendationId, 'Applied by a license change', tenant.userId],
          );
          await recordAllowed(db, tenant, {
            action: 'optimization.recommendation_applied',
            correlationId: line.claimToken,
            targetType: 'recommendation',
            targetId: recommendationId,
            metadata: { from: 'APPROVED', to: 'APPLIED', licenseChangeRequestId: line.requestId },
          });
        }
      }
      await this.finishIfDone(db, client, tenant, line);
    });
  }

  private async finishIfDone(
    db: ContextDb,
    client: pg.PoolClient,
    tenant: TrustedTenantContext,
    line: ClaimedLine,
  ) {
    const { rows } = await client.query<{ pending: number; done: number; failed: number }>(
      `SELECT count(*) FILTER (WHERE run_status IN ('QUEUED', 'RUNNING'))::int AS pending,
              count(*) FILTER (WHERE run_status = 'DONE')::int AS done,
              count(*) FILTER (WHERE run_status = 'FAILED')::int AS failed
       FROM license_change_lines WHERE request_id = $1`,
      [line.requestId],
    );
    const counts = rows[0];
    if (!counts || counts.pending > 0) return;
    const status = counts.failed === 0 ? 'COMPLETED' : counts.done === 0 ? 'FAILED' : 'PARTLY_DONE';
    const finished = await client.query(
      `UPDATE license_change_requests SET status = $2, finished_at = now(), updated_at = now()
       WHERE id = $1 AND status = 'RUNNING'`,
      [line.requestId, status],
    );
    if (!finished.rowCount) return;
    await recordAllowed(db, tenant, {
      action: 'license_change.finished',
      correlationId: line.claimToken,
      targetType: 'license_change_request',
      targetId: line.requestId,
      metadata: { status, done: counts.done, failed: counts.failed },
    });
  }
}
