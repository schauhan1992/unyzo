import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { recordAllowed } from '@unyzo/auditing';
import type { Permission } from '@unyzo/authorization';
import { OFFBOARDING_STEPS } from '@unyzo/contracts';
import type { OffboardingStatus, OffboardingStep, OffboardingStepStatus } from '@unyzo/database';
import { GraphClient, MicrosoftError, OFFBOARDING_PERMISSIONS } from '@unyzo/microsoft-graph';
import { withTenantTransaction, type ContextDb, type TrustedTenantContext } from '@unyzo/tenancy';
import type pg from 'pg';
import { ApiError } from '../http/errors.js';
import { MICROSOFT_ACTIONS_GRAPH, PG_POOL } from '../tokens.js';
import { LicenseChangesService } from './license-changes.service.js';

const AUTOMATIC: ReadonlySet<OffboardingStep> = new Set(['BLOCK_SIGN_IN', 'REVOKE_SESSIONS']);
const ONE_OPEN_PER_USER = 'offboarding_requests_one_open_per_user';

interface RequestRow {
  id: string;
  connection_id: string;
  user_object_id: string;
  user_principal_name: string;
  display_name: string | null;
  last_day: string;
  manager_object_id: string | null;
  manager_principal_name: string | null;
  reason: string;
  status: OffboardingStatus;
  requested_by_user_id: string;
  requested_by_name: string | null;
  via_organization_id: string | null;
  via_organization_name: string | null;
  created_at: Date;
  approved_by_user_id: string | null;
  approved_by_name: string | null;
  approved_at: Date | null;
  cut_off_by_user_id: string | null;
  cut_off_by_name: string | null;
  cut_off_at: Date | null;
  closed_by_user_id: string | null;
  closed_by_name: string | null;
  closed_at: Date | null;
  close_note: string | null;
  license_request_id: string | null;
  license_request_status: string | null;
  completed_at: Date | null;
  last_day_reached: boolean;
}

const SELECT = `SELECT r.id, r.connection_id, r.user_object_id, r.user_principal_name, r.display_name,
    r.last_day::text AS last_day, r.manager_object_id, r.manager_principal_name, r.reason, r.status,
    r.requested_by_user_id, ru.display_name AS requested_by_name,
    r.via_organization_id, vo.name AS via_organization_name, r.created_at,
    r.approved_by_user_id, au.display_name AS approved_by_name, r.approved_at,
    r.cut_off_by_user_id, xu.display_name AS cut_off_by_name, r.cut_off_at,
    r.closed_by_user_id, cu.display_name AS closed_by_name, r.closed_at, r.close_note,
    r.license_request_id, lr.status AS license_request_status, r.completed_at,
    current_date >= r.last_day AS last_day_reached
  FROM offboarding_requests r
  LEFT JOIN users ru ON ru.id = r.requested_by_user_id
  LEFT JOIN users au ON au.id = r.approved_by_user_id
  LEFT JOIN users xu ON xu.id = r.cut_off_by_user_id
  LEFT JOIN users cu ON cu.id = r.closed_by_user_id
  LEFT JOIN organizations vo ON vo.id = r.via_organization_id
  LEFT JOIN license_change_requests lr ON lr.id = r.license_request_id`;

const personOf = (id: string | null, name: string | null) =>
  id && name !== null ? { id, displayName: name } : null;

function toSummary(r: RequestRow) {
  return {
    id: r.id,
    connectionId: r.connection_id,
    user: {
      objectId: r.user_object_id,
      userPrincipalName: r.user_principal_name,
      displayName: r.display_name,
    },
    lastDay: r.last_day,
    manager:
      r.manager_object_id && r.manager_principal_name
        ? { objectId: r.manager_object_id, userPrincipalName: r.manager_principal_name }
        : null,
    reason: r.reason,
    status: r.status,
    requestedBy: personOf(r.requested_by_user_id, r.requested_by_name),
    viaPartner:
      r.via_organization_id && r.via_organization_name !== null
        ? { id: r.via_organization_id, name: r.via_organization_name }
        : null,
    createdAt: r.created_at,
    approvedBy: personOf(r.approved_by_user_id, r.approved_by_name),
    approvedAt: r.approved_at,
    cutOffBy: personOf(r.cut_off_by_user_id, r.cut_off_by_name),
    cutOffAt: r.cut_off_at,
    closedBy: personOf(r.closed_by_user_id, r.closed_by_name),
    closedAt: r.closed_at,
    closeNote: r.close_note,
    licenseRequest:
      r.license_request_id && r.license_request_status
        ? { id: r.license_request_id, status: r.license_request_status }
        : null,
    completedAt: r.completed_at,
  };
}

