import type { NextRequest } from 'next/server';
import { exportDownload } from '@/lib/export-route';

/** The Users page's CSV download, with the same filters as the page. */
export function GET(request: NextRequest): Promise<Response> {
  return exportDownload(request, 'users');
}
