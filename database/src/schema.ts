import { sql } from 'drizzle-orm';
import {
  boolean,
  char,
  date,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

/**
 * Typed query layer only. database/migrations/*.sql is the source of truth for the schema
 * (constraints, RLS, triggers); a test fails if these definitions drift from the migrated database.
 */
const timestamptz = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const ORGANIZATION_TYPES = ['BUSINESS', 'MSP', 'RESELLER', 'DISTRIBUTOR'] as const;
export type OrganizationType = (typeof ORGANIZATION_TYPES)[number];

export const organizations = pgTable('organizations', {
  id: uuid('id').primaryKey(),
  name: text('name').notNull(),
  type: text('type').notNull().$type<OrganizationType>(),
  status: text('status').notNull().default('ACTIVE'),
  countryCode: text('country_code').notNull(),
  currency: text('currency').notNull(),
  createdAt: timestamptz('created_at').notNull().defaultNow(),
  updatedAt: timestamptz('updated_at').notNull().defaultNow(),
});

export const users = pgTable('users', {
  id: uuid('id').primaryKey(),
  email: text('email').notNull(),
  displayName: text('display_name').notNull(),
  status: text('status').notNull().default('ACTIVE'),
  createdAt: timestamptz('created_at').notNull().defaultNow(),
  updatedAt: timestamptz('updated_at').notNull().defaultNow(),
});

export const externalIdentities = pgTable('external_identities', {
  issuer: text('issuer').notNull(),
  subject: text('subject').notNull(),
  userId: uuid('user_id').notNull(),
  createdAt: timestamptz('created_at').notNull().defaultNow(),
});

export const organizationMembers = pgTable('organization_members', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  userId: uuid('user_id').notNull(),
  status: text('status').notNull().default('ACTIVE'),
  createdAt: timestamptz('created_at').notNull().defaultNow(),
  updatedAt: timestamptz('updated_at').notNull().defaultNow(),
});

export const roles = pgTable('roles', {
  id: uuid('id').primaryKey(),
  code: text('code').notNull(),
  scope: text('scope').notNull(),
});

export const permissions = pgTable('permissions', {
  id: uuid('id').primaryKey(),
  code: text('code').notNull(),
});

export const rolePermissions = pgTable('role_permissions', {
  roleId: uuid('role_id').notNull(),
  permissionId: uuid('permission_id').notNull(),
});

export const roleAssignments = pgTable('role_assignments', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  membershipId: uuid('membership_id').notNull(),
  roleId: uuid('role_id').notNull(),
  roleScope: text('role_scope').notNull().default('ORGANIZATION'),
  createdAt: timestamptz('created_at').notNull().defaultNow(),
});

export const organizationRelationships = pgTable('organization_relationships', {
  id: uuid('id').primaryKey(),
  providerOrgId: uuid('provider_org_id').notNull(),
  customerOrgId: uuid('customer_org_id').notNull(),
  type: text('type').notNull(),
  status: text('status').notNull().default('PENDING'),
  expiresAt: timestamptz('expires_at'),
  createdAt: timestamptz('created_at').notNull().defaultNow(),
  updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  decidedByUserId: uuid('decided_by_user_id'),
  endedByUserId: uuid('ended_by_user_id'),
});

export const accessGrants = pgTable('access_grants', {
  id: uuid('id').primaryKey(),
  relationshipId: uuid('relationship_id').notNull(),
  providerOrgId: uuid('provider_org_id').notNull(),
  customerOrgId: uuid('customer_org_id').notNull(),
  principalMembershipId: uuid('principal_membership_id').notNull(),
  actions: text('actions').array().notNull(),
  resources: jsonb('resources')
    .notNull()
    .default(sql`'[]'::jsonb`),
  validUntil: timestamptz('valid_until').notNull(),
  grantedByUserId: uuid('granted_by_user_id').notNull(),
  revokedAt: timestamptz('revoked_at'),
  createdAt: timestamptz('created_at').notNull().defaultNow(),
  revokedByUserId: uuid('revoked_by_user_id'),
  updatedAt: timestamptz('updated_at').notNull().defaultNow(),
});

