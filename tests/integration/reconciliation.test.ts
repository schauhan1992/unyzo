import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appPool, Fixtures, startApi, uuidSequence, type TestUser } from '../support/fixtures.js';

/**
 * Subscription reconciliation (ADR-028, Phase 3 slice 5b, UNY-035): differences between Microsoft and
 * Unyzo's records, worked out live, and marked Resolved or Expected by the customer (D43 to D46).
 */

const fixtures = new Fixtures(uuidSequence('e2000000'));
let app: NestExpressApplication;

const E5 = '06ebc4ee-1bb5-47dd-8120-11324bc54e06';
const E3 = '05e9a617-0261-4cee-bb44-138d3ef5d965';
const VISIO = 'c5928f49-12ba-48f7-ada3-0d743a3601d5';
const BI = 'f8a1db68-be16-40ed-86d5-cb42ce701560';
const PROJECT = 'a10d5e58-74da-4312-95c8-76be4e5b75a0';

const api = () => request(app.getHttpServer());
const as = (user: TestUser, organizationId: string) => ({
  authorization: `Bearer ${user.token}`,
  'x-organization-id': organizationId,
});

interface Item {
  key: string;
  check: string;
  subscriptionId: string | null;
  skuId: string;
  microsoft: string;
  unyzo: string;
  fingerprint: string;
  connectionId: string;
  mark: { status: string; note: string; by: { id: string } | null } | null;
}

let org: string;
let owner: TestUser;
let auditor: TestUser;
let connection: string;
const subs = { e5: '', e3: '', visio: '', trial: '', project: '' };

const days = (n: number) => `now() + interval '${n} days'`;

