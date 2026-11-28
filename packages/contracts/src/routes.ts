import { PERMISSIONS } from '@unyzo/authorization';
import { ORGANIZATION_TYPES } from '@unyzo/database';
import { FEATURE_FLAG_KEYS } from '@unyzo/feature-flags';
import { z } from 'zod';
import { defineRoute } from './contract.js';
import { partnerRoutes } from './partners.js';
import { licenseChangeRoutes } from './license-changes.js';
import { offboardingRoutes } from './offboarding.js';
import { portfolioRoutes } from './portfolio.js';
import { reconciliationRoutes } from './reconciliation.js';

// Responses use strict objects, so a handler that starts returning an unexpected field fails
// response checking instead of leaking it.
const timestamp = z.iso.datetime({ offset: true });
const permission = z.enum(PERMISSIONS);
const organizationType = z.enum(ORGANIZATION_TYPES);

export const errorResponse = z.strictObject({
  error: z.strictObject({
    code: z.string(),
    message: z.string(),
    correlationId: z.string(),
    details: z.unknown().optional(),
  }),
});

const organization = z.strictObject({
  id: z.uuid(),
  name: z.string(),
  type: organizationType,
  status: z.enum(['ACTIVE', 'SUSPENDED']),
  countryCode: z.string(),
  currency: z.string(),
  createdAt: timestamp,
});

/** Synthetic users from database/seeds/dev.sql. These are not real accounts. */
export const DEV_USERS = [
  { subject: 'acme-owner', label: 'Asha, owner of Acme Widgets' },
  { subject: 'acme-auditor', label: 'Ravi, read-only auditor at Acme Widgets' },
  { subject: 'northwind-owner', label: 'Nia, owner of Northwind Traders' },
  { subject: 'bluebridge-tech', label: 'Tej, technician at Bluebridge MSP' },
  { subject: 'platform-admin', label: 'Priya, Unyzo platform admin' },
] as const;

const flagKey = z.enum(FEATURE_FLAG_KEYS);
const flagOverride = z.strictObject({
  id: z.uuid(),
  targetType: z.string(),
  targetValue: z.string(),
  enabled: z.boolean(),
});

const connection = z.strictObject({
  id: z.uuid(),
  provider: z.literal('MICROSOFT_365'),
  tenantId: z.uuid(),
  status: z.enum(['ACTIVE', 'DEGRADED', 'REVOKED', 'DISCONNECTED']),
  connectedAt: timestamp,
  lastVerifiedAt: timestamp,
  lastSyncedAt: timestamp.nullable(),
  lastSyncError: z.string().nullable(),
  // When it was disconnected or its access was removed. Its data is deleted 30 days later (D7).
  inactiveSince: timestamp.nullable(),
  dataDeletedAfter: timestamp.nullable(),
  // Whether license changes are allowed, through the separate actions app (ADR-026, D22).
  writeAccess: z.enum(['NONE', 'ALLOWED', 'REMOVED']),
  writeAllowedAt: timestamp.nullable(),
});

const syncRun = z.strictObject({
  id: z.uuid(),
  trigger: z.enum(['CONNECTED', 'MANUAL', 'SCHEDULED']),
  status: z.enum(['QUEUED', 'RUNNING', 'COMPLETE', 'FAILED', 'CANCELLED']),
  attempts: z.number().int().min(0),
  errorCode: z.string().nullable(),
  skuCount: z.number().int().min(0).nullable(),
  // Set only when the run completes (ADR-011).
  userCount: z.number().int().min(0).nullable(),
  assignmentCount: z.number().int().min(0).nullable(),
  createdAt: timestamp,
  startedAt: timestamp.nullable(),
  finishedAt: timestamp.nullable(),
});

// Microsoft IDs are GUIDs, but not always RFC 4122 versions, so they're described as plain GUIDs.
const microsoftId = z.guid();

const license = z.strictObject({
  skuId: microsoftId,
  skuPartNumber: z.string(),
  appliesTo: z.string(),
  capabilityStatus: z.string(),
  enabled: z.number().int().min(0),
  warning: z.number().int().min(0),
  suspended: z.number().int().min(0),
  lockedOut: z.number().int().min(0),
  assigned: z.number().int().min(0),
  // Negative when more licenses are assigned than are active (ADR-010).
  available: z.number().int(),
});

const providerUser = z.strictObject({
  objectId: microsoftId,
  // For display only. The object ID identifies the user.
  userPrincipalName: z.string(),
  displayName: z.string().nullable(),
  accountEnabled: z.boolean().nullable(),
  // From Microsoft 365 usage reports (ADR-014). Null: the report didn't include this user, or no
  // report could be read. A null date inside: listed, with no activity in that workload.
  activity: z
    .strictObject({
      lastActivity: z.iso.date().nullable(),
      exchange: z.iso.date().nullable(),
      oneDrive: z.iso.date().nullable(),
      sharePoint: z.iso.date().nullable(),
      teams: z.iso.date().nullable(),
    })
    .nullable(),
  licenses: z.array(
    z.strictObject({
      skuId: microsoftId,
      // Null when the license isn't in the same snapshot's license list.
      skuPartNumber: z.string().nullable(),
      // GROUP licenses are inherited and can only be changed through the group (AT-009).
      source: z.enum(['DIRECT', 'GROUP']),
      groupId: microsoftId.nullable(),
      state: z.string().nullable(),
      errorCode: z.string().nullable(),
      disabledPlanCount: z.number().int().min(0),
    }),
  ),
});

/** Whether the snapshot has activity, and if not, why not (ADR-014, PRD OPT-008). */
const activityState = z
  .strictObject({
    status: z.enum(['AVAILABLE', 'CONCEALED', 'PERMISSION_MISSING', 'UNAVAILABLE']),
    // How current the activity is: the report's own date, usually a day or two old.
    reportDate: z.iso.date().nullable(),
    matched: z.number().int().min(0).nullable(),
    concealed: z.number().int().min(0).nullable(),
  })
  .nullable();

/**
 * Money as an exact decimal string, such as "1234.5000": never a JavaScript number (PRD DO 17,
 * DON'T 16). Totals can be larger than any one price.
 */