/** A customer's single-use code for a partner (ADR-024, D27). Only the hash is stored. */
export const partnerInvitations = pgTable('partner_invitations', {
  id: uuid('id').primaryKey(),
  customerOrgId: uuid('customer_org_id').notNull(),
  codeHash: text('code_hash').notNull(),
  createdByUserId: uuid('created_by_user_id'),
  createdAt: timestamptz('created_at').notNull().defaultNow(),
  expiresAt: timestamptz('expires_at').notNull(),
  usedAt: timestamptz('used_at'),
  relationshipId: uuid('relationship_id'),
});

export const auditEvents = pgTable('audit_events', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  actorUserId: uuid('actor_user_id'),
  action: text('action').notNull(),
  outcome: text('outcome').notNull().$type<'ALLOWED' | 'DENIED'>(),
  targetType: text('target_type'),
  targetId: text('target_id'),
  correlationId: text('correlation_id').notNull(),
  metadata: jsonb('metadata')
    .notNull()
    .default(sql`'{}'::jsonb`),
  occurredAt: timestamptz('occurred_at').notNull().defaultNow(),
  // Acting for a customer through a partner's grant (ADR-024).
  viaGrantId: uuid('via_grant_id'),
  viaOrganizationId: uuid('via_organization_id'),
});

export const sessions = pgTable('sessions', {
  id: uuid('id').primaryKey(),
  tokenHash: text('token_hash').notNull(),
  userId: uuid('user_id').notNull(),
  issuer: text('issuer').notNull(),
  subject: text('subject').notNull(),
  createdAt: timestamptz('created_at').notNull().defaultNow(),
  expiresAt: timestamptz('expires_at').notNull(),
  revokedAt: timestamptz('revoked_at'),
});

export const platformRoleAssignments = pgTable('platform_role_assignments', {
  id: uuid('id').primaryKey(),
  userId: uuid('user_id').notNull(),
  roleId: uuid('role_id').notNull(),
  roleScope: text('role_scope').notNull().default('PLATFORM'),
  grantedBy: text('granted_by').notNull(),
  createdAt: timestamptz('created_at').notNull().defaultNow(),
});

export const featureFlags = pgTable('feature_flags', {
  key: text('key').primaryKey(),
  enabled: boolean('enabled').notNull().default(false),
  updatedAt: timestamptz('updated_at').notNull().defaultNow(),
});

export const featureFlagOverrides = pgTable('feature_flag_overrides', {
  id: uuid('id').primaryKey(),
  flagKey: text('flag_key').notNull(),
  targetType: text('target_type').notNull(),
  targetValue: text('target_value').notNull(),
  enabled: boolean('enabled').notNull(),
  createdAt: timestamptz('created_at').notNull().defaultNow(),
  updatedAt: timestamptz('updated_at').notNull().defaultNow(),
});

export const platformAuditEvents = pgTable('platform_audit_events', {
  id: uuid('id').primaryKey(),
  actorUserId: uuid('actor_user_id'),
  action: text('action').notNull(),
  outcome: text('outcome').notNull().$type<'ALLOWED' | 'DENIED'>(),
  targetType: text('target_type'),
  targetId: text('target_id'),
  correlationId: text('correlation_id').notNull(),
  metadata: jsonb('metadata')
    .notNull()
    .default(sql`'{}'::jsonb`),
  occurredAt: timestamptz('occurred_at').notNull().defaultNow(),
});

export const outboxEvents = pgTable('outbox_events', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  eventType: text('event_type').notNull(),
  payload: jsonb('payload')
    .notNull()
    .default(sql`'{}'::jsonb`),
  deduplicationKey: text('deduplication_key'),
  status: text('status').notNull().default('PENDING'),
  attempts: integer('attempts').notNull().default(0),
  availableAt: timestamptz('available_at').notNull().defaultNow(),
  lockedUntil: timestamptz('locked_until'),
  claimToken: uuid('claim_token'),
  lastError: text('last_error'),
  createdAt: timestamptz('created_at').notNull().defaultNow(),
  deliveredAt: timestamptz('delivered_at'),
});

