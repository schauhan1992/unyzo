import { Inject, Injectable } from '@nestjs/common';
import { recordAllowed } from '@unyzo/auditing';
import { MAIL_ONLY_DAYS, runAssessment } from '@unyzo/optimization';
import { isUuid, withTenantTransaction, type TrustedTenantContext } from '@unyzo/tenancy';
import type pg from 'pg';
import { csvRow, exportFileName, UTF8_BOM, type CsvSink } from '../http/csv.js';
import { ApiError } from '../http/errors.js';
import { PG_POOL } from '../tokens.js';

type InactiveDays = 30 | 60 | 90;
type Status = 'NEW' | 'REVIEW' | 'APPROVED' | 'REJECTED' | 'APPLIED';

/** The review workflow (ADR-020): each action, the statuses it may start from, and where it leads. */
export const REVIEW_ACTIONS = {
  review: { from: ['NEW'], to: 'REVIEW' },
  approve: { from: ['NEW', 'REVIEW'], to: 'APPROVED' },
  reject: { from: ['NEW', 'REVIEW'], to: 'REJECTED' },
  reopen: { from: ['APPROVED', 'REJECTED'], to: 'REVIEW' },
  'mark-applied': { from: ['APPROVED'], to: 'APPLIED' },
} as const satisfies Record<string, { from: readonly Status[]; to: Status }>;
export type ReviewAction = keyof typeof REVIEW_ACTIONS;

/** Review state and savings, for every recommendation query. */
const RECOMMENDATION_COLUMNS = `rec.id, rec.rule_code, rec.rule_version, rec.target_type,
  rec.provider_user_object_id, rec.sku_id, rec.subscription_id, rec.seats, rec.confidence, rec.risk,
  rec.status, rec.version, rec.status_note, rec.status_changed_at,
  rec.evidence, rec.blocking_reasons, rec.created_at, o.currency,
  se.potential_monthly::text AS potential_monthly, se.realizable_monthly::text AS realizable_monthly,
  se.billing_realization, se.realization_date::text AS realization_date,
  COALESCE(se.unpriced_licenses, 0) AS unpriced_licenses,
  u.display_name, u.user_principal_name, s.sku_part_number`;

/** $2 is the run's snapshot, for names. */
const RECOMMENDATION_FROM = `FROM recommendations rec
  JOIN organizations o ON o.id = rec.organization_id
  LEFT JOIN savings_estimates se ON se.recommendation_id = rec.id
  LEFT JOIN provider_users u ON u.sync_run_id = $2 AND u.object_id = rec.provider_user_object_id
  LEFT JOIN tenant_skus s ON s.sync_run_id = $2 AND s.sku_id = rec.sku_id`;
const DEFAULT_INACTIVE_DAYS: InactiveDays = 90;

/** The recommendations CSV (ADR-021). Amounts are estimates: never verified against a bill. */
const RECOMMENDATION_CSV_COLUMNS = [
  'Rule',
  'Rule version',
  'Status',
  'User',
  'User principal name',
  'Product',
  'Subscription',
  'Licenses',
  'Confidence',
  'Risk',
  'Currency',
  'Estimated potential per month',
  'Estimated realizable per month',
  'When realizable',
  'Realizable from',
  'Licenses without a price',
  'Evidence',
  'Check before acting',
  'Decision note',
] as const;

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
  mail_only_days: number | null;
  signed_off_at: Date | null;
  signed_off_by_user_id: string | null;
  signed_off_by_name: string | null;
  sign_off_totals: SignOffTotals | null;
}

/** What a sign-off records (ADR-021): the totals as signed, amounts as exact decimal text. */
interface SignOffTotals {
  potentialMonthly: string;
  realizableNowMonthly: string;
  realizableAtRenewalMonthly: string;
  approved: number;
  rejected: number;
  applied: number;
}

