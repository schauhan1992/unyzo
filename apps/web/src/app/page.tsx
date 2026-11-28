import Link from 'next/link';
import { redirect } from 'next/navigation';
import type { CSSProperties } from 'react';
import { AppShell } from '@/components/app-shell';
import { CountUp } from '@/components/count-up';
import { InventoryState } from '@/components/inventory-state';
import { FailureNotice, Notice } from '@/components/states';
import {
  apiRequest,
  loadSession,
  primaryConnection,
  type ApiResult,
  type Connection,
  type CurrentOrganization,
  type InventorySummary,
  type Member,
  type Reconciliation,
} from '@/lib/api';

function Stat({ label, value, href }: { label: string; value: number; href?: string }) {
  const text = <CountUp value={value} />;
  return (
    <div>
      <dt>{label}</dt>
      <dd>{href ? <Link href={href}>{text}</Link> : text}</dd>
    </div>
  );
}

/** How much of what's bought is in use, as a bar that fills when the page opens. */
function Utilization({ assigned, purchased }: { assigned: number; purchased: number }) {
  if (purchased <= 0) return null;
  const percent = Math.round((assigned / purchased) * 100);
  return (
    <div className="meter">
      <div className="meter-label">
        <span id="utilization-label">Licenses in use</span>
        <strong>
          {percent}% · {assigned.toLocaleString('en-GB')} of {purchased.toLocaleString('en-GB')}
        </strong>
      </div>
      <div
        className="meter-track"
        role="meter"
        aria-labelledby="utilization-label"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.min(percent, 100)}
      >
        <div
          className="meter-fill"
          data-tone={percent > 100 ? 'warning' : undefined}
          style={{ '--value': `${Math.min(percent, 100)}%` } as CSSProperties}
        />
      </div>
    </div>
  );
}

/** License and user totals from the last complete sync, with every inventory state (PRD 9). */
function Dashboard({
  connections,
  connection,
  summary,
}: {
  connections: ApiResult<{ data: Connection[] }> | null;
  connection: Connection | undefined;
  summary: ApiResult<InventorySummary> | null;
}) {
  if (connections && connections.kind !== 'ok') return <FailureNotice result={connections} />;
  if (!connection) {
    return (
      <Notice title="Connect Microsoft 365 to see your licenses">
        Unyzo reads your licenses and users with read-only access. Start on the{' '}
        <Link href="/connections">Connections</Link> page.
      </Notice>
    );
  }
  if (!summary || summary.kind !== 'ok') {
    return summary ? <FailureNotice result={summary} /> : null;
  }
  const { licenses, users, syncedAt } = summary.data;
  return (
    <>
      <InventoryState connection={connection} syncedAt={syncedAt} noun="figures" />
      {!licenses || !users ? (
        connection.status === 'ACTIVE' || connection.status === 'DEGRADED' ? (
          <Notice title="The first sync hasn’t finished yet">
            Your licenses and users will appear here once it completes.
          </Notice>
        ) : null
      ) : (
        <>
          <section className="panel" aria-labelledby="licenses-heading">
            <h2 id="licenses-heading">
              <Link href="/licenses">Licenses</Link>
            </h2>
            <dl className="stat-grid">
              <Stat label="Products" value={licenses.products} />
              <Stat label="Purchased" value={licenses.purchased} />
              <Stat label="Assigned" value={licenses.assigned} />
              <Stat label="Available" value={licenses.available} />
              <Stat
                label="Over-assigned products"
                value={licenses.overAssignedProducts}
                href="/licenses"
              />
            </dl>
            <Utilization assigned={licenses.assigned} purchased={licenses.purchased} />
          </section>
          <section className="panel" aria-labelledby="users-heading">
            <h2 id="users-heading">
              <Link href="/users">Users</Link>
            </h2>
            <dl className="stat-grid">
              <Stat label="Users" value={users.total} href="/users" />
              <Stat label="With a license" value={users.licensed} href="/users?licensed=yes" />
              <Stat
                label="Disabled accounts"
                value={users.disabled}
                href="/users?account=disabled"
              />
              <Stat
                label="Disabled, still licensed"
                value={users.disabledWithLicenses}
                href="/users?account=disabled&licensed=yes"
              />
              <Stat
                label="Licensed through a group"
                value={users.withInheritedLicenses}
                href="/users?source=GROUP"
              />
              <Stat label="With license errors" value={users.withLicenseErrors} />
            </dl>
          </section>
        </>
      )}
    </>
  );
}

