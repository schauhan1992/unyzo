'use server';

import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { apiSend, baseCookie, errorCodeOf, loadSession, WRITE_CONSENT_FLOW_COOKIE } from './api';

/**
 * License change requests and write access (ADR-026). Every action here records a request or a
 * decision in Unyzo: nothing changes Microsoft 365 until slice 5 runs an approved request.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function organizationOrRedirect(back: string): Promise<string> {
  const session = await loadSession();
  if (session.kind === 'unauthenticated') redirect('/sign-in');
  const organizationId = session.kind === 'ok' ? session.data.organizationId : null;
  if (!organizationId) redirect(`${back}?error=failed`);
  return organizationId;
}

function text(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === 'string' ? value.trim() : '';
}

function id(form: FormData, name: string): string | null {
  const value = text(form, name);
  return UUID.test(value) ? value : null;
}

/** Starts admin consent for the separate actions app, for one connection (D22). */
export async function startWriteAccess(form: FormData): Promise<void> {
  const organizationId = await organizationOrRedirect('/connections');
  const connectionId = id(form, 'connectionId');
  if (!connectionId) redirect('/connections?error=failed');
  const result = await apiSend(`/v1/connections/${connectionId}/write-access/consent-session`, {
    method: 'POST',
    organizationId,
  });
  const started = result.body as { consentUrl?: string; flowSecret?: string } | null;
  if (result.status !== 200 || !started?.consentUrl || !started.flowSecret) {
    redirect(`/connections?error=${errorCodeOf(result.body) ?? 'failed'}`);
  }
  (await cookies()).set(
    WRITE_CONSENT_FLOW_COOKIE,
    `${organizationId}|${connectionId}|${started.flowSecret}`,
    { ...baseCookie, maxAge: 10 * 60 },
  );
  redirect(started.consentUrl);
}

/** Opens the request that was created, or returns with the reason it wasn't. */
async function created(organizationId: string, body: object, back: string): Promise<never> {
  const result = await apiSend('/v1/license-changes', { method: 'POST', organizationId, body });
  const saved = result.body as { id?: string } | null;
  if (result.status === 201 && saved?.id) redirect(`/changes/${saved.id}?result=created`);
  redirect(`${back}${back.includes('?') ? '&' : '?'}error=${errorCodeOf(result.body) ?? 'failed'}`);
}

/** D36: the approved recommendations ticked on Optimize become one request. */
export async function requestFromRecommendations(form: FormData): Promise<void> {
  const organizationId = await organizationOrRedirect('/optimize');
  const back = text(form, 'back').startsWith('/optimize') ? text(form, 'back') : '/optimize';
  const recommendationIds = form
    .getAll('recommendationId')
    .filter((v): v is string => typeof v === 'string' && UUID.test(v));
  const connectionId = id(form, 'connectionId');
  if (!connectionId || recommendationIds.length === 0) {
    redirect(`${back}${back.includes('?') ? '&' : '?'}error=NOTHING_SELECTED`);
  }
  await created(
    organizationId,
    {
      from: 'RECOMMENDATIONS',
      connectionId,
      reason: text(form, 'reason') || 'From the assessment’s approved recommendations',
      recommendationIds,
    },
    back,
  );
}

/** D36: one user's change, by hand, from the Users page. */
export async function requestForUser(form: FormData): Promise<void> {
  const organizationId = await organizationOrRedirect('/users');
  const connectionId = id(form, 'connectionId');
  const userObjectId = id(form, 'userObjectId');
  const change = text(form, 'change');
  const removeSkuId = id(form, 'removeSkuId');
  const addSkuId = id(form, 'addSkuId');
  if (!connectionId || !userObjectId || !['REMOVE', 'ASSIGN', 'SWAP'].includes(change)) {
    redirect('/users?error=INVALID_CHANGE');
  }
  await created(
    organizationId,
    {
      from: 'MANUAL',
      connectionId,
      reason: text(form, 'reason') || 'Changed by hand',
      lines: [
        {
          userObjectId,
          change,
          removeSkuIds: change !== 'ASSIGN' && removeSkuId ? [removeSkuId] : [],
          addSkuId: change !== 'REMOVE' ? addSkuId : null,
        },
      ],
    },
    '/users',
  );
}

const STEPS = new Set(['dry-run', 'approve', 'reject', 'cancel', 'run', 'retry', 'close']);

/** One step on a request: check again, approve, reject with a note, cancel, run, retry or close. */
export async function changeStep(form: FormData): Promise<void> {
  const requestId = id(form, 'requestId');
  const step = text(form, 'step');
  const organizationId = await organizationOrRedirect('/changes');
  if (!requestId || !STEPS.has(step)) redirect('/changes?error=failed');
  const result = await apiSend(`/v1/license-changes/${requestId}/${step}`, {
    method: 'POST',
    organizationId,
    ...(step === 'reject' ? { body: { note: text(form, 'note') } } : {}),
  });
  redirect(
    result.status === 200
      ? `/changes/${requestId}?result=${step}`
      : `/changes/${requestId}?error=${errorCodeOf(result.body) ?? 'failed'}`,
  );
}
