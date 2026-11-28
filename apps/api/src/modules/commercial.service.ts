import { Inject, Injectable } from '@nestjs/common';
import { recordAllowed } from '@unyzo/auditing';
import { RENEWAL_HORIZON_DAYS, RENEWAL_NOTICE_DAYS } from '@unyzo/optimization';
import { withTenantTransaction, type TrustedTenantContext } from '@unyzo/tenancy';
import type pg from 'pg';
import { ApiError } from '../http/errors.js';
import { PG_POOL } from '../tokens.js';

type Commitment = 'MONTHLY' | 'ANNUAL' | 'TRIENNIAL';

export interface TermsInput {
  commitment: Commitment;
  billingFrequency: Commitment;
  termEnd: string | null;
  noticeDays: number;
  version: number | null;
}

/**
 * Subscriptions, contract terms and the price book (ADR-015). Every amount is calculated by Postgres
 * as `numeric` and returned as text, so no money passes through a JavaScript number (DON'T 16).
 */
@Injectable()
export class CommercialService {
  constructor(@Inject(PG_POOL) private readonly pool: pg.Pool) {}

  subscriptions(tenant: TrustedTenantContext, connectionId: string) {
    return withTenantTransaction(this.pool, tenant, async (_db, client) => {
      const { rows: found } = await client.query<{
        status: 'ACTIVE' | 'DEGRADED' | 'REVOKED' | 'DISCONNECTED';
        last_synced_at: Date | null;
        run_id: string | null;
        subscriptions_status: 'AVAILABLE' | 'PERMISSION_MISSING' | 'UNAVAILABLE' | null;
        subscription_count: number | null;
        currency: string;
      }>(
        `SELECT c.status, c.last_synced_at, c.current_sync_run_id AS run_id,
                r.subscriptions_status, r.subscription_count, o.currency
         FROM provider_connections c
         JOIN organizations o ON o.id = c.organization_id
         LEFT JOIN sync_runs r ON r.id = c.current_sync_run_id
         WHERE c.id = $1 AND c.organization_id = $2`,
        [connectionId, tenant.organizationId],
      );
      const connection = found[0];
      if (!connection) throw new ApiError(404, 'NOT_FOUND', 'Connection not found');

      const { rows } = connection.run_id
        ? await client.query<SubscriptionRow>(SUBSCRIPTIONS_QUERY, [
            connection.run_id,
            connection.currency,
          ])
        : { rows: [] as SubscriptionRow[] };
      return {
        connectionId,
        connectionStatus: connection.status,
        syncedAt: connection.run_id ? connection.last_synced_at : null,
        subscriptions: connection.subscriptions_status
          ? { status: connection.subscriptions_status, count: connection.subscription_count }
          : null,
        currency: connection.currency,
        data: rows.map(toSubscriptionView),
      };
    });
  }

