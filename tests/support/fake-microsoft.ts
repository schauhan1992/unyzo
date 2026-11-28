import { randomUUID } from 'node:crypto';
import { GRAPH_BASE, REQUESTED_PERMISSIONS, type FetchLike } from '@unyzo/microsoft-graph';

export const INVENTORY_CLIENT_ID = '22222222-2222-4222-8222-222222222222';
export const INVENTORY_CLIENT_SECRET = 'fake-inventory-secret-for-tests';
/** The separate actions app (D22, ADR-026). */
export const ACTIONS_CLIENT_ID = '33333333-3333-4333-8333-333333333333';
export const ACTIONS_CLIENT_SECRET = 'fake-actions-secret-for-tests';
const TOKEN_URL = /^https:\/\/login\.microsoftonline\.com\/([0-9a-f-]{36})\/oauth2\/v2\.0\/token$/;

type Permission = (typeof REQUESTED_PERMISSIONS)[number];
const REPORT_HOST = 'https://reports.office.com/data/download/';

/** The parts of a Graph user that assignLicense changes. */
interface GraphUserShape {
  id: string;
  usageLocation?: string | null;
  assignedLicenses: { skuId: string; disabledPlans: string[] }[];
  licenseAssignmentStates: {
    skuId: string;
    assignedByGroup: string | null;
    state: string;
    error: string;
    disabledPlans: string[];
    lastUpdatedDateTime: string;
  }[];
}

interface FakeTenant {
  consented: boolean;
  permissions: Set<Permission>;
  /** What GET /subscribedSkus returns for this tenant. */
  skus: unknown[];
  /** What GET /users pages through for this tenant. */
  users: unknown[];
  /** The Office 365 active user detail report: one row per user principal name. */
  activity: ActivityRow[];
  /** The tenant hides names in reports, so rows carry hashed IDs (AT-010). */
  concealed: boolean;
  /** What GET /directory/subscriptions returns for this tenant. */
  subscriptions: unknown[];
}

export interface ActivityRow {
  userPrincipalName: string;
  exchange?: string;
  oneDrive?: string;
  sharePoint?: string;
  teams?: string;
  deleted?: boolean;
}

/**
 * Stands in for Microsoft's token endpoint and Graph, with the documented shapes. It proves Unyzo's
 * own logic. Real behaviour is confirmed in the live session (plan section 9).
 */
export class FakeMicrosoft {
  readonly tenants = new Map<string, FakeTenant>();
  private readonly tokenTenants = new Map<string, string>();
  private readonly tokenPermissions = new Map<string, Set<Permission>>();
  /**
   * The next token is issued without the tenant's permissions, as Microsoft does for a few minutes
   * after an admin approves them.
   */
  permissionsLag = false;
  /** Graph responses to send before normal handling, such as throttling. */
  readonly queued: (() => Response | Promise<Response>)[] = [];
  tokenEndpointDown = false;
  /** Tenants that consented to the actions app, and the permissions each granted it. */
  readonly actionsConsent = new Map<string, string[]>();
  /** Every Graph call as `METHOD path`, to prove nothing but reads happened. */
  readonly graphCalls: string[] = [];
  /** Actions-app tokens, and the tenant and permissions each was issued with. */
  private readonly actionsTokens = new Map<string, { tenantId: string; roles: string[] }>();
  /**
   * What the next assignLicense calls do, in order, before normal handling (ADR-027):
   * - `throttle`: a 429, nothing applied.
   * - `fail-before`: a 503, nothing applied.
   * - `fail-after`: applied, then a 503, so the caller can't know.
   * - `timeout-after`: applied, then no answer at all.
   * - `ignore`: answered 200 but nothing applied, as if Microsoft dropped it.
   */
  readonly assignBehaviors: (
    'throttle' | 'fail-before' | 'fail-after' | 'timeout-after' | 'ignore'
  )[] = [];
  /** assignLicense calls that changed a user, for counting writes. */
  assignApplied = 0;
  /** Runs while an assignLicense call is in flight, to see what Unyzo recorded before calling. */
  onAssign: ((path: string) => Promise<void>) | null = null;
  tokenRequests = 0;
  graphRequests: string[] = [];
  /** Largest users page, whatever `$top` asks for. Graph's own limit is 999. */
  usersPageSize = 999;
  /**
   * Sees each Graph path before normal handling. It may wait (to stand in for a slow or crashed call)
   * and may return a response to send instead. Returning nothing lets the request through.
   */
  intercept: ((path: string) => Response | undefined | Promise<Response | undefined>) | null = null;
  /** Replaces each users nextLink before it is returned, to test untrusted links. */
  rewriteNextLink: ((link: string) => string) | null = null;

