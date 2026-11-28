import Link from 'next/link';
import { redirect } from 'next/navigation';
import { AppShell } from '@/components/app-shell';
import { FailureNotice, Notice } from '@/components/states';
import { apiRequest, loadSession, type OffboardingSummary } from '@/lib/api';
import { formatDay } from '@/lib/format';
import { OFFBOARDING_STATUS, OFFBOARDING_TONE } from '@/lib/offboarding';

/** Leavers (ADR-029): each offboarding, newest first. */
export default async function LeaversPage() {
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
  const list = await apiRequest<{ data: OffboardingSummary[] }>('/v1/offboarding', {
    organizationId,
  });
  if (list.kind === 'unauthenticated') redirect('/sign-in');

  return (
    <AppShell me={me} organizationId={organizationId}>
      <h1>Leavers</h1>
      <p className="subtitle">
        Offboarding someone who is leaving: asked for, approved by someone else, then access cut off
        in Microsoft 365, a checklist for what only an administrator can do, and their licenses
        taken back through a license change.
      </p>
      <p>
        <Link href="/leavers/new">Offboard someone</Link>
      </p>
      {list.kind !== 'ok' ? (
        <FailureNotice result={list} />
      ) : list.data.data.length === 0 ? (
        <Notice title="Nobody is being offboarded">
          Ask for an offboarding when someone leaves.
        </Notice>
      ) : (
        <section className="panel">
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th scope="col">Leaver</th>
                  <th scope="col">Last day</th>
                  <th scope="col">Asked by</th>
                  <th scope="col">Status</th>
                </tr>
              </thead>
              <tbody>
                {list.data.data.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <Link href={`/leavers/${r.id}`}>
                        {r.user.displayName ?? r.user.userPrincipalName}
                      </Link>
                      <div className="muted">{r.user.userPrincipalName}</div>
                    </td>
                    <td>{formatDay(r.lastDay)}</td>
                    <td>
                      {r.requestedBy?.displayName ?? 'Someone no longer visible'}
                      {r.viaPartner ? <div className="muted">for {r.viaPartner.name}</div> : null}
                    </td>
                    <td>
                      <span className="badge" data-tone={OFFBOARDING_TONE[r.status]}>
                        {OFFBOARDING_STATUS[r.status]}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </AppShell>
  );
}
