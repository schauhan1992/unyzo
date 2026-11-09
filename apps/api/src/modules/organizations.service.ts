import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { recordAllowed } from '@unyzo/auditing';
import {
  organizationMembers,
  organizations,
  roleAssignments,
  roles,
  users,
  type OrganizationType,
} from '@unyzo/database';
import type { RoleCode } from '@unyzo/authorization';
import {
  lockOrganizationMembership,
  trustTenantContext,
  withTenantTransaction,
  type TrustedTenantContext,
} from '@unyzo/tenancy';
import { and, asc, eq, inArray } from 'drizzle-orm';
import type pg from 'pg';
import { ApiError } from '../http/errors.js';
import { PG_POOL } from '../tokens.js';

export interface NewOrganization {
  name: string;
  type: OrganizationType;
  countryCode: string;
  currency: string;
}

const organizationColumns = {
  id: organizations.id,
  name: organizations.name,
  type: organizations.type,
  status: organizations.status,
  countryCode: organizations.countryCode,
  currency: organizations.currency,
  createdAt: organizations.createdAt,
};

@Injectable()
export class OrganizationsService {
  constructor(@Inject(PG_POOL) private readonly pool: pg.Pool) {}

  /** Creates the organization and its first owner as one transaction (ADR-002). */
  create(userId: string, input: NewOrganization, correlationId: string) {
    const tenant = trustTenantContext(randomUUID(), userId);
    const ownerRole: RoleCode = input.type === 'BUSINESS' ? 'business_owner' : 'partner_admin';
    return withTenantTransaction(this.pool, tenant, async (db) => {
      const [organization] = await db
        .insert(organizations)
        .values({ id: tenant.organizationId, ...input })
        .returning(organizationColumns);
      const membershipId = randomUUID();
      await db
        .insert(organizationMembers)
        .values({ id: membershipId, organizationId: tenant.organizationId, userId });
      const [role] = await db.select({ id: roles.id }).from(roles).where(eq(roles.code, ownerRole));
      if (!role) throw new Error(`Role catalog is missing ${ownerRole}`);
      await db.insert(roleAssignments).values({
        id: randomUUID(),
        organizationId: tenant.organizationId,
        membershipId,
        roleId: role.id,
      });
      await recordAllowed(db, tenant, {
        action: 'organization.created',
        correlationId,
        targetType: 'organization',
        targetId: tenant.organizationId,
        metadata: { type: input.type },
      });
      return organization;
    });
  }

  getCurrent(tenant: TrustedTenantContext) {
    return withTenantTransaction(this.pool, tenant, async (db) => {
      const [organization] = await db
        .select(organizationColumns)
        .from(organizations)
        .where(eq(organizations.id, tenant.organizationId));
      if (!organization) throw new ApiError(404, 'NOT_FOUND', 'Organization not found');
      return organization;
    });
  }

  listMembers(tenant: TrustedTenantContext) {
    return withTenantTransaction(this.pool, tenant, async (db) => {
      const members = await db
        .select({
          id: organizationMembers.id,
          userId: users.id,
          displayName: users.displayName,
          email: users.email,
          status: organizationMembers.status,
        })
        .from(organizationMembers)
        .innerJoin(users, eq(users.id, organizationMembers.userId))
        .where(eq(organizationMembers.organizationId, tenant.organizationId))
        .orderBy(asc(users.displayName), asc(organizationMembers.id));

      const memberIds = members.map((member) => member.id);
      const assignments = memberIds.length
        ? await db
            .select({ membershipId: roleAssignments.membershipId, code: roles.code })
            .from(roleAssignments)
            .innerJoin(roles, eq(roles.id, roleAssignments.roleId))
            .where(inArray(roleAssignments.membershipId, memberIds))
        : [];

      return members.map((member) => ({
        ...member,
        roles: assignments.filter((a) => a.membershipId === member.id).map((a) => a.code),
      }));
    });
  }

  /**
   * Suspending takes effect on the member's next request. The per-organization lock plus the
   * re-check of the actor stop two owners suspending each other and leaving no one in charge.
   */
  suspendMember(tenant: TrustedTenantContext, membershipId: string, correlationId: string) {
    return withTenantTransaction(this.pool, tenant, async (db, client) => {
      await lockOrganizationMembership(client, tenant.organizationId);

      const [actorMembership] = await db
        .select({ id: organizationMembers.id })
        .from(organizationMembers)
        .where(
          and(
            eq(organizationMembers.organizationId, tenant.organizationId),
            eq(organizationMembers.userId, tenant.userId),
            eq(organizationMembers.status, 'ACTIVE'),
          ),
        );
      if (!actorMembership) {
        throw new ApiError(
          403,
          'ORGANIZATION_ACCESS_DENIED',
          'You do not have access to this organization',
        );
      }

      const [target] = await db
        .select({
          id: organizationMembers.id,
          userId: organizationMembers.userId,
          status: organizationMembers.status,
        })
        .from(organizationMembers)
        .where(
          and(
            eq(organizationMembers.id, membershipId),
            eq(organizationMembers.organizationId, tenant.organizationId),
          ),
        );
      if (!target || target.status === 'REMOVED') {
        throw new ApiError(404, 'NOT_FOUND', 'Member not found');
      }
      if (target.userId === tenant.userId) {
        throw new ApiError(409, 'CANNOT_SUSPEND_SELF', 'You cannot suspend your own membership');
      }
      // Repeating the request is safe: it changes nothing and adds no second audit event.
      if (target.status === 'SUSPENDED') return { id: target.id, status: target.status };

      await db
        .update(organizationMembers)
        .set({ status: 'SUSPENDED', updatedAt: new Date() })
        .where(
          and(
            eq(organizationMembers.id, membershipId),
            eq(organizationMembers.organizationId, tenant.organizationId),
          ),
        );
      await recordAllowed(db, tenant, {
        action: 'organization.member.suspended',
        correlationId,
        targetType: 'organization_member',
        targetId: membershipId,
      });
      return { id: target.id, status: 'SUSPENDED' };
    });
  }
}
