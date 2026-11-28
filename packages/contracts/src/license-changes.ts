import { z } from 'zod';
import { defineRoute } from './contract.js';

/**
 * License change requests (ADR-026, Phase 3 slice 4). Write access is consented separately (D22); a
 * request is dry-run against Microsoft and approved by someone other than the requester (D23). Nothing
 * here writes to Microsoft 365 except a run (slice 5, ADR-027), which a person starts.
 */

const timestamp = z.iso.datetime({ offset: true });
const tag = 'License changes';

/** D38: up to 50 users per request, one change each. */
export const MAX_CHANGE_LINES = 50;
/** D37: an approval lasts 14 days. */
export const APPROVAL_DAYS = 14;
/** Approving needs a dry run this recent, so the approver sees current evidence. */
export const DRY_RUN_FRESH_HOURS = 24;

export const LICENSE_CHANGE_STATUSES = [
  'AWAITING_APPROVAL',
  'REFUSED',
  'APPROVED',
  'EXPIRED',
  'REJECTED',
  'CANCELLED',
  // Slice 5 (ADR-027): running in Microsoft, and how it finished.
  'RUNNING',
  'COMPLETED',
  'PARTLY_DONE',
  'FAILED',
] as const;

/** Each user's progress in a run (ADR-027). */
export const LINE_RUN_STATUSES = [
  'NOT_RUN',
  'SKIPPED',
  'QUEUED',
  'RUNNING',
  'DONE',
  'FAILED',
] as const;

/**
 * Why a dry run warned about or refused a line. Refusing: USER_NOT_FOUND, NOT_HELD, GROUP_ONLY,
 * ALREADY_HELD, NO_FREE_SEAT, NO_USAGE_LOCATION, WRITE_ACCESS_NOT_ALLOWED, WRITE_ACCESS_NOT_SET_UP,
 * COULD_NOT_CHECK. Warning: ALSO_FROM_GROUP, ACCOUNT_DISABLED, CHANGED_SINCE_SYNC.
 */
export const CHECK_REASONS = [
  'USER_NOT_FOUND',
  'NOT_HELD',
  'GROUP_ONLY',
  'ALREADY_HELD',
  'NO_FREE_SEAT',
  'NO_USAGE_LOCATION',
  'WRITE_ACCESS_NOT_ALLOWED',
  'WRITE_ACCESS_NOT_SET_UP',
  'COULD_NOT_CHECK',
  'ALSO_FROM_GROUP',
  'ACCOUNT_DISABLED',
  'CHANGED_SINCE_SYNC',
] as const;

const change = z.enum(['REMOVE', 'ASSIGN', 'SWAP']);
const skuRef = z.strictObject({ skuId: z.uuid(), partNumber: z.string().nullable() });
const person = z.strictObject({ id: z.uuid(), displayName: z.string() }).nullable();

const line = z.strictObject({
  id: z.uuid(),
  position: z.number().int().min(1).max(MAX_CHANGE_LINES),
  user: z.strictObject({
    objectId: z.uuid(),
    userPrincipalName: z.string(),
    displayName: z.string().nullable(),
  }),
  change,
  remove: z.array(skuRef),
  add: skuRef.nullable(),
  recommendation: z.strictObject({ id: z.uuid(), ruleCode: z.string() }).nullable(),
  checkResult: z.enum(['OK', 'WARNING', 'REFUSED']),
  checkReasons: z.array(z.enum(CHECK_REASONS)),
  runStatus: z.enum(LINE_RUN_STATUSES),
  // Why it failed: Unyzo's reason, or Microsoft's error code when it refused the write.
  runError: z.string().nullable(),
  finishedAt: timestamp.nullable(),
});

const counts = z.strictObject({
  ok: z.number().int().min(0),
  warning: z.number().int().min(0),
  refused: z.number().int().min(0),
});

const summary = z.strictObject({
  id: z.uuid(),
  connectionId: z.uuid(),
  source: z.enum(['RECOMMENDATIONS', 'MANUAL']),
  reason: z.string(),
  status: z.enum(LICENSE_CHANGE_STATUSES),
  // Null when the person is no longer visible to this organization.
  requestedBy: person,
  // The partner whose staff asked, through a grant (D35).
  viaPartner: z.strictObject({ id: z.uuid(), name: z.string() }).nullable(),
  createdAt: timestamp,
  dryRunAt: timestamp,
  // Whether the last dry run is recent enough to approve.
  dryRunFresh: z.boolean(),
  approvedBy: person,
  approvedAt: timestamp.nullable(),
  approvalExpiresAt: timestamp.nullable(),
  closedBy: person,
  closedAt: timestamp.nullable(),
  closeNote: z.string().nullable(),
  counts,
  runBy: person,
  runStartedAt: timestamp.nullable(),
  finishedAt: timestamp.nullable(),
  progress: z.strictObject({
    pending: z.number().int().min(0),
    done: z.number().int().min(0),
    failed: z.number().int().min(0),
  }),
});

