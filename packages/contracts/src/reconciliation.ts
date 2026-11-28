import { z } from 'zod';
import { defineRoute } from './contract.js';

/**
 * Subscription reconciliation (ADR-028, Phase 3 slice 5b, UNY-035): where Microsoft and Unyzo's own
 * records disagree, worked out live (D45), for a person to resolve. Read only: nothing here orders,
 * cancels or changes seats.
 */

const timestamp = z.iso.datetime({ offset: true });
const tag = 'Commercial';

/** D43: what's compared. */
export const RECONCILIATION_CHECKS = [
  'TERM_END_DIFFERS',
  'NO_TERMS',
  'REDUCTION_NOT_MADE',
  'CANCELLATION_NOT_MADE',
  'SEATS_DONT_ADD_UP',
  'NEEDS_ATTENTION',
  'NO_PRICE',
  'FREED_SEATS_STILL_BOUGHT',
] as const;

/** Within this many days of renewal, an unmade decision or an ending trial is listed. */
export const RECONCILIATION_WINDOW_DAYS = 30;

const item = z.strictObject({
  connectionId: z.uuid(),
  // Stable for the same thing compared: the check and the subscription or license.
  key: z.string(),
  check: z.enum(RECONCILIATION_CHECKS),
  subscriptionId: z.uuid().nullable(),
  skuId: z.uuid(),
  skuPartNumber: z.string().nullable(),
  // The figures on each side, as shown to people.
  microsoft: z.string(),
  unyzo: z.string(),
  // The figures' hash: a mark applies only while they're unchanged (D44).
  fingerprint: z.string(),
  mark: z
    .strictObject({
      status: z.enum(['RESOLVED', 'EXPECTED']),
      note: z.string(),
      by: z.strictObject({ id: z.uuid(), displayName: z.string() }).nullable(),
      at: timestamp,
    })
    .nullable(),
});

export const reconciliationRoutes = {
  getReconciliation: defineRoute({
    id: 'getReconciliation',
    method: 'GET',
    path: '/v1/reconciliation',
    summary:
      'Where Microsoft and Unyzo’s terms, decisions and prices disagree, across the organization’s connections, worked out now',
    tag,
    access: { kind: 'permission', permission: 'contract.read' },
    status: 200,
    response: z.strictObject({
      today: z.iso.date(),
      open: z.number().int().min(0),
      data: z.array(item),
    }),
  }),

  markReconciliation: defineRoute({
    id: 'markReconciliation',
    method: 'PUT',
    path: '/v1/reconciliation/marks',
    summary:
      'Mark an item Resolved or Expected, with a note, against the figures shown; or clear the mark. Audited',
    tag,
    access: { kind: 'permission', permission: 'renewal.manage' },
    status: 200,
    body: z.strictObject({
      connectionId: z.uuid(),
      key: z.string().max(80),
      fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
      mark: z.enum(['RESOLVED', 'EXPECTED']).nullable(),
      note: z.string().trim().min(1).max(1000).nullable(),
    }),
    bodyRequired: true,
    response: item,
    errors: [
      { status: 400, description: 'NOTE_REQUIRED: marking needs a note' },
      { status: 404, description: 'No such item now: it may have been fixed already' },
      { status: 409, description: 'VERSION_CONFLICT: the figures changed since they were shown' },
    ],
  }),
};