  /**
   * Records a subscription's terms. The version guards against two people saving at once: the first
   * save needs `version: null`, each later one the version it read.
   */
  setTerms(
    tenant: TrustedTenantContext,
    connectionId: string,
    subscriptionId: string,
    input: TermsInput,
    correlationId: string,
  ) {
    const id = subscriptionId.toLowerCase();
    return withTenantTransaction(this.pool, tenant, async (db, client) => {
      const { rows: present } = await client.query(
        `SELECT 1 FROM commercial_subscriptions s
         JOIN provider_connections c ON c.current_sync_run_id = s.sync_run_id
         WHERE c.id = $1 AND c.organization_id = $2 AND s.subscription_id = $3`,
        [connectionId, tenant.organizationId, id],
      );
      if (present.length === 0) {
        throw new ApiError(404, 'NOT_FOUND', 'Subscription not found in the last complete sync');
      }
      const { rows: existing } = await client.query<TermsRow>(
        `SELECT commitment, billing_frequency, term_end::text AS term_end, notice_days, version,
                updated_at
         FROM subscription_terms
         WHERE organization_id = $1 AND connection_id = $2 AND subscription_id = $3
         FOR UPDATE`,
        [tenant.organizationId, connectionId, id],
      );
      const before = existing[0];
      if ((before?.version ?? null) !== input.version) {
        throw new ApiError(
          409,
          'VERSION_CONFLICT',
          'Someone else changed these terms first. Reload them, then save again.',
        );
      }

      const { rows: saved } = before
        ? await client.query<TermsRow>(
            `UPDATE subscription_terms
             SET commitment = $4, billing_frequency = $5, term_end = $6, notice_days = $7,
                 version = version + 1, updated_by_user_id = $8, updated_at = now()
             WHERE organization_id = $1 AND connection_id = $2 AND subscription_id = $3
             RETURNING commitment, billing_frequency, term_end::text AS term_end, notice_days,
                       version, updated_at`,
            [
              tenant.organizationId,
              connectionId,
              id,
              input.commitment,
              input.billingFrequency,
              input.termEnd,
              input.noticeDays,
              tenant.userId,
            ],
          )
        : await client.query<TermsRow>(
            `INSERT INTO subscription_terms (id, organization_id, connection_id, subscription_id,
               commitment, billing_frequency, term_end, notice_days, updated_by_user_id)
             VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8)
             RETURNING commitment, billing_frequency, term_end::text AS term_end, notice_days,
                       version, updated_at`,
            [
              tenant.organizationId,
              connectionId,
              id,
              input.commitment,
              input.billingFrequency,
              input.termEnd,
              input.noticeDays,
              tenant.userId,
            ],
          );
      const after = saved[0];
      if (!after) throw new Error('Subscription terms were not saved');
      await recordAllowed(db, tenant, {
        action: 'subscription.terms_updated',
        correlationId,
        targetType: 'subscription',
        targetId: id,
        metadata: {
          connectionId,
          version: after.version,
          commitment: after.commitment,
          billingFrequency: after.billing_frequency,
          termEnd: after.term_end,
          noticeDays: after.notice_days,
          previousCommitment: before?.commitment ?? null,
          previousTermEnd: before?.term_end ?? null,
          previousNoticeDays: before?.notice_days ?? null,
        },
      });
      return toTermsView(after);
    });
  }

  /**
   * The renewals pipeline (UNY-030, ADR-021): every billed subscription in each connection's last
   * complete sync, with its renewal date, notice deadline, today's cost and any recorded decision,
   * soonest deadline first. Dates nobody knows stay null: nothing is guessed.
   */
  renewals(tenant: TrustedTenantContext) {
    return withTenantTransaction(this.pool, tenant, (_db, client) =>
      this.renewalsIn(client, tenant),
    );
  }

  /** The same, in a transaction the caller already opened in the tenant's context (ADR-025). */
  async renewalsIn(client: pg.PoolClient, tenant: TrustedTenantContext) {
    const { rows: org } = await client.query<{ currency: string; today: string }>(
      'SELECT currency, current_date::text AS today FROM organizations WHERE id = $1',
      [tenant.organizationId],
    );
    const organization = org[0];
    if (!organization) throw new ApiError(404, 'NOT_FOUND', 'Organization not found');
    const { rows } = await client.query<RenewalRow>(RENEWALS_QUERY, [
      tenant.organizationId,
      organization.currency,
    ]);
    return {
      currency: organization.currency,
      today: organization.today,
      data: rows.map(toRenewalView),
    };
  }

