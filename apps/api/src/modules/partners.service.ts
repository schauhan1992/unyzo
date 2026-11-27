import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { recordAllowed } from '@unyzo/auditing';
import { isGrantable, type GrantablePermission } from '@unyzo/authorization';
import { withTenantTransaction, type TrustedTenantContext } from '@unyzo/tenancy';
import type pg from 'pg';
import { ApiError } from '../http/errors.js';
import { PG_POOL } from '../tokens.js';

/** D27: an invitation code lasts 7 days. D29: a grant at most a year. */
const INVITATION_DAYS = 7;
const MAX_GRANT_DAYS = 365;
const DAY_MS = 86_400_000;

/** A code a person can read out or paste: 20 characters from an unambiguous alphabet. */
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function newCode(): string {
  const bytes = randomBytes(20);
  let code = '';
  for (const byte of bytes) code += CODE_ALPHABET[byte % CODE_ALPHABET.length];
  return `${code.slice(0, 5)}-${code.slice(5, 10)}-${code.slice(10, 15)}-${code.slice(15)}`;
}
/** Codes are compared without dashes or case, and only their hash is stored. */
function hashCode(code: string): string {
  return createHash('sha256').update(code.replaceAll('-', '').toUpperCase()).digest('hex');
}

type Status = 'PENDING' | 'ACTIVE' | 'REVOKED';

interface RelationshipRow {
  id: string;
  type: 'MSP' | 'RESELLER' | 'DISTRIBUTOR';
  status: Status;
  provider_org_id: string;
  customer_org_id: string;
  provider_name: string;
  customer_name: string;
  created_at: Date;
  updated_at: Date;
}

interface GrantRow {
  id: string;
  relationship_id: string;
  principal_membership_id: string;
  actions: string[];
  valid_until: Date;
  revoked_at: Date | null;
  created_at: Date;
  updated_at: Date;
  display_name: string | null;
  email: string | null;
}

const RELATIONSHIP_COLUMNS = `r.id, r.type, r.status, r.provider_org_id, r.customer_org_id,
  p.name AS provider_name, c.name AS customer_name, r.created_at, r.updated_at`;
const RELATIONSHIP_FROM = `FROM organization_relationships r
  JOIN organizations p ON p.id = r.provider_org_id
  JOIN organizations c ON c.id = r.customer_org_id`;

const GRANT_COLUMNS = `g.id, g.relationship_id, g.principal_membership_id, g.actions, g.valid_until,
  g.revoked_at, g.created_at, g.updated_at, u.display_name, u.email`;
const GRANT_FROM = `FROM access_grants g
  LEFT JOIN organization_members m ON m.id = g.principal_membership_id
  LEFT JOIN users u ON u.id = m.user_id`;

/**
 * Partners and grants (ADR-024). A customer invites with a code, approves the partner, and grants
 * named staff read and propose permissions for a limited time. Row-level security keeps each side
 * to its own relationships; the access guard evaluates grants on every request.
 */
@Injectable()
export class PartnersService {
  constructor(@Inject(PG_POOL) private readonly pool: pg.Pool) {}

  createInvitation(tenant: TrustedTenantContext, correlationId: string) {
    return withTenantTransaction(this.pool, tenant, async (db, client) => {
      await this.requireType(client, tenant, 'CUSTOMER');
      const code = newCode();
      const { rows } = await client.query<{
        id: string;
        created_at: Date;
        expires_at: Date;
      }>(
        `INSERT INTO partner_invitations (id, customer_org_id, code_hash, created_by_user_id,
           expires_at)
         VALUES ($1, $2, $3, $4, now() + make_interval(days => $5))
         RETURNING id, created_at, expires_at`,
        [randomUUID(), tenant.organizationId, hashCode(code), tenant.userId, INVITATION_DAYS],
      );
      const row = rows[0];
      if (!row) throw new Error('Invitation was not saved');
      await recordAllowed(db, tenant, {
        action: 'partner.invitation_created',
        correlationId,
        targetType: 'partner_invitation',
        targetId: row.id,
        // Never the code itself.
        metadata: { expiresAt: row.expires_at.toISOString() },
      });
      return {
        id: row.id,
        code,
        createdAt: row.created_at,
        expiresAt: row.expires_at,
        usedAt: null,
      };
    });
  }