export const outboxDeliveries = pgTable('outbox_deliveries', {
  eventId: uuid('event_id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  processedAt: timestamptz('processed_at').notNull().defaultNow(),
});

export const providerConnections = pgTable('provider_connections', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  provider: text('provider').notNull().$type<'MICROSOFT_365'>(),
  externalTenantId: text('external_tenant_id').notNull(),
  status: text('status').notNull().$type<'ACTIVE' | 'DEGRADED' | 'REVOKED' | 'DISCONNECTED'>(),
  connectedByUserId: uuid('connected_by_user_id').notNull(),
  connectedAt: timestamptz('connected_at').notNull().defaultNow(),
  lastVerifiedAt: timestamptz('last_verified_at').notNull().defaultNow(),
  updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  lastSyncedAt: timestamptz('last_synced_at'),
  currentSyncRunId: uuid('current_sync_run_id'),
  lastSyncError: text('last_sync_error'),
  // Set by a trigger when the status becomes DISCONNECTED or REVOKED, cleared when live again.
  inactiveSince: timestamptz('inactive_since'),
  // Write access through the separate actions app (ADR-026, D22).
  writeAccess: text('write_access').notNull().default('NONE').$type<WriteAccess>(),
  writeAllowedByUserId: uuid('write_allowed_by_user_id'),
  writeAllowedAt: timestamptz('write_allowed_at'),
  writeCheckedAt: timestamptz('write_checked_at'),
});

export type WriteAccess = 'NONE' | 'ALLOWED' | 'REMOVED';

export const SYNC_RUN_STATUSES = ['QUEUED', 'RUNNING', 'COMPLETE', 'FAILED', 'CANCELLED'] as const;
export type SyncRunStatus = (typeof SYNC_RUN_STATUSES)[number];

export const syncRuns = pgTable('sync_runs', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  connectionId: uuid('connection_id').notNull(),
  trigger: text('trigger').notNull().$type<'CONNECTED' | 'MANUAL' | 'SCHEDULED'>(),
  status: text('status').notNull().default('QUEUED').$type<SyncRunStatus>(),
  requestedByUserId: uuid('requested_by_user_id'),
  attempts: integer('attempts').notNull().default(0),
  availableAt: timestamptz('available_at').notNull().defaultNow(),
  lockedUntil: timestamptz('locked_until'),
  claimToken: uuid('claim_token'),
  errorCode: text('error_code'),
  skuCount: integer('sku_count'),
  stage: text('stage').notNull().default('LICENSES').$type<SyncStage>(),
  nextLink: text('next_link'),
  pagesFetched: integer('pages_fetched').notNull().default(0),
  userCount: integer('user_count'),
  assignmentCount: integer('assignment_count'),
  activityStatus: text('activity_status').$type<ActivityStatus>(),
  activityReportDate: date('activity_report_date', { mode: 'string' }),
  activityRows: integer('activity_rows'),
  activityMatched: integer('activity_matched'),
  activityConcealed: integer('activity_concealed'),
  subscriptionsStatus: text('subscriptions_status').$type<SubscriptionsStatus>(),
  subscriptionCount: integer('subscription_count'),
  createdAt: timestamptz('created_at').notNull().defaultNow(),
  startedAt: timestamptz('started_at'),
  finishedAt: timestamptz('finished_at'),
});

export type SyncStage = 'LICENSES' | 'SUBSCRIPTIONS' | 'USERS' | 'ACTIVITY' | 'FINALIZING';
export type SubscriptionsStatus = 'AVAILABLE' | 'PERMISSION_MISSING' | 'UNAVAILABLE';
export type Commitment = 'MONTHLY' | 'ANNUAL' | 'TRIENNIAL';

export const commercialSubscriptions = pgTable('commercial_subscriptions', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  connectionId: uuid('connection_id').notNull(),
  syncRunId: uuid('sync_run_id').notNull(),
  subscriptionId: uuid('subscription_id').notNull(),
  commerceSubscriptionId: text('commerce_subscription_id'),
  skuId: uuid('sku_id').notNull(),
  skuPartNumber: text('sku_part_number').notNull(),
  status: text('status').notNull(),
  isTrial: boolean('is_trial').notNull(),
  totalLicenses: integer('total_licenses').notNull(),
  createdAtMicrosoft: timestamptz('created_at_microsoft'),
  nextLifecycleAt: timestamptz('next_lifecycle_at'),
});

