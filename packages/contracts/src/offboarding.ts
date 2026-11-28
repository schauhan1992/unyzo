import { z } from 'zod';
import { defineRoute } from './contract.js';

/**
 * Offboarding (ADR-029, plan section 13, D47 to D50): a leaver's request, approval by someone else,
 * cutting off access in Microsoft, a checklist a person confirms, then a license change. Only cutting
 * off access writes to Microsoft 365, and only blocking sign-in and ending sessions.
 */

const timestamp = z.iso.datetime({ offset: true });
const tag = 'Offboarding';

export const OFFBOARDING_STATUSES = [
  'REQUESTED',
  'APPROVED',
  'CUTTING_OFF',
  'CHECKLIST',
  'COMPLETED',
  'REJECTED',
  'CANCELLED',
] as const;

/** In order. The first two run in the worker; the rest are a person's checklist (D48). */
export const OFFBOARDING_STEPS = [
  'BLOCK_SIGN_IN',
  'REVOKE_SESSIONS',
  'HOLDS_CHECKED',
  'MAILBOX_SHARED',
  'MAILBOX_ACCESS',
  'ONEDRIVE_HANDOVER',
] as const;

const person = z.strictObject({ id: z.uuid(), displayName: z.string() }).nullable();
const leaver = z.strictObject({
  objectId: z.uuid(),
  userPrincipalName: z.string(),
  displayName: z.string().nullable(),
});

const step = z.strictObject({
  step: z.enum(OFFBOARDING_STEPS),
  automatic: z.boolean(),
  status: z.enum(['PENDING', 'QUEUED', 'RUNNING', 'DONE', 'NOT_NEEDED', 'MANUAL']),
  // Why an automatic step needs a person: Unyzo's reason or Microsoft's code.
  error: z.string().nullable(),
  note: z.string().nullable(),
  doneBy: person,
  doneAt: timestamp.nullable(),
});

const summary = z.strictObject({
  id: z.uuid(),
  connectionId: z.uuid(),
  user: leaver,
  lastDay: z.iso.date(),
  manager: z.strictObject({ objectId: z.uuid(), userPrincipalName: z.string() }).nullable(),
  reason: z.string(),
  status: z.enum(OFFBOARDING_STATUSES),
  requestedBy: person,
  viaPartner: z.strictObject({ id: z.uuid(), name: z.string() }).nullable(),
  createdAt: timestamp,
  approvedBy: person,
  approvedAt: timestamp.nullable(),
  cutOffBy: person,
  cutOffAt: timestamp.nullable(),
  closedBy: person,
  closedAt: timestamp.nullable(),
  closeNote: z.string().nullable(),
  // D50: the license change that takes the licenses back.
  licenseRequest: z.strictObject({ id: z.uuid(), status: z.string() }).nullable(),
  completedAt: timestamp.nullable(),
});

const detail = summary.extend({
  steps: z.array(step),
  // What the last sync shows the leaver holds, for the checklist and the license change.
  licenses: z.array(
    z.strictObject({
      skuId: z.uuid(),
      partNumber: z.string().nullable(),
      source: z.enum(['DIRECT', 'GROUP']),
    }),
  ),
});

const id = { requestId: z.uuid() };
const notFound = { status: 404, description: 'No such offboarding in this organization' } as const;
const transition = {
  status: 409,
  description: 'INVALID_TRANSITION: not from the offboarding’s current status',
} as const;
const note = z.string().trim().min(1).max(1000);

const action = (
  routeId: string,
  path: string,
  summaryText: string,
  permission:
    | 'offboarding.request'
    | 'offboarding.approve'
    | 'license.action.execute'
    | 'license.action.propose',
  errors: readonly { status: number; description: string }[] = [],
) =>
  defineRoute({
    id: routeId,
    method: 'POST',
    path: `/v1/offboarding/{requestId}/${path}`,
    summary: `${summaryText}. Audited`,
    tag,
    access: { kind: 'permission', permission },
    status: 200,
    params: id,
    response: detail,
    errors: [notFound, transition, ...errors],
  });

