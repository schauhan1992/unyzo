import { portfolioDownload } from '@/lib/portfolio-download';

/** The portfolio's customers CSV (ADR-025), streamed from the API. */
export function GET(request: Request): Promise<Response> {
  return portfolioDownload(request, 'customers');
}
