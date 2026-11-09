import { randomUUID } from 'node:crypto';
import { outboxEvents } from '@unyzo/database';
import { withSystemTenantTransaction, type ContextDb } from '@unyzo/tenancy';
import type pg from 'pg';

/** Identifiers and codes only. Handlers re-read current data instead of trusting a snapshot. */
export type OutboxPayload = Record<string, string | number | boolean | null>;

export interface NewOutboxEvent {
  type: string;
  payload?: OutboxPayload;
  /** Makes a repeated enqueue of the same logical event a no-op, per organization and type. */
  deduplicationKey?: string;
}

/**
 * Records an event in the caller's transaction, so it commits or rolls back with the change that
 * caused it. Row-level security limits it to the transaction's organization.
 */
export async function enqueueOutboxEvent(
  db: ContextDb,
  organizationId: string,
  event: NewOutboxEvent,
): Promise<void> {
  await db
    .insert(outboxEvents)
    .values({
      id: randomUUID(),
      organizationId,
      eventType: event.type,
      payload: event.payload ?? {},
      deduplicationKey: event.deduplicationKey ?? null,
    })
    .onConflictDoNothing();
}

export interface OutboxEvent {
  id: string;
  organizationId: string;
  type: string;
  payload: OutboxPayload;
  attempts: number;
  createdAt: Date;
}

/** Runs inside the event's tenant transaction. Throw to retry, or throw PermanentEventError to stop. */
export type OutboxHandler = (db: ContextDb, event: OutboxEvent) => Promise<void>;

/** A failure that retrying cannot fix. The event is marked dead straight away. */
export class PermanentEventError extends Error {
  constructor(readonly code: string) {
    super(`Permanent outbox failure: ${code}`);
  }
}

const BASE_DELAY_MS = 2_000;
const MAX_DELAY_MS = 15 * 60_000;

/** Exponential backoff with jitter: between half and all of the doubled delay, capped. */
export function retryDelayMs(attempt: number, random: () => number = Math.random): number {
  const exponential = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** Math.max(0, attempt - 1));
  return Math.round(exponential / 2 + random() * (exponential / 2));
}

const SAFE_CODE = /^[A-Za-z0-9_.:-]{1,80}$/;

/** Keeps an error's name or code only. Messages can contain personal data. */
export function errorCode(error: unknown): string {
  if (error instanceof PermanentEventError && SAFE_CODE.test(error.code)) return error.code;
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && SAFE_CODE.test(code)) return code;
  const name = error instanceof Error ? error.name : 'UnknownError';
  return SAFE_CODE.test(name) ? name : 'UnknownError';
}

export interface DispatcherOptions {
  /** unyzo_worker: claims and marks events. */
  workerPool: pg.Pool;
  /** unyzo_app: runs handlers in the event's tenant context. */
  appPool: pg.Pool;
  handlers: Readonly<Record<string, OutboxHandler>>;
  batchSize?: number;
  leaseMs?: number;
  maxAttempts?: number;
  random?: () => number;
}

export interface ClaimedEvent extends OutboxEvent {
  claimToken: string;
}

export type Outcome = 'delivered' | 'duplicate' | 'retry' | 'dead';

interface ClaimRow {
  id: string;
  organization_id: string;
  event_type: string;
  payload: OutboxPayload;
  attempts: number;
  created_at: Date;
}

export class OutboxDispatcher {
  private readonly batchSize: number;
  private readonly leaseMs: number;
  private readonly maxAttempts: number;
  private readonly random: () => number;

  constructor(private readonly options: DispatcherOptions) {
    this.batchSize = options.batchSize ?? 20;
    this.leaseMs = options.leaseMs ?? 60_000;
    this.maxAttempts = options.maxAttempts ?? 10;
    this.random = options.random ?? Math.random;
  }