export const offboardingRoutes = {
  findLeavers: defineRoute({
    id: 'findLeavers',
    method: 'GET',
    path: '/v1/offboarding/people',
    summary:
      'Find a person in a connection’s last sync by name or email, to offboard. Needs no other permission',
    tag,
    access: { kind: 'permission', permission: 'offboarding.request' },
    status: 200,
    query: z.strictObject({
      // The organization's most recently synced live connection when not given.
      connectionId: z.uuid().optional(),
      q: z.string().trim().min(2).max(100),
    }),
    response: z.strictObject({
      data: z.array(
        leaver.extend({ connectionId: z.uuid(), accountEnabled: z.boolean().nullable() }),
      ),
    }),
    errors: [
      { status: 404, description: 'No such connection in this organization' },
      { status: 409, description: 'CONNECTION_NOT_READY: no synced tenant' },
    ],
  }),

  listOffboarding: defineRoute({
    id: 'listOffboarding',
    method: 'GET',
    path: '/v1/offboarding',
    summary: 'Leavers’ offboarding, newest first. Partner staff see only their partner’s',
    tag,
    access: { kind: 'permission', permission: 'offboarding.request' },
    status: 200,
    response: z.strictObject({ data: z.array(summary) }),
  }),

  getOffboarding: defineRoute({
    id: 'getOffboarding',
    method: 'GET',
    path: '/v1/offboarding/{requestId}',
    summary: 'One offboarding: each step, its evidence, and the leaver’s licenses',
    tag,
    access: { kind: 'permission', permission: 'offboarding.request' },
    status: 200,
    params: id,
    response: detail,
    errors: [notFound],
  }),

  requestOffboarding: defineRoute({
    id: 'requestOffboarding',
    method: 'POST',
    path: '/v1/offboarding',
    summary:
      'Ask for a leaver’s offboarding. Nothing changes until someone else approves it. Audited',
    tag,
    access: { kind: 'permission', permission: 'offboarding.request' },
    status: 201,
    body: z.strictObject({
      connectionId: z.uuid(),
      userObjectId: z.uuid(),
      lastDay: z.iso.date(),
      managerObjectId: z.uuid().nullable(),
      reason: note,
    }),
    bodyRequired: true,
    response: detail,
    errors: [
      {
        status: 400,
        description:
          'INVALID_CHANGE: the leaver or manager isn’t in the last sync, or the date is wrong',
      },
      { status: 404, description: 'No such connection in this organization' },
      { status: 409, description: 'ALREADY_OFFBOARDING or CONNECTION_NOT_READY' },
    ],
  }),

  approveOffboarding: action(
    'approveOffboarding',
    'approve',
    'Approve it. Never by the person who asked (D49)',
    'offboarding.approve',
    [{ status: 403, description: 'OWN_REQUEST' }],
  ),

  rejectOffboarding: defineRoute({
    id: 'rejectOffboarding',
    method: 'POST',
    path: '/v1/offboarding/{requestId}/reject',
    summary: 'Reject it, with a note. Audited',
    tag,
    access: { kind: 'permission', permission: 'offboarding.approve' },
    status: 200,
    params: id,
    body: z.strictObject({ note }),
    bodyRequired: true,
    response: detail,
    errors: [notFound, transition, { status: 403, description: 'OWN_REQUEST' }],
  }),

  cancelOffboarding: action(
    'cancelOffboarding',
    'cancel',
    'Withdraw it before access is cut off. The requester, or anyone who can approve',
    'offboarding.request',
    [{ status: 403, description: 'NOT_YOURS' }],
  ),

  cutOffAccess: action(
    'cutOffAccess',
    'cut-off',
    'On or after the last day: block sign-in and end sessions in Microsoft, in the worker, each checked. What Unyzo may not do becomes a checklist item',
    'license.action.execute',
    [{ status: 409, description: 'TOO_EARLY: before the last day' }],
  ),

  confirmOffboardingStep: defineRoute({
    id: 'confirmOffboardingStep',
    method: 'PUT',
    path: '/v1/offboarding/{requestId}/checklist',
    summary:
      'Confirm a checklist step done or not needed, with a note (D48). Holds and retention are never “not needed”. Audited',
    tag,
    access: { kind: 'permission', permission: 'license.action.execute' },
    status: 200,
    params: id,
    body: z.strictObject({
      step: z.enum(OFFBOARDING_STEPS),
      outcome: z.enum(['DONE', 'NOT_NEEDED']),
      note,
    }),
    bodyRequired: true,
    response: detail,
    errors: [
      notFound,
      transition,
      {
        status: 400,
        description: 'INVALID_CHANGE: not a step a person confirms, or holds marked not needed',
      },
    ],
  }),

  requestLeaverLicenses: action(
    'requestLeaverLicenses',
    'licenses',
    'Once the checklist is done: ask for a license change removing the leaver’s direct licenses, then complete (D50)',
    'license.action.propose',
    [{ status: 409, description: 'CHECKLIST_OPEN or USER_IN_OPEN_REQUEST' }],
  ),
};
