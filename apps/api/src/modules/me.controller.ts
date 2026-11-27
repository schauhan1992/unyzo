import { Controller, Inject } from '@nestjs/common';
import { routes } from '@unyzo/contracts';
import { organizationMembers, organizations, users } from '@unyzo/database';
import { withUserTransaction } from '@unyzo/tenancy';
import { and, asc, eq } from 'drizzle-orm';
import type pg from 'pg';
import { loadPlatformPermissions } from '../http/access.js';
import { Contract } from '../http/contract.js';
import { CurrentActor, type Actor } from '../http/request.js';
import { PG_POOL } from '../tokens.js';

@Controller()
export class MeController {
  constructor(@Inject(PG_POOL) private readonly pool: pg.Pool) {}

  @Contract(routes.me)
  async me(@CurrentActor() actor: Actor) {
    const platformPermissions = await loadPlatformPermissions(this.pool, actor.userId);
    const profile = await withUserTransaction(this.pool, actor.userId, async (db, client) => {
      const [user] = await db
        .select({ id: users.id, email: users.email, displayName: users.displayName })
        .from(users)
        .where(eq(users.id, actor.userId));
      const memberships = await db
        .select({
          organizationId: organizations.id,
          organizationName: organizations.name,
          organizationType: organizations.type,
        })
        .from(organizationMembers)
        .innerJoin(organizations, eq(organizations.id, organizationMembers.organizationId))
        .where(
          and(
            eq(organizationMembers.userId, actor.userId),
            eq(organizationMembers.status, 'ACTIVE'),
            eq(organizations.status, 'ACTIVE'),
          ),
        )
        .orderBy(asc(organizations.name));
      // Customers this person can act for through a partner's live grant (ADR-024). The access
      // guard checks the relationship again on every request: this list is for choosing only.
      const { rows: granted } = await client.query<{
        organization_id: string;
        organization_name: string;
        partner_id: string;
        partner_name: string;
        valid_until: Date;
      }>(
        `SELECT DISTINCT ON (customer.id) customer.id AS organization_id,
                customer.name AS organization_name, partner.id AS partner_id,
                partner.name AS partner_name, g.valid_until
         FROM access_grants g
         JOIN organization_members m
           ON m.id = g.principal_membership_id AND m.organization_id = g.provider_org_id
         JOIN organizations customer ON customer.id = g.customer_org_id
         JOIN organizations partner ON partner.id = g.provider_org_id
         WHERE m.user_id = $1 AND m.status = 'ACTIVE' AND customer.status = 'ACTIVE'
           AND partner.status = 'ACTIVE' AND g.revoked_at IS NULL AND g.valid_until > now()
         ORDER BY customer.id, g.valid_until DESC`,
        [actor.userId],
      );
      const grants = granted
        .map((row) => ({
          organizationId: row.organization_id,
          organizationName: row.organization_name,
          partnerOrganizationId: row.partner_id,
          partnerOrganizationName: row.partner_name,
          validUntil: row.valid_until,
        }))
        .sort((a, b) => a.organizationName.localeCompare(b.organizationName));
      return { user, memberships, grants };
    });
    return { ...profile, platformPermissions: [...platformPermissions].sort() };
  }
}
