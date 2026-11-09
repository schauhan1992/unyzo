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
  type UserInventory,
  type UserLicense,
} from '@/lib/api';

const PAGE_SIZE = 50;

interface Filters {
  sku?: string | undefined;
  q?: string | undefined;
  account?: 'enabled' | 'disabled' | undefined;
  licensed?: 'yes' | 'no' | undefined;
  source?: 'DIRECT' | 'GROUP' | undefined;
}

function single(value: string | string[] | undefined): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function oneOf<T extends string>(value: string | undefined, allowed: readonly T[]): T | undefined {
  return allowed.find((option) => option === value);
}

/** Reads the filters from the address, dropping anything the API would refuse. */
function readFilters(params: Record<string, string | string[] | undefined>): Filters {
  const q = single(params.q);
  return {
    sku: single(params.sku),
    q: q && q.length >= 2 ? q.slice(0, 100) : undefined,
    account: oneOf(single(params.account), ['enabled', 'disabled'] as const),
    licensed: oneOf(single(params.licensed), ['yes', 'no'] as const),
    source: oneOf(single(params.source), ['DIRECT', 'GROUP'] as const),
  };
}

function usersHref(filters: Filters, cursor?: string): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) if (value) query.set(key, value);
  if (cursor) query.set('cursor', cursor);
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

function FilterForm({ filters }: { filters: Filters }) {
  return (
    <form className="filters" method="get" action="/users" role="search">
      {filters.sku ? <input type="hidden" name="sku" value={filters.sku} /> : null}
      <label>
        Search
        <input
          type="search"
          name="q"
          defaultValue={filters.q ?? ''}
          placeholder="Name or email"
          minLength={2}
          maxLength={100}
        />
      </label>
      <label>
        Account
        <select name="account" defaultValue={filters.account ?? ''}>
          <option value="">Any</option>
          <option value="enabled">Enabled</option>
          <option value="disabled">Disabled</option>
        </select>
      </label>
      <label>
        Licensed
        <select name="licensed" defaultValue={filters.licensed ?? ''}>
          <option value="">Any</option>
          <option value="yes">Has a license</option>
          <option value="no">No license</option>
        </select>
      </label>
      <label>
        Assigned
        <select name="source" defaultValue={filters.source ?? ''}>
          <option value="">Any way</option>
          <option value="DIRECT">Directly</option>
          <option value="GROUP">From a group</option>
        </select>
      </label>
      <button type="submit">Apply</button>
      <Link href={filters.sku ? usersHref({ sku: filters.sku }) : '/users'}>Clear</Link>
    </form>
  );
}

export default async function UsersPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const filters = readFilters(params);
  const cursor = single(params.cursor);
  const filtered = Boolean(filters.q || filters.account || filters.licensed || filters.source);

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
    connections.kind === 'ok' ? primaryConnection(connections.data.data) : undefined;

  const query = new URLSearchParams({ limit: String(PAGE_SIZE) });
  if (filters.sku) query.set('skuId', filters.sku);
  if (filters.q) query.set('q', filters.q);
  if (filters.account) query.set('account', filters.account);
  if (filters.licensed) query.set('licensed', filters.licensed);
  if (filters.source) query.set('source', filters.source);
  if (cursor) query.set('cursor', cursor);
  const [inventory, licenses] = connection
    ? await Promise.all([
        apiRequest<UserInventory>(`/v1/connections/${connection.id}/users?${query.toString()}`, {
          organizationId,
        }),
        filters.sku
          ? apiRequest<LicenseInventory>(`/v1/connections/${connection.id}/licenses`, {
              organizationId,
            })
          : Promise.resolve(null),
      ])
    : [null, null];
  if (inventory?.kind === 'unauthenticated') redirect('/sign-in');
  const skuName =
    filters.sku && licenses?.kind === 'ok'
      ? (licenses.data.data.find((l) => l.skuId === filters.sku?.toLowerCase())?.skuPartNumber ??
        filters.sku)
      : filters.sku;
  const inactive = connection?.status === 'DISCONNECTED' || connection?.status === 'REVOKED';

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
              <Link href={usersHref(filters)}>Start again from the first page</Link>.
            </Notice>
          ) : (
            <FailureNotice result={inventory} />
          )
        ) : null
      ) : (
        <>
          <InventoryState connection={connection} syncedAt={inventory.data.syncedAt} noun="users" />

          {inactive && !inventory.data.syncedAt ? null : !inventory.data.syncedAt ? (
            <Notice title="The first sync hasn’t finished yet">
              {inventory.data.lastSyncError
                ? 'Users will appear here once a sync completes.'
                : 'Refresh the page shortly.'}
            </Notice>
          ) : (
            <>
              {filters.sku ? (
                <p>
                  Showing users who hold <span className="mono">{skuName}</span>.{' '}
                  <Link href="/users">Show everyone</Link>
                </p>
              ) : null}
              <FilterForm filters={filters} />

              {inventory.data.data.length === 0 ? (
                <Notice title="No users found">
                  {filtered || filters.sku
                    ? 'Nobody in the last complete sync matches. Try clearing a filter.'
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
                {cursor ? <Link href={usersHref(filters)}>First page</Link> : null}
                {inventory.data.nextCursor ? (
                  <Link href={usersHref(filters, inventory.data.nextCursor)}>Next page</Link>
                ) : null}
              </nav>
            </>
          )}
        </>
      )}
    </AppShell>
  );
}
