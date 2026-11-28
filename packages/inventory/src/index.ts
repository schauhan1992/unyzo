import { randomUUID } from 'node:crypto';
import {
  MicrosoftError,
  parseCsv,
  pathFromNextLink,
  type GraphClient,
} from '@unyzo/microsoft-graph';
import { withSystemTenantTransaction } from '@unyzo/tenancy';
import type pg from 'pg';
import { z } from 'zod';

/**
 * License inventory sync (ADR-010). `sync_runs` is both the record of each sync and its queue.
 * Microsoft is called outside any transaction. Tenant data is written through the application role
 * in the run's tenant context, so row-level security applies throughout.
 */

export type SyncTrigger = 'CONNECTED' | 'MANUAL' | 'SCHEDULED';

/** How long a disconnected or revoked connection's inventory is kept (plan D7, ADR-012). */
export const INACTIVE_DATA_RETENTION_MS = 30 * 24 * 60 * 60_000;

/**
 * Deletes every sync run, and so every license, user and assignment row, of connections that have
 * been disconnected or revoked for longer than the retention period (plan D7, ADR-012). The
 * connection row stays, for its history and audit trail. Runs as the worker role, and doesn't need
 * Microsoft, so it runs even where the inventory app isn't configured.
 */
export async function purgeInactiveInventory(
  workerPool: pg.Pool,
  retentionMs = INACTIVE_DATA_RETENTION_MS,
): Promise<number> {
  const { rowCount } = await workerPool.query(
    `DELETE FROM sync_runs r
     USING provider_connections c
     WHERE r.connection_id = c.id
       AND c.status IN ('DISCONNECTED', 'REVOKED')
       AND c.inactive_since < now() - ($1 * interval '1 millisecond')`,
    [retentionMs],
  );
  return rowCount ?? 0;
}
const ACTIVE_RUN = `status IN ('QUEUED', 'RUNNING')`;

/**
 * Queues a sync unless one is already queued or running for the connection, and returns whichever
 * run will happen. Call it inside the tenant transaction that justifies the sync.
 */
