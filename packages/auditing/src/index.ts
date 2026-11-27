import { randomUUID } from 'node:crypto';
import { auditEvents, platformAuditEvents } from '@unyzo/database';
import {
  withDenialAuditContext,
  withUserTransaction,
  type ContextDb,
  type TrustedTenantContext,
} from '@unyzo/tenancy';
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
    // Acting for a customer through a partner's grant (ADR-024): the customer sees who and for whom.
    viaGrantId: tenant.grant?.id ?? null,
    viaOrganizationId: tenant.grant?.providerOrganizationId ?? null,
    outcome: 'ALLOWED',
    ...toColumns(details),
  });
}

/** Records a denied attempt in its own transaction, visible to the targeted organization. */
export async function recordDenied(
  pool: pg.Pool,
  attempt: {
    organizationId: string;
    actorUserId: string;
    via?: { grantId: string; organizationId: string };
  } & AuditDetails,
): Promise<void> {
  await withDenialAuditContext(pool, attempt.organizationId, async (db) => {
    await db.insert(auditEvents).values({
      id: randomUUID(),
      organizationId: attempt.organizationId,
      actorUserId: attempt.actorUserId,
      viaGrantId: attempt.via?.grantId ?? null,
      viaOrganizationId: attempt.via?.organizationId ?? null,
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

/** Records a platform action in the caller's transaction, so it commits or fails with the change. */
export async function recordPlatformAllowed(
  db: ContextDb,
  actorUserId: string,
  details: AuditDetails,
): Promise<void> {
  await db.insert(platformAuditEvents).values({
    id: randomUUID(),
    actorUserId,
    outcome: 'ALLOWED',
    ...toColumns(details),
  });
}

/** Records a refused attempt on a platform route. A user can only record their own attempt. */
export async function recordPlatformDenied(
  pool: pg.Pool,
  actorUserId: string,
  details: AuditDetails,
): Promise<void> {
  await withUserTransaction(pool, actorUserId, async (db) => {
    await db.insert(platformAuditEvents).values({
      id: randomUUID(),
      actorUserId,
      outcome: 'DENIED',
      ...toColumns(details),
    });
  });
}
