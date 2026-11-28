import { randomUUID } from 'node:crypto';
import { recordAllowed } from '@unyzo/auditing';
import {
  blockSignIn,
  MicrosoftError,
  readSignInState,
  revokeSessions,
  type GraphClient,
} from '@unyzo/microsoft-graph';
import {
  trustTenantContext,
  withTenantTransaction,
  type ContextDb,
  type TrustedTenantContext,
} from '@unyzo/tenancy';
import type pg from 'pg';

/**
 * Cutting off a leaver's access (ADR-029): block sign-in, then revoke sessions, each in the worker,
 * with the actions app, and read back with the inventory app. Both are safe to repeat, so an unknown
 * outcome is simply tried again. A step Microsoft refuses, such as for an administrator, becomes a
 * checklist item for a person. Saved in the request's tenant context, as the person who started it,
 * only while the claim holds (ADR-027's pattern).
 */

export interface ClaimedStep {
  id: string;
  requestId: string;
  organizationId: string;
  cutOffByUserId: string;
  attempts: number;
  claimToken: string;
}

export type StepOutcome = 'done' | 'manual' | 'retry' | 'stale';

export interface OffboardingEngineOptions {
  workerPool: pg.Pool;
  appPool: pg.Pool;
  /** The read-only inventory app: reads the user back. */
  graph: GraphClient;
  /** The separate actions app: blocks and revokes. */
  actionsGraph: GraphClient;
  batchSize?: number;
  leaseMs?: number;
  maxAttempts?: number;
  retryBaseMs?: number;
}

interface StepState {
  step: 'BLOCK_SIGN_IN' | 'REVOKE_SESSIONS';
  user_object_id: string;
  request_status: string;
  cut_off_at: Date;
  tenant_id: string;
  connection_status: string;
}

class StaleClaim extends Error {}

export class OffboardingEngine {
  private readonly batchSize: number;
  private readonly leaseMs: number;
  private readonly maxAttempts: number;
  private readonly retryBaseMs: number;

  constructor(private readonly options: OffboardingEngineOptions) {
    this.batchSize = options.batchSize ?? 5;
    this.leaseMs = options.leaseMs ?? 2 * 60_000;
    this.maxAttempts = options.maxAttempts ?? 5;
    this.retryBaseMs = options.retryBaseMs ?? 60_000;
  }

  /**
   * Claims due automatic steps: one per connection at a time, and a request's next step only once
   * the one before it is settled, so sign-in is blocked before sessions are revoked.
   */
  async claim(): Promise<ClaimedStep[]> {
    const claimToken = randomUUID();
    const { rows } = await this.options.workerPool.query<{
      id: string;
      request_id: string;
      organization_id: string;
      cut_off_by_user_id: string;
      attempts: number;
    }>(
      `WITH due AS (
         SELECT s.id,
                row_number() OVER (PARTITION BY r.connection_id
                                   ORDER BY s.available_at, s.position) AS n
         FROM offboarding_steps s
         JOIN offboarding_requests r ON r.id = s.request_id
         WHERE r.status = 'CUTTING_OFF' AND s.automatic
           AND ((s.status = 'QUEUED' AND s.available_at <= now())
             OR (s.status = 'RUNNING' AND s.locked_until < now()))
           AND NOT EXISTS (
             SELECT 1 FROM offboarding_steps e
             WHERE e.request_id = s.request_id AND e.automatic AND e.position < s.position
               AND e.status IN ('QUEUED', 'RUNNING'))
           AND NOT EXISTS (
             SELECT 1 FROM offboarding_steps o
             JOIN offboarding_requests ro ON ro.id = o.request_id
             WHERE ro.connection_id = r.connection_id AND o.id <> s.id
               AND o.status = 'RUNNING' AND o.locked_until >= now())
       )
       UPDATE offboarding_steps s
       SET status = 'RUNNING', attempts = attempts + 1, claim_token = $3,
           locked_until = now() + ($2 * interval '1 millisecond')
       FROM offboarding_requests r
       WHERE r.id = s.request_id
         AND s.id IN (SELECT id FROM due WHERE n = 1 LIMIT $1)
         AND ((s.status = 'QUEUED' AND s.available_at <= now())
           OR (s.status = 'RUNNING' AND s.locked_until < now()))
       RETURNING s.id, s.request_id, s.organization_id, r.cut_off_by_user_id, s.attempts`,
      [this.batchSize, this.leaseMs, claimToken],
    );
    return rows.map((row) => ({
      id: row.id,
      requestId: row.request_id,
      organizationId: row.organization_id,
      cutOffByUserId: row.cut_off_by_user_id,
      attempts: row.attempts,
      claimToken,
    }));
  }

