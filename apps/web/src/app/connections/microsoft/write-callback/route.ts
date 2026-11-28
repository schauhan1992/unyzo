import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import type { NextRequest } from 'next/server';
import { apiSend, errorCodeOf, WRITE_CONSENT_FLOW_COOKIE } from '@/lib/api';

/**
 * Microsoft returns the admin here after consenting to the actions app (ADR-026). The API checks
 * the permission from a token, without changing anything in the tenant.
 */
export async function GET(request: NextRequest): Promise<never> {
  const store = await cookies();
  const flow = store.get(WRITE_CONSENT_FLOW_COOKIE)?.value;
  // A consent flow can only be attempted once, whatever the outcome.
  store.delete(WRITE_CONSENT_FLOW_COOKIE);

  const params = request.nextUrl.searchParams;
  if (params.get('error')) redirect('/connections?error=write-declined');
  const tenantId = params.get('tenant');
  const state = params.get('state');
  const [organizationId, connectionId, flowSecret] = flow?.split('|') ?? [];
  if (!tenantId || !state || !organizationId || !connectionId || !flowSecret) {
    redirect('/connections?error=expired');
  }

  const result = await apiSend(
    `/v1/connections/${encodeURIComponent(connectionId)}/write-access/callback`,
    { method: 'POST', organizationId, body: { tenantId, state, flowSecret } },
  );
  if (result.status === 401) redirect('/sign-in');
  if (result.status === 200) redirect('/connections?result=write-allowed');
  redirect(`/connections?error=${errorCodeOf(result.body) ?? 'failed'}`);
}
