import { cookies } from 'next/headers';
import { Notice } from '@/components/states';
import { signInAsDevUser, startEntraSignIn } from '@/lib/actions';
import { apiRequest, SIGN_IN_REFERENCE_COOKIE, type DevUser } from '@/lib/api';

const FAILURES: Record<string, { title: string; body: string }> = {
  mfa: {
    title: 'Multi-factor authentication is required',
    body: "Your sign-in didn't include multi-factor authentication, so you haven't been signed in. Ask your Microsoft 365 administrator to require it for Unyzo, then try again.",
  },
  cancelled: {
    title: 'Sign-in was not completed',
    body: "Microsoft didn't finish the sign-in. This can happen if you cancelled, or if your organization hasn't approved Unyzo yet. Try again, or ask your Microsoft 365 administrator.",
  },
  expired: {
    title: 'That sign-in expired',
    body: 'Sign-ins must finish within 10 minutes, in the browser where they started. Try again.',
  },
  unavailable: {
    title: "Sign-in isn't available right now",
    body: "We couldn't reach the sign-in service. You haven't been signed in. Try again shortly.",
  },
  failed: {
    title: "That didn't work",
    body: "We couldn't sign you in. Try again.",
  },
};

export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const { error } = await searchParams;
  const options = await apiRequest<{ provider: 'dev' | 'entra' }>('/v1/auth/options');
  const users =
    options.kind === 'ok' && options.data.provider === 'dev'
      ? await apiRequest<{ data: DevUser[] }>('/v1/dev-auth/users')
      : null;
  const reference = (await cookies()).get(SIGN_IN_REFERENCE_COOKIE)?.value.split('|');
  const failure = error && error !== 'no-access' ? (FAILURES[error] ?? FAILURES['failed']) : null;

  return (
    <main className="sign-in">
      <h1>Sign in to Unyzo</h1>
      {failure ? (
        <Notice title={failure.title} tone="warning">
          {failure.body}
        </Notice>
      ) : null}
      {error === 'no-access' ? (
        <Notice title="Your account doesn't have access yet" tone="warning">
          <p>
            Unyzo is invite-only at the moment. Microsoft confirmed who you are, but this account
            hasn&apos;t been added to an organization. Send these details to whoever invited you:
          </p>
          {reference ? (
            <dl>
              <dt>Tenant ID</dt>
              <dd>{reference[0]}</dd>
              <dt>Object ID</dt>
              <dd>{reference[1]}</dd>
            </dl>
          ) : null}
        </Notice>
      ) : null}

      {options.kind !== 'ok' ? (
        <Notice title="Unyzo can't be reached right now" tone="warning">
          Sign-in options didn&apos;t load. Try again shortly.
        </Notice>
      ) : options.data.provider === 'entra' ? (
        <section className="panel">
          <form action={startEntraSignIn}>
            <button type="submit" className="primary-action">
              Sign in with Microsoft
            </button>
          </form>
          <p className="subtitle">Use your work or school account.</p>
        </section>
      ) : users?.kind === 'ok' ? (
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
      ) : (
        <Notice title="Something went wrong" tone="warning">
          Sign-in options didn&apos;t load. Try again shortly.
        </Notice>
      )}
    </main>
  );
}
