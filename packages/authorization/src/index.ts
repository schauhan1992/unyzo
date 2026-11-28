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
  // Offboarding (ADR-029, D49).
  'offboarding.request',
  'offboarding.approve',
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
      'offboarding.request',
      'offboarding.approve',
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
      'offboarding.request',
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
  // Asks for a leaver's offboarding, and can do nothing else (D49).
  hr_requester: { scope: 'ORGANIZATION', permissions: ['org.read', 'offboarding.request'] },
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

/**
 * What a customer may grant a partner's staff (ADR-024, decision D28): reading, running
 * assessments, proposing changes and asking for a leaver's offboarding (ADR-029). Never approving
 * or executing changes, members, billing, audit or partner settings. The database enforces the same
 * list on access_grants.
 */
export const GRANTABLE_PERMISSIONS = [
  'org.read',
  'connection.read',
  'license.read',
  'optimization.read',
  'optimization.run',
  'contract.read',
  'license.action.propose',
  'offboarding.request',
] as const satisfies readonly Permission[];
export type GrantablePermission = (typeof GRANTABLE_PERMISSIONS)[number];

export function isGrantable(permission: string): permission is GrantablePermission {
  return (GRANTABLE_PERMISSIONS as readonly string[]).includes(permission);
}

/** A grant's permissions, keeping only what's grantable even if the stored list says more. */
export function permissionsForGrant(actions: readonly string[]): Set<Permission> {
  return new Set(actions.filter(isGrantable));
}
