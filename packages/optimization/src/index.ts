import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { DOWNGRADE_PAIRS, SERVICE_PLAN_NAMES } from './downgrades.js';
import { USAGE_PROFILE_PAIRS } from './usage-profile.js';

export { DOWNGRADE_CATALOG_VERSION, DOWNGRADE_PAIRS, SERVICE_PLAN_NAMES } from './downgrades.js';
export { MAIL_ONLY_DAYS, USAGE_PROFILE_PAIRS } from './usage-profile.js';
export type { UsageProfilePair } from './usage-profile.js';
export type { DowngradePair } from './downgrades.js';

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
  // OPT-005: Unyzo can't see whether premium features are needed, only that they're off (AT-011).
  'CHECK_PREMIUM_FEATURES',
  // OPT-006: a change has to be made before the notice deadline, or the term renews as it is.
  'DECIDE_BY_NOTICE_DEADLINE',
  // OPT-007: merging subscriptions depends on co-termination and pricing Unyzo can't see.
  'CHECK_COTERMINATION_AND_PRICING',
  // OPT-009: usage reports can't see desktop Office apps, Defender, Intune, Conditional Access,
  // retention or legal hold, any of which a premium plan may be bought for.
  'CHECK_WHAT_REPORTS_CANNOT_SEE',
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
  // Changes whenever the downgrade catalog does (DOWNGRADE_CATALOG_VERSION).
  'OPT-005': 1,
  'OPT-006': 1,
  'OPT-007': 1,
  'OPT-008': 1,
  'OPT-009': 1,
} as const;
export type RuleCode = keyof typeof RULE_VERSIONS;

/** A usage report older than this, from the run's date, is too old to call anyone inactive. */
export const STALE_REPORT_DAYS = 7;

/** OPT-006: a renewal within this many days, or a notice deadline within RENEWAL_NOTICE_DAYS. */
export const RENEWAL_HORIZON_DAYS = 90;
export const RENEWAL_NOTICE_DAYS = 30;
/** OPT-006 is high risk when the notice deadline is this close, or has passed. */
export const RENEWAL_URGENT_DAYS = 14;

export interface AssessmentInput {
  organizationId: string;
  connectionId: string;
  syncRunId: string;
  requestedByUserId: string;
  inactiveDays: 30 | 60 | 90;
  /** OPT-009's window (D18): 14 to 180 days, from the organization or the platform default. */
  mailOnlyDays: number;
  activityStatus: string | null;
  /** The report's own date, as YYYY-MM-DD. */
  activityReportDate: string | null;
  /** Today, as YYYY-MM-DD. Passed in, so tests can fix it. */
  today: string;
}

