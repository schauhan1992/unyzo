import Link from 'next/link';
import { redirect } from 'next/navigation';
import { AppShell } from '@/components/app-shell';
import { FailureNotice, Notice } from '@/components/states';
import {
  disconnectConnection,
  requestSync,
  startMicrosoftConnection,
} from '@/lib/connection-actions';
import { startWriteAccess } from '@/lib/license-change-actions';
import { SYNC_ERRORS } from '@/lib/sync-errors';
import {
  apiRequest,
  loadSession,
  type ActivityStatus,
  type Connection,
  type CurrentOrganization,
} from '@/lib/api';

const ERRORS: Record<string, { title: string; body: string }> = {
  declined: {
    title: 'Microsoft didn’t grant access',
    body: 'The approval was cancelled or declined. Nothing was connected.',
  },
  expired: {
    title: 'That connection attempt expired',
    body: 'Approval must finish within 10 minutes, in the browser where it started. Try again.',
  },
  FEATURE_DISABLED: {
    title: 'Not available for your organization yet',
    body: 'Microsoft 365 connections are in a limited beta. Contact Unyzo to join.',
  },
  MICROSOFT_ACCOUNT_REQUIRED: {
    title: 'Sign in with Microsoft first',
    body: 'Only someone signed in with a work account from the tenant being connected can connect it.',
  },
  MICROSOFT_NOT_CONFIGURED: {
    title: 'Connections aren’t set up on this server',
    body: 'An administrator needs to configure the Microsoft inventory app.',
  },
  TENANT_MISMATCH: {
    title: 'That’s a different Microsoft 365 tenant',
    body: 'You can only connect the tenant you are signed in with. The attempt was recorded in the audit log.',
  },
  TENANT_ALREADY_CONNECTED: {
    title: 'This tenant is connected to another organization',
    body: 'A Microsoft 365 tenant can be connected to only one Unyzo organization at a time.',
  },
  CONSENT_NOT_GRANTED: {
    title: 'Microsoft didn’t confirm access',
    body: 'A Microsoft 365 administrator must approve Unyzo’s read-only access. If an administrator approved it just now, Microsoft can take a few minutes to apply it: try again shortly.',
  },
  MISSING_PERMISSIONS: {
    title: 'Some permissions were not approved',
    body: 'Unyzo needs both read-only permissions it requested. If they were approved just now, Microsoft can take a few minutes to apply them: try again shortly. Otherwise, ask your administrator to approve them, then reconnect.',
  },
  MICROSOFT_UNAVAILABLE: {
    title: 'Microsoft 365 couldn’t be reached',
    body: 'Nothing was connected. Try again shortly.',
  },
  'write-declined': {
    title: 'License changes weren’t allowed',
    body: 'The approval was cancelled or declined. Unyzo still can’t change anything in your tenant.',
  },
  WRITE_ACCESS_NOT_SET_UP: {
    title: 'License changes aren’t set up on this server',
    body: 'An administrator needs to configure Unyzo’s separate actions app.',
  },
  CONNECTION_INACTIVE: {
    title: 'This connection isn’t active',
    body: 'Reconnect it before allowing license changes.',
  },
};

