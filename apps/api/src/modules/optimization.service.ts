import { Inject, Injectable } from '@nestjs/common';
import { recordAllowed } from '@unyzo/auditing';
import { runAssessment } from '@unyzo/optimization';
import { isUuid, withTenantTransaction, type TrustedTenantContext } from '@unyzo/tenancy';
import type pg from 'pg';
import { ApiError } from '../http/errors.js';
import { PG_POOL } from '../tokens.js';

type InactiveDays = 30 | 60 | 90;
const DEFAULT_INACTIVE_DAYS: InactiveDays = 90;

interface RunRow {
  id: string;
  connection_id: string;
  sync_run_id: string;
  created_at: Date;
  inactive_days: number;
  activity_status: string | null;
  activity_report_date: string | null;
  rule_versions: Record<string, number>;
  recommendation_count: number;
}

const RUN_COLUMNS = `r.id, r.connection_id, r.sync_run_id, r.created_at, r.inactive_days,
  r.activity_status, r.activity_report_date::text AS activity_report_date, r.rule_versions,
  r.recommendation_count`;

/** Assessments and their recommendations (ADR-016). Nothing here changes Microsoft 365. */
@Injectable()
export class OptimizationService {
  constructor(@Inject(PG_POOL) private readonly pool: pg.Pool) {}

  /** Runs every rule over the connection's last complete sync, in one transaction. Audited. */
  run(tenant: TrustedTenantContext, connectionId: string, correlationId: string) {
    return withTenantTransaction(this.pool, tenant, async (db, client) => {
      const { rows } = await client.query<{
        sync_run_id: string | null;
        activity_status: string | null;
        activity_report_date: string | null;
        today: string;
      }>(
        `SELECT c.current_sync_run_id AS sync_run_id, s.activity_status,
                s.activity_report_date::text AS activity_report_date, current_date::text AS today
         FROM provider_connections c
         LEFT JOIN sync_runs s ON s.id = c.current_sync_run_id
         WHERE c.id = $1 AND c.organization_id = $2`,
        [connectionId, tenant.organizationId],
      );
      const connection = rows[0];
      if (!connection) throw new ApiError(404, 'NOT_FOUND', 'Connection not found');
      if (!connection.sync_run_id) {
        throw new ApiError(
          409,
          'NO_DATA',
          'There is nothing to assess yet: no sync has completed, or its data was deleted.',
        );
      }
      const policy = await this.readPolicy(client, tenant.organizationId);
      const { runId } = await runAssessment(client, {
        organizationId: tenant.organizationId,
        connectionId,
        syncRunId: connection.sync_run_id,
        requestedByUserId: tenant.userId,
        inactiveDays: policy.inactiveDays,
        activityStatus: connection.activity_status,
        activityReportDate: connection.activity_report_date,
        today: connection.today,
      });
      const summary = await this.summary(client, runId);
      await recordAllowed(db, tenant, {
        action: 'optimization.run_completed',
        correlationId,
        targetType: 'optimization_run',
        targetId: runId,
        metadata: {
          connectionId,
          syncRunId: connection.sync_run_id,
          inactiveDays: policy.inactiveDays,
          recommendations: summary.recommendationCount,
        },
      });
      return summary;
    });
  }

  list(tenant: TrustedTenantContext, connectionId: string) {
    return withTenantTransaction(this.pool, tenant, async (_db, client) => {
      const { rows } = await client.query<{ id: string }>(
        `SELECT id FROM optimization_runs
         WHERE organization_id = $1 AND connection_id = $2
         ORDER BY created_at DESC, id DESC LIMIT 20`,
        [tenant.organizationId, connectionId],
      );
      const data = [];
      for (const row of rows) data.push(await this.summary(client, row.id));
      return { data };
    });
  }

  get(tenant: TrustedTenantContext, runId: string) {
    return withTenantTransaction(this.pool, tenant, (_db, client) => this.summary(client, runId));
  }

