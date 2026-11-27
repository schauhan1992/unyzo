import { Inject, Injectable } from '@nestjs/common';
import { recordPlatformAllowed } from '@unyzo/auditing';
import { withUserTransaction } from '@unyzo/tenancy';
import type pg from 'pg';
import { ApiError } from '../http/errors.js';
import { PG_POOL } from '../tokens.js';

interface SettingsRow {
  mail_only_days: number;
  version: number;
  updated_at: Date;
}

const toView = (row: SettingsRow) => ({
  mailOnlyDays: row.mail_only_days,
  version: row.version,
  updatedAt: row.updated_at,
});

/**
 * Platform-wide optimization defaults (ADR-022, D18), set by Unyzo's operators. Row-level security
 * lets only `platform.feature.manage` change them, and every change goes to the platform audit log.
 */
@Injectable()
export class PlatformOptimizationService {
  constructor(@Inject(PG_POOL) private readonly pool: pg.Pool) {}

  get(userId: string) {
    return withUserTransaction(this.pool, userId, async (_db, client) => {
      const { rows } = await client.query<SettingsRow>(
        'SELECT mail_only_days, version, updated_at FROM platform_optimization_settings',
      );
      const row = rows[0];
      if (!row) throw new Error('Platform optimization settings are missing');
      return toView(row);
    });
  }

  /** Changes OPT-009's default window, from the version read. Audited. */
  set(userId: string, input: { mailOnlyDays: number; version: number }, correlationId: string) {
    return withUserTransaction(this.pool, userId, async (db, client) => {
      const { rows } = await client.query<SettingsRow>(
        'SELECT mail_only_days, version, updated_at FROM platform_optimization_settings FOR UPDATE',
      );
      const before = rows[0];
      if (!before) throw new Error('Platform optimization settings are missing');
      if (before.version !== input.version) {
        throw new ApiError(
          409,
          'VERSION_CONFLICT',
          'Someone else changed this first. Reload it, then save again.',
        );
      }
      const { rows: saved } = await client.query<SettingsRow>(
        `UPDATE platform_optimization_settings
         SET mail_only_days = $1, version = version + 1, updated_by_user_id = $2, updated_at = now()
         RETURNING mail_only_days, version, updated_at`,
        [input.mailOnlyDays, userId],
      );
      const after = saved[0];
      if (!after) throw new Error('Platform optimization settings were not saved');
      await recordPlatformAllowed(db, userId, {
        action: 'platform.optimization_settings.changed',
        correlationId,
        targetType: 'platform_optimization_settings',
        targetId: 'default',
        metadata: {
          mailOnlyDays: after.mail_only_days,
          previousMailOnlyDays: before.mail_only_days,
          version: after.version,
        },
      });
      return toView(after);
    });
  }
}
