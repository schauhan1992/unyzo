import 'server-only';
import { cookies } from 'next/headers';

export const SESSION_COOKIE = 'unyzo_session';
export const ORGANIZATION_COOKIE = 'unyzo_organization';
export const AUTH_FLOW_COOKIE = 'unyzo_auth_flow';
export const SIGN_IN_REFERENCE_COOKIE = 'unyzo_sign_in_reference';
export const CONSENT_FLOW_COOKIE = 'unyzo_consent_flow';
/** The separate write consent's flow (ADR-026): organization, connection and flow secret. */
export const WRITE_CONSENT_FLOW_COOKIE = 'unyzo_write_consent_flow';

export const baseCookie = {
  httpOnly: true,
  sameSite: 'lax',
  secure: process.env['NODE_ENV'] === 'production',
  path: '/',
} as const;

export function apiBaseUrl(): string {
  const configured = process.env['API_BASE_URL'];
  if (configured) return configured;
  if (process.env['NODE_ENV'] === 'production') {
    throw new Error('API_BASE_URL is required in production');
  }
  return 'http://127.0.0.1:4000';
}

/** Failures stay distinct so that each screen can say what actually happened (PRD DO 16). */
export type ApiResult<T> =
  | { kind: 'ok'; data: T }
  | { kind: 'unauthenticated' }
  | { kind: 'forbidden' }
  | { kind: 'unavailable' }
  | { kind: 'error'; correlationId: string | null };

interface RequestOptions {
  organizationId?: string;
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  body?: unknown;
}

/** Runs on the server only. The bearer token never reaches browser JavaScript. */
export async function apiRequest<T>(
  path: string,
  options: RequestOptions = {},
): Promise<ApiResult<T>> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  const headers: Record<string, string> = {};
  if (token) headers['authorization'] = `Bearer ${token}`;
  if (options.organizationId) headers['x-organization-id'] = options.organizationId;
  if (options.body !== undefined) headers['content-type'] = 'application/json';

  const init: RequestInit = {
    method: options.method ?? 'GET',
    headers,
    cache: 'no-store',
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  };
  let response: Response;
  try {
    response = await fetch(`${apiBaseUrl()}${path}`, init);
  } catch {
    return { kind: 'unavailable' };
  }
  if (response.status === 204) return { kind: 'ok', data: undefined as T };
  if (response.ok) return { kind: 'ok', data: (await response.json()) as T };
  if (response.status === 401) return { kind: 'unauthenticated' };
  if (response.status === 403) return { kind: 'forbidden' };
  if (response.status === 404 && options.method === undefined) return { kind: 'unavailable' };
  return { kind: 'error', correlationId: response.headers.get('x-correlation-id') };
}

/** Like apiRequest, but keeps the API's error code, for flows that explain each failure. */
export async function apiSend(
  path: string,
  options: RequestOptions = {},
): Promise<{ status: number; body: unknown }> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  const headers: Record<string, string> = {};
  if (token) headers['authorization'] = `Bearer ${token}`;
  if (options.organizationId) headers['x-organization-id'] = options.organizationId;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  try {
    const response = await fetch(`${apiBaseUrl()}${path}`, {
      method: options.method ?? 'GET',
      headers,
      cache: 'no-store',
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  } catch {
    return { status: 0, body: null };
  }
}

/**
 * A file download, passed on as it streams. Only the content type and file name are passed on, and
 * the browser is told not to cache it.
 */
export async function apiDownload(
  path: string,
  // Null for routes about the person rather than one organization, such as the portfolio.
  organizationId: string | null,
): Promise<{ kind: 'ok'; response: Response } | { kind: 'failed'; code: string | null }> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  const headers: Record<string, string> = organizationId
    ? { 'x-organization-id': organizationId }
    : {};
  if (token) headers['authorization'] = `Bearer ${token}`;
  let upstream: Response;
  try {
    upstream = await fetch(`${apiBaseUrl()}${path}`, { headers, cache: 'no-store' });
  } catch {
    return { kind: 'failed', code: null };
  }
  if (!upstream.ok || !upstream.body) {
    return { kind: 'failed', code: errorCodeOf(await upstream.json().catch(() => null)) };
  }
  return {
    kind: 'ok',
    response: new Response(upstream.body, {
      status: 200,
      headers: {
        'content-type': upstream.headers.get('content-type') ?? 'text/csv; charset=utf-8',
        'content-disposition': upstream.headers.get('content-disposition') ?? 'attachment',
        'cache-control': 'no-store',
      },
    }),
  };
}