beforeAll(async () => {
  app = await startApi();
  org = await fixtures.organization('BUSINESS', 'Contoso');
  owner = await fixtures.user('Owner');
  await fixtures.member(org, owner.id, 'business_owner');
  auditor = await fixtures.user('Auditor');
  await fixtures.member(org, auditor.id, 'business_auditor');
  const approver = await fixtures.user('Approver');
  await fixtures.member(org, approver.id, 'business_owner');

  connection = fixtures.id();
  const run = fixtures.id();
  const q = (sql: string, params: unknown[]) => fixtures.admin.query(sql, params);
  await q(
    `INSERT INTO provider_connections (id, organization_id, provider, external_tenant_id, status,
       connected_by_user_id, last_synced_at)
     VALUES ($1, $2, 'MICROSOFT_365', $3, 'ACTIVE', $4, now())`,
    [connection, org, fixtures.id(), owner.id],
  );
  await q(
    `INSERT INTO sync_runs (id, organization_id, connection_id, trigger, status, stage, started_at,
       finished_at, subscriptions_status, subscription_count)
     VALUES ($1, $2, $3, 'MANUAL', 'COMPLETE', 'FINALIZING', now(), now(), 'AVAILABLE', 4)`,
    [run, org, connection],
  );
  // License: bought (enabled + warning) and assigned.
  for (const [sku, part, enabled, warning, consumed] of [
    [E5, 'SPE_E5', 10, 0, 6],
    [E3, 'SPE_E3', 5, 0, 5],
    [VISIO, 'VISIOCLIENT', 0, 2, 2],
    [BI, 'POWER_BI_PRO', 1, 0, 1],
    [PROJECT, 'PROJECTPROFESSIONAL', 3, 0, 3],
  ] as const) {
    await q(
      `INSERT INTO tenant_skus (id, organization_id, connection_id, sync_run_id, sku_id,
         sku_part_number, applies_to, capability_status, enabled_units, warning_units,
         suspended_units, locked_out_units, consumed_units)
       VALUES ($1, $2, $3, $4, $5, $6, 'User', 'Enabled', $7, $8, 0, 0, $9)`,
      [fixtures.id(), org, connection, run, sku, part, enabled, warning, consumed],
    );
  }
  // E5: 8 licenses (Microsoft lists 10), renewing in 20 days. E3: 5, in 200 days, no terms.
  // Visio: 2 in warning, in 10 days. Power BI: a trial ending in 5 days.
  for (const [key, sku, part, status, trial, total, renewsIn] of [
    ['e5', E5, 'SPE_E5', 'Enabled', false, 8, 20],
    ['e3', E3, 'SPE_E3', 'Enabled', false, 5, 200],
    ['visio', VISIO, 'VISIOCLIENT', 'Warning', false, 2, 10],
    ['trial', BI, 'POWER_BI_PRO', 'Enabled', true, 1, 5],
    // In order: terms match, already reduced to the decision, priced, and no seat spare.
    ['project', PROJECT, 'PROJECTPROFESSIONAL', 'Enabled', false, 3, 10],
  ] as const) {
    const id = fixtures.id();
    subs[key] = id;
    await q(
      `INSERT INTO commercial_subscriptions (id, organization_id, connection_id, sync_run_id,
         subscription_id, commerce_subscription_id, sku_id, sku_part_number, status, is_trial,
         total_licenses, next_lifecycle_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, ${days(renewsIn)})`,
      [fixtures.id(), org, connection, run, id, `c-${key}`, sku, part, status, trial, total],
    );
  }
  await q('UPDATE provider_connections SET current_sync_run_id = $2 WHERE id = $1', [
    connection,
    run,
  ]);
  // Terms: E5 entered ten days before Microsoft's date; Visio matching Microsoft's.
  await q(
    `INSERT INTO subscription_terms (id, organization_id, connection_id, subscription_id,
       commitment, billing_frequency, term_end, notice_days)
     VALUES ($1, $2, $3, $4, 'ANNUAL', 'MONTHLY', (${days(10)})::date, 0),
            ($5, $2, $3, $6, 'ANNUAL', 'MONTHLY', (${days(10)})::date, 0),
            ($7, $2, $3, $8, 'ANNUAL', 'MONTHLY', (${days(10)})::date, 0)`,
    [
      fixtures.id(),
      org,
      connection,
      subs.e5,
      fixtures.id(),
      subs.visio,
      fixtures.id(),
      subs.project,
    ],
  );
  // Decisions: reduce E5 to 6, cancel Visio; Project already at its target; E3 cancelled, but its
  // renewal is 200 days away.
  await q(
    `INSERT INTO renewal_decisions (id, organization_id, connection_id, subscription_id, decision,
       target_licenses)
     VALUES ($1, $2, $3, $4, 'REDUCE', 6), ($5, $2, $3, $6, 'CANCEL', NULL),
            ($7, $2, $3, $8, 'REDUCE', 3), ($9, $2, $3, $10, 'CANCEL', NULL)`,
    [
      fixtures.id(),
      org,
      connection,
      subs.e5,
      fixtures.id(),
      subs.visio,
      fixtures.id(),
      subs.project,
      fixtures.id(),
      subs.e3,
    ],
  );
  // Prices for E5, Visio and Project; E3 only in another currency.
  for (const [sku, currency] of [
    [E5, 'INR'],
    [VISIO, 'INR'],
    [PROJECT, 'INR'],
    [E3, 'USD'],
  ] as const) {
    await q(
      `INSERT INTO price_book_entries (id, organization_id, sku_id, currency, unit_price_monthly,
         effective_from)
       VALUES ($1, $2, $3, $4, 1000, '2026-01-01')`,
      [fixtures.id(), org, sku, currency],
    );
  }
  // Unyzo removed one E5 license an hour ago, in a completed run (ADR-027).
  const request = fixtures.id();
  await q(
    `INSERT INTO license_change_requests (id, organization_id, connection_id, source, reason,
       status, requested_by_user_id, dry_run_at, approved_by_user_id, approved_at,
       approval_expires_at, run_by_user_id, run_started_at, finished_at)
     VALUES ($1, $2, $3, 'MANUAL', 'Clean-up', 'COMPLETED', $4, now(), $5, now(),
       now() + interval '14 days', $4, now(), now())`,
    [request, org, connection, owner.id, approver.id],
  );
  await q(
    `INSERT INTO license_change_lines (id, organization_id, request_id, position, user_object_id,
       user_principal_name, change, remove_sku_ids, check_result, run_status, finished_at,
       request_open)
     VALUES ($1, $2, $3, 1, $4, 'a@contoso.example', 'REMOVE', $5, 'OK', 'DONE', now(), false),
            -- Before this term began: not counted.
            ($6, $2, $3, 2, $7, 'b@contoso.example', 'REMOVE', $5, 'OK', 'DONE',
             now() - interval '2 years', false),
            -- A Project seat freed, but given out again since: none spare, so nothing to list.
            ($8, $2, $3, 3, $9, 'c@contoso.example', 'REMOVE', $10, 'OK', 'DONE', now(), false)`,
    [
      fixtures.id(),
      org,
      request,
      fixtures.id(),
      [E5],
      fixtures.id(),
      fixtures.id(),
      fixtures.id(),
      fixtures.id(),
      [PROJECT],
    ],
  );
});

