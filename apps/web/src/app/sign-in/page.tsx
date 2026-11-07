import { Notice } from '@/components/states';
import { signInAsDevUser } from '@/lib/actions';
import { apiRequest, type DevUser } from '@/lib/api';

export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const { error } = await searchParams;
  const users = await apiRequest<{ data: DevUser[] }>('/v1/dev-auth/users');

  return (
    <main className="sign-in">
      <h1>Sign in to Unyzo</h1>
      {error ? (
        <Notice title="That didn't work" tone="warning">
          We couldn&apos;t sign you in. Try again.
        </Notice>
      ) : null}
      {users.kind === 'ok' ? (
        <section className="panel">
          <h2>Local development users</h2>
          <p className="subtitle">These are synthetic demo accounts, and no password is needed.</p>
          <div className="user-options">
            {users.data.data.map((user) => (
              <form action={signInAsDevUser} key={user.subject}>
                <input type="hidden" name="subject" value={user.subject} />
                <button type="submit">{user.label}</button>
              </form>
            ))}
          </div>
        </section>
      ) : users.kind === 'unavailable' ? (
        <Notice title="Single sign-on isn't set up here yet" tone="warning">
          Local sign-in is off or the service can&apos;t be reached, and no identity provider has
          been connected to this page yet.
        </Notice>
      ) : (
        <Notice title="Something went wrong" tone="warning">
          Sign-in options didn&apos;t load. Try again shortly.
        </Notice>
      )}
    </main>
  );
}
