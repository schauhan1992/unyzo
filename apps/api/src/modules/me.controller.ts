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
    const profile = await withUserTransaction(this.pool, actor.userId, async (db) => {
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
      return { user, memberships };
    });
    return { ...profile, platformPermissions: [...platformPermissions].sort() };
  }
}
