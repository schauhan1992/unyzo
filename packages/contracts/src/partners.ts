import { GRANTABLE_PERMISSIONS } from '@unyzo/authorization';
import { z } from 'zod';
import { defineRoute } from './contract.js';

/**
 * Partners and grants (ADR-024, Phase 3 slice 2). Every route needs partner.relationship.manage in
 * the organization named by the header: a customer's owner, or a partner's admin. Nothing here
 * changes Microsoft 365.
 */

const timestamp = z.iso.datetime({ offset: true });
const access = { kind: 'permission', permission: 'partner.relationship.manage' } as const;
const tag = 'Partners';

const grantable = z.enum(GRANTABLE_PERMISSIONS);
const relationshipStatus = z.enum(['PENDING', 'ACTIVE', 'REVOKED']);
const organizationRef = z.strictObject({ id: z.uuid(), name: z.string() });

const invitation = z.strictObject({
  id: z.uuid(),
  createdAt: timestamp,
  expiresAt: timestamp,
  usedAt: timestamp.nullable(),
});

const relationship = z.strictObject({
  id: z.uuid(),
  type: z.enum(['MSP', 'RESELLER', 'DISTRIBUTOR']),
  status: relationshipStatus,
  // CUSTOMER: this organization is the customer. PARTNER: this organization is the partner.
  side: z.enum(['CUSTOMER', 'PARTNER']),
  partner: organizationRef,
  customer: organizationRef,
  createdAt: timestamp,
  updatedAt: timestamp,
});

const grant = z.strictObject({
  id: z.uuid(),
  relationshipId: z.uuid(),
  membershipId: z.uuid(),
  // The partner's staff member, as the customer sees them. Null when no longer visible.
  person: z.strictObject({ displayName: z.string(), email: z.string() }).nullable(),
  permissions: z.array(grantable),
  validUntil: timestamp,
  // Live: not revoked and not expired.
  live: z.boolean(),
  revokedAt: timestamp.nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
});

/** D29: a grant lasts at most a year. The API checks the date against the server's clock. */
const grantBody = z.strictObject({
  permissions: z.array(grantable).min(1).max(GRANTABLE_PERMISSIONS.length),
  validUntil: timestamp,
});

const relationshipErrors = [
  { status: 404, description: 'No such relationship for this organization' },
  { status: 409, description: 'INVALID_TRANSITION: not from its current status' },
] as const;

const step = (id: string, action: string, summary: string) =>
  defineRoute({
    id,
    method: 'POST',
    path: `/v1/relationships/{relationshipId}/${action}`,
    summary: `${summary}. Audited`,
    tag,
    access,
    status: 200,
    params: { relationshipId: z.uuid() },
    response: relationship,
    errors: relationshipErrors,
  });

export const partnerRoutes = {
  createPartnerInvitation: defineRoute({
    id: 'createPartnerInvitation',
    method: 'POST',
    path: '/v1/partner-invitations',
    summary:
      'A customer creates a single-use code to give a partner, valid 7 days. The code is shown only now. Audited',
    tag,
    access,
    status: 201,
    response: invitation.extend({ code: z.string() }),
    errors: [
      { status: 400, description: 'WRONG_ORGANIZATION_TYPE: only a business invites partners' },
    ],
  }),

  listPartnerInvitations: defineRoute({
    id: 'listPartnerInvitations',
    method: 'GET',
    path: '/v1/partner-invitations',
    summary: 'A customer’s invitation codes, newest first. Codes are never shown again',
    tag,
    access,
    status: 200,
    response: z.strictObject({ data: z.array(invitation) }),
  }),

  requestRelationship: defineRoute({
    id: 'requestRelationship',
    method: 'POST',
    path: '/v1/relationships',
    summary:
      'A partner asks to work with a customer, using the customer’s code. Pending until the customer approves. Audited',
    tag,
    access,
    status: 201,
    body: z.strictObject({ code: z.string().trim().min(10).max(64) }),
    bodyRequired: true,
    response: relationship,
    errors: [
      {
        status: 400,
        description: 'WRONG_ORGANIZATION_TYPE: only an MSP, reseller or distributor asks',
      },
      { status: 404, description: 'INVITATION_INVALID: unknown, used or expired code' },
      { status: 409, description: 'RELATIONSHIP_EXISTS: already pending or active' },
    ],
  }),

  listRelationships: defineRoute({
    id: 'listRelationships',
    method: 'GET',
    path: '/v1/relationships',
    summary: 'This organization’s relationships, as a customer and as a partner',
    tag,
    access,
    status: 200,
    response: z.strictObject({ data: z.array(relationship) }),
  }),

  approveRelationship: step(
    'approveRelationship',
    'approve',
    'The customer approves a pending relationship',
  ),
  declineRelationship: step(
    'declineRelationship',
    'decline',
    'The customer declines a pending relationship',
  ),
  endRelationship: step(
    'endRelationship',
    'end',
    'Either side ends a relationship. Every grant on it is revoked at once',
  ),

  listPartnerStaff: defineRoute({
    id: 'listPartnerStaff',
    method: 'GET',
    path: '/v1/relationships/{relationshipId}/staff',
    summary: 'The customer sees an active partner’s staff, to choose whom to grant',
    tag,
    access,
    status: 200,
    params: { relationshipId: z.uuid() },
    response: z.strictObject({
      data: z.array(
        z.strictObject({ membershipId: z.uuid(), displayName: z.string(), email: z.string() }),
      ),
    }),
    errors: [
      { status: 404, description: 'No such active relationship where this is the customer' },
    ],
  }),

  listGrants: defineRoute({
    id: 'listGrants',
    method: 'GET',
    path: '/v1/relationships/{relationshipId}/grants',
    summary: 'The grants on a relationship, seen by either side',
    tag,
    access,
    status: 200,
    params: { relationshipId: z.uuid() },
    response: z.strictObject({ data: z.array(grant) }),
    errors: [{ status: 404, description: 'No such relationship for this organization' }],
  }),

  createGrant: defineRoute({
    id: 'createGrant',
    method: 'POST',
    path: '/v1/relationships/{relationshipId}/grants',
    summary:
      'The customer grants a partner’s staff member read and propose permissions, up to a year. Audited',
    tag,
    access,
    status: 201,
    params: { relationshipId: z.uuid() },
    body: grantBody.extend({ membershipId: z.uuid() }),
    bodyRequired: true,
    response: grant,
    errors: [
      { status: 400, description: 'VALIDATION_FAILED: a date in the past or over a year away' },
      { status: 404, description: 'No such active relationship, or no such partner staff member' },
    ],
  }),

  updateGrant: defineRoute({
    id: 'updateGrant',
    method: 'PUT',
    path: '/v1/grants/{grantId}',
    summary: 'The customer changes or renews a live grant. Audited',
    tag,
    access,
    status: 200,
    params: { grantId: z.uuid() },
    body: grantBody,
    bodyRequired: true,
    response: grant,
    errors: [
      { status: 400, description: 'VALIDATION_FAILED: a date in the past or over a year away' },
      { status: 404, description: 'No such live grant from this customer' },
    ],
  }),

  revokeGrant: defineRoute({
    id: 'revokeGrant',
    method: 'POST',
    path: '/v1/grants/{grantId}/revoke',
    summary: 'The customer revokes a grant. It stops working on the next request. Audited',
    tag,
    access,
    status: 200,
    params: { grantId: z.uuid() },
    response: grant,
    errors: [{ status: 404, description: 'No such grant from this customer' }],
  }),
} as const;
