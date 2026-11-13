import type { NextRequest } from 'next/server';
import { apiDownload, loadSession } from '@/lib/api';

/**
 * An assessment's recommendations as CSV (ADR-021), streamed straight through from the API. Any
 * failure returns to the assessment, with a reason it can show.
 */
export async function GET(
  request: NextRequest,
  ctx: RouteContext<'/optimize/[runId]/export'>,
): Promise<Response> {
  const { runId } = await ctx.params;
  const origin = request.nextUrl.origin;
  if (!/^[0-9a-f-]{36}$/i.test(runId)) {
    return Response.redirect(new URL('/optimize?error=failed', origin), 303);
  }
  const back = () => Response.redirect(new URL(`/optimize?run=${runId}&error=export`, origin), 303);

  const session = await loadSession();
  if (session.kind === 'unauthenticated') {
    return Response.redirect(new URL('/sign-in', origin), 303);
  }
  const organizationId = session.kind === 'ok' ? session.data.organizationId : null;
  if (!organizationId) return back();

  const result = await apiDownload(
    `/v1/optimization-runs/${runId}/exports/recommendations`,
    organizationId,
  );
  return result.kind === 'ok' ? result.response : back();
}
