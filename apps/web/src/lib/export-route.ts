import 'server-only';
import type { NextRequest } from 'next/server';
import { apiDownload, apiRequest, loadSession, primaryConnection, type Connection } from './api';
import { apiFilterQuery, readFilters, usersHref } from './user-filters';

/**
 * Serves a CSV download for the organization's tenant (ADR-013). The file streams straight through
 * from the API. Any failure returns to the screen it came from, with a reason it can show.
 */
export async function exportDownload(
  request: NextRequest,
  kind: 'licenses' | 'users',
): Promise<Response> {
  const params = Object.fromEntries(request.nextUrl.searchParams);
  const filters = kind === 'users' ? readFilters(params) : {};
  const back = (reason: string) => {
    const url = new URL(
      kind === 'users' ? usersHref(filters) : '/licenses',
      request.nextUrl.origin,
    );
    url.searchParams.set('export', reason);
    return Response.redirect(url, 303);
  };

  const session = await loadSession();
  if (session.kind === 'unauthenticated') {
    return Response.redirect(new URL('/sign-in', request.nextUrl.origin), 303);
  }
  const organizationId = session.kind === 'ok' ? session.data.organizationId : null;
  if (!organizationId) return back('failed');

  const connections = await apiRequest<{ data: Connection[] }>('/v1/connections', {
    organizationId,
  });
  const connection =
    connections.kind === 'ok' ? primaryConnection(connections.data.data) : undefined;
  if (!connection) return back('failed');

  const query = kind === 'users' ? apiFilterQuery(filters).toString() : '';
  const result = await apiDownload(
    `/v1/connections/${connection.id}/exports/${kind}${query ? `?${query}` : ''}`,
    organizationId,
  );
  if (result.kind === 'ok') return result.response;
  return back(result.code === 'NO_DATA' ? 'no-data' : 'failed');
}
