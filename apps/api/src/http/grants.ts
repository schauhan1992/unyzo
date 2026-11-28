import { permissionsForGrant, type Permission } from '@unyzo/authorization';
import {
  trustGrantedTenantContext,
  withTenantTransaction,
  withUserTransaction,
  type TrustedTenantContext,
} from '@unyzo/tenancy';
import type pg from 'pg';

/**
 * Evaluating a partner's grants (ADR-024), shared by the access guard and the portfolio (ADR-025),
 * so both decide alike. A grant counts only while its person, both organizations and the
 * relationship are active, and it isn't revoked or expired. Nothing is cached.
 */

export interface LiveGrant {
  id: string;
  customerOrganizationId: string;
  customerName: string;
  partnerOrganizationId: string;
  partnerName: string;
  validUntil: Date;
}

/**
 * The live grants naming this person, read as the user: row-level security shows a person only
 * their own. One per customer (the latest-ending), optionally for one customer only.
 */
export function findLiveGrants(
  pool: pg.Pool,
  userId: string,
  options: { customerOrganizationId?: string; limit?: number } = {},
): Promise<LiveGrant[]> {
  return withUserTransaction(pool, userId, async (_db, client) => {
    const { rows } = await client.query<{
      id: string;
      customer_org_id: string;
      customer_name: string;
      provider_org_id: string;
      provider_name: string;
      valid_until: Date;
    }>(
      `SELECT DISTINCT ON (g.customer_org_id) g.id, g.customer_org_id, customer.name AS customer_name,
              g.provider_org_id, provider.name AS provider_name, g.valid_until
       FROM access_grants g
       JOIN organization_members m
         ON m.id = g.principal_membership_id AND m.organization_id = g.provider_org_id
       JOIN organizations provider ON provider.id = g.provider_org_id
       JOIN organizations customer ON customer.id = g.customer_org_id
       WHERE m.user_id = $1 AND m.status = 'ACTIVE'
         AND provider.status = 'ACTIVE' AND customer.status = 'ACTIVE'
         AND g.revoked_at IS NULL AND g.valid_until > now()
         AND ($2::uuid IS NULL OR g.customer_org_id = $2)
       ORDER BY g.customer_org_id, g.valid_until DESC, g.id
       LIMIT $3`,
      [userId, options.customerOrganizationId ?? null, options.limit ?? 1000],
    );
    return rows.map((row) => ({
      id: row.id,
      customerOrganizationId: row.customer_org_id,
      customerName: row.customer_name,
      partnerOrganizationId: row.provider_org_id,
      partnerName: row.provider_name,
      validUntil: row.valid_until,
    }));
  });
}

/** The tenant context for acting through a grant: the customer's, carrying the grant. */
export function grantedTenant(userId: string, grant: LiveGrant): TrustedTenantContext {
  return trustGrantedTenantContext(grant.customerOrganizationId, userId, {
    id: grant.id,
    providerOrganizationId: grant.partnerOrganizationId,
  });
}

/**
 * Inside the customer's own transaction: the grant is still live and its relationship active, read
 * again here because a person can't see relationships. Returns its permissions, or null.
 */
export async function liveGrantPermissions(
  client: pg.PoolClient,
  tenant: TrustedTenantContext,
): Promise<Set<Permission> | null> {
  if (!tenant.grant) return null;
  const { rows } = await client.query<{ actions: string[] }>(
    `SELECT g.actions
     FROM access_grants g
     JOIN organization_relationships r
       ON r.id = g.relationship_id AND r.provider_org_id = g.provider_org_id
      AND r.customer_org_id = g.customer_org_id
     WHERE g.id = $1 AND g.customer_org_id = $2 AND r.status = 'ACTIVE'
       AND g.revoked_at IS NULL AND g.valid_until > now()`,
    [tenant.grant.id, tenant.organizationId],
  );
  const actions = rows[0]?.actions;
  return actions ? permissionsForGrant(actions) : null;
}

/** The same check in its own transaction, for the access guard. */
export function checkGrantAsCustomer(
  pool: pg.Pool,
  tenant: TrustedTenantContext,
): Promise<Set<Permission> | null> {
  return withTenantTransaction(pool, tenant, (_db, client) => liveGrantPermissions(client, tenant));
}
