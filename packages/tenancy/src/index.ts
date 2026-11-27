import { schema } from '@unyzo/database';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import type pg from 'pg';

/** A database handle bound to one open transaction and its row-level security context. */
export type ContextDb = NodePgDatabase<typeof schema>;

declare const trustedTenant: unique symbol;

/**
 * Proof that the server verified an actor's access to an organization. Create it only through
 * trustTenantContext, after that verification. Never build it from client input alone.
 */
export interface TrustedTenantContext {
  readonly organizationId: string;
  readonly userId: string;
  /**
   * Set when the user acts for a customer through a partner's grant (ADR-024): the grant, and the
   * partner organization the user belongs to. Unset for the organization's own members.
   */
  readonly grant?: { readonly id: string; readonly providerOrganizationId: string };
  readonly [trustedTenant]: true;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

function assertUuid(value: string, label: string): void {
  if (!isUuid(value)) throw new Error(`Invalid ${label}`);
}

/** For the access guard and for the transaction that creates a brand-new organization. */
export function trustTenantContext(organizationId: string, userId: string): TrustedTenantContext {
  assertUuid(organizationId, 'organization id');
  assertUuid(userId, 'user id');
  return { organizationId, userId } as TrustedTenantContext;
}

/** For the access guard only, after it verified a live grant for this user and customer. */
export function trustGrantedTenantContext(
  organizationId: string,
  userId: string,
  grant: { id: string; providerOrganizationId: string },
): TrustedTenantContext {
  assertUuid(grant.id, 'grant id');
  assertUuid(grant.providerOrganizationId, 'partner organization id');
  return {
    ...trustTenantContext(organizationId, userId),
    grant: { ...grant },
  } as TrustedTenantContext;
}

type Settings = Readonly<Record<string, string>>;

async function applySettings(client: pg.PoolClient, settings: Settings): Promise<void> {
  for (const [name, value] of Object.entries(settings)) {
    // The third argument makes the setting transaction-local: it cannot outlive this transaction
    // or reach the next user of this pooled connection, even when the transaction fails.
    await client.query('SELECT set_config($1, $2, true)', [name, value]);
  }
}

async function runInContext<T>(
  pool: pg.Pool,
  settings: Settings,
  work: (db: ContextDb, client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let failure: Error | undefined;
  try {
    await client.query('BEGIN');
    await applySettings(client, settings);
    const result = await work(drizzle(client, { schema }), client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      // Connection state is unknown, so release(error) below destroys it instead of reusing it.
      failure = rollbackError instanceof Error ? rollbackError : new Error('Rollback failed');
    }
    throw error;
  } finally {
    client.release(failure);
  }
}

/** Runs work with both tenant and user context. All tenant data access goes through here. */
export function withTenantTransaction<T>(
  pool: pg.Pool,
  tenant: TrustedTenantContext,
  work: (db: ContextDb, client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  return runInContext(
    pool,
    {
      'app.organization_id': tenant.organizationId,
      'app.user_id': tenant.userId,
      // Partner staff acting through a grant (ADR-024): policies meant for the customer's own
      // people, such as seeing its partners' staff, don't apply to them.
      ...(tenant.grant ? { 'app.via_grant_id': tenant.grant.id } : {}),
    },
    work,
  );
}

/**
 * Runs background work for one organization with no acting user, such as an outbox handler. The
 * organization must come from a server-written record, never from client input.
 */
export function withSystemTenantTransaction<T>(
  pool: pg.Pool,
  organizationId: string,
  work: (db: ContextDb, client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  assertUuid(organizationId, 'organization id');
  return runInContext(pool, { 'app.organization_id': organizationId }, work);
}

/** Runs work as an authenticated user with no selected organization. */
export function withUserTransaction<T>(
  pool: pg.Pool,
  userId: string,
  work: (db: ContextDb, client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  assertUuid(userId, 'user id');
  return runInContext(pool, { 'app.user_id': userId }, work);
}

/** Runs the identity lookup for a verified token, before any Unyzo user is known. */
export function withIdentityLookupTransaction<T>(
  pool: pg.Pool,
  identity: { issuer: string; subject: string },
  work: (db: ContextDb, client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  return runInContext(
    pool,
    { 'app.auth_issuer': identity.issuer, 'app.auth_subject': identity.subject },
    work,
  );
}

/** Runs work that can see only the one session matching this token hash. */
export function withSessionTransaction<T>(
  pool: pg.Pool,
  tokenHash: string,
  work: (db: ContextDb, client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  return runInContext(pool, { 'app.session_token_hash': tokenHash }, work);
}

/**
 * Sets context to an organization the caller may not belong to, so that a denied attempt can be
 * recorded for that organization's auditors. Use only for the single audit insert (ADR-002).
 */
export function withDenialAuditContext<T>(
  pool: pg.Pool,
  organizationId: string,
  write: (db: ContextDb) => Promise<T>,
): Promise<T> {
  assertUuid(organizationId, 'organization id');
  return runInContext(pool, { 'app.organization_id': organizationId }, (db) => write(db));
}

/**
 * Takes the per-organization lock that serializes membership changes until the transaction ends.
 */
export async function lockOrganizationMembership(
  client: pg.PoolClient,
  organizationId: string,
): Promise<void> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
    `membership:${organizationId}`,
  ]);
}

export interface DatabaseRoleSafety {
  roleName: string;
  isSuperuser: boolean;
  bypassesRls: boolean;
}

export async function readDatabaseRoleSafety(pool: pg.Pool): Promise<DatabaseRoleSafety> {
  const { rows } = await pool.query<{ rolname: string; rolsuper: boolean; rolbypassrls: boolean }>(
    'SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user',
  );
  const row = rows[0];
  if (!row) throw new Error('Could not read the current database role');
  return { roleName: row.rolname, isSuperuser: row.rolsuper, bypassesRls: row.rolbypassrls };
}

/** Refuses a connection that row-level security cannot constrain. */
export async function assertRlsEnforceable(pool: pg.Pool): Promise<void> {
  const safety = await readDatabaseRoleSafety(pool);
  if (safety.isSuperuser || safety.bypassesRls) {
    throw new Error(
      `Refusing to start: database role "${safety.roleName}" bypasses row-level security`,
    );
  }
}
