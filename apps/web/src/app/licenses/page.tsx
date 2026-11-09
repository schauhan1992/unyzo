import Link from 'next/link';
import { redirect } from 'next/navigation';
import { AppShell } from '@/components/app-shell';
import { FailureNotice, Notice } from '@/components/states';
import { SYNC_ERRORS } from '@/lib/sync-errors';
import { apiRequest, loadSession, type Connection, type LicenseInventory } from '@/lib/api';

const STALE_AFTER_MS = 48 * 60 * 60_000;

function formatDate(value: string): string {
  return new Date(value).toLocaleString('en-GB', { timeZone: 'UTC' }) + ' UTC';
}

export default async function LicensesPage() {
  const session = await loadSession();
  if (session.kind === 'unauthenticated') redirect('/sign-in');
  if (session.kind !== 'ok') {
    return (
      <main>
        <FailureNotice result={session} />
      </main>
    );
  }
  const { me, organizationId } = session.data;
  if (!organizationId) redirect('/');

  const connections = await apiRequest<{ data: Connection[] }>('/v1/connections', {
    organizationId,
  });
  if (connections.kind === 'unauthenticated') redirect('/sign-in');
  // One Microsoft 365 tenant per organization is the normal case. Show the live one first.
  const connection =
    connections.kind === 'ok'
      ? (connections.data.data.find((c) => c.status === 'ACTIVE' || c.status === 'DEGRADED') ??
        connections.data.data[0])
      : undefined;
  const inventory = connection
    ? await apiRequest<LicenseInventory>(`/v1/connections/${connection.id}/licenses`, {
        organizationId,
      })
    : null;
  if (inventory?.kind === 'unauthenticated') redirect('/sign-in');

  const stale =
    inventory?.kind === 'ok' &&
    inventory.data.syncedAt !== null &&
    Date.now() - new Date(inventory.data.syncedAt).getTime() > STALE_AFTER_MS;

  return (
    <AppShell me={me} organizationId={organizationId}>
      <h1>Licenses</h1>
      <p className="subtitle">What your Microsoft 365 tenant has bought, assigned and left free.</p>

      {connections.kind !== 'ok' ? (
        <FailureNotice result={connections} />
      ) : !connection ? (
        <Notice title="No Microsoft 365 tenant connected">
          Connect your tenant on the <Link href="/connections">Connections</Link> page to see your
          licenses.
        </Notice>
      ) : !inventory || inventory.kind !== 'ok' ? (
        inventory ? (
          <FailureNotice result={inventory} />
        ) : null
      ) : (
        <>
          {inventory.data.syncedAt ? (
            <p className="freshness">
              As of <strong>{formatDate(inventory.data.syncedAt)}</strong>, from the last complete
              sync.
            </p>
          ) : null}
          {inventory.data.lastSyncError ? (
            <Notice title="The latest sync didn’t complete" tone="warning">
              {SYNC_ERRORS[inventory.data.lastSyncError] ?? 'The last sync failed.'}{' '}
              {inventory.data.syncedAt
                ? 'The figures below are from the last sync that did complete.'
                : null}
            </Notice>
          ) : null}
          {stale ? (
            <Notice title="This data may be out of date" tone="warning">
              The last complete sync was more than two days ago.
            </Notice>
          ) : null}

          {!inventory.data.syncedAt ? (
            <Notice title="The first sync hasn’t finished yet">
              {inventory.data.lastSyncError
                ? 'It will appear here once a sync completes.'
                : 'This usually takes under a minute. Refresh the page shortly.'}
            </Notice>
          ) : inventory.data.data.length === 0 ? (
            <Notice title="No licenses found">
              Microsoft reported no license subscriptions for this tenant.
            </Notice>
          ) : (
            <section className="panel">
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Product</th>
                      <th scope="col" className="numeric">
                        Purchased
                      </th>
                      <th scope="col" className="numeric">
                        Assigned
                      </th>
                      <th scope="col" className="numeric">
                        Available
                      </th>
                      <th scope="col">Status</th>
                      <th scope="col">
                        <span className="visually-hidden">Users</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {inventory.data.data.map((license) => (
                      <tr key={license.skuId}>
                        <td>
                          <span className="mono">{license.skuPartNumber}</span>
                          {license.appliesTo !== 'User' ? (
                            <span className="muted"> · for {license.appliesTo.toLowerCase()}</span>
                          ) : null}
                        </td>
                        <td className="numeric">
                          {license.enabled}
                          {license.warning + license.suspended + license.lockedOut > 0 ? (
                            <span className="muted">
                              {' '}
                              (+{license.warning + license.suspended + license.lockedOut} expiring
                              or suspended)
                            </span>
                          ) : null}
                        </td>
                        <td className="numeric">{license.assigned}</td>
                        <td className="numeric">
                          {license.available < 0 ? (
                            <strong>Over-assigned by {-license.available}</strong>
                          ) : (
                            license.available
                          )}
                        </td>
                        <td>{license.capabilityStatus}</td>
                        <td>
                          <Link href={`/users?sku=${license.skuId}`}>
                            Who has it
                            <span className="visually-hidden"> ({license.skuPartNumber})</span>
                          </Link>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}
        </>
      )}
    </AppShell>
  );
}
