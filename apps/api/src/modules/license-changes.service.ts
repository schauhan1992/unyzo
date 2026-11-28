import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { recordAllowed } from '@unyzo/auditing';
import type { Permission } from '@unyzo/authorization';
import {
  APPROVAL_DAYS,
  CHECK_REASONS,
  DRY_RUN_FRESH_HOURS,
  MAX_CHANGE_LINES,
} from '@unyzo/contracts';
import type {
  CheckResult,
  LicenseChange,
  LicenseChangeStatus,
  LineRunStatus,
} from '@unyzo/database';
import {
  ACTIONS_APP_PERMISSIONS,
  buildAdminConsentUrl,
  GraphClient,
  MicrosoftError,
  readLiveSeats,
  readLiveUser,
  type LiveUser,
} from '@unyzo/microsoft-graph';
import { DOWNGRADE_PAIRS, USAGE_PROFILE_PAIRS } from '@unyzo/optimization';
import { withTenantTransaction, type ContextDb, type TrustedTenantContext } from '@unyzo/tenancy';
import type pg from 'pg';
import type { ApiConfig } from '../config.js';
import { ApiError } from '../http/errors.js';
import { actorMicrosoftTenant, type Actor } from '../http/request.js';
import { API_CONFIG, MICROSOFT_ACTIONS_GRAPH, MICROSOFT_GRAPH, PG_POOL } from '../tokens.js';

export const MICROSOFT_WRITE_CONSENT_CALLBACK_PATH = '/connections/microsoft/write-callback';
const FLOW_SECRET = /^[A-Za-z0-9_-]{43}$/;
const ONE_OPEN_PER_USER = 'license_change_lines_one_open_per_user';
const WRITE_PERMISSION = ACTIONS_APP_PERMISSIONS[0];

type Reason = (typeof CHECK_REASONS)[number];
const REFUSING: ReadonlySet<Reason> = new Set([
  'USER_NOT_FOUND',
  'NOT_HELD',
  'GROUP_ONLY',
  'ALREADY_HELD',
  'NO_FREE_SEAT',
  'NO_USAGE_LOCATION',
  'WRITE_ACCESS_NOT_ALLOWED',
  'WRITE_ACCESS_NOT_SET_UP',
  'COULD_NOT_CHECK',
]);

/** OPT-005 and OPT-009 swap to the smaller plan their catalog names (ADR-021, ADR-022). */
const SWAP_TARGETS: Record<string, ReadonlyMap<string, string>> = {
  'OPT-005': new Map(DOWNGRADE_PAIRS.map((p) => [p.from.skuId, p.to.skuId])),
  'OPT-009': new Map(USAGE_PROFILE_PAIRS.map((p) => [p.from.skuId, p.to.skuId])),
};
const FROM_RECOMMENDATIONS = ['OPT-002', 'OPT-003', 'OPT-004', 'OPT-005', 'OPT-009'];

/** What the status means now: an approval past its date has expired (D37), whoever looks. */
const EFFECTIVE_STATUS = `CASE WHEN r.status = 'APPROVED' AND r.approval_expires_at <= now()
  THEN 'EXPIRED' ELSE r.status END`;

interface LineInput {
  userObjectId: string;
  change: LicenseChange;
  removeSkuIds: string[];
  addSkuId: string | null;
  recommendationId: string | null;
}

interface StoredLine {
  id: string;
  user_object_id: string;
  change: LicenseChange;
  remove_sku_ids: string[];
  add_sku_id: string | null;
}

interface LineResult {
  id: string;
  result: CheckResult;
  reasons: Reason[];
  observed: LiveUser | null;
}

interface RequestRow {
  id: string;
  connection_id: string;
  source: 'RECOMMENDATIONS' | 'MANUAL';
  reason: string;
  status: LicenseChangeStatus;
  requested_by_user_id: string;
  requested_by_name: string | null;
  via_organization_id: string | null;
  via_organization_name: string | null;
  created_at: Date;
  dry_run_at: Date;
  dry_run_fresh: boolean;
  approved_by_user_id: string | null;
  approved_by_name: string | null;
  approved_at: Date | null;
  approval_expires_at: Date | null;
  closed_by_user_id: string | null;
  closed_by_name: string | null;
  closed_at: Date | null;
  close_note: string | null;
  run_by_user_id: string | null;
  run_by_name: string | null;
  run_started_at: Date | null;
  finished_at: Date | null;
  ok: number;
  warning: number;
  refused: number;
  run_pending: number;
  run_done: number;
  run_failed: number;
}

const REQUEST_SELECT = `SELECT r.id, r.connection_id, r.source, r.reason, ${EFFECTIVE_STATUS} AS status,
    r.requested_by_user_id, ru.display_name AS requested_by_name,
    r.via_organization_id, vo.name AS via_organization_name,
    r.created_at, r.dry_run_at,
    r.dry_run_at > now() - make_interval(hours => ${DRY_RUN_FRESH_HOURS}) AS dry_run_fresh,
    r.approved_by_user_id, au.display_name AS approved_by_name, r.approved_at,
    r.approval_expires_at,
    r.closed_by_user_id, cu.display_name AS closed_by_name, r.closed_at, r.close_note,
    (SELECT count(*) FILTER (WHERE l.check_result = 'OK') FROM license_change_lines l
      WHERE l.request_id = r.id)::int AS ok,
    (SELECT count(*) FILTER (WHERE l.check_result = 'WARNING') FROM license_change_lines l
      WHERE l.request_id = r.id)::int AS warning,
    (SELECT count(*) FILTER (WHERE l.check_result = 'REFUSED') FROM license_change_lines l
      WHERE l.request_id = r.id)::int AS refused,
    r.run_by_user_id, xu.display_name AS run_by_name, r.run_started_at, r.finished_at,
    (SELECT count(*) FILTER (WHERE l.run_status IN ('QUEUED', 'RUNNING'))
      FROM license_change_lines l WHERE l.request_id = r.id)::int AS run_pending,
    (SELECT count(*) FILTER (WHERE l.run_status = 'DONE')
      FROM license_change_lines l WHERE l.request_id = r.id)::int AS run_done,
    (SELECT count(*) FILTER (WHERE l.run_status = 'FAILED')
      FROM license_change_lines l WHERE l.request_id = r.id)::int AS run_failed
  FROM license_change_requests r
  LEFT JOIN users ru ON ru.id = r.requested_by_user_id
  LEFT JOIN users au ON au.id = r.approved_by_user_id
  LEFT JOIN users cu ON cu.id = r.closed_by_user_id
  LEFT JOIN users xu ON xu.id = r.run_by_user_id
  LEFT JOIN organizations vo ON vo.id = r.via_organization_id`;