const detail = summary.extend({ lines: z.array(line) });

const reason = z.string().trim().min(1).max(1000);
const manualLine = z.strictObject({
  userObjectId: z.uuid(),
  change,
  // REMOVE: one or more direct licenses. SWAP: exactly one. ASSIGN: none.
  removeSkuIds: z.array(z.uuid()).max(20).default([]),
  // ASSIGN and SWAP only.
  addSkuId: z.uuid().nullable().default(null),
});

const requestId = { requestId: z.uuid() };
const notFound = { status: 404, description: 'No such request in this organization' } as const;
const transition = {
  status: 409,
  description: 'INVALID_TRANSITION: not from the request’s current status',
} as const;

const step = (
  id: string,
  action: string,
  summaryText: string,
  permission: 'license.action.propose' | 'license.action.approve' | 'license.action.execute',
  errors: readonly { status: number; description: string }[] = [],
) =>
  defineRoute({
    id,
    method: 'POST',
    path: `/v1/license-changes/{requestId}/${action}`,
    summary: `${summaryText}. Audited`,
    tag,
    access: { kind: 'permission', permission },
    status: 200,
    params: requestId,
    response: detail,
    errors: [notFound, transition, ...errors],
  });

const writeAccess = z.strictObject({
  connectionId: z.uuid(),
  writeAccess: z.enum(['NONE', 'ALLOWED', 'REMOVED']),
  writeAllowedAt: timestamp.nullable(),
  writeCheckedAt: timestamp.nullable(),
});

