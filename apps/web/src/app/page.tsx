import { redirect } from 'next/navigation';
import { AppShell } from '@/components/app-shell';
import { FailureNotice, Notice } from '@/components/states';
import { apiRequest, loadSession, type CurrentOrganization, type Member } from '@/lib/api';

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

  return (
    <AppShell me={me} organizationId={organizationId}>
      {organization.kind === 'ok' ? (
        <>
          <h1>{organization.data.name}</h1>
          <p className="subtitle">
            {organization.data.type} · {organization.data.countryCode} ·{' '}
            {organization.data.currency}
          </p>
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