  async runOnce(): Promise<{ claimed: number; outcomes: StepOutcome[] }> {
    const steps = await this.claim();
    const outcomes: StepOutcome[] = [];
    for (const step of steps) outcomes.push(await this.process(step));
    return { claimed: steps.length, outcomes };
  }

  async process(claimed: ClaimedStep): Promise<StepOutcome> {
    const tenant = trustTenantContext(claimed.organizationId, claimed.cutOffByUserId);
    try {
      const state = await this.read(tenant, claimed);
      if (!state || state.request_status !== 'CUTTING_OFF') return 'stale';
      if (state.connection_status !== 'ACTIVE' && state.connection_status !== 'DEGRADED') {
        return await this.manual(tenant, claimed, 'CONNECTION_INACTIVE');
      }
      const { graph, actionsGraph } = this.options;
      const read = () => readSignInState(graph, state.tenant_id, state.user_object_id);
      const shown =
        state.step === 'BLOCK_SIGN_IN'
          ? (s: { accountEnabled: boolean | null }) => s.accountEnabled === false
          : (s: { sessionsValidFrom: string | null }) =>
              s.sessionsValidFrom !== null &&
              Date.parse(s.sessionsValidFrom) >= state.cut_off_at.getTime() - 60_000;

      let before;
      try {
        before = await read();
      } catch (error) {
        if (!(error instanceof MicrosoftError)) throw error;
        return await this.later(tenant, claimed, 'COULD_NOT_CHECK');
      }
      if (!before) return await this.manual(tenant, claimed, 'USER_NOT_FOUND');
      // Already as it should be: nothing to write.
      if (shown(before)) return await this.done(tenant, claimed);

      try {
        if (state.step === 'BLOCK_SIGN_IN') {
          await blockSignIn(actionsGraph, state.tenant_id, state.user_object_id);
        } else {
          await revokeSessions(actionsGraph, state.tenant_id, state.user_object_id);
        }
      } catch (error) {
        if (!(error instanceof MicrosoftError)) throw error;
        // Refused, such as an administrator Unyzo isn't allowed to block: a person does it.
        if (error.kind === 'forbidden') return await this.manual(tenant, claimed, 'NOT_PERMITTED');
        if (error.kind === 'not_consented') {
          return await this.manual(tenant, claimed, 'WRITE_ACCESS_NOT_ALLOWED');
        }
        if (error.kind === 'rejected') {
          return await this.manual(tenant, claimed, error.code ?? 'Unrecognized');
        }
        // Throttled, unavailable or unknown: both steps are safe to repeat.
        return await this.later(tenant, claimed, 'OUTCOME_UNKNOWN');
      }

      let after;
      try {
        after = await read();
      } catch (error) {
        if (!(error instanceof MicrosoftError)) throw error;
        return await this.later(tenant, claimed, 'COULD_NOT_CHECK');
      }
      if (after && shown(after)) return await this.done(tenant, claimed);
      return await this.manual(tenant, claimed, 'NOT_SHOWN_IN_MICROSOFT');
    } catch (error) {
      if (error instanceof StaleClaim) return 'stale';
      throw error;
    }
  }

