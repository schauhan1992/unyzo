import { redirect } from 'next/navigation';
import { AppShell } from '@/components/app-shell';
import { FailureNotice, Notice } from '@/components/states';
import { apiRequest, loadSession, type AuditEvent } from '@/lib/api';

export default async function AuditPage() {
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

  const events = await apiRequest<{ data: AuditEvent[]; nextCursor: string | null }>(
    '/v1/audit-events',
    { organizationId },
  );
  if (events.kind === 'unauthenticated') redirect('/sign-in');

  return (
    <AppShell me={me} organizationId={organizationId}>
      <h1>Audit log</h1>
      <p className="subtitle">Recent activity in this organization, newest first.</p>
      {events.kind !== 'ok' ? (
        <FailureNotice result={events} />
      ) : events.data.data.length === 0 ? (
        <Notice title="Nothing recorded yet">
          Changes and denied access attempts will appear here.
        </Notice>
      ) : (
        <section className="panel">
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th scope="col">When (UTC)</th>
                  <th scope="col">Action</th>
                  <th scope="col">Outcome</th>
                  <th scope="col">Actor ID</th>
                </tr>
              </thead>
              <tbody>
                {events.data.data.map((event) => (
                  <tr key={event.id}>
                    <td>{event.occurredAt}</td>
                    <td>{event.action}</td>
                    <td>{event.outcome}</td>
                    <td>{event.actorUserId ?? 'System'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {events.data.nextCursor ? (
            <p className="subtitle">Showing the 50 most recent events.</p>
          ) : null}
        </section>
      )}
    </AppShell>
  );
}