  listInvitations(tenant: TrustedTenantContext) {
    return withTenantTransaction(this.pool, tenant, async (_db, client) => {
      const { rows } = await client.query<{
        id: string;
        created_at: Date;
        expires_at: Date;
        used_at: Date | null;
      }>(
        `SELECT id, created_at, expires_at, used_at FROM partner_invitations
         WHERE customer_org_id = $1 ORDER BY created_at DESC, id LIMIT 50`,
        [tenant.organizationId],
      );
      return {
        data: rows.map((row) => ({
          id: row.id,
          createdAt: row.created_at,
          expiresAt: row.expires_at,
          usedAt: row.used_at,
        })),
      };
    });
  }

  /**
   * A partner presents a customer's code. The invitation is found only through the code's hash,
   * used once, and the relationship starts pending: the customer still approves (D27).
   */
  requestRelationship(tenant: TrustedTenantContext, code: string, correlationId: string) {
    return withTenantTransaction(this.pool, tenant, async (db, client) => {
      const partnerType = await this.requireType(client, tenant, 'PARTNER');
      await client.query("SELECT set_config('app.invitation_code_hash', $1, true)", [
        hashCode(code),
      ]);
      const { rows: found } = await client.query<{ id: string; customer_org_id: string }>(
        `SELECT id, customer_org_id FROM partner_invitations
         WHERE code_hash = $1 AND used_at IS NULL AND expires_at > now()
         FOR UPDATE`,
        [hashCode(code)],
      );
      const invitation = found[0];
      if (!invitation || invitation.customer_org_id === tenant.organizationId) {
        throw new ApiError(404, 'INVITATION_INVALID', 'This code is unknown, used or expired.');
      }
      const id = randomUUID();
      try {
        await client.query(
          `INSERT INTO organization_relationships (id, provider_org_id, customer_org_id, type, status)
           VALUES ($1, $2, $3, $4, 'PENDING')`,
          [id, tenant.organizationId, invitation.customer_org_id, partnerType],
        );
      } catch (error) {
        if ((error as { code?: string }).code === '23505') {
          throw new ApiError(
            409,
            'RELATIONSHIP_EXISTS',
            'You already have a pending or active relationship with this customer.',
          );
        }
        throw error;
      }
      await client.query(
        'UPDATE partner_invitations SET used_at = now(), relationship_id = $2 WHERE id = $1',
        [invitation.id, id],
      );
      // Unset now: the code's access shouldn't outlast its use.
      await client.query("SELECT set_config('app.invitation_code_hash', '', true)");
      await recordAllowed(db, tenant, {
        action: 'partner.relationship_requested',
        correlationId,
        targetType: 'relationship',
        targetId: id,
        metadata: { customerOrganizationId: invitation.customer_org_id },
      });
      return this.relationship(client, tenant, id);
    });
  }

  listRelationships(tenant: TrustedTenantContext) {
    return withTenantTransaction(this.pool, tenant, async (_db, client) => {
      const { rows } = await client.query<RelationshipRow>(
        `SELECT ${RELATIONSHIP_COLUMNS} ${RELATIONSHIP_FROM}
         WHERE r.provider_org_id = $1 OR r.customer_org_id = $1
         ORDER BY (r.status = 'REVOKED'), r.updated_at DESC, r.id`,
        [tenant.organizationId],
      );
      return { data: rows.map((row) => toRelationshipView(row, tenant)) };
    });
  }

