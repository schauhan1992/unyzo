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
}

/**
 * Stands in for Microsoft's token endpoint and Graph, with the documented shapes. It proves Unyzo's
 * own logic. Real behaviour is confirmed in the live session (plan section 9).
 */
export class FakeMicrosoft {
  readonly tenants = new Map<string, FakeTenant>();
  private readonly tokenTenants = new Map<string, string>();
  /** Graph responses to send before normal handling, such as throttling. */
  readonly queued: (() => Response | Promise<Response>)[] = [];
  tokenEndpointDown = false;
  tokenRequests = 0;
  graphRequests: string[] = [];

  consent(tenantId: string, permissions: readonly Permission[] = INVENTORY_PERMISSIONS): void {
    const skus = this.tenants.get(tenantId)?.skus ?? [];
    this.tenants.set(tenantId, { consented: true, permissions: new Set(permissions), skus });
  }

  setSkus(tenantId: string, skus: unknown[]): void {
    const tenant = this.tenants.get(tenantId);
    if (!tenant) throw new Error(`Unknown fake tenant ${tenantId}`);
    tenant.skus = skus;
  }

  revoke(tenantId: string): void {
    const skus = this.tenants.get(tenantId)?.skus ?? [];
    this.tenants.set(tenantId, { consented: false, permissions: new Set(), skus });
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
    return Response.json({ token_type: 'Bearer', expires_in: 3599, access_token: token });
  }

  private async graph(url: string, init: RequestInit | undefined): Promise<Response> {
    const path = url.slice(GRAPH_BASE.length);
    this.graphRequests.push(path);
    const queued = this.queued.shift();
    if (queued) return await queued();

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
    if (!tenant.permissions.has(needs)) {
      return Response.json({ error: { code: 'Authorization_RequestDenied' } }, { status: 403 });
    }
    return Response.json({ value: needs === 'LicenseAssignment.Read.All' ? tenant.skus : [] });
  }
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
