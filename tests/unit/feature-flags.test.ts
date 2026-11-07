import { platformPermissionsForRoles } from '@unyzo/authorization';
import { evaluateFlag, type FlagOverride } from '@unyzo/feature-flags';
import { describe, expect, it } from 'vitest';

const ORG = '11111111-1111-4111-8111-111111111111';
const organization = (enabled: boolean): FlagOverride => ({
  targetType: 'ORGANIZATION',
  targetValue: ORG,
  enabled,
});
const country = (enabled: boolean): FlagOverride => ({
  targetType: 'COUNTRY',
  targetValue: 'IN',
  enabled,
});
const type = (enabled: boolean): FlagOverride => ({
  targetType: 'ORGANIZATION_TYPE',
  targetValue: 'MSP',
  enabled,
});
const target = { organizationId: ORG, countryCode: 'IN', organizationType: 'MSP' };

describe('evaluateFlag', () => {
  it('uses the default when nothing matches', () => {
    expect(evaluateFlag(false, [], target)).toBe(false);
    expect(evaluateFlag(true, [], target)).toBe(true);
    expect(evaluateFlag(true, [country(false)], { countryCode: 'US' })).toBe(true);
  });

  it('lets each level beat the ones below it, in both directions', () => {
    expect(evaluateFlag(false, [type(true)], target)).toBe(true);
    expect(evaluateFlag(true, [type(false)], target)).toBe(false);
    expect(evaluateFlag(false, [type(false), country(true)], target)).toBe(true);
    expect(evaluateFlag(true, [type(true), country(false)], target)).toBe(false);
    expect(evaluateFlag(false, [country(false), organization(true)], target)).toBe(true);
    expect(evaluateFlag(true, [country(true), organization(false)], target)).toBe(false);
  });

  it('does not depend on the order of overrides', () => {
    expect(evaluateFlag(false, [organization(true), country(false), type(false)], target)).toBe(
      true,
    );
    expect(evaluateFlag(false, [type(false), country(false), organization(true)], target)).toBe(
      true,
    );
  });

  it('does not match an override when that part of the target is unknown', () => {
    expect(evaluateFlag(false, [organization(true), country(true), type(true)], {})).toBe(false);
  });

  it('does not treat a value from one type as matching another type', () => {
    const misleading: FlagOverride = {
      targetType: 'COUNTRY',
      targetValue: 'MSP',
      enabled: true,
    };
    expect(evaluateFlag(false, [misleading], { organizationType: 'MSP' })).toBe(false);
  });
});

describe('platformPermissionsForRoles', () => {
  it('gives the platform admin only flag management', () => {
    expect([...platformPermissionsForRoles(['platform_admin'])]).toEqual([
      'platform.feature.manage',
    ]);
  });

  it('ignores organization roles and unknown roles', () => {
    expect(platformPermissionsForRoles(['business_owner', 'constructor', 'root']).size).toBe(0);
  });
});