  /**
   * One page of an assessment's recommendations, ordered by rule then name, with each user's and
   * product's names from the same snapshot the rules read.
   */
  recommendations(
    tenant: TrustedTenantContext,
    runId: string,
    query: { ruleCode?: string | undefined; limit: number; cursor?: string | undefined },
  ) {
    return withTenantTransaction(this.pool, tenant, async (_db, client) => {
      const run = await this.findRun(client, runId);
      let after: { rule_code: string; sort_key: string; id: string } | undefined;
      if (query.cursor) {
        const { rows } = await client.query<{ rule_code: string; sort_key: string; id: string }>(
          'SELECT rule_code, sort_key, id FROM recommendations WHERE id = $1 AND optimization_run_id = $2',
          [query.cursor, runId],
        );
        if (!rows[0] || !isUuid(query.cursor)) {
          throw new ApiError(400, 'VALIDATION_FAILED', 'The pagination cursor is not valid');
        }
        after = rows[0];
      }
      const { rows } = await client.query<RecommendationRow>(
        `SELECT rec.id, rec.rule_code, rec.rule_version, rec.target_type,
                rec.provider_user_object_id, rec.sku_id, rec.seats, rec.confidence, rec.risk,
                rec.status, rec.evidence, rec.blocking_reasons, rec.created_at,
                u.display_name, u.user_principal_name, s.sku_part_number, o.currency
         FROM recommendations rec
         JOIN organizations o ON o.id = rec.organization_id
         LEFT JOIN provider_users u
           ON u.sync_run_id = $2 AND u.object_id = rec.provider_user_object_id
         LEFT JOIN tenant_skus s ON s.sync_run_id = $2 AND s.sku_id = rec.sku_id
         WHERE rec.optimization_run_id = $1
           AND ($3::text IS NULL OR rec.rule_code = $3)
           AND ($4::text IS NULL OR (rec.rule_code, rec.sort_key, rec.id) > ($4, $5, $6::uuid))
         ORDER BY rec.rule_code, rec.sort_key, rec.id
         LIMIT $7`,
        [
          runId,
          run.sync_run_id,
          query.ruleCode ?? null,
          after?.rule_code ?? null,
          after?.sort_key ?? null,
          after?.id ?? null,
          query.limit + 1,
        ],
      );
      const page = rows.slice(0, query.limit);
      return {
        data: page.map((row) => toRecommendationView(row, run)),
        nextCursor: rows.length > query.limit ? (page.at(-1)?.id ?? null) : null,
      };
    });
  }

  policy(tenant: TrustedTenantContext) {
    return withTenantTransaction(this.pool, tenant, (_db, client) =>
      this.readPolicy(client, tenant.organizationId),
    );
  }

  /** Changes the threshold, guarded by the version read: null for the first change. Audited. */
  setPolicy(
    tenant: TrustedTenantContext,
    input: { inactiveDays: InactiveDays; version: number | null },
    correlationId: string,
  ) {
    return withTenantTransaction(this.pool, tenant, async (db, client) => {
      const { rows } = await client.query<{ inactive_days: InactiveDays; version: number }>(
        'SELECT inactive_days, version FROM optimization_policies WHERE organization_id = $1 FOR UPDATE',
        [tenant.organizationId],
      );
      const before = rows[0];
      if ((before?.version ?? null) !== input.version) {
        throw new ApiError(
          409,
          'VERSION_CONFLICT',
          'Someone else changed this first. Reload it, then save again.',
        );
      }
      const { rows: saved } = before
        ? await client.query<{ inactive_days: InactiveDays; version: number }>(
            `UPDATE optimization_policies
             SET inactive_days = $2, version = version + 1, updated_by_user_id = $3,
                 updated_at = now()
             WHERE organization_id = $1 RETURNING inactive_days, version`,
            [tenant.organizationId, input.inactiveDays, tenant.userId],
          )
        : await client.query<{ inactive_days: InactiveDays; version: number }>(
            `INSERT INTO optimization_policies (organization_id, inactive_days, updated_by_user_id)
             VALUES ($1, $2, $3) RETURNING inactive_days, version`,
            [tenant.organizationId, input.inactiveDays, tenant.userId],
          );
      const after = saved[0];
      if (!after) throw new Error('Optimization policy was not saved');
      await recordAllowed(db, tenant, {
        action: 'optimization.policy_updated',
        correlationId,
        targetType: 'optimization_policy',
        targetId: tenant.organizationId,
        metadata: {
          inactiveDays: after.inactive_days,
          previousInactiveDays: before?.inactive_days ?? DEFAULT_INACTIVE_DAYS,
          version: after.version,
        },
      });
      return { inactiveDays: after.inactive_days, version: after.version };
    });
  }

