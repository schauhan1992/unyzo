import type { NextRequest } from 'next/server';
import { exportDownload } from '@/lib/export-route';

/** The Licenses page's CSV download. */
export function GET(request: NextRequest): Promise<Response> {
  return exportDownload(request, 'licenses');
}
