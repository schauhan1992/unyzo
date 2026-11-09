import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { recordPlatformAllowed } from '@unyzo/auditing';
import { featureFlagOverrides, featureFlags, organizations } from '@unyzo/database';
import {
  evaluateFlag,
  FEATURE_FLAGS,
  type FeatureFlagKey,
  type FlagTarget,
  type OverrideTargetType,
} from '@unyzo/feature-flags';
import {
  withTenantTransaction,
  withUserTransaction,
  type ContextDb,
  type TrustedTenantContext,
} from '@unyzo/tenancy';
import { and, asc, eq, sql } from 'drizzle-orm';
import type pg from 'pg';
import { ApiError } from '../http/errors.js';
import { PG_POOL } from '../tokens.js';

export interface NewOverride {
  targetType: OverrideTargetType;
  targetValue: string;
  enabled: boolean;
}

async function readFlag(db: ContextDb, key: FeatureFlagKey, target: FlagTarget): Promise<boolean> {
  const [flag] = await db
    .select({ enabled: featureFlags.enabled })
    .from(featureFlags)
    .where(eq(featureFlags.key, key));
  // A flag with no row is off, so a missing migration fails closed.
  if (!flag) return false;
  const overrides = await db
    .select({
      targetType: featureFlagOverrides.targetType,
      targetValue: featureFlagOverrides.targetValue,
      enabled: featureFlagOverrides.enabled,
    })
    .from(featureFlagOverrides)
    .where(eq(featureFlagOverrides.flagKey, key));
  return evaluateFlag(flag.enabled, overrides, target);
}

/** Reads values on every check, so that turning a flag off applies to the next request. */
@Injectable()
export class FeatureFlagsService {
  constructor(@Inject(PG_POOL) private readonly pool: pg.Pool) {}

  /** For a signed-in user before any organization exists, such as when creating one. */
  isEnabledForUser(userId: string, key: FeatureFlagKey, target: FlagTarget): Promise<boolean> {
    return withUserTransaction(this.pool, userId, (db) => readFlag(db, key, target));
  }

  /** Whether a flag applies to the tenant's organization, using its country and type. */
  isEnabledForTenant(tenant: TrustedTenantContext, key: FeatureFlagKey): Promise<boolean> {
    return withTenantTransaction(this.pool, tenant, async (db) => {
      const [organization] = await db
        .select({ countryCode: organizations.countryCode, type: organizations.type })
        .from(organizations)
        .where(eq(organizations.id, tenant.organizationId));
      if (!organization) return false;
      return readFlag(db, key, {
        organizationId: tenant.organizationId,
        countryCode: organization.countryCode,
        organizationType: organization.type,
      });
    });
  }

  /** Only features that have shipped are reported, so that a UI cannot offer one that isn't built. */
  enabledForOrganization(
    tenant: TrustedTenantContext,
    organization: { countryCode: string; type: string },
  ): Promise<FeatureFlagKey[]> {
    const target: FlagTarget = {
      organizationId: tenant.organizationId,
      countryCode: organization.countryCode,
      organizationType: organization.type,
    };
    return withTenantTransaction(this.pool, tenant, async (db) => {
      const enabled: FeatureFlagKey[] = [];
      for (const key of Object.keys(FEATURE_FLAGS) as FeatureFlagKey[]) {
        if (FEATURE_FLAGS[key].inUse && (await readFlag(db, key, target))) enabled.push(key);
      }
      return enabled;
    });
  }

  list(userId: string) {
    return withUserTransaction(this.pool, userId, async (db) => {
      const flags = await db.select().from(featureFlags).orderBy(asc(featureFlags.key));
      const overrides = await db
        .select({
          id: featureFlagOverrides.id,
          flagKey: featureFlagOverrides.flagKey,
          targetType: featureFlagOverrides.targetType,
          targetValue: featureFlagOverrides.targetValue,
          enabled: featureFlagOverrides.enabled,
        })
        .from(featureFlagOverrides)
        .orderBy(asc(featureFlagOverrides.targetType), asc(featureFlagOverrides.targetValue));
      return flags.map((flag) => {
        const definition = FEATURE_FLAGS[flag.key as FeatureFlagKey];
        return {
          key: flag.key,
          enabled: flag.enabled,
          description: definition?.description ?? '',
          inUse: definition?.inUse ?? false,
          overrides: overrides
            .filter((override) => override.flagKey === flag.key)
            .map(({ flagKey: _omitted, ...override }) => override),
        };
      });
    });
  }

  /** Repeating the same value changes nothing and adds no second audit event. */
  setDefault(userId: string, key: FeatureFlagKey, enabled: boolean, correlationId: string) {
    return withUserTransaction(this.pool, userId, async (db) => {
      const [current] = await db
        .select({ enabled: featureFlags.enabled })
        .from(featureFlags)
        .where(eq(featureFlags.key, key))
        .for('update');
      if (!current) throw new ApiError(404, 'NOT_FOUND', 'Feature flag not found');
      if (current.enabled === enabled) return { key, enabled };

      await db
        .update(featureFlags)
        .set({ enabled, updatedAt: new Date() })
        .where(eq(featureFlags.key, key));
      await recordPlatformAllowed(db, userId, {
        action: 'platform.feature_flag.default_changed',
        correlationId,
        targetType: 'feature_flag',
        targetId: key,
        metadata: { from: current.enabled, to: enabled },
      });
      return { key, enabled };
    });
  }

  setOverride(userId: string, key: FeatureFlagKey, input: NewOverride, correlationId: string) {
    return withUserTransaction(this.pool, userId, async (db) => {
      const [saved] = await db
        .insert(featureFlagOverrides)
        .values({ id: randomUUID(), flagKey: key, ...input })
        .onConflictDoUpdate({
          target: [
            featureFlagOverrides.flagKey,
            featureFlagOverrides.targetType,
            featureFlagOverrides.targetValue,
          ],
          set: { enabled: input.enabled, updatedAt: sql`now()` },
        })
        .returning({
          id: featureFlagOverrides.id,
          targetType: featureFlagOverrides.targetType,
          targetValue: featureFlagOverrides.targetValue,
          enabled: featureFlagOverrides.enabled,
        });
      await recordPlatformAllowed(db, userId, {
        action: 'platform.feature_flag.override_set',
        correlationId,
        targetType: 'feature_flag',
        targetId: key,
        metadata: { ...input },
      });
      return saved;
    });
  }

  removeOverride(userId: string, key: FeatureFlagKey, id: string, correlationId: string) {
    return withUserTransaction(this.pool, userId, async (db) => {
      const [removed] = await db
        .delete(featureFlagOverrides)
        .where(and(eq(featureFlagOverrides.id, id), eq(featureFlagOverrides.flagKey, key)))
        .returning({
          targetType: featureFlagOverrides.targetType,
          targetValue: featureFlagOverrides.targetValue,
          enabled: featureFlagOverrides.enabled,
        });
      if (!removed) throw new ApiError(404, 'NOT_FOUND', 'Override not found');
      await recordPlatformAllowed(db, userId, {
        action: 'platform.feature_flag.override_removed',
        correlationId,
        targetType: 'feature_flag',
        targetId: key,
        metadata: { ...removed },
      });
    });
  }
}
