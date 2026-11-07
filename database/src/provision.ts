import { randomUUID } from 'node:crypto';
import pg from 'pg';

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface ProvisionEntraUserInput {
  tenantId: string;
  objectId: string;
  email: string;
  displayName: string;
  organizationId: string;
  roleCode: string;
  /** Who is doing this, recorded in the audit log. */
  operator: string;
}

/**
 * Operator tool that links an Entra identity to an organization until invitations exist (ADR-004).
 * Runs over a privileged connection, so its inputs are checked strictly. Safe to repeat.
 */
export async function provisionEntraUser(
  adminDatabaseUrl: string,
  input: ProvisionEntraUserInput,
): Promise<{ userId: string; membershipId: string }> {
  const tenantId = input.tenantId.toLowerCase();
  const objectId = input.objectId.toLowerCase();
  if (!GUID.test(tenantId) || !GUID.test(objectId)) {
    throw new Error('Tenant ID and object ID must be GUIDs');
  }
  const issuer = `https://login.microsoftonline.com/${tenantId}/v2.0`;

  const client = new pg.Client({ connectionString: adminDatabaseUrl });
  await client.connect();
  try {
    await client.query('BEGIN');
    const organization = await client.query('SELECT 1 FROM organizations WHERE id = $1', [
      input.organizationId,
    ]);
    if (organization.rowCount === 0) throw new Error('Organization not found');
    const role = await client.query<{ id: string }>(
      `SELECT id FROM roles WHERE code = $1 AND scope = 'ORGANIZATION'`,
      [input.roleCode],
    );
    const roleId = role.rows[0]?.id;
    if (!roleId) throw new Error(`Unknown organization role: ${input.roleCode}`);

    const existing = await client.query<{ user_id: string }>(
      'SELECT user_id FROM external_identities WHERE issuer = $1 AND subject = $2',
      [issuer, objectId],
    );
    let userId = existing.rows[0]?.user_id;
    if (!userId) {
      userId = randomUUID();
      await client.query('INSERT INTO users (id, email, display_name) VALUES ($1, $2, $3)', [
        userId,
        input.email,
        input.displayName,
      ]);
      await client.query(
        'INSERT INTO external_identities (issuer, subject, user_id) VALUES ($1, $2, $3)',
        [issuer, objectId, userId],
      );
    }

    const membership = await client.query<{ id: string }>(
      `SELECT id FROM organization_members
       WHERE organization_id = $1 AND user_id = $2 AND status <> 'REMOVED'`,
      [input.organizationId, userId],
    );
    let membershipId = membership.rows[0]?.id;
    if (!membershipId) {
      membershipId = randomUUID();
      await client.query(
        'INSERT INTO organization_members (id, organization_id, user_id) VALUES ($1, $2, $3)',
        [membershipId, input.organizationId, userId],
      );
    }
    await client.query(
      `INSERT INTO role_assignments (id, organization_id, membership_id, role_id)
       VALUES ($1, $2, $3, $4) ON CONFLICT (membership_id, role_id) DO NOTHING`,
      [randomUUID(), input.organizationId, membershipId, roleId],
    );
    await client.query(
      `INSERT INTO audit_events
         (id, organization_id, action, outcome, target_type, target_id, correlation_id, metadata)
       VALUES ($1, $2, 'organization.member.provisioned', 'ALLOWED', 'organization_member', $3,
               $4, $5)`,
      [
        randomUUID(),
        input.organizationId,
        membershipId,
        `operator-${randomUUID()}`,
        JSON.stringify({ operator: input.operator, role: input.roleCode }),
      ],
    );
    await client.query('COMMIT');
    return { userId, membershipId };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    await client.end();
  }
}

/** Operator tool that makes a user a platform admin. The application itself cannot do this. */
export async function grantPlatformRole(
  adminDatabaseUrl: string,
  input: { userId: string; roleCode: string; operator: string },
): Promise<void> {
  const client = new pg.Client({ connectionString: adminDatabaseUrl });
  await client.connect();
  try {
    await client.query('BEGIN');
    const user = await client.query('SELECT 1 FROM users WHERE id = $1', [input.userId]);
    if (user.rowCount === 0) throw new Error('User not found');
    const role = await client.query<{ id: string }>(
      `SELECT id FROM roles WHERE code = $1 AND scope = 'PLATFORM'`,
      [input.roleCode],
    );
    const roleId = role.rows[0]?.id;
    if (!roleId) throw new Error(`Unknown platform role: ${input.roleCode}`);
    await client.query(
      `INSERT INTO platform_role_assignments (id, user_id, role_id, granted_by)
       VALUES ($1, $2, $3, $4) ON CONFLICT (user_id, role_id) DO NOTHING`,
      [randomUUID(), input.userId, roleId, input.operator],
    );
    await client.query(
      `INSERT INTO platform_audit_events
         (id, action, outcome, target_type, target_id, correlation_id, metadata)
       VALUES ($1, 'platform.role.granted', 'ALLOWED', 'user', $2, $3, $4)`,
      [
        randomUUID(),
        input.userId,
        `operator-${randomUUID()}`,
        JSON.stringify({ operator: input.operator, role: input.roleCode }),
      ],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    await client.end();
  }
}
