'use server';

import { redirect } from 'next/navigation';
import { apiSend, errorCodeOf, loadSession } from './api';

/**
 * Offboarding (ADR-029). Only "cut off access" changes Microsoft 365, and only by blocking sign-in
 * and ending sessions, in the background after someone else approved it.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function organizationOrRedirect(): Promise<string> {
  const session = await loadSession();
  if (session.kind === 'unauthenticated') redirect('/sign-in');
  const organizationId = session.kind === 'ok' ? session.data.organizationId : null;
  if (!organizationId) redirect('/leavers?error=failed');
  return organizationId;
}

function text(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === 'string' ? value.trim() : '';
}

export async function requestOffboarding(form: FormData): Promise<void> {
  const organizationId = await organizationOrRedirect();
  const manager = text(form, 'managerObjectId');
  const result = await apiSend('/v1/offboarding', {
    method: 'POST',
    organizationId,
    body: {
      connectionId: text(form, 'connectionId'),
      userObjectId: text(form, 'userObjectId'),
      lastDay: text(form, 'lastDay'),
      managerObjectId: UUID.test(manager) ? manager : null,
      reason: text(form, 'reason'),
    },
  });
  const saved = result.body as { id?: string } | null;
  redirect(
    result.status === 201 && saved?.id
      ? `/leavers/${saved.id}?result=requested`
      : `/leavers/new?error=${errorCodeOf(result.body) ?? 'failed'}`,
  );
}

const STEPS = new Set(['approve', 'reject', 'cancel', 'cut-off', 'licenses']);

/** One step: approve, reject with a note, cancel, cut off access, or ask for the license change. */
export async function offboardingStep(form: FormData): Promise<void> {
  const organizationId = await organizationOrRedirect();
  const requestId = text(form, 'requestId');
  const step = text(form, 'step');
  if (!UUID.test(requestId) || !STEPS.has(step)) redirect('/leavers?error=failed');
  const result = await apiSend(`/v1/offboarding/${requestId}/${step}`, {
    method: 'POST',
    organizationId,
    ...(step === 'reject' ? { body: { note: text(form, 'note') } } : {}),
  });
  redirect(
    result.status === 200
      ? `/leavers/${requestId}?result=${step}`
      : `/leavers/${requestId}?error=${errorCodeOf(result.body) ?? 'failed'}`,
  );
}

/** Confirms a checklist step done or not needed, with what was found (D48). */
export async function confirmChecklistStep(form: FormData): Promise<void> {
  const organizationId = await organizationOrRedirect();
  const requestId = text(form, 'requestId');
  if (!UUID.test(requestId)) redirect('/leavers?error=failed');
  const result = await apiSend(`/v1/offboarding/${requestId}/checklist`, {
    method: 'PUT',
    organizationId,
    body: {
      step: text(form, 'stepName'),
      outcome: text(form, 'outcome'),
      note: text(form, 'note'),
    },
  });
  redirect(
    result.status === 200
      ? `/leavers/${requestId}?result=confirmed`
      : `/leavers/${requestId}?error=${errorCodeOf(result.body) ?? 'failed'}`,
  );
}
