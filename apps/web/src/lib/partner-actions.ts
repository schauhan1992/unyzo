'use server';

import { redirect } from 'next/navigation';
import { apiSend, errorCodeOf, loadSession } from './api';

/** Partners and grants (ADR-024). The API checks every permission and value again. */

const PAGE = '/partners';
const ID = /^[0-9a-f-]{36}$/i;

async function organizationOrRedirect(): Promise<string> {
  const session = await loadSession();
  if (session.kind === 'unauthenticated') redirect('/sign-in');
  const organizationId = session.kind === 'ok' ? session.data.organizationId : null;
  if (!organizationId) redirect(`${PAGE}?error=failed`);
  return organizationId;
}

function text(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === 'string' ? value.trim() : '';
}

function finish(status: number, body: unknown, ok: number, result: string): never {
  redirect(
    status === ok ? `${PAGE}?result=${result}` : `${PAGE}?error=${errorCodeOf(body) ?? 'failed'}`,
  );
}

export interface InvitationState {
  code?: string;
  expiresAt?: string;
  error?: string;
}

/**
 * Creates an invitation code. Returned to the page instead of a redirect, so it's shown once and
 * never put in an address or a cookie.
 */
export async function createInvitation(
  _previous: InvitationState,
  _form: FormData,
): Promise<InvitationState> {
  const organizationId = await organizationOrRedirect();
  const result = await apiSend('/v1/partner-invitations', { method: 'POST', organizationId });
  const body = result.body as { code?: string; expiresAt?: string } | null;
  if (result.status === 201 && body?.code && body.expiresAt) {
    return { code: body.code, expiresAt: body.expiresAt };
  }
  return { error: errorCodeOf(result.body) ?? 'failed' };
}

export async function requestRelationship(form: FormData): Promise<void> {
  const organizationId = await organizationOrRedirect();
  const result = await apiSend('/v1/relationships', {
    method: 'POST',
    organizationId,
    body: { code: text(form, 'code') },
  });
  finish(result.status, result.body, 201, 'requested');
}

const STEPS = new Set(['approve', 'decline', 'end']);

export async function decideRelationship(form: FormData): Promise<void> {
  const organizationId = await organizationOrRedirect();
  const id = text(form, 'relationshipId');
  const action = text(form, 'action');
  if (!ID.test(id) || !STEPS.has(action)) redirect(`${PAGE}?error=failed`);
  const result = await apiSend(`/v1/relationships/${id}/${action}`, {
    method: 'POST',
    organizationId,
  });
  finish(result.status, result.body, 200, action === 'approve' ? 'approved' : action);
}

/** The end of the chosen day, as the API expects a timestamp. */
function endOfDay(day: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? `${day}T23:59:59Z` : '';
}

export async function createGrant(form: FormData): Promise<void> {
  const organizationId = await organizationOrRedirect();
  const id = text(form, 'relationshipId');
  if (!ID.test(id)) redirect(`${PAGE}?error=failed`);
  const result = await apiSend(`/v1/relationships/${id}/grants`, {
    method: 'POST',
    organizationId,
    body: {
      membershipId: text(form, 'membershipId'),
      permissions: form.getAll('permissions').filter((p) => typeof p === 'string'),
      validUntil: endOfDay(text(form, 'validUntil')),
    },
  });
  finish(result.status, result.body, 201, 'granted');
}

export async function renewGrant(form: FormData): Promise<void> {
  const organizationId = await organizationOrRedirect();
  const id = text(form, 'grantId');
  if (!ID.test(id)) redirect(`${PAGE}?error=failed`);
  const result = await apiSend(`/v1/grants/${id}`, {
    method: 'PUT',
    organizationId,
    body: {
      permissions: form.getAll('permissions').filter((p) => typeof p === 'string'),
      validUntil: endOfDay(text(form, 'validUntil')),
    },
  });
  finish(result.status, result.body, 200, 'renewed');
}

export async function revokeGrant(form: FormData): Promise<void> {
  const organizationId = await organizationOrRedirect();
  const id = text(form, 'grantId');
  if (!ID.test(id)) redirect(`${PAGE}?error=failed`);
  const result = await apiSend(`/v1/grants/${id}/revoke`, { method: 'POST', organizationId });
  finish(result.status, result.body, 200, 'revoked');
}