export function errorCodeOf(body: unknown): string | null {
  const code = (body as { error?: { code?: unknown } } | null)?.error?.code;
  return typeof code === 'string' ? code : null;
}

export interface Connection {
  id: string;
  provider: 'MICROSOFT_365';
  tenantId: string;
  status: 'ACTIVE' | 'DEGRADED' | 'REVOKED' | 'DISCONNECTED';
  connectedAt: string;
  lastVerifiedAt: string;
  lastSyncedAt: string | null;
  lastSyncError: string | null;
  /** When it was disconnected or its Microsoft access removed. */
  inactiveSince: string | null;
  /** Only in the connections list: whether the current snapshot has activity. */
  activityStatus?: ActivityStatus | null;
  /** Only in the connections list: whether the current snapshot has subscriptions. */
  subscriptionsStatus?: 'AVAILABLE' | 'PERMISSION_MISSING' | 'UNAVAILABLE' | null;
  /** When its inventory is deleted, 30 days after it became inactive. */
  dataDeletedAfter: string | null;
  /** Whether license changes are allowed, through the separate actions app (ADR-026). */
  writeAccess: 'NONE' | 'ALLOWED' | 'REMOVED';
  writeAllowedAt: string | null;
}

export interface InventorySummary {
  connectionId: string;
  connectionStatus: Connection['status'];
  syncedAt: string | null;
  lastSyncError: string | null;
  licenses: {
    products: number;
    purchased: number;
    assigned: number;
    available: number;
    overAssignedProducts: number;
  } | null;
  users: {
    total: number;
    disabled: number;
    licensed: number;
    disabledWithLicenses: number;
    withInheritedLicenses: number;
    withLicenseErrors: number;
  } | null;
}

/** The live connection if there is one, otherwise the most recently connected. */
export function primaryConnection(connections: Connection[]): Connection | undefined {
  return (
    connections.find((c) => c.status === 'ACTIVE' || c.status === 'DEGRADED') ??
    connections.toSorted((a, b) => b.connectedAt.localeCompare(a.connectedAt))[0]
  );
}

export interface Me {
  user: { id: string; email: string; displayName: string };
  memberships: { organizationId: string; organizationName: string; organizationType: string }[];
  // Customers this person acts for through a partner's live grant (ADR-024).
  grants: {
    organizationId: string;
    organizationName: string;
    partnerOrganizationId: string;
    partnerOrganizationName: string;
    validUntil: string;
  }[];
  platformPermissions: string[];
}

export interface FeatureFlagOverride {
  id: string;
  targetType: string;
  targetValue: string;
  enabled: boolean;
}

export interface FeatureFlag {
  key: string;
  enabled: boolean;
  description: string;
  inUse: boolean;
  overrides: FeatureFlagOverride[];
}

export interface CurrentOrganization {
  id: string;
  name: string;
  type: string;
  status: string;
  countryCode: string;
  currency: string;
  permissions: string[];
  features: string[];
}

export interface Member {
  id: string;
  displayName: string;
  email: string;
  status: string;
  roles: string[];
}

export interface AuditEvent {
  id: string;
  action: string;
  outcome: 'ALLOWED' | 'DENIED';
  actorUserId: string | null;
  occurredAt: string;
}

export interface DevUser {
  subject: string;
  label: string;
}

/** The signed-in user and their selected organization, falling back to their first one. */
export async function loadSession(): Promise<ApiResult<{ me: Me; organizationId: string | null }>> {
  const me = await apiRequest<Me>('/v1/me');
  if (me.kind !== 'ok') return me;
  const selected = (await cookies()).get(ORGANIZATION_COOKIE)?.value;
  // Own organizations first, then customers through a grant. The API checks access every time.
  const choices = [
    ...me.data.memberships.map((m) => m.organizationId),
    ...me.data.grants.map((g) => g.organizationId),
  ];
  const organizationId = choices.find((id) => id === selected) ?? choices[0] ?? null;
  return { kind: 'ok', data: { me: me.data, organizationId } };
}

export interface License {
  skuId: string;
  skuPartNumber: string;
  appliesTo: string;
  capabilityStatus: string;
  enabled: number;
  warning: number;
  suspended: number;
  lockedOut: number;
  assigned: number;
  available: number;
}

export interface LicenseInventory {
  connectionId: string;
  connectionStatus: Connection['status'];
  syncedAt: string | null;
  lastSyncError: string | null;
  data: License[];
}