  /** Claims due events. SKIP LOCKED lets several workers run at once without taking the same row. */
  async claim(): Promise<ClaimedEvent[]> {
    const claimToken = randomUUID();
    const { rows } = await this.options.workerPool.query<ClaimRow>(
      `UPDATE outbox_events
       SET attempts = attempts + 1,
           locked_until = now() + ($2 * interval '1 millisecond'),
           claim_token = $3
       WHERE id IN (
         SELECT id FROM outbox_events
         WHERE status = 'PENDING'
           AND available_at <= now()
           AND (locked_until IS NULL OR locked_until < now())
         ORDER BY available_at, created_at
         LIMIT $1
         FOR UPDATE SKIP LOCKED
       )
       RETURNING id, organization_id, event_type, payload, attempts, created_at`,
      [this.batchSize, this.leaseMs, claimToken],
    );
    return rows.map((row) => ({
      id: row.id,
      organizationId: row.organization_id,
      type: row.event_type,
      payload: row.payload,
      attempts: row.attempts,
      createdAt: row.created_at,
      claimToken,
    }));
  }

  async process(event: ClaimedEvent): Promise<Outcome> {
    const handler = this.options.handlers[event.type];
    if (!handler) return this.markDead(event, 'NO_HANDLER');

    let applied = false;
    try {
      await withSystemTenantTransaction(
        this.options.appPool,
        event.organizationId,
        async (db, client) => {
          // Recording the delivery and applying the effects commit together, or not at all.
          const recorded = await client.query(
            `INSERT INTO outbox_deliveries (event_id, organization_id) VALUES ($1, $2)
           ON CONFLICT (event_id) DO NOTHING`,
            [event.id, event.organizationId],
          );
          if (recorded.rowCount === 0) return;
          await handler(db, event);
          applied = true;
        },
      );
    } catch (error) {
      if (error instanceof PermanentEventError) return this.markDead(event, errorCode(error));
      if (event.attempts >= this.maxAttempts) {
        return this.markDead(event, `MAX_ATTEMPTS:${errorCode(error)}`.slice(0, 120));
      }
      await this.options.workerPool.query(
        `UPDATE outbox_events
         SET available_at = now() + ($3 * interval '1 millisecond'),
             locked_until = NULL, claim_token = NULL, last_error = $4
         WHERE id = $1 AND claim_token = $2`,
        [event.id, event.claimToken, retryDelayMs(event.attempts, this.random), errorCode(error)],
      );
      return 'retry';
    }
    await this.options.workerPool.query(
      `UPDATE outbox_events
       SET status = 'DELIVERED', delivered_at = now(), locked_until = NULL, claim_token = NULL
       WHERE id = $1 AND claim_token = $2`,
      [event.id, event.claimToken],
    );
    return applied ? 'delivered' : 'duplicate';
  }

  /** Claims one batch and processes it. Returns how many events were claimed. */
  async dispatchOnce(): Promise<{ claimed: number; outcomes: Outcome[] }> {
    const events = await this.claim();
    const outcomes: Outcome[] = [];
    for (const event of events) outcomes.push(await this.process(event));
    return { claimed: events.length, outcomes };
  }

  /** Deletes delivered events older than the cutoff. Pending and dead events are kept. */
  async purgeDelivered(olderThanMs: number, limit = 1_000): Promise<number> {
    const { rowCount } = await this.options.workerPool.query(
      `DELETE FROM outbox_events WHERE id IN (
         SELECT id FROM outbox_events
         WHERE status = 'DELIVERED'
           AND delivered_at < now() - ($1 * interval '1 millisecond')
         LIMIT $2
       )`,
      [olderThanMs, limit],
    );
    return rowCount ?? 0;
  }

  private async markDead(event: ClaimedEvent, code: string): Promise<Outcome> {
    await this.options.workerPool.query(
      `UPDATE outbox_events
       SET status = 'DEAD', locked_until = NULL, claim_token = NULL, last_error = $3
       WHERE id = $1 AND claim_token = $2`,
      [event.id, event.claimToken, code],
    );
    return 'dead';
  }
}
