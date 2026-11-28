/**
 * Microsoft Graph access with application permissions (ADR-009, ADR-026). Tokens are short-lived,
 * held in memory only, and obtained per tenant with Unyzo's own app credential.
 */
const LOGIN_HOST = 'https://login.microsoftonline.com';
export const GRAPH_BASE = 'https://graph.microsoft.com/v1.0';
const GRAPH_SCOPE = 'https://graph.microsoft.com/.default';
const TENANT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Every Microsoft Graph application permission Unyzo uses, by capability (ADR-023, PRD 6.2: "maintain
 * permission manifest per capability"). Each names the app registration that requests it, so consent
 * screens, checks and documentation come from one list, and nothing is requested "just in case"
 * (DON'T 04).
 *
 * - `inventory`: the read-only app every connected tenant consents to (ADR-009).
 * - `actions`: the separate write app (Phase 3 decision D22), consented on its own by a customer that
 *   wants Unyzo to change licenses. Slice 4 only reads its token's permissions (ADR-026).
 */
export const CAPABILITIES = {
  inventory: {
    app: 'inventory',
    required: true,
    permissions: ['LicenseAssignment.Read.All', 'User.Read.All'],
    purpose: 'Read licenses, users and their assignments',
  },
  // Without it, connecting and inventory still work, and activity is reported as missing a
  // permission rather than guessed (Phase 2 plan D9).
  activity: {
    app: 'inventory',
    required: false,
    permissions: ['Reports.Read.All'],
    purpose: 'Read Microsoft 365 usage reports, for inactive and mail-only users',
  },
  // Without it, inventory still works, and subscriptions are reported as missing a permission (D10).
  subscriptions: {
    app: 'inventory',
    required: false,
    permissions: ['Organization.Read.All'],
    purpose: 'Read subscriptions and their renewal dates',
  },
  licenseWrite: {
    app: 'actions',
    required: false,
    permissions: ['LicenseAssignment.ReadWrite.All'],
    purpose: 'Assign and remove licenses, only for actions a person approved',
  },
  // Offboarding (ADR-029): block a leaver's sign-in and end their sessions, once approved. Updating
  // accountEnabled needs User.Read.All alongside, in the same app.
  offboarding: {
    app: 'actions',
    required: false,
    permissions: ['User.EnableDisableAccount.All', 'User.RevokeSessions.All', 'User.Read.All'],
    purpose:
      'Block a leaver’s sign-in and end their sessions, only for offboarding a person approved',
  },
} as const satisfies Record<
  string,
  {
    app: 'inventory' | 'actions';
    required: boolean;
    permissions: readonly string[];
    purpose: string;
  }
>;
export type Capability = keyof typeof CAPABILITIES;

/** Exactly what the inventory app needs. Nothing that can change a tenant (PRD DON'T 04). */
export const INVENTORY_PERMISSIONS = CAPABILITIES.inventory.permissions;
export const ACTIVITY_PERMISSION = CAPABILITIES.activity.permissions[0];
export const SUBSCRIPTIONS_PERMISSION = CAPABILITIES.subscriptions.permissions[0];

/** Everything the inventory app registration requests: read only. */
export const REQUESTED_PERMISSIONS = [
  ...CAPABILITIES.inventory.permissions,
  ...CAPABILITIES.activity.permissions,
  ...CAPABILITIES.subscriptions.permissions,
] as const;

/** Everything the separate actions app requests (D22): license changes, then offboarding. */
export const ACTIONS_APP_PERMISSIONS = [
  ...CAPABILITIES.licenseWrite.permissions,
  ...CAPABILITIES.offboarding.permissions,
] as const;
export const OFFBOARDING_PERMISSIONS = CAPABILITIES.offboarding.permissions;

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface AppCredentials {
  clientId: string;
  clientSecret: string;
}

/**
 * What went wrong, without Microsoft's error text, which can contain tenant details.
 * - `not_consented`: the tenant has not granted Unyzo access, or has removed it.
 * - `forbidden`: access is granted, but not a permission this call needs.
 * - `throttled`: still throttled after the allowed retries.
 * - `unavailable`: Microsoft failed or could not be reached.
 * - `misconfigured`: Unyzo's own app credential was rejected.
 * - `invalid_response`: Microsoft answered with something unexpected.
 * - `rejected`: a write Microsoft refused, so it wasn't applied. `code` is Microsoft's error code.
 * - `unknown`: a write whose outcome isn't known (no answer, a timeout or a server error). It may or
 *   may not have been applied: read before doing anything else (AT-015).
 */
export type MicrosoftErrorKind =
  | 'not_consented'
  | 'forbidden'
  | 'throttled'
  | 'unavailable'
  | 'misconfigured'
  | 'invalid_response'
  | 'rejected'
  | 'unknown';

/** Microsoft's error codes are identifiers. Anything else is replaced, as it could carry details. */
const ERROR_CODE = /^[A-Za-z_]{1,80}$/;

export class MicrosoftError extends Error {
  constructor(
    readonly kind: MicrosoftErrorKind,
    readonly code: string | null = null,
  ) {
    super(`Microsoft request failed: ${kind}`);
  }
}

export function isTenantId(value: string): boolean {
  return TENANT_ID.test(value);
}

export function buildAdminConsentUrl(input: {
  clientId: string;
  redirectUri: string;
  state: string;
}): string {
  const url = new URL(`${LOGIN_HOST}/organizations/v2.0/adminconsent`);
  url.search = new URLSearchParams({
    client_id: input.clientId,
    scope: GRAPH_SCOPE,
    redirect_uri: input.redirectUri,
    state: input.state,
  }).toString();
  return url.toString();
}

/** Seconds or an HTTP date, as Graph may send either. Null when absent or unreadable. */
export function parseRetryAfter(value: string | null, now: number): number | null {
  if (!value) return null;
  if (/^\d+$/.test(value.trim())) return Number(value.trim()) * 1_000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

/**
 * Turns an `@odata.nextLink` into a path for {@link GraphClient.get}. The link comes from the response
 * body, so it is only followed when it stays on Graph and on the expected resource. Anything else
 * would send Unyzo's access token to an address Microsoft didn't choose.
 */
export function pathFromNextLink(link: string, resource: string): string {
  const prefix = `${GRAPH_BASE}${resource}?`;
  if (!link.startsWith(prefix) || link.length > 4096) {
    throw new MicrosoftError('invalid_response');
  }
  let parsed: URL;
  try {
    parsed = new URL(link);
  } catch {
    throw new MicrosoftError('invalid_response');
  }
  if (parsed.origin !== new URL(GRAPH_BASE).origin || parsed.username || parsed.password) {
    throw new MicrosoftError('invalid_response');
  }
  return link.slice(GRAPH_BASE.length);
}

/** A report as large as about 250,000 users' rows. Anything bigger is refused, not read. */
const MAX_REPORT_BYTES = 100 * 1024 * 1024;

/**
 * Where Microsoft sends report downloads: `reports.office.com` in its documentation. Confirmed in a
 * live session before relying on any other host (ADR-014).
 */
const REPORT_HOSTS = ['reports.office.com'];

export function isReportDownload(location: string): boolean {
  let url: URL;
  try {
    url = new URL(location);
  } catch {
    return false;
  }
  return (
    url.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    url.port === '' &&
    REPORT_HOSTS.includes(url.hostname)
  );
}

/**
 * RFC 4180 CSV into rows of cells. Handles quoted cells with commas, quotes and line breaks, CRLF or LF
 * line ends, and a leading byte order mark. Blank lines are skipped.
 */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  const input = text.startsWith('\uFEFF') ? text.slice(1) : text;
  for (let i = 0; i < input.length; i += 1) {
    const char = input[i];
    if (quoted) {
      if (char === '"' && input[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        cell += char;
      }
    } else if (char === '"' && cell === '') {
      quoted = true;
    } else if (char === ',') {
      row.push(cell);
      cell = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && input[i + 1] === '\n') i += 1;
      row.push(cell);
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += char;
    }
  }
  if (quoted) throw new MicrosoftError('invalid_response');
  row.push(cell);
  if (row.length > 1 || row[0] !== '') rows.push(row);
  return rows;
}

export interface GraphClientOptions {
  maxAttempts?: number;
  maxWaitMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

interface CachedToken {
  token: string;
  expiresAt: number;
}

const TOKEN_REFRESH_MARGIN_MS = 60_000;

export class GraphClient {
  private readonly tokens = new Map<string, CachedToken>();
  private readonly maxAttempts: number;
  private readonly maxWaitMs: number;
  private readonly timeoutMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(
    private readonly fetchFn: FetchLike,
    private readonly credentials: AppCredentials,
    options: GraphClientOptions = {},
  ) {
    this.maxAttempts = options.maxAttempts ?? 4;
    this.maxWaitMs = options.maxWaitMs ?? 60_000;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = options.now ?? Date.now;
  }

  /** A GET to Graph for one tenant. Retries throttling and transient failures within limits. */
  async get<T>(tenantId: string, path: string): Promise<T> {
    const response = await this.authorized(tenantId, path, 'follow');
    return readJson<T>(response);
  }

  /** Like `get`, but null when Graph answers 404, such as for a user deleted since the last sync. */
  async getOptional<T>(tenantId: string, path: string): Promise<T | null> {
    const response = await this.authorized(tenantId, path, 'follow', true);
    if (response.status === 404) return null;
    return readJson<T>(response);
  }

  /**
   * A write: one POST, never repeated unless Microsoft certainly didn't apply it (ADR-027).
   * - Throttled (429) or a token refused before the call ran: tried again within limits.
   * - Refused (other 4xx): `rejected`, with Microsoft's error code.
   * - No answer, a timeout or a 5xx: `unknown`. It may have been applied, so it's never repeated here:
   *   the caller reads Microsoft first (AT-015).
   */
  post<T>(tenantId: string, path: string, body: unknown): Promise<T> {
    return this.write<T>('POST', tenantId, path, body);
  }

  /** A PATCH, with the same rules as `post` (ADR-029). Microsoft answers most with no content. */
  async patch(tenantId: string, path: string, body: unknown): Promise<void> {
    await this.write<unknown>('PATCH', tenantId, path, body);
  }

  private async write<T>(
    method: 'POST' | 'PATCH',
    tenantId: string,
    path: string,
    body: unknown,
  ): Promise<T> {
    if (!isTenantId(tenantId)) throw new Error('Invalid tenant ID');
    if (!path.startsWith('/')) throw new Error('Graph paths must start with /');
    let refreshedToken = false;
    for (let attempt = 1; ; attempt += 1) {
      const token = await this.token(tenantId);
      let response: Response;
      try {
        response = await this.fetchFn(`${GRAPH_BASE}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            accept: 'application/json',
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch {
        throw new MicrosoftError('unknown');
      }
      if (response.status === 204) return undefined as T;
      if (response.ok) return readJson<T>(response);
      if ((response.status === 401 || response.status === 403) && !refreshedToken) {
        this.tokens.delete(tenantId);
        refreshedToken = true;
        continue;
      }
      if (response.status === 401) throw new MicrosoftError('not_consented');
      if (response.status === 403) throw new MicrosoftError('forbidden');
      if (response.status === 429) {
        if (attempt >= this.maxAttempts) throw new MicrosoftError('throttled');
        const suggested = parseRetryAfter(response.headers.get('retry-after'), this.now());
        await this.sleep(Math.min(suggested ?? 1_000 * 2 ** (attempt - 1), this.maxWaitMs));
        continue;
      }
      if (response.status >= 500) throw new MicrosoftError('unknown');
      const error = (await response.json().catch(() => null)) as {
        error?: { code?: unknown };
      } | null;
      const code = error?.error?.code;
      throw new MicrosoftError(
        'rejected',
        typeof code === 'string' && ERROR_CODE.test(code) ? code : 'Unrecognized',
      );
    }
  }

  /**
   * The application permissions this app holds in a tenant, read from a newly issued token's `roles`
   * claim (ADR-026). Nothing is called with the token, so checking write access changes nothing. A
   * fresh token is used, since a cached one keeps the permissions it was issued with.
   */
  async grantedPermissions(tenantId: string): Promise<string[]> {
    if (!isTenantId(tenantId)) throw new Error('Invalid tenant ID');
    this.tokens.delete(tenantId);
    const token = await this.token(tenantId);
    const payload = token.split('.')[1];
    if (!payload) throw new MicrosoftError('invalid_response');
    let claims: { roles?: unknown; tid?: unknown };
    try {
      claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as typeof claims;
    } catch {
      throw new MicrosoftError('invalid_response');
    }
    // A token for another tenant would say nothing about this one.
    if (claims.tid !== tenantId) throw new MicrosoftError('invalid_response');
    if (claims.roles === undefined) return [];
    if (!Array.isArray(claims.roles) || !claims.roles.every((r) => typeof r === 'string')) {
      throw new MicrosoftError('invalid_response');
    }
    return claims.roles as string[];
  }

  /**
   * A usage report, as CSV text. Graph answers with a redirect to a short-lived, pre-authenticated
   * download link. The link is followed only to Microsoft's report hosts, over https, and without
   * Unyzo's token, which the link doesn't need and which must never reach another host.
   */
  async getReport(tenantId: string, path: string): Promise<string> {
    const redirect = await this.authorized(tenantId, path, 'manual');
    const location = redirect.status === 302 ? redirect.headers.get('location') : null;
    if (!location || !isReportDownload(location)) throw new MicrosoftError('invalid_response');
    const download = await this.send(location, { headers: { accept: 'text/csv' } });
    if (!download.ok) {
      throw new MicrosoftError(download.status >= 500 ? 'unavailable' : 'invalid_response');
    }
    const length = Number(download.headers.get('content-length') ?? 0);
    if (length > MAX_REPORT_BYTES) throw new MicrosoftError('invalid_response');
    const text = await download.text();
    if (text.length > MAX_REPORT_BYTES) throw new MicrosoftError('invalid_response');
    return text;
  }

  /** Sends an authorized GET, refreshing the token and retrying within limits. */
  private async authorized(
    tenantId: string,
    path: string,
    redirect: 'follow' | 'manual',
    allowNotFound = false,
  ): Promise<Response> {
    if (!isTenantId(tenantId)) throw new Error('Invalid tenant ID');
    if (!path.startsWith('/')) throw new Error('Graph paths must start with /');

    let refreshedToken = false;
    for (let attempt = 1; ; attempt += 1) {
      const token = await this.token(tenantId);
      const response = await this.send(`${GRAPH_BASE}${path}`, {
        headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
        redirect,
      });

      if (response.ok || (redirect === 'manual' && response.status === 302)) return response;
      if (allowNotFound && response.status === 404) return response;
      if (response.status === 401 && !refreshedToken) {
        // The cached token may have been invalidated early. Get a fresh one, once.
        this.tokens.delete(tenantId);
        refreshedToken = true;
        continue;
      }
      if (response.status === 401) throw new MicrosoftError('not_consented');
      if (response.status === 403 && !refreshedToken) {
        // A token issued just before an admin approved a permission doesn't carry it, and Microsoft
        // can take minutes to catch up. Without this, a cached token would keep failing for an hour.
        this.tokens.delete(tenantId);
        refreshedToken = true;
        continue;
      }
      if (response.status === 403) throw new MicrosoftError('forbidden');

      const retryable = response.status === 429 || response.status >= 500;
      if (!retryable) throw new MicrosoftError('invalid_response');
      if (attempt >= this.maxAttempts) {
        throw new MicrosoftError(response.status === 429 ? 'throttled' : 'unavailable');
      }
      const suggested = parseRetryAfter(response.headers.get('retry-after'), this.now());
      const backoff = 1_000 * 2 ** (attempt - 1);
      await this.sleep(Math.min(suggested ?? backoff, this.maxWaitMs));
    }
  }

  private async token(tenantId: string): Promise<string> {
    const cached = this.tokens.get(tenantId);
    if (cached && cached.expiresAt - TOKEN_REFRESH_MARGIN_MS > this.now()) return cached.token;

    const response = await this.send(`${LOGIN_HOST}/${tenantId}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: this.credentials.clientId,
        client_secret: this.credentials.clientSecret,
        grant_type: 'client_credentials',
        scope: GRAPH_SCOPE,
      }).toString(),
    });
    const body = (await response.json().catch(() => null)) as {
      access_token?: unknown;
      expires_in?: unknown;
      error?: unknown;
    } | null;

    if (!response.ok) {
      if (response.status >= 500) throw new MicrosoftError('unavailable');
      if (body?.error === 'invalid_client') throw new MicrosoftError('misconfigured');
      throw new MicrosoftError('not_consented');
    }
    if (typeof body?.access_token !== 'string' || typeof body.expires_in !== 'number') {
      throw new MicrosoftError('invalid_response');
    }
    this.tokens.set(tenantId, {
      token: body.access_token,
      expiresAt: this.now() + body.expires_in * 1_000,
    });
    return body.access_token;
  }

  private async send(url: string, init: RequestInit): Promise<Response> {
    try {
      return await this.fetchFn(url, { ...init, signal: AbortSignal.timeout(this.timeoutMs) });
    } catch {
      throw new MicrosoftError('unavailable');
    }
  }
}

/**
 * Proves a tenant granted both inventory permissions, with the smallest reads that need each one.
 * Returns which permission is missing, if any.
 */
export async function verifyInventoryAccess(
  client: GraphClient,
  tenantId: string,
): Promise<{ missing: (typeof INVENTORY_PERMISSIONS)[number] | null }> {
  const checks = [
    ['LicenseAssignment.Read.All', '/subscribedSkus?$select=skuId'],
    ['User.Read.All', '/users?$top=1&$select=id'],
  ] as const;
  for (const [permission, path] of checks) {
    try {
      await client.get(tenantId, path);
    } catch (error) {
      if (error instanceof MicrosoftError && error.kind === 'forbidden')
        return { missing: permission };
      throw error;
    }
  }
  return { missing: null };
}

async function readJson<T>(response: Response): Promise<T> {
  try {
    return (await response.json()) as T;
  } catch {
    throw new MicrosoftError('invalid_response');
  }
}

/** One license a user holds, and where from: directly, or from a group (AT-009). */
export interface LiveLicense {
  skuId: string;
  assignedByGroup: string | null;
}

/** What a dry run reads about one user now (ADR-026). */
export interface LiveUser {
  accountEnabled: boolean | null;
  usageLocation: string | null;
  licenses: LiveLicense[];
}

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * A user's licenses as Microsoft holds them now, with the read-only app. Null when the user no
 * longer exists. Anything unexpected is refused rather than guessed.
 */
export async function readLiveUser(
  client: GraphClient,
  tenantId: string,
  userId: string,
): Promise<LiveUser | null> {
  if (!ID.test(userId)) throw new Error('Invalid user ID');
  const body = await client.getOptional<{
    accountEnabled?: unknown;
    usageLocation?: unknown;
    licenseAssignmentStates?: unknown;
  }>(
    tenantId,
    `/users/${userId}?$select=id,accountEnabled,usageLocation,assignedLicenses,licenseAssignmentStates`,
  );
  if (!body) return null;
  if (!Array.isArray(body.licenseAssignmentStates)) throw new MicrosoftError('invalid_response');
  const licenses = body.licenseAssignmentStates.map((state: unknown) => {
    const s = state as { skuId?: unknown; assignedByGroup?: unknown };
    const skuId = typeof s.skuId === 'string' ? s.skuId.toLowerCase() : '';
    const group = s.assignedByGroup;
    if (!ID.test(skuId) || (group !== null && group !== undefined && typeof group !== 'string')) {
      throw new MicrosoftError('invalid_response');
    }
    return { skuId, assignedByGroup: typeof group === 'string' ? group.toLowerCase() : null };
  });
  return {
    accountEnabled: typeof body.accountEnabled === 'boolean' ? body.accountEnabled : null,
    usageLocation:
      typeof body.usageLocation === 'string' && body.usageLocation !== ''
        ? body.usageLocation
        : null,
    licenses,
  };
}

/** Seats per license in the tenant now: what's bought and enabled, and how many are in use. */
export async function readLiveSeats(
  client: GraphClient,
  tenantId: string,
): Promise<Map<string, { enabled: number; consumed: number }>> {
  const body = await client.get<{ value?: unknown }>(
    tenantId,
    '/subscribedSkus?$select=skuId,prepaidUnits,consumedUnits',
  );
  if (!Array.isArray(body.value)) throw new MicrosoftError('invalid_response');
  const seats = new Map<string, { enabled: number; consumed: number }>();
  for (const item of body.value as {
    skuId?: unknown;
    consumedUnits?: unknown;
    prepaidUnits?: { enabled?: unknown };
  }[]) {
    const skuId = typeof item.skuId === 'string' ? item.skuId.toLowerCase() : '';
    const enabled = item.prepaidUnits?.enabled;
    if (!ID.test(skuId) || typeof enabled !== 'number' || typeof item.consumedUnits !== 'number') {
      throw new MicrosoftError('invalid_response');
    }
    seats.set(skuId, { enabled, consumed: item.consumedUnits });
  }
  return seats;
}

/**
 * Microsoft's one call for a user's license change (ADR-027): adding and removing together, so a swap
 * can't half-apply. With the actions app only. An added license gets all its service plans.
 */
export async function assignLicense(
  client: GraphClient,
  tenantId: string,
  userId: string,
  change: { add: string | null; remove: readonly string[] },
): Promise<void> {
  if (!ID.test(userId)) throw new Error('Invalid user ID');
  for (const sku of [...change.remove, ...(change.add ? [change.add] : [])]) {
    if (!ID.test(sku)) throw new Error('Invalid license ID');
  }
  await client.post(tenantId, `/users/${userId}/assignLicense`, {
    addLicenses: change.add ? [{ skuId: change.add, disabledPlans: [] }] : [],
    removeLicenses: [...change.remove],
  });
}

/** What offboarding reads back about a leaver (ADR-029). Null when the user no longer exists. */
export interface SignInState {
  accountEnabled: boolean | null;
  /** Sessions issued before this are revoked. */
  sessionsValidFrom: string | null;
}

export async function readSignInState(
  client: GraphClient,
  tenantId: string,
  userId: string,
): Promise<SignInState | null> {
  if (!ID.test(userId)) throw new Error('Invalid user ID');
  const body = await client.getOptional<{
    accountEnabled?: unknown;
    signInSessionsValidFromDateTime?: unknown;
  }>(tenantId, `/users/${userId}?$select=id,accountEnabled,signInSessionsValidFromDateTime`);
  if (!body) return null;
  const since = body.signInSessionsValidFromDateTime;
  if (since !== undefined && since !== null && typeof since !== 'string') {
    throw new MicrosoftError('invalid_response');
  }
  return {
    accountEnabled: typeof body.accountEnabled === 'boolean' ? body.accountEnabled : null,
    sessionsValidFrom: typeof since === 'string' ? since : null,
  };
}

/** Blocks sign-in, with the actions app (ADR-029). Repeating it changes nothing. */
export async function blockSignIn(client: GraphClient, tenantId: string, userId: string) {
  if (!ID.test(userId)) throw new Error('Invalid user ID');
  await client.patch(tenantId, `/users/${userId}`, { accountEnabled: false });
}

/** Ends every session, with the actions app (ADR-029). Repeating it only ends them again. */
export async function revokeSessions(client: GraphClient, tenantId: string, userId: string) {
  if (!ID.test(userId)) throw new Error('Invalid user ID');
  await client.post(tenantId, `/users/${userId}/revokeSignInSessions`, {});
}