export interface UserLicense {
  skuId: string;
  skuPartNumber: string | null;
  /** GROUP licenses are inherited, and can only be changed through the group. */
  source: 'DIRECT' | 'GROUP';
  groupId: string | null;
  state: string | null;
  errorCode: string | null;
  disabledPlanCount: number;
}

export interface TenantUser {
  objectId: string;
  userPrincipalName: string;
  displayName: string | null;
  accountEnabled: boolean | null;
  /** Null: not in the usage report. A null date inside: listed, with no activity there. */
  activity: {
    lastActivity: string | null;
    exchange: string | null;
    oneDrive: string | null;
    sharePoint: string | null;
    teams: string | null;
  } | null;
  licenses: UserLicense[];
}

export type ActivityStatus = 'AVAILABLE' | 'CONCEALED' | 'PERMISSION_MISSING' | 'UNAVAILABLE';

export interface ActivityState {
  status: ActivityStatus;
  reportDate: string | null;
  matched: number | null;
  concealed: number | null;
}

export interface UserInventory {
  connectionId: string;
  connectionStatus: Connection['status'];
  syncedAt: string | null;
  lastSyncError: string | null;
  activity: ActivityState | null;
  data: TenantUser[];
  nextCursor: string | null;
}

export type Commitment = 'MONTHLY' | 'ANNUAL' | 'TRIENNIAL';

export interface SubscriptionTerms {
  commitment: Commitment;
  billingFrequency: Commitment;
  termEnd: string | null;
  noticeDays: number;
  version: number;
  updatedAt: string;
}

/** Money is always a decimal string from the API, never a number (DON'T 16). */
export interface CommercialSubscription {
  subscriptionId: string;
  commerceSubscriptionId: string | null;
  skuId: string;
  skuPartNumber: string;
  status: string;
  isTrial: boolean;
  totalLicenses: number;
  renewsOrEndsAt: string | null;
  terms: SubscriptionTerms | null;
  termEnd: string | null;
  decideBy: string | null;
  price: { unitPriceMonthly: string; currency: string; effectiveFrom: string } | null;
  monthlyCost: string | null;
}

export interface SubscriptionList {
  connectionId: string;
  connectionStatus: Connection['status'];
  syncedAt: string | null;
  subscriptions: {
    status: 'AVAILABLE' | 'PERMISSION_MISSING' | 'UNAVAILABLE';
    count: number | null;
  } | null;
  currency: string;
  data: CommercialSubscription[];
}

export interface PriceBookEntry {
  id: string;
  skuId: string;
  skuPartNumber: string | null;
  unitPriceMonthly: string;
  currency: string;
  effectiveFrom: string;
  createdAt: string;
}

export interface OptimizationRun {
  id: string;
  connectionId: string;
  sourceSnapshotId: string;
  createdAt: string;
  inactiveDays: number;
  // OPT-009's window as used. Null for assessments from before OPT-009.
  mailOnlyDays: number | null;
  activity: { status: string | null; reportDate: string | null };
  ruleVersions: Record<string, number>;
  recommendationCount: number;
  rules: { ruleCode: string; count: number; seats: number }[];
  savings: {
    currency: string;
    potentialMonthly: string;
    realizableNowMonthly: string;
    realizableAtRenewalMonthly: string;
    unknownTermsCount: number;
    unpricedLicenses: number;
    // OPT-009 (D20): possible savings needing confirmation, never in the figures above.
    unconfirmedMonthly: string;
    unconfirmedCount: number;
  };
  // Recommendations still New or In review: sign-off needs none (D16).
  undecidedCount: number;
  signOff: {
    signedOffAt: string;
    signedOffBy: { userId: string; displayName: string | null } | null;
    potentialMonthly: string;
    realizableNowMonthly: string;
    realizableAtRenewalMonthly: string;
    approved: number;
    rejected: number;
    applied: number;
  } | null;
}

export interface Recommendation {
  id: string;
  ruleCode: string;
  ruleVersion: number;
  targetType: 'USER' | 'SKU' | 'SUBSCRIPTION' | 'CONNECTION';
  user: { objectId: string; displayName: string | null; userPrincipalName: string } | null;
  sku: { skuId: string; skuPartNumber: string | null } | null;
  subscriptionId: string | null;
  seats: number;
  confidence: 'LOW' | 'MEDIUM' | 'HIGH';
  risk: 'LOW' | 'MEDIUM' | 'HIGH';
  status: 'NEW' | 'REVIEW' | 'APPROVED' | 'REJECTED' | 'APPLIED';
  version: number;
  statusNote: string | null;
  statusChangedAt: string | null;
  potentialMonthly: string | null;
  realizableMonthly: string | null;
  currency: string;
  billingRealization: 'NOW' | 'AT_RENEWAL' | 'NONE' | 'UNKNOWN' | 'UNCONFIRMED' | null;
  realizationDate: string | null;
  unpricedLicenses: number;
  evidence: { label: string; value: string }[];
  blockingReasons: string[];
}