  /**
   * Records what the organization plans to do at renewal (decision D14), guarded like the terms:
   * `version: null` the first time, then the version read. Changes nothing in Microsoft 365. Audited,
   * without the note, which is free text.
   */
  setRenewalDecision(
    tenant: TrustedTenantContext,
    connectionId: string,
    subscriptionId: string,
    input: RenewalDecisionInput,
    correlationId: string,
  ) {
    const id = subscriptionId.toLowerCase();
    return withTenantTransaction(this.pool, tenant, async (db, client) => {
      const { rows: present } = await client.query(
        `SELECT 1 FROM commercial_subscriptions s
         JOIN provider_connections c ON c.current_sync_run_id = s.sync_run_id
         WHERE c.id = $1 AND c.organization_id = $2 AND s.subscription_id = $3`,
        [connectionId, tenant.organizationId, id],
      );
      if (present.length === 0) {
        throw new ApiError(404, 'NOT_FOUND', 'Subscription not found in the last complete sync');
      }
      const { rows: existing } = await client.query<DecisionRow>(
        `SELECT decision, target_licenses, note, version, updated_at FROM renewal_decisions
         WHERE organization_id = $1 AND connection_id = $2 AND subscription_id = $3
         FOR UPDATE`,
        [tenant.organizationId, connectionId, id],
      );
      const before = existing[0];
      if ((before?.version ?? null) !== input.version) {
        throw new ApiError(
          409,
          'VERSION_CONFLICT',
          'Someone else changed this decision first. Reload it, then save again.',
        );
      }
      const note = input.note || null;
      const values = [
        tenant.organizationId,
        connectionId,
        id,
        input.decision,
        input.targetLicenses,
        note,
        tenant.userId,
      ];
      const { rows: saved } = before
        ? await client.query<DecisionRow>(
            `UPDATE renewal_decisions
             SET decision = $4, target_licenses = $5, note = $6, version = version + 1,
                 updated_by_user_id = $7, updated_at = now()
             WHERE organization_id = $1 AND connection_id = $2 AND subscription_id = $3
             RETURNING decision, target_licenses, note, version, updated_at`,
            values,
          )
        : await client.query<DecisionRow>(
            `INSERT INTO renewal_decisions (id, organization_id, connection_id, subscription_id,
               decision, target_licenses, note, updated_by_user_id)
             VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7)
             RETURNING decision, target_licenses, note, version, updated_at`,
            values,
          );
      const after = saved[0];
      if (!after) throw new Error('Renewal decision was not saved');
      await recordAllowed(db, tenant, {
        action: 'renewal.decision_recorded',
        correlationId,
        targetType: 'subscription',
        targetId: id,
        metadata: {
          connectionId,
          version: after.version,
          decision: after.decision,
          targetLicenses: after.target_licenses,
          previousDecision: before?.decision ?? null,
          hasNote: note !== null,
        },
      });
      return toDecisionView(after);
    });
  }

  priceBook(tenant: TrustedTenantContext) {
    return withTenantTransaction(this.pool, tenant, async (_db, client) => {
      const { rows } = await client.query<PriceRow & { org_currency: string }>(
        `SELECT o.currency AS org_currency, p.id, p.sku_id, p.unit_price_monthly::text AS unit_price,
                p.currency, p.effective_from::text AS effective_from, p.created_at,
                ${PART_NUMBER} AS sku_part_number
         FROM organizations o
         LEFT JOIN price_book_entries p ON p.organization_id = o.id
         WHERE o.id = $1
         ORDER BY sku_part_number NULLS LAST, p.sku_id, p.effective_from DESC`,
        [tenant.organizationId],
      );
      const currency = rows[0]?.org_currency;
      if (!currency) throw new ApiError(404, 'NOT_FOUND', 'Organization not found');
      return { currency, data: rows.filter((row) => row.id !== null).map(toPriceView) };
    });
  }

