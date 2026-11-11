import { randomUUID } from 'node:crypto';
import type pg from 'pg';

/**
 * The optimization engine (ADR-016, PRD section 7). Deterministic rules over one sync snapshot: each
 * rule is a query that returns recommendation rows, with its evidence, confidence, risk and what
 * blocks acting on it. No rule guesses, and none changes anything in Microsoft 365.
 */

export type Level = 'LOW' | 'MEDIUM' | 'HIGH';

/** Why acting on a recommendation needs care. Each is explained on screen. */
export const BLOCKING_REASONS = [
  // Unassigned seats can be reassigned now. Paying for fewer depends on the contract (DON'T 06, 07).
  'SEAT_REDUCTION_DEPENDS_ON_TERMS',
  // Usage reports can't see leave, retention or security needs (OPT-002 guardrail, DON'T 10).
  'CHECK_LEAVE_RETENTION_SECURITY',
  // A disabled account may keep a mailbox or legal hold that needs its license (OPT-003 guardrail).
  'CHECK_MAILBOX_AND_LEGAL_HOLD',
  // At least one license comes from a group: it can only be removed through the group (AT-009).
  'INHERITED_FROM_GROUP',
  // OPT-004: remove only the direct copy. The group keeps the user licensed.
  'KEEP_GROUP_ASSIGNMENT',
  // OPT-008: the evidence needed for a rule is missing (DON'T 09).
  'INSUFFICIENT_EVIDENCE',
] as const;
export type BlockingReason = (typeof BLOCKING_REASONS)[number];

/** Why activity evidence is missing, for OPT-008. */
export type EvidenceGap =
  | 'PERMISSION_MISSING'
  | 'CONCEALED'
  | 'UNAVAILABLE'
  | 'NOT_READ'
  | 'STALE_REPORT'
  | 'NOT_IN_REPORT';

/** Each rule's version. A rule's version changes whenever its logic does. */
export const RULE_VERSIONS = {
  'OPT-001': 1,
  'OPT-002': 1,
  'OPT-003': 1,
  'OPT-004': 1,
  'OPT-008': 1,
} as const;
export type RuleCode = keyof typeof RULE_VERSIONS;

/** A usage report older than this, from the run's date, is too old to call anyone inactive. */
export const STALE_REPORT_DAYS = 7;

export interface AssessmentInput {
  organizationId: string;
  connectionId: string;
  syncRunId: string;
  requestedByUserId: string;
  inactiveDays: 30 | 60 | 90;
  activityStatus: string | null;
  /** The report's own date, as YYYY-MM-DD. */
  activityReportDate: string | null;
  /** Today, as YYYY-MM-DD. Passed in, so tests can fix it. */
  today: string;
}

interface RecommendationRow {
  rule_code: RuleCode;
  target_type: 'USER' | 'SKU' | 'CONNECTION';
  provider_user_object_id: string | null;
  sku_id: string | null;
  seats: number;
  confidence: Level;
  risk: Level;
  evidence: { label: string; value: string }[];
  blocking_reasons: BlockingReason[];
  sort_key: string;
}

const INSERT_BATCH = 2_000;

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** Whether activity can support OPT-002, and if not, why not. */
export function activityGap(input: {
  activityStatus: string | null;
  activityReportDate: string | null;
  today: string;
}): EvidenceGap | null {
  switch (input.activityStatus) {
    case 'AVAILABLE':
      if (!input.activityReportDate) return 'UNAVAILABLE';
      return daysBetween(input.activityReportDate, input.today) > STALE_REPORT_DAYS
        ? 'STALE_REPORT'
        : null;
    case 'PERMISSION_MISSING':
    case 'CONCEALED':
    case 'UNAVAILABLE':
      return input.activityStatus;
    default:
      // A snapshot from before activity was read.
      return 'NOT_READ';
  }
}

/** The licenses a user holds, and whether any comes from a group: shared by the user rules. */
const USER_LICENSES = `
  SELECT a.user_object_id,
         count(DISTINCT a.sku_id)::int AS seats,
         string_agg(DISTINCT COALESCE(s.sku_part_number, a.sku_id::text), ', ') AS products,
         bool_or(a.assigned_by_group IS NOT NULL) AS inherited
  FROM license_assignments a
  LEFT JOIN tenant_skus s ON s.sync_run_id = a.sync_run_id AND s.sku_id = a.sku_id
  WHERE a.sync_run_id = $1
  GROUP BY a.user_object_id`;