export default async function OverviewPage() {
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

  if (!organizationId) {
    return (
      <AppShell me={me} organizationId={null}>
        <h1>Welcome, {me.user.displayName}</h1>
        <Notice title="You aren't in an organization yet">
          Unyzo is invite-only at the moment. Ask your organization&apos;s owner to add you.
        </Notice>
      </AppShell>
    );
  }

  const [organization, members] = await Promise.all([
    apiRequest<CurrentOrganization>('/v1/organizations/current', { organizationId }),
    apiRequest<{ data: Member[] }>('/v1/organizations/current/members', { organizationId }),
  ]);
  if (organization.kind === 'unauthenticated' || members.kind === 'unauthenticated') {
    redirect('/sign-in');
  }

  // The inventory dashboard (UNY-019), for roles that can read licenses.
  const canReadLicenses =
    organization.kind === 'ok' && organization.data.permissions.includes('license.read');
  const connections = canReadLicenses
    ? await apiRequest<{ data: Connection[] }>('/v1/connections', { organizationId })
    : null;
  if (connections?.kind === 'unauthenticated') redirect('/sign-in');
  const connection =
    connections?.kind === 'ok' ? primaryConnection(connections.data.data) : undefined;
  const summary = connection
    ? await apiRequest<InventorySummary>(`/v1/connections/${connection.id}/summary`, {
        organizationId,
      })
    : null;
  if (summary?.kind === 'unauthenticated') redirect('/sign-in');
  // Open reconciliation differences (ADR-028), for roles that can read contracts.
  const reconciliation =
    organization.kind === 'ok' && organization.data.permissions.includes('contract.read')
      ? await apiRequest<Reconciliation>('/v1/reconciliation', { organizationId })
      : null;

  return (
    <AppShell me={me} organizationId={organizationId}>
      {organization.kind === 'ok' ? (
        <>
          <h1>{organization.data.name}</h1>
          <p className="subtitle">
            {organization.data.type} · {organization.data.countryCode} ·{' '}
            {organization.data.currency}
          </p>
          {canReadLicenses ? (
            <Dashboard connections={connections} connection={connection} summary={summary} />
          ) : null}
          {reconciliation?.kind === 'ok' && reconciliation.data.open > 0 ? (
            <Notice
              title={`${reconciliation.data.open} subscription ${
                reconciliation.data.open === 1 ? 'difference' : 'differences'
              } to look at`}
            >
              Microsoft and Unyzo’s records disagree.{' '}
              <Link href="/renewals#reconciliation">See reconciliation</Link>.
            </Notice>
          ) : null}
          <section className="panel">
            <h2>What you can do here</h2>
            <ul className="permission-list">
              {organization.data.permissions.map((permission) => (
                <li key={permission}>{permission}</li>
              ))}
            </ul>
          </section>
        </>
      ) : (
        <FailureNotice result={organization} />
      )}
      {members.kind === 'ok' ? (
        <section className="panel">
          <h2>Members</h2>
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col">Email</th>
                  <th scope="col">Role</th>
                  <th scope="col">Status</th>
                </tr>
              </thead>
              <tbody>
                {members.data.data.map((member) => (
                  <tr key={member.id}>
                    <td>{member.displayName}</td>
                    <td>{member.email}</td>
                    <td>{member.roles.join(', ') || 'None'}</td>
                    <td>{member.status}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : (
        <FailureNotice result={members} />
      )}
    </AppShell>
  );
}