const money = z.string().regex(/^\d{1,16}(\.\d{1,4})?$/);
/** A price as entered: what the database's numeric(14, 4) holds. */
const moneyInput = z
  .string()
  .regex(/^\d{1,10}(\.\d{1,4})?$/, 'A decimal amount with up to 4 decimal places, such as 1234.50');
const currency = z.string().regex(/^[A-Z]{3}$/);
const commitment = z.enum(['MONTHLY', 'ANNUAL', 'TRIENNIAL']);

const subscriptionTermsView = z.strictObject({
  commitment,
  billingFrequency: commitment,
  // Overrides Microsoft's renewal date when the contract says otherwise.
  termEnd: z.iso.date().nullable(),
  noticeDays: z.number().int().min(0).max(365),
  version: z.number().int().min(1),
  updatedAt: timestamp,
});

const commercialSubscription = z.strictObject({
  subscriptionId: microsoftId,
  commerceSubscriptionId: z.string().nullable(),
  skuId: microsoftId,
  skuPartNumber: z.string(),
  status: z.string(),
  isTrial: z.boolean(),
  totalLicenses: z.number().int().min(0),
  // From Microsoft: when it moves to its next status if not renewed.
  renewsOrEndsAt: timestamp.nullable(),
  terms: subscriptionTermsView.nullable(),
  // The terms' end date if entered, otherwise Microsoft's date.
  termEnd: z.iso.date().nullable(),
  // The last day to make a change: the term's end minus the notice period.
  decideBy: z.iso.date().nullable(),
  // Today's price from the price book, if there is one.
  price: z
    .strictObject({ unitPriceMonthly: money, currency, effectiveFrom: z.iso.date() })
    .nullable(),
  // Price × licenses, as an estimate of the list cost. Null without a price.
  monthlyCost: money.nullable(),
});

const priceBookEntry = z.strictObject({
  id: z.uuid(),
  skuId: microsoftId,
  // The product's name from the latest sync, if Unyzo has seen it.
  skuPartNumber: z.string().nullable(),
  unitPriceMonthly: money,
  currency,
  effectiveFrom: z.iso.date(),
  createdAt: timestamp,
});

/** Must match BLOCKING_REASONS in @unyzo/optimization: a unit test keeps them equal. */
export const BLOCKING_REASON_CODES = [
  'SEAT_REDUCTION_DEPENDS_ON_TERMS',
  'CHECK_LEAVE_RETENTION_SECURITY',
  'CHECK_MAILBOX_AND_LEGAL_HOLD',
  'INHERITED_FROM_GROUP',
  'KEEP_GROUP_ASSIGNMENT',
  'INSUFFICIENT_EVIDENCE',
  'CHECK_PREMIUM_FEATURES',
  'DECIDE_BY_NOTICE_DEADLINE',
  'CHECK_COTERMINATION_AND_PRICING',
  'CHECK_WHAT_REPORTS_CANNOT_SEE',
] as const;

const level = z.enum(['LOW', 'MEDIUM', 'HIGH']);
const ruleCode = z.string().regex(/^OPT-\d{3}$/);

const optimizationRunView = z.strictObject({
  id: z.uuid(),
  connectionId: z.uuid(),
  // The sync snapshot every recommendation in the run was read from.
  sourceSnapshotId: z.uuid(),
  createdAt: timestamp,
  inactiveDays: z.number().int(),
  // OPT-009's window as used (ADR-022). Null for assessments from before OPT-009.
  mailOnlyDays: z.number().int().nullable(),
  activity: z.strictObject({
    status: z.string().nullable(),
    reportDate: z.iso.date().nullable(),
  }),
  ruleVersions: z.record(z.string(), z.number().int()),
  recommendationCount: z.number().int().min(0),
  rules: z.array(
    z.strictObject({
      ruleCode,
      count: z.number().int().min(0),
      seats: z.number().int().min(0),
    }),
  ),
  // Monthly amounts estimated from the price book and terms on the run's date (ADR-020). Estimates
  // only: nothing here is verified against a bill.
  savings: z.strictObject({
    currency,
    potentialMonthly: money,
    // Monthly terms: from the next bill.
    realizableNowMonthly: money,
    // Annual or three-year terms: only once the term ends (AT-012).
    realizableAtRenewalMonthly: money,
    // Recommendations whose terms aren't entered, so nothing realizable is claimed for them.
    unknownTermsCount: z.number().int().min(0),
    // Licenses with no price, left out of every amount.
    unpricedLicenses: z.number().int().min(0),
    // OPT-009 (D20): possible savings needing confirmation, never in the figures above.
    unconfirmedMonthly: money,
    unconfirmedCount: z.number().int().min(0),
  }),
  // Recommendations still New or In review. Sign-off needs none (decision D16).
  undecidedCount: z.number().int().min(0),
  // Who signed the assessment off, when, and the totals they signed (ADR-021). Null until then.
  signOff: z
    .strictObject({
      signedOffAt: timestamp,
      signedOffBy: z
        .strictObject({ userId: z.uuid(), displayName: z.string().nullable() })
        .nullable(),
      potentialMonthly: money,
      realizableNowMonthly: money,
      realizableAtRenewalMonthly: money,
      approved: z.number().int().min(0),
      rejected: z.number().int().min(0),
      applied: z.number().int().min(0),
    })
    .nullable(),
});

const recommendationStatus = z.enum(['NEW', 'REVIEW', 'APPROVED', 'REJECTED', 'APPLIED']);