/** OPT-001: seats bought and held by nobody. A fact, so high confidence. */
async function unassignedSeats(client: pg.PoolClient, input: AssessmentInput) {
  const { rows } = await client.query<RecommendationRow>(
    `SELECT 'OPT-001' AS rule_code, 'SKU' AS target_type, NULL AS provider_user_object_id,
            s.sku_id, (s.enabled_units - s.consumed_units) AS seats,
            'HIGH' AS confidence, 'LOW' AS risk,
            jsonb_build_array(
              jsonb_build_object('label', 'Purchased', 'value', s.enabled_units::text),
              jsonb_build_object('label', 'Assigned', 'value', s.consumed_units::text),
              jsonb_build_object('label', 'Unassigned', 'value',
                (s.enabled_units - s.consumed_units)::text)) AS evidence,
            ARRAY['SEAT_REDUCTION_DEPENDS_ON_TERMS'] AS blocking_reasons,
            s.sku_part_number AS sort_key
     FROM tenant_skus s
     WHERE s.sync_run_id = $1 AND s.capability_status = 'Enabled'
       AND s.enabled_units > s.consumed_units`,
    [input.syncRunId],
  );
  return rows;
}

/**
 * OPT-002: enabled, licensed users the report lists with no activity for the policy's days. Medium
 * confidence at most: usage reports can't see leave, retention or security needs.
 */
async function inactiveUsers(client: pg.PoolClient, input: AssessmentInput) {
  const { rows } = await client.query<RecommendationRow>(
    `WITH held AS (${USER_LICENSES})
     SELECT 'OPT-002' AS rule_code, 'USER' AS target_type, u.object_id AS provider_user_object_id,
            NULL AS sku_id, h.seats, 'MEDIUM' AS confidence, 'MEDIUM' AS risk,
            jsonb_build_array(
              jsonb_build_object('label', 'Last activity', 'value',
                COALESCE(act.last_activity::text, 'None in the report''s 180 days')),
              jsonb_build_object('label', 'Report date', 'value', act.report_refresh_date::text),
              jsonb_build_object('label', 'Inactive for at least', 'value', $2::text || ' days'),
              jsonb_build_object('label', 'Licenses', 'value', h.products)) AS evidence,
            CASE WHEN h.inherited
              THEN ARRAY['CHECK_LEAVE_RETENTION_SECURITY', 'INHERITED_FROM_GROUP']
              ELSE ARRAY['CHECK_LEAVE_RETENTION_SECURITY'] END AS blocking_reasons,
            u.sort_name AS sort_key
     FROM provider_users u
     JOIN held h ON h.user_object_id = u.object_id
     JOIN user_activity_snapshots act
       ON act.sync_run_id = u.sync_run_id AND act.user_object_id = u.object_id
     WHERE u.sync_run_id = $1 AND u.account_enabled IS TRUE
       AND (act.last_activity IS NULL
            OR act.last_activity < act.report_refresh_date - $2::int)`,
    [input.syncRunId, input.inactiveDays],
  );
  return rows;
}

/**
 * OPT-003: disabled accounts that still hold licenses. High risk: removing a license can lose a
 * mailbox or break a legal hold. Low confidence when the account still shows recent activity.
 */
