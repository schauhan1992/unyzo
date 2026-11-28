import type { Offboarding, OffboardingStepName, OffboardingSummary } from './api';

/** Words for offboarding (ADR-029), shared by the Leavers pages. */

export const OFFBOARDING_STATUS: Record<OffboardingSummary['status'], string> = {
  REQUESTED: 'Waiting for approval',
  APPROVED: 'Approved, access still open',
  CUTTING_OFF: 'Cutting off access',
  CHECKLIST: 'Access cut off: checklist',
  COMPLETED: 'Completed',
  REJECTED: 'Rejected',
  CANCELLED: 'Cancelled',
};

export const OFFBOARDING_TONE: Record<
  OffboardingSummary['status'],
  'accent' | 'success' | 'warning' | undefined
> = {
  REQUESTED: 'accent',
  APPROVED: 'warning',
  CUTTING_OFF: 'accent',
  CHECKLIST: 'warning',
  COMPLETED: 'success',
  REJECTED: undefined,
  CANCELLED: undefined,
};

/** Each step, and for a person's steps, exactly what to do (D48). */
export const STEPS: Record<OffboardingStepName, { title: string; how: string }> = {
  BLOCK_SIGN_IN: {
    title: 'Block sign-in',
    how: 'In the Microsoft 365 admin center, open the user and choose Block sign-in.',
  },
  REVOKE_SESSIONS: {
    title: 'End sessions',
    how: 'In the Microsoft Entra admin center, open the user and choose Revoke sessions.',
  },
  HOLDS_CHECKED: {
    title: 'Legal hold and retention checked',
    how: 'In Microsoft Purview, check eDiscovery holds and retention policies covering the mailbox and OneDrive, and in Exchange whether litigation hold is on. Note what you found. Licenses are only taken back after this.',
  },
  MAILBOX_SHARED: {
    title: 'Mailbox converted to shared',
    how: 'In the Exchange admin center, open the mailbox and convert it to a shared mailbox. Over 50 GB, or with litigation hold, a shared mailbox still needs a license.',
  },
  MAILBOX_ACCESS: {
    title: 'Mailbox access given',
    how: 'In the Exchange admin center, give the manager Full Access (and Send As if needed) to the shared mailbox.',
  },
  ONEDRIVE_HANDOVER: {
    title: 'OneDrive files kept and handed over',
    how: 'In the Microsoft 365 admin center, open the user’s OneDrive tab and give the manager access, or move the files where they belong.',
  },
};

export const STEP_STATUS: Record<Offboarding['steps'][number]['status'], string> = {
  PENDING: 'To do',
  QUEUED: 'Waiting',
  RUNNING: 'Doing now',
  DONE: 'Done',
  NOT_NEEDED: 'Not needed',
  MANUAL: 'Needs a person',
};

/** Why an automatic step needs a person. Anything else is Microsoft's own code. */
export const STEP_ERROR: Record<string, string> = {
  NOT_PERMITTED: 'Microsoft didn’t allow Unyzo to do this, as for an administrator. Do it by hand.',
  WRITE_ACCESS_NOT_ALLOWED: 'Unyzo isn’t allowed to make changes in this tenant. Do it by hand.',
  WRITE_ACCESS_NOT_SET_UP: 'Changes aren’t set up on this server. Do it by hand.',
  PERMISSION_MISSING:
    'The offboarding permissions weren’t approved for Unyzo. Do it by hand, or approve them on Connections.',
  USER_NOT_FOUND: 'The user no longer exists in Microsoft 365.',
  NOT_SHOWN_IN_MICROSOFT: 'Microsoft accepted it but doesn’t show it. Check and do it by hand.',
  COULD_NOT_CHECK: 'Microsoft 365 couldn’t be read. Check and do it by hand.',
  OUTCOME_UNKNOWN: 'Microsoft didn’t confirm it. Check and do it by hand.',
  CONNECTION_INACTIVE: 'The connection isn’t active. Do it by hand.',
};

export const OFFBOARDING_ERRORS: Record<string, string> = {
  OWN_REQUEST: 'Someone other than the person who asked must approve or reject it.',
  NOT_YOURS: 'Only the person who asked, or someone who can approve, can cancel it.',
  INVALID_TRANSITION: 'That step doesn’t apply any more: someone may have moved it on already.',
  TOO_EARLY: 'Access is cut off on or after the last day.',
  CHECKLIST_OPEN: 'Finish the checklist first: legal hold and retention must be confirmed.',
  INVALID_CHANGE: 'That isn’t possible: check the people, the date or the step.',
  ALREADY_OFFBOARDING: 'This person is already being offboarded.',
  USER_IN_OPEN_REQUEST:
    'The leaver is already in an open license change. Finish that first, then try again.',
  CONNECTION_NOT_READY: 'The connection must be active and synced first.',
  PERMISSION_DENIED: 'Your role can’t do that.',
  VALIDATION_FAILED: 'Fill in every field, including a note.',
  MICROSOFT_UNAVAILABLE: 'Microsoft 365 couldn’t be reached. Try again shortly.',
};
