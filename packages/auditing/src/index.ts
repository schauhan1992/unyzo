import { randomUUID } from 'node:crypto';
import { auditEvents } from '@unyzo/database';
import { withDenialAuditContext, type ContextDb, type TrustedTenantContext } from '@unyzo/tenancy';
import type pg from 'pg';

export interface AuditDetails {
  action: string;
  correlationId: string;
  targetType?: string;
  targetId?: string;
  /** Identifiers and codes only. Never tokens, secrets or provider payloads. */
  metadata?: Record<string, string | number | boolean | null>;
}

/** Records an allowed action in the caller's transaction, so it commits or fails with the change. */
export async function recordAllowed(
  db: ContextDb,
  tenant: TrustedTenantContext,
  details: AuditDetails,
): Promise<void> {
  await db.insert(auditEvents).values({
    id: randomUUID(),
    organizationId: tenant.organizationId,
    actorUserId: tenant.userId,
    outcome: 'ALLOWED',
    ...toColumns(details),
  });
}

/** Records a denied attempt in its own transaction, visible to the targeted organization. */
export async function recordDenied(
  pool: pg.Pool,
  attempt: { organizationId: string; actorUserId: string } & AuditDetails,
): Promise<void> {
  await withDenialAuditContext(pool, attempt.organizationId, async (db) => {
    await db.insert(auditEvents).values({
      id: randomUUID(),
      organizationId: attempt.organizationId,
      actorUserId: attempt.actorUserId,
      outcome: 'DENIED',
      ...toColumns(attempt),
    });
  });
}

function toColumns(details: AuditDetails) {
  return {
    action: details.action,
    correlationId: details.correlationId,
    targetType: details.targetType ?? null,
    targetId: details.targetId ?? null,
    metadata: details.metadata ?? {},
  };
}