export const subscriptionTerms = pgTable('subscription_terms', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  connectionId: uuid('connection_id').notNull(),
  subscriptionId: uuid('subscription_id').notNull(),
  commitment: text('commitment').notNull().$type<Commitment>(),
  billingFrequency: text('billing_frequency').notNull().$type<Commitment>(),
  termEnd: date('term_end', { mode: 'string' }),
  noticeDays: integer('notice_days').notNull().default(0),
  version: integer('version').notNull().default(1),
  updatedByUserId: uuid('updated_by_user_id'),
  updatedAt: timestamptz('updated_at').notNull().defaultNow(),
});

/** Money is `numeric`, read and written as strings: never a JavaScript number (DON'T 16). */
export const priceBookEntries = pgTable('price_book_entries', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  skuId: uuid('sku_id').notNull(),
  currency: char('currency', { length: 3 }).notNull(),
  unitPriceMonthly: numeric('unit_price_monthly', { precision: 14, scale: 4 }).notNull(),
  effectiveFrom: date('effective_from', { mode: 'string' }).notNull(),
  createdByUserId: uuid('created_by_user_id'),
  createdAt: timestamptz('created_at').notNull().defaultNow(),
});
export type ActivityStatus = 'AVAILABLE' | 'CONCEALED' | 'PERMISSION_MISSING' | 'UNAVAILABLE';

export const userActivitySnapshots = pgTable('user_activity_snapshots', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  connectionId: uuid('connection_id').notNull(),
  syncRunId: uuid('sync_run_id').notNull(),
  userObjectId: uuid('user_object_id').notNull(),
  reportRefreshDate: date('report_refresh_date', { mode: 'string' }).notNull(),
  exchangeLastActivity: date('exchange_last_activity', { mode: 'string' }),
  onedriveLastActivity: date('onedrive_last_activity', { mode: 'string' }),
  sharepointLastActivity: date('sharepoint_last_activity', { mode: 'string' }),
  teamsLastActivity: date('teams_last_activity', { mode: 'string' }),
  yammerLastActivity: date('yammer_last_activity', { mode: 'string' }),
  skypeLastActivity: date('skype_last_activity', { mode: 'string' }),
  lastActivity: date('last_activity', { mode: 'string' }).generatedAlwaysAs(
    sql`GREATEST(exchange_last_activity, onedrive_last_activity, sharepoint_last_activity, teams_last_activity, yammer_last_activity, skype_last_activity)`,
  ),
});

export const providerUsers = pgTable('provider_users', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  connectionId: uuid('connection_id').notNull(),
  syncRunId: uuid('sync_run_id').notNull(),
  objectId: uuid('object_id').notNull(),
  userPrincipalName: text('user_principal_name').notNull(),
  displayName: text('display_name'),
  accountEnabled: boolean('account_enabled'),
  sortName: text('sort_name').generatedAlwaysAs(
    sql`lower(COALESCE(display_name, user_principal_name))`,
  ),
});

export const licenseAssignments = pgTable('license_assignments', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  connectionId: uuid('connection_id').notNull(),
  syncRunId: uuid('sync_run_id').notNull(),
  userObjectId: uuid('user_object_id').notNull(),
  skuId: uuid('sku_id').notNull(),
  assignedByGroup: uuid('assigned_by_group'),
  state: text('state'),
  errorCode: text('error_code'),
  disabledPlans: uuid('disabled_plans')
    .array()
    .notNull()
    .default(sql`'{}'`),
});

export const tenantSkus = pgTable('tenant_skus', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  connectionId: uuid('connection_id').notNull(),
  syncRunId: uuid('sync_run_id').notNull(),
  skuId: uuid('sku_id').notNull(),
  skuPartNumber: text('sku_part_number').notNull(),
  appliesTo: text('applies_to').notNull(),
  capabilityStatus: text('capability_status').notNull(),
  enabledUnits: integer('enabled_units').notNull(),
  warningUnits: integer('warning_units').notNull(),
  suspendedUnits: integer('suspended_units').notNull(),
  lockedOutUnits: integer('locked_out_units').notNull(),
  consumedUnits: integer('consumed_units').notNull(),
  // The product's features (ADR-021). Empty for snapshots synced before slice 5.
  servicePlans: jsonb('service_plans')
    .notNull()
    .default(sql`'[]'`)
    .$type<{ id: string; name: string; appliesTo: string; provisioningStatus: string }[]>(),
});

