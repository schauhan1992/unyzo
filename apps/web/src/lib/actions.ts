'use server';

import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { apiRequest, ORGANIZATION_COOKIE, SESSION_COOKIE } from './api';

const baseCookie = {
  httpOnly: true,
  sameSite: 'lax',
  secure: process.env['NODE_ENV'] === 'production',
  path: '/',
} as const;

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

export async function signOut(): Promise<void> {
  const store = await cookies();
  store.delete(SESSION_COOKIE);
  store.delete(ORGANIZATION_COOKIE);
  redirect('/sign-in');
}

/** This cookie only states a preference. The API verifies membership on every request. */
export async function selectOrganization(formData: FormData): Promise<void> {
  const organizationId = formData.get('organizationId');
  if (typeof organizationId === 'string') {
    (await cookies()).set(ORGANIZATION_COOKIE, organizationId, baseCookie);
  }
  redirect('/');
}
