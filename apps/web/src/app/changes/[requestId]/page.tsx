import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { AppShell } from '@/components/app-shell';
import { formatDate } from '@/components/inventory-state';
import { FailureNotice, Notice } from '@/components/states';
import { apiRequest, loadSession, type CurrentOrganization, type LicenseChange } from '@/lib/api';
import { changeStep } from '@/lib/license-change-actions';
import {
  CHANGE_ERRORS,
  CHANGE_STATUS,
  CHANGE_TONE,
  CHECK_REASON_TEXT,
  CHECK_RESULT,
  describeChange,
  RUN_ERROR_TEXT,
  RUN_STATUS,
} from '@/lib/license-changes';

const RESULT_TONE = { OK: 'success', WARNING: 'warning', REFUSED: 'danger' } as const;
const RUN_TONE = {
  NOT_RUN: undefined,
  SKIPPED: undefined,
  QUEUED: 'accent',
  RUNNING: 'accent',
  DONE: 'success',
  FAILED: 'danger',
} as const;

const DONE: Record<string, string> = {
  created: 'Saved, and checked against Microsoft 365 in a dry run. Nothing has changed there.',
  'dry-run': 'Checked against Microsoft 365 again. Nothing has changed there.',
  approve: 'Approved for 14 days. Someone who can run changes starts it.',
  reject: 'Rejected. Its users are free for another request.',
  cancel: 'Cancelled. Its users are free for another request.',
  run: 'Started. Each user is changed in Microsoft 365 in turn, and checked afterwards.',
  retry: 'The failed users are queued again. Each is read from Microsoft first.',
  close: 'Closed. Its users are free for another request.',
};

function Step({ requestId, step, label }: { requestId: string; step: string; label: string }) {
  return (
    <form action={changeStep}>
      <input type="hidden" name="requestId" value={requestId} />
      <input type="hidden" name="step" value={step} />
      <button type="submit">{label}</button>
    </form>
  );
}

