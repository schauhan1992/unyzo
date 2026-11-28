import { Inject, Injectable } from '@nestjs/common';
import { recordAllowed } from '@unyzo/auditing';
import { isGrantable, type Permission } from '@unyzo/authorization';
import { withTenantTransaction, type ContextDb, type TrustedTenantContext } from '@unyzo/tenancy';
import type pg from 'pg';
import { csvRow, exportFileName, UTF8_BOM, type CsvSink } from '../http/csv.js';
import {
  findLiveGrants,
  grantedTenant,
  liveGrantPermissions,
  type LiveGrant,
} from '../http/grants.js';
import { PG_POOL } from '../tokens.js';
import { CommercialService } from './commercial.service.js';

/** D34: one person's portfolio holds up to 200 customers, loaded together. */
const MAX_CUSTOMERS = 200;
/** Renewals counted as due, as in OPT-006 and the renewals pipeline. */
const DUE_DAYS = 90;

const NOT_GRANTED = { granted: false as const };

export interface PortfolioCustomer {
  customer: { id: string; name: string; currency: string };
  partner: { id: string; name: string };
  grant: { id: string; permissions: string[]; validUntil: Date };
  connection:
    | { granted: false }
    | {
        granted: true;
        connection: {
          id: string;
          status: 'ACTIVE' | 'DEGRADED' | 'REVOKED' | 'DISCONNECTED';
          lastSyncedAt: Date | null;
          lastSyncError: string | null;
        } | null;
      };
  licenses:
    | { granted: false }
    | { granted: true; totals: { purchased: number; assigned: number; available: number } | null };
  assessment:
    | { granted: false }
    | {
        granted: true;
        assessment: {
          id: string;
          createdAt: Date;
          signedOff: boolean;
          potentialMonthly: string;
          realizableNowMonthly: string;
          realizableAtRenewalMonthly: string;
        } | null;
      };
  renewals:
    { granted: false } | { granted: true; dueIn90Days: number; nextDecideBy: string | null };
}

/**
 * A partner's portfolio (ADR-025, D31 to D34). Each person's own: the customers that granted them
 * access, each read in that customer's own transaction, through the grant, after checking the grant
 * is still live. Each figure needs the permission behind it; one not granted is reported as such.
 */