export type Level = 'LOW' | 'MEDIUM' | 'HIGH';
export type RecommendationStatus = 'NEW' | 'REVIEW' | 'APPROVED' | 'REJECTED' | 'APPLIED';

export const optimizationPolicies = pgTable('optimization_policies', {
  organizationId: uuid('organization_id').primaryKey(),
  inactiveDays: integer('inactive_days').notNull().default(90),
  // OPT-009's window for this organization (ADR-022). Null: the platform default.
  mailOnlyDays: integer('mail_only_days'),
  version: integer('version').notNull().default(1),
  updatedByUserId: uuid('updated_by_user_id'),
  updatedAt: timestamptz('updated_at').notNull().defaultNow(),
});

export const optimizationRuns = pgTable('optimization_runs', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  connectionId: uuid('connection_id').notNull(),
  syncRunId: uuid('sync_run_id').notNull(),
  requestedByUserId: uuid('requested_by_user_id'),
  inactiveDays: integer('inactive_days').notNull(),
  activityStatus: text('activity_status'),
  activityReportDate: date('activity_report_date', { mode: 'string' }),
  ruleVersions: jsonb('rule_versions').notNull().$type<Record<string, number>>(),
  recommendationCount: integer('recommendation_count').notNull(),
  mailOnlyDays: integer('mail_only_days'),
  createdAt: timestamptz('created_at').notNull().defaultNow(),
  // Sign-off (ADR-021, D16): who, when, and the totals as signed.
  signedOffByUserId: uuid('signed_off_by_user_id'),
  signedOffAt: timestamptz('signed_off_at'),
  signOffTotals: jsonb('sign_off_totals'),
});

export const recommendations = pgTable('recommendations', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  optimizationRunId: uuid('optimization_run_id').notNull(),
  ruleCode: text('rule_code').notNull(),
  ruleVersion: integer('rule_version').notNull(),
  targetType: text('target_type').notNull().$type<'USER' | 'SKU' | 'SUBSCRIPTION' | 'CONNECTION'>(),
  providerUserObjectId: uuid('provider_user_object_id'),
  skuId: uuid('sku_id'),
  subscriptionId: uuid('subscription_id'),
  seats: integer('seats').notNull(),
  confidence: text('confidence').notNull().$type<Level>(),
  risk: text('risk').notNull().$type<Level>(),
  status: text('status').notNull().default('NEW').$type<RecommendationStatus>(),
  evidence: jsonb('evidence').notNull().$type<{ label: string; value: string }[]>(),
  blockingReasons: text('blocking_reasons')
    .array()
    .notNull()
    .default(sql`'{}'`),
  sortKey: text('sort_key').notNull().default(''),
  version: integer('version').notNull().default(1),
  statusNote: text('status_note'),
  statusChangedByUserId: uuid('status_changed_by_user_id'),
  statusChangedAt: timestamptz('status_changed_at'),
  createdAt: timestamptz('created_at').notNull().defaultNow(),
});

export type BillingRealization = 'NOW' | 'AT_RENEWAL' | 'NONE' | 'UNKNOWN' | 'UNCONFIRMED';

/** Money as numeric strings, never JavaScript numbers (DON'T 16). */
export const savingsEstimates = pgTable('savings_estimates', {
  recommendationId: uuid('recommendation_id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  currency: char('currency', { length: 3 }).notNull(),
  potentialMonthly: numeric('potential_monthly', { precision: 18, scale: 4 }),
  realizableMonthly: numeric('realizable_monthly', { precision: 18, scale: 4 }),
  billingRealization: text('billing_realization').notNull().$type<BillingRealization>(),
  realizationDate: date('realization_date', { mode: 'string' }),
  unpricedLicenses: integer('unpriced_licenses').notNull().default(0),
  basis: jsonb('basis').notNull(),
});

export const recommendationStatusEvents = pgTable('recommendation_status_events', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  recommendationId: uuid('recommendation_id').notNull(),
  fromStatus: text('from_status').notNull(),
  toStatus: text('to_status').notNull(),
  note: text('note'),
  changedByUserId: uuid('changed_by_user_id'),
  changedAt: timestamptz('changed_at').notNull().defaultNow(),
});

