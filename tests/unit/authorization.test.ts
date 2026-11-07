import {
  hasPermission,
  organizationPermissionsForRoles,
  PERMISSIONS,
  ROLES,
  type Permission,
} from '@unyzo/authorization';
import { describe, expect, it } from 'vitest';

const TENANT_RESOURCE_PREFIXES = [
  'connection.',
  'license.',
  'optimization.',
  'contract.',
  'renewal.',
  'migration.',
];

describe('permission evaluation', () => {
  it('denies everything when there are no roles', () => {
    const granted = organizationPermissionsForRoles([]);
    for (const permission of PERMISSIONS) expect(hasPermission(granted, permission)).toBe(false);
  });

  it('ignores unknown role codes, including inherited object property names', () => {
    expect(
      organizationPermissionsForRoles(['admin', 'superuser', 'constructor', '__proto__']).size,
    ).toBe(0);
  });

  it('combines permissions from several roles', () => {
    const granted = organizationPermissionsForRoles(['business_auditor', 'license_manager']);
    expect(hasPermission(granted, 'audit.read')).toBe(true);
    expect(hasPermission(granted, 'license.action.propose')).toBe(true);
    expect(hasPermission(granted, 'license.action.approve')).toBe(false);
  });

  it('gives no tenant access through platform roles', () => {
    expect(organizationPermissionsForRoles(['platform_admin', 'platform_support']).size).toBe(0);
  });
});

describe('role policy invariants', () => {
  const permissionsOf = (role: keyof typeof ROLES): readonly Permission[] =>
    ROLES[role].permissions;

  it('only uses registered permissions', () => {
    const registered = new Set<string>(PERMISSIONS);
    for (const role of Object.values(ROLES)) {
      for (const permission of role.permissions) expect(registered.has(permission)).toBe(true);
    }
  });

  it('keeps the auditor read-only', () => {
    for (const permission of permissionsOf('business_auditor')) {
      expect(permission).toMatch(/\.read$/);
    }
  });

  it('gives partner roles no customer-resource permissions without a grant', () => {
    const partnerRoles = [
      'partner_admin',
      'partner_technician',
      'partner_commercial',
      'migration_operator',
    ] as const;
    for (const role of partnerRoles) {
      for (const permission of permissionsOf(role)) {
        expect(TENANT_RESOURCE_PREFIXES.some((prefix) => permission.startsWith(prefix))).toBe(
          false,
        );
      }
    }
  });

  it('separates approving a license action from executing it', () => {
    for (const role of Object.keys(ROLES) as (keyof typeof ROLES)[]) {
      const permissions = permissionsOf(role);
      const both =
        permissions.includes('license.action.approve') &&
        permissions.includes('license.action.execute');
      expect(both, role).toBe(false);
    }
  });

  it('keeps the platform role out of tenant resources', () => {
    expect(permissionsOf('platform_admin')).toEqual(['platform.feature.manage']);
    expect(permissionsOf('platform_support')).toEqual([]);
  });
});
