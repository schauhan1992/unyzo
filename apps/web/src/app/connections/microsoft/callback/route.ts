import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import type { NextRequest } from 'next/server';
import { apiSend, CONSENT_FLOW_COOKIE, errorCodeOf } from '@/lib/api';

/** Microsoft returns the admin here after consent. The API does every check (ADR-009). */
export async function GET(request: NextRequest): Promise<never> {
  const store = await cookies();
  const flow = store.get(CONSENT_FLOW_COOKIE)?.value;
  // A consent flow can only be attempted once, whatever the outcome.
  store.delete(CONSENT_FLOW_COOKIE);

  const params = request.nextUrl.searchParams;
  if (params.get('error')) redirect('/connections?error=declined');
  const tenantId = params.get('tenant');
  const state = params.get('state');
  const [organizationId, flowSecret] = flow?.split('|') ?? [];
  if (!tenantId || !state || !organizationId || !flowSecret) {
    redirect('/connections?error=expired');
  }

  const result = await apiSend('/v1/connections/microsoft/callback', {
    method: 'POST',
    organizationId,
    body: { tenantId, state, flowSecret },
  });
  if (result.status === 401) redirect('/sign-in');
  if (result.status === 200) redirect('/connections?result=connected');
  redirect(`/connections?error=${errorCodeOf(result.body) ?? 'failed'}`);
}