export type RenewalDecision = 'RENEW' | 'REDUCE' | 'CANCEL';

/** What the organization plans at renewal (ADR-021, D14). A record for people: Unyzo doesn't act. */
export const renewalDecisions = pgTable('renewal_decisions', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  connectionId: uuid('connection_id').notNull(),
  subscriptionId: uuid('subscription_id').notNull(),
  decision: text('decision').notNull().$type<RenewalDecision>(),
  targetLicenses: integer('target_licenses'),
  note: text('note'),
  version: integer('version').notNull().default(1),
  updatedByUserId: uuid('updated_by_user_id'),
  updatedAt: timestamptz('updated_at').notNull().defaultNow(),
});

/** Platform-wide optimization defaults (ADR-022): one row, changed only by Unyzo's operators. */
export const platformOptimizationSettings = pgTable('platform_optimization_settings', {
  id: boolean('id').primaryKey().default(true),
  mailOnlyDays: integer('mail_only_days').notNull().default(90),
  version: integer('version').notNull().default(1),
  updatedByUserId: uuid('updated_by_user_id'),
  updatedAt: timestamptz('updated_at').notNull().defaultNow(),
});

export const LICENSE_CHANGE_STATUSES = [
  'AWAITING_APPROVAL',
  'REFUSED',
  'APPROVED',
  'EXPIRED',
  'REJECTED',
  'CANCELLED',
  // Slice 5 (ADR-027): a person started the run.
  'RUNNING',
  'COMPLETED',
  'PARTLY_DONE',
  'FAILED',
] as const;
export type LicenseChangeStatus = (typeof LICENSE_CHANGE_STATUSES)[number];
export type LineRunStatus = 'NOT_RUN' | 'SKIPPED' | 'QUEUED' | 'RUNNING' | 'DONE' | 'FAILED';
export type LicenseChange = 'REMOVE' | 'ASSIGN' | 'SWAP';
export type CheckResult = 'OK' | 'WARNING' | 'REFUSED';

/** A license change request (ADR-026): dry-run and approved here, run in slice 5. */
export const licenseChangeRequests = pgTable('license_change_requests', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  connectionId: uuid('connection_id').notNull(),
  source: text('source').notNull().$type<'RECOMMENDATIONS' | 'MANUAL'>(),
  reason: text('reason').notNull(),
  status: text('status').notNull().$type<LicenseChangeStatus>(),
  requestedByUserId: uuid('requested_by_user_id').notNull(),
  viaGrantId: uuid('via_grant_id'),
  viaOrganizationId: uuid('via_organization_id'),
  createdAt: timestamptz('created_at').notNull().defaultNow(),
  dryRunAt: timestamptz('dry_run_at').notNull(),
  approvedByUserId: uuid('approved_by_user_id'),
  approvedAt: timestamptz('approved_at'),
  approvalExpiresAt: timestamptz('approval_expires_at'),
  closedByUserId: uuid('closed_by_user_id'),
  closedAt: timestamptz('closed_at'),
  closeNote: text('close_note'),
  updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  runByUserId: uuid('run_by_user_id'),
  runStartedAt: timestamptz('run_started_at'),
  finishedAt: timestamptz('finished_at'),
});

