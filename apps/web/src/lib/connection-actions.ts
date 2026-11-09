'use server';

import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { apiSend, baseCookie, CONSENT_FLOW_COOKIE, errorCodeOf, loadSession } from './api';

/**
 * Starts Microsoft admin consent. The flow secret and the organization stay in a cookie bound to this
 * browser, so the callback can only complete the flow this browser began.
 */
export async function startMicrosoftConnection(): Promise<void> {
  const session = await loadSession();
  if (session.kind === 'unauthenticated') redirect('/sign-in');
  const organizationId = session.kind === 'ok' ? session.data.organizationId : null;
  if (!organizationId) redirect('/connections?error=failed');

  const result = await apiSend('/v1/connections/microsoft/consent-session', {
    method: 'POST',
    organizationId,
  });
  const started = result.body as { consentUrl?: string; flowSecret?: string } | null;
  if (result.status !== 200 || !started?.consentUrl || !started.flowSecret) {
    redirect(`/connections?error=${errorCodeOf(result.body) ?? 'failed'}`);
  }

  (await cookies()).set(CONSENT_FLOW_COOKIE, `${organizationId}|${started.flowSecret}`, {
    ...baseCookie,
    maxAge: 10 * 60,
  });
  redirect(started.consentUrl);
}

/**
 * Disconnects after the confirmation step on the Connections page. Disconnecting twice is harmless.
 */
export async function disconnectConnection(formData: FormData): Promise<void> {
  const connectionId = formData.get('connectionId');
  const session = await loadSession();
  if (session.kind === 'unauthenticated') redirect('/sign-in');
  const organizationId = session.kind === 'ok' ? session.data.organizationId : null;
  if (typeof connectionId !== 'string' || !organizationId) redirect('/connections?error=failed');

  const result = await apiSend(`/v1/connections/${encodeURIComponent(connectionId)}/disconnect`, {
    method: 'POST',
    organizationId,
  });
  redirect(
    result.status === 200
      ? '/connections?result=disconnected'
      : `/connections?error=${errorCodeOf(result.body) ?? 'failed'}`,
  );
}

/** Queues a sync. Asking again while one is pending reuses it, so repeated clicks are harmless. */
export async function requestSync(formData: FormData): Promise<void> {
  const connectionId = formData.get('connectionId');
  const session = await loadSession();
  if (session.kind === 'unauthenticated') redirect('/sign-in');
  const organizationId = session.kind === 'ok' ? session.data.organizationId : null;
  if (typeof connectionId !== 'string' || !organizationId) redirect('/connections?error=failed');

  const result = await apiSend(`/v1/connections/${encodeURIComponent(connectionId)}/sync-runs`, {
    method: 'POST',
    organizationId,
  });
  redirect(
    result.status === 200
      ? '/connections?result=sync-queued'
      : `/connections?error=${errorCodeOf(result.body) ?? 'failed'}`,
  );
}