  consent(tenantId: string, permissions: readonly Permission[] = REQUESTED_PERMISSIONS): void {
    const existing = this.tenants.get(tenantId);
    this.tenants.set(tenantId, {
      consented: true,
      permissions: new Set(permissions),
      skus: existing?.skus ?? [],
      users: existing?.users ?? [],
      activity: existing?.activity ?? [],
      concealed: existing?.concealed ?? false,
      subscriptions: existing?.subscriptions ?? [],
    });
  }

  setSkus(tenantId: string, skus: unknown[]): void {
    this.tenant(tenantId).skus = skus;
  }

  setUsers(tenantId: string, users: unknown[]): void {
    this.tenant(tenantId).users = users;
  }

  setSubscriptions(tenantId: string, subscriptions: unknown[]): void {
    this.tenant(tenantId).subscriptions = subscriptions;
  }

  setActivity(tenantId: string, rows: ActivityRow[], options: { concealed?: boolean } = {}): void {
    const tenant = this.tenant(tenantId);
    tenant.activity = rows;
    tenant.concealed = options.concealed ?? false;
  }

  /** The report's refresh date, as Microsoft writes it in every row. */
  reportRefreshDate = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  /** Replaces the report's download address, to test where Unyzo will follow it. */
  reportLocation: string | null = null;
  /** The status the download host answers with. */
  reportDownloadStatus = 200;
  /** Downloads requested, with whether each carried an authorization header. */
  readonly downloads: { url: string; authorized: boolean }[] = [];

  revoke(tenantId: string): void {
    const existing = this.tenants.get(tenantId);
    this.tenants.set(tenantId, {
      consented: false,
      permissions: new Set(),
      skus: existing?.skus ?? [],
      users: existing?.users ?? [],
      activity: existing?.activity ?? [],
      concealed: existing?.concealed ?? false,
      subscriptions: existing?.subscriptions ?? [],
    });
  }

  private tenant(tenantId: string): FakeTenant {
    const tenant = this.tenants.get(tenantId);
    if (!tenant) throw new Error(`Unknown fake tenant ${tenantId}`);
    return tenant;
  }

  readonly fetch: FetchLike = async (url, init) => {
    const tokenMatch = TOKEN_URL.exec(url);
    if (tokenMatch) return this.token(tokenMatch[1] ?? '', init);
    if (url.startsWith(GRAPH_BASE)) return this.graph(url, init);
    if (url.startsWith(REPORT_HOST)) return this.download(url, init);
    throw new Error(`Unexpected request to ${url}`);
  };

  /** The pre-authenticated report download. It needs no token, and records whether one was sent. */
  private download(url: string, init: RequestInit | undefined): Response {
    this.downloads.push({ url, authorized: new Headers(init?.headers).has('authorization') });
    if (this.reportDownloadStatus !== 200)
      return new Response('', { status: this.reportDownloadStatus });
    const tenantId = decodeURIComponent(url.slice(REPORT_HOST.length));
    const tenant = this.tenants.get(tenantId);
    if (!tenant) return new Response('', { status: 404 });
    return new Response(activityCsv(tenant, this.reportRefreshDate), {
      headers: { 'content-type': 'application/octet-stream' },
    });
  }

  private token(tenantId: string, init: RequestInit | undefined): Response {
    this.tokenRequests += 1;
    if (this.tokenEndpointDown) return new Response('', { status: 503 });
    const form = new URLSearchParams(String(init?.body));
    if (form.get('client_id') === ACTIONS_CLIENT_ID) return this.actionsToken(tenantId, form);
    if (
      form.get('client_id') !== INVENTORY_CLIENT_ID ||
      form.get('client_secret') !== INVENTORY_CLIENT_SECRET
    ) {
      return Response.json({ error: 'invalid_client' }, { status: 401 });
    }
    if (form.get('grant_type') !== 'client_credentials') {
      return Response.json({ error: 'unsupported_grant_type' }, { status: 400 });
    }
    if (!this.tenants.get(tenantId)?.consented) {
      return Response.json(
        { error: 'unauthorized_client', error_description: 'AADSTS700016 private detail' },
        { status: 400 },
      );
    }
    const token = `fake-graph-token-${randomUUID()}`;
    this.tokenTenants.set(token, tenantId);
    // Like the token's roles claim: fixed when the token is issued.
    this.tokenPermissions.set(
      token,
      new Set(this.permissionsLag ? [] : (this.tenants.get(tenantId)?.permissions ?? [])),
    );
    this.permissionsLag = false;
    return Response.json({ token_type: 'Bearer', expires_in: 3599, access_token: token });
  }

