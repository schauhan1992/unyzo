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
  const result = await apiSend('/v1/optimization-policy', {
    method: 'PUT',
    organizationId,
    body: {
      inactiveDays: Number.parseInt(text(form, 'inactiveDays'), 10),
      version: version ? Number.parseInt(version, 10) : null,
    },
  });
  redirect(
    result.status === 200
      ? '/optimize?result=policy-saved'
      : `/optimize?error=${errorCodeOf(result.body) ?? 'failed'}`,
  );
}
