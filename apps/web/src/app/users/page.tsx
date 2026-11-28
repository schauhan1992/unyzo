import Link from 'next/link';
import { redirect } from 'next/navigation';
import { AppShell } from '@/components/app-shell';
import { ActivityNotice, LastActive } from '@/components/activity';
import { InventoryState } from '@/components/inventory-state';
import { FailureNotice, Notice } from '@/components/states';
import {
  apiRequest,
  loadSession,
  primaryConnection,
  type Connection,
  type CurrentOrganization,
  type License,
  type LicenseInventory,
  type TenantUser,
  type UserInventory,
  type UserLicense,
} from '@/lib/api';
import { requestForUser } from '@/lib/license-change-actions';
import { CHANGE_ERRORS } from '@/lib/license-changes';
import {
  apiFilterQuery,
  readFilters,
  single,
  usersHref,
  type UserFilters as Filters,
} from '@/lib/user-filters';

const PAGE_SIZE = 50;

/**
 * Asks for one change to this user's licenses (D36, ADR-026). It becomes a request that's dry-run
 * against Microsoft and needs someone else's approval: nothing changes Microsoft 365 here.
 */
function ChangeLicense({
  user,
  connectionId,
  licenses,
}: {
  user: TenantUser;
  connectionId: string;
  licenses: License[];
}) {
  // Only a direct copy can be removed from the user (AT-009).
  const direct = user.licenses.filter((l) => l.source === 'DIRECT');
  // A tenant without licenses offers nothing to change.
  if (licenses.length === 0) return null;
  return (
    <details>
      <summary>Change a license</summary>
      <form action={requestForUser} className="filters">
        <input type="hidden" name="connectionId" value={connectionId} />
        <input type="hidden" name="userObjectId" value={user.objectId} />
        <label>
          Change
          <select name="change" defaultValue={direct.length > 0 ? 'SWAP' : 'ASSIGN'}>
            {direct.length > 0 ? <option value="REMOVE">Remove</option> : null}
            <option value="ASSIGN">Assign</option>
            {direct.length > 0 ? <option value="SWAP">Swap</option> : null}
          </select>
        </label>
        {direct.length > 0 ? (
          <label>
            License to remove
            <select name="removeSkuId">
              {direct.map((l) => (
                <option key={l.skuId} value={l.skuId}>
                  {l.skuPartNumber ?? l.skuId}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <label>
          License to assign
          <select name="addSkuId">
            {licenses.map((l) => (
              <option key={l.skuId} value={l.skuId}>
                {l.skuPartNumber} ({l.available} free)
              </option>
            ))}
          </select>
        </label>
        <label>
          Reason
          <input type="text" name="reason" maxLength={1000} placeholder="Changed by hand" />
        </label>
        <button type="submit">Request change</button>
      </form>
    </details>
  );
}

const EXPORT_PROBLEMS: Record<string, string> = {
  'no-data': 'There is nothing to download yet: no sync has completed, or the data was deleted.',
  failed: 'The download couldn’t be prepared. Try again shortly.',
};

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

  const query = apiFilterQuery(filters);
  query.set('limit', String(PAGE_SIZE));
  if (cursor) query.set('cursor', cursor);
  const exportProblem = EXPORT_PROBLEMS[single(params.export) ?? ''];
  const organization = await apiRequest<CurrentOrganization>('/v1/organizations/current', {
    organizationId,
  });
  const canPropose =
    organization.kind === 'ok' && organization.data.permissions.includes('license.action.propose');
  const changeError = CHANGE_ERRORS[single(params.error) ?? ''];
  const [inventory, licenses] = connection
    ? await Promise.all([
        apiRequest<UserInventory>(`/v1/connections/${connection.id}/users?${query.toString()}`, {
          organizationId,
        }),
        filters.sku || canPropose
          ? apiRequest<LicenseInventory>(`/v1/connections/${connection.id}/licenses`, {
              organizationId,
            })
          : Promise.resolve(null),
      ])
    : [null, null];
  const changeable =
    canPropose &&
    licenses?.kind === 'ok' &&
    (connection?.status === 'ACTIVE' || connection?.status === 'DEGRADED')
      ? licenses.data.data
      : null;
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
      {changeError ? (
        <Notice title="The change wasn’t requested" tone="warning">
          {changeError}
        </Notice>
      ) : null}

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
              <ActivityNotice activity={inventory.data.activity} />
              <FilterForm filters={filters} />
              {exportProblem ? (
                <Notice title="The download didn’t start" tone="warning">
                  {exportProblem}
                </Notice>
              ) : null}
              <p>
                {/* A plain link: a download must not be prefetched. */}
                <a href={usersHref(filters, undefined, '/users/export')} download>
                  Download {filtered || filters.sku ? 'these users' : 'all users'} as CSV
                </a>{' '}
                <span className="muted">· one row per license held</span>
              </p>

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
                          <th scope="col">Last active</th>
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
                              <LastActive user={user} activity={inventory.data.activity} />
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
                              {changeable && connection ? (
                                <ChangeLicense
                                  user={user}
                                  connectionId={connection.id}
                                  licenses={changeable}
                                />
                              ) : null}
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
