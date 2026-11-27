import {
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
  Logger,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { recordDenied, recordPlatformDenied } from '@unyzo/auditing';
import type { AuthProvider } from '@unyzo/auth';
import type { Access } from '@unyzo/contracts';
import {
  hasPermission,
  organizationPermissionsForRoles,
  permissionsForGrant,
  platformPermissionsForRoles,
  type Permission,
} from '@unyzo/authorization';
import {
  externalIdentities,
  organizationMembers,
  organizations,
  platformRoleAssignments,
  roleAssignments,
  roles,
  users,
} from '@unyzo/database';
import {
  isUuid,
  trustGrantedTenantContext,
  trustTenantContext,
  withIdentityLookupTransaction,
  withTenantTransaction,
  withUserTransaction,
} from '@unyzo/tenancy';
import { and, eq } from 'drizzle-orm';
import type pg from 'pg';
import { AUTH_PROVIDER, PG_POOL } from '../tokens.js';
import { ApiError } from './errors.js';
import type { Actor, UnyzoRequest } from './request.js';

/** Set from each route's contract (see contract.ts). A route without one is denied. */
type AccessPolicy = Access;

export const POLICY_KEY = 'unyzo:access-policy';

/** The platform permissions a user holds. Reads the database, so removal applies immediately. */
export function loadPlatformPermissions(pool: pg.Pool, userId: string): Promise<Set<Permission>> {
  return withUserTransaction(pool, userId, async (db) => {
    const rows = await db
      .select({ code: roles.code })
      .from(platformRoleAssignments)
      .innerJoin(roles, eq(roles.id, platformRoleAssignments.roleId))
      .where(eq(platformRoleAssignments.userId, userId));
    return platformPermissionsForRoles(rows.map((row) => row.code));
  });
}

export function bearerToken(request: UnyzoRequest): string | null {
  const [scheme, token, ...rest] = (request.header('authorization') ?? '').split(' ');
  return scheme?.toLowerCase() === 'bearer' && token && rest.length === 0 ? token : null;
}

/** The single global gate. A route with no declared policy is denied (ADR-003). */
@Injectable()
export class AccessGuard implements CanActivate {
  private readonly logger = new Logger('AccessGuard');

  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(AUTH_PROVIDER) private readonly authProvider: AuthProvider,
    @Inject(PG_POOL) private readonly pool: pg.Pool,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const policy = this.reflector.getAllAndOverride<AccessPolicy | undefined>(POLICY_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!policy) {
      throw new ApiError(403, 'ROUTE_POLICY_MISSING', 'This route is not available');
    }
    if (policy.kind === 'public') return true;

    const request = context.switchToHttp().getRequest<UnyzoRequest>();
    const actor = await this.authenticate(request);
    request.actor = actor;
    if (policy.kind === 'authenticated') return true;

    if (policy.kind === 'platform') {
      await this.authorizePlatform(request, actor, policy.permission);
    } else {
      await this.authorizeTenant(request, actor, policy.permission);
    }
    return true;
  }

  private async authorizePlatform(
    request: UnyzoRequest,
    actor: Actor,
    required: Permission,
  ): Promise<void> {
    const permissions = await loadPlatformPermissions(this.pool, actor.userId);
    if (hasPermission(permissions, required)) return;
    try {
      await recordPlatformDenied(this.pool, actor.userId, {
        action: 'platform.access.denied',
        correlationId: request.correlationId,
        metadata: { requiredPermission: required, method: request.method },
      });
    } catch (error) {
      const name = error instanceof Error ? error.name : 'Unknown';
      this.logger.error(`Could not audit a denial correlationId=${request.correlationId} ${name}`);
    }
    throw new ApiError(403, 'PERMISSION_DENIED', 'You do not have permission to do this');
  }

  private async authenticate(request: UnyzoRequest): Promise<Actor> {
    const unauthenticated = new ApiError(401, 'UNAUTHENTICATED', 'Sign-in is required');
    const token = bearerToken(request);
    if (!token) throw unauthenticated;

    const identity = await this.authProvider.authenticate(token);
    if (!identity) throw unauthenticated;

    const userId = await withIdentityLookupTransaction(this.pool, identity, async (db) => {
      const [row] = await db
        .select({ userId: externalIdentities.userId })
        .from(externalIdentities)
        .where(
          and(
            eq(externalIdentities.issuer, identity.issuer),
            eq(externalIdentities.subject, identity.subject),
          ),
        );
      return row?.userId;
    });
    if (!userId) throw unauthenticated;

    const status = await withUserTransaction(this.pool, userId, async (db) => {
      const [row] = await db
        .select({ status: users.status })
        .from(users)
        .where(eq(users.id, userId));
      return row?.status;
    });
    if (status !== 'ACTIVE') throw unauthenticated;
    return { userId, issuer: identity.issuer };
  }

  private async authorizeTenant(
    request: UnyzoRequest,
    actor: Actor,
    required: Permission,
  ): Promise<void> {
    const organizationId = request.headers['x-organization-id'];
    if (!isUuid(organizationId)) {
      throw new ApiError(
        400,
        'ORGANIZATION_REQUIRED',
        'The x-organization-id header must be an organization ID',
      );
    }

    const isActiveMember = await withUserTransaction(this.pool, actor.userId, async (db) => {
      const [row] = await db
        .select({ id: organizationMembers.id })
        .from(organizationMembers)
        .innerJoin(organizations, eq(organizations.id, organizationMembers.organizationId))
        .where(
          and(
            eq(organizationMembers.organizationId, organizationId),
            eq(organizationMembers.userId, actor.userId),
            eq(organizationMembers.status, 'ACTIVE'),
            eq(organizations.status, 'ACTIVE'),
          ),
        );
      return row !== undefined;
    });
    if (!isActiveMember) {
      // Not a member: only a live grant from this customer lets a partner's staff in (ADR-024).
      await this.authorizeGrant(request, actor, organizationId, required);
      return;
    }

    const tenant = trustTenantContext(organizationId, actor.userId);
    const roleCodes = await withTenantTransaction(this.pool, tenant, async (db) => {
      const rows = await db
        .select({ code: roles.code })
        .from(roleAssignments)
        .innerJoin(roles, eq(roles.id, roleAssignments.roleId))
        .innerJoin(organizationMembers, eq(organizationMembers.id, roleAssignments.membershipId))
        .where(eq(organizationMembers.userId, actor.userId));
      return rows.map((row) => row.code);
    });

    const permissions = organizationPermissionsForRoles(roleCodes);
    if (!hasPermission(permissions, required)) {
      await this.auditDenial(request, actor, organizationId, 'MISSING_PERMISSION', required);
      throw new ApiError(403, 'PERMISSION_DENIED', 'You do not have permission to do this');
    }
    request.tenant = tenant;
    request.permissions = permissions;
  }

  /**
   * A partner's staff acting for a customer (ADR-024). Allowed only through a live grant naming this
   * person's active membership in an active partner organization, on an active relationship with an
   * active customer, and only for the grant's own permissions: the person's roles in their own
   * organization never carry over. Nothing is cached, so a revocation applies to the next request.
   */
  private async authorizeGrant(
    request: UnyzoRequest,
    actor: Actor,
    organizationId: string,
    required: Permission,
  ): Promise<void> {
    const denied = async () => {
      await this.auditDenial(request, actor, organizationId, 'NOT_A_MEMBER', required);
      // The same response whether or not the organization exists, so IDs cannot be probed.
      return new ApiError(
        403,
        'ORGANIZATION_ACCESS_DENIED',
        'You do not have access to this organization',
      );
    };

    // As the user: the grants naming them (row-level security shows a person only their own).
    const candidate = await withUserTransaction(this.pool, actor.userId, async (_db, client) => {
      const { rows } = await client.query<{ id: string; provider_org_id: string }>(
        `SELECT g.id, g.provider_org_id
         FROM access_grants g
         JOIN organization_members m
           ON m.id = g.principal_membership_id AND m.organization_id = g.provider_org_id
         JOIN organizations provider ON provider.id = g.provider_org_id
         JOIN organizations customer ON customer.id = g.customer_org_id
         WHERE g.customer_org_id = $1 AND m.user_id = $2 AND m.status = 'ACTIVE'
           AND provider.status = 'ACTIVE' AND customer.status = 'ACTIVE'
           AND g.revoked_at IS NULL AND g.valid_until > now()
         ORDER BY g.valid_until DESC, g.id
         LIMIT 1`,
        [organizationId, actor.userId],
      );
      return rows[0];
    });
    if (!candidate) throw await denied();

    // As the customer: the grant is still live and its relationship is active. Read again here,
    // because a person can't see relationships, and so a revocation in between is never missed.
    const tenant = trustGrantedTenantContext(organizationId, actor.userId, {
      id: candidate.id,
      providerOrganizationId: candidate.provider_org_id,
    });
    const actions = await withTenantTransaction(this.pool, tenant, async (_db, client) => {
      const { rows } = await client.query<{ actions: string[] }>(
        `SELECT g.actions
         FROM access_grants g
         JOIN organization_relationships r
           ON r.id = g.relationship_id AND r.provider_org_id = g.provider_org_id
          AND r.customer_org_id = g.customer_org_id
         WHERE g.id = $1 AND g.customer_org_id = $2 AND r.status = 'ACTIVE'
           AND g.revoked_at IS NULL AND g.valid_until > now()`,
        [candidate.id, organizationId],
      );
      return rows[0]?.actions;
    });
    if (!actions) throw await denied();

    const permissions = permissionsForGrant(actions);
    if (!hasPermission(permissions, required)) {
      await this.auditDenial(request, actor, organizationId, 'MISSING_PERMISSION', required, {
        grantId: candidate.id,
        organizationId: candidate.provider_org_id,
      });
      throw new ApiError(403, 'PERMISSION_DENIED', 'You do not have permission to do this');
    }
    request.tenant = tenant;
    request.permissions = permissions;
  }

  /** An audit failure must never turn a denial into anything else. */
  private async auditDenial(
    request: UnyzoRequest,
    actor: Actor,
    organizationId: string,
    reason: string,
    required: Permission,
    via?: { grantId: string; organizationId: string },
  ): Promise<void> {
    try {
      await recordDenied(this.pool, {
        organizationId,
        actorUserId: actor.userId,
        ...(via ? { via } : {}),
        action: 'access.denied',
        correlationId: request.correlationId,
        metadata: { reason, requiredPermission: required, method: request.method },
      });
    } catch (error) {
      const name = error instanceof Error ? error.name : 'Unknown';
      this.logger.error(`Could not audit a denial correlationId=${request.correlationId} ${name}`);
    }
  }
}
