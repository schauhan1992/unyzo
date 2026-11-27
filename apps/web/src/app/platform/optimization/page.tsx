import { redirect } from 'next/navigation';
import { AppShell } from '@/components/app-shell';
import { formatDate } from '@/components/inventory-state';
import { FailureNotice, Notice } from '@/components/states';
import { apiRequest, loadSession, type PlatformOptimizationSettings } from '@/lib/api';
import { setMailOnlyDefault } from '@/lib/platform-actions';

const ERRORS: Record<string, string> = {
  VALIDATION_FAILED: 'Enter a whole number of days from 14 to 180.',
  VERSION_CONFLICT: 'Someone else changed this first. The current value is shown: try again.',
};

/**
 * Platform defaults for optimization (ADR-022), for Unyzo's operators. Organizations can override
 * the mail-only window on their Optimize page.
 */
export default async function PlatformOptimizationPage({
  searchParams,
}: {
  searchParams: Promise<{ result?: string; error?: string }>;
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
  const { result, error } = await searchParams;
  const settings = await apiRequest<PlatformOptimizationSettings>(
    '/v1/platform/optimization-settings',
  );
  if (settings.kind === 'unauthenticated') redirect('/sign-in');

  return (
    <AppShell me={me} organizationId={organizationId}>
      <h1>Platform defaults</h1>
      <p className="subtitle">
        Defaults for every organization. An organization’s admin can set its own value on the
        Optimize page, which then wins.
      </p>
      {result === 'saved' ? (
        <Notice title="Saved" tone="success">
          The new default applies to each organization’s next assessment.
        </Notice>
      ) : null}
      {error ? (
        <Notice title="That change wasn’t saved" tone="warning">
          {ERRORS[error] ?? 'Try again shortly.'}
        </Notice>
      ) : null}
      {settings.kind === 'forbidden' ? (
        <Notice title="You don't have access to this">
          This page is for Unyzo platform admins. This attempt was recorded.
        </Notice>
      ) : settings.kind !== 'ok' ? (
        <FailureNotice result={settings} />
      ) : (
        <section className="panel">
          <h2>Mail-only window (OPT-009)</h2>
          <p>
            How many days of usage OPT-009 looks at when it flags premium-plan users who only use
            mail, or mail and Teams. Currently <strong>{settings.data.mailOnlyDays} days</strong>,
            changed {formatDate(settings.data.updatedAt)}.
          </p>
          <form action={setMailOnlyDefault} className="filters">
            <input type="hidden" name="version" value={settings.data.version} />
            <label>
              Days
              <input
                type="number"
                name="mailOnlyDays"
                min={14}
                max={180}
                required
                defaultValue={settings.data.mailOnlyDays}
              />
            </label>
            <button type="submit">Save default</button>
          </form>
          <p className="muted">
            14 to 180 days. 180 is the longest period Microsoft’s usage report covers.
          </p>
        </section>
      )}
    </AppShell>
  );
}
