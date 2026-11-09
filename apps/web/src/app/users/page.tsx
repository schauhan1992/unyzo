import Link from 'next/link';
import { redirect } from 'next/navigation';
import { AppShell } from '@/components/app-shell';
import { FailureNotice, Notice } from '@/components/states';
import { SYNC_ERRORS } from '@/lib/sync-errors';
import {
  apiRequest,
  loadSession,
  type Connection,
  type LicenseInventory,
  type UserInventory,
  type UserLicense,
} from '@/lib/api';

const PAGE_SIZE = 50;

function formatDate(value: string): string {
  return new Date(value).toLocaleString('en-GB', { timeZone: 'UTC' }) + ' UTC';
}

function single(value: string | string[] | undefined): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function usersHref(params: { sku?: string | undefined; cursor?: string | undefined }): string {
  const query = new URLSearchParams();
  if (params.sku) query.set('sku', params.sku);
  if (params.cursor) query.set('cursor', params.cursor);
  const text = query.toString();
  return text ? `/users?${text}` : '/users';
}

function LicenseItem({ license }: { license: UserLicense }) {
  const name = license.skuPartNumber ?? license.skuId;
  const problem =
    license.errorCode ?? (license.state && license.state !== 'Active' ? license.state : null);
  return (
    <li>
      <span className="mono">{name}</span>
      {license.source === 'GROUP' ? (
        // Inherited licenses can only be changed through the group (AT-009).
        <span className="muted">
          {' '}
          · inherited from group <span className="mono">{license.groupId}</span>
        </span>
      ) : (
        <span className="muted"> · direct</span>
      )}
      {license.disabledPlanCount > 0 ? (
        <span className="muted">
          {' '}
          · {license.disabledPlanCount} {license.disabledPlanCount === 1 ? 'plan' : 'plans'} turned
          off
        </span>
      ) : null}
      {problem ? <strong> · {problem}</strong> : null}
    </li>
  );
}

export default async function UsersPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const sku = single(params.sku);
  const cursor = single(params.cursor);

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
  const connection =
    connections.kind === 'ok'
      ? (connections.data.data.find((c) => c.status === 'ACTIVE' || c.status === 'DEGRADED') ??
        connections.data.data[0])
      : undefined;

  const query = new URLSearchParams({ limit: String(PAGE_SIZE) });
  if (sku) query.set('skuId', sku);
  if (cursor) query.set('cursor', cursor);
  const [inventory, licenses] = connection
    ? await Promise.all([
        apiRequest<UserInventory>(`/v1/connections/${connection.id}/users?${query.toString()}`, {
          organizationId,
        }),
        sku
          ? apiRequest<LicenseInventory>(`/v1/connections/${connection.id}/licenses`, {
              organizationId,
            })
          : Promise.resolve(null),
      ])
    : [null, null];
  if (inventory?.kind === 'unauthenticated') redirect('/sign-in');
  const skuName =
    sku && licenses?.kind === 'ok'
      ? (licenses.data.data.find((l) => l.skuId === sku.toLowerCase())?.skuPartNumber ?? sku)
      : sku;

  return (
    <AppShell me={me} organizationId={organizationId}>
      <h1>Users</h1>
      <p className="subtitle">Everyone in your Microsoft 365 tenant, and the licenses they hold.</p>

      {connections.kind !== 'ok' ? (
        <FailureNotice result={connections} />
      ) : !connection ? (
        <Notice title="No Microsoft 365 tenant connected">
          Connect your tenant on the <Link href="/connections">Connections</Link> page to see its
          users.
        </Notice>
      ) : !inventory || inventory.kind !== 'ok' ? (
        inventory ? (
          inventory.kind === 'error' && cursor ? (
            // Past the first page, the likely cause is a newer sync replacing the list.
            <Notice title="This list has changed" tone="warning">
              A newer sync replaced the list since you opened it.{' '}
              <Link href={usersHref({ sku })}>Start again from the first page</Link>.
            </Notice>
          ) : (
            <FailureNotice result={inventory} />
          )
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
                ? 'The users below are from the last sync that did complete.'
                : null}
            </Notice>
          ) : null}
          {sku ? (
            <p>
              Showing users who hold <span className="mono">{skuName}</span>, directly or from a
              group. <Link href="/users">Show everyone</Link>
            </p>
          ) : null}

          {!inventory.data.syncedAt ? (
            <Notice title="The first sync hasn’t finished yet">
              {inventory.data.lastSyncError
                ? 'Users will appear here once a sync completes.'
                : 'Refresh the page shortly.'}
            </Notice>
          ) : inventory.data.data.length === 0 ? (
            <Notice title="No users found">
              {sku
                ? 'Nobody holds this license in the last complete sync.'
                : 'Microsoft reported no users for this tenant.'}
            </Notice>
          ) : (
            <section className="panel">
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">User</th>
                      <th scope="col">Account</th>
                      <th scope="col">Licenses</th>
                    </tr>
                  </thead>
                  <tbody>
                    {inventory.data.data.map((user) => (
                      <tr key={user.objectId}>
                        <td>
                          {user.displayName ?? user.userPrincipalName}
                          <br />
                          <span className="muted">{user.userPrincipalName}</span>
                        </td>
                        <td>
                          {user.accountEnabled === null
                            ? 'Unknown'
                            : user.accountEnabled
                              ? 'Enabled'
                              : 'Disabled'}
                        </td>
                        <td>
                          {user.licenses.length === 0 ? (
                            <span className="muted">None</span>
                          ) : (
                            <ul className="plain-list">
                              {user.licenses.map((license) => (
                                <LicenseItem
                                  key={`${license.skuId}-${license.groupId ?? 'direct'}`}
                                  license={license}
                                />
                              ))}
                            </ul>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          <nav className="pager" aria-label="Pages">
            {cursor ? <Link href={usersHref({ sku })}>First page</Link> : null}
            {inventory.data.nextCursor ? (
              <Link href={usersHref({ sku, cursor: inventory.data.nextCursor })}>Next page</Link>
            ) : null}
          </nav>
        </>
      )}
    </AppShell>
  );
}