interface RecommendationRow {
  rule_code: RuleCode;
  target_type: 'USER' | 'SKU' | 'SUBSCRIPTION' | 'CONNECTION';
  provider_user_object_id: string | null;
  sku_id: string | null;
  subscription_id?: string | null;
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

/** The downgrade catalog, as the JSON the rule and the savings estimate read. */
const PAIRS_JSON = JSON.stringify(
  DOWNGRADE_PAIRS.map((pair) => ({
    from_sku: pair.from.skuId,
    to_sku: pair.to.skuId,
    to_part: pair.to.partNumber,
    to_name: pair.to.name,
    smaller: pair.smallerPlanIds,
    ignored: pair.ignoredPlanIds,
  })),
);
const PLAN_NAMES_JSON = JSON.stringify(SERVICE_PLAN_NAMES);

/**
 * OPT-005 (decision D12, D13, AT-011): an enabled user on a bigger plan in the downgrade catalog who
 * has every premium feature of it turned off, in every assignment they hold it from. Premium means a
 * per-user feature the tenant's copy of the bigger plan has, the smaller plan doesn't, and the catalog
 * doesn't ignore, so a feature Unyzo doesn't know counts as premium. If any is on, there's no
 * recommendation: usage reports can't show whether it's needed. Never high confidence. A snapshot
 * without service plans (synced before slice 5) finds nothing.
 */
async function oversizedPlans(client: pg.PoolClient, input: AssessmentInput) {
  const { rows } = await client.query<RecommendationRow>(
    `WITH pairs AS (
       SELECT * FROM jsonb_to_recordset($2::jsonb) AS p(from_sku uuid, to_sku uuid, to_part text,
         to_name text, smaller jsonb, ignored jsonb)
     ),
     premium AS (
       SELECT p.from_sku, p.to_part, p.to_name, s.sku_part_number, (sp->>'id')::uuid AS plan_id,
              COALESCE($3::jsonb->>(sp->>'id'), sp->>'name') AS plan_name
       FROM pairs p
       JOIN tenant_skus s ON s.sync_run_id = $1 AND s.sku_id = p.from_sku
       CROSS JOIN LATERAL jsonb_array_elements(s.service_plans) sp
       WHERE sp->>'appliesTo' = 'User'
         AND NOT p.smaller ? (sp->>'id') AND NOT p.ignored ? (sp->>'id')
     ),
     features AS (
       -- A feature is on for a user when any assignment of that product leaves it on.
       SELECT a.user_object_id, pr.from_sku, pr.plan_id, pr.plan_name,
              bool_or(NOT pr.plan_id = ANY (a.disabled_plans)) AS is_on,
              bool_or(a.assigned_by_group IS NOT NULL) AS inherited
       FROM license_assignments a
       JOIN premium pr ON pr.from_sku = a.sku_id
       WHERE a.sync_run_id = $1
       GROUP BY a.user_object_id, pr.from_sku, pr.plan_id, pr.plan_name
     ),
     candidates AS (
       SELECT user_object_id, from_sku,
              string_agg(plan_name, ', ' ORDER BY plan_name) AS names,
              count(*)::int AS feature_count, bool_or(inherited) AS inherited
       FROM features GROUP BY user_object_id, from_sku
       HAVING NOT bool_or(is_on)
     )
     SELECT 'OPT-005' AS rule_code, 'USER' AS target_type, u.object_id AS provider_user_object_id,
            c.from_sku AS sku_id, 1 AS seats, 'MEDIUM' AS confidence, 'MEDIUM' AS risk,
            jsonb_build_array(
              jsonb_build_object('label', 'Current plan', 'value', pl.sku_part_number),
              jsonb_build_object('label', 'Smaller plan', 'value', pl.to_name),
              jsonb_build_object('label', 'Premium features, all turned off', 'value', c.names),
              jsonb_build_object('label', 'Premium features checked', 'value',
                c.feature_count::text)) AS evidence,
            CASE WHEN c.inherited
              THEN ARRAY['CHECK_PREMIUM_FEATURES', 'INHERITED_FROM_GROUP']
              ELSE ARRAY['CHECK_PREMIUM_FEATURES'] END AS blocking_reasons,
            u.sort_name AS sort_key
     FROM candidates c
     JOIN provider_users u ON u.sync_run_id = $1 AND u.object_id = c.user_object_id
     JOIN LATERAL (
       SELECT DISTINCT sku_part_number, to_name FROM premium WHERE from_sku = c.from_sku
     ) pl ON true
     WHERE u.account_enabled IS TRUE`,
    [input.syncRunId, PAIRS_JSON, PLAN_NAMES_JSON],
  );
  return rows;
}

/**
 * The billed subscriptions in the snapshot, with their renewal date (the entered term end, else
 * Microsoft's next lifecycle date) and notice deadline. Trials and ended subscriptions renew nothing.
 */
const BILLED_SUBSCRIPTIONS = `
  SELECT s.subscription_id, s.commerce_subscription_id, s.sku_id, s.sku_part_number,
         s.total_licenses, t.commitment, t.notice_days,
         e.renews, e.renews - COALESCE(t.notice_days, 0) AS decide_by
  FROM commercial_subscriptions s
  LEFT JOIN subscription_terms t
    ON t.connection_id = s.connection_id AND t.subscription_id = s.subscription_id
  CROSS JOIN LATERAL (
    SELECT COALESCE(t.term_end, (s.next_lifecycle_at AT TIME ZONE 'UTC')::date) AS renews
  ) e
  WHERE s.sync_run_id = $1 AND NOT s.is_trial AND s.status IN ('Enabled', 'Warning')`;

/**
 * OPT-006: a reminder for each billed subscription renewing within RENEWAL_HORIZON_DAYS, or whose
 * notice deadline is within RENEWAL_NOTICE_DAYS. A date, so high confidence when the terms are
 * entered; medium when only Microsoft's date is known. No money: it's a prompt to decide.
 */
async function upcomingRenewals(client: pg.PoolClient, input: AssessmentInput) {
  const { rows } = await client.query<RecommendationRow>(
    `WITH subs AS (${BILLED_SUBSCRIPTIONS})
     SELECT 'OPT-006' AS rule_code, 'SUBSCRIPTION' AS target_type,
            NULL AS provider_user_object_id, s.sku_id, s.subscription_id,
            s.total_licenses AS seats,
            CASE WHEN s.commitment IS NULL THEN 'MEDIUM' ELSE 'HIGH' END AS confidence,
            CASE WHEN s.decide_by <= $2::date + $5::int THEN 'HIGH' ELSE 'MEDIUM' END AS risk,
            jsonb_build_array(
              jsonb_build_object('label', 'Product', 'value', s.sku_part_number),
              jsonb_build_object('label', 'Subscription', 'value',
                COALESCE(s.commerce_subscription_id, s.subscription_id::text)),
              jsonb_build_object('label', 'Renews', 'value', s.renews::text),
              jsonb_build_object('label', 'Decide by', 'value',
                CASE WHEN s.decide_by < $2::date THEN s.decide_by::text || ' (passed)'
                     ELSE s.decide_by::text END),
              jsonb_build_object('label', 'Commitment', 'value',
                COALESCE(s.commitment, 'Not entered')),
              jsonb_build_object('label', 'Licenses bought', 'value', s.total_licenses::text),
              jsonb_build_object('label', 'Licenses assigned, for this product', 'value',
                COALESCE(ts.consumed_units::text, 'Unknown'))) AS evidence,
            ARRAY['DECIDE_BY_NOTICE_DEADLINE'] AS blocking_reasons,
            s.decide_by::text || ' ' || s.sku_part_number AS sort_key
     FROM subs s
     LEFT JOIN tenant_skus ts ON ts.sync_run_id = $1 AND ts.sku_id = s.sku_id
     WHERE s.renews IS NOT NULL AND s.renews >= $2::date
       AND (s.renews <= $2::date + $3::int OR s.decide_by <= $2::date + $4::int)`,
    [input.syncRunId, input.today, RENEWAL_HORIZON_DAYS, RENEWAL_NOTICE_DAYS, RENEWAL_URGENT_DAYS],
  );
  return rows;
}

/**
 * OPT-007: two or more billed subscriptions for the same product. Review only: whether they can be
 * merged depends on co-termination and pricing that Unyzo can't see. No money.
 */
async function duplicateSubscriptions(client: pg.PoolClient, input: AssessmentInput) {
  const { rows } = await client.query<RecommendationRow>(
    `WITH subs AS (${BILLED_SUBSCRIPTIONS})
     SELECT 'OPT-007' AS rule_code, 'SKU' AS target_type, NULL AS provider_user_object_id,
            s.sku_id, sum(s.total_licenses)::int AS seats, 'LOW' AS confidence, 'LOW' AS risk,
            jsonb_build_array(
              jsonb_build_object('label', 'Product', 'value', min(s.sku_part_number)),
              jsonb_build_object('label', 'Subscriptions', 'value', count(*)::text),
              jsonb_build_object('label', 'Each', 'value', string_agg(
                COALESCE(s.commerce_subscription_id, s.subscription_id::text) || ': '
                  || s.total_licenses::text || ' licenses, renews '
                  || COALESCE(s.renews::text, 'unknown'),
                '; ' ORDER BY s.renews NULLS LAST, s.subscription_id))) AS evidence,
            ARRAY['CHECK_COTERMINATION_AND_PRICING'] AS blocking_reasons,
            min(s.sku_part_number) AS sort_key
     FROM subs s
     GROUP BY s.sku_id
     HAVING count(*) > 1`,
    [input.syncRunId],
  );
  return rows;
}

const userOf = (row: RecommendationRow) => row.provider_user_object_id;

/** OPT-009's premium plans and the smaller plan each would move to (D19). */
const USAGE_PAIRS_JSON = JSON.stringify(
  USAGE_PROFILE_PAIRS.map((pair) => ({
    from_sku: pair.from.skuId,
    to_sku: pair.to.skuId,
    to_name: pair.to.name,
  })),
);

/**
 * OPT-009 (ADR-022, D17 to D20): an enabled user on a premium plan whose usage report row shows mail
 * activity within the window, and no OneDrive, SharePoint, Viva Engage or Skype activity in it. Teams
 * is allowed. Low confidence and high risk: the report can't see desktop Office apps, security or
 * compliance features. Runs only with fresh, named activity, and leaves out users another rule already
 * flags (`excluded`), so nobody is suggested two changes to one plan.
 */
async function mailOnlyUsers(
  client: pg.PoolClient,
  input: AssessmentInput,
  excluded: (string | null)[],
) {
  const { rows } = await client.query<RecommendationRow>(
    `WITH pairs AS (
       SELECT * FROM jsonb_to_recordset($2::jsonb) AS p(from_sku uuid, to_sku uuid, to_name text)
     ),
     held AS (
       SELECT a.user_object_id, a.sku_id, bool_or(a.assigned_by_group IS NOT NULL) AS inherited
       FROM license_assignments a
       JOIN pairs p ON p.from_sku = a.sku_id
       WHERE a.sync_run_id = $1
       GROUP BY a.user_object_id, a.sku_id
     )
     SELECT 'OPT-009' AS rule_code, 'USER' AS target_type, u.object_id AS provider_user_object_id,
            h.sku_id, 1 AS seats, 'LOW' AS confidence, 'HIGH' AS risk,
            jsonb_build_array(
              jsonb_build_object('label', 'Current plan',
                'value', COALESCE(s.sku_part_number, h.sku_id::text)),
              jsonb_build_object('label', 'Smaller plan', 'value', p.to_name),
              jsonb_build_object('label', 'Mail last used', 'value', act.exchange_last_activity::text),
              jsonb_build_object('label', 'Teams last used', 'value',
                COALESCE(act.teams_last_activity::text, 'Not in the report')),
              jsonb_build_object('label', 'No activity in the window', 'value',
                'OneDrive, SharePoint, Viva Engage, Skype'),
              jsonb_build_object('label', 'Window', 'value', $3::text || ' days'),
              jsonb_build_object('label', 'Report date', 'value', act.report_refresh_date::text))
              AS evidence,
            CASE WHEN h.inherited
              THEN ARRAY['CHECK_WHAT_REPORTS_CANNOT_SEE', 'INHERITED_FROM_GROUP']
              ELSE ARRAY['CHECK_WHAT_REPORTS_CANNOT_SEE'] END AS blocking_reasons,
            u.sort_name AS sort_key
     FROM held h
     JOIN pairs p ON p.from_sku = h.sku_id
     JOIN provider_users u ON u.sync_run_id = $1 AND u.object_id = h.user_object_id
     JOIN user_activity_snapshots act
       ON act.sync_run_id = u.sync_run_id AND act.user_object_id = u.object_id
     LEFT JOIN tenant_skus s ON s.sync_run_id = $1 AND s.sku_id = h.sku_id
     CROSS JOIN LATERAL (SELECT act.report_refresh_date - $3::int AS since) w
     WHERE u.account_enabled IS TRUE
       AND act.exchange_last_activity >= w.since
       AND (act.onedrive_last_activity IS NULL OR act.onedrive_last_activity < w.since)
       AND (act.sharepoint_last_activity IS NULL OR act.sharepoint_last_activity < w.since)
       AND (act.yammer_last_activity IS NULL OR act.yammer_last_activity < w.since)
       AND (act.skype_last_activity IS NULL OR act.skype_last_activity < w.since)
       AND NOT u.object_id = ANY ($4::uuid[])`,
    [
      input.syncRunId,
      USAGE_PAIRS_JSON,
      input.mailOnlyDays,
      excluded.filter((id): id is string => id !== null),
    ],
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
  // Only with fresh, named activity: otherwise OPT-008 says why (DON'T 09).
  const inactive = gap === null ? await inactiveUsers(client, input) : [];
  const oversized = await oversizedPlans(client, input);
  const rows: RecommendationRow[] = [
    ...(await unassignedSeats(client, input)),
    ...inactive,
    ...(await disabledLicensed(client, input)),
    ...(await directAndInherited(client, input)),
    ...oversized,
    // Users OPT-002 or OPT-005 already flag are left out, so nobody is flagged twice for one plan.
    ...(gap === null
      ? await mailOnlyUsers(client, input, [...inactive, ...oversized].map(userOf))
      : []),
    ...(await upcomingRenewals(client, input)),
    ...(await duplicateSubscriptions(client, input)),
    ...(await insufficientEvidence(client, input, gap)),
  ];

  const runId = randomUUID();
  await client.query(
    `INSERT INTO optimization_runs (id, organization_id, connection_id, sync_run_id,
       requested_by_user_id, inactive_days, activity_status, activity_report_date, rule_versions,
       recommendation_count, mail_only_days)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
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
      input.mailOnlyDays,
    ],
  );
  for (let i = 0; i < rows.length; i += INSERT_BATCH) {
    await client.query(
      `INSERT INTO recommendations (id, organization_id, optimization_run_id, rule_code,
         rule_version, target_type, provider_user_object_id, sku_id, subscription_id, seats, confidence,
         risk, evidence, blocking_reasons, sort_key)
       SELECT gen_random_uuid(), $1, $2, r.rule_code, r.rule_version, r.target_type,
         r.provider_user_object_id, r.sku_id, r.subscription_id, r.seats, r.confidence, r.risk, r.evidence,
         r.blocking_reasons, r.sort_key
       FROM jsonb_to_recordset($3::jsonb) AS r(rule_code text, rule_version int,
         target_type text, provider_user_object_id uuid, sku_id uuid, subscription_id uuid,
         seats int, confidence text,
         risk text, evidence jsonb, blocking_reasons text[], sort_key text)`,
      [
        input.organizationId,
        runId,
        JSON.stringify(
          rows.slice(i, i + INSERT_BATCH).map((row) => ({
            ...row,
            rule_version: RULE_VERSIONS[row.rule_code],
            subscription_id: row.subscription_id ?? null,
            sort_key: row.sort_key ?? '',
          })),
        ),
      ],
    );
  }
  await estimateSavings(client, input, runId);
  await estimateMailOnlySavings(client, input, runId);
  return { runId, count: rows.length };
}

/**
 * Savings for the run's recommendations (ADR-020), from the prices and terms in force on the run's
 * date, in Postgres numeric: no amount ever passes through a JavaScript number (DON'T 16).
 *
 * - Licenses concerned: an OPT-001 product's spare seats, or each product an OPT-002 or OPT-003 user
 *   holds (once per product). OPT-004, OPT-006 and OPT-007 free no seat, so they save nothing.
 *   OPT-008 has no estimate.
 * - Potential: licenses × today's price. Products without a price are counted, not guessed.
 * - OPT-005 (ADR-021): the bigger plan's price minus the smaller plan's, never below zero, and only
 *   when both have a price. When it can be realized depends on the bigger plan's terms alone. A user
 *   OPT-002 already counts in full gets NONE instead, so no saving is counted twice.
 * - Realizable, per product's subscriptions in the snapshot: all monthly terms give NOW. Any annual
 *   or three-year term gives AT_RENEWAL, from the earliest term end: a commitment can't be reduced
 *   sooner (DON'T 07, AT-012). Missing terms, a missing end date or no subscription data give
 *   UNKNOWN, with no realizable amount. Nothing is ever verified here: that needs real bills.
 */
async function estimateSavings(client: pg.PoolClient, input: AssessmentInput, runId: string) {
  await client.query(
    `WITH org AS (SELECT currency FROM organizations WHERE id = $3),
     pairs AS (
       SELECT * FROM jsonb_to_recordset($5::jsonb) AS p(from_sku uuid, to_sku uuid)
     ),
     recs AS (
       SELECT id, rule_code, sku_id, seats, provider_user_object_id
       FROM recommendations WHERE optimization_run_id = $1
     ),
     -- Users OPT-002 already counts in full: their OPT-005 saving would be counted twice.
     inactive AS (
       SELECT provider_user_object_id FROM recs WHERE rule_code = 'OPT-002'
     ),
     lines AS (
       -- sign: 1 for a license given up, -1 for the smaller plan taken instead (OPT-005).
       SELECT r.id AS rec_id, r.rule_code, r.sku_id, r.seats AS quantity, 1 AS sign
       FROM recs r WHERE r.rule_code = 'OPT-001'
       UNION ALL
       SELECT r.id, r.rule_code, a.sku_id, 1, 1
       FROM recs r
       JOIN (SELECT DISTINCT user_object_id, sku_id FROM license_assignments
             WHERE sync_run_id = $2) a ON a.user_object_id = r.provider_user_object_id
       WHERE r.rule_code IN ('OPT-002', 'OPT-003')
       UNION ALL
       SELECT r.id, r.rule_code, side.sku_id, 1, side.sign
       FROM recs r
       JOIN pairs p ON p.from_sku = r.sku_id
       CROSS JOIN LATERAL (VALUES (p.from_sku, 1), (p.to_sku, -1)) AS side(sku_id, sign)
       WHERE r.rule_code = 'OPT-005'
         AND r.provider_user_object_id NOT IN (SELECT provider_user_object_id FROM inactive)
     ),
     priced AS (
       SELECT l.rec_id, l.rule_code, l.sku_id, l.quantity, l.sign, p.unit_price_monthly AS price,
              p.effective_from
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
       -- Only what's given up depends on its terms: the smaller plan taken instead has no say.
       SELECT p.*,
              CASE WHEN p.sign < 0 THEN NULL
                   WHEN tm.sku_id IS NULL OR tm.missing OR tm.end_unknown THEN 'UNKNOWN'
                   WHEN tm.all_monthly THEN 'NOW' ELSE 'AT_RENEWAL' END AS realization,
              CASE WHEN p.sign > 0 AND NOT tm.all_monthly THEN tm.renews END AS renews
       FROM priced p LEFT JOIN terms tm ON tm.sku_id = p.sku_id
     ),
     estimates AS (
       SELECT rec_id,
              CASE WHEN min(rule_code) = 'OPT-005'
                THEN CASE WHEN bool_or(price IS NULL) THEN NULL
                          ELSE GREATEST(sum(sign * quantity * price), 0) END
                ELSE sum(quantity * price) FILTER (WHERE price IS NOT NULL) END AS potential,
              bool_or(realization = 'UNKNOWN') AS unknown,
              bool_or(realization = 'AT_RENEWAL') AS at_renewal,
              min(renews) AS renews,
              CASE WHEN min(rule_code) = 'OPT-005' THEN bool_or(price IS NULL)::int
                ELSE COALESCE(sum(quantity) FILTER (WHERE price IS NULL), 0)::int END AS unpriced,
              jsonb_agg(jsonb_build_object(
                'skuId', sku_id, 'licenses', sign * quantity,
                'unitPriceMonthly', price::text, 'priceFrom', effective_from::text,
                'realization', realization, 'termEnds', renews::text)
                ORDER BY sign DESC, sku_id) AS basis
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
     FROM recs r, org WHERE r.rule_code IN ('OPT-004', 'OPT-006', 'OPT-007')
     UNION ALL
     SELECT r.id, $3, org.currency, NULL, NULL, 'NONE', NULL, 0,
            jsonb_build_array(jsonb_build_object('countedIn', 'OPT-002'))
     FROM recs r, org
     WHERE r.rule_code = 'OPT-005'
       AND r.provider_user_object_id IN (SELECT provider_user_object_id FROM inactive)`,
    [runId, input.syncRunId, input.organizationId, input.today, PAIRS_JSON],
  );
}

/**
 * OPT-009's possible saving (D20): the premium plan's price minus the smaller plan's, never below zero,
 * and only when both have a price. Always `UNCONFIRMED`, with nothing realizable: the run's potential
 * and realizable totals leave it out, and show it on its own line until someone confirms it.
 */
async function estimateMailOnlySavings(
  client: pg.PoolClient,
  input: AssessmentInput,
  runId: string,
) {
  await client.query(
    `WITH org AS (SELECT currency FROM organizations WHERE id = $2),
     pairs AS (
       SELECT * FROM jsonb_to_recordset($4::jsonb) AS p(from_sku uuid, to_sku uuid)
     ),
     priced AS (
       SELECT r.id AS rec_id, p.from_sku, p.to_sku,
              (SELECT pb.unit_price_monthly FROM price_book_entries pb, org
               WHERE pb.organization_id = $2 AND pb.sku_id = p.from_sku
                 AND pb.currency = org.currency AND pb.effective_from <= $3::date
               ORDER BY pb.effective_from DESC LIMIT 1) AS from_price,
              (SELECT pb.unit_price_monthly FROM price_book_entries pb, org
               WHERE pb.organization_id = $2 AND pb.sku_id = p.to_sku
                 AND pb.currency = org.currency AND pb.effective_from <= $3::date
               ORDER BY pb.effective_from DESC LIMIT 1) AS to_price
       FROM recommendations r
       JOIN pairs p ON p.from_sku = r.sku_id
       WHERE r.optimization_run_id = $1 AND r.rule_code = 'OPT-009'
     )
     INSERT INTO savings_estimates (recommendation_id, organization_id, currency,
       potential_monthly, realizable_monthly, billing_realization, realization_date,
       unpriced_licenses, basis)
     SELECT rec_id, $2, org.currency,
            CASE WHEN from_price IS NULL OR to_price IS NULL THEN NULL
                 ELSE GREATEST(from_price - to_price, 0) END,
            NULL, 'UNCONFIRMED', NULL,
            (from_price IS NULL OR to_price IS NULL)::int,
            jsonb_build_array(
              jsonb_build_object('skuId', from_sku, 'licenses', 1,
                'unitPriceMonthly', from_price::text),
              jsonb_build_object('skuId', to_sku, 'licenses', -1,
                'unitPriceMonthly', to_price::text))
     FROM priced, org`,
    [runId, input.organizationId, input.today, USAGE_PAIRS_JSON],
  );
}