  /** Adds a price in the organization's own currency. A second price for the same day is refused. */
  addPrice(
    tenant: TrustedTenantContext,
    input: { skuId: string; unitPriceMonthly: string; effectiveFrom: string },
    correlationId: string,
  ) {
    return withTenantTransaction(this.pool, tenant, async (db, client) => {
      let rows: PriceRow[];
      try {
        ({ rows } = await client.query<PriceRow>(
          `INSERT INTO price_book_entries (id, organization_id, sku_id, currency,
             unit_price_monthly, effective_from, created_by_user_id)
           SELECT gen_random_uuid(), o.id, $2, o.currency, $3::numeric, $4, $5
           FROM organizations o WHERE o.id = $1
           RETURNING id, sku_id, unit_price_monthly::text AS unit_price, currency,
                     effective_from::text AS effective_from, created_at,
                     NULL::text AS sku_part_number`,
          [
            tenant.organizationId,
            input.skuId.toLowerCase(),
            input.unitPriceMonthly,
            input.effectiveFrom,
            tenant.userId,
          ],
        ));
      } catch (error) {
        if ((error as { code?: string }).code === '23505') {
          throw new ApiError(
            409,
            'PRICE_EXISTS',
            'This product already has a price from that date. Remove it first to replace it.',
          );
        }
        throw error;
      }
      const entry = rows[0];
      if (!entry) throw new ApiError(404, 'NOT_FOUND', 'Organization not found');
      const { rows: named } = await client.query<{ sku_part_number: string | null }>(
        `SELECT ${PART_NUMBER} AS sku_part_number FROM (SELECT $1::uuid AS sku_id) p`,
        [entry.sku_id],
      );
      await recordAllowed(db, tenant, {
        action: 'price_book.entry_added',
        correlationId,
        targetType: 'price_book_entry',
        targetId: entry.id,
        metadata: {
          skuId: entry.sku_id,
          unitPriceMonthly: entry.unit_price,
          currency: entry.currency,
          effectiveFrom: entry.effective_from,
        },
      });
      return toPriceView({ ...entry, sku_part_number: named[0]?.sku_part_number ?? null });
    });
  }

  removePrice(tenant: TrustedTenantContext, entryId: string, correlationId: string) {
    return withTenantTransaction(this.pool, tenant, async (db, client) => {
      const { rows } = await client.query<{
        sku_id: string;
        unit_price: string;
        currency: string;
        effective_from: string;
      }>(
        `DELETE FROM price_book_entries WHERE id = $1 AND organization_id = $2
         RETURNING sku_id, unit_price_monthly::text AS unit_price, currency,
                   effective_from::text AS effective_from`,
        [entryId, tenant.organizationId],
      );
      const removed = rows[0];
      if (!removed) throw new ApiError(404, 'NOT_FOUND', 'Price not found');
      await recordAllowed(db, tenant, {
        action: 'price_book.entry_removed',
        correlationId,
        targetType: 'price_book_entry',
        targetId: entryId,
        metadata: {
          skuId: removed.sku_id,
          unitPriceMonthly: removed.unit_price,
          currency: removed.currency,
          effectiveFrom: removed.effective_from,
        },
      });
    });
  }
}

/** A product's name, from any current snapshot of the organization's connections. */
const PART_NUMBER = `(
  SELECT ts.sku_part_number FROM tenant_skus ts
  JOIN provider_connections c ON c.current_sync_run_id = ts.sync_run_id
  WHERE ts.sku_id = p.sku_id
  ORDER BY c.last_synced_at DESC NULLS LAST LIMIT 1)`;

/**
 * The run's subscriptions with their terms, and the price in force today in the organization's
 * currency. The term's end is the one entered, otherwise Microsoft's date. Cost is price × licenses.
 */
const SUBSCRIPTIONS_QUERY = `
  SELECT s.subscription_id, s.commerce_subscription_id, s.sku_id, s.sku_part_number, s.status,
         s.is_trial, s.total_licenses, s.next_lifecycle_at,
         t.commitment, t.billing_frequency, t.term_end::text AS term_end, t.notice_days, t.version,
         t.updated_at,
         e.term_end::text AS effective_end,
         (e.term_end - COALESCE(t.notice_days, 0))::text AS decide_by,
         pr.unit_price_monthly::text AS unit_price, pr.currency AS price_currency,
         pr.effective_from::text AS price_from,
         (pr.unit_price_monthly * s.total_licenses)::text AS monthly_cost
  FROM commercial_subscriptions s
  LEFT JOIN subscription_terms t
    ON t.connection_id = s.connection_id AND t.subscription_id = s.subscription_id
  CROSS JOIN LATERAL (
    SELECT COALESCE(t.term_end, (s.next_lifecycle_at AT TIME ZONE 'UTC')::date) AS term_end
  ) e
  LEFT JOIN LATERAL (
    SELECT unit_price_monthly, currency, effective_from FROM price_book_entries pb
    WHERE pb.organization_id = s.organization_id AND pb.sku_id = s.sku_id
      AND pb.currency = $2 AND pb.effective_from <= current_date
    ORDER BY pb.effective_from DESC LIMIT 1
  ) pr ON true
  WHERE s.sync_run_id = $1
  ORDER BY s.sku_part_number, s.subscription_id`;

