import Link from 'next/link';
import { redirect } from 'next/navigation';
import { AppShell } from '@/components/app-shell';
import { FailureNotice, Notice } from '@/components/states';
import { apiRequest, loadSession, type LeaverCandidate } from '@/lib/api';
import { OFFBOARDING_ERRORS } from '@/lib/offboarding';
import { requestOffboarding } from '@/lib/offboarding-actions';

type Found = LeaverCandidate & { connectionId: string };

function PersonChoice({
  name,
  people,
  required,
}: {
  name: string;
  people: Found[];
  required: boolean;
}) {
  return (
    <ul className="plain-list">
      {people.map((p) => (
        <li key={p.objectId}>
          <label>
            <input type="radio" name={name} value={p.objectId} required={required} />{' '}
            {p.displayName ?? p.userPrincipalName}{' '}
            <span className="muted">
              {p.userPrincipalName}
              {p.accountEnabled === false ? ' · already blocked' : ''}
            </span>
          </label>
        </li>
      ))}
    </ul>
  );
}

/**
 * Asking for a leaver's offboarding (ADR-029). Find the leaver and, optionally, the manager who
 * receives their mailbox and files. Nothing changes until someone else approves it. Works for the
 * HR role, which can search people but not read licenses or connections.
 */
export default async function NewLeaverPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string; mq?: string; error?: string }>;
}) {
  const { q, mq, error } = await searchParams;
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

  const search = (text: string | undefined) =>
    text && text.trim().length >= 2
      ? apiRequest<{ data: Found[] }>(
          `/v1/offboarding/people?q=${encodeURIComponent(text.trim())}`,
          { organizationId },
        )
      : Promise.resolve(null);
  const [leavers, managers] = await Promise.all([search(q), search(mq)]);
  if ([leavers, managers].some((r) => r?.kind === 'unauthenticated')) redirect('/sign-in');
  const found = leavers?.kind === 'ok' ? leavers.data.data : [];
  const connectionId = found[0]?.connectionId;
  const today = new Date().toISOString().slice(0, 10);

  return (
    <AppShell me={me} organizationId={organizationId}>
      <p>
        <Link href="/leavers">Leavers</Link>
      </p>
      <h1>Offboard someone</h1>
      <p className="subtitle">
        Someone else approves it before anything happens. On or after the last day, IT cuts off
        access; licenses come back only after legal hold and retention are checked.
      </p>
      {error ? (
        <Notice title="That didn’t work" tone="warning">
          {OFFBOARDING_ERRORS[error] ?? 'Try again shortly.'}
        </Notice>
      ) : null}

      <form method="get" action="/leavers/new" className="filters" role="search">
        <label>
          Leaver
          <input
            type="search"
            name="q"
            defaultValue={q ?? ''}
            placeholder="Name or email"
            minLength={2}
          />
        </label>
        <label>
          Manager receiving mailbox and files
          <input
            type="search"
            name="mq"
            defaultValue={mq ?? ''}
            placeholder="Name or email"
            minLength={2}
          />
        </label>
        <button type="submit">Find</button>
      </form>

      {leavers === null ? (
        <p className="muted">Search for the leaver by name or email.</p>
      ) : leavers.kind !== 'ok' ? (
        <FailureNotice result={leavers} />
      ) : found.length === 0 || !connectionId ? (
        <p className="muted">Nobody matches “{q}”.</p>
      ) : (
        <form action={requestOffboarding} className="panel">
          <input type="hidden" name="connectionId" value={connectionId} />
          <h2>Leaver</h2>
          <PersonChoice name="userObjectId" people={found} required />
          <h2>Manager</h2>
          {managers?.kind === 'ok' && managers.data.data.length > 0 ? (
            <PersonChoice name="managerObjectId" people={managers.data.data} required={false} />
          ) : (
            <p className="muted">
              None chosen: search for a manager above, or leave it empty to hand over to nobody.
            </p>
          )}
          <label>
            Last day
            <input type="date" name="lastDay" defaultValue={today} required />
          </label>
          <label>
            Reason
            <input type="text" name="reason" required maxLength={1000} placeholder="Resigned" />
          </label>
          <button type="submit">Ask for approval</button>
        </form>
      )}
    </AppShell>
  );
}