  /**
   * The actions app's token: a JWT-shaped string whose payload carries the tenant and the granted
   * application permissions in `roles`, as Microsoft's does. Graph doesn't accept it here, so a test
   * fails if Unyzo ever calls Graph with it.
   */
  private actionsToken(tenantId: string, form: URLSearchParams): Response {
    if (form.get('client_secret') !== ACTIONS_CLIENT_SECRET) {
      return Response.json({ error: 'invalid_client' }, { status: 401 });
    }
    const roles = this.actionsConsent.get(tenantId);
    if (!roles) {
      return Response.json(
        { error: 'unauthorized_client', error_description: 'AADSTS700016 private detail' },
        { status: 400 },
      );
    }
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const claims = roles.length > 0 ? { tid: tenantId, roles } : { tid: tenantId };
    const token = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode(claims)}.fake-signature-${randomUUID()}`;
    this.actionsTokens.set(token, { tenantId, roles });
    return Response.json({ token_type: 'Bearer', expires_in: 3599, access_token: token });
  }

  /**
   * POST /users/{id}/assignLicense, with the actions app only, as Microsoft documents it: adds and
   * removes together, or not at all. Refusals use made-up but realistic codes, checked as data.
   */
  private async assignLicense(path: string, init: RequestInit | undefined): Promise<Response> {
    const authorization = new Headers(init?.headers).get('authorization') ?? '';
    const actions = this.actionsTokens.get(authorization.replace(/^Bearer /, ''));
    if (!actions || !this.actionsConsent.has(actions.tenantId)) {
      return Response.json({ error: { code: 'InvalidAuthenticationToken' } }, { status: 401 });
    }
    if (!actions.roles.includes('LicenseAssignment.ReadWrite.All')) {
      return Response.json({ error: { code: 'Authorization_RequestDenied' } }, { status: 403 });
    }
    if (this.onAssign) await this.onAssign(path);
    const behavior = this.assignBehaviors.shift();
    if (behavior === 'throttle') {
      return new Response('', { status: 429, headers: { 'retry-after': '1' } });
    }
    if (behavior === 'fail-before') return new Response('', { status: 503 });
    if (behavior === 'ignore') return Response.json({});

    const tenant = this.tenant(actions.tenantId);
    const userId = /^\/users\/([0-9a-f-]{36})\/assignLicense$/.exec(path)?.[1];
    const target = (tenant.users as GraphUserShape[]).find((u) => u.id === userId);
    if (!target) {
      return Response.json({ error: { code: 'Request_ResourceNotFound' } }, { status: 404 });
    }
    const body = JSON.parse(String(init?.body)) as {
      addLicenses: { skuId: string }[];
      removeLicenses: string[];
    };
    const direct = (sku: string) =>
      target.licenseAssignmentStates.some((s) => s.skuId === sku && !s.assignedByGroup);
    for (const sku of body.removeLicenses) {
      if (!direct(sku)) {
        return Response.json({ error: { code: 'Request_BadRequest' } }, { status: 400 });
      }
    }
    const skus = tenant.skus as {
      skuId: string;
      consumedUnits: number;
      prepaidUnits: { enabled: number };
    }[];
    for (const { skuId } of body.addLicenses) {
      const owned = skus.find((s) => s.skuId === skuId);
      if (!owned || owned.consumedUnits >= owned.prepaidUnits.enabled) {
        return Response.json({ error: { code: 'NoLicensesAvailable' } }, { status: 400 });
      }
      if (!target.usageLocation) {
        return Response.json({ error: { code: 'InvalidUsageLocation' } }, { status: 400 });
      }
    }
    // Applied, all at once.
    for (const sku of body.removeLicenses) {
      target.licenseAssignmentStates = target.licenseAssignmentStates.filter(
        (s) => s.skuId !== sku || s.assignedByGroup,
      );
      const owned = skus.find((s) => s.skuId === sku);
      if (owned) owned.consumedUnits -= 1;
    }
    for (const { skuId } of body.addLicenses) {
      target.licenseAssignmentStates.push({
        skuId,
        assignedByGroup: null,
        state: 'Active',
        error: 'None',
        disabledPlans: [],
        lastUpdatedDateTime: '2026-11-29T00:00:00Z',
      });
      const owned = skus.find((s) => s.skuId === skuId);
      if (owned) owned.consumedUnits += 1;
    }
    target.assignedLicenses = [...new Set(target.licenseAssignmentStates.map((s) => s.skuId))].map(
      (skuId) => ({ skuId, disabledPlans: [] }),
    );
    this.assignApplied += 1;
    if (behavior === 'fail-after') return new Response('', { status: 503 });
    if (behavior === 'timeout-after') return Promise.reject(new Error('The operation timed out'));
    return Response.json({ id: target.id });
  }

  /**
   * What the next offboarding writes do, in order: `fail-after` applies, then answers 503; `ignore`
   * answers success without applying anything.
   */
  readonly offboardingBehaviors: ('fail-after' | 'throttle' | 'ignore')[] = [];
  /** Runs while an offboarding write is in flight. */
  onOffboardingWrite: ((path: string) => Promise<void>) | null = null;

  /**
   * Offboarding's writes, with the actions app (ADR-029): PATCH /users/{id} with
   * `accountEnabled: false`, and POST /users/{id}/revokeSignInSessions. A user marked `isAdmin` can't
   * be blocked by an app without a privileged role, as Microsoft documents: a 403.
   */
  private async offboardingWrite(path: string, init: RequestInit | undefined): Promise<Response> {
    if (this.onOffboardingWrite) await this.onOffboardingWrite(path);
    const authorization = new Headers(init?.headers).get('authorization') ?? '';
    const actions = this.actionsTokens.get(authorization.replace(/^Bearer /, ''));
    if (!actions || !this.actionsConsent.has(actions.tenantId)) {
      return Response.json({ error: { code: 'InvalidAuthenticationToken' } }, { status: 401 });
    }
    const revoke = path.endsWith('/revokeSignInSessions');
    const needs = revoke
      ? ['User.RevokeSessions.All']
      : ['User.EnableDisableAccount.All', 'User.Read.All'];
    if (!needs.every((p) => actions.roles.includes(p))) {
      return Response.json({ error: { code: 'Authorization_RequestDenied' } }, { status: 403 });
    }
    const behavior = this.offboardingBehaviors.shift();
    if (behavior === 'throttle') return new Response('', { status: 429 });
    if (behavior === 'ignore') {
      return path.endsWith('/revokeSignInSessions')
        ? Response.json({ value: true })
        : new Response(null, { status: 204 });
    }
    const userId = /^\/users\/([0-9a-f-]{36})/.exec(path)?.[1];
    const target = (
      this.tenant(actions.tenantId).users as {
        id: string;
        isAdmin?: boolean;
        accountEnabled?: boolean;
        signInSessionsValidFromDateTime?: string;
      }[]
    ).find((u) => u.id === userId);
    if (!target) {
      return Response.json({ error: { code: 'Request_ResourceNotFound' } }, { status: 404 });
    }
    if (revoke) {
      target.signInSessionsValidFromDateTime = new Date().toISOString();
    } else {
      if (target.isAdmin) {
        return Response.json({ error: { code: 'Authorization_RequestDenied' } }, { status: 403 });
      }
      target.accountEnabled = false;
    }
    if (behavior === 'fail-after') return new Response('', { status: 503 });
    return revoke ? Response.json({ value: true }) : new Response(null, { status: 204 });
  }

  private async graph(url: string, init: RequestInit | undefined): Promise<Response> {
    const path = url.slice(GRAPH_BASE.length);
    this.graphRequests.push(path);
    this.graphCalls.push(`${init?.method ?? 'GET'} ${path}`);
    if (init?.method === 'POST' || init?.method === 'PATCH') {
      if (/^\/users\/[0-9a-f-]{36}\/assignLicense$/.test(path))
        return this.assignLicense(path, init);
      if (/^\/users\/[0-9a-f-]{36}(\/revokeSignInSessions)?$/.test(path)) {
        return this.offboardingWrite(path, init);
      }
      return Response.json({ error: { code: 'NotFound' } }, { status: 404 });
    }
    const queued = this.queued.shift();
    if (queued) return await queued();
    const replaced = this.intercept ? await this.intercept(path) : undefined;
    if (replaced) return replaced;

    const authorization = new Headers(init?.headers).get('authorization') ?? '';
    const tenantId = this.tokenTenants.get(authorization.replace(/^Bearer /, ''));
    const tenant = tenantId ? this.tenants.get(tenantId) : undefined;
    if (!tenant?.consented)
      return Response.json({ error: { code: 'InvalidAuthenticationToken' } }, { status: 401 });

    const report = path.startsWith('/reports/getOffice365ActiveUserDetail');
    const needs: Permission | null = path.startsWith('/subscribedSkus')
      ? 'LicenseAssignment.Read.All'
      : path.startsWith('/users')
        ? 'User.Read.All'
        : report
          ? 'Reports.Read.All'
          : path.startsWith('/directory/subscriptions')
            ? 'Organization.Read.All'
            : null;
    if (!needs) return Response.json({ error: { code: 'NotFound' } }, { status: 404 });
    const granted = this.tokenPermissions.get(authorization.replace(/^Bearer /, ''));
    if (!tenant.permissions.has(needs) || !granted?.has(needs)) {
      return Response.json({ error: { code: 'Authorization_RequestDenied' } }, { status: 403 });
    }
    if (report) {
      // As documented: a redirect to a short-lived, pre-authenticated download.
      const location = this.reportLocation ?? `${REPORT_HOST}${encodeURIComponent(tenantId ?? '')}`;
      return new Response('', { status: 302, headers: { location, 'content-type': 'text/plain' } });
    }
    if (needs === 'Organization.Read.All') return Response.json({ value: tenant.subscriptions });
    if (needs === 'LicenseAssignment.Read.All') return Response.json({ value: tenant.skus });
    const single = /^\/users\/([0-9a-f-]{36})(?:\?|$)/.exec(path);
    if (single) {
      const found = (tenant.users as { id: string }[]).find((u) => u.id === single[1]);
      return found
        ? Response.json(found)
        : Response.json({ error: { code: 'Request_ResourceNotFound' } }, { status: 404 });
    }
    return Response.json(this.usersPage(url, tenant));
  }

  /** Pages like Graph: `$top` up to the page size, and an opaque-looking `$skiptoken` in nextLink. */
  private usersPage(url: string, tenant: FakeTenant) {
    const params = new URL(url).searchParams;
    const top = Math.min(Number(params.get('$top') ?? 100), this.usersPageSize);
    const token = params.get('$skiptoken');
    const offset = token ? Number(Buffer.from(token, 'base64url').toString('utf8')) : 0;
    const value = tenant.users.slice(offset, offset + top);
    if (offset + top >= tenant.users.length) return { value };
    const next = new URL(url);
    next.searchParams.set('$skiptoken', Buffer.from(String(offset + top)).toString('base64url'));
    const link = next.toString();
    return { value, '@odata.nextLink': this.rewriteNextLink ? this.rewriteNextLink(link) : link };
  }
}

const ACTIVITY_COLUMNS = [
  'Report Refresh Date',
  'User Principal Name',
  'Display Name',
  'Is Deleted',
  'Deleted Date',
  'Has Exchange License',
  'Has OneDrive License',
  'Has SharePoint License',
  'Has Skype For Business License',
  'Has Yammer License',
  'Has Teams License',
  'Exchange Last Activity Date',
  'OneDrive Last Activity Date',
  'SharePoint Last Activity Date',
  'Skype For Business Last Activity Date',
  'Yammer Last Activity Date',
  'Teams Last Activity Date',
  'Exchange License Assign Date',
  'OneDrive License Assign Date',
  'SharePoint License Assign Date',
  'Skype For Business License Assign Date',
  'Yammer License Assign Date',
  'Teams License Assign Date',
  'Assigned Products',
];

/** The report in Microsoft's documented column order, with a byte order mark as downloads have. */
function activityCsv(tenant: FakeTenant, refreshDate: string): string {
  const rows = tenant.activity.map((row, index) => {
    // A tenant that conceals names gets an opaque ID in place of each name.
    const hidden = Buffer.from(`user-${index}`).toString('hex').toUpperCase().padEnd(32, '0');
    const upn = tenant.concealed ? hidden : row.userPrincipalName;
    return [
      refreshDate,
      upn,
      tenant.concealed ? hidden : upn.split('@')[0],
      row.deleted ? 'True' : 'False',
      '',
      'True',
      'True',
      'True',
      'False',
      'False',
      'True',
      row.exchange ?? '',
      row.oneDrive ?? '',
      row.sharePoint ?? '',
      '',
      '',
      row.teams ?? '',
      '2026-01-01',
      '2026-01-01',
      '2026-01-01',
      '',
      '',
      '2026-01-01',
      '"Microsoft 365 E3+Microsoft Teams, Exploratory"',
    ].join(',');
  });
  return `\uFEFF${[ACTIVITY_COLUMNS.join(','), ...rows].join('\r\n')}\r\n`;
}

/** A Graph user with licenses. `group` marks a license inherited from that group (AT-009). */
export function user(
  id: string,
  name: string,
  licenses: {
    skuId: string;
    group?: string;
    state?: string;
    error?: string;
    // Service plans turned off in this assignment (OPT-005).
    disabledPlans?: string[];
  }[] = [],
  accountEnabled = true,
) {
  return {
    id,
    userPrincipalName: `${name.toLowerCase().replace(/\s+/g, '.')}@contoso.example`,
    displayName: name,
    accountEnabled,
    assignedLicenses: [...new Set(licenses.map((l) => l.skuId))].map((skuId) => ({
      skuId,
      disabledPlans: licenses.find((l) => l.skuId === skuId && !l.group)?.disabledPlans ?? [],
    })),
    licenseAssignmentStates: licenses.map((l) => ({
      skuId: l.skuId,
      assignedByGroup: l.group ?? null,
      state: l.state ?? 'Active',
      error: l.error ?? 'None',
      disabledPlans: l.disabledPlans ?? [],
      lastUpdatedDateTime: '2026-11-01T00:00:00Z',
    })),
  };
}

/** A companySubscription in the shape Graph documents, with sensible defaults. */
export function subscription(
  id: string,
  skuId: string,
  skuPartNumber: string,
  options: {
    totalLicenses?: number;
    status?: string;
    isTrial?: boolean;
    nextLifecycleDateTime?: string | null;
  } = {},
) {
  return {
    createdDateTime: '2026-03-01T00:00:00Z',
    commerceSubscriptionId: `commerce-${id.slice(0, 8)}`,
    id,
    isTrial: options.isTrial ?? false,
    nextLifecycleDateTime:
      options.nextLifecycleDateTime === undefined
        ? '2027-03-01T00:00:00Z'
        : options.nextLifecycleDateTime,
    serviceStatus: [],
    skuId,
    skuPartNumber,
    status: options.status ?? 'Enabled',
    totalLicenses: options.totalLicenses ?? 10,
    ownerId: 'fe04f19f-d924-42b7-9dee-edf4e3fab7f6',
    ownerTenantId: '331af819-4e0b-49f7-a6bf-14e1165ad3a0',
    ownerType: 'User',
  };
}

/** A subscribedSku in the shape Graph documents, with sensible defaults. */
export function sku(
  skuId: string,
  skuPartNumber: string,
  units: { enabled?: number; consumed?: number; warning?: number; suspended?: number } = {},
  // The product's features: [servicePlanId, servicePlanName], each a per-user plan.
  plans: [string, string][] = [],
) {
  return {
    accountName: 'Sample account',
    appliesTo: 'User',
    capabilityStatus: 'Enabled',
    consumedUnits: units.consumed ?? 0,
    id: `tenant_${skuId}`,
    prepaidUnits: {
      enabled: units.enabled ?? 0,
      lockedOut: 0,
      suspended: units.suspended ?? 0,
      warning: units.warning ?? 0,
    },
    servicePlans: plans.map(([servicePlanId, servicePlanName]) => ({
      servicePlanId,
      servicePlanName,
      provisioningStatus: 'Success',
      appliesTo: 'User',
    })),
    skuId,
    skuPartNumber,
    subscriptionIds: [],
  };
}