/** OPT-006's windows, so the pipeline and the rule agree on what's close. */
const DECIDE_SOON_DAYS = RENEWAL_NOTICE_DAYS;
const UPCOMING_DAYS = RENEWAL_HORIZON_DAYS;

/**
 * Billed subscriptions in each connection's last complete sync. Trials and ended subscriptions renew
 * nothing. $1 is the organization, $2 its currency for today's price.
 */
const RENEWALS_QUERY = `
  SELECT s.connection_id, s.subscription_id, s.commerce_subscription_id, s.sku_id,
         s.sku_part_number, s.status, s.total_licenses, ts.consumed_units AS assigned,
         t.commitment, e.renews::text AS renews, (e.renews - current_date) AS days_to_renew,
         (e.renews - COALESCE(t.notice_days, 0))::text AS decide_by,
         (e.renews - COALESCE(t.notice_days, 0)) - current_date AS days_to_decide,
         pr.unit_price_monthly::text AS unit_price,
         (pr.unit_price_monthly * s.total_licenses)::text AS monthly_cost,
         d.decision, d.target_licenses, d.note, d.version, d.updated_at
  FROM provider_connections c
  JOIN commercial_subscriptions s ON s.sync_run_id = c.current_sync_run_id
  LEFT JOIN tenant_skus ts ON ts.sync_run_id = s.sync_run_id AND ts.sku_id = s.sku_id
  LEFT JOIN subscription_terms t
    ON t.connection_id = s.connection_id AND t.subscription_id = s.subscription_id
  CROSS JOIN LATERAL (
    SELECT COALESCE(t.term_end, (s.next_lifecycle_at AT TIME ZONE 'UTC')::date) AS renews
  ) e
  LEFT JOIN LATERAL (
    SELECT unit_price_monthly FROM price_book_entries pb
    WHERE pb.organization_id = s.organization_id AND pb.sku_id = s.sku_id
      AND pb.currency = $2 AND pb.effective_from <= current_date
    ORDER BY pb.effective_from DESC LIMIT 1
  ) pr ON true
  LEFT JOIN renewal_decisions d
    ON d.connection_id = s.connection_id AND d.subscription_id = s.subscription_id
  WHERE c.organization_id = $1 AND NOT s.is_trial AND s.status IN ('Enabled', 'Warning')
  ORDER BY days_to_decide NULLS LAST, s.sku_part_number, s.subscription_id`;

type RenewalDecision = 'RENEW' | 'REDUCE' | 'CANCEL';

export interface RenewalDecisionInput {
  decision: RenewalDecision;
  targetLicenses: number | null;
  note?: string | undefined;
  version: number | null;
}

interface DecisionRow {
  decision: RenewalDecision;
  target_licenses: number | null;
  note: string | null;
  version: number;
  updated_at: Date;
}

interface RenewalRow {
  connection_id: string;
  subscription_id: string;
  commerce_subscription_id: string | null;
  sku_id: string;
  sku_part_number: string;
  status: string;
  total_licenses: number;
  assigned: number | null;
  commitment: Commitment | null;
  renews: string | null;
  days_to_renew: number | null;
  decide_by: string | null;
  days_to_decide: number | null;
  unit_price: string | null;
  monthly_cost: string | null;
  decision: RenewalDecision | null;
  target_licenses: number | null;
  note: string | null;
  version: number | null;
  updated_at: Date | null;
}

function toDecisionView(row: DecisionRow) {
  return {
    decision: row.decision,
    targetLicenses: row.target_licenses,
    note: row.note,
    version: row.version,
    updatedAt: row.updated_at,
  };
}