@Injectable()
export class PortfolioService {
  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    @Inject(CommercialService) private readonly commercial: CommercialService,
  ) {}

  async portfolio(userId: string) {
    const rows = await this.eachCustomer(userId, (client, tenant, grant, permissions) =>
      this.customer(client, tenant, grant, permissions),
    );
    return { data: rows };
  }

  /** Renewals across the customers that granted contract.read, soonest deadline first. */
  async renewals(userId: string) {
    const lists = await this.eachCustomer(userId, async (client, tenant, grant, permissions) =>
      permissions.has('contract.read') ? this.customerRenewals(client, tenant, grant) : null,
    );
    const data = lists
      .flatMap((list) => list ?? [])
      .sort(
        (a, b) =>
          (a.daysToDecide ?? Number.MAX_SAFE_INTEGER) -
            (b.daysToDecide ?? Number.MAX_SAFE_INTEGER) ||
          a.customer.name.localeCompare(b.customer.name) ||
          a.skuPartNumber.localeCompare(b.skuPartNumber),
      );
    return { today: await this.today(), data };
  }

  /** The portfolio as CSV, recorded in each included customer's audit log (D33). */
  async exportPortfolio(userId: string, correlationId: string, sink: CsvSink) {
    const rows = await this.eachCustomer(userId, async (client, tenant, grant, permissions, db) => {
      const row = await this.customer(client, tenant, grant, permissions);
      await this.audit(db, tenant, 'customers', correlationId);
      return row;
    });
    const now = new Date();
    sink.start(exportFileName('portfolio', now), now);
    await sink.write(UTF8_BOM + csvRow(PORTFOLIO_COLUMNS));
    for (const row of rows) await sink.write(csvRow(portfolioCells(row)));
  }

  /** Renewals across customers as CSV, recorded in each included customer's audit log (D33). */
  async exportRenewals(userId: string, correlationId: string, sink: CsvSink) {
    const lists = await this.eachCustomer(
      userId,
      async (client, tenant, grant, permissions, db) => {
        if (!permissions.has('contract.read')) return null;
        const list = await this.customerRenewals(client, tenant, grant);
        await this.audit(db, tenant, 'renewals', correlationId);
        return list;
      },
    );
    const now = new Date();
    sink.start(exportFileName('portfolio-renewals', now), now);
    await sink.write(UTF8_BOM + csvRow(RENEWAL_COLUMNS));
    for (const row of lists.flatMap((list) => list ?? [])) {
      await sink.write(
        csvRow([
          row.customer.name,
          row.skuPartNumber,
          row.subscriptionId,
          row.totalLicenses,
          row.renewsOn,
          row.decideBy,
          row.daysToDecide,
          row.stage,
          row.currency,
          row.monthlyCost,
          row.decision,
        ]),
      );
    }
  }

  /**
   * Runs `work` once per customer that granted this person access, in that customer's transaction
   * through the grant. A grant revoked or expired since it was listed is skipped. Customers come
   * back in name order.
   */
  private async eachCustomer<T>(
    userId: string,
    work: (
      client: pg.PoolClient,
      tenant: TrustedTenantContext,
      grant: LiveGrant,
      permissions: Set<Permission>,
      db: ContextDb,
    ) => Promise<T>,
  ): Promise<NonNullable<T>[]> {
    const grants = await findLiveGrants(this.pool, userId, { limit: MAX_CUSTOMERS });
    grants.sort((a, b) => a.customerName.localeCompare(b.customerName));
    const results: NonNullable<T>[] = [];
    for (const grant of grants) {
      const tenant = grantedTenant(userId, grant);
      const result = await withTenantTransaction(this.pool, tenant, async (db, client) => {
        const permissions = await liveGrantPermissions(client, tenant);
        return permissions ? work(client, tenant, grant, permissions, db) : null;
      });
      if (result !== null && result !== undefined) results.push(result as NonNullable<T>);
    }
    return results;
  }

  private async customer(
    client: pg.PoolClient,
    tenant: TrustedTenantContext,
    grant: LiveGrant,
    permissions: Set<Permission>,
  ): Promise<PortfolioCustomer> {
    const { rows: org } = await client.query<{ currency: string }>(
      'SELECT currency FROM organizations WHERE id = $1',
      [tenant.organizationId],
    );
    // The connection the customer's own pages use: an active one first, else the newest.
    const { rows: connections } = await client.query<{
      id: string;
      status: 'ACTIVE' | 'DEGRADED' | 'REVOKED' | 'DISCONNECTED';
      last_synced_at: Date | null;
      last_sync_error: string | null;
      current_sync_run_id: string | null;
    }>(
      `SELECT id, status, last_synced_at, last_sync_error, current_sync_run_id
       FROM provider_connections WHERE organization_id = $1
       ORDER BY (status IN ('ACTIVE', 'DEGRADED')) DESC, connected_at DESC, id LIMIT 1`,
      [tenant.organizationId],
    );
    const connection = connections[0];
    return {
      customer: {
        id: grant.customerOrganizationId,
        name: grant.customerName,
        currency: org[0]?.currency ?? '',
      },
      partner: { id: grant.partnerOrganizationId, name: grant.partnerName },
      grant: {
        id: grant.id,
        permissions: [...permissions].filter(isGrantable).sort(),
        validUntil: grant.validUntil,
      },
      connection: permissions.has('connection.read')
        ? {
            granted: true,
            connection: connection
              ? {
                  id: connection.id,
                  status: connection.status,
                  lastSyncedAt: connection.current_sync_run_id ? connection.last_synced_at : null,
                  lastSyncError: connection.last_sync_error,
                }
              : null,
          }
        : NOT_GRANTED,
      licenses: permissions.has('license.read')
        ? {
            granted: true,
            totals: connection?.current_sync_run_id
              ? await this.licenseTotals(client, connection.current_sync_run_id)
              : null,
          }
        : NOT_GRANTED,
      assessment: permissions.has('optimization.read')
        ? { granted: true, assessment: await this.latestAssessment(client, tenant) }
        : NOT_GRANTED,
      renewals: permissions.has('contract.read')
        ? { granted: true, ...(await this.renewalsDue(client, tenant)) }
        : NOT_GRANTED,
    };
  }

  private async licenseTotals(client: pg.PoolClient, runId: string) {
    const { rows } = await client.query<{ purchased: number; assigned: number; available: number }>(
      `SELECT COALESCE(sum(enabled_units), 0)::int AS purchased,
              COALESCE(sum(consumed_units), 0)::int AS assigned,
              COALESCE(sum(GREATEST(enabled_units - consumed_units, 0)), 0)::int AS available
       FROM tenant_skus WHERE sync_run_id = $1`,
      [runId],
    );
    return rows[0] ?? null;
  }

  /** The latest assessment's totals, as on its own page: OPT-009's unconfirmed amounts excluded. */
  private async latestAssessment(client: pg.PoolClient, tenant: TrustedTenantContext) {
    const { rows } = await client.query<{
      id: string;
      created_at: Date;
      signed_off: boolean;
      potential: string;
      now: string;
      at_renewal: string;
    }>(
      `WITH latest AS (
         SELECT id, created_at, signed_off_at IS NOT NULL AS signed_off FROM optimization_runs
         WHERE organization_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1
       )
       SELECT l.id, l.created_at, l.signed_off,
              round(COALESCE(sum(se.potential_monthly)
                FILTER (WHERE se.billing_realization <> 'UNCONFIRMED'), 0), 4)::text AS potential,
              round(COALESCE(sum(se.realizable_monthly)
                FILTER (WHERE se.billing_realization = 'NOW'), 0), 4)::text AS now,
              round(COALESCE(sum(se.realizable_monthly)
                FILTER (WHERE se.billing_realization = 'AT_RENEWAL'), 0), 4)::text AS at_renewal
       FROM latest l
       LEFT JOIN recommendations r ON r.optimization_run_id = l.id
       LEFT JOIN savings_estimates se ON se.recommendation_id = r.id
       GROUP BY l.id, l.created_at, l.signed_off`,
      [tenant.organizationId],
    );
    const row = rows[0];
    return row
      ? {
          id: row.id,
          createdAt: row.created_at,
          signedOff: row.signed_off,
          potentialMonthly: row.potential,
          realizableNowMonthly: row.now,
          realizableAtRenewalMonthly: row.at_renewal,
        }
      : null;
  }

  /** Billed subscriptions renewing within 90 days, and the nearest notice deadline among them. */
  private async renewalsDue(client: pg.PoolClient, tenant: TrustedTenantContext) {
    const pipeline = await this.commercial.renewalsIn(client, tenant);
    const due = pipeline.data.filter(
      (r) => r.renewsOn !== null && daysFrom(pipeline.today, r.renewsOn) <= DUE_DAYS,
    );
    const deadlines = due.flatMap((r) => (r.decideBy ? [r.decideBy] : [])).sort();
    return { dueIn90Days: due.length, nextDecideBy: deadlines[0] ?? null };
  }

  private async customerRenewals(
    client: pg.PoolClient,
    tenant: TrustedTenantContext,
    grant: LiveGrant,
  ) {
    const pipeline = await this.commercial.renewalsIn(client, tenant);
    return pipeline.data.map((r) => ({
      customer: { id: grant.customerOrganizationId, name: grant.customerName },
      currency: pipeline.currency,
      subscriptionId: r.subscriptionId,
      skuPartNumber: r.skuPartNumber,
      totalLicenses: r.totalLicenses,
      renewsOn: r.renewsOn,
      decideBy: r.decideBy,
      daysToDecide: r.daysToDecide,
      stage: r.stage,
      monthlyCost: r.monthlyCost,
      decision: r.decision?.decision ?? null,
    }));
  }

  /** An export of this customer's data, in its own audit log, with the grant (D33). */
  private audit(
    db: ContextDb,
    tenant: TrustedTenantContext,
    kind: 'customers' | 'renewals',
    correlationId: string,
  ) {
    return recordAllowed(db, tenant, {
      action: 'partner.portfolio_exported',
      correlationId,
      targetType: 'organization',
      targetId: tenant.organizationId,
      metadata: { export: kind },
    });
  }

  private async today(): Promise<string> {
    const { rows } = await this.pool.query<{ today: string }>('SELECT current_date::text AS today');
    return rows[0]?.today ?? new Date().toISOString().slice(0, 10);
  }
}

