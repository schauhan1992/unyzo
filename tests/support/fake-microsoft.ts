import { randomUUID } from 'node:crypto';
import { GRAPH_BASE, INVENTORY_PERMISSIONS, type FetchLike } from '@unyzo/microsoft-graph';

export const INVENTORY_CLIENT_ID = '22222222-2222-4222-8222-222222222222';
export const INVENTORY_CLIENT_SECRET = 'fake-inventory-secret-for-tests';
const TOKEN_URL = /^https:\/\/login\.microsoftonline\.com\/([0-9a-f-]{36})\/oauth2\/v2\.0\/token$/;

type Permission = (typeof INVENTORY_PERMISSIONS)[number];

interface FakeTenant {
  consented: boolean;
  permissions: Set<Permission>;
  /** What GET /subscribedSkus returns for this tenant. */
  skus: unknown[];
  /** What GET /users pages through for this tenant. */
  users: unknown[];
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

  consent(tenantId: string, permissions: readonly Permission[] = INVENTORY_PERMISSIONS): void {
    const existing = this.tenants.get(tenantId);
    this.tenants.set(tenantId, {
      consented: true,
      permissions: new Set(permissions),
      skus: existing?.skus ?? [],
      users: existing?.users ?? [],
    });
  }

  setSkus(tenantId: string, skus: unknown[]): void {
    this.tenant(tenantId).skus = skus;
  }

  setUsers(tenantId: string, users: unknown[]): void {
    this.tenant(tenantId).users = users;
  }

  revoke(tenantId: string): void {
    const existing = this.tenants.get(tenantId);
    this.tenants.set(tenantId, {
      consented: false,
      permissions: new Set(),
      skus: existing?.skus ?? [],
      users: existing?.users ?? [],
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
    throw new Error(`Unexpected request to ${url}`);
  };

  private token(tenantId: string, init: RequestInit | undefined): Response {
    this.tokenRequests += 1;
    if (this.tokenEndpointDown) return new Response('', { status: 503 });
    const form = new URLSearchParams(String(init?.body));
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

  private async graph(url: string, init: RequestInit | undefined): Promise<Response> {
    const path = url.slice(GRAPH_BASE.length);
    this.graphRequests.push(path);
    const queued = this.queued.shift();
    if (queued) return await queued();
    const replaced = this.intercept ? await this.intercept(path) : undefined;
    if (replaced) return replaced;

    const authorization = new Headers(init?.headers).get('authorization') ?? '';
    const tenantId = this.tokenTenants.get(authorization.replace(/^Bearer /, ''));
    const tenant = tenantId ? this.tenants.get(tenantId) : undefined;
    if (!tenant?.consented)
      return Response.json({ error: { code: 'InvalidAuthenticationToken' } }, { status: 401 });

    const needs: Permission | null = path.startsWith('/subscribedSkus')
      ? 'LicenseAssignment.Read.All'
      : path.startsWith('/users')
        ? 'User.Read.All'
        : null;
    if (!needs) return Response.json({ error: { code: 'NotFound' } }, { status: 404 });
    const granted = this.tokenPermissions.get(authorization.replace(/^Bearer /, ''));
    if (!tenant.permissions.has(needs) || !granted?.has(needs)) {
      return Response.json({ error: { code: 'Authorization_RequestDenied' } }, { status: 403 });
    }
    if (needs === 'LicenseAssignment.Read.All') return Response.json({ value: tenant.skus });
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

/** A Graph user with licenses. `group` marks a license inherited from that group (AT-009). */
export function user(
  id: string,
  name: string,
  licenses: { skuId: string; group?: string; state?: string; error?: string }[] = [],
  accountEnabled = true,
) {
  return {
    id,
    userPrincipalName: `${name.toLowerCase().replace(/\s+/g, '.')}@contoso.example`,
    displayName: name,
    accountEnabled,
    assignedLicenses: [...new Set(licenses.map((l) => l.skuId))].map((skuId) => ({
      skuId,
      disabledPlans: [],
    })),
    licenseAssignmentStates: licenses.map((l) => ({
      skuId: l.skuId,
      assignedByGroup: l.group ?? null,
      state: l.state ?? 'Active',
      error: l.error ?? 'None',
      disabledPlans: [],
      lastUpdatedDateTime: '2026-11-01T00:00:00Z',
    })),
  };
}

/** A subscribedSku in the shape Graph documents, with sensible defaults. */
export function sku(
  skuId: string,
  skuPartNumber: string,
  units: { enabled?: number; consumed?: number; warning?: number; suspended?: number } = {},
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
    servicePlans: [],
    skuId,
    skuPartNumber,
    subscriptionIds: [],
  };
}
