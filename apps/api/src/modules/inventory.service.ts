import { Inject, Injectable } from '@nestjs/common';
import {
  licenseAssignments,
  providerConnections,
  providerUsers,
  syncRuns,
  tenantSkus,
} from '@unyzo/database';
import { queueSync } from '@unyzo/inventory';
import {
  isUuid,
  withTenantTransaction,
  type ContextDb,
  type TrustedTenantContext,
} from '@unyzo/tenancy';
import { and, asc, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import type pg from 'pg';
import { ApiError } from '../http/errors.js';
import { PG_POOL } from '../tokens.js';
import { connectionColumns, toConnectionView } from './connection-view.js';

/**
 * The users-list cursor is the last user's object ID only. Names stay out of URLs, browser history
 * and logs; the server finds the user's position in the snapshot instead.
 */
function decodeUserCursor(value: string): string {
  if (!isUuid(value)) {
    throw new ApiError(400, 'VALIDATION_FAILED', 'The pagination cursor is not valid');
  }
  return value.toLowerCase();
}

const runColumns = {
  id: syncRuns.id,
  trigger: syncRuns.trigger,
  status: syncRuns.status,
  attempts: syncRuns.attempts,
  errorCode: syncRuns.errorCode,
  skuCount: syncRuns.skuCount,
  userCount: syncRuns.userCount,
  assignmentCount: syncRuns.assignmentCount,
  createdAt: syncRuns.createdAt,
  startedAt: syncRuns.startedAt,
  finishedAt: syncRuns.finishedAt,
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
        // Null once an inactive connection's data has been deleted (plan D7).
        syncedAt: pointer?.runId ? connection.lastSyncedAt : null,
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

  /**
   * Users from the last complete snapshot, by name, with every license each one holds and where it
   * comes from. Keyset pagination, so pages stay stable and cheap for very large tenants.
   */
  users(
    tenant: TrustedTenantContext,
    connectionId: string,
    query: {
      limit: number;
      cursor?: string | undefined;
      skuId?: string | undefined;
      q?: string | undefined;
      account?: 'enabled' | 'disabled' | undefined;
      licensed?: 'yes' | 'no' | undefined;
      source?: 'DIRECT' | 'GROUP' | undefined;
    },
  ) {
    const cursor = query.cursor ? decodeUserCursor(query.cursor) : undefined;
    const skuId = query.skuId?.toLowerCase();
    // Matched as plain text: the user's %, _ and \ are not patterns.
    const search = query.q ? `%${query.q.toLowerCase().replace(/[\\%_]/g, '\\$&')}%` : undefined;
    return withTenantTransaction(this.pool, tenant, async (db) => {
      const connection = await this.connection(db, tenant, connectionId);
      const [pointer] = await db
        .select({ runId: providerConnections.currentSyncRunId })
        .from(providerConnections)
        .where(eq(providerConnections.id, connectionId));
      const runId = pointer?.runId ?? null;
      const envelope = {
        connectionId,
        connectionStatus: connection.status,
        syncedAt: runId ? connection.lastSyncedAt : null,
        lastSyncError: connection.lastSyncError,
      };
      if (!runId) return { ...envelope, data: [], nextCursor: null };

      let after: { sortName: string; objectId: string } | undefined;
      if (cursor) {
        const [found] = await db
          .select({
            sortName: sql<string>`${providerUsers.sortName}`,
            objectId: providerUsers.objectId,
          })
          .from(providerUsers)
          .where(and(eq(providerUsers.syncRunId, runId), eq(providerUsers.objectId, cursor)));
        // A newer sync replaced the list since the previous page, and this user isn't in it.
        if (!found) {
          throw new ApiError(
            400,
            'VALIDATION_FAILED',
            'The list was refreshed since the previous page. Start again from the first page.',
          );
        }
        after = found;
      }

      const rows = await db
        .select({
          objectId: providerUsers.objectId,
          userPrincipalName: providerUsers.userPrincipalName,
          displayName: providerUsers.displayName,
          accountEnabled: providerUsers.accountEnabled,
        })
        .from(providerUsers)
        .where(
          and(
            eq(providerUsers.syncRunId, runId),
            after
              ? sql`(${providerUsers.sortName}, ${providerUsers.objectId}) > (${after.sortName}, ${after.objectId}::uuid)`
              : undefined,
            skuId || query.source
              ? sql`EXISTS (SELECT 1 FROM ${licenseAssignments} a
                    WHERE a.sync_run_id = ${runId} AND a.user_object_id = ${providerUsers.objectId}
                      ${skuId ? sql`AND a.sku_id = ${skuId}::uuid` : sql``}
                      ${
                        query.source === 'GROUP'
                          ? sql`AND a.assigned_by_group IS NOT NULL`
                          : query.source === 'DIRECT'
                            ? sql`AND a.assigned_by_group IS NULL`
                            : sql``
                      })`
              : undefined,
            query.licensed
              ? sql`${query.licensed === 'no' ? sql`NOT ` : sql``}EXISTS (
                    SELECT 1 FROM ${licenseAssignments} a
                    WHERE a.sync_run_id = ${runId} AND a.user_object_id = ${providerUsers.objectId})`
              : undefined,
            query.account
              ? eq(providerUsers.accountEnabled, query.account === 'enabled')
              : undefined,
            search
              ? sql`(${providerUsers.sortName} LIKE ${search}
                    OR lower(${providerUsers.userPrincipalName}) LIKE ${search})`
              : undefined,
          ),
        )
        .orderBy(asc(providerUsers.sortName), asc(providerUsers.objectId))
        .limit(query.limit + 1);
      const page = rows.slice(0, query.limit);

      const assignments = page.length
        ? await db
            .select({
              userObjectId: licenseAssignments.userObjectId,
              skuId: licenseAssignments.skuId,
              skuPartNumber: tenantSkus.skuPartNumber,
              groupId: licenseAssignments.assignedByGroup,
              state: licenseAssignments.state,
              errorCode: licenseAssignments.errorCode,
              disabledPlanCount: sql<number>`cardinality(${licenseAssignments.disabledPlans})`,
            })
            .from(licenseAssignments)
            .leftJoin(
              tenantSkus,
              and(
                eq(tenantSkus.syncRunId, licenseAssignments.syncRunId),
                eq(tenantSkus.skuId, licenseAssignments.skuId),
              ),
            )
            .where(
              and(
                eq(licenseAssignments.syncRunId, runId),
                inArray(
                  licenseAssignments.userObjectId,
                  page.map((user) => user.objectId),
                ),
              ),
            )
            .orderBy(
              asc(tenantSkus.skuPartNumber),
              asc(licenseAssignments.skuId),
              sql`${licenseAssignments.assignedByGroup} NULLS FIRST`,
            )
        : [];
      const byUser = new Map<string, typeof assignments>();
      for (const a of assignments) {
        const list = byUser.get(a.userObjectId) ?? [];
        list.push(a);
        byUser.set(a.userObjectId, list);
      }

      const last = page.at(-1);
      return {
        ...envelope,
        data: page.map((user) => ({
          objectId: user.objectId,
          userPrincipalName: user.userPrincipalName,
          displayName: user.displayName,
          accountEnabled: user.accountEnabled,
          licenses: (byUser.get(user.objectId) ?? []).map((a) => ({
            skuId: a.skuId,
            skuPartNumber: a.skuPartNumber,
            source: a.groupId ? ('GROUP' as const) : ('DIRECT' as const),
            groupId: a.groupId,
            state: a.state,
            errorCode: a.errorCode,
            disabledPlanCount: Number(a.disabledPlanCount),
          })),
        })),
        nextCursor: rows.length > query.limit && last ? last.objectId : null,
      };
    });
  }

  /** Totals for the dashboard (UNY-019), from the last complete snapshot only. */
  summary(tenant: TrustedTenantContext, connectionId: string) {
    return withTenantTransaction(this.pool, tenant, async (db, client) => {
      const connection = await this.connection(db, tenant, connectionId);
      const [pointer] = await db
        .select({ runId: providerConnections.currentSyncRunId })
        .from(providerConnections)
        .where(eq(providerConnections.id, connectionId));
      const runId = pointer?.runId ?? null;
      const envelope = {
        connectionId,
        connectionStatus: connection.status,
        syncedAt: runId ? connection.lastSyncedAt : null,
        lastSyncError: connection.lastSyncError,
      };
      if (!runId) return { ...envelope, licenses: null, users: null };

      const { rows: licenseRows } = await client.query<{
        products: number;
        purchased: number;
        assigned: number;
        available: number;
        over_assigned: number;
      }>(
        `SELECT count(*)::int AS products,
                COALESCE(sum(enabled_units), 0)::int AS purchased,
                COALESCE(sum(consumed_units), 0)::int AS assigned,
                COALESCE(sum(GREATEST(enabled_units - consumed_units, 0)), 0)::int AS available,
                count(*) FILTER (WHERE consumed_units > enabled_units)::int AS over_assigned
         FROM tenant_skus WHERE sync_run_id = $1`,
        [runId],
      );
      const { rows: userRows } = await client.query<{
        total: number;
        disabled: number;
        licensed: number;
        disabled_licensed: number;
        inherited: number;
        errors: number;
      }>(
        `WITH per_user AS (
           SELECT user_object_id,
                  bool_or(assigned_by_group IS NOT NULL) AS inherited,
                  bool_or(error_code IS NOT NULL) AS errors
           FROM license_assignments WHERE sync_run_id = $1
           GROUP BY user_object_id
         )
         SELECT count(*)::int AS total,
                count(*) FILTER (WHERE u.account_enabled IS FALSE)::int AS disabled,
                count(p.user_object_id)::int AS licensed,
                count(*) FILTER (WHERE u.account_enabled IS FALSE AND p.user_object_id IS NOT NULL)::int
                  AS disabled_licensed,
                count(*) FILTER (WHERE p.inherited)::int AS inherited,
                count(*) FILTER (WHERE p.errors)::int AS errors
         FROM provider_users u LEFT JOIN per_user p ON p.user_object_id = u.object_id
         WHERE u.sync_run_id = $1`,
        [runId],
      );
      const l = licenseRows[0];
      const u = userRows[0];
      return {
        ...envelope,
        licenses: l
          ? {
              products: l.products,
              purchased: l.purchased,
              assigned: l.assigned,
              available: l.available,
              overAssignedProducts: l.over_assigned,
            }
          : null,
        users: u
          ? {
              total: u.total,
              disabled: u.disabled,
              licensed: u.licensed,
              disabledWithLicenses: u.disabled_licensed,
              withInheritedLicenses: u.inherited,
              withLicenseErrors: u.errors,
            }
          : null,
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
    return toConnectionView(connection);
  }
}
