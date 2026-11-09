'use server';

import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import {
  apiRequest,
  AUTH_FLOW_COOKIE,
  baseCookie,
  ORGANIZATION_COOKIE,
  SESSION_COOKIE,
} from './api';

/** Local sign-in with a synthetic user. The API refuses the route unless dev auth is enabled. */
export async function signInAsDevUser(formData: FormData): Promise<void> {
  const subject = formData.get('subject');
  if (typeof subject !== 'string') redirect('/sign-in?error=invalid');

  const result = await apiRequest<{ token: string }>('/v1/dev-auth/token', {
    method: 'POST',
    body: { subject },
  });
  if (result.kind !== 'ok') redirect('/sign-in?error=failed');

  const store = await cookies();
  store.set(SESSION_COOKIE, result.data.token, { ...baseCookie, maxAge: 8 * 60 * 60 });
  store.delete(ORGANIZATION_COOKIE);
  redirect('/');
}

/** Starts Microsoft sign-in. The flow secret stays in a cookie bound to this browser. */
export async function startEntraSignIn(): Promise<void> {
  const result = await apiRequest<{ authorizeUrl: string; flowSecret: string }>(
    '/v1/auth/entra/start',
    { method: 'POST' },
  );
  if (result.kind !== 'ok') redirect('/sign-in?error=unavailable');

  (await cookies()).set(AUTH_FLOW_COOKIE, result.data.flowSecret, {
    ...baseCookie,
    maxAge: 10 * 60,
  });
  redirect(result.data.authorizeUrl);
}

/** Ends the Unyzo session first, so a failure at Microsoft cannot leave it active. */
export async function signOut(): Promise<void> {
  const result = await apiRequest<{ logoutUrl: string | null }>('/v1/auth/sign-out', {
    method: 'POST',
  });
  const store = await cookies();
  store.delete(SESSION_COOKIE);
  store.delete(ORGANIZATION_COOKIE);
  redirect(result.kind === 'ok' && result.data.logoutUrl ? result.data.logoutUrl : '/sign-in');
}

/** This cookie only states a preference. The API verifies membership on every request. */
export async function selectOrganization(formData: FormData): Promise<void> {
  const organizationId = formData.get('organizationId');
  if (typeof organizationId === 'string') {
    (await cookies()).set(ORGANIZATION_COOKIE, organizationId, baseCookie);
  }
  redirect('/');
}