function daysFrom(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

const PORTFOLIO_COLUMNS = [
  'Customer',
  'Partner',
  'Access until',
  'Permissions',
  'Connection',
  'Last sync',
  'Licenses bought',
  'Licenses assigned',
  'Licenses spare',
  'Latest assessment',
  'Currency',
  'Estimated potential per month',
  'Estimated realizable now per month',
  'Estimated realizable at renewal per month',
  'Renewals in 90 days',
  'Next decision by',
] as const;

const RENEWAL_COLUMNS = [
  'Customer',
  'Product',
  'Subscription',
  'Licenses',
  'Renews',
  'Decide by',
  'Days to decide',
  'Stage',
  'Currency',
  'Monthly cost',
  'Decision',
] as const;

const NOT_GRANTED_CELL = 'not granted';

/** One CSV row: a figure the customer didn't grant reads "not granted", never blank or zero. */
function portfolioCells(row: PortfolioCustomer) {
  const connection = row.connection.granted
    ? [
        row.connection.connection?.status ?? 'none',
        row.connection.connection?.lastSyncedAt?.toISOString() ?? null,
      ]
    : [NOT_GRANTED_CELL, NOT_GRANTED_CELL];
  const licenses = row.licenses.granted
    ? [
        row.licenses.totals?.purchased ?? null,
        row.licenses.totals?.assigned ?? null,
        row.licenses.totals?.available ?? null,
      ]
    : [NOT_GRANTED_CELL, NOT_GRANTED_CELL, NOT_GRANTED_CELL];
  const assessment = row.assessment.granted
    ? [
        row.assessment.assessment?.createdAt.toISOString() ?? 'none',
        row.customer.currency,
        row.assessment.assessment?.potentialMonthly ?? null,
        row.assessment.assessment?.realizableNowMonthly ?? null,
        row.assessment.assessment?.realizableAtRenewalMonthly ?? null,
      ]
    : [
        NOT_GRANTED_CELL,
        row.customer.currency,
        NOT_GRANTED_CELL,
        NOT_GRANTED_CELL,
        NOT_GRANTED_CELL,
      ];
  const renewals = row.renewals.granted
    ? [row.renewals.dueIn90Days, row.renewals.nextDecideBy]
    : [NOT_GRANTED_CELL, NOT_GRANTED_CELL];
  return [
    row.customer.name,
    row.partner.name,
    row.grant.validUntil.toISOString().slice(0, 10),
    row.grant.permissions.join('; '),
    ...connection,
    ...licenses,
    ...assessment,
    ...renewals,
  ];
}