export async function queueSync(
  client: pg.PoolClient,
  input: {
    organizationId: string;
    connectionId: string;
    trigger: SyncTrigger;
    userId: string | null;
  },
): Promise<string> {
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO sync_runs (id, organization_id, connection_id, trigger, requested_by_user_id)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (connection_id) WHERE ${ACTIVE_RUN} DO NOTHING
     RETURNING id`,
    [randomUUID(), input.organizationId, input.connectionId, input.trigger, input.userId],
  );
  if (inserted.rows[0]) return inserted.rows[0].id;
  const existing = await client.query<{ id: string }>(
    `SELECT id FROM sync_runs WHERE connection_id = $1 AND ${ACTIVE_RUN}`,
    [input.connectionId],
  );
  const id = existing.rows[0]?.id;
  if (!id) throw new Error('No sync run could be queued or found');
  return id;
}

/** Microsoft IDs are GUIDs, but not always RFC 4122 versions, so they're checked as plain GUIDs. */
const guid = z.guid().transform((value) => value.toLowerCase());

/** The documented subscribedSku shape, keeping only what the inventory stores. */
const subscribedSku = z.object({
  skuId: guid,
  skuPartNumber: z.string().min(1).max(200),
  appliesTo: z.string().max(40),
  capabilityStatus: z.string().max(40),
  consumedUnits: z.number().int().min(0),
  prepaidUnits: z.object({
    enabled: z.number().int().min(0),
    warning: z.number().int().min(0),
    suspended: z.number().int().min(0),
    lockedOut: z.number().int().min(0),
  }),
  // The product's features (ADR-021), so OPT-005 can tell which premium ones a user has on. Older
  // fakes and tenants may leave it out: then nothing is stored, and OPT-005 finds nothing.
  servicePlans: z
    .array(
      z.object({
        servicePlanId: guid,
        servicePlanName: z.string().max(200),
        appliesTo: z.string().max(40),
        provisioningStatus: z.string().max(40),
      }),
    )
    .max(500)
    .default([]),
});
const subscribedSkus = z.object({ value: z.array(subscribedSku) });
type Sku = z.output<typeof subscribedSku>;

const SKU_FIELDS =
  'skuId,skuPartNumber,appliesTo,capabilityStatus,consumedUnits,prepaidUnits,servicePlans';

/** The documented user shape, keeping only identity, status and licenses. */
const graphUser = z.object({
  id: guid,
  userPrincipalName: z.string().min(1).max(1024),
  displayName: z
    .string()
    .nullish()
    .transform((value) => (value ? value.slice(0, 256) : null)),
  accountEnabled: z.boolean().nullish(),
  assignedLicenses: z
    .array(z.object({ skuId: guid, disabledPlans: z.array(guid).nullish() }))
    .nullish(),
  licenseAssignmentStates: z
    .array(
      z.object({
        skuId: guid,
        assignedByGroup: guid.nullish(),
        state: z.string().max(40).nullish(),
        error: z.string().max(80).nullish(),
        disabledPlans: z.array(guid).nullish(),
      }),
    )
    .nullish(),
});
const usersPage = z.object({
  value: z.array(graphUser),
  '@odata.nextLink': z.string().optional(),
});
export type GraphUser = z.output<typeof graphUser>;

const USER_FIELDS =
  'id,userPrincipalName,displayName,accountEnabled,assignedLicenses,licenseAssignmentStates';
/** Graph's largest page for users. */
export const USERS_FIRST_PAGE = `/users?$select=${USER_FIELDS}&$top=999`;

/** The documented companySubscription shape, keeping only what Unyzo stores (ADR-015). */
const companySubscription = z.object({
  id: guid,
  commerceSubscriptionId: z.string().max(100).nullish(),
  skuId: guid,
  skuPartNumber: z.string().min(1).max(200),
  status: z.string().min(1).max(40),
  isTrial: z.boolean().nullish(),
  totalLicenses: z.number().int().min(0).nullish(),
  createdDateTime: z.iso.datetime({ offset: true }).nullish(),
  nextLifecycleDateTime: z.iso.datetime({ offset: true }).nullish(),
});
const subscriptionsPage = z.object({
  value: z.array(companySubscription),
  '@odata.nextLink': z.string().optional(),
});
type CompanySubscription = z.output<typeof companySubscription>;

export const SUBSCRIPTIONS_FIRST_PAGE = '/directory/subscriptions';

/**
 * Office 365 active user detail. D180 is the longest period, so 30-, 60- and 90-day inactivity can be
 * told apart (ADR-014). Microsoft documents it as a redirect to a CSV download.
 */
export const ACTIVITY_REPORT = `/reports/getOffice365ActiveUserDetail(period='D180')`;

const ACTIVITY_DATE_COLUMNS = {
  exchange: 'Exchange Last Activity Date',
  onedrive: 'OneDrive Last Activity Date',
  sharepoint: 'SharePoint Last Activity Date',
  teams: 'Teams Last Activity Date',
  yammer: 'Yammer Last Activity Date',
  skype: 'Skype For Business Last Activity Date',
} as const;
type Workload = keyof typeof ACTIVITY_DATE_COLUMNS;

export interface ActivityRow {
  userPrincipalName: string;
  lastActivity: Record<Workload, string | null>;
}

export interface ActivityReport {
  reportDate: string | null;
  /** Rows for users that exist, by name. */
  rows: ActivityRow[];
  /** Rows whose name the tenant conceals in reports: they can't be matched to anyone (AT-010). */
  concealed: number;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Reads the report by its column names, not positions. Deleted users are left out. A name without an
 * @ is a concealed one: Microsoft replaces names with opaque IDs when the tenant hides them in reports.
 * A missing column or a malformed date means the report can't be trusted, so nothing is used.
 */
export function parseActivityReport(csv: string): ActivityReport {
  const [header, ...lines] = parseCsv(csv);
  if (!header) return { reportDate: null, rows: [], concealed: 0 };
  const column = (name: string) => {
    const index = header.indexOf(name);
    if (index < 0) throw new MicrosoftError('invalid_response');
    return index;
  };
  const refresh = column('Report Refresh Date');
  const upn = column('User Principal Name');
  const deleted = column('Is Deleted');
  const dates = Object.fromEntries(
    Object.entries(ACTIVITY_DATE_COLUMNS).map(([workload, name]) => [workload, column(name)]),
  ) as Record<Workload, number>;

  const date = (value: string | undefined) => {
    const text = value?.trim() ?? '';
    if (text === '') return null;
    if (!ISO_DATE.test(text)) throw new MicrosoftError('invalid_response');
    return text;
  };

  let reportDate: string | null = null;
  let concealed = 0;
  const rows: ActivityRow[] = [];
  for (const line of lines) {
    reportDate ??= date(line[refresh]);
    if (line[deleted]?.trim().toLowerCase() === 'true') continue;
    const name = line[upn]?.trim() ?? '';
    if (!name.includes('@')) {
      concealed += 1;
      continue;
    }
    rows.push({
      userPrincipalName: name,
      lastActivity: Object.fromEntries(
        Object.entries(dates).map(([workload, index]) => [workload, date(line[index])]),
      ) as Record<Workload, string | null>,
    });
  }
  return { reportDate, rows, concealed };
}

export interface Assignment {
  userObjectId: string;
  skuId: string;
  /** Null for a direct assignment, otherwise the group it's inherited from (AT-009). */
  assignedByGroup: string | null;
  state: string | null;
  errorCode: string | null;
  disabledPlans: string[];
}

/**
 * One row per user, license and source. `licenseAssignmentStates` says whether each license is direct
 * or inherited. A license that appears only in `assignedLicenses` is recorded as direct.
 */
export function assignmentsOf(user: GraphUser): Assignment[] {
  const rows = new Map<string, Assignment>();
  for (const state of user.licenseAssignmentStates ?? []) {
    const group = state.assignedByGroup ?? null;
    rows.set(`${state.skuId}|${group ?? ''}`, {
      userObjectId: user.id,
      skuId: state.skuId,
      assignedByGroup: group,
      state: state.state ?? null,
      errorCode: state.error && state.error !== 'None' ? state.error : null,
      disabledPlans: [...new Set(state.disabledPlans ?? [])],
    });
  }
  const covered = new Set([...rows.values()].map((row) => row.skuId));
  for (const license of user.assignedLicenses ?? []) {
    if (covered.has(license.skuId)) continue;
    covered.add(license.skuId);
    rows.set(`${license.skuId}|`, {
      userObjectId: user.id,
      skuId: license.skuId,
      assignedByGroup: null,
      state: null,
      errorCode: null,
      disabledPlans: [...new Set(license.disabledPlans ?? [])],
    });
  }
  return [...rows.values()];
}

export interface ClaimedRun {
  id: string;
  organizationId: string;
  connectionId: string;
  attempts: number;
  claimToken: string;
}

export type RunOutcome = 'complete' | 'retry' | 'failed' | 'cancelled' | 'stale';

type ConnectionStatus = 'ACTIVE' | 'DEGRADED' | 'REVOKED' | 'DISCONNECTED';

export interface SyncEngineOptions {
  /** unyzo_worker: claims, schedules and purges runs. */
  workerPool: pg.Pool;
  /** unyzo_app: reads connections and writes inventory in each run's tenant context. */
  appPool: pg.Pool;
  graph: GraphClient;
  batchSize?: number;
  leaseMs?: number;
  maxAttempts?: number;
  retryBaseMs?: number;
  /** Stops a run whose user pages never end. 1,000 pages is about a million users. */
  maxPages?: number;
}

type Stage = 'LICENSES' | 'SUBSCRIPTIONS' | 'USERS' | 'ACTIVITY' | 'FINALIZING';

/** What the subscriptions stage found, or why there's nothing. */
type SubscriptionsResult =
  | { status: 'AVAILABLE'; subscriptions: CompanySubscription[] }
  | { status: 'PERMISSION_MISSING' | 'UNAVAILABLE' };

/** A tenant has a handful of subscriptions. Many pages means something is wrong. */
const SUBSCRIPTION_PAGE_LIMIT = 20;

/** What the activity stage found: rows to store, or why there are none. */
type ActivityResult =
  | { status: 'AVAILABLE' | 'CONCEALED'; report: ActivityReport }
  | { status: 'PERMISSION_MISSING' | 'UNAVAILABLE' };

/** Activity rows written per statement. */
const ACTIVITY_BATCH = 5_000;

/** A run's outcome, written together with any connection change, while it still holds its claim. */
class StaleClaim extends Error {}
/** The connection stopped being live while Microsoft was being called. */
class ConnectionInactive extends Error {}

export class InventorySyncEngine {
  private readonly batchSize: number;
  private readonly leaseMs: number;
  private readonly maxAttempts: number;
  private readonly retryBaseMs: number;
  private readonly maxPages: number;

  constructor(private readonly options: SyncEngineOptions) {
    this.batchSize = options.batchSize ?? 5;
    this.leaseMs = options.leaseMs ?? 5 * 60_000;
    this.maxAttempts = options.maxAttempts ?? 5;
    this.retryBaseMs = options.retryBaseMs ?? 60_000;
    this.maxPages = options.maxPages ?? 1_000;
  }

  /** Claims due runs, including running ones whose worker's lease has expired (AT-020). */
  async claim(): Promise<ClaimedRun[]> {
    const claimToken = randomUUID();
    const { rows } = await this.options.workerPool.query<{
      id: string;
      organization_id: string;
      connection_id: string;
      attempts: number;
    }>(
      `UPDATE sync_runs
       SET status = 'RUNNING', attempts = attempts + 1, claim_token = $3,
           locked_until = now() + ($2 * interval '1 millisecond'),
           started_at = COALESCE(started_at, now())
       WHERE id IN (
         SELECT id FROM sync_runs
         WHERE (status = 'QUEUED' AND available_at <= now())
            OR (status = 'RUNNING' AND locked_until < now())
         ORDER BY available_at
         LIMIT $1
         FOR UPDATE SKIP LOCKED
       )
       RETURNING id, organization_id, connection_id, attempts`,
      [this.batchSize, this.leaseMs, claimToken],
    );
    return rows.map((row) => ({
      id: row.id,
      organizationId: row.organization_id,
      connectionId: row.connection_id,
      attempts: row.attempts,
      claimToken,
    }));
  }

  /**
   * Runs the stages from wherever the run stopped (ADR-011): licenses, then users one page at a time,
   * then finalizing. Each step commits with the next step's checkpoint, so a crash or a retry
   * resumes there, and a repeated page adds nothing twice.
   */
  async process(run: ClaimedRun): Promise<RunOutcome> {
    const state = await this.readState(run);
    if (!state || (state.status !== 'ACTIVE' && state.status !== 'DEGRADED')) {
      return this.finish(run, { status: 'CANCELLED', errorCode: 'CONNECTION_INACTIVE' });
    }
    const tenantId = state.external_tenant_id;
    let stage = state.stage;
    let nextLink = state.next_link;
    let pages = state.pages_fetched;

    try {
      if (stage === 'LICENSES') {
        const body = await this.options.graph.get<unknown>(
          tenantId,
          `/subscribedSkus?$select=${SKU_FIELDS}`,
        );
        const parsed = subscribedSkus.safeParse(body);
        if (!parsed.success) throw new MicrosoftError('invalid_response');
        await this.saveLicenses(run, parsed.data.value);
        stage = 'SUBSCRIPTIONS';
      }
      if (stage === 'SUBSCRIPTIONS') {
        await this.saveSubscriptions(run, await this.readSubscriptions(run, tenantId));
        stage = 'USERS';
        nextLink = null;
      }
      while (stage === 'USERS') {
        if (pages >= this.maxPages) throw new MicrosoftError('invalid_response');
        const path = nextLink ? pathFromNextLink(nextLink, '/users') : USERS_FIRST_PAGE;
        const parsed = usersPage.safeParse(await this.options.graph.get<unknown>(tenantId, path));
        if (!parsed.success) throw new MicrosoftError('invalid_response');
        const following = parsed.data['@odata.nextLink'] ?? null;
        // Validated before it is stored, so a bad link fails this page rather than a later attempt.
        if (following) pathFromNextLink(following, '/users');
        await this.saveUsersPage(run, parsed.data.value, following);
        pages += 1;
        nextLink = following;
        if (!following) stage = 'ACTIVITY';
      }
      if (stage === 'ACTIVITY') {
        await this.saveActivity(run, await this.readActivity(run, tenantId));
        stage = 'FINALIZING';
      }
    } catch (error) {
      if (error instanceof StaleClaim) return 'stale';
      if (error instanceof ConnectionInactive) {
        return this.finish(run, { status: 'CANCELLED', errorCode: 'CONNECTION_INACTIVE' });
      }
      if (!(error instanceof MicrosoftError)) throw error;
      return this.handleFailure(run, error);
    }
    return this.complete(run);
  }

  private async readState(run: ClaimedRun) {
    return withSystemTenantTransaction(this.options.appPool, run.organizationId, async (_db, c) => {
      const { rows } = await c.query<{
        external_tenant_id: string;
        status: ConnectionStatus;
        stage: Stage;
        next_link: string | null;
        pages_fetched: number;
      }>(
        `SELECT c.external_tenant_id, c.status, r.stage, r.next_link, r.pages_fetched
         FROM provider_connections c JOIN sync_runs r ON r.connection_id = c.id
         WHERE c.id = $1 AND r.id = $2`,
        [run.connectionId, run.id],
      );
      return rows[0];
    });
  }

  /**
   * Moves the run to its next checkpoint and renews its lease, but only while this worker still holds
   * the claim and the connection is still live. Every write of a stage happens in the same transaction.
   */
  private async checkpoint(
    client: pg.PoolClient,
    run: ClaimedRun,
    next: { stage: Stage; nextLink: string | null; skuCount?: number; addPage?: boolean },
  ): Promise<void> {
    const { rowCount } = await client.query(
      `UPDATE sync_runs
       SET stage = $3, next_link = $4, sku_count = COALESCE($5, sku_count),
           pages_fetched = pages_fetched + $6,
           locked_until = now() + ($7 * interval '1 millisecond')
       WHERE id = $1 AND claim_token = $2 AND status = 'RUNNING'`,
      [
        run.id,
        run.claimToken,
        next.stage,
        next.nextLink,
        next.skuCount ?? null,
        next.addPage ? 1 : 0,
        this.leaseMs,
      ],
    );
    if (rowCount === 0) throw new StaleClaim();
    const { rows } = await client.query<{ status: ConnectionStatus }>(
      'SELECT status FROM provider_connections WHERE id = $1',
      [run.connectionId],
    );
    const status = rows[0]?.status;
    if (status !== 'ACTIVE' && status !== 'DEGRADED') throw new ConnectionInactive();
  }

  /**
   * Reads the activity report (ADR-014). Activity is secondary: a missing permission or a report
   * Microsoft can't produce is recorded, not a failed sync. A transient failure is retried with the
   * run until its last attempt, which then completes without activity. Lost consent still fails the
   * run, as it does for every other stage.
   */
  private async readActivity(run: ClaimedRun, tenantId: string): Promise<ActivityResult> {
    try {
      const report = parseActivityReport(
        await this.options.graph.getReport(tenantId, ACTIVITY_REPORT),
      );
      const status = report.concealed > 0 && report.rows.length === 0 ? 'CONCEALED' : 'AVAILABLE';
      return { status, report };
    } catch (error) {
      return { status: this.optionalFailure(run, error) };
    }
  }

  /**
   * For data from an optional permission (ADR-014, ADR-015): what to record instead of failing the run.
   * A transient failure is rethrown, so the run retries this stage, until its last attempt. Lost
   * consent and a rejected app credential are rethrown always, as for every stage.
   */
  private optionalFailure(run: ClaimedRun, error: unknown): 'PERMISSION_MISSING' | 'UNAVAILABLE' {
    if (!(error instanceof MicrosoftError)) throw error;
    if (error.kind === 'forbidden') return 'PERMISSION_MISSING';
    if (error.kind === 'not_consented' || error.kind === 'misconfigured') throw error;
    const transient = error.kind === 'throttled' || error.kind === 'unavailable';
    if (transient && run.attempts < this.maxAttempts) throw error;
    return 'UNAVAILABLE';
  }

  /** Reads every subscription, following Microsoft's paging if it sends any (ADR-015). */
  private async readSubscriptions(run: ClaimedRun, tenantId: string): Promise<SubscriptionsResult> {
    try {
      const subscriptions: CompanySubscription[] = [];
      let path: string | null = SUBSCRIPTIONS_FIRST_PAGE;
      for (let page = 0; path; page += 1) {
        if (page >= SUBSCRIPTION_PAGE_LIMIT) throw new MicrosoftError('invalid_response');
        const parsed = subscriptionsPage.safeParse(await this.options.graph.get(tenantId, path));
        if (!parsed.success) throw new MicrosoftError('invalid_response');
        subscriptions.push(...parsed.data.value);
        const next = parsed.data['@odata.nextLink'];
        path = next ? pathFromNextLink(next, '/directory/subscriptions') : null;
      }
      return { status: 'AVAILABLE', subscriptions };
    } catch (error) {
      return { status: this.optionalFailure(run, error) };
    }
  }

  private async saveSubscriptions(run: ClaimedRun, result: SubscriptionsResult): Promise<void> {
    await withSystemTenantTransaction(this.options.appPool, run.organizationId, async (_db, c) => {
      await this.checkpoint(c, run, { stage: 'USERS', nextLink: null });
      const subscriptions = 'subscriptions' in result ? result.subscriptions : [];
      if (subscriptions.length > 0) {
        await c.query(
          `INSERT INTO commercial_subscriptions (id, organization_id, connection_id, sync_run_id,
             subscription_id, commerce_subscription_id, sku_id, sku_part_number, status, is_trial,
             total_licenses, created_at_microsoft, next_lifecycle_at)
           SELECT gen_random_uuid(), $1, $2, $3, s.subscription_id, s.commerce_subscription_id,
             s.sku_id, s.sku_part_number, s.status, s.is_trial, s.total_licenses,
             s.created_at_microsoft, s.next_lifecycle_at
           FROM jsonb_to_recordset($4::jsonb) AS s(subscription_id uuid,
             commerce_subscription_id text, sku_id uuid, sku_part_number text, status text,
             is_trial boolean, total_licenses integer, created_at_microsoft timestamptz,
             next_lifecycle_at timestamptz)
           ON CONFLICT (sync_run_id, subscription_id) DO NOTHING`,
          [
            run.organizationId,
            run.connectionId,
            run.id,
            JSON.stringify(
              subscriptions.map((s) => ({
                subscription_id: s.id,
                commerce_subscription_id: s.commerceSubscriptionId ?? null,
                sku_id: s.skuId,
                sku_part_number: s.skuPartNumber,
                status: s.status,
                is_trial: s.isTrial ?? false,
                total_licenses: s.totalLicenses ?? 0,
                created_at_microsoft: s.createdDateTime ?? null,
                next_lifecycle_at: s.nextLifecycleDateTime ?? null,
              })),
            ),
          ],
        );
      }
      await c.query(
        'UPDATE sync_runs SET subscriptions_status = $2, subscription_count = $3 WHERE id = $1',
        [run.id, result.status, 'subscriptions' in result ? subscriptions.length : null],
      );
    });
  }

  /**
   * Stores each report row against the user with the same principal name in this run's snapshot, in
   * one transaction with the move to the last stage. Rows that match nobody are counted, not stored.
   */
  private async saveActivity(run: ClaimedRun, result: ActivityResult): Promise<void> {
    await withSystemTenantTransaction(this.options.appPool, run.organizationId, async (_db, c) => {
      await this.checkpoint(c, run, { stage: 'FINALIZING', nextLink: null });
      const report = 'report' in result ? result.report : null;
      let matched = 0;
      for (let i = 0; report && report.reportDate && i < report.rows.length; i += ACTIVITY_BATCH) {
        const batch = report.rows.slice(i, i + ACTIVITY_BATCH);
        const { rowCount } = await c.query(
          `INSERT INTO user_activity_snapshots (id, organization_id, connection_id, sync_run_id,
             user_object_id, report_refresh_date, exchange_last_activity, onedrive_last_activity,
             sharepoint_last_activity, teams_last_activity, yammer_last_activity,
             skype_last_activity)
           SELECT gen_random_uuid(), $1, $2, $3, u.object_id, $4, r.exchange, r.onedrive,
             r.sharepoint, r.teams, r.yammer, r.skype
           FROM jsonb_to_recordset($5::jsonb) AS r(upn text, exchange date, onedrive date,
             sharepoint date, teams date, yammer date, skype date)
           JOIN provider_users u
             ON u.sync_run_id = $3 AND lower(u.user_principal_name) = lower(r.upn)
           ON CONFLICT (sync_run_id, user_object_id) DO NOTHING`,
          [
            run.organizationId,
            run.connectionId,
            run.id,
            report.reportDate,
            JSON.stringify(
              batch.map((row) => ({ upn: row.userPrincipalName, ...row.lastActivity })),
            ),
          ],
        );
        matched += rowCount ?? 0;
      }
      await c.query(
        `UPDATE sync_runs
         SET activity_status = $2, activity_report_date = $3, activity_rows = $4,
             activity_matched = $5, activity_concealed = $6
         WHERE id = $1`,
        [
          run.id,
          result.status,
          report?.reportDate ?? null,
          report ? report.rows.length + report.concealed : null,
          report ? matched : null,
          report ? report.concealed : null,
        ],
      );
    });
  }

  private async saveLicenses(run: ClaimedRun, skus: Sku[]): Promise<void> {
    await withSystemTenantTransaction(this.options.appPool, run.organizationId, async (_db, c) => {
      await this.checkpoint(c, run, {
        stage: 'SUBSCRIPTIONS',
        nextLink: null,
        skuCount: skus.length,
      });
      await c.query(
        `INSERT INTO tenant_skus (id, organization_id, connection_id, sync_run_id, sku_id,
           sku_part_number, applies_to, capability_status, enabled_units, warning_units,
           suspended_units, locked_out_units, consumed_units, service_plans)
         SELECT gen_random_uuid(), $1, $2, $3, s.sku_id, s.sku_part_number, s.applies_to,
           s.capability_status, s.enabled_units, s.warning_units, s.suspended_units,
           s.locked_out_units, s.consumed_units, s.service_plans
         FROM jsonb_to_recordset($4::jsonb) AS s(sku_id uuid, sku_part_number text,
           applies_to text, capability_status text, enabled_units integer, warning_units integer,
           suspended_units integer, locked_out_units integer, consumed_units integer,
           service_plans jsonb)
         ON CONFLICT (sync_run_id, sku_id) DO NOTHING`,
        [
          run.organizationId,
          run.connectionId,
          run.id,
          JSON.stringify(
            skus.map((sku) => ({
              sku_id: sku.skuId,
              sku_part_number: sku.skuPartNumber,
              applies_to: sku.appliesTo,
              capability_status: sku.capabilityStatus,
              enabled_units: sku.prepaidUnits.enabled,
              warning_units: sku.prepaidUnits.warning,
              suspended_units: sku.prepaidUnits.suspended,
              locked_out_units: sku.prepaidUnits.lockedOut,
              consumed_units: sku.consumedUnits,
              service_plans: sku.servicePlans.map((plan) => ({
                id: plan.servicePlanId,
                name: plan.servicePlanName,
                appliesTo: plan.appliesTo,
                provisioningStatus: plan.provisioningStatus,
              })),
            })),
          ),
        ],
      );
    });
  }

  private async saveUsersPage(
    run: ClaimedRun,
    users: GraphUser[],
    nextLink: string | null,
  ): Promise<void> {
    await withSystemTenantTransaction(this.options.appPool, run.organizationId, async (_db, c) => {
      await this.checkpoint(c, run, {
        stage: nextLink ? 'USERS' : 'ACTIVITY',
        nextLink,
        addPage: true,
      });
      // ON CONFLICT: a user listed twice, on one page or across pages, is stored once (AT-007).
      await c.query(
        `INSERT INTO provider_users (id, organization_id, connection_id, sync_run_id, object_id,
           user_principal_name, display_name, account_enabled)
         SELECT gen_random_uuid(), $1, $2, $3, u.object_id, u.upn, u.display_name, u.enabled
         FROM jsonb_to_recordset($4::jsonb)
           AS u(object_id uuid, upn text, display_name text, enabled boolean)
         ON CONFLICT (organization_id, sync_run_id, object_id) DO NOTHING`,
        [
          run.organizationId,
          run.connectionId,
          run.id,
          JSON.stringify(
            users.map((user) => ({
              object_id: user.id,
              upn: user.userPrincipalName,
              display_name: user.displayName,
              enabled: user.accountEnabled ?? null,
            })),
          ),
        ],
      );
      const assignments = users.flatMap(assignmentsOf);
      if (assignments.length === 0) return;
      await c.query(
        `INSERT INTO license_assignments (id, organization_id, connection_id, sync_run_id,
           user_object_id, sku_id, assigned_by_group, state, error_code, disabled_plans)
         SELECT gen_random_uuid(), $1, $2, $3, a.user_object_id, a.sku_id, a.assigned_by_group,
           a.state, a.error_code, COALESCE(a.disabled_plans, '{}')
         FROM jsonb_to_recordset($4::jsonb) AS a(user_object_id uuid, sku_id uuid,
           assigned_by_group uuid, state text, error_code text, disabled_plans uuid[])
         ON CONFLICT (sync_run_id, user_object_id, sku_id, assigned_by_group) DO NOTHING`,
        [
          run.organizationId,
          run.connectionId,
          run.id,
          JSON.stringify(
            assignments.map((a) => ({
              user_object_id: a.userObjectId,
              sku_id: a.skuId,
              assigned_by_group: a.assignedByGroup,
              state: a.state,
              error_code: a.errorCode,
              disabled_plans: a.disabledPlans,
            })),
          ),
        ],
      );
    });
  }

  /** Claims one batch and processes it. Returns how many runs were claimed and their outcomes. */
  async runOnce(): Promise<{ claimed: number; outcomes: RunOutcome[] }> {
    const runs = await this.claim();
    const outcomes: RunOutcome[] = [];
    for (const run of runs) outcomes.push(await this.process(run));
    return { claimed: runs.length, outcomes };
  }

  /**
   * Queues a sync for every live connection not synced within the interval (plan D6). A connection
   * with a run created in the last hour is skipped, so a failing tenant isn't retried in a tight loop.
   */
  async scheduleDue(intervalMs = 24 * 60 * 60_000): Promise<number> {
    const { rowCount } = await this.options.workerPool.query(
      `INSERT INTO sync_runs (id, organization_id, connection_id, trigger)
       SELECT gen_random_uuid(), c.organization_id, c.id, 'SCHEDULED'
       FROM provider_connections c
       WHERE c.status IN ('ACTIVE', 'DEGRADED')
         AND (c.last_synced_at IS NULL OR c.last_synced_at < now() - ($1 * interval '1 millisecond'))
         AND NOT EXISTS (
           SELECT 1 FROM sync_runs r
           WHERE r.connection_id = c.id
             AND (r.${ACTIVE_RUN} OR r.created_at > now() - interval '1 hour')
         )
       ON CONFLICT DO NOTHING`,
      [intervalMs],
    );
    return rowCount ?? 0;
  }

  /** Deletes finished runs older than the cutoff, and their snapshots, but never a current one. */
  async purge(olderThanMs = 30 * 24 * 60 * 60_000): Promise<number> {
    const { rowCount } = await this.options.workerPool.query(
      `DELETE FROM sync_runs r
       WHERE r.finished_at < now() - ($1 * interval '1 millisecond')
         AND NOT EXISTS (
           SELECT 1 FROM provider_connections c WHERE c.current_sync_run_id = r.id
         )`,
      [olderThanMs],
    );
    return rowCount ?? 0;
  }

  private async complete(run: ClaimedRun): Promise<RunOutcome> {
    try {
      await withSystemTenantTransaction(
        this.options.appPool,
        run.organizationId,
        async (_db, client) => {
          // Counted from the stored rows, so pages repeated after a crash can't inflate them.
          const { rows: counts } = await client.query<{ users: number; assignments: number }>(
            `SELECT (SELECT count(*)::int FROM provider_users WHERE sync_run_id = $1) AS users,
                    (SELECT count(*)::int FROM license_assignments WHERE sync_run_id = $1)
                      AS assignments`,
            [run.id],
          );
          // Claim first: a stale worker's transaction stops here and changes nothing.
          await this.markFinished(client, run, {
            status: 'COMPLETE',
            errorCode: null,
            userCount: counts[0]?.users ?? 0,
            assignmentCount: counts[0]?.assignments ?? 0,
          });
          // Re-read under a lock: the customer may have disconnected while Microsoft was being called,
          // and a sync must never bring a disconnected or revoked connection back.
          const current = await this.lockConnection(client, run.connectionId);
          if (current !== 'ACTIVE' && current !== 'DEGRADED') throw new ConnectionInactive();
          // A successful read proves the permissions, so a degraded connection is healthy again.
          await client.query(
            `UPDATE provider_connections
           SET last_synced_at = now(), current_sync_run_id = $2, last_sync_error = NULL,
               status = 'ACTIVE', updated_at = now()
           WHERE id = $1`,
            [run.connectionId, run.id],
          );
          if (current !== 'ACTIVE') await this.auditStatusChange(client, run, current, 'ACTIVE');
        },
      );
    } catch (error) {
      if (error instanceof StaleClaim) return 'stale';
      if (error instanceof ConnectionInactive) {
        return this.finish(run, { status: 'CANCELLED', errorCode: 'CONNECTION_INACTIVE' });
      }
      throw error;
    }
    return 'complete';
  }

  private async lockConnection(client: pg.PoolClient, connectionId: string) {
    const { rows } = await client.query<{ status: ConnectionStatus }>(
      'SELECT status FROM provider_connections WHERE id = $1 FOR UPDATE',
      [connectionId],
    );
    return rows[0]?.status;
  }

  private async handleFailure(run: ClaimedRun, error: MicrosoftError): Promise<RunOutcome> {
    const transient = error.kind === 'throttled' || error.kind === 'unavailable';
    if (transient && run.attempts < this.maxAttempts) {
      return this.retryLater(run, error.kind.toUpperCase());
    }
    const outcome = {
      not_consented: { code: 'NOT_CONSENTED', connection: 'REVOKED' as const },
      forbidden: { code: 'PERMISSION_MISSING', connection: 'DEGRADED' as const },
      misconfigured: { code: 'MISCONFIGURED', connection: null },
      invalid_response: { code: 'INVALID_RESPONSE', connection: null },
      throttled: { code: 'THROTTLED', connection: null },
      unavailable: { code: 'UNAVAILABLE', connection: null },
      // Only writes end this way, and a sync never writes.
      rejected: { code: 'INVALID_RESPONSE', connection: null },
      unknown: { code: 'INVALID_RESPONSE', connection: null },
    }[error.kind];
    return this.finish(run, {
      status: 'FAILED',
      errorCode: outcome.code,
      connectionStatus: outcome.connection,
    });
  }

  private async retryLater(run: ClaimedRun, errorCode: string): Promise<RunOutcome> {
    const delayMs = this.retryBaseMs * 2 ** (run.attempts - 1);
    try {
      await withSystemTenantTransaction(
        this.options.appPool,
        run.organizationId,
        async (_db, client) => {
          const { rowCount } = await client.query(
            `UPDATE sync_runs
           SET status = 'QUEUED', available_at = now() + ($3 * interval '1 millisecond'),
               locked_until = NULL, claim_token = NULL, error_code = $4
           WHERE id = $1 AND claim_token = $2 AND status = 'RUNNING'`,
            [run.id, run.claimToken, delayMs, errorCode],
          );
          if (rowCount === 0) throw new StaleClaim();
          await client.query('UPDATE provider_connections SET last_sync_error = $2 WHERE id = $1', [
            run.connectionId,
            errorCode,
          ]);
        },
      );
    } catch (error) {
      if (error instanceof StaleClaim) return 'stale';
      throw error;
    }
    return 'retry';
  }

  private async finish(
    run: ClaimedRun,
    result: {
      status: 'FAILED' | 'CANCELLED';
      errorCode: string;
      connectionStatus?: 'REVOKED' | 'DEGRADED' | null;
    },
  ): Promise<RunOutcome> {
    try {
      await withSystemTenantTransaction(
        this.options.appPool,
        run.organizationId,
        async (_db, client) => {
          await this.markFinished(client, run, {
            status: result.status,
            errorCode: result.errorCode,
          });
          if (result.status === 'CANCELLED') return;
          const current = await this.lockConnection(client, run.connectionId);
          if (current !== 'ACTIVE' && current !== 'DEGRADED') return;
          // REVOKED outranks DEGRADED, so a later permission error can't soften a revocation.
          const next = result.connectionStatus ?? current;
          await client.query(
            `UPDATE provider_connections SET last_sync_error = $2, status = $3, updated_at = now()
           WHERE id = $1`,
            [run.connectionId, result.errorCode, next],
          );
          if (next !== current) await this.auditStatusChange(client, run, current, next);
        },
      );
    } catch (error) {
      if (error instanceof StaleClaim) return 'stale';
      throw error;
    }
    return result.status === 'CANCELLED' ? 'cancelled' : 'failed';
  }

  private async markFinished(
    client: pg.PoolClient,
    run: ClaimedRun,
    result: {
      status: 'COMPLETE' | 'FAILED' | 'CANCELLED';
      errorCode: string | null;
      userCount?: number;
      assignmentCount?: number;
    },
  ): Promise<void> {
    // Counts are only set on a complete run. A failed run's partial rows are never counted or shown.
    const { rowCount } = await client.query(
      `UPDATE sync_runs
       SET status = $3, error_code = $4, user_count = $5, assignment_count = $6,
           next_link = NULL, finished_at = now(), locked_until = NULL, claim_token = NULL
       WHERE id = $1 AND claim_token = $2 AND status = 'RUNNING'`,
      [
        run.id,
        run.claimToken,
        result.status,
        result.errorCode,
        result.userCount ?? null,
        result.assignmentCount ?? null,
      ],
    );
    if (rowCount === 0) throw new StaleClaim();
  }

  private async auditStatusChange(
    client: pg.PoolClient,
    run: ClaimedRun,
    from: ConnectionStatus,
    to: ConnectionStatus,
  ): Promise<void> {
    await client.query(
      `INSERT INTO audit_events (id, organization_id, actor_user_id, action, outcome, target_type,
         target_id, correlation_id, metadata)
       VALUES ($1, $2, NULL, 'connection.status_changed', 'ALLOWED', 'connection', $3, $4, $5)`,
      [
        randomUUID(),
        run.organizationId,
        run.connectionId,
        `sync-${run.id}`,
        JSON.stringify({ from, to, syncRunId: run.id }),
      ],
    );
  }
}
export { changeShown, LicenseRunEngine } from './license-runs.js';
export type {
  ClaimedLine,
  LicenseRunEngineOptions,
  LineOutcome,
  RunError,
} from './license-runs.js';
export { OffboardingEngine } from './offboarding-runs.js';
export type { ClaimedStep, OffboardingEngineOptions, StepOutcome } from './offboarding-runs.js';