  /**
   * Moves a relationship on. Approve and decline are the customer's; either side may end it, which
   * revokes every grant on it in the same transaction.
   */
  decide(
    tenant: TrustedTenantContext,
    relationshipId: string,
    action: 'approve' | 'decline' | 'end',
    correlationId: string,
  ) {
    return withTenantTransaction(this.pool, tenant, async (db, client) => {
      const { rows } = await client.query<{
        status: Status;
        provider_org_id: string;
        customer_org_id: string;
      }>(
        `SELECT status, provider_org_id, customer_org_id FROM organization_relationships
         WHERE id = $1 AND (provider_org_id = $2 OR customer_org_id = $2) FOR UPDATE`,
        [relationshipId, tenant.organizationId],
      );
      const before = rows[0];
      if (!before) throw new ApiError(404, 'NOT_FOUND', 'Relationship not found');
      const isCustomer = before.customer_org_id === tenant.organizationId;
      const allowed =
        action === 'end' ? before.status !== 'REVOKED' : isCustomer && before.status === 'PENDING';
      if (!allowed) {
        throw new ApiError(
          409,
          'INVALID_TRANSITION',
          action === 'end'
            ? 'This relationship has already ended.'
            : 'Only the customer can decide, and only while the request is pending.',
        );
      }
      const to: Status = action === 'approve' ? 'ACTIVE' : 'REVOKED';
      await client.query(
        `UPDATE organization_relationships
         SET status = $2, updated_at = now(),
             decided_by_user_id = CASE WHEN $3 IN ('approve', 'decline') THEN $4::uuid
                                       ELSE decided_by_user_id END,
             ended_by_user_id = CASE WHEN $3 = 'end' THEN $4::uuid ELSE ended_by_user_id END
         WHERE id = $1`,
        [relationshipId, to, action, tenant.userId],
      );
      let revoked = 0;
      if (action === 'end') {
        const result = await client.query(
          `UPDATE access_grants SET revoked_at = now(), revoked_by_user_id = $2, updated_at = now()
           WHERE relationship_id = $1 AND revoked_at IS NULL`,
          [relationshipId, tenant.userId],
        );
        revoked = result.rowCount ?? 0;
      }
      await recordAllowed(db, tenant, {
        action: `partner.relationship_${action === 'end' ? 'ended' : `${action}d`}`,
        correlationId,
        targetType: 'relationship',
        targetId: relationshipId,
        metadata: {
          from: before.status,
          to,
          side: isCustomer ? 'CUSTOMER' : 'PARTNER',
          grantsRevoked: revoked,
        },
      });
      return this.relationship(client, tenant, relationshipId);
    });
  }

  /** The customer sees an active partner's staff, to choose whom to grant. */
  staff(tenant: TrustedTenantContext, relationshipId: string) {
    return withTenantTransaction(this.pool, tenant, async (_db, client) => {
      const providerId = await this.activeAsCustomer(client, tenant, relationshipId);
      const { rows } = await client.query<{ id: string; display_name: string; email: string }>(
        `SELECT m.id, u.display_name, u.email FROM organization_members m
         JOIN users u ON u.id = m.user_id
         WHERE m.organization_id = $1 AND m.status = 'ACTIVE'
         ORDER BY u.display_name, m.id`,
        [providerId],
      );
      return {
        data: rows.map((row) => ({
          membershipId: row.id,
          displayName: row.display_name,
          email: row.email,
        })),
      };
    });
  }

  listGrants(tenant: TrustedTenantContext, relationshipId: string) {
    return withTenantTransaction(this.pool, tenant, async (_db, client) => {
      await this.relationship(client, tenant, relationshipId);
      const { rows } = await client.query<GrantRow>(
        `SELECT ${GRANT_COLUMNS} ${GRANT_FROM}
         WHERE g.relationship_id = $1
         ORDER BY (g.revoked_at IS NOT NULL), g.valid_until DESC, g.id`,
        [relationshipId],
      );
      return { data: rows.map(toGrantView) };
    });
  }