/** What allowing license changes means, said before anyone approves it (PRD 6.1, D22). */
function WriteAccessPanel({
  connections,
  canAllow,
}: {
  connections: Connection[];
  canAllow: boolean;
}) {
  const live = connections.filter((c) => c.status === 'ACTIVE' || c.status === 'DEGRADED');
  if (live.length === 0) return null;
  return (
    <section className="panel">
      <h2>License changes</h2>
      <p>
        To let Unyzo make changes, a Microsoft 365 administrator approves a separate Unyzo app. It
        asks for <span className="mono">LicenseAssignment.ReadWrite.All</span>, to assign and remove
        users’ licenses, and for offboarding,{' '}
        <span className="mono">User.EnableDisableAccount.All</span>,{' '}
        <span className="mono">User.RevokeSessions.All</span> and{' '}
        <span className="mono">User.Read.All</span>, to block a leaver’s sign-in and end their
        sessions. Nothing else. Even then, Unyzo changes something only after someone other than the
        person who asked approved it, and records every step in the audit log.
      </p>
      <ul className="plain-list">
        {live.map((connection) => (
          <li key={connection.id}>
            <span className="mono">{connection.tenantId}</span>:{' '}
            {connection.writeAccess === 'ALLOWED' ? (
              <>
                allowed
                {connection.writeAllowedAt ? ` on ${formatDate(connection.writeAllowedAt)}` : ''}.
                To remove it, delete the Unyzo actions application in the Microsoft Entra admin
                center.
              </>
            ) : connection.writeAccess === 'REMOVED' ? (
              'removed in Microsoft. Changes are unavailable until it’s allowed again.'
            ) : (
              'not allowed. Unyzo can’t change anything in this tenant.'
            )}
            {canAllow && connection.writeAccess !== 'ALLOWED' ? (
              <form action={startWriteAccess}>
                <input type="hidden" name="connectionId" value={connection.id} />
                <button type="submit">Allow license changes</button>
              </form>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

const ACTIVITY_PROBLEMS: Record<Exclude<ActivityStatus, 'AVAILABLE'>, string> = {
  PERMISSION_MISSING: 'User activity needs Reports.Read.All: update permissions to add it.',
  CONCEALED: 'User activity is hidden: the tenant conceals names in usage reports.',
  UNAVAILABLE: 'User activity couldn’t be read in the last sync.',
};

const STATUS_LABELS: Record<Connection['status'], string> = {
  ACTIVE: 'Connected',
  DEGRADED: 'Connected, with problems',
  REVOKED: 'Access removed in Microsoft',
  DISCONNECTED: 'Disconnected',
};

function formatDate(value: string): string {
  return new Date(value).toLocaleString('en-GB', { timeZone: 'UTC' }) + ' UTC';
}

export default async function ConnectionsPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; result?: string; disconnect?: string }>;
}) {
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
  const { error, result, disconnect } = await searchParams;

  const [organization, connections] = await Promise.all([
    apiRequest<CurrentOrganization>('/v1/organizations/current', { organizationId }),
    apiRequest<{ data: Connection[] }>('/v1/connections', { organizationId }),
  ]);
  if (organization.kind === 'unauthenticated' || connections.kind === 'unauthenticated') {
    redirect('/sign-in');
  }
  const canConnect =
    organization.kind === 'ok' &&
    organization.data.permissions.includes('connection.authorize') &&
    organization.data.features.includes('microsoft_connect');
  const failure = error ? (ERRORS[error] ?? null) : null;
  const canSync =
    organization.kind === 'ok' && organization.data.permissions.includes('connection.authorize');
  const list = connections.kind === 'ok' ? connections.data.data : [];
  // The confirmation step: shown only for a connection that can still be disconnected.
  const confirming = canSync
    ? list.find((c) => c.id === disconnect && c.status !== 'DISCONNECTED')
    : undefined;
  const disconnected =
    result === 'disconnected' ? list.find((c) => c.status === 'DISCONNECTED') : undefined;

  return (
    <AppShell me={me} organizationId={organizationId}>
      <h1>Connections</h1>
      <p className="subtitle">
        Unyzo reads licenses and users from Microsoft 365, with read-only access. It can change
        licenses only where you allow it below, and only changes someone approved.
      </p>
      {result === 'write-allowed' ? (
        <Notice title="License changes are allowed" tone="success">
          Microsoft confirmed the permission, and Unyzo checked it without changing anything.
          Changes still need a dry run and someone else’s approval.
        </Notice>
      ) : null}
      {result === 'connected' ? (
        <Notice title="Microsoft 365 is connected" tone="success">
          Access was verified, and the first sync has started. Licenses usually appear within a
          minute.
        </Notice>
      ) : null}
      {result === 'sync-queued' ? (
        <Notice title="Sync requested">
          It runs in the background. Refresh in a minute to see the result.
        </Notice>
      ) : null}
      {result === 'disconnected' ? (
        <Notice title="Microsoft 365 is disconnected">
          Unyzo has stopped syncing.{' '}
          {disconnected?.dataDeletedAfter
            ? `The data already synced stays visible until ${formatDate(disconnected.dataDeletedAfter)}, then is deleted. `
            : null}
          Unyzo’s read-only access in Microsoft is still approved: to remove it too, delete the
          Unyzo enterprise application in the Microsoft Entra admin center.
        </Notice>
      ) : null}
      {confirming ? (
        <Notice title="Disconnect this tenant?" tone="warning">
          <p>
            Unyzo will stop syncing tenant <span className="mono">{confirming.tenantId}</span>, and
            any sync in progress stops. The data already synced stays visible for 30 days, then is
            deleted. You can reconnect at any time.
          </p>
          <div className="inline-actions">
            <form action={disconnectConnection}>
              <input type="hidden" name="connectionId" value={confirming.id} />
              <button type="submit">Yes, disconnect</button>
            </form>
            <Link href="/connections">Cancel</Link>
          </div>
        </Notice>
      ) : null}
      {error ? (
        <Notice title={failure?.title ?? 'That didn’t work'} tone="warning">
          {failure?.body ?? 'The connection couldn’t be completed. Try again.'}
        </Notice>
      ) : null}

      {connections.kind !== 'ok' ? (
        <FailureNotice result={connections} />
      ) : connections.data.data.length === 0 ? (
        <Notice title="No Microsoft 365 tenant connected">
          {canConnect
            ? 'Connect your tenant to see your licenses. You need to be a Microsoft 365 administrator, or ask one to approve the request.'
            : 'Microsoft 365 connections aren’t available for your organization or your role yet.'}
        </Notice>
      ) : (
        <section className="panel">
          <h2>Microsoft 365</h2>
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th scope="col">Tenant ID</th>
                  <th scope="col">Status</th>
                  <th scope="col">Last synced</th>
                  <th scope="col">Sync problem</th>
                  <th scope="col">
                    <span className="visually-hidden">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {connections.data.data.map((connection) => (
                  <tr key={connection.id}>
                    <td className="mono">{connection.tenantId}</td>
                    <td>
                      {STATUS_LABELS[connection.status]}
                      {connection.dataDeletedAfter ? (
                        <>
                          <br />
                          <span className="muted">
                            {new Date(connection.dataDeletedAfter).getTime() > Date.now()
                              ? `Synced data kept until ${formatDate(connection.dataDeletedAfter)}`
                              : 'Synced data deleted'}
                          </span>
                        </>
                      ) : null}
                    </td>
                    <td>
                      {connection.lastSyncedAt ? formatDate(connection.lastSyncedAt) : 'Not yet'}
                    </td>
                    <td>
                      {connection.lastSyncError
                        ? (SYNC_ERRORS[connection.lastSyncError] ?? 'The last sync failed')
                        : 'None'}
                      {connection.activityStatus && connection.activityStatus !== 'AVAILABLE' ? (
                        <>
                          <br />
                          <span className="muted">
                            {ACTIVITY_PROBLEMS[connection.activityStatus]}
                          </span>
                        </>
                      ) : null}
                      {connection.subscriptionsStatus === 'PERMISSION_MISSING' ? (
                        <>
                          <br />
                          <span className="muted">
                            Subscriptions need Organization.Read.All: update permissions to add it.
                          </span>
                        </>
                      ) : null}
                    </td>
                    <td>
                      <div className="inline-actions">
                        {canSync &&
                        (connection.status === 'ACTIVE' || connection.status === 'DEGRADED') ? (
                          <form action={requestSync}>
                            <input type="hidden" name="connectionId" value={connection.id} />
                            <button type="submit">Sync now</button>
                          </form>
                        ) : null}
                        {canConnect &&
                        (connection.status !== 'ACTIVE' ||
                          connection.activityStatus === 'PERMISSION_MISSING' ||
                          connection.subscriptionsStatus === 'PERMISSION_MISSING') ? (
                          // Consent again: also how a connection gets permissions added since.
                          <form action={startMicrosoftConnection}>
                            <button type="submit">
                              {connection.status === 'ACTIVE' ? 'Update permissions' : 'Reconnect'}
                            </button>
                          </form>
                        ) : null}
                        {canSync && connection.status !== 'DISCONNECTED' ? (
                          <Link href={`/connections?disconnect=${connection.id}`}>
                            Disconnect
                            <span className="visually-hidden"> tenant {connection.tenantId}</span>
                          </Link>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {connections.kind === 'ok' ? (
        <WriteAccessPanel connections={connections.data.data} canAllow={canSync} />
      ) : null}

      {/* With an existing connection, each row offers Reconnect instead. */}
      {canConnect && list.length === 0 ? (
        <form action={startMicrosoftConnection}>
          <button type="submit" className="primary-action connect-action">
            Connect Microsoft 365
          </button>
        </form>
      ) : null}
    </AppShell>
  );
}
