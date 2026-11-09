import type { Response } from 'express';
import type { CsvSink } from './csv.js';

class DownloadAbandoned extends Error {}

/**
 * Streams an export into the HTTP response. Writing waits while the client catches up, and stops
 * if the client goes away, so an abandoned download doesn't hold a database transaction open.
 */
export function csvResponse(response: Response): CsvSink {
  return {
    start(fileName, syncedAt) {
      response.status(200);
      response.setHeader('content-type', 'text/csv; charset=utf-8');
      response.setHeader('content-disposition', `attachment; filename="${fileName}"`);
      // Personal data: never cached by the browser or anything between.
      response.setHeader('cache-control', 'no-store');
      response.setHeader('x-unyzo-synced-at', syncedAt.toISOString());
    },
    async write(chunk) {
      if (response.destroyed || response.writableEnded) throw new DownloadAbandoned();
      if (response.write(chunk)) return;
      await new Promise<void>((resolve, reject) => {
        const drained = () => {
          response.off('close', closed);
          resolve();
        };
        const closed = () => {
          response.off('drain', drained);
          reject(new DownloadAbandoned());
        };
        response.once('drain', drained);
        response.once('close', closed);
      });
    },
  };
}

/**
 * Finishes a streamed export. Before anything was sent, an error is an ordinary error response.
 * After, the only honest signal is to cut the connection, so a partial file never looks complete.
 */
export async function streamExport(
  response: Response,
  run: (sink: CsvSink) => Promise<void>,
  onFailure: (error: unknown) => void,
): Promise<void> {
  try {
    await run(csvResponse(response));
    response.end();
  } catch (error) {
    if (!response.headersSent) throw error;
    if (!(error instanceof DownloadAbandoned)) onFailure(error);
    response.destroy();
  }
}