/** The organization's optimization settings (ADR-016, ADR-022). */
export interface OptimizationPolicy {
  inactiveDays: number;
  // OPT-009's window as the next assessment will use it.
  mailOnlyDays: number;
  // The organization's own window, or null when it follows the platform default.
  mailOnlyDaysOverride: number | null;
  platformMailOnlyDays: number;
  version: number | null;
}

export interface PlatformOptimizationSettings {
  mailOnlyDays: number;
  version: number;
  updatedAt: string;
}

export type RenewalChoice = 'RENEW' | 'REDUCE' | 'CANCEL';

/** What the organization plans at renewal (D14). A record for people: Unyzo doesn't act on it. */
export interface RenewalDecision {
  decision: RenewalChoice;
  targetLicenses: number | null;
  note: string | null;
  version: number;
  updatedAt: string;
}

export interface Renewal {
  connectionId: string;
  subscriptionId: string;
  commerceSubscriptionId: string | null;
  skuId: string;
  skuPartNumber: string;
  status: string;
  totalLicenses: number;
  assignedLicenses: number | null;
  commitment: Commitment | null;
  renewsOn: string | null;
  decideBy: string | null;
  daysToDecide: number | null;
  stage: 'NOTICE_PASSED' | 'DECIDE_SOON' | 'UPCOMING' | 'LATER' | 'NO_DATE';
  unitPriceMonthly: string | null;
  monthlyCost: string | null;
  decision: RenewalDecision | null;
}

export interface RenewalList {
  currency: string;
  today: string;
  data: Renewal[];
}

/** Partners and grants (ADR-024). */
export interface PartnerRelationship {
  id: string;
  type: 'MSP' | 'RESELLER' | 'DISTRIBUTOR';
  status: 'PENDING' | 'ACTIVE' | 'REVOKED';
  side: 'CUSTOMER' | 'PARTNER';
  partner: { id: string; name: string };
  customer: { id: string; name: string };
  createdAt: string;
  updatedAt: string;
}