const RUN_COLUMNS = `r.id, r.connection_id, r.sync_run_id, r.created_at, r.inactive_days,
  r.activity_status, r.activity_report_date::text AS activity_report_date, r.rule_versions,
  r.recommendation_count, r.mail_only_days, r.signed_off_at, r.signed_off_by_user_id, r.sign_off_totals,
  (SELECT display_name FROM users WHERE id = r.signed_off_by_user_id) AS signed_off_by_name`;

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
        mailOnlyDays: policy.mailOnlyDays,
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
          mailOnlyDays: policy.mailOnlyDays,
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
        `SELECT ${RECOMMENDATION_COLUMNS}
         ${RECOMMENDATION_FROM}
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

  /**
   * Moves one recommendation through review, guarded by the version the reviewer read. Records the
   * step and an audit entry in the same transaction. Nothing changes Microsoft 365.
   */
  transition(
    tenant: TrustedTenantContext,
    recommendationId: string,
    action: ReviewAction,
    input: { version: number; note?: string | undefined },
    correlationId: string,
  ) {
    return withTenantTransaction(this.pool, tenant, async (db, client) => {
      const { rows } = await client.query<{
        status: Status;
        version: number;
        optimization_run_id: string;
      }>(
        `SELECT status, version, optimization_run_id FROM recommendations
         WHERE id = $1 AND organization_id = $2 FOR UPDATE`,
        [recommendationId, tenant.organizationId],
      );
      const before = rows[0];
      if (!before) throw new ApiError(404, 'NOT_FOUND', 'Recommendation not found');
      if (before.version !== input.version) {
        throw new ApiError(
          409,
          'VERSION_CONFLICT',
          'Someone else changed this first. Reload it, then try again.',
        );
      }
      // Shares the assessment's lock with sign-off, so a sign-off can't land between this check and
      // the change. Once signed off, its decisions stand: only marking approved items done remains.
      const { rows: locked } = await client.query<{ signed_off_at: Date | null }>(
        'SELECT signed_off_at FROM optimization_runs WHERE id = $1 FOR SHARE',
        [before.optimization_run_id],
      );
      if (locked[0]?.signed_off_at && action !== 'mark-applied') {
        throw new ApiError(
          409,
          'SIGNED_OFF',
          'This assessment is signed off, so its decisions are locked. Run a new assessment to change them.',
        );
      }
      const step = REVIEW_ACTIONS[action];
      if (!(step.from as readonly Status[]).includes(before.status)) {
        throw new ApiError(
          409,
          'INVALID_TRANSITION',
          `A recommendation can't go from ${before.status} to ${step.to}.`,
        );
      }
      const note = input.note || null;
      if (action === 'reject' && !note) {
        throw new ApiError(400, 'NOTE_REQUIRED', 'Say why the recommendation is rejected.');
      }
      await client.query(
        `UPDATE recommendations
         SET status = $2, version = version + 1, status_note = $3,
             status_changed_by_user_id = $4, status_changed_at = now()
         WHERE id = $1`,
        [recommendationId, step.to, note, tenant.userId],
      );
      await client.query(
        `INSERT INTO recommendation_status_events
           (id, organization_id, recommendation_id, from_status, to_status, note, changed_by_user_id)
         VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6)`,
        [tenant.organizationId, recommendationId, before.status, step.to, note, tenant.userId],
      );
      await recordAllowed(db, tenant, {
        action: `optimization.recommendation_${step.to.toLowerCase()}`,
        correlationId,
        targetType: 'recommendation',
        targetId: recommendationId,
        // The note stays in the event table: audit metadata never carries free text.
        metadata: {
          from: before.status,
          to: step.to,
          version: before.version + 1,
          optimizationRunId: before.optimization_run_id,
          hasNote: note !== null,
        },
      });
      const run = await this.findRun(client, before.optimization_run_id);
      const { rows: after } = await client.query<RecommendationRow>(
        `SELECT ${RECOMMENDATION_COLUMNS} ${RECOMMENDATION_FROM} WHERE rec.id = $1`,
        [recommendationId, run.sync_run_id],
      );
      const row = after[0];
      if (!row) throw new Error('Recommendation not found after its review step');
      return toRecommendationView(row, run);
    });
  }

  /**
   * Signs an assessment off (decision D16): only once nothing is New or In review. Records who, when,
   * and the totals as signed, and locks the assessment's decisions. Audited.
   */
  signOff(tenant: TrustedTenantContext, runId: string, correlationId: string) {
    return withTenantTransaction(this.pool, tenant, async (db, client) => {
      const { rows } = await client.query<{ signed_off_at: Date | null }>(
        `SELECT signed_off_at FROM optimization_runs
         WHERE id = $1 AND organization_id = $2 FOR UPDATE`,
        [runId, tenant.organizationId],
      );
      const run = rows[0];
      if (!run) throw new ApiError(404, 'NOT_FOUND', 'Assessment not found');
      if (run.signed_off_at) {
        throw new ApiError(409, 'SIGNED_OFF', 'This assessment is already signed off.');
      }
      const before = await this.summary(client, runId);
      if (before.undecidedCount > 0) {
        throw new ApiError(
          409,
          'NOT_READY',
          `Decide every recommendation first: ${before.undecidedCount} still New or In review.`,
        );
      }
      const { rows: counted } = await client.query<{
        approved: number;
        rejected: number;
        applied: number;
      }>(
        `SELECT count(*) FILTER (WHERE status = 'APPROVED')::int AS approved,
                count(*) FILTER (WHERE status = 'REJECTED')::int AS rejected,
                count(*) FILTER (WHERE status = 'APPLIED')::int AS applied
         FROM recommendations WHERE optimization_run_id = $1`,
        [runId],
      );
      const totals: SignOffTotals = {
        potentialMonthly: before.savings.potentialMonthly,
        realizableNowMonthly: before.savings.realizableNowMonthly,
        realizableAtRenewalMonthly: before.savings.realizableAtRenewalMonthly,
        approved: counted[0]?.approved ?? 0,
        rejected: counted[0]?.rejected ?? 0,
        applied: counted[0]?.applied ?? 0,
      };
      await client.query(
        `UPDATE optimization_runs
         SET signed_off_by_user_id = $2, signed_off_at = now(), sign_off_totals = $3
         WHERE id = $1`,
        [runId, tenant.userId, JSON.stringify(totals)],
      );
      await recordAllowed(db, tenant, {
        action: 'optimization.run_signed_off',
        correlationId,
        targetType: 'optimization_run',
        targetId: runId,
        metadata: {
          connectionId: before.connectionId,
          currency: before.savings.currency,
          ...totals,
        },
      });
      return this.summary(client, runId);
    });
  }

  /**
   * The assessment's recommendations as CSV (ADR-021), in the listing's order, with evidence and
   * amounts as text. Amounts are estimates, labelled as such in the column names. Audited.
   */
  exportRecommendations(
    tenant: TrustedTenantContext,
    runId: string,
    correlationId: string,
    sink: CsvSink,
  ) {
    return withTenantTransaction(this.pool, tenant, async (db, client) => {
      const run = await this.findRun(client, runId);
      const { rows } = await client.query<RecommendationRow>(
        `SELECT ${RECOMMENDATION_COLUMNS} ${RECOMMENDATION_FROM}
         WHERE rec.optimization_run_id = $1
         ORDER BY rec.rule_code, rec.sort_key, rec.id`,
        [runId, run.sync_run_id],
      );
      await recordAllowed(db, tenant, {
        action: 'optimization.exported',
        correlationId,
        targetType: 'optimization_run',
        targetId: runId,
        metadata: { export: 'recommendations', rows: rows.length },
      });
      sink.start(exportFileName('assessment', run.created_at), run.created_at);
      await sink.write(UTF8_BOM + csvRow(RECOMMENDATION_CSV_COLUMNS));
      for (const row of rows) {
        await sink.write(
          csvRow([
            row.rule_code,
            row.rule_version,
            row.status,
            row.display_name ?? row.user_principal_name ?? null,
            row.user_principal_name,
            row.sku_part_number,
            row.subscription_id,
            row.seats,
            row.confidence,
            row.risk,
            row.currency,
            row.potential_monthly,
            row.realizable_monthly,
            row.billing_realization,
            row.realization_date,
            row.unpriced_licenses,
            row.evidence.map((item) => `${item.label}: ${item.value}`).join('; '),
            row.blocking_reasons.join('; '),
            row.status_note,
          ]),
        );
      }
    });
  }

  policy(tenant: TrustedTenantContext) {
    return withTenantTransaction(this.pool, tenant, (_db, client) =>
      this.readPolicy(client, tenant.organizationId),
    );
  }

  /**
   * Changes the inactivity threshold and, when given, the organization's own OPT-009 window (null goes
   * back to the platform default). Guarded by the version read: null for the first change. Audited.
   */
  setPolicy(
    tenant: TrustedTenantContext,
    input: {
      inactiveDays: InactiveDays;
      mailOnlyDaysOverride?: number | null | undefined;
      version: number | null;
    },
    correlationId: string,
  ) {
    return withTenantTransaction(this.pool, tenant, async (db, client) => {
      const { rows } = await client.query<PolicyRow>(
        `SELECT inactive_days, mail_only_days, version FROM optimization_policies
         WHERE organization_id = $1 FOR UPDATE`,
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
      // Left out of the request: keep what's there.
      const override =
        input.mailOnlyDaysOverride === undefined
          ? (before?.mail_only_days ?? null)
          : input.mailOnlyDaysOverride;
      const { rows: saved } = before
        ? await client.query<PolicyRow>(
            `UPDATE optimization_policies
             SET inactive_days = $2, mail_only_days = $3, version = version + 1,
                 updated_by_user_id = $4, updated_at = now()
             WHERE organization_id = $1 RETURNING inactive_days, mail_only_days, version`,
            [tenant.organizationId, input.inactiveDays, override, tenant.userId],
          )
        : await client.query<PolicyRow>(
            `INSERT INTO optimization_policies (organization_id, inactive_days, mail_only_days,
               updated_by_user_id)
             VALUES ($1, $2, $3, $4) RETURNING inactive_days, mail_only_days, version`,
            [tenant.organizationId, input.inactiveDays, override, tenant.userId],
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
          mailOnlyDaysOverride: after.mail_only_days,
          previousMailOnlyDaysOverride: before?.mail_only_days ?? null,
          version: after.version,
        },
      });
      return this.readPolicy(client, tenant.organizationId);
    });
  }

  /**
   * The organization's policy, with OPT-009's window as used (D18): the organization's own number if
   * it set one, otherwise the platform default.
   */
  private async readPolicy(client: pg.PoolClient, organizationId: string) {
    const { rows } = await client.query<PolicyRow & { platform_mail_only_days: number | null }>(
      `SELECT p.inactive_days, p.mail_only_days, p.version,
              (SELECT mail_only_days FROM platform_optimization_settings) AS platform_mail_only_days
       FROM (SELECT 1) one
       LEFT JOIN optimization_policies p ON p.organization_id = $1`,
      [organizationId],
    );
    const row = rows[0];
    const platform = row?.platform_mail_only_days ?? MAIL_ONLY_DAYS.default;
    return {
      inactiveDays: row?.inactive_days ?? DEFAULT_INACTIVE_DAYS,
      mailOnlyDays: row?.mail_only_days ?? platform,
      mailOnlyDaysOverride: row?.mail_only_days ?? null,
      platformMailOnlyDays: platform,
      version: row?.version ?? null,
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
    // Summed in Postgres, so the totals stay exact decimals (DON'T 16).
    const { rows: totals } = await client.query<{
      currency: string;
      potential: string;
      now: string;
      at_renewal: string;
      unknown: number;
      unpriced: number;
      unconfirmed: string;
      unconfirmed_count: number;
    }>(
      `SELECT o.currency,
              -- OPT-009 (D20): its own line, never in the potential or realizable totals.
              COALESCE(sum(se.potential_monthly)
                FILTER (WHERE se.billing_realization <> 'UNCONFIRMED'), 0)::text AS potential,
              COALESCE(sum(se.realizable_monthly)
                FILTER (WHERE se.billing_realization = 'NOW'), 0)::text AS now,
              COALESCE(sum(se.realizable_monthly)
                FILTER (WHERE se.billing_realization = 'AT_RENEWAL'), 0)::text AS at_renewal,
              count(se.recommendation_id)
                FILTER (WHERE se.billing_realization = 'UNKNOWN')::int AS unknown,
              COALESCE(sum(se.unpriced_licenses)
                FILTER (WHERE se.billing_realization <> 'UNCONFIRMED'), 0)::int AS unpriced,
              COALESCE(sum(se.potential_monthly)
                FILTER (WHERE se.billing_realization = 'UNCONFIRMED'), 0)::text AS unconfirmed,
              count(se.recommendation_id)
                FILTER (WHERE se.billing_realization = 'UNCONFIRMED')::int AS unconfirmed_count
       FROM optimization_runs r
       JOIN organizations o ON o.id = r.organization_id
       LEFT JOIN recommendations rec ON rec.optimization_run_id = r.id
       LEFT JOIN savings_estimates se ON se.recommendation_id = rec.id
       WHERE r.id = $1
       GROUP BY o.currency`,
      [runId],
    );
    const total = totals[0];
    if (!total) throw new Error('Assessment totals missing');
    const { rows: undecided } = await client.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM recommendations
       WHERE optimization_run_id = $1 AND status IN ('NEW', 'REVIEW')`,
      [runId],
    );
    return {
      id: run.id,
      connectionId: run.connection_id,
      sourceSnapshotId: run.sync_run_id,
      createdAt: run.created_at,
      inactiveDays: run.inactive_days,
      mailOnlyDays: run.mail_only_days,
      activity: { status: run.activity_status, reportDate: run.activity_report_date },
      ruleVersions: run.rule_versions,
      recommendationCount: run.recommendation_count,
      rules: rows.map((row) => ({ ruleCode: row.rule_code, count: row.count, seats: row.seats })),
      savings: {
        currency: total.currency,
        potentialMonthly: total.potential,
        realizableNowMonthly: total.now,
        realizableAtRenewalMonthly: total.at_renewal,
        unknownTermsCount: total.unknown,
        unpricedLicenses: total.unpriced,
        unconfirmedMonthly: total.unconfirmed,
        unconfirmedCount: total.unconfirmed_count,
      },
      undecidedCount: undecided[0]?.count ?? 0,
      signOff:
        run.signed_off_at && run.sign_off_totals
          ? {
              signedOffAt: run.signed_off_at,
              signedOffBy: run.signed_off_by_user_id
                ? { userId: run.signed_off_by_user_id, displayName: run.signed_off_by_name }
                : null,
              ...run.sign_off_totals,
            }
          : null,
    };
  }
}

interface PolicyRow {
  inactive_days: InactiveDays;
  mail_only_days: number | null;
  version: number;
}

interface RecommendationRow {
  id: string;
  rule_code: string;
  rule_version: number;
  target_type: 'USER' | 'SKU' | 'SUBSCRIPTION' | 'CONNECTION';
  provider_user_object_id: string | null;
  sku_id: string | null;
  subscription_id: string | null;
  seats: number;
  confidence: 'LOW' | 'MEDIUM' | 'HIGH';
  risk: 'LOW' | 'MEDIUM' | 'HIGH';
  status: Status;
  version: number;
  status_note: string | null;
  status_changed_at: Date | null;
  potential_monthly: string | null;
  realizable_monthly: string | null;
  billing_realization: 'NOW' | 'AT_RENEWAL' | 'NONE' | 'UNKNOWN' | 'UNCONFIRMED' | null;
  realization_date: string | null;
  unpriced_licenses: number;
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
    subscriptionId: row.subscription_id,
    seats: row.seats,
    confidence: row.confidence,
    risk: row.risk,
    status: row.status,
    version: row.version,
    statusNote: row.status_note,
    statusChangedAt: row.status_changed_at,
    potentialMonthly: row.potential_monthly,
    realizableMonthly: row.realizable_monthly,
    currency: row.currency,
    billingRealization: row.billing_realization,
    realizationDate: row.realization_date,
    unpricedLicenses: row.unpriced_licenses,
    evidence: row.evidence,
    blockingReasons: row.blocking_reasons,
    createdAt: row.created_at,
  };
}