async function disabledLicensed(client: pg.PoolClient, input: AssessmentInput) {
  const { rows } = await client.query<RecommendationRow>(
    `WITH held AS (${USER_LICENSES})
     SELECT 'OPT-003' AS rule_code, 'USER' AS target_type, u.object_id AS provider_user_object_id,
            NULL AS sku_id, h.seats,
            CASE WHEN act.last_activity >= act.report_refresh_date - $2::int
              THEN 'LOW' ELSE 'MEDIUM' END AS confidence,
            'HIGH' AS risk,
            jsonb_build_array(
              jsonb_build_object('label', 'Account', 'value', 'Disabled'),
              jsonb_build_object('label', 'Licenses', 'value', h.products),
              jsonb_build_object('label', 'Last activity', 'value',
                CASE WHEN act.user_object_id IS NULL THEN 'Not in a usage report'
                     ELSE COALESCE(act.last_activity::text, 'None in the report''s 180 days') END))
              AS evidence,
            CASE WHEN h.inherited
              THEN ARRAY['CHECK_MAILBOX_AND_LEGAL_HOLD', 'INHERITED_FROM_GROUP']
              ELSE ARRAY['CHECK_MAILBOX_AND_LEGAL_HOLD'] END AS blocking_reasons,
            u.sort_name AS sort_key
     FROM provider_users u
     JOIN held h ON h.user_object_id = u.object_id
     LEFT JOIN user_activity_snapshots act
       ON act.sync_run_id = u.sync_run_id AND act.user_object_id = u.object_id
     WHERE u.sync_run_id = $1 AND u.account_enabled IS FALSE`,
    [input.syncRunId, input.inactiveDays],
  );
  return rows;
}

/**
 * OPT-004: the same license held directly and from a group. Microsoft counts one license per user, so
 * no seat is freed (seats 0, never double-counted): the direct copy is just redundant.
 */
async function directAndInherited(client: pg.PoolClient, input: AssessmentInput) {
  const { rows } = await client.query<RecommendationRow>(
    `SELECT 'OPT-004' AS rule_code, 'USER' AS target_type, u.object_id AS provider_user_object_id,
            d.sku_id, 0 AS seats, 'HIGH' AS confidence, 'LOW' AS risk,
            jsonb_build_array(
              jsonb_build_object('label', 'License', 'value',
                COALESCE(s.sku_part_number, d.sku_id::text)),
              jsonb_build_object('label', 'Also from groups', 'value', g.groups)) AS evidence,
            ARRAY['KEEP_GROUP_ASSIGNMENT'] AS blocking_reasons,
            u.sort_name AS sort_key
     FROM license_assignments d
     JOIN provider_users u ON u.sync_run_id = d.sync_run_id AND u.object_id = d.user_object_id
     LEFT JOIN tenant_skus s ON s.sync_run_id = d.sync_run_id AND s.sku_id = d.sku_id
     JOIN LATERAL (
       SELECT string_agg(i.assigned_by_group::text, ', ' ORDER BY i.assigned_by_group) AS groups
       FROM license_assignments i
       WHERE i.sync_run_id = d.sync_run_id AND i.user_object_id = d.user_object_id
         AND i.sku_id = d.sku_id AND i.assigned_by_group IS NOT NULL
     ) g ON g.groups IS NOT NULL
     WHERE d.sync_run_id = $1 AND d.assigned_by_group IS NULL`,
    [input.syncRunId],
  );
  return rows;
}

/**
 * OPT-008: where activity evidence is missing, say so explicitly instead of guessing (DON'T 09).
 * One result for the whole tenant: the reason, and how many licensed, enabled users it affects.
 */
async function insufficientEvidence(
  client: pg.PoolClient,
  input: AssessmentInput,
  gap: EvidenceGap | null,
) {
  const { rows } = await client.query<{ affected: number }>(
    `SELECT count(*)::int AS affected
     FROM provider_users u
     WHERE u.sync_run_id = $1 AND u.account_enabled IS TRUE
       AND EXISTS (SELECT 1 FROM license_assignments a
                   WHERE a.sync_run_id = u.sync_run_id AND a.user_object_id = u.object_id)
       AND ($2::boolean OR NOT EXISTS (
         SELECT 1 FROM user_activity_snapshots act
         WHERE act.sync_run_id = u.sync_run_id AND act.user_object_id = u.object_id))`,
    [input.syncRunId, gap !== null],
  );
  const affected = rows[0]?.affected ?? 0;
  const reason = gap ?? 'NOT_IN_REPORT';
  if (affected === 0) return [];
  return [
    {
      rule_code: 'OPT-008' as const,
      target_type: 'CONNECTION' as const,
      provider_user_object_id: null,
      sku_id: null,
      seats: affected,
      confidence: 'LOW' as const,
      risk: 'LOW' as const,
      evidence: [
        { label: 'Reason', value: reason },
        { label: 'Licensed users without activity evidence', value: String(affected) },
        ...(input.activityReportDate
          ? [{ label: 'Report date', value: input.activityReportDate }]
          : []),
      ],
      blocking_reasons: ['INSUFFICIENT_EVIDENCE' as const],
      sort_key: '',
    },
  ];
}

