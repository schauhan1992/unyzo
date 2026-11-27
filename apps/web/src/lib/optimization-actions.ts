'use server';

import { redirect } from 'next/navigation';
import { apiSend, errorCodeOf, loadSession } from './api';

async function organizationOrRedirect(): Promise<string> {
  const session = await loadSession();
  if (session.kind === 'unauthenticated') redirect('/sign-in');
  const organizationId = session.kind === 'ok' ? session.data.organizationId : null;
  if (!organizationId) redirect('/optimize?error=failed');
  return organizationId;
}

function text(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === 'string' ? value.trim() : '';
}

/** Runs an assessment and opens it. Changes nothing in Microsoft 365. */
export async function startAssessment(form: FormData): Promise<void> {
  const organizationId = await organizationOrRedirect();
  const result = await apiSend('/v1/optimization-runs', {
    method: 'POST',
    organizationId,
    body: { connectionId: text(form, 'connectionId') },
  });
  const run = result.body as { id?: string } | null;
  redirect(
    result.status === 201 && run?.id
      ? `/optimize?run=${run.id}`
      : `/optimize?error=${errorCodeOf(result.body) ?? 'failed'}`,
  );
}

export async function savePolicy(form: FormData): Promise<void> {
  const organizationId = await organizationOrRedirect();
  const version = text(form, 'version');
  // Empty: follow the platform default. The API checks the range.
  const mailOnly = text(form, 'mailOnlyDays');
  const result = await apiSend('/v1/optimization-policy', {
    method: 'PUT',
    organizationId,
    body: {
      inactiveDays: Number.parseInt(text(form, 'inactiveDays'), 10),
      mailOnlyDaysOverride: /^\d{1,3}$/.test(mailOnly) ? Number(mailOnly) : null,
      version: version ? Number.parseInt(version, 10) : null,
    },
  });
  redirect(
    result.status === 200
      ? '/optimize?result=policy-saved'
      : `/optimize?error=${errorCodeOf(result.body) ?? 'failed'}`,
  );
}

const REVIEW_ACTIONS = new Set(['review', 'approve', 'reject', 'reopen', 'mark-applied']);

/**
 * One review step on a recommendation, from the version shown. Records a decision in Unyzo only:
 * nothing changes Microsoft 365. Returns to the same page of the same assessment.
 */
export async function reviewRecommendation(form: FormData): Promise<void> {
  const organizationId = await organizationOrRedirect();
  const action = text(form, 'action');
  const id = text(form, 'recommendationId');
  // Back to where the reviewer was: only this page's own parameters, never a free-form URL.
  const back = new URLSearchParams();
  for (const name of ['run', 'rule', 'cursor']) {
    const value = text(form, name);
    if (/^[A-Za-z0-9-]{1,64}$/.test(value)) back.set(name, value);
  }
  if (!REVIEW_ACTIONS.has(action) || !/^[0-9a-f-]{36}$/i.test(id)) {
    back.set('error', 'failed');
    redirect(`/optimize?${back}`);
  }
  const note = text(form, 'note');
  const result = await apiSend(`/v1/recommendations/${id}/${action}`, {
    method: 'POST',
    organizationId,
    body: {
      version: Number.parseInt(text(form, 'version'), 10),
      ...(note ? { note } : {}),
    },
  });
  back.set(
    result.status === 200 ? 'result' : 'error',
    result.status === 200 ? 'reviewed' : (errorCodeOf(result.body) ?? 'failed'),
  );
  redirect(`/optimize?${back}`);
}

/** Signs an assessment off (D16) once every recommendation is decided. Locks its decisions. */
export async function signOffAssessment(form: FormData): Promise<void> {
  const organizationId = await organizationOrRedirect();
  const run = text(form, 'run');
  if (!/^[0-9a-f-]{36}$/i.test(run)) redirect('/optimize?error=failed');
  const result = await apiSend(`/v1/optimization-runs/${run}/sign-off`, {
    method: 'POST',
    organizationId,
  });
  redirect(
    result.status === 200
      ? `/optimize?run=${run}&result=signed-off`
      : `/optimize?run=${run}&error=${errorCodeOf(result.body) ?? 'failed'}`,
  );
}