/** Where a renewal stands, from its notice deadline and renewal date. */
export function renewalStage(daysToDecide: number | null, daysToRenew: number | null) {
  if (daysToDecide === null || daysToRenew === null) return 'NO_DATE' as const;
  if (daysToDecide < 0) return 'NOTICE_PASSED' as const;
  if (daysToDecide <= DECIDE_SOON_DAYS) return 'DECIDE_SOON' as const;
  if (daysToRenew <= UPCOMING_DAYS) return 'UPCOMING' as const;
  return 'LATER' as const;
}

function toRenewalView(row: RenewalRow) {
  return {
    connectionId: row.connection_id,
    subscriptionId: row.subscription_id,
    commerceSubscriptionId: row.commerce_subscription_id,
    skuId: row.sku_id,
    skuPartNumber: row.sku_part_number,
    status: row.status,
    totalLicenses: row.total_licenses,
    assignedLicenses: row.assigned,
    commitment: row.commitment,
    renewsOn: row.renews,
    decideBy: row.decide_by,
    daysToDecide: row.days_to_decide,
    stage: renewalStage(row.days_to_decide, row.days_to_renew),
    unitPriceMonthly: row.unit_price,
    monthlyCost: row.monthly_cost,
    decision:
      row.decision && row.version !== null && row.updated_at
        ? toDecisionView({
            decision: row.decision,
            target_licenses: row.target_licenses,
            note: row.note,
            version: row.version,
            updated_at: row.updated_at,
          })
        : null,
  };
}

interface TermsRow {
  commitment: Commitment;
  billing_frequency: Commitment;
  term_end: string | null;
  notice_days: number;
  version: number;
  updated_at: Date;
}

interface SubscriptionRow {
  subscription_id: string;
  commerce_subscription_id: string | null;
  sku_id: string;
  sku_part_number: string;
  status: string;
  is_trial: boolean;
  total_licenses: number;
  next_lifecycle_at: Date | null;
  commitment: Commitment | null;
  billing_frequency: Commitment | null;
  term_end: string | null;
  notice_days: number | null;
  version: number | null;
  updated_at: Date | null;
  effective_end: string | null;
  decide_by: string | null;
  unit_price: string | null;
  price_currency: string | null;
  price_from: string | null;
  monthly_cost: string | null;
}

interface PriceRow {
  id: string;
  sku_id: string;
  unit_price: string;
  currency: string;
  effective_from: string;
  created_at: Date;
  sku_part_number: string | null;
}

function toTermsView(row: TermsRow) {
  return {
    commitment: row.commitment,
    billingFrequency: row.billing_frequency,
    termEnd: row.term_end,
    noticeDays: row.notice_days,
    version: row.version,
    updatedAt: row.updated_at,
  };
}

function toSubscriptionView(row: SubscriptionRow) {
  const hasTerms =
    row.commitment !== null &&
    row.billing_frequency !== null &&
    row.notice_days !== null &&
    row.version !== null &&
    row.updated_at !== null;
  return {
    subscriptionId: row.subscription_id,
    commerceSubscriptionId: row.commerce_subscription_id,
    skuId: row.sku_id,
    skuPartNumber: row.sku_part_number,
    status: row.status,
    isTrial: row.is_trial,
    totalLicenses: row.total_licenses,
    renewsOrEndsAt: row.next_lifecycle_at,
    terms: hasTerms
      ? toTermsView({
          commitment: row.commitment as Commitment,
          billing_frequency: row.billing_frequency as Commitment,
          term_end: row.term_end,
          notice_days: row.notice_days as number,
          version: row.version as number,
          updated_at: row.updated_at as Date,
        })
      : null,
    termEnd: row.effective_end,
    decideBy: row.decide_by,
    price:
      row.unit_price && row.price_currency && row.price_from
        ? {
            unitPriceMonthly: row.unit_price,
            currency: row.price_currency,
            effectiveFrom: row.price_from,
          }
        : null,
    monthlyCost: row.monthly_cost,
  };
}

function toPriceView(row: PriceRow) {
  return {
    id: row.id,
    skuId: row.sku_id,
    skuPartNumber: row.sku_part_number,
    unitPriceMonthly: row.unit_price,
    currency: row.currency,
    effectiveFrom: row.effective_from,
    createdAt: row.created_at,
  };
}
