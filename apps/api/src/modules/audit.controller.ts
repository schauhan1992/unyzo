import { Controller, Get, Inject, Query } from '@nestjs/common';
import { auditEvents } from '@unyzo/database';
import { isUuid, withTenantTransaction, type TrustedTenantContext } from '@unyzo/tenancy';
import { and, desc, eq, sql } from 'drizzle-orm';
import type pg from 'pg';
import { z } from 'zod';
import { RequirePermission } from '../http/access.js';
import { ApiError } from '../http/errors.js';
import { CurrentTenant } from '../http/request.js';
import { ZodPipe } from '../http/zod.pipe.js';
import { PG_POOL } from '../tokens.js';

const listQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().max(200).optional(),
});

interface Cursor {
  occurredAt: string;
  id: string;
}

// The cursor keeps Postgres's text timestamp because JavaScript dates drop microseconds, which
// would skip or repeat rows at page boundaries.
function encodeCursor(cursor: Cursor): string {
  return Buffer.from(`${cursor.occurredAt}|${cursor.id}`, 'utf8').toString('base64url');
}

function decodeCursor(value: string): Cursor {
  const [occurredAt, id, ...rest] = Buffer.from(value, 'base64url').toString('utf8').split('|');
  const validTimestamp = occurredAt !== undefined && !Number.isNaN(Date.parse(occurredAt));
  if (!validTimestamp || !isUuid(id) || rest.length > 0) {
    throw new ApiError(400, 'VALIDATION_FAILED', 'The pagination cursor is not valid');
  }
  return { occurredAt, id };
}

@Controller('v1/audit-events')
export class AuditController {
  constructor(@Inject(PG_POOL) private readonly pool: pg.Pool) {}

  @RequirePermission('audit.read')
  @Get()
  list(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Query(new ZodPipe(listQuery)) query: z.output<typeof listQuery>,
  ) {
    const cursor = query.cursor ? decodeCursor(query.cursor) : undefined;
    return withTenantTransaction(this.pool, tenant, async (db) => {
      const rows = await db
        .select({
          id: auditEvents.id,
          actorUserId: auditEvents.actorUserId,
          action: auditEvents.action,
          outcome: auditEvents.outcome,
          targetType: auditEvents.targetType,
          targetId: auditEvents.targetId,
          correlationId: auditEvents.correlationId,
          metadata: auditEvents.metadata,
          occurredAt: auditEvents.occurredAt,
          occurredAtText: sql<string>`${auditEvents.occurredAt}::text`,
        })
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.organizationId, tenant.organizationId),
            cursor
              ? sql`(${auditEvents.occurredAt}, ${auditEvents.id}) < (${cursor.occurredAt}::timestamptz, ${cursor.id}::uuid)`
              : undefined,
          ),
        )
        .orderBy(desc(auditEvents.occurredAt), desc(auditEvents.id))
        .limit(query.limit + 1);

      const page = rows.slice(0, query.limit);
      const last = page.at(-1);
      return {
        data: page.map(({ occurredAtText: _omitted, ...event }) => event),
        nextCursor:
          rows.length > query.limit && last
            ? encodeCursor({ occurredAt: last.occurredAtText, id: last.id })
            : null,
      };
    });
  }
}
