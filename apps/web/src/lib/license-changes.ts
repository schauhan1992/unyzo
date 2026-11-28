import type { LicenseChangeLine, LicenseChangeStatus } from './api';

/** Words for license change requests (ADR-026), shared by the Changes pages. */

export const CHANGE_STATUS: Record<LicenseChangeStatus, string> = {
  AWAITING_APPROVAL: 'Awaiting approval',
  REFUSED: 'Refused by the dry run',
  APPROVED: 'Approved, waiting to run',
  EXPIRED: 'Approval expired',
  REJECTED: 'Rejected',
  CANCELLED: 'Cancelled',
  RUNNING: 'Running in Microsoft 365',
  COMPLETED: 'Completed',
  PARTLY_DONE: 'Partly done',
  FAILED: 'Failed',
};

export const CHANGE_TONE: Record<
  LicenseChangeStatus,
  'accent' | 'success' | 'warning' | undefined
> = {
  AWAITING_APPROVAL: 'accent',
  REFUSED: 'warning',
  APPROVED: 'success',
  EXPIRED: 'warning',
  REJECTED: undefined,
  CANCELLED: undefined,
  RUNNING: 'accent',
  COMPLETED: 'success',
  PARTLY_DONE: 'warning',
  FAILED: 'warning',
};

/** Each user's progress in a run (ADR-027). */
export const RUN_STATUS: Record<LicenseChangeLine['runStatus'], string> = {
  NOT_RUN: '',
  SKIPPED: 'Skipped: refused by the dry run',
  QUEUED: 'Waiting',
  RUNNING: 'Changing now',
  DONE: 'Done, shown in Microsoft 365',
  FAILED: 'Failed',
};

/** Why a user's change failed. Anything else is Microsoft's own error code, shown as it is. */
export const RUN_ERROR_TEXT: Record<string, string> = {
  CHANGED_SINCE_APPROVAL:
    'The user’s licenses changed in Microsoft after approval, so nothing was written. Ask again.',
  UNEXPECTED_STATE:
    'Microsoft shows neither the old nor the new licenses after a write. Check the user in Microsoft.',
  USER_NOT_FOUND: 'The user no longer exists in Microsoft 365.',
  NOT_SHOWN_IN_MICROSOFT:
    'Microsoft accepted the change but doesn’t show it. Retry to check again.',
  WRITE_ACCESS_NOT_ALLOWED: 'License changes are no longer allowed for this tenant.',
  CONNECTION_INACTIVE: 'The connection isn’t active.',
  COULD_NOT_CHECK: 'Microsoft 365 couldn’t be read. Retry shortly.',
  OUTCOME_UNKNOWN: 'Microsoft didn’t confirm whether the change was made. Retry to check.',
  THROTTLED: 'Microsoft asked Unyzo to slow down. Retry shortly.',
};

export const CHECK_REASON_TEXT: Record<string, string> = {
  USER_NOT_FOUND: 'The user no longer exists in Microsoft 365.',
  NOT_HELD: 'The user doesn’t hold this license.',
  GROUP_ONLY:
    'The user gets this license only from a group. Change the group in Microsoft instead.',
  ALREADY_HELD: 'The user already has this license.',
  NO_FREE_SEAT: 'There is no free seat for this license.',
  NO_USAGE_LOCATION: 'The user has no usage location, which Microsoft needs. Set it first.',
  WRITE_ACCESS_NOT_ALLOWED: 'License changes aren’t allowed for this tenant. See Connections.',
  WRITE_ACCESS_NOT_SET_UP: 'License changes aren’t set up on this server.',
  COULD_NOT_CHECK: 'Microsoft 365 couldn’t be read. Run the dry run again shortly.',
  ALSO_FROM_GROUP:
    'A group also gives the user this license, so they keep it and no seat is freed.',
  ACCOUNT_DISABLED:
    'The account is disabled. Removing its license can delete its mailbox after 30 days, and Unyzo can’t see legal hold or retention.',
  CHANGED_SINCE_SYNC: 'Microsoft shows different licenses than the last sync.',
};

export const CHECK_RESULT: Record<LicenseChangeLine['checkResult'], string> = {
  OK: 'OK',
  WARNING: 'Warning',
  REFUSED: 'Refused',
};

const name = (sku: { skuId: string; partNumber: string | null }) => sku.partNumber ?? sku.skuId;

/** "Remove SPE_E5", "Assign SPE_E3", "Swap SPE_E5 for SPE_E3". */
export function describeChange(line: LicenseChangeLine): string {
  if (line.change === 'ASSIGN' && line.add) return `Assign ${name(line.add)}`;
  if (line.change === 'SWAP' && line.add && line.remove[0]) {
    return `Swap ${name(line.remove[0])} for ${name(line.add)}`;
  }
  return `Remove ${line.remove.map(name).join(', ')}`;
}

export const CHANGE_ERRORS: Record<string, string> = {
  OWN_REQUEST: 'Someone other than the person who asked must approve or reject it.',
  DRY_RUN_STALE: 'The dry run is more than a day old. Run it again, then approve.',
  NOTHING_TO_APPROVE: 'Every change was refused, so there is nothing to approve.',
  NOT_YOURS: 'Only the person who asked, or someone who can approve, can cancel it.',
  INVALID_TRANSITION: 'That step doesn’t apply any more: someone may have moved it on already.',
  VALIDATION_FAILED: 'Say why when rejecting a request.',
  PERMISSION_DENIED: 'Your role can’t do that.',
  USER_IN_OPEN_REQUEST:
    'A user is already in another open request. Finish or cancel that one first.',
  INVALID_CHANGE: 'That change can’t be made: check the user and licenses.',
  CONNECTION_NOT_READY: 'The connection must be active and synced first.',
  NOTHING_SELECTED: 'Tick at least one approved recommendation.',
  APPROVAL_EXPIRED: 'The approval has expired. Run the dry run again for a new approval.',
  WRITE_ACCESS_NOT_ALLOWED:
    'License changes aren’t allowed for this tenant any more. See Connections.',
  WRITE_ACCESS_NOT_SET_UP: 'License changes aren’t set up on this server.',
  MICROSOFT_UNAVAILABLE: 'Microsoft 365 couldn’t be reached. Try again shortly.',
};