  private async readPolicy(client: pg.PoolClient, organizationId: string) {
    const { rows } = await client.query<{ inactive_days: InactiveDays; version: number }>(
      'SELECT inactive_days, version FROM optimization_policies WHERE organization_id = $1',
      [organizationId],
    );
    return {
      inactiveDays: rows[0]?.inactive_days ?? DEFAULT_INACTIVE_DAYS,
      version: rows[0]?.version ?? null,
    };
  }

  private async findRun(client: pg.PoolClient, runId: string): Promise<RunRow> {
    const { rows } = await client.query<RunRow>(
      `SELECT ${RUN_COLUMNS} FROM optimization_runs r WHERE r.id = $1`,
      [runId],
    );
    const run = rows[0];
    if (!run) throw new ApiError(404, 'NOT_FOUND', 'Assessment not found');
    return run;
  }

  private async summary(client: pg.PoolClient, runId: string) {
    const run = await this.findRun(client, runId);
    const { rows } = await client.query<{ rule_code: string; count: number; seats: number }>(
      `SELECT rule_code, count(*)::int AS count, COALESCE(sum(seats), 0)::int AS seats
       FROM recommendations WHERE optimization_run_id = $1
       GROUP BY rule_code ORDER BY rule_code`,
      [runId],
    );
    return {
      id: run.id,
      connectionId: run.connection_id,
      sourceSnapshotId: run.sync_run_id,
      createdAt: run.created_at,
      inactiveDays: run.inactive_days,
      activity: { status: run.activity_status, reportDate: run.activity_report_date },
      ruleVersions: run.rule_versions,
      recommendationCount: run.recommendation_count,
      rules: rows.map((row) => ({ ruleCode: row.rule_code, count: row.count, seats: row.seats })),
    };
  }
}

interface RecommendationRow {
  id: string;
  rule_code: string;
  rule_version: number;
  target_type: 'USER' | 'SKU' | 'CONNECTION';
  provider_user_object_id: string | null;
  sku_id: string | null;
  seats: number;
  confidence: 'LOW' | 'MEDIUM' | 'HIGH';
  risk: 'LOW' | 'MEDIUM' | 'HIGH';
  status: 'NEW' | 'REVIEW' | 'APPROVED' | 'REJECTED' | 'APPLIED';
  evidence: { label: string; value: string }[];
  blocking_reasons: string[];
  created_at: Date;
  display_name: string | null;
  user_principal_name: string | null;
  sku_part_number: string | null;
  currency: string;
}

function toRecommendationView(row: RecommendationRow, run: RunRow) {
  return {
    id: row.id,
    ruleCode: row.rule_code,
    ruleVersion: row.rule_version,
    connectionId: run.connection_id,
    sourceSnapshotId: run.sync_run_id,
    activityAsOf: run.activity_report_date,
    targetType: row.target_type,
    user: row.provider_user_object_id
      ? {
          objectId: row.provider_user_object_id,
          displayName: row.display_name,
          userPrincipalName: row.user_principal_name ?? row.provider_user_object_id,
        }
      : null,
    sku: row.sku_id ? { skuId: row.sku_id, skuPartNumber: row.sku_part_number } : null,
    seats: row.seats,
    confidence: row.confidence,
    risk: row.risk,
    status: row.status,
    potentialMonthly: null,
    realizableMonthly: null,
    currency: row.currency,
    billingRealization: null,
    evidence: row.evidence,
    blockingReasons: row.blocking_reasons,
    createdAt: row.created_at,
  };
}