function isUniqueViolation(error: unknown, constraint: string): boolean {
  const cause = (error as { cause?: unknown } | null)?.cause ?? error;
  const e = cause as { code?: string; constraint?: string };
  return e.code === '23505' && e.constraint === constraint;
}

/**
 * Offboarding (ADR-029): request, approval by someone else (D49), cutting off access in the worker,
 * a checklist a person confirms (D48), then a license change for the leaver's licenses (D50).
 */
@Injectable()
export class OffboardingService {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    @Inject(MICROSOFT_ACTIONS_GRAPH) private readonly actionsGraph: GraphClient | null,
    @Inject(LicenseChangesService) private readonly licenseChanges: LicenseChangesService,
  ) {}

  findPeople(tenant: TrustedTenantContext, connectionId: string | undefined, q: string) {
    return withTenantTransaction(this.pool, tenant, async (_db, client) => {
      // HR can't read connections, so by default the organization's most recently synced one.
      const chosen =
        connectionId ??
        (
          await client.query<{ id: string }>(
            `SELECT id FROM provider_connections
             WHERE status IN ('ACTIVE', 'DEGRADED') AND current_sync_run_id IS NOT NULL
             ORDER BY last_synced_at DESC NULLS LAST, id LIMIT 1`,
          )
        ).rows[0]?.id;
      if (!chosen) {
        throw new ApiError(409, 'CONNECTION_NOT_READY', 'No synced Microsoft 365 tenant yet');
      }
      const run = await this.currentRun(client, chosen);
      const pattern = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      const { rows } = await client.query<{
        object_id: string;
        user_principal_name: string;
        display_name: string | null;
        account_enabled: boolean | null;
      }>(
        `SELECT object_id, user_principal_name, display_name, account_enabled FROM provider_users
         WHERE sync_run_id = $1 AND (display_name ILIKE $2 OR user_principal_name ILIKE $2)
         ORDER BY sort_name, object_id LIMIT 20`,
        [run, pattern],
      );
      return {
        data: rows.map((u) => ({
          connectionId: chosen,
          objectId: u.object_id,
          userPrincipalName: u.user_principal_name,
          displayName: u.display_name,
          accountEnabled: u.account_enabled,
        })),
      };
    });
  }

  list(tenant: TrustedTenantContext) {
    return withTenantTransaction(this.pool, tenant, async (_db, client) => {
      const { rows } = await client.query<RequestRow>(
        `${SELECT} ORDER BY r.created_at DESC, r.id LIMIT 200`,
      );
      return { data: rows.map(toSummary) };
    });
  }

  get(tenant: TrustedTenantContext, requestId: string) {
    return withTenantTransaction(this.pool, tenant, (_db, client) =>
      this.detail(client, requestId),
    );
  }

  private async detail(client: pg.PoolClient, requestId: string) {
    const { rows } = await client.query<RequestRow>(`${SELECT} WHERE r.id = $1`, [requestId]);
    const row = rows[0];
    if (!row) throw new ApiError(404, 'NOT_FOUND', 'Offboarding not found');
    const steps = await client.query<{
      step: OffboardingStep;
      automatic: boolean;
      status: OffboardingStepStatus;
      error: string | null;
      note: string | null;
      done_by_user_id: string | null;
      done_by_name: string | null;
      done_at: Date | null;
    }>(
      `SELECT s.step, s.automatic, s.status, s.error, s.note, s.done_by_user_id,
              u.display_name AS done_by_name, s.done_at
       FROM offboarding_steps s LEFT JOIN users u ON u.id = s.done_by_user_id
       WHERE s.request_id = $1 ORDER BY s.position`,
      [requestId],
    );
    const licenses = await client.query<{
      sku_id: string;
      sku_part_number: string | null;
      direct: boolean;
    }>(
      `SELECT DISTINCT a.sku_id, s.sku_part_number, a.assigned_by_group IS NULL AS direct
       FROM provider_connections c
       JOIN license_assignments a ON a.sync_run_id = c.current_sync_run_id
       LEFT JOIN tenant_skus s ON s.sync_run_id = a.sync_run_id AND s.sku_id = a.sku_id
       WHERE c.id = $1 AND a.user_object_id = $2
       ORDER BY s.sku_part_number, a.sku_id, direct DESC`,
      [row.connection_id, row.user_object_id],
    );
    return {
      ...toSummary(row),
      steps: steps.rows.map((s) => ({
        step: s.step,
        automatic: s.automatic,
        status: s.status,
        error: s.error,
        note: s.note,
        doneBy: personOf(s.done_by_user_id, s.done_by_name),
        doneAt: s.done_at,
      })),
      licenses: licenses.rows.map((l) => ({
        skuId: l.sku_id,
        partNumber: l.sku_part_number,
        source: l.direct ? ('DIRECT' as const) : ('GROUP' as const),
      })),
    };
  }

  // ---- Asking and deciding (D49) ----

  async request(
    tenant: TrustedTenantContext,
    body: {
      connectionId: string;
      userObjectId: string;
      lastDay: string;
      managerObjectId: string | null;
      reason: string;
    },
    correlationId: string,
  ) {
    const id = randomUUID();
    try {
      return await withTenantTransaction(this.pool, tenant, async (db, client) => {
        const run = await this.currentRun(client, body.connectionId);
        const invalid = (message: string) => new ApiError(400, 'INVALID_CHANGE', message);
        const window = await client.query<{ ok: boolean }>(
          `SELECT $1::date BETWEEN current_date - 90 AND current_date + 365 AS ok`,
          [body.lastDay],
        );
        if (!window.rows[0]?.ok) {
          throw invalid('The last day must be within 90 days ago and a year from now');
        }
        if (body.managerObjectId === body.userObjectId) {
          throw invalid('The leaver can’t hand over to themselves');
        }
        const people = await client.query<{
          object_id: string;
          user_principal_name: string;
          display_name: string | null;
        }>(
          `SELECT object_id, user_principal_name, display_name FROM provider_users
           WHERE sync_run_id = $1 AND object_id = ANY ($2::uuid[])`,
          [run, [body.userObjectId, ...(body.managerObjectId ? [body.managerObjectId] : [])]],
        );
        const leaver = people.rows.find((p) => p.object_id === body.userObjectId);
        const manager = body.managerObjectId
          ? people.rows.find((p) => p.object_id === body.managerObjectId)
          : null;
        if (!leaver || manager === undefined) {
          throw invalid('The leaver and the manager must be in the connection’s last sync');
        }
        await client.query(
          `INSERT INTO offboarding_requests (id, organization_id, connection_id, user_object_id,
             user_principal_name, display_name, last_day, manager_object_id,
             manager_principal_name, reason, status, requested_by_user_id, via_grant_id,
             via_organization_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'REQUESTED', $11, $12, $13)`,
          [
            id,
            tenant.organizationId,
            body.connectionId,
            leaver.object_id,
            leaver.user_principal_name,
            leaver.display_name,
            body.lastDay,
            manager?.object_id ?? null,
            manager?.user_principal_name ?? null,
            body.reason,
            tenant.userId,
            tenant.grant?.id ?? null,
            tenant.grant?.providerOrganizationId ?? null,
          ],
        );
        for (const [index, step] of OFFBOARDING_STEPS.entries()) {
          await client.query(
            `INSERT INTO offboarding_steps (id, organization_id, request_id, step, position,
               automatic)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [randomUUID(), tenant.organizationId, id, step, index + 1, AUTOMATIC.has(step)],
          );
        }
        await this.audit(db, tenant, 'offboarding.requested', id, correlationId, {
          lastDay: body.lastDay,
          handover: manager ? 'MANAGER' : 'NONE',
        });
        return this.detail(client, id);
      });
    } catch (error) {
      if (!isUniqueViolation(error, ONE_OPEN_PER_USER)) throw error;
      throw new ApiError(409, 'ALREADY_OFFBOARDING', 'This person is already being offboarded');
    }
  }

  approve(tenant: TrustedTenantContext, requestId: string, correlationId: string) {
    return this.transition(tenant, requestId, async (r, db, client) => {
      if (r.status !== 'REQUESTED') throw this.invalid('requested');
      if (r.requested_by_user_id === tenant.userId) {
        throw new ApiError(403, 'OWN_REQUEST', 'Someone other than the requester must approve it');
      }
      await client.query(
        `UPDATE offboarding_requests SET status = 'APPROVED', approved_by_user_id = $2,
           approved_at = now(), updated_at = now() WHERE id = $1`,
        [requestId, tenant.userId],
      );
      await this.audit(db, tenant, 'offboarding.approved', requestId, correlationId);
    });
  }

  reject(tenant: TrustedTenantContext, requestId: string, note: string, correlationId: string) {
    return this.transition(tenant, requestId, async (r, db, client) => {
      if (r.status !== 'REQUESTED') throw this.invalid('requested');
      if (r.requested_by_user_id === tenant.userId) {
        throw new ApiError(403, 'OWN_REQUEST', 'Cancel your own request instead of rejecting it');
      }
      await this.close(client, requestId, 'REJECTED', tenant.userId, note);
      await this.audit(db, tenant, 'offboarding.rejected', requestId, correlationId);
    });
  }

  cancel(
    tenant: TrustedTenantContext,
    permissions: ReadonlySet<Permission>,
    requestId: string,
    correlationId: string,
  ) {
    return this.transition(tenant, requestId, async (r, db, client) => {
      // Once access is cut off, it can only be finished, never undone here.
      if (!['REQUESTED', 'APPROVED'].includes(r.status)) {
        throw this.invalid('requested or approved');
      }
      if (r.requested_by_user_id !== tenant.userId && !permissions.has('offboarding.approve')) {
        throw new ApiError(
          403,
          'NOT_YOURS',
          'Only the person who asked, or someone who can approve, can cancel it',
        );
      }
      await this.close(client, requestId, 'CANCELLED', tenant.userId, null);
      await this.audit(db, tenant, 'offboarding.cancelled', requestId, correlationId, {
        previousStatus: r.status,
      });
    });
  }

  // ---- Cutting off access ----

  /**
   * On or after the last day: queues blocking sign-in and ending sessions for the worker. Where
   * Unyzo can't do them (no actions app, no write access, or the permissions not granted), they
   * become checklist items at once, saying why.
   */
  async cutOff(tenant: TrustedTenantContext, requestId: string, correlationId: string) {
    const cannot = await this.whyNotAutomatic(tenant, requestId);
    return this.transition(tenant, requestId, async (r, db, client) => {
      if (r.status !== 'APPROVED') throw this.invalid('approved');
      if (!r.last_day_reached) {
        throw new ApiError(409, 'TOO_EARLY', `Access is cut off on or after ${r.last_day}`);
      }
      await client.query(
        `UPDATE offboarding_requests
         SET status = $3, cut_off_by_user_id = $2, cut_off_at = now(), updated_at = now()
         WHERE id = $1`,
        [requestId, tenant.userId, cannot ? 'CHECKLIST' : 'CUTTING_OFF'],
      );
      await client.query(
        cannot
          ? `UPDATE offboarding_steps SET status = 'MANUAL', error = $2
             WHERE request_id = $1 AND automatic`
          : `UPDATE offboarding_steps SET status = 'QUEUED', available_at = now()
             WHERE request_id = $1 AND automatic`,
        cannot ? [requestId, cannot] : [requestId],
      );
      await this.audit(db, tenant, 'offboarding.cut_off_started', requestId, correlationId, {
        automatic: !cannot,
        ...(cannot ? { reason: cannot } : {}),
      });
    });
  }

  /** Null when the worker can do both steps; otherwise why not. */
  private async whyNotAutomatic(
    tenant: TrustedTenantContext,
    requestId: string,
  ): Promise<string | null> {
    const { rows } = await withTenantTransaction(this.pool, tenant, (_db, client) =>
      client.query<{ tenant_id: string; write_access: string }>(
        `SELECT c.external_tenant_id AS tenant_id, c.write_access
         FROM offboarding_requests r JOIN provider_connections c ON c.id = r.connection_id
         WHERE r.id = $1`,
        [requestId],
      ),
    );
    const found = rows[0];
    if (!found) throw new ApiError(404, 'NOT_FOUND', 'Offboarding not found');
    if (!this.actionsGraph) return 'WRITE_ACCESS_NOT_SET_UP';
    if (found.write_access !== 'ALLOWED') return 'WRITE_ACCESS_NOT_ALLOWED';
    try {
      const granted = await this.actionsGraph.grantedPermissions(found.tenant_id);
      return OFFBOARDING_PERMISSIONS.every((p) => granted.includes(p))
        ? null
        : 'PERMISSION_MISSING';
    } catch (error) {
      if (!(error instanceof MicrosoftError)) throw error;
      if (error.kind === 'not_consented') return 'WRITE_ACCESS_NOT_ALLOWED';
      throw new ApiError(502, 'MICROSOFT_UNAVAILABLE', 'Microsoft 365 could not be reached');
    }
  }

  // ---- The checklist (D48) ----

  confirm(
    tenant: TrustedTenantContext,
    requestId: string,
    body: { step: OffboardingStep; outcome: 'DONE' | 'NOT_NEEDED'; note: string },
    correlationId: string,
  ) {
    return this.transition(tenant, requestId, async (r, db, client) => {
      if (r.status !== 'CHECKLIST') throw this.invalid('at its checklist');
      if (body.step === 'HOLDS_CHECKED' && body.outcome === 'NOT_NEEDED') {
        throw new ApiError(
          400,
          'INVALID_CHANGE',
          'Legal hold and retention are always checked before licenses are taken back',
        );
      }
      // A person confirms checklist steps, and automatic steps Unyzo couldn't do.
      const updated = await client.query(
        `UPDATE offboarding_steps
         SET status = $3, note = $4, done_by_user_id = $5, done_at = now()
         WHERE request_id = $1 AND step = $2
           AND ((NOT automatic AND status = 'PENDING') OR (automatic AND status = 'MANUAL'))`,
        [requestId, body.step, body.outcome, body.note, tenant.userId],
      );
      if (!updated.rowCount) {
        throw new ApiError(400, 'INVALID_CHANGE', 'That step isn’t waiting for a person');
      }
      await this.audit(db, tenant, 'offboarding.step_confirmed', requestId, correlationId, {
        step: body.step,
        outcome: body.outcome,
      });
    });
  }

  // ---- Licenses, then complete (D50) ----

  async requestLicenses(tenant: TrustedTenantContext, requestId: string, correlationId: string) {
    const state = await withTenantTransaction(this.pool, tenant, async (_db, client) => {
      const { rows } = await client.query<RequestRow>(`${SELECT} WHERE r.id = $1`, [requestId]);
      const r = rows[0];
      if (!r) throw new ApiError(404, 'NOT_FOUND', 'Offboarding not found');
      if (r.status !== 'CHECKLIST') throw this.invalid('at its checklist');
      const open = await client.query(
        `SELECT 1 FROM offboarding_steps
         WHERE request_id = $1 AND status NOT IN ('DONE', 'NOT_NEEDED')`,
        [requestId],
      );
      if (open.rowCount) {
        throw new ApiError(
          409,
          'CHECKLIST_OPEN',
          'Finish the checklist first: holds and retention must be confirmed',
        );
      }
      const direct = await client.query<{ sku_id: string }>(
        `SELECT DISTINCT a.sku_id FROM provider_connections c
         JOIN license_assignments a ON a.sync_run_id = c.current_sync_run_id
         WHERE c.id = $1 AND a.user_object_id = $2 AND a.assigned_by_group IS NULL
         ORDER BY a.sku_id`,
        [r.connection_id, r.user_object_id],
      );
      return { row: r, skus: direct.rows.map((d) => d.sku_id) };
    });

    // The usual license change: dry run, approval, run (ADR-026, ADR-027). None if nothing direct.
    let licenseRequestId: string | null = null;
    if (state.skus.length > 0) {
      const created = await this.licenseChanges.create(
        tenant,
        {
          from: 'MANUAL',
          connectionId: state.row.connection_id,
          reason: `Offboarding ${state.row.display_name ?? state.row.user_principal_name}`,
          lines: [
            {
              userObjectId: state.row.user_object_id,
              change: 'REMOVE',
              removeSkuIds: state.skus,
              addSkuId: null,
            },
          ],
        },
        correlationId,
      );
      licenseRequestId = created.id;
    }

    return this.transition(tenant, requestId, async (r, db, client) => {
      if (r.status !== 'CHECKLIST') throw this.invalid('at its checklist');
      await client.query(
        `UPDATE offboarding_requests
         SET status = 'COMPLETED', license_request_id = $2, completed_at = now(), updated_at = now()
         WHERE id = $1`,
        [requestId, licenseRequestId],
      );
      await this.audit(db, tenant, 'offboarding.completed', requestId, correlationId, {
        licenseChange: licenseRequestId ? 'REQUESTED' : 'NONE_HELD_DIRECTLY',
      });
    });
  }

  // ---- Helpers ----

  private async currentRun(client: pg.PoolClient, connectionId: string): Promise<string> {
    const { rows } = await client.query<{ status: string; run: string | null }>(
      'SELECT status, current_sync_run_id AS run FROM provider_connections WHERE id = $1',
      [connectionId],
    );
    const connection = rows[0];
    if (!connection) throw new ApiError(404, 'NOT_FOUND', 'Connection not found');
    if (!['ACTIVE', 'DEGRADED'].includes(connection.status) || !connection.run) {
      throw new ApiError(
        409,
        'CONNECTION_NOT_READY',
        'This connection must be active and synced first',
      );
    }
    return connection.run;
  }

  private async close(
    client: pg.PoolClient,
    requestId: string,
    status: 'REJECTED' | 'CANCELLED',
    userId: string,
    note: string | null,
  ) {
    await client.query(
      `UPDATE offboarding_requests
       SET status = $2, closed_by_user_id = $3, closed_at = now(), close_note = $4,
           updated_at = now()
       WHERE id = $1`,
      [requestId, status, userId, note],
    );
  }

  private transition(
    tenant: TrustedTenantContext,
    requestId: string,
    apply: (r: RequestRow, db: ContextDb, client: pg.PoolClient) => Promise<void>,
  ) {
    return withTenantTransaction(this.pool, tenant, async (db, client) => {
      const locked = await client.query(
        'SELECT id FROM offboarding_requests WHERE id = $1 FOR UPDATE',
        [requestId],
      );
      if (!locked.rowCount) throw new ApiError(404, 'NOT_FOUND', 'Offboarding not found');
      const { rows } = await client.query<RequestRow>(`${SELECT} WHERE r.id = $1`, [requestId]);
      const row = rows[0];
      if (!row) throw new ApiError(404, 'NOT_FOUND', 'Offboarding not found');
      await apply(row, db, client);
      return this.detail(client, requestId);
    });
  }

  private invalid(expected: string) {
    return new ApiError(409, 'INVALID_TRANSITION', `Only an offboarding ${expected} can do that`);
  }

  private audit(
    db: ContextDb,
    tenant: TrustedTenantContext,
    action: string,
    requestId: string,
    correlationId: string,
    metadata: Record<string, string | number | boolean | null> = {},
  ) {
    return recordAllowed(db, tenant, {
      action,
      correlationId,
      targetType: 'offboarding_request',
      targetId: requestId,
      metadata,
    });
  }
}
