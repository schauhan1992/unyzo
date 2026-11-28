import { providerConnections } from '@unyzo/database';
import { INACTIVE_DATA_RETENTION_MS } from '@unyzo/inventory';

/** The connection fields every API response shows. Nothing here is a credential (ADR-009). */
export const connectionColumns = {
  id: providerConnections.id,
  provider: providerConnections.provider,
  tenantId: providerConnections.externalTenantId,
  status: providerConnections.status,
  connectedAt: providerConnections.connectedAt,
  lastVerifiedAt: providerConnections.lastVerifiedAt,
  lastSyncedAt: providerConnections.lastSyncedAt,
  lastSyncError: providerConnections.lastSyncError,
  inactiveSince: providerConnections.inactiveSince,
  writeAccess: providerConnections.writeAccess,
  writeAllowedAt: providerConnections.writeAllowedAt,
};

/** Adds when an inactive connection's inventory will be deleted (plan D7, ADR-012). */
export function toConnectionView<T extends { inactiveSince: Date | null }>(row: T) {
  return {
    ...row,
    dataDeletedAfter: row.inactiveSince
      ? new Date(row.inactiveSince.getTime() + INACTIVE_DATA_RETENTION_MS)
      : null,
  };
}
