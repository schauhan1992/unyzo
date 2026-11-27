import type { NestExpressApplication } from '@nestjs/platform-express';
import { createApp, loadConfig } from '@unyzo/api';
import { DevAuthProvider, DEV_ISSUER } from '@unyzo/auth';
import type { RoleCode } from '@unyzo/authorization';
import pg from 'pg';
import { testEnv } from './env.js';

/** Deterministic UUIDs. Give each test file its own prefix so that its data stays distinct. */
export function uuidSequence(prefix: string): () => string {
  if (!/^[0-9a-f]{8}$/.test(prefix)) throw new Error('Prefix must be 8 hex characters');
  let next = 0;
  return () => {
    next += 1;
    return `${prefix}-0000-4000-8000-${next.toString(16).padStart(12, '0')}`;
  };
}

export const tokens = new DevAuthProvider(testEnv.devAuthSecret, 'test');

export interface TestUser {
  id: string;
  subject: string;
  token: string;
}

/** Writes fixtures through the superuser connection, which row-level security does not apply to. */
export class Fixtures {
  readonly admin = new pg.Pool({ connectionString: testEnv.adminDatabaseUrl, max: 2 });

  constructor(private readonly nextId: () => string) {}

  id(): string {
    return this.nextId();
  }

  close(): Promise<void> {
    return this.admin.end();
  }

  async organization(type = 'BUSINESS', name = 'Test organization'): Promise<string> {
    const id = this.nextId();
    await this.admin.query(
      `INSERT INTO organizations (id, name, type, country_code, currency)
       VALUES ($1, $2, $3, 'IN', 'INR')`,
      [id, name, type],
    );
    return id;
  }

  async user(name = 'Test user'): Promise<TestUser> {
    const id = this.nextId();
    const subject = `subject-${id}`;
    await this.admin.query('INSERT INTO users (id, email, display_name) VALUES ($1, $2, $3)', [
      id,
      `${id}@example.test`,
      name,
    ]);
    await this.admin.query(
      'INSERT INTO external_identities (issuer, subject, user_id) VALUES ($1, $2, $3)',
      [DEV_ISSUER, subject, id],
    );
    return { id, subject, token: await tokens.issue(subject) };
  }

  async member(organizationId: string, userId: string, role: RoleCode): Promise<string> {
    const id = this.nextId();
    await this.admin.query(
      'INSERT INTO organization_members (id, organization_id, user_id) VALUES ($1, $2, $3)',
      [id, organizationId, userId],
    );
    await this.admin.query(
      `INSERT INTO role_assignments (id, organization_id, membership_id, role_id)
       SELECT $1::uuid, $2::uuid, $3::uuid, r.id FROM roles r WHERE r.code = $4`,
      [this.nextId(), organizationId, id, role],
    );
    return id;
  }

  async relationship(providerOrgId: string, customerOrgId: string): Promise<string> {
    const id = this.nextId();
    await this.admin.query(
      `INSERT INTO organization_relationships (id, provider_org_id, customer_org_id, type, status)
       VALUES ($1, $2, $3, 'MSP', 'ACTIVE')`,
      [id, providerOrgId, customerOrgId],
    );
    return id;
  }

  async grant(
    relationshipId: string,
    providerOrgId: string,
    customerOrgId: string,
    principalMembershipId: string,
    grantedByUserId: string,
  ): Promise<string> {
    const id = this.nextId();
    await this.admin.query(
      `INSERT INTO access_grants (id, relationship_id, provider_org_id, customer_org_id,
         principal_membership_id, actions, valid_until, granted_by_user_id)
       VALUES ($1, $2, $3, $4, $5, ARRAY['org.read', 'license.read'], now() + interval '1 day', $6)`,
      [id, relationshipId, providerOrgId, customerOrgId, principalMembershipId, grantedByUserId],
    );
    return id;
  }

  async auditEvents(organizationId: string) {
    const { rows } = await this.admin.query<{
      action: string;
      outcome: string;
      actor_user_id: string | null;
      target_id: string | null;
      metadata: Record<string, unknown>;
    }>(
      `SELECT action, outcome, actor_user_id, target_id, metadata FROM audit_events
       WHERE organization_id = $1 ORDER BY occurred_at, id`,
      [organizationId],
    );
    return rows;
  }
}

export function testConfig(overrides: Record<string, string> = {}) {
  return loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: testEnv.appUrl,
    AUTH_PROVIDER: 'dev',
    DEV_AUTH_SECRET: testEnv.devAuthSecret,
    ...overrides,
  });
}

export async function startApi(
  overrides: Record<string, string> = {},
): Promise<NestExpressApplication> {
  const app = await createApp(testConfig(overrides));
  await app.init();
  return app;
}

export function appPool(max = 5): pg.Pool {
  return new pg.Pool({ connectionString: testEnv.appUrl, max });
}