afterAll(async () => {
  await app.close();
  await fixtures.close();
});

async function list(who: TestUser, organizationId = org) {
  const response = await api().get('/v1/reconciliation').set(as(who, organizationId)).expect(200);
  return response.body as { today: string; open: number; data: Item[] };
}

const summary = (items: Item[]) =>
  items.map((i) => `${i.check}: ${i.microsoft} | ${i.unyzo}`).sort();

function find(items: Item[], check: string) {
  const found = items.find((i) => i.check === check);
  if (!found) throw new Error(`No ${check} item`);
  return found;
}

describe('Subscription reconciliation (D43, D45)', () => {
  it('lists each difference with both sides, worked out now', async () => {
    const { data, open } = await list(auditor);
    const today = (await list(owner)).today;
    const plus = (n: number, years = 0) => {
      const d = new Date(`${today}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() + n);
      d.setUTCFullYear(d.getUTCFullYear() + years);
      return d.toISOString().slice(0, 10);
    };
    expect(summary(data)).toEqual(
      [
        `TERM_END_DIFFERS: Renews ${plus(20)} | Term ends ${plus(10)}`,
        `REDUCTION_NOT_MADE: 8 licenses, renews ${plus(10)} | Decided: reduce to 6`,
        `SEATS_DONT_ADD_UP: 10 licenses bought | Subscriptions total 8`,
        `FREED_SEATS_STILL_BOUGHT: 4 licenses unassigned | 1 freed by license changes since ${plus(10, -1)}`,
        `NO_TERMS: Renews ${plus(200)} | No terms entered`,
        'NO_PRICE: 5 paid licenses | No price in INR',
        'NEEDS_ATTENTION: Warning in Microsoft | Act in Microsoft 365',
        `CANCELLATION_NOT_MADE: Warning, renews ${plus(10)} | Decided: cancel`,
        `NEEDS_ATTENTION: Trial ends ${plus(5)} | Act in Microsoft 365`,
      ].sort(),
    );
    expect(open).toBe(9);
    expect(find(data, 'NO_TERMS').subscriptionId).toBe(subs.e3);
    expect(find(data, 'NO_PRICE')).toMatchObject({ subscriptionId: null, skuId: E3 });
  });

  it('shows nothing from another organization', async () => {
    const other = await fixtures.organization('BUSINESS', 'Fabrikam');
    const stranger = await fixtures.user('Stranger');
    await fixtures.member(other, stranger.id, 'business_owner');
    expect((await list(stranger, other)).data).toEqual([]);
  });
});

describe('Marking an item (D44, D46)', () => {
  it('the owner marks it with a note, against the figures shown, and it comes back when they change', async () => {
    const before = await list(owner);
    const item = find(before.data, 'REDUCTION_NOT_MADE');
    const mark = (who: TestUser, body: object, status: number) =>
      api()
        .put('/v1/reconciliation/marks')
        .set(as(who, org))
        .send({
          connectionId: item.connectionId,
          key: item.key,
          fingerprint: item.fingerprint,
          ...body,
        })
        .expect(status);

    // Seeing isn't marking: an auditor has contract.read but not renewal.manage.
    await mark(auditor, { mark: 'EXPECTED', note: 'Fine' }, 403);
    expect((await mark(owner, { mark: 'EXPECTED', note: null }, 400)).body.error.code).toBe(
      'NOTE_REQUIRED',
    );
    const stale = await mark(
      owner,
      { mark: 'EXPECTED', note: 'x', fingerprint: '0'.repeat(64) },
      409,
    );
    expect(stale.body.error.code).toBe('VERSION_CONFLICT');

    const marked = await mark(owner, { mark: 'RESOLVED', note: 'Reduced with the partner' }, 200);
    expect(marked.body.mark).toMatchObject({
      status: 'RESOLVED',
      note: 'Reduced with the partner',
      by: { id: owner.id },
    });
    expect((await list(owner)).open).toBe(before.open - 1);

    // Marks are the organization's own: another organization's context sees none.
    const pool = appPool(1);
    try {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const other = await fixtures.organization('BUSINESS', 'Elsewhere');
        await client.query("SELECT set_config('app.organization_id', $1, true)", [other]);
        const seen = await client.query('SELECT count(*)::int AS n FROM reconciliation_marks');
        await client.query("SELECT set_config('app.organization_id', $1, true)", [org]);
        const own = await client.query('SELECT count(*)::int AS n FROM reconciliation_marks');
        await client.query('COMMIT');
        expect([seen.rows[0], own.rows[0]]).toEqual([{ n: 0 }, { n: 1 }]);
      } finally {
        client.release();
      }
    } finally {
      await pool.end();
    }

    const events = await fixtures.auditEvents(org);
    const audit = events.find((e) => e.action === 'reconciliation.marked');
    expect(audit?.metadata).toEqual({
      check: 'REDUCTION_NOT_MADE',
      key: item.key,
      mark: 'RESOLVED',
    });

    // The decision changes: the figures differ, so the old mark no longer hides it.
    await fixtures.admin.query(
      'UPDATE renewal_decisions SET target_licenses = 5 WHERE subscription_id = $1',
      [subs.e5],
    );
    const after = find((await list(owner)).data, 'REDUCTION_NOT_MADE');
    expect(after.mark).toBeNull();
    expect(after.fingerprint).not.toBe(item.fingerprint);
    expect(after.key).toBe(item.key);

    // Marked again, then cleared.
    await api()
      .put('/v1/reconciliation/marks')
      .set(as(owner, org))
      .send({
        connectionId: after.connectionId,
        key: after.key,
        fingerprint: after.fingerprint,
        mark: 'EXPECTED',
        note: 'Waiting for the reseller',
      })
      .expect(200);
    const cleared = await api()
      .put('/v1/reconciliation/marks')
      .set(as(owner, org))
      .send({
        connectionId: after.connectionId,
        key: after.key,
        fingerprint: after.fingerprint,
        mark: null,
        note: null,
      })
      .expect(200);
    expect(cleared.body.mark).toBeNull();

    await api()
      .put('/v1/reconciliation/marks')
      .set(as(owner, org))
      .send({
        connectionId: after.connectionId,
        key: 'NO_TERMS:00000000-0000-4000-8000-000000000000',
        fingerprint: after.fingerprint,
        mark: 'EXPECTED',
        note: 'x',
      })
      .expect(404);
  });

  it('partner staff granted contract.read see the list but never mark', async () => {
    const partner = await fixtures.organization('MSP', 'Northwind MSP');
    const tech = await fixtures.user('Technician');
    const membership = await fixtures.member(partner, tech.id, 'partner_technician');
    const relationship = await fixtures.relationship(partner, org);
    await fixtures.admin.query(
      `INSERT INTO access_grants (id, relationship_id, provider_org_id, customer_org_id,
         principal_membership_id, actions, valid_until, granted_by_user_id)
       VALUES ($1, $2, $3, $4, $5, ARRAY['org.read', 'contract.read'], now() + interval '30 days', $6)`,
      [fixtures.id(), relationship, partner, org, membership, owner.id],
    );
    const seen = await list(tech);
    expect(seen.data.length).toBeGreaterThan(0);
    const item = find(seen.data, 'NO_TERMS');
    await api()
      .put('/v1/reconciliation/marks')
      .set(as(tech, org))
      .send({
        connectionId: item.connectionId,
        key: item.key,
        fingerprint: item.fingerprint,
        mark: 'EXPECTED',
        note: 'x',
      })
      .expect(403);
  });
});