export const licenseChangeRoutes = {
  startWriteConsent: defineRoute({
    id: 'startWriteConsent',
    method: 'POST',
    path: '/v1/connections/{connectionId}/write-access/consent-session',
    summary:
      'Begin admin consent for the separate actions app, which can assign and remove licenses (D22)',
    tag,
    access: { kind: 'permission', permission: 'connection.authorize' },
    status: 200,
    params: { connectionId: z.uuid() },
    response: z.strictObject({ consentUrl: z.url(), flowSecret: z.string() }),
    errors: [
      { status: 403, description: 'MICROSOFT_ACCOUNT_REQUIRED' },
      { status: 404, description: 'No such connection in this organization' },
      { status: 409, description: 'CONNECTION_INACTIVE' },
      { status: 503, description: 'WRITE_ACCESS_NOT_SET_UP' },
    ],
  }),

  completeWriteConsent: defineRoute({
    id: 'completeWriteConsent',
    method: 'POST',
    path: '/v1/connections/{connectionId}/write-access/callback',
    summary:
      'Check the actions app’s permission in the tenant, without changing anything, and record who allowed it. Audited',
    tag,
    access: { kind: 'permission', permission: 'connection.authorize' },
    status: 200,
    params: { connectionId: z.uuid() },
    body: z.strictObject({
      tenantId: z.string().min(1).max(64),
      state: z.string().min(1).max(200),
      flowSecret: z.string().min(1).max(200),
    }),
    bodyRequired: true,
    response: writeAccess,
    errors: [
      {
        status: 400,
        description: 'CONSENT_FLOW_INVALID, CONSENT_NOT_GRANTED or MISSING_PERMISSIONS',
      },
      { status: 403, description: 'TENANT_MISMATCH or MICROSOFT_ACCOUNT_REQUIRED' },
      { status: 404, description: 'No such connection in this organization' },
      { status: 409, description: 'CONNECTION_INACTIVE' },
      { status: 502, description: 'MICROSOFT_UNAVAILABLE' },
      { status: 503, description: 'WRITE_ACCESS_NOT_SET_UP' },
    ],
  }),

  listLicenseChanges: defineRoute({
    id: 'listLicenseChanges',
    method: 'GET',
    path: '/v1/license-changes',
    summary:
      'License change requests, newest first. Partner staff see only those made through their partner',
    tag,
    access: { kind: 'permission', permission: 'license.read' },
    status: 200,
    response: z.strictObject({ data: z.array(summary) }),
  }),

  getLicenseChange: defineRoute({
    id: 'getLicenseChange',
    method: 'GET',
    path: '/v1/license-changes/{requestId}',
    summary: 'One request, with each user’s change and its dry-run result',
    tag,
    access: { kind: 'permission', permission: 'license.read' },
    status: 200,
    params: requestId,
    response: detail,
    errors: [notFound],
  }),

  createLicenseChange: defineRoute({
    id: 'createLicenseChange',
    method: 'POST',
    path: '/v1/license-changes',
    summary:
      'Ask for license changes, from approved recommendations or by hand, then dry-run them. Nothing changes in Microsoft. Audited',
    tag,
    access: { kind: 'permission', permission: 'license.action.propose' },
    status: 201,
    body: z.discriminatedUnion('from', [
      z.strictObject({
        from: z.literal('RECOMMENDATIONS'),
        connectionId: z.uuid(),
        reason,
        recommendationIds: z.array(z.uuid()).min(1).max(MAX_CHANGE_LINES),
      }),
      z.strictObject({
        from: z.literal('MANUAL'),
        connectionId: z.uuid(),
        reason,
        lines: z.array(manualLine).min(1).max(MAX_CHANGE_LINES),
      }),
    ]),
    bodyRequired: true,
    response: detail,
    errors: [
      {
        status: 400,
        description:
          'INVALID_CHANGE: a user, license or recommendation that can’t be changed this way',
      },
      { status: 404, description: 'No such connection in this organization' },
      {
        status: 409,
        description: 'CONNECTION_NOT_READY, or USER_IN_OPEN_REQUEST: a user is already in one',
      },
    ],
  }),

  dryRunLicenseChange: step(
    'dryRunLicenseChange',
    'dry-run',
    'Check the request against Microsoft again. An expired request asks for a new approval',
    'license.action.propose',
  ),

  approveLicenseChange: step(
    'approveLicenseChange',
    'approve',
    'Approve the lines that passed, for 14 days. Never by the person who asked, and needs a dry run from the last 24 hours',
    'license.action.approve',
    [
      { status: 403, description: 'OWN_REQUEST: the requester can’t approve it' },
      { status: 409, description: 'DRY_RUN_STALE or NOTHING_TO_APPROVE' },
    ],
  ),

  rejectLicenseChange: defineRoute({
    id: 'rejectLicenseChange',
    method: 'POST',
    path: '/v1/license-changes/{requestId}/reject',
    summary: 'Reject the request, with a note. Audited',
    tag,
    access: { kind: 'permission', permission: 'license.action.approve' },
    status: 200,
    params: requestId,
    body: z.strictObject({ note: reason }),
    bodyRequired: true,
    response: detail,
    errors: [
      notFound,
      transition,
      { status: 403, description: 'OWN_REQUEST: the requester cancels instead' },
    ],
  }),

  cancelLicenseChange: step(
    'cancelLicenseChange',
    'cancel',
    'Withdraw the request before it runs. The requester, or anyone who can approve',
    'license.action.propose',
    [{ status: 403, description: 'NOT_YOURS: only the requester or an approver' }],
  ),

  runLicenseChange: step(
    'runLicenseChange',
    'run',
    'Start an approved request: the worker changes each user in Microsoft, once, and reads it back (D39)',
    'license.action.execute',
    [
      { status: 409, description: 'APPROVAL_EXPIRED or WRITE_ACCESS_NOT_ALLOWED' },
      { status: 502, description: 'MICROSOFT_UNAVAILABLE' },
      { status: 503, description: 'WRITE_ACCESS_NOT_SET_UP' },
    ],
  ),

  retryLicenseChange: step(
    'retryLicenseChange',
    'retry',
    'Queue the failed users again. Each starts by reading Microsoft, so nothing is written over (AT-015)',
    'license.action.execute',
    [
      { status: 409, description: 'APPROVAL_EXPIRED or WRITE_ACCESS_NOT_ALLOWED' },
      { status: 502, description: 'MICROSOFT_UNAVAILABLE' },
      { status: 503, description: 'WRITE_ACCESS_NOT_SET_UP' },
    ],
  ),

  closeLicenseChange: step(
    'closeLicenseChange',
    'close',
    'Close a request that finished with failures, freeing its users for new requests',
    'license.action.execute',
  ),
};
