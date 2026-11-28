import 'server-only';
import { apiDownload, loadSession } from './api';

/**
 * A portfolio CSV (ADR-025), passed straight through from the API. Any failure returns to the
 * Portfolio page with a reason it can show.
 */
export async function portfolioDownload(
  request: Request,
  kind: 'customers' | 'renewals',
): Promise<Response> {
  const origin = new URL(request.url).origin;
  const session = await loadSession();
  if (session.kind === 'unauthenticated') {
    return Response.redirect(new URL('/sign-in', origin), 303);
  }
  const result = await apiDownload(`/v1/portfolio/exports/${kind}`, null);
  return result.kind === 'ok'
    ? result.response
    : Response.redirect(new URL('/portfolio?error=export', origin), 303);
}