export interface PartnerGrant {
  id: string;
  relationshipId: string;
  membershipId: string;
  person: { displayName: string; email: string } | null;
  permissions: string[];
  validUntil: string;
  live: boolean;
  revokedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PartnerInvitation {
  id: string;
  createdAt: string;
  expiresAt: string;
  usedAt: string | null;
}

/** A partner's portfolio (ADR-025): each figure only where the customer granted it. */
type Granted<T> = { granted: false } | ({ granted: true } & T);

export interface PortfolioCustomer {
  customer: { id: string; name: string; currency: string };
  partner: { id: string; name: string };
  grant: { id: string; permissions: string[]; validUntil: string };
  connection: Granted<{
    connection: {
      id: string;
      status: Connection['status'];
      lastSyncedAt: string | null;
      lastSyncError: string | null;
    } | null;
  }>;
  licenses: Granted<{ totals: { purchased: number; assigned: number; available: number } | null }>;
  assessment: Granted<{
    assessment: {
      id: string;
      createdAt: string;
      signedOff: boolean;
      potentialMonthly: string;
      realizableNowMonthly: string;
      realizableAtRenewalMonthly: string;
    } | null;
  }>;
  renewals: Granted<{ dueIn90Days: number; nextDecideBy: string | null }>;
}

export interface PortfolioRenewal {
  customer: { id: string; name: string };
  currency: string;
  subscriptionId: string;
  skuPartNumber: string;
  totalLicenses: number;
  renewsOn: string | null;
  decideBy: string | null;
  daysToDecide: number | null;
  stage: Renewal['stage'];
  monthlyCost: string | null;
  decision: RenewalChoice | null;
}

export type LicenseChangeStatus =
  | 'AWAITING_APPROVAL'
  | 'REFUSED'
  | 'APPROVED'
  | 'EXPIRED'
  | 'REJECTED'
  | 'CANCELLED'
  | 'RUNNING'
  | 'COMPLETED'
  | 'PARTLY_DONE'
  | 'FAILED';

/** A license change request (ADR-026), and its run (ADR-027). */
export interface LicenseChangeSummary {
  id: string;
  connectionId: string;
  source: 'RECOMMENDATIONS' | 'MANUAL';
  reason: string;
  status: LicenseChangeStatus;
  requestedBy: { id: string; displayName: string } | null;
  viaPartner: { id: string; name: string } | null;
  createdAt: string;
  dryRunAt: string;
  dryRunFresh: boolean;
  approvedBy: { id: string; displayName: string } | null;
  approvedAt: string | null;
  approvalExpiresAt: string | null;
  closedBy: { id: string; displayName: string } | null;
  closedAt: string | null;
  closeNote: string | null;
  counts: { ok: number; warning: number; refused: number };
  /** The run (ADR-027). */
  runBy: { id: string; displayName: string } | null;
  runStartedAt: string | null;
  finishedAt: string | null;
  progress: { pending: number; done: number; failed: number };
}

export interface LicenseChangeLine {
  id: string;
  position: number;
  user: { objectId: string; userPrincipalName: string; displayName: string | null };
  change: 'REMOVE' | 'ASSIGN' | 'SWAP';
  remove: { skuId: string; partNumber: string | null }[];
  add: { skuId: string; partNumber: string | null } | null;
  recommendation: { id: string; ruleCode: string } | null;
  checkResult: 'OK' | 'WARNING' | 'REFUSED';
  checkReasons: string[];
  runStatus: 'NOT_RUN' | 'SKIPPED' | 'QUEUED' | 'RUNNING' | 'DONE' | 'FAILED';
  /** Unyzo's reason, or Microsoft's error code when it refused the write. */
  runError: string | null;
  finishedAt: string | null;
}

export interface LicenseChange extends LicenseChangeSummary {
  lines: LicenseChangeLine[];
}

/** A difference between Microsoft and Unyzo's records (ADR-028), worked out when asked. */
export interface ReconciliationItem {
  connectionId: string;
  key: string;
  check:
    | 'TERM_END_DIFFERS'
    | 'NO_TERMS'
    | 'REDUCTION_NOT_MADE'
    | 'CANCELLATION_NOT_MADE'
    | 'SEATS_DONT_ADD_UP'
    | 'NEEDS_ATTENTION'
    | 'NO_PRICE'
    | 'FREED_SEATS_STILL_BOUGHT';
  subscriptionId: string | null;
  skuId: string;
  skuPartNumber: string | null;
  microsoft: string;
  unyzo: string;
  fingerprint: string;
  mark: {
    status: 'RESOLVED' | 'EXPECTED';
    note: string;
    by: { id: string; displayName: string } | null;
    at: string;
  } | null;
}

export interface Reconciliation {
  today: string;
  open: number;
  data: ReconciliationItem[];
}

export type OffboardingStepName =
  | 'BLOCK_SIGN_IN'
  | 'REVOKE_SESSIONS'
  | 'HOLDS_CHECKED'
  | 'MAILBOX_SHARED'
  | 'MAILBOX_ACCESS'
  | 'ONEDRIVE_HANDOVER';

/** A leaver's offboarding (ADR-029). */
export interface OffboardingSummary {
  id: string;
  connectionId: string;
  user: { objectId: string; userPrincipalName: string; displayName: string | null };
  lastDay: string;
  manager: { objectId: string; userPrincipalName: string } | null;
  reason: string;
  status:
    'REQUESTED' | 'APPROVED' | 'CUTTING_OFF' | 'CHECKLIST' | 'COMPLETED' | 'REJECTED' | 'CANCELLED';
  requestedBy: { id: string; displayName: string } | null;
  viaPartner: { id: string; name: string } | null;
  createdAt: string;
  approvedBy: { id: string; displayName: string } | null;
  approvedAt: string | null;
  cutOffBy: { id: string; displayName: string } | null;
  cutOffAt: string | null;
  closedBy: { id: string; displayName: string } | null;
  closedAt: string | null;
  closeNote: string | null;
  licenseRequest: { id: string; status: string } | null;
  completedAt: string | null;
}

export interface Offboarding extends OffboardingSummary {
  steps: {
    step: OffboardingStepName;
    automatic: boolean;
    status: 'PENDING' | 'QUEUED' | 'RUNNING' | 'DONE' | 'NOT_NEEDED' | 'MANUAL';
    error: string | null;
    note: string | null;
    doneBy: { id: string; displayName: string } | null;
    doneAt: string | null;
  }[];
  licenses: { skuId: string; partNumber: string | null; source: 'DIRECT' | 'GROUP' }[];
}

export interface LeaverCandidate {
  objectId: string;
  userPrincipalName: string;
  displayName: string | null;
  accountEnabled: boolean | null;
}