  /** D28 and D29: read and propose only, up to a year, to an active partner's active staff member. */
  createGrant(
    tenant: TrustedTenantContext,
    relationshipId: string,
    input: { membershipId: string; permissions: string[]; validUntil: string },
    correlationId: string,
  ) {
    return withTenantTransaction(this.pool, tenant, async (db, client) => {
      const providerId = await this.activeAsCustomer(client, tenant, relationshipId);
      const permissions = checkGrant(input);
      const { rows: member } = await client.query(
        `SELECT 1 FROM organization_members
         WHERE id = $1 AND organization_id = $2 AND status = 'ACTIVE'`,
        [input.membershipId, providerId],
      );
      if (member.length === 0) {
        throw new ApiError(404, 'NOT_FOUND', 'No such staff member at this partner');
      }
      const id = randomUUID();
      await client.query(
        `INSERT INTO access_grants (id, relationship_id, provider_org_id, customer_org_id,
           principal_membership_id, actions, valid_until, granted_by_user_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          id,
          relationshipId,
          providerId,
          tenant.organizationId,
          input.membershipId,
          permissions,
          input.validUntil,
          tenant.userId,
        ],
      );
      await recordAllowed(db, tenant, {
        action: 'partner.grant_created',
        correlationId,
        targetType: 'access_grant',
        targetId: id,
        metadata: {
          relationshipId,
          partnerOrganizationId: providerId,
          membershipId: input.membershipId,
          permissions: permissions.join(','),
          validUntil: input.validUntil,
        },
      });
      return this.grant(client, id);
    });
  }

  /** The customer changes or renews a live grant, on an active relationship. */
  updateGrant(
    tenant: TrustedTenantContext,
    grantId: string,
    input: { permissions: string[]; validUntil: string },
    correlationId: string,
  ) {
    return withTenantTransaction(this.pool, tenant, async (db, client) => {
      const { rows } = await client.query<{ actions: string[]; valid_until: Date }>(
        `SELECT g.actions, g.valid_until FROM access_grants g
         JOIN organization_relationships r ON r.id = g.relationship_id
         WHERE g.id = $1 AND g.customer_org_id = $2 AND r.status = 'ACTIVE'
           AND g.revoked_at IS NULL AND g.valid_until > now()
         FOR UPDATE OF g`,
        [grantId, tenant.organizationId],
      );
      const before = rows[0];
      if (!before) throw new ApiError(404, 'NOT_FOUND', 'No such live grant from this customer');
      const permissions = checkGrant(input);
      // The year counts from now: a renewal can't push it further.
      await client.query(
        `UPDATE access_grants SET actions = $2, valid_until = $3, updated_at = now()
         WHERE id = $1`,
        [grantId, permissions, input.validUntil],
      );
      await recordAllowed(db, tenant, {
        action: 'partner.grant_updated',
        correlationId,
        targetType: 'access_grant',
        targetId: grantId,
        metadata: {
          permissions: permissions.join(','),
          previousPermissions: before.actions.join(','),
          validUntil: input.validUntil,
          previousValidUntil: before.valid_until.toISOString(),
        },
      });
      return this.grant(client, grantId);
    });
  }

  revokeGrant(tenant: TrustedTenantContext, grantId: string, correlationId: string) {
    return withTenantTransaction(this.pool, tenant, async (db, client) => {
      const { rows } = await client.query<{ revoked_at: Date | null }>(
        `SELECT revoked_at FROM access_grants WHERE id = $1 AND customer_org_id = $2 FOR UPDATE`,
        [grantId, tenant.organizationId],
      );
      const before = rows[0];
      if (!before) throw new ApiError(404, 'NOT_FOUND', 'No such grant from this customer');
      if (!before.revoked_at) {
        await client.query(
          `UPDATE access_grants SET revoked_at = now(), revoked_by_user_id = $2, updated_at = now()
           WHERE id = $1`,
          [grantId, tenant.userId],
        );
        await recordAllowed(db, tenant, {
          action: 'partner.grant_revoked',
          correlationId,
          targetType: 'access_grant',
          targetId: grantId,
        });
      }
      return this.grant(client, grantId);
    });
  }

  /** Customers are businesses; partners are MSPs, resellers or distributors. */
  private async requireType(
    client: pg.PoolClient,
    tenant: TrustedTenantContext,
    side: 'CUSTOMER' | 'PARTNER',
  ): Promise<'MSP' | 'RESELLER' | 'DISTRIBUTOR'> {
    const { rows } = await client.query<{ type: string }>(
      'SELECT type FROM organizations WHERE id = $1',
      [tenant.organizationId],
    );
    const type = rows[0]?.type;
    if (side === 'CUSTOMER' ? type !== 'BUSINESS' : type === 'BUSINESS' || !type) {
      throw new ApiError(
        400,
        'WRONG_ORGANIZATION_TYPE',
        side === 'CUSTOMER'
          ? 'Only a business organization invites partners.'
          : 'Only an MSP, reseller or distributor works for customers.',
      );
    }
    return type as 'MSP' | 'RESELLER' | 'DISTRIBUTOR';
  }

  /** The partner organization of an active relationship where this organization is the customer. */
  private async activeAsCustomer(
    client: pg.PoolClient,
    tenant: TrustedTenantContext,
    relationshipId: string,
  ): Promise<string> {
    const { rows } = await client.query<{ provider_org_id: string }>(
      `SELECT provider_org_id FROM organization_relationships
       WHERE id = $1 AND customer_org_id = $2 AND status = 'ACTIVE'`,
      [relationshipId, tenant.organizationId],
    );
    const row = rows[0];
    if (!row) throw new ApiError(404, 'NOT_FOUND', 'No such active relationship');
    return row.provider_org_id;
  }

  private async relationship(
    client: pg.PoolClient,
    tenant: TrustedTenantContext,
    relationshipId: string,
  ) {
    const { rows } = await client.query<RelationshipRow>(
      `SELECT ${RELATIONSHIP_COLUMNS} ${RELATIONSHIP_FROM}
       WHERE r.id = $1 AND (r.provider_org_id = $2 OR r.customer_org_id = $2)`,
      [relationshipId, tenant.organizationId],
    );
    const row = rows[0];
    if (!row) throw new ApiError(404, 'NOT_FOUND', 'Relationship not found');
    return toRelationshipView(row, tenant);
  }

  private async grant(client: pg.PoolClient, grantId: string) {
    const { rows } = await client.query<GrantRow>(
      `SELECT ${GRANT_COLUMNS} ${GRANT_FROM} WHERE g.id = $1`,
      [grantId],
    );
    const row = rows[0];
    if (!row) throw new Error('Grant not found after saving');
    return toGrantView(row);
  }
}

/** Grantable permissions only, no repeats, and an end date from tomorrow to a year ahead (D28, D29). */
function checkGrant(input: { permissions: string[]; validUntil: string }): GrantablePermission[] {
  const permissions = [...new Set(input.permissions)];
  if (permissions.length === 0 || !permissions.every(isGrantable)) {
    throw new ApiError(400, 'VALIDATION_FAILED', 'Choose at least one grantable permission.');
  }
  const until = Date.parse(input.validUntil);
  const now = Date.now();
  if (!Number.isFinite(until) || until <= now || until > now + MAX_GRANT_DAYS * DAY_MS) {
    throw new ApiError(
      400,
      'VALIDATION_FAILED',
      'A grant ends after today and at most a year from now.',
    );
  }
  return permissions.sort();
}

function toRelationshipView(row: RelationshipRow, tenant: TrustedTenantContext) {
  return {
    id: row.id,
    type: row.type,
    status: row.status,
    side:
      row.customer_org_id === tenant.organizationId ? ('CUSTOMER' as const) : ('PARTNER' as const),
    partner: { id: row.provider_org_id, name: row.provider_name },
    customer: { id: row.customer_org_id, name: row.customer_name },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toGrantView(row: GrantRow) {
  return {
    id: row.id,
    relationshipId: row.relationship_id,
    membershipId: row.principal_membership_id,
    person:
      row.display_name && row.email ? { displayName: row.display_name, email: row.email } : null,
    permissions: row.actions.filter(isGrantable),
    validUntil: row.valid_until,
    live: row.revoked_at === null && row.valid_until.getTime() > Date.now(),
    revokedAt: row.revoked_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
