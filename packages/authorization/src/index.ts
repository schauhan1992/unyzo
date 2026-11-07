/**
 * Canonical permission registry (PRD 3.2) and role policies (ADR-003). Migration 0002 mirrors this
 * in the database, and a test fails if the two differ.
 */
export const PERMISSIONS = [
  'org.read',
  'org.members.manage',
  'connection.read',
  'connection.authorize',
  'license.read',
  'license.action.propose',
  'license.action.approve',
  'license.action.execute',
  'optimization.read',
  'optimization.run',
  'contract.read',
  'renewal.manage',
  'partner.relationship.manage',
  'migration.plan',
  'migration.execute',
  'migration.validate',
  'audit.read',
  'billing.manage',
  'platform.feature.manage',
] as const;

export type Permission = (typeof PERMISSIONS)[number];

export type RoleScope = 'ORGANIZATION' | 'PLATFORM';

export interface RoleDefinition {
  scope: RoleScope;
  permissions: readonly Permission[];
}

export const ROLES = {
  business_owner: {
    scope: 'ORGANIZATION',
    permissions: [
      'org.read',
      'org.members.manage',
      'connection.read',
      'connection.authorize',
      'license.read',
      'license.action.propose',
      'license.action.approve',
      'optimization.read',
      'optimization.run',
      'contract.read',
      'renewal.manage',
      'partner.relationship.manage',
      'audit.read',
      'billing.manage',
    ],
  },
  business_it_admin: {
    scope: 'ORGANIZATION',
    permissions: [
      'org.read',
      'connection.read',
      'connection.authorize',
      'license.read',
      'license.action.propose',
      'license.action.execute',
      'optimization.read',
      'optimization.run',
      'audit.read',
    ],
  },
  license_manager: {
    scope: 'ORGANIZATION',
    permissions: [
      'org.read',
      'license.read',
      'license.action.propose',
      'optimization.read',
      'contract.read',
    ],
  },
  business_auditor: {
    scope: 'ORGANIZATION',
    permissions: [
      'org.read',
      'connection.read',
      'license.read',
      'optimization.read',
      'contract.read',
      'audit.read',
    ],
  },
  partner_admin: {
    scope: 'ORGANIZATION',
    permissions: [
      'org.read',
      'org.members.manage',
      'partner.relationship.manage',
      'audit.read',
      'billing.manage',
    ],
  },
  partner_technician: { scope: 'ORGANIZATION', permissions: ['org.read'] },
  partner_commercial: { scope: 'ORGANIZATION', permissions: ['org.read'] },
  migration_operator: { scope: 'ORGANIZATION', permissions: ['org.read'] },
  platform_admin: { scope: 'PLATFORM', permissions: ['platform.feature.manage'] },
  platform_support: { scope: 'PLATFORM', permissions: [] },
} as const satisfies Record<string, RoleDefinition>;

export type RoleCode = keyof typeof ROLES;

function isRoleCode(code: string): code is RoleCode {
  return Object.hasOwn(ROLES, code);
}

/**
 * Resolves the permissions held through organization memberships. Unknown role codes and
 * platform-scoped roles contribute nothing: anything not explicitly granted is denied.
 */
export function organizationPermissionsForRoles(roleCodes: readonly string[]): Set<Permission> {
  const granted = new Set<Permission>();
  for (const code of roleCodes) {
    if (!isRoleCode(code)) continue;
    const role: RoleDefinition = ROLES[code];
    if (role.scope !== 'ORGANIZATION') continue;
    for (const permission of role.permissions) granted.add(permission);
  }
  return granted;
}

/** The platform counterpart: organization-scoped and unknown roles contribute nothing. */
export function platformPermissionsForRoles(roleCodes: readonly string[]): Set<Permission> {
  const granted = new Set<Permission>();
  for (const code of roleCodes) {
    if (!isRoleCode(code)) continue;
    const role: RoleDefinition = ROLES[code];
    if (role.scope !== 'PLATFORM') continue;
    for (const permission of role.permissions) granted.add(permission);
  }
  return granted;
}

export function hasPermission(granted: ReadonlySet<Permission>, required: Permission): boolean {
  return granted.has(required);
}