function personOf(id: string | null, name: string | null) {
  return id && name !== null ? { id, displayName: name } : null;
}

function toSummary(row: RequestRow) {
  return {
    id: row.id,
    connectionId: row.connection_id,
    source: row.source,
    reason: row.reason,
    status: row.status,
    requestedBy: personOf(row.requested_by_user_id, row.requested_by_name),
    viaPartner:
      row.via_organization_id && row.via_organization_name !== null
        ? { id: row.via_organization_id, name: row.via_organization_name }
        : null,
    createdAt: row.created_at,
    dryRunAt: row.dry_run_at,
    dryRunFresh: row.dry_run_fresh,
    approvedBy: personOf(row.approved_by_user_id, row.approved_by_name),
    approvedAt: row.approved_at,
    approvalExpiresAt: row.approval_expires_at,
    closedBy: personOf(row.closed_by_user_id, row.closed_by_name),
    closedAt: row.closed_at,
    closeNote: row.close_note,
    counts: { ok: row.ok, warning: row.warning, refused: row.refused },
    // The run (ADR-027): who started it, and each user's progress.
    runBy: personOf(row.run_by_user_id, row.run_by_name),
    runStartedAt: row.run_started_at,
    finishedAt: row.finished_at,
    progress: { pending: row.run_pending, done: row.run_done, failed: row.run_failed },
  };
}

function isOneOpenPerUserViolation(error: unknown): boolean {
  const cause =
    (error as { cause?: { code?: string; constraint?: string } } | null)?.cause ?? error;
  const { code, constraint } = cause as { code?: string; constraint?: string };
  return code === '23505' && constraint === ONE_OPEN_PER_USER;
}

/**
 * License change requests (ADR-026): separate write consent, dry runs against Microsoft, and
 * approval by someone other than the requester. Nothing here writes to Microsoft 365.
 */