/** One license change request (ADR-026): each user's change, its dry-run result, and decisions. */
export default async function ChangePage(props: PageProps<'/changes/[requestId]'>) {
  const { requestId } = await props.params;
  if (!/^[0-9a-f-]{36}$/i.test(requestId)) notFound();
  const search = await props.searchParams;
  const result = typeof search['result'] === 'string' ? search['result'] : undefined;
  const error = typeof search['error'] === 'string' ? search['error'] : undefined;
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
  const [organization, change] = await Promise.all([
    apiRequest<CurrentOrganization>('/v1/organizations/current', { organizationId }),
    apiRequest<LicenseChange>(`/v1/license-changes/${requestId}`, { organizationId }),
  ]);
  if ([organization, change].some((r) => r.kind === 'unauthenticated')) redirect('/sign-in');
  if (change.kind !== 'ok') {
    return (
      <AppShell me={me} organizationId={organizationId}>
        <h1>License change</h1>
        <FailureNotice result={change} />
      </AppShell>
    );
  }
  const c = change.data;
  const permissions: string[] = organization.kind === 'ok' ? organization.data.permissions : [];
  const mine = c.requestedBy?.id === me.user.id;
  const canApprove = permissions.includes('license.action.approve') && !mine;
  const canPropose = permissions.includes('license.action.propose');
  const open = ['AWAITING_APPROVAL', 'REFUSED', 'APPROVED', 'EXPIRED'].includes(c.status);
  const canRun = permissions.includes('license.action.execute');
  const finishedWithFailures = ['PARTLY_DONE', 'FAILED'].includes(c.status) && !c.closedAt;
  const toChange = c.counts.ok + c.counts.warning;
  const ran = c.runStartedAt !== null;

  return (
    <AppShell me={me} organizationId={organizationId}>
      <p>
        <Link href="/changes">All changes</Link>
      </p>
      <h1>{c.reason}</h1>
      <p className="subtitle">
        <span className="badge" data-tone={CHANGE_TONE[c.status]}>
          {CHANGE_STATUS[c.status]}
        </span>{' '}
        Asked by {c.requestedBy?.displayName ?? 'someone no longer visible'}
        {c.viaPartner ? ` for ${c.viaPartner.name}` : ''} on {formatDate(c.createdAt)}.{' '}
        {c.source === 'RECOMMENDATIONS' ? 'From approved recommendations.' : 'By hand.'}
      </p>
      {result && DONE[result] ? (
        <Notice title="Done" tone="success">
          {DONE[result]}
        </Notice>
      ) : null}
      {error ? (
        <Notice title="That didn’t work" tone="warning">
          {CHANGE_ERRORS[error] ?? 'Try again shortly.'}
        </Notice>
      ) : null}

      <section className="panel">
        <h2>Where it stands</h2>
        <ul className="plain-list">
          <li>
            Dry run: {formatDate(c.dryRunAt)}
            {c.dryRunFresh ? '' : ' (more than a day old: run it again before approving)'}.{' '}
            {c.counts.ok} OK, {c.counts.warning} with warnings, {c.counts.refused} refused.
          </li>
          {c.approvedAt ? (
            <li>
              Approved by {c.approvedBy?.displayName ?? 'someone no longer visible'} on{' '}
              {formatDate(c.approvedAt)}
              {c.approvalExpiresAt ? `, until ${formatDate(c.approvalExpiresAt)}` : ''}. Refused
              lines are left out.
            </li>
          ) : null}
          {c.runStartedAt ? (
            <li>
              Started by {c.runBy?.displayName ?? 'someone no longer visible'} on{' '}
              {formatDate(c.runStartedAt)}
              {c.finishedAt ? `, finished ${formatDate(c.finishedAt)}` : ''}. {c.progress.done}{' '}
              done, {c.progress.failed} failed, {c.progress.pending} still to go.
            </li>
          ) : null}
          {c.closedAt ? (
            <li>
              {c.status === 'REJECTED'
                ? 'Rejected'
                : c.status === 'CANCELLED'
                  ? 'Cancelled'
                  : 'Closed'}{' '}
              by {c.closedBy?.displayName ?? 'someone no longer visible'} on{' '}
              {formatDate(c.closedAt)}
              {c.closeNote ? `: ${c.closeNote}` : '.'}
            </li>
          ) : null}
          <li className="muted">
            {ran
              ? 'Each user was changed once in Microsoft 365, then read back: a change counts as done only when Microsoft shows it.'
              : 'Nothing has changed in Microsoft 365. Running it checks each user in Microsoft again just before changing them.'}
          </li>
        </ul>
        {canRun && c.status === 'APPROVED' ? (
          <form action={changeStep} className="filters">
            <input type="hidden" name="requestId" value={c.id} />
            <input type="hidden" name="step" value="run" />
            <label>
              <input type="checkbox" required /> Change {toChange}{' '}
              {toChange === 1 ? 'user' : 'users'} in Microsoft 365 now
            </label>
            <button type="submit">Run</button>
          </form>
        ) : null}
        {canRun && finishedWithFailures ? (
          <div className="inline-actions">
            <Step requestId={c.id} step="retry" label="Retry failed users" />
            <Step requestId={c.id} step="close" label="Close the request" />
          </div>
        ) : null}
        {open ? (
          <div className="inline-actions">
            {canApprove && c.status === 'AWAITING_APPROVAL' && c.dryRunFresh ? (
              <Step requestId={c.id} step="approve" label="Approve" />
            ) : null}
            {canPropose && ['AWAITING_APPROVAL', 'REFUSED', 'EXPIRED'].includes(c.status) ? (
              <Step requestId={c.id} step="dry-run" label="Run the dry run again" />
            ) : null}
            {mine || permissions.includes('license.action.approve') ? (
              <Step requestId={c.id} step="cancel" label="Cancel the request" />
            ) : null}
          </div>
        ) : null}
        {canApprove && ['AWAITING_APPROVAL', 'REFUSED'].includes(c.status) ? (
          <form action={changeStep} className="filters">
            <input type="hidden" name="requestId" value={c.id} />
            <input type="hidden" name="step" value="reject" />
            <label>
              Why reject it
              <input type="text" name="note" required maxLength={1000} />
            </label>
            <button type="submit">Reject</button>
          </form>
        ) : null}
        {mine && c.status === 'AWAITING_APPROVAL' ? (
          <p className="muted">Someone else who can approve changes needs to approve it.</p>
        ) : null}
      </section>

      <section className="panel">
        <h2>
          Users <span className="muted">{c.lines.length}</span>
        </h2>
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">User</th>
                <th scope="col">Change</th>
                <th scope="col">Dry run</th>
                {ran ? <th scope="col">In Microsoft 365</th> : null}
              </tr>
            </thead>
            <tbody>
              {c.lines.map((line) => (
                <tr key={line.id}>
                  <td>
                    {line.user.displayName ?? line.user.userPrincipalName}
                    <div className="muted">{line.user.userPrincipalName}</div>
                  </td>
                  <td>
                    {describeChange(line)}
                    {line.recommendation ? (
                      <div className="muted">From {line.recommendation.ruleCode}</div>
                    ) : null}
                  </td>
                  <td>
                    <span className="badge" data-tone={RESULT_TONE[line.checkResult]}>
                      {CHECK_RESULT[line.checkResult]}
                    </span>
                    {line.checkReasons.map((reason) => (
                      <div className="muted" key={reason}>
                        {CHECK_REASON_TEXT[reason] ?? reason}
                      </div>
                    ))}
                  </td>
                  {ran ? (
                    <td>
                      <span className="badge" data-tone={RUN_TONE[line.runStatus]}>
                        {RUN_STATUS[line.runStatus]}
                      </span>
                      {line.runError ? (
                        <div className="muted">
                          {RUN_ERROR_TEXT[line.runError] ??
                            `Microsoft refused it: ${line.runError}`}
                        </div>
                      ) : null}
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </AppShell>
  );
}