  private read(tenant: TrustedTenantContext, claimed: ClaimedStep) {
    return withTenantTransaction(this.options.appPool, tenant, async (_db, client) => {
      const { rows } = await client.query<StepState>(
        `SELECT s.step, r.user_object_id, r.status AS request_status, r.cut_off_at,
                c.external_tenant_id AS tenant_id, c.status AS connection_status
         FROM offboarding_steps s
         JOIN offboarding_requests r ON r.id = s.request_id
         JOIN provider_connections c ON c.id = r.connection_id
         WHERE s.id = $1 AND s.claim_token = $2 AND s.status = 'RUNNING' AND s.automatic`,
        [claimed.id, claimed.claimToken],
      );
      return rows[0] ?? null;
    });
  }

  private holding<T>(
    tenant: TrustedTenantContext,
    claimed: ClaimedStep,
    work: (db: ContextDb, client: pg.PoolClient) => Promise<T>,
  ): Promise<T> {
    return withTenantTransaction(this.options.appPool, tenant, async (db, client) => {
      const held = await client.query(
        `SELECT 1 FROM offboarding_steps
         WHERE id = $1 AND claim_token = $2 AND status = 'RUNNING' FOR UPDATE`,
        [claimed.id, claimed.claimToken],
      );
      if (!held.rowCount) throw new StaleClaim();
      return work(db, client);
    });
  }

  private async later(
    tenant: TrustedTenantContext,
    claimed: ClaimedStep,
    reason: string,
  ): Promise<StepOutcome> {
    if (claimed.attempts >= this.maxAttempts) return this.manual(tenant, claimed, reason);
    const delay = this.retryBaseMs * 2 ** (claimed.attempts - 1);
    await this.holding(tenant, claimed, (_db, client) =>
      client.query(
        `UPDATE offboarding_steps
         SET status = 'QUEUED', claim_token = NULL, locked_until = NULL,
             available_at = now() + ($2 * interval '1 millisecond')
         WHERE id = $1`,
        [claimed.id, delay],
      ),
    );
    return 'retry';
  }

  private async done(tenant: TrustedTenantContext, claimed: ClaimedStep): Promise<StepOutcome> {
    await this.settle(tenant, claimed, 'DONE', null);
    return 'done';
  }

  private async manual(
    tenant: TrustedTenantContext,
    claimed: ClaimedStep,
    error: string,
  ): Promise<StepOutcome> {
    await this.settle(tenant, claimed, 'MANUAL', error);
    return 'manual';
  }

  /** Records the outcome; when no automatic step is left, the request moves to its checklist. */
  private settle(
    tenant: TrustedTenantContext,
    claimed: ClaimedStep,
    status: 'DONE' | 'MANUAL',
    error: string | null,
  ) {
    return this.holding(tenant, claimed, async (db, client) => {
      const { rows } = await client.query<{ step: string }>(
        `UPDATE offboarding_steps
         SET status = $2, error = $3, claim_token = NULL, locked_until = NULL,
             done_at = CASE WHEN $2 = 'DONE' THEN now() END
         WHERE id = $1 RETURNING step`,
        [claimed.id, status, error],
      );
      await recordAllowed(db, tenant, {
        action: status === 'DONE' ? 'offboarding.step_done' : 'offboarding.step_manual',
        correlationId: claimed.claimToken,
        targetType: 'offboarding_request',
        targetId: claimed.requestId,
        metadata: { step: rows[0]?.step ?? 'UNKNOWN', ...(error ? { error } : {}) },
      });
      const left = await client.query(
        `SELECT 1 FROM offboarding_steps
         WHERE request_id = $1 AND automatic AND status IN ('QUEUED', 'RUNNING')`,
        [claimed.requestId],
      );
      if (left.rowCount) return;
      const moved = await client.query(
        `UPDATE offboarding_requests SET status = 'CHECKLIST', updated_at = now()
         WHERE id = $1 AND status = 'CUTTING_OFF'`,
        [claimed.requestId],
      );
      if (moved.rowCount) {
        await recordAllowed(db, tenant, {
          action: 'offboarding.access_cut_off',
          correlationId: claimed.claimToken,
          targetType: 'offboarding_request',
          targetId: claimed.requestId,
        });
      }
    });
  }
}
