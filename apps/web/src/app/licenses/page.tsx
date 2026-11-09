import Link from 'next/link';
import { redirect } from 'next/navigation';
import { AppShell } from '@/components/app-shell';
import { InventoryState } from '@/components/inventory-state';
import { FailureNotice, Notice } from '@/components/states';
import {
  apiRequest,
  loadSession,
  primaryConnection,
  type Connection,
  type LicenseInventory,
} from '@/lib/api';

const EXPORT_PROBLEMS: Record<string, string> = {
  'no-data': 'There is nothing to download yet: no sync has completed, or the data was deleted.',
  failed: 'The download couldn’t be prepared. Try again shortly.',
};

export default async function LicensesPage({
  searchParams,
}: {
  searchParams: Promise<{ export?: string }>;
}) {
  const exportProblem = EXPORT_PROBLEMS[(await searchParams).export ?? ''];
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
    connections.kind === 'ok' ? primaryConnection(connections.data.data) : undefined;
  const inventory = connection
    ? await apiRequest<LicenseInventory>(`/v1/connections/${connection.id}/licenses`, {
        organizationId,
      })
    : null;
  if (inventory?.kind === 'unauthenticated') redirect('/sign-in');
  const inactive = connection?.status === 'DISCONNECTED' || connection?.status === 'REVOKED';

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
          <InventoryState
            connection={connection}
            syncedAt={inventory.data.syncedAt}
            noun="licenses"
          />
          {exportProblem ? (
            <Notice title="The download didn’t start" tone="warning">
              {exportProblem}
            </Notice>
          ) : null}
          {inventory.data.syncedAt && inventory.data.data.length > 0 ? (
            <p>
              {/* A plain link: a download must not be prefetched. */}
              <a href="/licenses/export" download>
                Download licenses as CSV
              </a>
            </p>
          ) : null}

          {inactive && !inventory.data.syncedAt ? null : !inventory.data.syncedAt ? (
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
