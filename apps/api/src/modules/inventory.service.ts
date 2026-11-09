import { Inject, Injectable } from '@nestjs/common';
import { providerConnections, syncRuns, tenantSkus } from '@unyzo/database';
import { queueSync } from '@unyzo/inventory';
import { withTenantTransaction, type ContextDb, type TrustedTenantContext } from '@unyzo/tenancy';
import { and, asc, desc, eq, inArray, isNotNull } from 'drizzle-orm';
import type pg from 'pg';
import { ApiError } from '../http/errors.js';
import { PG_POOL } from '../tokens.js';

const runColumns = {
  id: syncRuns.id,
  trigger: syncRuns.trigger,
  status: syncRuns.status,
  attempts: syncRuns.attempts,
  errorCode: syncRuns.errorCode,
  skuCount: syncRuns.skuCount,
  createdAt: syncRuns.createdAt,
  startedAt: syncRuns.startedAt,
  finishedAt: syncRuns.finishedAt,
};

const connectionColumns = {
  id: providerConnections.id,
  provider: providerConnections.provider,
  tenantId: providerConnections.externalTenantId,
  status: providerConnections.status,
  connectedAt: providerConnections.connectedAt,
  lastVerifiedAt: providerConnections.lastVerifiedAt,
  lastSyncedAt: providerConnections.lastSyncedAt,
  lastSyncError: providerConnections.lastSyncError,
};

/** Syncs and license inventory for one organization's connections (ADR-010). */
@Injectable()
export class InventoryService {
  constructor(@Inject(PG_POOL) private readonly pool: pg.Pool) {}

  /** Repeating the request while a sync is pending returns that same sync. */
  requestSync(tenant: TrustedTenantContext, connectionId: string) {
    return withTenantTransaction(this.pool, tenant, async (db, client) => {
      const connection = await this.connection(db, tenant, connectionId);
      if (connection.status !== 'ACTIVE' && connection.status !== 'DEGRADED') {
        throw new ApiError(
          409,
          'CONNECTION_INACTIVE',
          'This connection is no longer active. Reconnect it before syncing.',
        );
      }
      const runId = await queueSync(client, {
        organizationId: tenant.organizationId,
        connectionId,
        trigger: 'MANUAL',
        userId: tenant.userId,
      });
      const [run] = await db.select(runColumns).from(syncRuns).where(eq(syncRuns.id, runId));
      if (!run) throw new Error('Queued sync run was not found');
      return run;
    });
  }

  status(tenant: TrustedTenantContext, connectionId: string) {
    return withTenantTransaction(this.pool, tenant, async (db) => {
      const connection = await this.connection(db, tenant, connectionId);
      const [activeRun] = await db
        .select(runColumns)
        .from(syncRuns)
        .where(
          and(
            eq(syncRuns.connectionId, connectionId),
            inArray(syncRuns.status, ['QUEUED', 'RUNNING']),
          ),
        );
      const [lastFinishedRun] = await db
        .select(runColumns)
        .from(syncRuns)
        .where(and(eq(syncRuns.connectionId, connectionId), isNotNull(syncRuns.finishedAt)))
        .orderBy(desc(syncRuns.finishedAt))
        .limit(1);
      return {
        connection,
        activeRun: activeRun ?? null,
        lastFinishedRun: lastFinishedRun ?? null,
      };
    });
  }

  /** Only the last complete snapshot is shown, never a run in progress or one that failed. */
  licenses(tenant: TrustedTenantContext, connectionId: string) {
    return withTenantTransaction(this.pool, tenant, async (db) => {
      const connection = await this.connection(db, tenant, connectionId);
      const [pointer] = await db
        .select({ runId: providerConnections.currentSyncRunId })
        .from(providerConnections)
        .where(eq(providerConnections.id, connectionId));
      const rows = pointer?.runId
        ? await db
            .select()
            .from(tenantSkus)
            .where(eq(tenantSkus.syncRunId, pointer.runId))
            .orderBy(asc(tenantSkus.skuPartNumber))
        : [];
      return {
        connectionId,
        connectionStatus: connection.status,
        syncedAt: connection.lastSyncedAt,
        lastSyncError: connection.lastSyncError,
        data: rows.map((sku) => ({
          skuId: sku.skuId,
          skuPartNumber: sku.skuPartNumber,
          appliesTo: sku.appliesTo,
          capabilityStatus: sku.capabilityStatus,
          enabled: sku.enabledUnits,
          warning: sku.warningUnits,
          suspended: sku.suspendedUnits,
          lockedOut: sku.lockedOutUnits,
          assigned: sku.consumedUnits,
          available: sku.enabledUnits - sku.consumedUnits,
        })),
      };
    });
  }

  private async connection(db: ContextDb, tenant: TrustedTenantContext, connectionId: string) {
    const [connection] = await db
      .select(connectionColumns)
      .from(providerConnections)
      .where(
        and(
          eq(providerConnections.id, connectionId),
          eq(providerConnections.organizationId, tenant.organizationId),
        ),
      );
    if (!connection) throw new ApiError(404, 'NOT_FOUND', 'Connection not found');
    return connection;
  }
}
