/**
 * The list of feature flags (ADR-005). Migration 0005 creates matching rows, all off, and a test fails
 * if the two differ. Flags decide what is offered. They never grant access.
 */
export const FEATURE_FLAGS = {
  public_enrollment: {
    description: 'Lets signed-in users create their own organization. Off means invite-only.',
    inUse: true,
  },
  microsoft_connect: {
    description: 'Connecting a Microsoft 365 tenant for read-only license inventory.',
    inUse: true,
  },
  partner_portal: {
    description: 'Partner relationships and the customer portfolio (Phase 3).',
    inUse: false,
  },
  migration_studio: {
    description: 'Migration projects (Phase 4).',
    inUse: false,
  },
  google_workspace: {
    description: 'Google Workspace connections (after launch).',
    inUse: false,
  },
} as const satisfies Record<string, { description: string; inUse: boolean }>;

export type FeatureFlagKey = keyof typeof FEATURE_FLAGS;

export const FEATURE_FLAG_KEYS = Object.keys(FEATURE_FLAGS) as [
  FeatureFlagKey,
  ...FeatureFlagKey[],
];

export const OVERRIDE_TARGET_TYPES = ['ORGANIZATION', 'COUNTRY', 'ORGANIZATION_TYPE'] as const;
export type OverrideTargetType = (typeof OVERRIDE_TARGET_TYPES)[number];

export interface FlagOverride {
  targetType: string;
  targetValue: string;
  enabled: boolean;
}

/** What is known about the request. Anything unknown simply matches no override of that type. */
export interface FlagTarget {
  organizationId?: string;
  countryCode?: string;
  organizationType?: string;
}

/** The most specific matching override wins, then the flag's default. */
export function evaluateFlag(
  defaultEnabled: boolean,
  overrides: readonly FlagOverride[],
  target: FlagTarget,
): boolean {
  const candidates: [OverrideTargetType, string | undefined][] = [
    ['ORGANIZATION', target.organizationId],
    ['COUNTRY', target.countryCode],
    ['ORGANIZATION_TYPE', target.organizationType],
  ];
  for (const [targetType, value] of candidates) {
    if (value === undefined) continue;
    const match = overrides.find((o) => o.targetType === targetType && o.targetValue === value);
    if (match) return match.enabled;
  }
  return defaultEnabled;
}
