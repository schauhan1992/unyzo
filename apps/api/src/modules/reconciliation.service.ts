import { createHash, randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { recordAllowed } from '@unyzo/auditing';
import { RECONCILIATION_CHECKS, RECONCILIATION_WINDOW_DAYS } from '@unyzo/contracts';
import { withTenantTransaction, type TrustedTenantContext } from '@unyzo/tenancy';
import type pg from 'pg';
import { ApiError } from '../http/errors.js';
import { PG_POOL } from '../tokens.js';

type Check = (typeof RECONCILIATION_CHECKS)[number];

interface ItemRow {
  connection_id: string;
  kind: Check;
  subscription_id: string | null;
  sku_id: string;
  sku_part_number: string | null;
  microsoft: string;
  unyzo: string;
}

interface MarkRow {
  connection_id: string;
  item_key: string;
  fingerprint: string;
  mark: 'RESOLVED' | 'EXPECTED';
  note: string;
  marked_by_user_id: string | null;
  display_name: string | null;
  marked_at: Date;
}

/** Paid seats: not a trial, and still running. */
const BILLED = `NOT is_trial AND status IN ('Enabled', 'Warning')`;

/**
 * Every difference in the organization's live connections' latest syncs (D43), each with the figures
 * on both sides. $1 is the organization's currency, $2 the window in days.
 */
const ITEMS_QUERY = `
  WITH conn AS (
    SELECT c.id, c.current_sync_run_id AS run, r.subscriptions_status
    FROM provider_connections c
    JOIN sync_runs r ON r.id = c.current_sync_run_id
    WHERE c.status IN ('ACTIVE', 'DEGRADED')
  ),
  subs AS (
    SELECT s.connection_id, s.subscription_id, s.sku_id, s.sku_part_number, s.status, s.is_trial,
           s.total_licenses, (s.next_lifecycle_at AT TIME ZONE 'UTC')::date AS ms_date,
           t.term_end, t.commitment, t.subscription_id IS NOT NULL AS has_terms,
           COALESCE(t.term_end, (s.next_lifecycle_at AT TIME ZONE 'UTC')::date) AS renews,
           d.decision, d.target_licenses
    FROM conn c
    JOIN commercial_subscriptions s ON s.sync_run_id = c.run
    LEFT JOIN subscription_terms t
      ON t.connection_id = s.connection_id AND t.subscription_id = s.subscription_id
    LEFT JOIN renewal_decisions d
      ON d.connection_id = s.connection_id AND d.subscription_id = s.subscription_id
  ),
  billed AS (SELECT * FROM subs WHERE ${BILLED}),
  skus AS (
    SELECT c.id AS connection_id, ts.sku_id, ts.sku_part_number, c.subscriptions_status,
           ts.enabled_units, ts.warning_units, ts.consumed_units
    FROM conn c JOIN tenant_skus ts ON ts.sync_run_id = c.run
  ),
  -- The current term's start for a license: its latest renewal date less one term.
  terms_start AS (
    SELECT connection_id, sku_id,
           max(renews - CASE commitment WHEN 'MONTHLY' THEN interval '1 month'
                                        WHEN 'TRIENNIAL' THEN interval '3 years'
                                        ELSE interval '1 year' END)::date AS since
    FROM billed WHERE renews IS NOT NULL GROUP BY connection_id, sku_id
  )
  SELECT connection_id, 'TERM_END_DIFFERS' AS kind, subscription_id, sku_id, sku_part_number,
         'Renews ' || ms_date AS microsoft, 'Term ends ' || term_end AS unyzo
  FROM billed WHERE term_end IS NOT NULL AND ms_date IS NOT NULL AND term_end <> ms_date
  UNION ALL
  SELECT connection_id, 'NO_TERMS', subscription_id, sku_id, sku_part_number,
         COALESCE('Renews ' || ms_date, 'No renewal date'), 'No terms entered'
  FROM billed WHERE NOT has_terms
  UNION ALL
  SELECT connection_id, 'REDUCTION_NOT_MADE', subscription_id, sku_id, sku_part_number,
         total_licenses || ' licenses, renews ' || renews,
         'Decided: reduce to ' || target_licenses
  FROM billed
  WHERE decision = 'REDUCE' AND total_licenses > target_licenses AND renews - current_date <= $2
  UNION ALL
  SELECT connection_id, 'CANCELLATION_NOT_MADE', subscription_id, sku_id, sku_part_number,
         status || ', renews ' || renews, 'Decided: cancel'
  FROM billed WHERE decision = 'CANCEL' AND renews - current_date <= $2
  UNION ALL
  SELECT k.connection_id, 'SEATS_DONT_ADD_UP', NULL, k.sku_id, k.sku_part_number,
         (k.enabled_units + k.warning_units) || ' licenses bought',
         'Subscriptions total ' || sum(s.total_licenses)
  FROM skus k
  JOIN subs s ON s.connection_id = k.connection_id AND s.sku_id = k.sku_id
             AND s.status IN ('Enabled', 'Warning')
  WHERE k.subscriptions_status = 'AVAILABLE'
  GROUP BY k.connection_id, k.sku_id, k.sku_part_number, k.enabled_units, k.warning_units
  HAVING sum(s.total_licenses) <> k.enabled_units + k.warning_units
  UNION ALL
  SELECT connection_id, 'NEEDS_ATTENTION', subscription_id, sku_id, sku_part_number,
         CASE WHEN is_trial AND status IN ('Enabled', 'Warning')
              THEN 'Trial ends ' || COALESCE(ms_date::text, 'soon')
              ELSE status || ' in Microsoft' END,
         'Act in Microsoft 365'
  FROM subs
  WHERE status IN ('Warning', 'Suspended', 'LockedOut')
     OR (is_trial AND status = 'Enabled' AND ms_date - current_date <= $2)
  UNION ALL
  SELECT b.connection_id, 'NO_PRICE', NULL, b.sku_id, min(b.sku_part_number),
         sum(b.total_licenses) || ' paid licenses', 'No price in ' || $1
  FROM billed b
  WHERE NOT EXISTS (
    SELECT 1 FROM price_book_entries p
    WHERE p.sku_id = b.sku_id AND p.currency = $1 AND p.effective_from <= current_date)
  GROUP BY b.connection_id, b.sku_id
  UNION ALL
  SELECT k.connection_id, 'FREED_SEATS_STILL_BOUGHT', NULL, k.sku_id, k.sku_part_number,
         (k.enabled_units - k.consumed_units) || ' licenses unassigned',
         f.seats || ' freed by license changes since ' || f.since
  FROM skus k
  JOIN LATERAL (
    SELECT count(*)::int AS seats,
           COALESCE(ts.since, current_date - 365) AS since
    FROM license_change_lines l
    JOIN license_change_requests r ON r.id = l.request_id
    LEFT JOIN terms_start ts ON ts.connection_id = k.connection_id AND ts.sku_id = k.sku_id
    WHERE r.connection_id = k.connection_id AND k.sku_id = ANY (l.remove_sku_ids)
      AND l.run_status = 'DONE' AND r.status IN ('COMPLETED', 'PARTLY_DONE')
      AND l.finished_at >= COALESCE(ts.since, current_date - 365)
    GROUP BY ts.since
  ) f ON true
  WHERE f.seats > 0 AND k.enabled_units - k.consumed_units > 0
  ORDER BY connection_id, kind, sku_part_number, subscription_id`;

/** The figures an item stands on. A mark made against other figures no longer applies (D44). */
function fingerprint(row: ItemRow): string {
  return createHash('sha256').update(`${row.kind}|${row.microsoft}|${row.unyzo}`).digest('hex');
}

function keyOf(row: Pick<ItemRow, 'kind' | 'subscription_id' | 'sku_id'>): string {
  return `${row.kind}:${row.subscription_id ?? row.sku_id}`;
}

/**
 * Subscription reconciliation (ADR-028): differences between Microsoft and Unyzo's records, worked
 * out each time (D45), and people's marks on them (D44). Read only towards Microsoft.
 */
@Injectable()
export class ReconciliationService {
  constructor(@Inject(PG_POOL) private readonly pool: pg.Pool) {}

  list(tenant: TrustedTenantContext) {
    return withTenantTransaction(this.pool, tenant, async (_db, client) => {
      const items = await this.items(client, tenant);
      const today = await client.query<{ today: string }>('SELECT current_date::text AS today');
      return {
        today: today.rows[0]?.today ?? '',
        open: items.filter((i) => !i.mark).length,
        data: items,
      };
    });
  }

  /** Marks one item as shown, or clears its mark. Refused if its figures changed meanwhile. */
  mark(
    tenant: TrustedTenantContext,
    body: {
      connectionId: string;
      key: string;
      fingerprint: string;
      mark: 'RESOLVED' | 'EXPECTED' | null;
      note: string | null;
    },
    correlationId: string,
  ) {
    return withTenantTransaction(this.pool, tenant, async (db, client) => {
      const items = await this.items(client, tenant);
      const item = items.find((i) => i.connectionId === body.connectionId && i.key === body.key);
      if (!item) throw new ApiError(404, 'NOT_FOUND', 'That difference isn’t there now');
      if (item.fingerprint !== body.fingerprint) {
        throw new ApiError(
          409,
          'VERSION_CONFLICT',
          'The figures changed since they were shown. Look again',
        );
      }
      if (body.mark === null) {
        await client.query(
          'DELETE FROM reconciliation_marks WHERE connection_id = $1 AND item_key = $2',
          [body.connectionId, body.key],
        );
      } else {
        if (!body.note) throw new ApiError(400, 'NOTE_REQUIRED', 'Say why when marking it');
        await client.query(
          `INSERT INTO reconciliation_marks (id, organization_id, connection_id, item_key,
             fingerprint, mark, note, marked_by_user_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (organization_id, connection_id, item_key) DO UPDATE
           SET fingerprint = EXCLUDED.fingerprint, mark = EXCLUDED.mark, note = EXCLUDED.note,
               marked_by_user_id = EXCLUDED.marked_by_user_id, marked_at = now()`,
          [
            randomUUID(),
            tenant.organizationId,
            body.connectionId,
            body.key,
            body.fingerprint,
            body.mark,
            body.note,
            tenant.userId,
          ],
        );
      }
      await recordAllowed(db, tenant, {
        action: body.mark ? 'reconciliation.marked' : 'reconciliation.unmarked',
        correlationId,
        targetType: 'connection',
        targetId: body.connectionId,
        // The note stays in the marks table: audit metadata never carries free text.
        metadata: { check: item.check, key: body.key, ...(body.mark ? { mark: body.mark } : {}) },
      });
      const after = await this.items(client, tenant);
      const saved = after.find((i) => i.connectionId === body.connectionId && i.key === body.key);
      if (!saved) throw new Error('The item disappeared while it was being marked');
      return saved;
    });
  }

  private async items(client: pg.PoolClient, tenant: TrustedTenantContext) {
    const org = await client.query<{ currency: string }>(
      'SELECT currency FROM organizations WHERE id = $1',
      [tenant.organizationId],
    );
    const { rows } = await client.query<ItemRow>(ITEMS_QUERY, [
      org.rows[0]?.currency ?? 'INR',
      RECONCILIATION_WINDOW_DAYS,
    ]);
    const marks = await client.query<MarkRow>(
      `SELECT m.connection_id, m.item_key, m.fingerprint, m.mark, m.note, m.marked_by_user_id,
              u.display_name, m.marked_at
       FROM reconciliation_marks m LEFT JOIN users u ON u.id = m.marked_by_user_id`,
    );
    const byKey = new Map(marks.rows.map((m) => [`${m.connection_id}|${m.item_key}`, m]));
    return rows.map((row) => {
      const key = keyOf(row);
      const print = fingerprint(row);
      const mark = byKey.get(`${row.connection_id}|${key}`);
      // A mark made against other figures doesn't apply: the item is open again.
      const current = mark && mark.fingerprint === print ? mark : null;
      return {
        connectionId: row.connection_id,
        key,
        check: row.kind,
        subscriptionId: row.subscription_id,
        skuId: row.sku_id,
        skuPartNumber: row.sku_part_number,
        microsoft: row.microsoft,
        unyzo: row.unyzo,
        fingerprint: print,
        mark: current
          ? {
              status: current.mark,
              note: current.note,
              by:
                current.marked_by_user_id && current.display_name !== null
                  ? { id: current.marked_by_user_id, displayName: current.display_name }
                  : null,
              at: current.marked_at,
            }
          : null,
      };
    });
  }
}
