import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import type { NextRequest } from 'next/server';
import {
  apiBaseUrl,
  AUTH_FLOW_COOKIE,
  baseCookie,
  ORGANIZATION_COOKIE,
  SESSION_COOKIE,
  SIGN_IN_REFERENCE_COOKIE,
} from '@/lib/api';

interface CallbackFailure {
  error?: { code?: string; details?: { tenantId?: string; objectId?: string } };
}

/** Microsoft redirects the browser here. The API does all validation and creates the session. */
export async function GET(request: NextRequest): Promise<never> {
  const store = await cookies();
  const flowSecret = store.get(AUTH_FLOW_COOKIE)?.value;
  // A flow can only be attempted once, whatever the outcome.
  store.delete(AUTH_FLOW_COOKIE);

  const params = request.nextUrl.searchParams;
  const code = params.get('code');
  const state = params.get('state');
  if (params.get('error')) redirect('/sign-in?error=cancelled');
  if (!code || !state || !flowSecret) redirect('/sign-in?error=expired');

  let response: Response;
  try {
    response = await fetch(`${apiBaseUrl()}/v1/auth/entra/callback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, state, flowSecret }),
      cache: 'no-store',
    });
  } catch {
    redirect('/sign-in?error=unavailable');
  }

  if (response.ok) {
    const session = (await response.json()) as { sessionToken: string; expiresAt: string };
    store.set(SESSION_COOKIE, session.sessionToken, {
      ...baseCookie,
      expires: new Date(session.expiresAt),
    });
    store.delete(ORGANIZATION_COOKIE);
    store.delete(SIGN_IN_REFERENCE_COOKIE);
    redirect('/');
  }

  const failure = (await response.json().catch(() => ({}))) as CallbackFailure;
  const failureCode = failure.error?.code;
  if (failureCode === 'MFA_REQUIRED') redirect('/sign-in?error=mfa');
  if (failureCode === 'AUTH_UPSTREAM_FAILED') redirect('/sign-in?error=unavailable');
  if (failureCode === 'IDENTITY_NOT_PROVISIONED') {
    const { tenantId, objectId } = failure.error?.details ?? {};
    // Kept out of the URL. The page shows these so that the user can ask for access.
    store.set(SIGN_IN_REFERENCE_COOKIE, `${tenantId}|${objectId}`, {
      ...baseCookie,
      maxAge: 300,
    });
    redirect('/sign-in?error=no-access');
  }
  redirect('/sign-in?error=failed');
}