/** The recommendation evidence object of PRD section 7.1 (ADR-016). */
const recommendationView = z.strictObject({
  id: z.uuid(),
  ruleCode,
  ruleVersion: z.number().int().min(1),
  connectionId: z.uuid(),
  sourceSnapshotId: z.uuid(),
  activityAsOf: z.iso.date().nullable(),
  targetType: z.enum(['USER', 'SKU', 'SUBSCRIPTION', 'CONNECTION']),
  user: z
    .strictObject({
      objectId: microsoftId,
      displayName: z.string().nullable(),
      userPrincipalName: z.string(),
    })
    .nullable(),
  sku: z.strictObject({ skuId: microsoftId, skuPartNumber: z.string().nullable() }).nullable(),
  // Microsoft's subscription ID, for a SUBSCRIPTION target (OPT-006).
  subscriptionId: microsoftId.nullable(),
  seats: z.number().int().min(0),
  confidence: level,
  risk: level,
  status: recommendationStatus,
  // Guards review actions: send it back with each change (409 VERSION_CONFLICT if stale).
  version: z.number().int().min(1),
  statusNote: z.string().nullable(),
  statusChangedAt: timestamp.nullable(),
  // ADR-020. Null potential: nothing involved has a price. Null realizable: terms unknown or NONE.
  potentialMonthly: money.nullable(),
  realizableMonthly: money.nullable(),
  currency,
  // NOW, AT_RENEWAL (from realizationDate), NONE (frees no license) or UNKNOWN. Null: no estimate.
  // UNCONFIRMED: OPT-009's possible saving, never realizable until someone confirms it (D20).
  billingRealization: z.enum(['NOW', 'AT_RENEWAL', 'NONE', 'UNKNOWN', 'UNCONFIRMED']).nullable(),
  realizationDate: z.iso.date().nullable(),
  unpricedLicenses: z.number().int().min(0),
  evidence: z.array(z.strictObject({ label: z.string(), value: z.string() })),
  blockingReasons: z.array(z.enum(BLOCKING_REASON_CODES)),
  createdAt: timestamp,
});

const connectionId = { connectionId: z.uuid() };

/** OPT-009's window in days (ADR-022, D18): 180 is the longest period the usage report covers. */
const mailOnlyDays = z.number().int().min(14).max(180);

const optimizationPolicy = z.strictObject({
  inactiveDays: z.union([z.literal(30), z.literal(60), z.literal(90)]),
  // OPT-009's window as the next assessment will use it.
  mailOnlyDays,
  // The organization's own window, or null when it uses the platform default.
  mailOnlyDaysOverride: mailOnlyDays.nullable(),
  platformMailOnlyDays: mailOnlyDays,
  // Null until the organization changes a default.
  version: z.number().int().min(1).nullable(),
});

const platformOptimizationSettings = z.strictObject({
  mailOnlyDays,
  version: z.number().int().min(1),
  updatedAt: timestamp,
});

const renewalDecision = z.enum(['RENEW', 'REDUCE', 'CANCEL']);

/** What the organization plans to do at renewal (decision D14). A record for people only. */
const renewalDecisionView = z.strictObject({
  decision: renewalDecision,
  targetLicenses: z.number().int().min(0).nullable(),
  note: z.string().nullable(),
  version: z.number().int().min(1),
  updatedAt: timestamp,
});

/** One billed subscription in the renewals pipeline (ADR-021). Missing dates are shown as missing. */
const renewalView = z.strictObject({
  connectionId: z.uuid(),
  subscriptionId: microsoftId,
  commerceSubscriptionId: z.string().nullable(),
  skuId: microsoftId,
  skuPartNumber: z.string(),
  status: z.string(),
  totalLicenses: z.number().int().min(0),
  // Licenses assigned for this product, across all its subscriptions. Null when unknown.
  assignedLicenses: z.number().int().min(0).nullable(),
  commitment: commitment.nullable(),
  // The entered term end, else Microsoft's next lifecycle date.
  renewsOn: z.iso.date().nullable(),
  // The renewal date minus the notice days entered (none entered: the renewal date).
  decideBy: z.iso.date().nullable(),
  daysToDecide: z.number().int().nullable(),
  // NOTICE_PASSED, DECIDE_SOON (30 days), UPCOMING (90 days), LATER, or NO_DATE.
  stage: z.enum(['NOTICE_PASSED', 'DECIDE_SOON', 'UPCOMING', 'LATER', 'NO_DATE']),
  unitPriceMonthly: money.nullable(),
  monthlyCost: money.nullable(),
  decision: renewalDecisionView.nullable(),
});

/** One review step (ADR-020). Records a decision in Unyzo: nothing changes Microsoft 365. */
function reviewRoute(
  id: string,
  action: string,
  summary: string,
  permission: 'license.action.propose' | 'license.action.approve',
) {
  return defineRoute({
    id,
    method: 'POST',
    path: `/v1/recommendations/{recommendationId}/${action}`,
    summary: `${summary}. Changes nothing in Microsoft 365. Audited`,
    tag: 'Optimization',
    access: { kind: 'permission', permission },
    status: 200,
    params: { recommendationId: z.uuid() },
    body: z.strictObject({
      // The version last read, so two reviewers can't overwrite each other.
      version: z.number().int().min(1),
      note: z.string().trim().max(1000).optional(),
    }),
    bodyRequired: true,
    response: recommendationView,
    errors: [
      { status: 400, description: 'NOTE_REQUIRED: rejecting needs a reason' },
      { status: 404, description: 'No such recommendation in this organization' },
      {
        status: 409,
        description:
          'VERSION_CONFLICT: someone else changed it first; INVALID_TRANSITION: not from its status',
      },
    ],
  });
}

/** The users list's filters, shared by its CSV export. */
const userFilters = {
  // Only users holding this license, directly or from a group.
  skuId: microsoftId.optional(),
  // Part of a name or user principal name, ignoring case.
  q: z.string().trim().min(2).max(100).optional(),
  account: z.enum(['enabled', 'disabled']).optional(),
  licensed: z.enum(['yes', 'no']).optional(),
  // Users holding at least one license from this source (with skuId: that license).
  source: z.enum(['DIRECT', 'GROUP']).optional(),
};

const exportErrors = [
  { status: 400, description: 'VALIDATION_FAILED: a bad filter' },
  { status: 404, description: 'No such connection in this organization' },
  { status: 409, description: 'NO_DATA: no complete sync to export yet, or its data was deleted' },
] as const;