/**
 * Runs every rule over the snapshot, and records the run and its recommendations in the caller's
 * transaction, in the organization's tenant context. Returns the run's ID and how many it found.
 */
export async function runAssessment(
  client: pg.PoolClient,
  input: AssessmentInput,
): Promise<{ runId: string; count: number }> {
  const gap = activityGap(input);
  const rows = [
    ...(await unassignedSeats(client, input)),
    // Only with fresh, named activity: otherwise OPT-008 says why (DON'T 09).
    ...(gap === null ? await inactiveUsers(client, input) : []),
    ...(await disabledLicensed(client, input)),
    ...(await directAndInherited(client, input)),
    ...(await insufficientEvidence(client, input, gap)),
  ];

  const runId = randomUUID();
  await client.query(
    `INSERT INTO optimization_runs (id, organization_id, connection_id, sync_run_id,
       requested_by_user_id, inactive_days, activity_status, activity_report_date, rule_versions,
       recommendation_count)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      runId,
      input.organizationId,
      input.connectionId,
      input.syncRunId,
      input.requestedByUserId,
      input.inactiveDays,
      input.activityStatus,
      input.activityReportDate,
      JSON.stringify(RULE_VERSIONS),
      rows.length,
    ],
  );
  for (let i = 0; i < rows.length; i += INSERT_BATCH) {
    await client.query(
      `INSERT INTO recommendations (id, organization_id, optimization_run_id, rule_code,
         rule_version, target_type, provider_user_object_id, sku_id, seats, confidence, risk,
         evidence, blocking_reasons, sort_key)
       SELECT gen_random_uuid(), $1, $2, r.rule_code, r.rule_version, r.target_type,
         r.provider_user_object_id, r.sku_id, r.seats, r.confidence, r.risk, r.evidence,
         r.blocking_reasons, r.sort_key
       FROM jsonb_to_recordset($3::jsonb) AS r(rule_code text, rule_version int,
         target_type text, provider_user_object_id uuid, sku_id uuid, seats int, confidence text,
         risk text, evidence jsonb, blocking_reasons text[], sort_key text)`,
      [
        input.organizationId,
        runId,
        JSON.stringify(
          rows.slice(i, i + INSERT_BATCH).map((row) => ({
            ...row,
            rule_version: RULE_VERSIONS[row.rule_code],
            sort_key: row.sort_key ?? '',
          })),
        ),
      ],
    );
  }
  await estimateSavings(client, input, runId);
  return { runId, count: rows.length };
}

/**
 * Savings for the run's recommendations (ADR-020), from the prices and terms in force on the run's
 * date, in Postgres numeric: no amount ever passes through a JavaScript number (DON'T 16).
 *
 * - Licenses concerned: an OPT-001 product's spare seats, or each product an OPT-002 or OPT-003 user
 *   holds (once per product). OPT-004 frees no seat, so it saves nothing. OPT-008 has no estimate.
 * - Potential: licenses × today's price. Products without a price are counted, not guessed.
 * - Realizable, per product's subscriptions in the snapshot: all monthly terms give NOW. Any annual
 *   or three-year term gives AT_RENEWAL, from the earliest term end: a commitment can't be reduced
 *   sooner (DON'T 07, AT-012). Missing terms, a missing end date or no subscription data give
 *   UNKNOWN, with no realizable amount. Nothing is ever verified here: that needs real bills.
 */
async function estimateSavings(client: pg.PoolClient, input: AssessmentInput, runId: string) {
  await client.query(
    `WITH org AS (SELECT currency FROM organizations WHERE id = $3),
     recs AS (
       SELECT id, rule_code, sku_id, seats, provider_user_object_id
       FROM recommendations WHERE optimization_run_id = $1
     ),
     lines AS (
       SELECT r.id AS rec_id, r.sku_id, r.seats AS quantity
       FROM recs r WHERE r.rule_code = 'OPT-001'
       UNION ALL
       SELECT r.id, a.sku_id, 1
       FROM recs r
       JOIN (SELECT DISTINCT user_object_id, sku_id FROM license_assignments
             WHERE sync_run_id = $2) a ON a.user_object_id = r.provider_user_object_id
       WHERE r.rule_code IN ('OPT-002', 'OPT-003')
     ),
     priced AS (
       SELECT l.rec_id, l.sku_id, l.quantity, p.unit_price_monthly AS price, p.effective_from
       FROM lines l
       LEFT JOIN LATERAL (
         SELECT pb.unit_price_monthly, pb.effective_from FROM price_book_entries pb, org
         WHERE pb.organization_id = $3 AND pb.sku_id = l.sku_id AND pb.currency = org.currency
           AND pb.effective_from <= $4::date
         ORDER BY pb.effective_from DESC LIMIT 1
       ) p ON true
     ),
     terms AS (
       SELECT s.sku_id,
              bool_or(t.commitment IS NULL) AS missing,
              bool_and(t.commitment = 'MONTHLY') AS all_monthly,
              bool_or(t.commitment <> 'MONTHLY'
                      AND COALESCE(t.term_end, (s.next_lifecycle_at AT TIME ZONE 'UTC')::date)
                          IS NULL) AS end_unknown,
              min(COALESCE(t.term_end, (s.next_lifecycle_at AT TIME ZONE 'UTC')::date))
                FILTER (WHERE t.commitment <> 'MONTHLY') AS renews
       FROM commercial_subscriptions s
       LEFT JOIN subscription_terms t
         ON t.connection_id = s.connection_id AND t.subscription_id = s.subscription_id
       -- Only what's billed: trials and ended subscriptions cost nothing to keep or reduce.
       WHERE s.sync_run_id = $2 AND NOT s.is_trial AND s.status IN ('Enabled', 'Warning')
       GROUP BY s.sku_id
     ),
     realized AS (
       SELECT p.*,
              CASE WHEN tm.sku_id IS NULL OR tm.missing OR tm.end_unknown THEN 'UNKNOWN'
                   WHEN tm.all_monthly THEN 'NOW' ELSE 'AT_RENEWAL' END AS realization,
              CASE WHEN NOT tm.all_monthly THEN tm.renews END AS renews
       FROM priced p LEFT JOIN terms tm ON tm.sku_id = p.sku_id
     ),
     estimates AS (
       SELECT rec_id,
              sum(quantity * price) FILTER (WHERE price IS NOT NULL) AS potential,
              bool_or(realization = 'UNKNOWN') AS unknown,
              bool_or(realization = 'AT_RENEWAL') AS at_renewal,
              min(renews) AS renews,
              COALESCE(sum(quantity) FILTER (WHERE price IS NULL), 0)::int AS unpriced,
              jsonb_agg(jsonb_build_object(
                'skuId', sku_id, 'licenses', quantity,
                'unitPriceMonthly', price::text, 'priceFrom', effective_from::text,
                'realization', realization, 'termEnds', renews::text)
                ORDER BY sku_id) AS basis
       FROM realized GROUP BY rec_id
     )
     INSERT INTO savings_estimates (recommendation_id, organization_id, currency,
       potential_monthly, realizable_monthly, billing_realization, realization_date,
       unpriced_licenses, basis)
     SELECT e.rec_id, $3, org.currency, e.potential,
            CASE WHEN e.unknown THEN NULL ELSE e.potential END,
            CASE WHEN e.unknown THEN 'UNKNOWN' WHEN e.at_renewal THEN 'AT_RENEWAL' ELSE 'NOW' END,
            CASE WHEN NOT e.unknown AND e.at_renewal THEN e.renews END,
            e.unpriced, e.basis
     FROM estimates e, org
     UNION ALL
     SELECT r.id, $3, org.currency, NULL, NULL, 'NONE', NULL, 0, '[]'::jsonb
     FROM recs r, org WHERE r.rule_code = 'OPT-004'`,
    [runId, input.syncRunId, input.organizationId, input.today],
  );
}