export const licenseChangeLines = pgTable('license_change_lines', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  requestId: uuid('request_id').notNull(),
  position: integer('position').notNull(),
  userObjectId: uuid('user_object_id').notNull(),
  userPrincipalName: text('user_principal_name').notNull(),
  displayName: text('display_name'),
  change: text('change').notNull().$type<LicenseChange>(),
  removeSkuIds: uuid('remove_sku_ids')
    .array()
    .notNull()
    .default(sql`'{}'`),
  addSkuId: uuid('add_sku_id'),
  recommendationId: uuid('recommendation_id'),
  checkResult: text('check_result').notNull().$type<CheckResult>(),
  checkReasons: text('check_reasons')
    .array()
    .notNull()
    .default(sql`'{}'`),
  observed: jsonb('observed'),
  requestOpen: boolean('request_open').notNull().default(true),
  // Running it (ADR-027).
  runStatus: text('run_status').notNull().default('NOT_RUN').$type<LineRunStatus>(),
  runStep: text('run_step').notNull().default('CHECK').$type<'CHECK' | 'WRITING'>(),
  runError: text('run_error'),
  runAttempts: integer('run_attempts').notNull().default(0),
  availableAt: timestamptz('available_at'),
  lockedUntil: timestamptz('locked_until'),
  claimToken: uuid('claim_token'),
  finishedAt: timestamptz('finished_at'),
});

/** A person's mark on a reconciliation item (ADR-028, D44). The items themselves aren't stored. */
export const reconciliationMarks = pgTable('reconciliation_marks', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  connectionId: uuid('connection_id').notNull(),
  itemKey: text('item_key').notNull(),
  fingerprint: text('fingerprint').notNull(),
  mark: text('mark').notNull().$type<'RESOLVED' | 'EXPECTED'>(),
  note: text('note').notNull(),
  markedByUserId: uuid('marked_by_user_id'),
  markedAt: timestamptz('marked_at').notNull().defaultNow(),
});

export type OffboardingStatus =
  'REQUESTED' | 'APPROVED' | 'CUTTING_OFF' | 'CHECKLIST' | 'COMPLETED' | 'REJECTED' | 'CANCELLED';
export type OffboardingStep =
  | 'BLOCK_SIGN_IN'
  | 'REVOKE_SESSIONS'
  | 'HOLDS_CHECKED'
  | 'MAILBOX_SHARED'
  | 'MAILBOX_ACCESS'
  | 'ONEDRIVE_HANDOVER';
export type OffboardingStepStatus =
  'PENDING' | 'QUEUED' | 'RUNNING' | 'DONE' | 'NOT_NEEDED' | 'MANUAL';

/** A leaver's offboarding (ADR-029). */
export const offboardingRequests = pgTable('offboarding_requests', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  connectionId: uuid('connection_id').notNull(),
  userObjectId: uuid('user_object_id').notNull(),
  userPrincipalName: text('user_principal_name').notNull(),
  displayName: text('display_name'),
  lastDay: date('last_day', { mode: 'string' }).notNull(),
  managerObjectId: uuid('manager_object_id'),
  managerPrincipalName: text('manager_principal_name'),
  reason: text('reason').notNull(),
  status: text('status').notNull().$type<OffboardingStatus>(),
  requestedByUserId: uuid('requested_by_user_id').notNull(),
  viaGrantId: uuid('via_grant_id'),
  viaOrganizationId: uuid('via_organization_id'),
  createdAt: timestamptz('created_at').notNull().defaultNow(),
  approvedByUserId: uuid('approved_by_user_id'),
  approvedAt: timestamptz('approved_at'),
  cutOffByUserId: uuid('cut_off_by_user_id'),
  cutOffAt: timestamptz('cut_off_at'),
  closedByUserId: uuid('closed_by_user_id'),
  closedAt: timestamptz('closed_at'),
  closeNote: text('close_note'),
  licenseRequestId: uuid('license_request_id'),
  completedAt: timestamptz('completed_at'),
  updatedAt: timestamptz('updated_at').notNull().defaultNow(),
});

export const offboardingSteps = pgTable('offboarding_steps', {
  id: uuid('id').primaryKey(),
  organizationId: uuid('organization_id').notNull(),
  requestId: uuid('request_id').notNull(),
  step: text('step').notNull().$type<OffboardingStep>(),
  position: integer('position').notNull(),
  automatic: boolean('automatic').notNull(),
  status: text('status').notNull().default('PENDING').$type<OffboardingStepStatus>(),
  error: text('error'),
  note: text('note'),
  doneByUserId: uuid('done_by_user_id'),
  doneAt: timestamptz('done_at'),
  attempts: integer('attempts').notNull().default(0),
  availableAt: timestamptz('available_at'),
  lockedUntil: timestamptz('locked_until'),
  claimToken: uuid('claim_token'),
});
