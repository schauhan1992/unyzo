import Link from 'next/link';
import { Notice } from '@/components/states';
import type { Connection } from '@/lib/api';
import { SYNC_ERRORS } from '@/lib/sync-errors';

const STALE_AFTER_MS = 48 * 60 * 60_000;

export function formatDate(value: string): string {
  return new Date(value).toLocaleString('en-GB', { timeZone: 'UTC' }) + ' UTC';
}

function formatDay(value: string): string {
  return new Date(value).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

/**
 * The states every inventory screen must show (PRD section 9): how fresh the data is, a disconnected
 * or revoked tenant, a stale or failed sync. `syncedAt` is the snapshot's time, or null when there is
 * no data: before the first sync, or after an inactive connection's data was deleted.
 */
export function InventoryState({
  connection,
  syncedAt,
  noun,
}: {
  connection: Connection;
  syncedAt: string | null;
  /** What the screen shows, such as "licenses" or "users". */
  noun: string;
}) {
  const inactive = connection.status === 'DISCONNECTED' || connection.status === 'REVOKED';
  const stale =
    !inactive && syncedAt !== null && Date.now() - new Date(syncedAt).getTime() > STALE_AFTER_MS;

  return (
    <>
      {syncedAt ? (
        <p className="freshness">
          As of <strong>{formatDate(syncedAt)}</strong>, from the last complete sync.
        </p>
      ) : null}

      {inactive ? (
        <Notice
          title={
            connection.status === 'REVOKED'
              ? 'Unyzo’s access was removed in Microsoft 365'
              : 'This tenant is disconnected'
          }
          tone="warning"
        >
          {connection.status === 'REVOKED'
            ? 'An administrator removed Unyzo’s access, so it can no longer sync. '
            : 'Unyzo has stopped syncing it. '}
          {syncedAt && connection.dataDeletedAfter
            ? `These ${noun} are from the last sync before that, and will be deleted on ${formatDay(connection.dataDeletedAfter)}. `
            : `Its ${noun} have been deleted. `}
          <Link href="/connections">Reconnect</Link> to sync again.
        </Notice>
      ) : connection.lastSyncError ? (
        <Notice title="The latest sync didn’t complete" tone="warning">
          {SYNC_ERRORS[connection.lastSyncError] ?? 'The last sync failed.'}{' '}
          {syncedAt ? `These ${noun} are from the last sync that did complete.` : null}
        </Notice>
      ) : null}

      {stale ? (
        <Notice title="This data may be out of date" tone="warning">
          The last complete sync was more than two days ago.
        </Notice>
      ) : null}
    </>
  );
}
