import Link from 'next/link';
import { redirect } from 'next/navigation';
import { AppShell } from '@/components/app-shell';
import { FailureNotice, Notice } from '@/components/states';
import { apiRequest, loadSession, type LicenseChangeSummary } from '@/lib/api';
import { formatDay } from '@/lib/format';
import { CHANGE_STATUS, CHANGE_TONE } from '@/lib/license-changes';

const GROUPS: { title: string; statuses: LicenseChangeSummary['status'][]; empty: string }[] = [
  {
    title: 'Waiting for a decision',
    statuses: ['AWAITING_APPROVAL', 'REFUSED', 'EXPIRED'],
    empty: 'Nothing is waiting.',
  },
  { title: 'Approved', statuses: ['APPROVED'], empty: 'Nothing is approved and waiting to run.' },
  { title: 'Closed', statuses: ['REJECTED', 'CANCELLED'], empty: 'Nothing closed yet.' },
];

function users(r: LicenseChangeSummary): number {
  return r.counts.ok + r.counts.warning + r.counts.refused;
}

/**
 * License change requests (ADR-026): dry-run and approved here. Nothing has changed Microsoft 365:
 * approved requests run in a later release.
 */
export default async function ChangesPage() {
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
  const list = await apiRequest<{ data: LicenseChangeSummary[] }>('/v1/license-changes', {
    organizationId,
  });
  if (list.kind === 'unauthenticated') redirect('/sign-in');

  return (
    <AppShell me={me} organizationId={organizationId}>
      <h1>Changes</h1>
      <p className="subtitle">
        License changes asked for in Unyzo. Each is checked against Microsoft 365 in a dry run and
        approved by someone other than the person who asked. Nothing here has changed Microsoft 365
        yet.
      </p>
      <p>
        Start one from approved recommendations on <Link href="/optimize">Optimize</Link>, or for a
        user on <Link href="/users">Users</Link>.
      </p>
      {list.kind !== 'ok' ? (
        <FailureNotice result={list} />
      ) : list.data.data.length === 0 ? (
        <Notice title="No changes yet">Nobody has asked for a license change.</Notice>
      ) : (
        GROUPS.map((group) => {
          const rows = list.data.data.filter((r) => group.statuses.includes(r.status));
          return (
            <section className="panel" key={group.title}>
              <h2>
                {group.title} <span className="muted">{rows.length}</span>
              </h2>
              {rows.length === 0 ? (
                <p className="muted">{group.empty}</p>
              ) : (
                <div className="table-scroll">
                  <table>
                    <thead>
                      <tr>
                        <th scope="col">Request</th>
                        <th scope="col">Users</th>
                        <th scope="col">Asked by</th>
                        <th scope="col">Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((r) => (
                        <tr key={r.id}>
                          <td>
                            <Link href={`/changes/${r.id}`}>{r.reason}</Link>
                            <div className="muted">
                              {r.source === 'RECOMMENDATIONS' ? 'From recommendations' : 'By hand'}{' '}
                              · {formatDay(r.createdAt)}
                            </div>
                          </td>
                          <td>
                            {users(r)}
                            {r.counts.refused > 0 ? (
                              <div className="muted">{r.counts.refused} refused</div>
                            ) : null}
                          </td>
                          <td>
                            {r.requestedBy?.displayName ?? 'Someone no longer visible'}
                            {r.viaPartner ? (
                              <div className="muted">for {r.viaPartner.name}</div>
                            ) : null}
                          </td>
                          <td>
                            <span className="badge" data-tone={CHANGE_TONE[r.status]}>
                              {CHANGE_STATUS[r.status]}
                            </span>
                            {r.status === 'APPROVED' && r.approvalExpiresAt ? (
                              <div className="muted">until {formatDay(r.approvalExpiresAt)}</div>
                            ) : null}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          );
        })
      )}
    </AppShell>
  );
}