@Injectable()
export class LicenseChangesService {
  private readonly logger = new Logger('LicenseChanges');

  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
    @Inject(MICROSOFT_GRAPH) private readonly graph: GraphClient | null,
    @Inject(MICROSOFT_ACTIONS_GRAPH) private readonly actionsGraph: GraphClient | null,
  ) {}

  // ---- Write access (D22) ----

  async startWriteConsent(tenant: TrustedTenantContext, actor: Actor, connectionId: string) {
    const { clientId, userTenantId } = this.requireWriteSetup(actor);
    const connection = await this.activeConnection(tenant, connectionId);
    if (connection.tenantId !== userTenantId) {
      throw new ApiError(
        403,
        'TENANT_MISMATCH',
        'Sign in with an account from this connection’s Microsoft 365 tenant',
      );
    }
    const flowSecret = randomBytes(32).toString('base64url');
    return {
      consentUrl: buildAdminConsentUrl({
        clientId,
        redirectUri: `${this.config.WEB_BASE_URL}${MICROSOFT_WRITE_CONSENT_CALLBACK_PATH}`,
        state: this.consentState(flowSecret, tenant, connectionId),
      }),
      flowSecret,
    };
  }

  async completeWriteConsent(
    tenant: TrustedTenantContext,
    actor: Actor,
    connectionId: string,
    body: { tenantId: string; state: string; flowSecret: string },
    correlationId: string,
  ) {
    const { graph, userTenantId } = this.requireWriteSetup(actor);
    if (!this.stateMatches(body.flowSecret, body.state, tenant, connectionId)) {
      throw new ApiError(
        400,
        'CONSENT_FLOW_INVALID',
        'That approval attempt could not be completed',
      );
    }
    const connection = await this.activeConnection(tenant, connectionId);
    // Microsoft warns the returned tenant can be forged: it must be the caller's own and the
    // connection's.
    const tenantId = body.tenantId.trim().toLowerCase();
    if (tenantId !== userTenantId || tenantId !== connection.tenantId) {
      throw new ApiError(
        403,
        'TENANT_MISMATCH',
        'You can only allow changes for the connected tenant you are signed in with',
      );
    }

    let permissions: string[];
    try {
      permissions = await graph.grantedPermissions(tenantId);
    } catch (error) {
      throw this.microsoftFailure(error, correlationId);
    }
    if (!permissions.includes(WRITE_PERMISSION)) {
      throw new ApiError(
        400,
        'MISSING_PERMISSIONS',
        'Microsoft didn’t grant the permission to change licenses',
        { missing: WRITE_PERMISSION },
      );
    }

    return withTenantTransaction(this.pool, tenant, async (db, client) => {
      const { rows } = await client.query<{
        write_access: string;
        write_allowed_at: Date;
        write_checked_at: Date;
      }>(
        `UPDATE provider_connections
         SET write_access = 'ALLOWED', write_allowed_by_user_id = $2, write_allowed_at = now(),
             write_checked_at = now()
         WHERE id = $1 AND status IN ('ACTIVE', 'DEGRADED')
         RETURNING write_access, write_allowed_at, write_checked_at`,
        [connectionId, tenant.userId],
      );
      const saved = rows[0];
      if (!saved) throw new ApiError(409, 'CONNECTION_INACTIVE', 'This connection isn’t active');
      await recordAllowed(db, tenant, {
        action: 'connection.write_access_allowed',
        correlationId,
        targetType: 'connection',
        targetId: connectionId,
        metadata: { tenantId, permission: WRITE_PERMISSION },
      });
      return {
        connectionId,
        writeAccess: 'ALLOWED' as const,
        writeAllowedAt: saved.write_allowed_at,
        writeCheckedAt: saved.write_checked_at,
      };
    });
  }

  // ---- Reading ----

  list(tenant: TrustedTenantContext) {
    return withTenantTransaction(this.pool, tenant, async (_db, client) => {
      const { rows } = await client.query<RequestRow>(
        `${REQUEST_SELECT} ORDER BY r.created_at DESC, r.id LIMIT 200`,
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
    const { rows } = await client.query<RequestRow>(`${REQUEST_SELECT} WHERE r.id = $1`, [
      requestId,
    ]);
    const row = rows[0];
    if (!row) throw new ApiError(404, 'NOT_FOUND', 'License change request not found');
    // Names come from the connection's current snapshot, where it still has the license.
    const lines = await client.query<{
      id: string;
      position: number;
      user_object_id: string;
      user_principal_name: string;
      display_name: string | null;
      change: LicenseChange;
      remove: { skuId: string; partNumber: string | null }[];
      add_sku_id: string | null;
      add_part_number: string | null;
      recommendation_id: string | null;
      rule_code: string | null;
      check_result: CheckResult;
      check_reasons: Reason[];
      run_status: LineRunStatus;
      run_error: string | null;
      finished_at: Date | null;
    }>(
      `SELECT l.id, l.position, l.user_object_id, l.user_principal_name, l.display_name, l.change,
              COALESCE((
                SELECT jsonb_agg(jsonb_build_object('skuId', x.sku, 'partNumber', s.sku_part_number)
                                 ORDER BY x.ord)
                FROM unnest(l.remove_sku_ids) WITH ORDINALITY AS x(sku, ord)
                LEFT JOIN tenant_skus s ON s.sync_run_id = c.current_sync_run_id AND s.sku_id = x.sku
              ), '[]'::jsonb) AS remove,
              l.add_sku_id, a.sku_part_number AS add_part_number,
              l.recommendation_id, rec.rule_code, l.check_result, l.check_reasons,
              l.run_status, l.run_error, l.finished_at
       FROM license_change_lines l
       JOIN license_change_requests r ON r.id = l.request_id
       JOIN provider_connections c ON c.id = r.connection_id
       LEFT JOIN tenant_skus a ON a.sync_run_id = c.current_sync_run_id AND a.sku_id = l.add_sku_id
       LEFT JOIN recommendations rec ON rec.id = l.recommendation_id
       WHERE l.request_id = $1
       ORDER BY l.position`,
      [requestId],
    );
    return {
      ...toSummary(row),
      lines: lines.rows.map((l) => ({
        id: l.id,
        position: l.position,
        user: {
          objectId: l.user_object_id,
          userPrincipalName: l.user_principal_name,
          displayName: l.display_name,
        },
        change: l.change,
        remove: l.remove,
        add: l.add_sku_id ? { skuId: l.add_sku_id, partNumber: l.add_part_number } : null,
        recommendation:
          l.recommendation_id && l.rule_code
            ? { id: l.recommendation_id, ruleCode: l.rule_code }
            : null,
        checkResult: l.check_result,
        checkReasons: l.check_reasons,
        runStatus: l.run_status,
        runError: l.run_error,
        finishedAt: l.finished_at,
      })),
    };
  }

  // ---- Creating ----

  async create(
    tenant: TrustedTenantContext,
    body:
      | {
          from: 'RECOMMENDATIONS';
          connectionId: string;
          reason: string;
          recommendationIds: string[];
        }
      | {
          from: 'MANUAL';
          connectionId: string;
          reason: string;
          lines: {
            userObjectId: string;
            change: LicenseChange;
            removeSkuIds: string[];
            addSkuId: string | null;
          }[];
        },
    correlationId: string,
  ) {
    const requestId = randomUUID();
    try {
      await withTenantTransaction(this.pool, tenant, async (db, client) => {
        const syncRunId = await this.readySnapshot(client, body.connectionId);
        const inputs =
          body.from === 'RECOMMENDATIONS'
            ? await this.fromRecommendations(client, body.connectionId, syncRunId, [
                ...new Set(body.recommendationIds),
              ])
            : body.lines.map((l) => ({ ...l, recommendationId: null }));
        const users = await this.validate(client, syncRunId, inputs);

        await client.query(
          `INSERT INTO license_change_requests (id, organization_id, connection_id, source, reason,
             status, requested_by_user_id, via_grant_id, via_organization_id, dry_run_at)
           VALUES ($1, $2, $3, $4, $5, 'REFUSED', $6, $7, $8, now())`,
          [
            requestId,
            tenant.organizationId,
            body.connectionId,
            body.from,
            body.reason,
            tenant.userId,
            tenant.grant?.id ?? null,
            tenant.grant?.providerOrganizationId ?? null,
          ],
        );
        for (const [index, line] of inputs.entries()) {
          const user = users.get(line.userObjectId);
          await client.query(
            `INSERT INTO license_change_lines (id, organization_id, request_id, position,
               user_object_id, user_principal_name, display_name, change, remove_sku_ids,
               add_sku_id, recommendation_id, check_result, check_reasons)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'REFUSED', '{COULD_NOT_CHECK}')`,
            [
              randomUUID(),
              tenant.organizationId,
              requestId,
              index + 1,
              line.userObjectId,
              user?.userPrincipalName,
              user?.displayName ?? null,
              line.change,
              line.removeSkuIds,
              line.addSkuId,
              line.recommendationId,
            ],
          );
        }
        await recordAllowed(db, tenant, {
          action: 'license_change.requested',
          correlationId,
          targetType: 'license_change_request',
          targetId: requestId,
          metadata: {
            connectionId: body.connectionId,
            source: body.from,
            users: inputs.length,
            removals: inputs.filter((l) => l.change === 'REMOVE').length,
            assignments: inputs.filter((l) => l.change === 'ASSIGN').length,
            swaps: inputs.filter((l) => l.change === 'SWAP').length,
          },
        });
      });
    } catch (error) {
      if (!isOneOpenPerUserViolation(error)) throw error;
      throw new ApiError(
        409,
        'USER_IN_OPEN_REQUEST',
        'A user in this request is already in another open license change request',
      );
    }
    return this.dryRun(tenant, requestId, correlationId);
  }

  /** A connection that's active and synced: its current snapshot, which names users and licenses. */
  private async readySnapshot(client: pg.PoolClient, connectionId: string): Promise<string> {
    const { rows } = await client.query<{ status: string; current_sync_run_id: string | null }>(
      'SELECT status, current_sync_run_id FROM provider_connections WHERE id = $1',
      [connectionId],
    );
    const connection = rows[0];
    if (!connection) throw new ApiError(404, 'NOT_FOUND', 'Connection not found');
    if (!['ACTIVE', 'DEGRADED'].includes(connection.status) || !connection.current_sync_run_id) {
      throw new ApiError(
        409,
        'CONNECTION_NOT_READY',
        'This connection must be active and synced before licenses can be changed',
      );
    }
    return connection.current_sync_run_id;
  }

  /**
   * D36: approved recommendations for users, from this connection. OPT-002 and OPT-003 remove every
   * license the user holds directly; OPT-004 the direct copy; OPT-005 and OPT-009 swap to the smaller
   * plan.
   */
  private async fromRecommendations(
    client: pg.PoolClient,
    connectionId: string,
    syncRunId: string,
    ids: string[],
  ): Promise<LineInput[]> {
    const { rows } = await client.query<{
      id: string;
      rule_code: string;
      provider_user_object_id: string;
      sku_id: string | null;
      direct: string[];
    }>(
      `SELECT rec.id, rec.rule_code, rec.provider_user_object_id, rec.sku_id,
              COALESCE((SELECT array_agg(DISTINCT a.sku_id ORDER BY a.sku_id)
                        FROM license_assignments a
                        WHERE a.sync_run_id = $3 AND a.user_object_id = rec.provider_user_object_id
                          AND a.assigned_by_group IS NULL), '{}') AS direct
       FROM recommendations rec
       JOIN optimization_runs run ON run.id = rec.optimization_run_id
       WHERE rec.id = ANY ($1::uuid[]) AND run.connection_id = $2
         AND rec.status = 'APPROVED' AND rec.target_type = 'USER'
         AND rec.rule_code = ANY ($4::text[])`,
      [ids, connectionId, syncRunId, FROM_RECOMMENDATIONS],
    );
    if (rows.length !== ids.length) {
      throw new ApiError(
        400,
        'INVALID_CHANGE',
        'Only approved recommendations for users of this connection can become changes',
      );
    }
    return rows.map((rec) => {
      const base = { userObjectId: rec.provider_user_object_id, recommendationId: rec.id };
      if (rec.rule_code === 'OPT-002' || rec.rule_code === 'OPT-003') {
        return { ...base, change: 'REMOVE', removeSkuIds: rec.direct, addSkuId: null };
      }
      const target = rec.sku_id ? SWAP_TARGETS[rec.rule_code]?.get(rec.sku_id) : undefined;
      if (rec.rule_code === 'OPT-004' && rec.sku_id) {
        return { ...base, change: 'REMOVE', removeSkuIds: [rec.sku_id], addSkuId: null };
      }
      if (!rec.sku_id || !target) {
        throw new ApiError(400, 'INVALID_CHANGE', 'A recommendation names no license to change');
      }
      return { ...base, change: 'SWAP', removeSkuIds: [rec.sku_id], addSkuId: target };
    });
  }

  /** Each line's shape, its user in the snapshot, its licenses known to the tenant, one per user. */
  private async validate(client: pg.PoolClient, syncRunId: string, inputs: LineInput[]) {
    const invalid = (message: string) => new ApiError(400, 'INVALID_CHANGE', message);
    if (inputs.length > MAX_CHANGE_LINES) throw invalid('A request can change up to 50 users');
    const seen = new Set<string>();
    for (const line of inputs) {
      if (seen.has(line.userObjectId)) throw invalid('Each user can have only one change');
      seen.add(line.userObjectId);
      const removes = new Set(line.removeSkuIds);
      const shapeOk =
        removes.size === line.removeSkuIds.length &&
        (line.change === 'REMOVE'
          ? removes.size >= 1 && line.addSkuId === null
          : line.change === 'ASSIGN'
            ? removes.size === 0 && line.addSkuId !== null
            : removes.size === 1 && line.addSkuId !== null && !removes.has(line.addSkuId));
      if (!shapeOk) {
        throw invalid(
          line.removeSkuIds.length === 0 && line.change === 'REMOVE'
            ? 'The user holds no license directly, so there is nothing to remove'
            : 'Remove names licenses to take away, assign one to give, and swap one of each',
        );
      }
    }
    const { rows: users } = await client.query<{
      object_id: string;
      user_principal_name: string;
      display_name: string | null;
    }>(
      `SELECT object_id, user_principal_name, display_name FROM provider_users
       WHERE sync_run_id = $1 AND object_id = ANY ($2::uuid[])`,
      [syncRunId, [...seen]],
    );
    if (users.length !== seen.size) throw invalid('A user isn’t in this connection’s last sync');
    const skus = [
      ...new Set(inputs.flatMap((l) => [...l.removeSkuIds, ...(l.addSkuId ? [l.addSkuId] : [])])),
    ];
    const { rows: known } = await client.query<{ sku_id: string }>(
      'SELECT sku_id FROM tenant_skus WHERE sync_run_id = $1 AND sku_id = ANY ($2::uuid[])',
      [syncRunId, skus],
    );
    if (known.length !== skus.length) throw invalid('A license isn’t in this tenant');
    return new Map(
      users.map((u) => [
        u.object_id,
        { userPrincipalName: u.user_principal_name, displayName: u.display_name },
      ]),
    );
  }

  // ---- The dry run ----

  /**
   * Checks every line against Microsoft now (ADR-026). Microsoft is read outside any transaction;
   * the results are saved only if the request hasn't changed meanwhile.
   */
  async dryRun(tenant: TrustedTenantContext, requestId: string, correlationId: string) {
    const loaded = await withTenantTransaction(this.pool, tenant, async (_db, client) => {
      const { rows } = await client.query<{
        status: string;
        updated_at: string;
        connection_id: string;
        tenant_id: string;
        write_access: string;
        sync_run_id: string | null;
      }>(
        `SELECT ${EFFECTIVE_STATUS} AS status, r.updated_at::text AS updated_at, r.connection_id,
                c.external_tenant_id AS tenant_id, c.write_access,
                c.current_sync_run_id AS sync_run_id
         FROM license_change_requests r
         JOIN provider_connections c ON c.id = r.connection_id
         WHERE r.id = $1`,
        [requestId],
      );
      const request = rows[0];
      if (!request) throw new ApiError(404, 'NOT_FOUND', 'License change request not found');
      if (!['AWAITING_APPROVAL', 'REFUSED', 'EXPIRED'].includes(request.status)) {
        throw new ApiError(
          409,
          'INVALID_TRANSITION',
          'Only a request awaiting approval, refused or expired can be checked again',
        );
      }
      const lines = await client.query<StoredLine>(
        `SELECT id, user_object_id, change, remove_sku_ids, add_sku_id
         FROM license_change_lines WHERE request_id = $1 ORDER BY position`,
        [requestId],
      );
      const synced = await client.query<{ user_object_id: string; held: string[] }>(
        `SELECT user_object_id,
                array_agg(sku_id::text || '|' || COALESCE(assigned_by_group::text, '')
                          ORDER BY sku_id, assigned_by_group) AS held
         FROM license_assignments
         WHERE sync_run_id = $1 AND user_object_id = ANY ($2::uuid[])
         GROUP BY user_object_id`,
        [request.sync_run_id, lines.rows.map((l) => l.user_object_id)],
      );
      return {
        request,
        lines: lines.rows,
        synced: new Map(synced.rows.map((s) => [s.user_object_id, s.held])),
      };
    });

    const { results, writeRemoved } = await this.check(
      loaded.request,
      loaded.lines,
      loaded.synced,
      correlationId,
    );
    const passed = results.filter((r) => r.result !== 'REFUSED').length;

    return withTenantTransaction(this.pool, tenant, async (db, client) => {
      if (writeRemoved) {
        const removed = await client.query(
          `UPDATE provider_connections SET write_access = 'REMOVED', write_checked_at = now()
           WHERE id = $1 AND write_access = 'ALLOWED'`,
          [loaded.request.connection_id],
        );
        if (removed.rowCount) {
          await recordAllowed(db, tenant, {
            action: 'connection.write_access_removed',
            correlationId,
            targetType: 'connection',
            targetId: loaded.request.connection_id,
            metadata: { permission: WRITE_PERMISSION, foundBy: 'dry_run' },
          });
        }
      }
      const updated = await client.query(
        `UPDATE license_change_requests
         SET status = $3, dry_run_at = now(), updated_at = now(),
             approved_by_user_id = NULL, approved_at = NULL, approval_expires_at = NULL
         WHERE id = $1 AND updated_at::text = $2`,
        [requestId, loaded.request.updated_at, passed > 0 ? 'AWAITING_APPROVAL' : 'REFUSED'],
      );
      if (!updated.rowCount) {
        throw new ApiError(
          409,
          'INVALID_TRANSITION',
          'The request changed while it was being checked. Load it again',
        );
      }
      for (const line of results) {
        await client.query(
          `UPDATE license_change_lines SET check_result = $2, check_reasons = $3, observed = $4
           WHERE id = $1`,
          [
            line.id,
            line.result,
            line.reasons,
            line.observed ? JSON.stringify(line.observed) : null,
          ],
        );
      }
      await recordAllowed(db, tenant, {
        action: 'license_change.dry_run',
        correlationId,
        targetType: 'license_change_request',
        targetId: requestId,
        metadata: {
          ok: results.filter((r) => r.result === 'OK').length,
          warning: results.filter((r) => r.result === 'WARNING').length,
          refused: results.length - passed,
        },
      });
      return this.detail(client, requestId);
    });
  }

  private async check(
    request: { tenant_id: string; write_access: string },
    lines: StoredLine[],
    synced: Map<string, string[]>,
    correlationId: string,
  ): Promise<{ results: LineResult[]; writeRemoved: boolean }> {
    const all = (reason: Reason) =>
      lines.map((l) => ({
        id: l.id,
        result: 'REFUSED' as const,
        reasons: [reason],
        observed: null,
      }));

    // Write access first: without it nothing could run, so nothing else is read.
    if (!this.actionsGraph) return { results: all('WRITE_ACCESS_NOT_SET_UP'), writeRemoved: false };
    if (request.write_access !== 'ALLOWED') {
      return { results: all('WRITE_ACCESS_NOT_ALLOWED'), writeRemoved: false };
    }
    if (!this.graph) return { results: all('COULD_NOT_CHECK'), writeRemoved: false };
    let seats: Map<string, { enabled: number; consumed: number }>;
    try {
      const permissions = await this.actionsGraph.grantedPermissions(request.tenant_id);
      if (!permissions.includes(WRITE_PERMISSION)) {
        return { results: all('WRITE_ACCESS_NOT_ALLOWED'), writeRemoved: true };
      }
      seats = await readLiveSeats(this.graph, request.tenant_id);
    } catch (error) {
      if (!(error instanceof MicrosoftError)) throw error;
      // Consent removed in Microsoft shows up as a refused token.
      if (error.kind === 'not_consented') {
        return { results: all('WRITE_ACCESS_NOT_ALLOWED'), writeRemoved: true };
      }
      this.logger.warn(
        `Dry run could not read Microsoft kind=${error.kind} correlationId=${correlationId}`,
      );
      return { results: all('COULD_NOT_CHECK'), writeRemoved: false };
    }

    const free = new Map([...seats].map(([sku, s]) => [sku, s.enabled - s.consumed]));
    const results: LineResult[] = [];
    for (const line of lines) {
      let live: LiveUser | null;
      try {
        live = await readLiveUser(this.graph, request.tenant_id, line.user_object_id);
      } catch (error) {
        if (!(error instanceof MicrosoftError)) throw error;
        results.push({
          id: line.id,
          result: 'REFUSED',
          reasons: ['COULD_NOT_CHECK'],
          observed: null,
        });
        continue;
      }
      const reasons = checkLine(line, live, synced.get(line.user_object_id) ?? [], free);
      const refused = reasons.some((r) => REFUSING.has(r));
      results.push({
        id: line.id,
        result: refused ? 'REFUSED' : reasons.length > 0 ? 'WARNING' : 'OK',
        reasons,
        observed: live,
      });
    }
    return { results, writeRemoved: false };
  }

  // ---- Deciding ----

  async approve(tenant: TrustedTenantContext, requestId: string, correlationId: string) {
    return this.transition(tenant, requestId, async (request, db, client) => {
      if (request.status !== 'AWAITING_APPROVAL') throw this.invalid('awaiting approval');
      if (request.requested_by_user_id === tenant.userId) {
        throw new ApiError(403, 'OWN_REQUEST', 'Someone other than the requester must approve it');
      }
      if (!request.dry_run_fresh) {
        throw new ApiError(
          409,
          'DRY_RUN_STALE',
          `Run the dry run again: approving needs one from the last ${DRY_RUN_FRESH_HOURS} hours`,
        );
      }
      if (request.ok + request.warning === 0) {
        throw new ApiError(409, 'NOTHING_TO_APPROVE', 'Every change was refused');
      }
      await client.query(
        `UPDATE license_change_requests
         SET status = 'APPROVED', approved_by_user_id = $2, approved_at = now(),
             approval_expires_at = now() + make_interval(days => ${APPROVAL_DAYS}), updated_at = now()
         WHERE id = $1`,
        [requestId, tenant.userId],
      );
      await recordAllowed(db, tenant, {
        action: 'license_change.approved',
        correlationId,
        targetType: 'license_change_request',
        targetId: requestId,
        metadata: { approvedLines: request.ok + request.warning, refusedLines: request.refused },
      });
    });
  }

  async reject(
    tenant: TrustedTenantContext,
    requestId: string,
    note: string,
    correlationId: string,
  ) {
    return this.transition(tenant, requestId, async (request, db, client) => {
      if (!['AWAITING_APPROVAL', 'REFUSED'].includes(request.status)) {
        throw this.invalid('awaiting approval or refused');
      }
      if (request.requested_by_user_id === tenant.userId) {
        throw new ApiError(403, 'OWN_REQUEST', 'Cancel your own request instead of rejecting it');
      }
      await this.close(client, requestId, 'REJECTED', tenant.userId, note);
      await recordAllowed(db, tenant, {
        action: 'license_change.rejected',
        correlationId,
        targetType: 'license_change_request',
        targetId: requestId,
      });
    });
  }

  async cancel(
    tenant: TrustedTenantContext,
    permissions: ReadonlySet<Permission>,
    requestId: string,
    correlationId: string,
  ) {
    return this.transition(tenant, requestId, async (request, db, client) => {
      if (!['AWAITING_APPROVAL', 'REFUSED', 'APPROVED', 'EXPIRED'].includes(request.status)) {
        throw this.invalid('open');
      }
      if (
        request.requested_by_user_id !== tenant.userId &&
        !permissions.has('license.action.approve')
      ) {
        throw new ApiError(
          403,
          'NOT_YOURS',
          'Only the person who asked, or someone who can approve, can cancel it',
        );
      }
      await this.close(client, requestId, 'CANCELLED', tenant.userId, null);
      await recordAllowed(db, tenant, {
        action: 'license_change.cancelled',
        correlationId,
        targetType: 'license_change_request',
        targetId: requestId,
        metadata: { previousStatus: request.status },
      });
    });
  }

  private async close(
    client: pg.PoolClient,
    requestId: string,
    status: 'REJECTED' | 'CANCELLED',
    userId: string,
    note: string | null,
  ) {
    await client.query(
      `UPDATE license_change_requests
       SET status = $2, closed_by_user_id = $3, closed_at = now(), close_note = $4, updated_at = now()
       WHERE id = $1`,
      [requestId, status, userId, note],
    );
    // Its users are free for another request.
    await client.query(
      'UPDATE license_change_lines SET request_open = false WHERE request_id = $1',
      [requestId],
    );
  }

  /** Locks the request, applies one decision, and returns it as it now stands. */
  private transition(
    tenant: TrustedTenantContext,
    requestId: string,
    apply: (request: RequestRow, db: ContextDb, client: pg.PoolClient) => Promise<void>,
  ) {
    return withTenantTransaction(this.pool, tenant, async (db, client) => {
      const locked = await client.query(
        'SELECT id FROM license_change_requests WHERE id = $1 FOR UPDATE',
        [requestId],
      );
      if (!locked.rowCount)
        throw new ApiError(404, 'NOT_FOUND', 'License change request not found');
      const { rows } = await client.query<RequestRow>(`${REQUEST_SELECT} WHERE r.id = $1`, [
        requestId,
      ]);
      const request = rows[0];
      if (!request) throw new ApiError(404, 'NOT_FOUND', 'License change request not found');
      await apply(request, db, client);
      return this.detail(client, requestId);
    });
  }

  private invalid(expected: string) {
    return new ApiError(409, 'INVALID_TRANSITION', `Only a request ${expected} can do that`);
  }

  // ---- Running (ADR-027, D39) ----

  /**
   * Starts an approved request: its passing lines are queued for the worker, which changes Microsoft
   * one user at a time. Refused when the approval has expired or write access has gone.
   */
  async run(tenant: TrustedTenantContext, requestId: string, correlationId: string) {
    await this.requireWritable(tenant, requestId, correlationId);
    return this.transition(tenant, requestId, async (request, db, client) => {
      if (request.status === 'EXPIRED') {
        throw new ApiError(
          409,
          'APPROVAL_EXPIRED',
          'The approval has expired: run the dry run again',
        );
      }
      if (request.status !== 'APPROVED') throw this.invalid('approved');
      await client.query(
        `UPDATE license_change_requests
         SET status = 'RUNNING', run_by_user_id = $2, run_started_at = now(), updated_at = now()
         WHERE id = $1`,
        [requestId, tenant.userId],
      );
      // Refused lines never run, and their users are free again.
      await client.query(
        `UPDATE license_change_lines
         SET run_status = CASE WHEN check_result = 'REFUSED' THEN 'SKIPPED' ELSE 'QUEUED' END,
             available_at = now(),
             request_open = check_result <> 'REFUSED'
         WHERE request_id = $1`,
        [requestId],
      );
      await recordAllowed(db, tenant, {
        action: 'license_change.run_started',
        correlationId,
        targetType: 'license_change_request',
        targetId: requestId,
        metadata: { users: request.ok + request.warning, skipped: request.refused },
      });
    });
  }

  /**
   * Queues the failed lines again. Each starts by reading Microsoft, so a retry never writes over a
   * change made since (AT-015). Needs the approval to be unexpired.
   */
  async retry(tenant: TrustedTenantContext, requestId: string, correlationId: string) {
    await this.requireWritable(tenant, requestId, correlationId);
    return this.transition(tenant, requestId, async (request, db, client) => {
      if (!['PARTLY_DONE', 'FAILED'].includes(request.status) || request.closed_at) {
        throw this.invalid('partly done or failed, and not closed');
      }
      if (!request.approval_expires_at || request.approval_expires_at <= new Date()) {
        throw new ApiError(
          409,
          'APPROVAL_EXPIRED',
          'The approval has expired: ask for the remaining changes again',
        );
      }
      const queued = await client.query(
        `UPDATE license_change_lines
         SET run_status = 'QUEUED', run_step = 'CHECK', run_error = NULL, finished_at = NULL,
             run_attempts = 0, available_at = now(), locked_until = NULL, claim_token = NULL
         WHERE request_id = $1 AND run_status = 'FAILED'`,
        [requestId],
      );
      await client.query(
        `UPDATE license_change_requests SET status = 'RUNNING', finished_at = NULL, updated_at = now()
         WHERE id = $1`,
        [requestId],
      );
      await recordAllowed(db, tenant, {
        action: 'license_change.retried',
        correlationId,
        targetType: 'license_change_request',
        targetId: requestId,
        metadata: { users: queued.rowCount ?? 0 },
      });
    });
  }

  /** Closes a request that finished with failures, freeing its users for new requests. */
  async closeFinished(tenant: TrustedTenantContext, requestId: string, correlationId: string) {
    return this.transition(tenant, requestId, async (request, db, client) => {
      if (!['PARTLY_DONE', 'FAILED'].includes(request.status) || request.closed_at) {
        throw this.invalid('partly done or failed, and not closed');
      }
      await client.query(
        `UPDATE license_change_requests
         SET closed_by_user_id = $2, closed_at = now(), updated_at = now() WHERE id = $1`,
        [requestId, tenant.userId],
      );
      await client.query(
        'UPDATE license_change_lines SET request_open = false WHERE request_id = $1',
        [requestId],
      );
      await recordAllowed(db, tenant, {
        action: 'license_change.closed',
        correlationId,
        targetType: 'license_change_request',
        targetId: requestId,
        metadata: { status: request.status },
      });
    });
  }

  /**
   * Write access, checked again from a fresh actions-app token before anything runs. Found gone, the
   * connection is marked so and the run refused.
   */
  private async requireWritable(
    tenant: TrustedTenantContext,
    requestId: string,
    correlationId: string,
  ) {
    const { rows } = await withTenantTransaction(this.pool, tenant, (_db, client) =>
      client.query<{ connection_id: string; tenant_id: string; write_access: string }>(
        `SELECT r.connection_id, c.external_tenant_id AS tenant_id, c.write_access
         FROM license_change_requests r JOIN provider_connections c ON c.id = r.connection_id
         WHERE r.id = $1`,
        [requestId],
      ),
    );
    const found = rows[0];
    if (!found) throw new ApiError(404, 'NOT_FOUND', 'License change request not found');
    if (!this.actionsGraph) {
      throw new ApiError(
        503,
        'WRITE_ACCESS_NOT_SET_UP',
        'License changes aren’t set up on this server',
      );
    }
    const notAllowed = () =>
      new ApiError(
        409,
        'WRITE_ACCESS_NOT_ALLOWED',
        'License changes aren’t allowed for this tenant',
      );
    if (found.write_access !== 'ALLOWED') throw notAllowed();
    let granted: boolean;
    try {
      granted = (await this.actionsGraph.grantedPermissions(found.tenant_id)).includes(
        WRITE_PERMISSION,
      );
    } catch (error) {
      if (!(error instanceof MicrosoftError)) throw error;
      if (error.kind !== 'not_consented') {
        throw new ApiError(502, 'MICROSOFT_UNAVAILABLE', 'Microsoft 365 could not be reached');
      }
      granted = false;
    }
    if (granted) return;
    await withTenantTransaction(this.pool, tenant, async (db, client) => {
      const removed = await client.query(
        `UPDATE provider_connections SET write_access = 'REMOVED', write_checked_at = now()
         WHERE id = $1 AND write_access = 'ALLOWED'`,
        [found.connection_id],
      );
      if (removed.rowCount) {
        await recordAllowed(db, tenant, {
          action: 'connection.write_access_removed',
          correlationId,
          targetType: 'connection',
          targetId: found.connection_id,
          metadata: { permission: WRITE_PERMISSION, foundBy: 'run' },
        });
      }
    });
    throw notAllowed();
  }

  // ---- Helpers ----

  private requireWriteSetup(actor: Actor) {
    const clientId = this.config.MICROSOFT_ACTIONS_CLIENT_ID;
    if (!this.actionsGraph || !clientId) {
      throw new ApiError(
        503,
        'WRITE_ACCESS_NOT_SET_UP',
        'License changes aren’t set up on this server',
      );
    }
    const userTenantId = actorMicrosoftTenant(actor);
    if (!userTenantId) {
      throw new ApiError(
        403,
        'MICROSOFT_ACCOUNT_REQUIRED',
        'Sign in with your Microsoft work account to allow license changes',
      );
    }
    return { graph: this.actionsGraph, clientId, userTenantId };
  }

  private async activeConnection(tenant: TrustedTenantContext, connectionId: string) {
    const { rows } = await withTenantTransaction(this.pool, tenant, (_db, client) =>
      client.query<{ status: string; external_tenant_id: string }>(
        'SELECT status, external_tenant_id FROM provider_connections WHERE id = $1',
        [connectionId],
      ),
    );
    const connection = rows[0];
    if (!connection) throw new ApiError(404, 'NOT_FOUND', 'Connection not found');
    if (!['ACTIVE', 'DEGRADED'].includes(connection.status)) {
      throw new ApiError(409, 'CONNECTION_INACTIVE', 'This connection isn’t active');
    }
    return { tenantId: connection.external_tenant_id };
  }

  private consentState(flowSecret: string, tenant: TrustedTenantContext, connectionId: string) {
    // Bound to the organization, the person and the connection, so a replayed callback fails.
    return createHmac('sha256', flowSecret)
      .update(`microsoft-write-consent|${tenant.organizationId}|${tenant.userId}|${connectionId}`)
      .digest('base64url');
  }

  private stateMatches(
    flowSecret: string,
    state: string,
    tenant: TrustedTenantContext,
    connectionId: string,
  ): boolean {
    if (!FLOW_SECRET.test(flowSecret)) return false;
    const expected = Buffer.from(this.consentState(flowSecret, tenant, connectionId));
    const received = Buffer.from(state);
    return expected.length === received.length && timingSafeEqual(expected, received);
  }

  private microsoftFailure(error: unknown, correlationId: string): ApiError {
    if (!(error instanceof MicrosoftError)) throw error;
    this.logger.warn(
      `Write consent check failed kind=${error.kind} correlationId=${correlationId}`,
    );
    if (error.kind === 'not_consented') {
      return new ApiError(
        400,
        'CONSENT_NOT_GRANTED',
        'Microsoft did not confirm the approval. Ask a Microsoft 365 administrator to approve it.',
      );
    }
    if (error.kind === 'misconfigured') {
      return new ApiError(
        503,
        'WRITE_ACCESS_NOT_SET_UP',
        'License changes aren’t set up correctly on this server',
      );
    }
    return new ApiError(502, 'MICROSOFT_UNAVAILABLE', 'Microsoft 365 could not be reached');
  }
}

/**
 * One line's dry-run reasons, from Microsoft's state now (ADR-026). `free` counts seats left per
 * license and is taken from as lines that assign pass, so a request can't use more than exist.
 */
export function checkLine(
  line: Pick<StoredLine, 'change' | 'remove_sku_ids' | 'add_sku_id'>,
  live: LiveUser | null,
  synced: string[],
  free: Map<string, number>,
): Reason[] {
  if (!live) return ['USER_NOT_FOUND'];
  const reasons: Reason[] = [];
  const direct = new Set(live.licenses.filter((l) => !l.assignedByGroup).map((l) => l.skuId));
  const fromGroup = new Set(live.licenses.filter((l) => l.assignedByGroup).map((l) => l.skuId));

  for (const sku of line.remove_sku_ids) {
    // AT-009: an inherited license can't be removed from the user, only from the group.
    if (!direct.has(sku)) reasons.push(fromGroup.has(sku) ? 'GROUP_ONLY' : 'NOT_HELD');
    else if (fromGroup.has(sku)) reasons.push('ALSO_FROM_GROUP');
  }
  if (line.add_sku_id) {
    if (direct.has(line.add_sku_id) || fromGroup.has(line.add_sku_id)) reasons.push('ALREADY_HELD');
    // Microsoft refuses to assign a license to a user without a usage location.
    if (!live.usageLocation) reasons.push('NO_USAGE_LOCATION');
  }
  if (line.remove_sku_ids.length > 0 && live.accountEnabled === false) {
    reasons.push('ACCOUNT_DISABLED');
  }
  const now = live.licenses.map((l) => `${l.skuId}|${l.assignedByGroup ?? ''}`).sort();
  if (now.join(',') !== [...synced].sort().join(',')) reasons.push('CHANGED_SINCE_SYNC');

  const refused = reasons.some((r) => REFUSING.has(r));
  if (line.add_sku_id && !refused) {
    const left = free.get(line.add_sku_id) ?? 0;
    if (left <= 0) reasons.push('NO_FREE_SEAT');
    else free.set(line.add_sku_id, left - 1);
  }
  return [...new Set(reasons)];
}
