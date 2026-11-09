import { Inject, Injectable } from '@nestjs/common';
import {
  licenseAssignments,
  providerConnections,
  providerUsers,
  syncRuns,
  tenantSkus,
  userActivitySnapshots,
} from '@unyzo/database';
import { recordAllowed } from '@unyzo/auditing';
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
import { csvRow, exportFileName, UTF8_BOM, type CsvSink } from '../http/csv.js';
import { PG_POOL } from '../tokens.js';
import { connectionColumns, toConnectionView } from './connection-view.js';

export interface UserFilters {
  skuId?: string | undefined;
  q?: string | undefined;
  account?: 'enabled' | 'disabled' | undefined;
  licensed?: 'yes' | 'no' | undefined;
  source?: 'DIRECT' | 'GROUP' | undefined;
}

/** Users read per query while exporting: big enough to be quick, small enough to stream. */
const EXPORT_BATCH = 1_000;

const LICENSE_COLUMNS = [
  'Product',
  'SKU ID',
  'Applies to',
  'Status',
  'Purchased',
  'Expiring (warning)',
  'Suspended',
  'Locked out',
  'Assigned',
  'Available',
];

const USER_COLUMNS = [
  'User principal name',
  'Display name',
  'Account',
  'Object ID',
  'License',
  'SKU ID',
  'Assigned',
  'Group ID',
  'State',
  'Error',
  'Plans turned off',
  'Last activity',
];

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
    query: UserFilters & { limit: number; cursor?: string | undefined },
  ) {
    const cursor = query.cursor ? decodeUserCursor(query.cursor) : undefined;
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
        activity: runId ? await this.activityState(db, runId) : null,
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

      const page = await this.usersPage(db, runId, query, after, query.limit);
      return {
        ...envelope,
        data: page.users,
        nextCursor: page.hasMore ? (page.last?.objectId ?? null) : null,
      };
    });
  }

  /** The licenses CSV (ADR-013): every product in the last complete sync. Audited. */
  exportLicenses(
    tenant: TrustedTenantContext,
    connectionId: string,
    correlationId: string,
    sink: CsvSink,
  ) {
    return withTenantTransaction(this.pool, tenant, async (db) => {
      const { runId, syncedAt } = await this.exportable(db, tenant, connectionId);
      const rows = await db
        .select()
        .from(tenantSkus)
        .where(eq(tenantSkus.syncRunId, runId))
        .orderBy(asc(tenantSkus.skuPartNumber));
      await recordAllowed(db, tenant, {
        action: 'inventory.exported',
        correlationId,
        targetType: 'connection',
        targetId: connectionId,
        metadata: { export: 'licenses', syncRunId: runId, rows: rows.length },
      });

      sink.start(exportFileName('licenses', syncedAt), syncedAt);
      await sink.write(UTF8_BOM + csvRow(LICENSE_COLUMNS));
      for (const sku of rows) {
        await sink.write(
          csvRow([
            sku.skuPartNumber,
            sku.skuId,
            sku.appliesTo,
            sku.capabilityStatus,
            sku.enabledUnits,
            sku.warningUnits,
            sku.suspendedUnits,
            sku.lockedOutUnits,
            sku.consumedUnits,
            sku.enabledUnits - sku.consumedUnits,
          ]),
        );
      }
    });
  }

  /**
   * The users CSV (ADR-013): one row per license a user holds, or one row with empty license columns
   * for a user with none, with the users list's filters. Written in batches as it is read, so a large
   * tenant never sits in memory. Audited with the filters, but never the search text, which may be a
   * person's name.
   */
  exportUsers(
    tenant: TrustedTenantContext,
    connectionId: string,
    filters: UserFilters,
    correlationId: string,
    sink: CsvSink,
  ) {
    return withTenantTransaction(this.pool, tenant, async (db) => {
      const { runId, syncedAt } = await this.exportable(db, tenant, connectionId);
      const [counted] = await db
        .select({ users: sql<number>`count(*)::int` })
        .from(providerUsers)
        .where(this.userConditions(runId, filters));
      await recordAllowed(db, tenant, {
        action: 'inventory.exported',
        correlationId,
        targetType: 'connection',
        targetId: connectionId,
        metadata: {
          export: 'users',
          syncRunId: runId,
          users: counted?.users ?? 0,
          filterSkuId: filters.skuId ?? null,
          filterAccount: filters.account ?? null,
          filterLicensed: filters.licensed ?? null,
          filterSource: filters.source ?? null,
          searched: Boolean(filters.q),
        },
      });

      sink.start(exportFileName('users', syncedAt), syncedAt);
      await sink.write(UTF8_BOM + csvRow(USER_COLUMNS));
      let after: { sortName: string; objectId: string } | undefined;
      for (;;) {
        const page = await this.usersPage(db, runId, filters, after, EXPORT_BATCH);
        let chunk = '';
        for (const user of page.users) {
          const status =
            user.accountEnabled === null ? null : user.accountEnabled ? 'Enabled' : 'Disabled';
          const identity = [user.userPrincipalName, user.displayName, status, user.objectId];
          const lastActivity = user.activity?.lastActivity ?? null;
          if (user.licenses.length === 0) {
            chunk += csvRow([...identity, null, null, null, null, null, null, null, lastActivity]);
          }
          for (const license of user.licenses) {
            chunk += csvRow([
              ...identity,
              license.skuPartNumber,
              license.skuId,
              license.source === 'GROUP' ? 'Group' : 'Direct',
              license.groupId,
              license.state,
              license.errorCode,
              license.disabledPlanCount,
              lastActivity,
            ]);
          }
        }
        if (chunk) await sink.write(chunk);
        if (!page.hasMore || !page.last) break;
        after = page.last;
      }
    });
  }

  /** The current snapshot to export, or a 409 when there's nothing to export. */
  private async exportable(db: ContextDb, tenant: TrustedTenantContext, connectionId: string) {
    const connection = await this.connection(db, tenant, connectionId);
    const [pointer] = await db
      .select({ runId: providerConnections.currentSyncRunId })
      .from(providerConnections)
      .where(eq(providerConnections.id, connectionId));
    if (!pointer?.runId || !connection.lastSyncedAt) {
      throw new ApiError(
        409,
        'NO_DATA',
        'There is nothing to export yet: no sync has completed, or this data was deleted.',
      );
    }
    return { runId: pointer.runId, syncedAt: connection.lastSyncedAt };
  }

  /** The users list's filters, shared by the list, its count and its export. */
  private userConditions(runId: string, filters: UserFilters) {
    const skuId = filters.skuId?.toLowerCase();
    // Matched as plain text: the user's %, _ and \ are not patterns.
    const search = filters.q
      ? `%${filters.q.toLowerCase().replace(/[\\%_]/g, '\\$&')}%`
      : undefined;
    return and(
      eq(providerUsers.syncRunId, runId),
      skuId || filters.source
        ? sql`EXISTS (SELECT 1 FROM ${licenseAssignments} a
              WHERE a.sync_run_id = ${runId} AND a.user_object_id = ${providerUsers.objectId}
                ${skuId ? sql`AND a.sku_id = ${skuId}::uuid` : sql``}
                ${
                  filters.source === 'GROUP'
                    ? sql`AND a.assigned_by_group IS NOT NULL`
                    : filters.source === 'DIRECT'
                      ? sql`AND a.assigned_by_group IS NULL`
                      : sql``
                })`
        : undefined,
      filters.licensed
        ? sql`${filters.licensed === 'no' ? sql`NOT ` : sql``}EXISTS (
              SELECT 1 FROM ${licenseAssignments} a
              WHERE a.sync_run_id = ${runId} AND a.user_object_id = ${providerUsers.objectId})`
        : undefined,
      filters.account ? eq(providerUsers.accountEnabled, filters.account === 'enabled') : undefined,
      search
        ? sql`(${providerUsers.sortName} LIKE ${search}
              OR lower(${providerUsers.userPrincipalName}) LIKE ${search})`
        : undefined,
    );
  }

  /** Whether a snapshot has activity, and why not if it doesn't (ADR-014). Null for older runs. */
  private async activityState(db: ContextDb, runId: string) {
    const [run] = await db
      .select({
        status: syncRuns.activityStatus,
        reportDate: syncRuns.activityReportDate,
        matched: syncRuns.activityMatched,
        concealed: syncRuns.activityConcealed,
      })
      .from(syncRuns)
      .where(eq(syncRuns.id, runId));
    return run?.status ? { ...run, status: run.status } : null;
  }

  /** One page of filtered users, by name, each with all their licenses. */
  private async usersPage(
    db: ContextDb,
    runId: string,
    filters: UserFilters,
    after: { sortName: string; objectId: string } | undefined,
    limit: number,
  ) {
    const rows = await db
      .select({
        objectId: providerUsers.objectId,
        userPrincipalName: providerUsers.userPrincipalName,
        displayName: providerUsers.displayName,
        accountEnabled: providerUsers.accountEnabled,
        sortName: sql<string>`${providerUsers.sortName}`,
        activityId: userActivitySnapshots.id,
        lastActivity: userActivitySnapshots.lastActivity,
        exchange: userActivitySnapshots.exchangeLastActivity,
        oneDrive: userActivitySnapshots.onedriveLastActivity,
        sharePoint: userActivitySnapshots.sharepointLastActivity,
        teams: userActivitySnapshots.teamsLastActivity,
      })
      .from(providerUsers)
      .leftJoin(
        userActivitySnapshots,
        and(
          eq(userActivitySnapshots.syncRunId, providerUsers.syncRunId),
          eq(userActivitySnapshots.userObjectId, providerUsers.objectId),
        ),
      )
      .where(
        and(
          this.userConditions(runId, filters),
          after
            ? sql`(${providerUsers.sortName}, ${providerUsers.objectId}) > (${after.sortName}, ${after.objectId}::uuid)`
            : undefined,
        ),
      )
      .orderBy(asc(providerUsers.sortName), asc(providerUsers.objectId))
      .limit(limit + 1);
    const page = rows.slice(0, limit);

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
      users: page.map((user) => ({
        objectId: user.objectId,
        userPrincipalName: user.userPrincipalName,
        displayName: user.displayName,
        accountEnabled: user.accountEnabled,
        activity: user.activityId
          ? {
              lastActivity: user.lastActivity,
              exchange: user.exchange,
              oneDrive: user.oneDrive,
              sharePoint: user.sharePoint,
              teams: user.teams,
            }
          : null,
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
      hasMore: rows.length > limit,
      last: last ? { sortName: last.sortName, objectId: last.objectId } : undefined,
    };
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
