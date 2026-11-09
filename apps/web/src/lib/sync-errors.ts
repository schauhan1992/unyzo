/** Plain-language versions of the sync error codes in ADR-010. */
export const SYNC_ERRORS: Record<string, string> = {
  NOT_CONSENTED: 'Access was removed in Microsoft 365. Reconnect to restore it.',
  PERMISSION_MISSING: 'A read-only permission was removed. Ask an administrator to reconnect.',
  THROTTLED: 'Microsoft asked Unyzo to slow down. It will retry automatically.',
  UNAVAILABLE: 'Microsoft 365 couldn’t be reached. It will retry automatically.',
  MISCONFIGURED: 'Unyzo’s Microsoft setup needs attention. Contact Unyzo support.',
  INVALID_RESPONSE: 'Microsoft returned unexpected data. Contact Unyzo support if this continues.',
};