export const routes = {
  health: defineRoute({
    id: 'getHealth',
    method: 'GET',
    path: '/v1/health',
    summary: 'Report whether the API can reach its database',
    tag: 'System',
    access: { kind: 'public' },
    status: 200,
    response: z.strictObject({ status: z.enum(['ok', 'degraded']) }),
    errors: [{ status: 503, description: 'The database cannot be reached' }],
  }),

  authOptions: defineRoute({
    id: 'getAuthOptions',
    method: 'GET',
    path: '/v1/auth/options',
    summary: 'Tell the sign-in page which sign-in method to offer',
    tag: 'Authentication',
    access: { kind: 'public' },
    status: 200,
    response: z.strictObject({ provider: z.enum(['dev', 'entra']) }),
  }),

  signOut: defineRoute({
    id: 'signOut',
    method: 'POST',
    path: '/v1/auth/sign-out',
    summary: 'End the current session',
    tag: 'Authentication',
    access: { kind: 'authenticated' },
    status: 200,
    response: z.strictObject({ logoutUrl: z.url().nullable() }),
  }),

  entraStart: defineRoute({
    id: 'startEntraSignIn',
    method: 'POST',
    path: '/v1/auth/entra/start',
    summary: 'Begin Microsoft Entra sign-in',
    tag: 'Authentication',
    access: { kind: 'public' },
    status: 200,
    response: z.strictObject({ authorizeUrl: z.url(), flowSecret: z.string() }),
  }),

  entraCallback: defineRoute({
    id: 'completeEntraSignIn',
    method: 'POST',
    path: '/v1/auth/entra/callback',
    summary: 'Complete Microsoft Entra sign-in and create a session',
    tag: 'Authentication',
    access: { kind: 'public' },
    status: 200,
    body: z.strictObject({
      code: z.string().min(1).max(8192),
      state: z.string().min(1).max(200),
      flowSecret: z.string().min(1).max(200),
    }),
    bodyRequired: true,
    response: z.strictObject({ sessionToken: z.string(), expiresAt: timestamp }),
    errors: [
      { status: 403, description: 'MFA_REQUIRED or IDENTITY_NOT_PROVISIONED' },
      { status: 502, description: 'Microsoft sign-in is unavailable' },
    ],
  }),

  devUsers: defineRoute({
    id: 'listDevUsers',
    method: 'GET',
    path: '/v1/dev-auth/users',
    summary: 'List synthetic local sign-in users',
    tag: 'Development only',
    access: { kind: 'public' },
    status: 200,
    devOnly: true,
    response: z.strictObject({
      data: z.array(z.strictObject({ subject: z.string(), label: z.string() })),
    }),
  }),

  devToken: defineRoute({
    id: 'issueDevToken',
    method: 'POST',
    path: '/v1/dev-auth/token',
    summary: 'Sign in as a synthetic local user',
    tag: 'Development only',
    access: { kind: 'public' },
    status: 200,
    devOnly: true,
    body: z.strictObject({ subject: z.enum(DEV_USERS.map((user) => user.subject)) }),
    bodyRequired: true,
    response: z.strictObject({ token: z.string() }),
  }),

  me: defineRoute({
    id: 'getMe',
    method: 'GET',
    path: '/v1/me',
    summary: 'The signed-in user, their organizations and platform permissions',
    tag: 'Users',
    access: { kind: 'authenticated' },
    status: 200,
    response: z.strictObject({
      user: z.strictObject({ id: z.uuid(), email: z.string(), displayName: z.string() }),
      memberships: z.array(
        z.strictObject({
          organizationId: z.uuid(),
          organizationName: z.string(),
          organizationType: organizationType,
        }),
      ),
      // Customers this person can act for through a partner's live grant (ADR-024).
      grants: z.array(
        z.strictObject({
          organizationId: z.uuid(),
          organizationName: z.string(),
          partnerOrganizationId: z.uuid(),
          partnerOrganizationName: z.string(),
          validUntil: timestamp,
        }),
      ),
      platformPermissions: z.array(permission),
    }),
  }),

  createOrganization: defineRoute({
    id: 'createOrganization',
    method: 'POST',
    path: '/v1/organizations',
    summary: 'Create an organization, with the caller as its first owner',
    tag: 'Organizations',
    access: { kind: 'authenticated' },
    status: 201,
    // Strict, so a forged organization ID fails validation (PRD AT-002).
    body: z.strictObject({
      name: z.string().trim().min(1).max(200),
      type: organizationType,
      countryCode: z.string().regex(/^[A-Z]{2}$/),
      currency: z.string().regex(/^[A-Z]{3}$/),
    }),
    bodyRequired: true,
    response: organization,
    errors: [{ status: 403, description: 'FEATURE_DISABLED: enrollment is closed' }],
  }),

  currentOrganization: defineRoute({
    id: 'getCurrentOrganization',
    method: 'GET',
    path: '/v1/organizations/current',
    summary: 'The selected organization, with the caller’s permissions and enabled features',
    tag: 'Organizations',
    access: { kind: 'permission', permission: 'org.read' },
    status: 200,
    response: organization.extend({
      permissions: z.array(permission),
      features: z.array(flagKey),
    }),
  }),

  listMembers: defineRoute({
    id: 'listMembers',
    method: 'GET',
    path: '/v1/organizations/current/members',
    summary: 'Members of the selected organization, with their roles',
    tag: 'Organizations',
    access: { kind: 'permission', permission: 'org.read' },
    status: 200,
    response: z.strictObject({
      data: z.array(
        z.strictObject({
          id: z.uuid(),
          userId: z.uuid(),
          displayName: z.string(),
          email: z.string(),
          status: z.enum(['ACTIVE', 'SUSPENDED', 'REMOVED']),
          roles: z.array(z.string()),
        }),
      ),
    }),
  }),

  suspendMember: defineRoute({
    id: 'suspendMember',
    method: 'POST',
    path: '/v1/organizations/current/members/{membershipId}/suspend',
    summary: 'Suspend a member. Repeating it changes nothing.',
    tag: 'Organizations',
    access: { kind: 'permission', permission: 'org.members.manage' },
    status: 200,
    params: { membershipId: z.uuid() },
    body: z.strictObject({}).optional(),
    response: z.strictObject({ id: z.uuid(), status: z.literal('SUSPENDED') }),
    errors: [
      { status: 404, description: 'No such member in this organization' },
      { status: 409, description: 'CANNOT_SUSPEND_SELF' },
    ],
  }),

  listAuditEvents: defineRoute({
    id: 'listAuditEvents',
    method: 'GET',
    path: '/v1/audit-events',
    summary: 'The selected organization’s audit log, newest first',
    tag: 'Audit',
    access: { kind: 'permission', permission: 'audit.read' },
    status: 200,
    query: z.strictObject({
      limit: z.coerce.number().int().min(1).max(100).default(50),
      cursor: z.string().max(200).optional(),
    }),
    response: z.strictObject({
      data: z.array(
        z.strictObject({
          id: z.uuid(),
          actorUserId: z.uuid().nullable(),
          action: z.string(),
          outcome: z.enum(['ALLOWED', 'DENIED']),
          targetType: z.string().nullable(),
          targetId: z.string().nullable(),
          correlationId: z.string(),
          metadata: z.record(z.string(), z.unknown()),
          occurredAt: timestamp,
        }),
      ),
      nextCursor: z.string().nullable(),
    }),
  }),

  listFeatureFlags: defineRoute({
    id: 'listFeatureFlags',
    method: 'GET',
    path: '/v1/platform/feature-flags',
    summary: 'All feature flags and their overrides',
    tag: 'Platform',
    access: { kind: 'platform', permission: 'platform.feature.manage' },
    status: 200,
    response: z.strictObject({
      data: z.array(
        z.strictObject({
          key: z.string(),
          enabled: z.boolean(),
          description: z.string(),
          inUse: z.boolean(),
          overrides: z.array(flagOverride),
        }),
      ),
    }),
  }),

  setFeatureFlagDefault: defineRoute({
    id: 'setFeatureFlagDefault',
    method: 'PUT',
    path: '/v1/platform/feature-flags/{key}',
    summary: 'Set a flag’s default. Repeating it changes nothing.',
    tag: 'Platform',
    access: { kind: 'platform', permission: 'platform.feature.manage' },
    status: 200,
    params: { key: flagKey },
    body: z.strictObject({ enabled: z.boolean() }),
    bodyRequired: true,
    response: z.strictObject({ key: flagKey, enabled: z.boolean() }),
  }),

  setFeatureFlagOverride: defineRoute({
    id: 'setFeatureFlagOverride',
    method: 'PUT',
    path: '/v1/platform/feature-flags/{key}/overrides',
    summary: 'Create or update an override for an organization, country or organization type',
    tag: 'Platform',
    access: { kind: 'platform', permission: 'platform.feature.manage' },
    status: 200,
    params: { key: flagKey },
    body: z.discriminatedUnion('targetType', [
      z.strictObject({
        targetType: z.literal('ORGANIZATION'),
        targetValue: z.uuid().toLowerCase(),
        enabled: z.boolean(),
      }),
      z.strictObject({
        targetType: z.literal('COUNTRY'),
        targetValue: z.string().regex(/^[A-Z]{2}$/),
        enabled: z.boolean(),
      }),
      z.strictObject({
        targetType: z.literal('ORGANIZATION_TYPE'),
        targetValue: organizationType,
        enabled: z.boolean(),
      }),
    ]),
    bodyRequired: true,
    response: flagOverride,
  }),

  removeFeatureFlagOverride: defineRoute({
    id: 'removeFeatureFlagOverride',
    method: 'DELETE',
    path: '/v1/platform/feature-flags/{key}/overrides/{id}',
    summary: 'Remove an override',
    tag: 'Platform',
    access: { kind: 'platform', permission: 'platform.feature.manage' },
    status: 204,
    params: { key: flagKey, id: z.uuid() },
    response: null,
    errors: [{ status: 404, description: 'No such override for this flag' }],
  }),

  listConnections: defineRoute({
    id: 'listConnections',
    method: 'GET',
    path: '/v1/connections',
    summary: 'Microsoft 365 connections of the selected organization',
    tag: 'Connections',
    access: { kind: 'permission', permission: 'connection.read' },
    status: 200,
    response: z.strictObject({
      data: z.array(
        connection.extend({
          // From the current snapshot: whether usage reports could be read (ADR-014).
          activityStatus: activityState.unwrap().shape.status.nullable(),
          subscriptionsStatus: z
            .enum(['AVAILABLE', 'PERMISSION_MISSING', 'UNAVAILABLE'])
            .nullable(),
        }),
      ),
    }),
  }),

  startMicrosoftConsent: defineRoute({
    id: 'startMicrosoftConsent',
    method: 'POST',
    path: '/v1/connections/microsoft/consent-session',
    summary: 'Begin read-only admin consent for the signed-in user’s Microsoft 365 tenant',
    tag: 'Connections',
    access: { kind: 'permission', permission: 'connection.authorize' },
    status: 200,
    response: z.strictObject({ consentUrl: z.url(), flowSecret: z.string() }),
    errors: [
      { status: 403, description: 'FEATURE_DISABLED or MICROSOFT_ACCOUNT_REQUIRED' },
      { status: 503, description: 'MICROSOFT_NOT_CONFIGURED' },
    ],
  }),

  completeMicrosoftConsent: defineRoute({
    id: 'completeMicrosoftConsent',
    method: 'POST',
    path: '/v1/connections/microsoft/callback',
    summary: 'Verify the consented tenant and create or reactivate its connection',
    tag: 'Connections',
    access: { kind: 'permission', permission: 'connection.authorize' },
    status: 200,
    body: z.strictObject({
      tenantId: z.string().min(1).max(64),
      state: z.string().min(1).max(200),
      flowSecret: z.string().min(1).max(200),
    }),
    bodyRequired: true,
    response: connection,
    errors: [
      {
        status: 403,
        description: 'TENANT_MISMATCH, MICROSOFT_ACCOUNT_REQUIRED or FEATURE_DISABLED',
      },
      { status: 409, description: 'TENANT_ALREADY_CONNECTED to another organization' },
      { status: 502, description: 'MICROSOFT_UNAVAILABLE' },
      { status: 503, description: 'MICROSOFT_NOT_CONFIGURED' },
    ],
  }),

  disconnectConnection: defineRoute({
    id: 'disconnectConnection',
    method: 'POST',
    path: '/v1/connections/{connectionId}/disconnect',
    summary:
      'Stop syncing a connection. Its data stays visible, marked as disconnected, and is deleted after 30 days',
    tag: 'Connections',
    access: { kind: 'permission', permission: 'connection.authorize' },
    status: 200,
    params: { connectionId: z.uuid() },
    body: z.strictObject({}).optional(),
    response: connection,
    errors: [{ status: 404, description: 'No such connection in this organization' }],
  }),

  requestSync: defineRoute({
    id: 'requestSync',
    method: 'POST',
    path: '/v1/connections/{connectionId}/sync-runs',
    summary: 'Queue an inventory sync, or return the one already queued or running',
    tag: 'Connections',
    access: { kind: 'permission', permission: 'connection.authorize' },
    status: 200,
    params: connectionId,
    body: z.strictObject({}).optional(),
    response: syncRun,
    errors: [
      { status: 404, description: 'No such connection in this organization' },
      { status: 409, description: 'CONNECTION_INACTIVE: revoked or disconnected' },
    ],
  }),

  connectionStatus: defineRoute({
    id: 'getConnectionStatus',
    method: 'GET',
    path: '/v1/connections/{connectionId}/status',
    summary: 'Connection health, the sync in progress, and the last finished sync',
    tag: 'Connections',
    access: { kind: 'permission', permission: 'connection.read' },
    status: 200,
    params: connectionId,
    response: z.strictObject({
      connection,
      activeRun: syncRun.nullable(),
      lastFinishedRun: syncRun.nullable(),
    }),
    errors: [{ status: 404, description: 'No such connection in this organization' }],
  }),

  listLicenses: defineRoute({
    id: 'listLicenses',
    method: 'GET',
    path: '/v1/connections/{connectionId}/licenses',
    summary: 'Licenses from the last complete sync, with its timestamp',
    tag: 'Licenses',
    access: { kind: 'permission', permission: 'license.read' },
    status: 200,
    params: connectionId,
    response: z.strictObject({
      connectionId: z.uuid(),
      connectionStatus: connection.shape.status,
      syncedAt: timestamp.nullable(),
      lastSyncError: z.string().nullable(),
      data: z.array(license),
    }),
    errors: [{ status: 404, description: 'No such connection in this organization' }],
  }),

  listUsers: defineRoute({
    id: 'listUsers',
    method: 'GET',
    path: '/v1/connections/{connectionId}/users',
    summary: 'Users and their licenses from the last complete sync, sorted by name',
    tag: 'Licenses',
    access: { kind: 'permission', permission: 'license.read' },
    status: 200,
    params: connectionId,
    query: z.strictObject({
      limit: z.coerce.number().int().min(1).max(200).default(50),
      // The last user's object ID from the previous page, so no names appear in URLs.
      cursor: z.string().max(64).optional(),
      ...userFilters,
    }),
    response: z.strictObject({
      connectionId: z.uuid(),
      connectionStatus: connection.shape.status,
      syncedAt: timestamp.nullable(),
      lastSyncError: z.string().nullable(),
      activity: activityState,
      data: z.array(providerUser),
      nextCursor: z.string().nullable(),
    }),
    errors: [
      { status: 400, description: 'VALIDATION_FAILED: a bad query or pagination cursor' },
      { status: 404, description: 'No such connection in this organization' },
    ],
  }),

  exportLicenses: defineRoute({
    id: 'exportLicenses',
    method: 'GET',
    path: '/v1/connections/{connectionId}/exports/licenses',
    summary: 'The last complete sync’s licenses as a CSV file. Audited',
    tag: 'Licenses',
    access: { kind: 'permission', permission: 'license.read' },
    status: 200,
    params: connectionId,
    response: null,
    produces: 'text/csv',
    errors: exportErrors,
  }),

  exportUsers: defineRoute({
    id: 'exportUsers',
    method: 'GET',
    path: '/v1/connections/{connectionId}/exports/users',
    summary:
      'The last complete sync’s users as a CSV file, one row per license held, with the users list’s filters. Audited',
    tag: 'Licenses',
    access: { kind: 'permission', permission: 'license.read' },
    status: 200,
    params: connectionId,
    query: z.strictObject(userFilters),
    response: null,
    produces: 'text/csv',
    errors: exportErrors,
  }),

  listSubscriptions: defineRoute({
    id: 'listSubscriptions',
    method: 'GET',
    path: '/v1/connections/{connectionId}/subscriptions',
    summary:
      'Subscriptions from the last complete sync, with their terms and today’s price (ADR-015)',
    tag: 'Commercial',
    access: { kind: 'permission', permission: 'contract.read' },
    status: 200,
    params: connectionId,
    response: z.strictObject({
      connectionId: z.uuid(),
      connectionStatus: connection.shape.status,
      syncedAt: timestamp.nullable(),
      // Whether Microsoft's subscriptions could be read, and if not, why not.
      subscriptions: z
        .strictObject({
          status: z.enum(['AVAILABLE', 'PERMISSION_MISSING', 'UNAVAILABLE']),
          count: z.number().int().min(0).nullable(),
        })
        .nullable(),
      currency,
      data: z.array(commercialSubscription),
    }),
    errors: [{ status: 404, description: 'No such connection in this organization' }],
  }),

  setSubscriptionTerms: defineRoute({
    id: 'setSubscriptionTerms',
    method: 'PUT',
    path: '/v1/connections/{connectionId}/subscriptions/{subscriptionId}/terms',
    summary: 'Record a subscription’s contract terms. Audited',
    tag: 'Commercial',
    access: { kind: 'permission', permission: 'renewal.manage' },
    status: 200,
    params: { connectionId: z.uuid(), subscriptionId: microsoftId },
    body: z.strictObject({
      commitment,
      billingFrequency: commitment,
      termEnd: z.iso.date().nullable(),
      noticeDays: z.number().int().min(0).max(365),
      // The version last read, or null when entering terms for the first time.
      version: z.number().int().min(1).nullable(),
    }),
    bodyRequired: true,
    response: subscriptionTermsView,
    errors: [
      { status: 404, description: 'No such subscription in the last complete sync' },
      { status: 409, description: 'VERSION_CONFLICT: someone else changed these terms first' },
    ],
  }),

  listPriceBook: defineRoute({
    id: 'listPriceBook',
    method: 'GET',
    path: '/v1/price-book',
    summary: 'The organization’s prices per product, newest first',
    tag: 'Commercial',
    access: { kind: 'permission', permission: 'contract.read' },
    status: 200,
    response: z.strictObject({ currency, data: z.array(priceBookEntry) }),
  }),

  addPriceBookEntry: defineRoute({
    id: 'addPriceBookEntry',
    method: 'POST',
    path: '/v1/price-book',
    summary:
      'Add a monthly price per license, in the organization’s currency, from a date. Audited',
    tag: 'Commercial',
    access: { kind: 'permission', permission: 'renewal.manage' },
    status: 201,
    body: z.strictObject({
      skuId: microsoftId,
      unitPriceMonthly: moneyInput,
      effectiveFrom: z.iso.date(),
    }),
    bodyRequired: true,
    response: priceBookEntry,
    errors: [
      { status: 409, description: 'PRICE_EXISTS: this product already has a price from that date' },
    ],
  }),

  removePriceBookEntry: defineRoute({
    id: 'removePriceBookEntry',
    method: 'DELETE',
    path: '/v1/price-book/{entryId}',
    summary: 'Remove a price entered by mistake. Audited',
    tag: 'Commercial',
    access: { kind: 'permission', permission: 'renewal.manage' },
    status: 204,
    params: { entryId: z.uuid() },
    response: null,
    errors: [{ status: 404, description: 'No such price in this organization' }],
  }),

  startOptimizationRun: defineRoute({
    id: 'startOptimizationRun',
    method: 'POST',
    path: '/v1/optimization-runs',
    summary:
      'Run every optimization rule over a connection’s last complete sync. Changes nothing in Microsoft 365. Audited',
    tag: 'Optimization',
    access: { kind: 'permission', permission: 'optimization.run' },
    status: 201,
    body: z.strictObject({ connectionId: z.uuid() }),
    bodyRequired: true,
    response: optimizationRunView,
    errors: [
      { status: 404, description: 'No such connection in this organization' },
      { status: 409, description: 'NO_DATA: no complete sync to assess' },
    ],
  }),

  listOptimizationRuns: defineRoute({
    id: 'listOptimizationRuns',
    method: 'GET',
    path: '/v1/optimization-runs',
    summary: 'A connection’s recent assessments, newest first',
    tag: 'Optimization',
    access: { kind: 'permission', permission: 'optimization.read' },
    status: 200,
    query: z.strictObject({ connectionId: z.uuid() }),
    response: z.strictObject({ data: z.array(optimizationRunView) }),
  }),

  getOptimizationRun: defineRoute({
    id: 'getOptimizationRun',
    method: 'GET',
    path: '/v1/optimization-runs/{runId}',
    summary: 'One assessment, with its counts by rule',
    tag: 'Optimization',
    access: { kind: 'permission', permission: 'optimization.read' },
    status: 200,
    params: { runId: z.uuid() },
    response: optimizationRunView,
    errors: [{ status: 404, description: 'No such assessment in this organization' }],
  }),

  listRecommendations: defineRoute({
    id: 'listRecommendations',
    method: 'GET',
    path: '/v1/optimization-runs/{runId}/recommendations',
    summary: 'An assessment’s recommendations, by rule then name, with their evidence',
    tag: 'Optimization',
    access: { kind: 'permission', permission: 'optimization.read' },
    status: 200,
    params: { runId: z.uuid() },
    query: z.strictObject({
      ruleCode: ruleCode.optional(),
      limit: z.coerce.number().int().min(1).max(200).default(50),
      // The last recommendation's ID from the previous page.
      cursor: z.uuid().optional(),
    }),
    response: z.strictObject({
      data: z.array(recommendationView),
      nextCursor: z.uuid().nullable(),
    }),
    errors: [
      { status: 400, description: 'VALIDATION_FAILED: a bad query or cursor' },
      { status: 404, description: 'No such assessment in this organization' },
    ],
  }),

  reviewRecommendation: reviewRoute(
    'reviewRecommendation',
    'review',
    'Start reviewing a new recommendation',
    'license.action.propose',
  ),
  approveRecommendation: reviewRoute(
    'approveRecommendation',
    'approve',
    'Approve a recommendation for action',
    'license.action.approve',
  ),
  rejectRecommendation: reviewRoute(
    'rejectRecommendation',
    'reject',
    'Reject a recommendation, with a reason',
    'license.action.approve',
  ),
  reopenRecommendation: reviewRoute(
    'reopenRecommendation',
    'reopen',
    'Send an approved or rejected recommendation back to review',
    'license.action.propose',
  ),
  markRecommendationApplied: reviewRoute(
    'markRecommendationApplied',
    'mark-applied',
    'Record that an approved recommendation was carried out in Microsoft 365',
    'license.action.propose',
  ),

  getOptimizationPolicy: defineRoute({
    id: 'getOptimizationPolicy',
    method: 'GET',
    path: '/v1/optimization-policy',
    summary: 'How many days without activity counts as inactive, and OPT-009’s window',
    tag: 'Optimization',
    access: { kind: 'permission', permission: 'optimization.read' },
    status: 200,
    response: optimizationPolicy,
  }),

  setOptimizationPolicy: defineRoute({
    id: 'setOptimizationPolicy',
    method: 'PUT',
    path: '/v1/optimization-policy',
    summary:
      'Change the inactivity threshold and the organization’s own OPT-009 window. Applies to the next assessment. Audited',
    tag: 'Optimization',
    access: { kind: 'permission', permission: 'optimization.run' },
    status: 200,
    body: z.strictObject({
      inactiveDays: z.union([z.literal(30), z.literal(60), z.literal(90)]),
      // The organization's own OPT-009 window (D18), or null for the platform default. Left out:
      // unchanged.
      mailOnlyDaysOverride: mailOnlyDays.nullable().optional(),
      version: z.number().int().min(1).nullable(),
    }),
    bodyRequired: true,
    response: optimizationPolicy,
    errors: [{ status: 409, description: 'VERSION_CONFLICT: someone else changed it first' }],
  }),

  getPlatformOptimizationSettings: defineRoute({
    id: 'getPlatformOptimizationSettings',
    method: 'GET',
    path: '/v1/platform/optimization-settings',
    summary: 'The platform default for OPT-009’s window, which organizations may override',
    tag: 'Platform',
    access: { kind: 'platform', permission: 'platform.feature.manage' },
    status: 200,
    response: platformOptimizationSettings,
  }),

  setPlatformOptimizationSettings: defineRoute({
    id: 'setPlatformOptimizationSettings',
    method: 'PUT',
    path: '/v1/platform/optimization-settings',
    summary:
      'Change the platform default for OPT-009’s window. Applies to the next assessment of every organization without its own. Audited',
    tag: 'Platform',
    access: { kind: 'platform', permission: 'platform.feature.manage' },
    status: 200,
    body: z.strictObject({
      mailOnlyDays,
      // The version last read, so two operators can't overwrite each other.
      version: z.number().int().min(1),
    }),
    bodyRequired: true,
    response: platformOptimizationSettings,
    errors: [{ status: 409, description: 'VERSION_CONFLICT: someone else changed it first' }],
  }),

  signOffOptimizationRun: defineRoute({
    id: 'signOffOptimizationRun',
    method: 'POST',
    path: '/v1/optimization-runs/{runId}/sign-off',
    summary:
      'Sign an assessment off once every recommendation is decided. Locks its decisions (D16). Audited',
    tag: 'Optimization',
    access: { kind: 'permission', permission: 'license.action.approve' },
    status: 200,
    params: { runId: z.uuid() },
    response: optimizationRunView,
    errors: [
      { status: 404, description: 'No such assessment in this organization' },
      {
        status: 409,
        description:
          'NOT_READY: some recommendations are still New or In review; SIGNED_OFF: already signed off',
      },
    ],
  }),

  exportRecommendations: defineRoute({
    id: 'exportRecommendations',
    method: 'GET',
    path: '/v1/optimization-runs/{runId}/exports/recommendations',
    summary:
      'An assessment’s recommendations as a CSV file, with their evidence and status. Audited',
    tag: 'Optimization',
    access: { kind: 'permission', permission: 'optimization.read' },
    status: 200,
    params: { runId: z.uuid() },
    response: null,
    produces: 'text/csv',
    errors: [{ status: 404, description: 'No such assessment in this organization' }],
  }),

  listRenewals: defineRoute({
    id: 'listRenewals',
    method: 'GET',
    path: '/v1/renewals',
    summary:
      'Every billed subscription across the organization’s connections, soonest notice deadline first (ADR-021)',
    tag: 'Commercial',
    access: { kind: 'permission', permission: 'contract.read' },
    status: 200,
    response: z.strictObject({
      currency,
      today: z.iso.date(),
      data: z.array(renewalView),
    }),
  }),

  setRenewalDecision: defineRoute({
    id: 'setRenewalDecision',
    method: 'PUT',
    path: '/v1/connections/{connectionId}/subscriptions/{subscriptionId}/renewal-decision',
    summary:
      'Record what the organization plans to do at renewal. Changes nothing in Microsoft 365. Audited',
    tag: 'Commercial',
    access: { kind: 'permission', permission: 'renewal.manage' },
    status: 200,
    params: { connectionId: z.uuid(), subscriptionId: microsoftId },
    body: z
      .strictObject({
        decision: renewalDecision,
        // REDUCE only: how many licenses to keep.
        targetLicenses: z.number().int().min(0).max(1_000_000).nullable(),
        note: z.string().trim().max(1000).optional(),
        // The version last read, or null when deciding for the first time.
        version: z.number().int().min(1).nullable(),
      })
      .refine((body) => (body.decision === 'REDUCE') === (body.targetLicenses !== null), {
        message: 'Give how many licenses to keep when reducing, and only then',
        path: ['targetLicenses'],
      }),
    bodyRequired: true,
    response: renewalDecisionView,
    errors: [
      { status: 400, description: 'VALIDATION_FAILED: a reduction without a number of licenses' },
      { status: 404, description: 'No such subscription in the last complete sync' },
      { status: 409, description: 'VERSION_CONFLICT: someone else changed the decision first' },
    ],
  }),

  inventorySummary: defineRoute({
    id: 'getInventorySummary',
    method: 'GET',
    path: '/v1/connections/{connectionId}/summary',
    summary: 'License and user totals from the last complete sync, for the dashboard',
    tag: 'Licenses',
    access: { kind: 'permission', permission: 'license.read' },
    status: 200,
    params: connectionId,
    response: z.strictObject({
      connectionId: z.uuid(),
      connectionStatus: connection.shape.status,
      syncedAt: timestamp.nullable(),
      lastSyncError: z.string().nullable(),
      // Null until a sync completes, and again once an inactive connection's data is deleted.
      licenses: z
        .strictObject({
          products: z.number().int().min(0),
          purchased: z.number().int().min(0),
          assigned: z.number().int().min(0),
          // Unassigned licenses, not counting products that are over-assigned.
          available: z.number().int().min(0),
          overAssignedProducts: z.number().int().min(0),
        })
        .nullable(),
      users: z
        .strictObject({
          total: z.number().int().min(0),
          disabled: z.number().int().min(0),
          licensed: z.number().int().min(0),
          disabledWithLicenses: z.number().int().min(0),
          withInheritedLicenses: z.number().int().min(0),
          withLicenseErrors: z.number().int().min(0),
        })
        .nullable(),
    }),
    errors: [{ status: 404, description: 'No such connection in this organization' }],
  }),

  ...partnerRoutes,
  ...portfolioRoutes,
  ...licenseChangeRoutes,
  ...reconciliationRoutes,
  ...offboardingRoutes,
} as const;

export type Routes = typeof routes;
