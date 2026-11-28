import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { AppShell } from '@/components/app-shell';
import { formatDate } from '@/components/inventory-state';
import { PrintButton } from '@/components/print-button';
import { FailureNotice, Notice } from '@/components/states';
import { apiRequest, loadSession, type CurrentOrganization, type Offboarding } from '@/lib/api';
import { formatDay } from '@/lib/format';
import {
  OFFBOARDING_ERRORS,
  OFFBOARDING_STATUS,
  OFFBOARDING_TONE,
  STEP_ERROR,
  STEP_STATUS,
  STEPS,
} from '@/lib/offboarding';
import { confirmChecklistStep, offboardingStep } from '@/lib/offboarding-actions';

const DONE: Record<string, string> = {
  requested: 'Asked for. Someone else who can approve offboarding needs to approve it.',
  approve: 'Approved. On or after the last day, IT cuts off access.',
  reject: 'Rejected.',
  cancel: 'Cancelled. Nothing changed in Microsoft 365.',
  'cut-off':
    'Started. Where Unyzo can, it blocks sign-in and then ends sessions, each checked in Microsoft. Anything it can’t do is on the checklist below.',
  confirmed: 'Recorded.',
  licenses:
    'Completed. Any licenses the leaver held directly now go through a license change, shown below.',
};

const STEP_TONE = {
  PENDING: undefined,
  QUEUED: 'accent',
  RUNNING: 'accent',
  DONE: 'success',
  NOT_NEEDED: undefined,
  MANUAL: 'warning',
} as const;

function Action({ id, step, label }: { id: string; step: string; label: string }) {
  return (
    <form action={offboardingStep}>
      <input type="hidden" name="requestId" value={id} />
      <input type="hidden" name="step" value={step} />
      <button type="submit">{label}</button>
    </form>
  );
}

/** One leaver's offboarding (ADR-029): its steps, the checklist, and the completion report. */
export default async function LeaverPage(props: PageProps<'/leavers/[requestId]'>) {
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
  const [organization, found] = await Promise.all([
    apiRequest<CurrentOrganization>('/v1/organizations/current', { organizationId }),
    apiRequest<Offboarding>(`/v1/offboarding/${requestId}`, { organizationId }),
  ]);
  if ([organization, found].some((r) => r.kind === 'unauthenticated')) redirect('/sign-in');
  if (found.kind !== 'ok') {
    return (
      <AppShell me={me} organizationId={organizationId}>
        <h1>Leaver</h1>
        <FailureNotice result={found} />
      </AppShell>
    );
  }
  const o = found.data;
  const permissions: string[] = organization.kind === 'ok' ? organization.data.permissions : [];
  const mine = o.requestedBy?.id === me.user.id;
  const canApprove = permissions.includes('offboarding.approve') && !mine;
  const canRun = permissions.includes('license.action.execute');
  const lastDayReached = o.lastDay <= new Date().toISOString().slice(0, 10);
  const waiting = o.steps.filter(
    (s) => (!s.automatic && s.status === 'PENDING') || (s.automatic && s.status === 'MANUAL'),
  );
  const checklistDone = o.steps.every((s) => s.status === 'DONE' || s.status === 'NOT_NEEDED');
  const name = o.user.displayName ?? o.user.userPrincipalName;

  return (
    <AppShell me={me} organizationId={organizationId}>
      <p className="no-print">
        <Link href="/leavers">Leavers</Link>
      </p>
      <h1>Offboarding {name}</h1>
      <p className="subtitle">
        <span className="badge" data-tone={OFFBOARDING_TONE[o.status]}>
          {OFFBOARDING_STATUS[o.status]}
        </span>{' '}
        {o.user.userPrincipalName}. Last day {formatDay(o.lastDay)}.{' '}
        {o.manager ? `Handing over to ${o.manager.userPrincipalName}.` : 'No handover.'}
      </p>
      {result && DONE[result] ? (
        <Notice title="Done" tone="success">
          {DONE[result]}
        </Notice>
      ) : null}
      {error ? (
        <Notice title="That didn’t work" tone="warning">
          {OFFBOARDING_ERRORS[error] ?? 'Try again shortly.'}
        </Notice>
      ) : null}

      <section className="panel">
        <h2>Who did what</h2>
        <ul className="plain-list">
          <li>
            Asked by {o.requestedBy?.displayName ?? 'someone no longer visible'}
            {o.viaPartner ? ` for ${o.viaPartner.name}` : ''} on {formatDate(o.createdAt)}:{' '}
            {o.reason}
          </li>
          {o.approvedAt ? (
            <li>
              Approved by {o.approvedBy?.displayName ?? 'someone no longer visible'} on{' '}
              {formatDate(o.approvedAt)}
            </li>
          ) : null}
          {o.cutOffAt ? (
            <li>
              Access cut off by {o.cutOffBy?.displayName ?? 'someone no longer visible'}, started{' '}
              {formatDate(o.cutOffAt)}
            </li>
          ) : null}
          {o.closedAt ? (
            <li>
              {o.status === 'REJECTED' ? 'Rejected' : 'Cancelled'} by{' '}
              {o.closedBy?.displayName ?? 'someone no longer visible'} on {formatDate(o.closedAt)}
              {o.closeNote ? `: ${o.closeNote}` : ''}
            </li>
          ) : null}
          {o.completedAt ? (
            <li>
              Completed {formatDate(o.completedAt)}.{' '}
              {o.licenseRequest ? (
                <Link href={`/changes/${o.licenseRequest.id}`}>
                  License change: {o.licenseRequest.status.toLowerCase().replaceAll('_', ' ')}
                </Link>
              ) : (
                'No licenses held directly, so none to take back.'
              )}
            </li>
          ) : null}
        </ul>
        <div className="inline-actions no-print">
          {canApprove && o.status === 'REQUESTED' ? (
            <Action id={o.id} step="approve" label="Approve" />
          ) : null}
          {(mine || permissions.includes('offboarding.approve')) &&
          ['REQUESTED', 'APPROVED'].includes(o.status) ? (
            <Action id={o.id} step="cancel" label="Cancel" />
          ) : null}
          {canRun && o.status === 'CHECKLIST' && checklistDone ? (
            <Action id={o.id} step="licenses" label="Take back licenses and complete" />
          ) : null}
          {o.status === 'COMPLETED' ? <PrintButton /> : null}
        </div>
        {canApprove && o.status === 'REQUESTED' ? (
          <form action={offboardingStep} className="filters no-print">
            <input type="hidden" name="requestId" value={o.id} />
            <input type="hidden" name="step" value="reject" />
            <label>
              Why reject it
              <input type="text" name="note" required maxLength={1000} />
            </label>
            <button type="submit">Reject</button>
          </form>
        ) : null}
        {canRun && o.status === 'APPROVED' ? (
          lastDayReached ? (
            <form action={offboardingStep} className="filters no-print">
              <input type="hidden" name="requestId" value={o.id} />
              <input type="hidden" name="step" value="cut-off" />
              <label>
                <input type="checkbox" required /> Block {name}’s sign-in and end their sessions in
                Microsoft 365 now
              </label>
              <button type="submit">Cut off access</button>
            </form>
          ) : (
            <p className="muted">Access can be cut off from {formatDay(o.lastDay)}.</p>
          )
        ) : null}
      </section>

      <section className="panel">
        <h2>Steps</h2>
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">Step</th>
                <th scope="col">Status</th>
                <th scope="col">Evidence</th>
              </tr>
            </thead>
            <tbody>
              {o.steps.map((s) => (
                <tr key={s.step}>
                  <td>
                    {STEPS[s.step].title}
                    <div className="muted">
                      {!s.automatic
                        ? 'A person’s step'
                        : s.status === 'MANUAL' || s.doneBy
                          ? 'Unyzo couldn’t: a person’s step'
                          : 'Done by Unyzo'}
                    </div>
                  </td>
                  <td>
                    <span className="badge" data-tone={STEP_TONE[s.status]}>
                      {STEP_STATUS[s.status]}
                    </span>
                  </td>
                  <td>
                    {s.error ? (
                      <div className="muted">
                        {STEP_ERROR[s.error] ?? `Microsoft refused it: ${s.error}`}
                      </div>
                    ) : null}
                    {s.note ? <div>{s.note}</div> : null}
                    {s.doneAt ? (
                      <div className="muted">
                        {s.doneBy ? `${s.doneBy.displayName}, ` : 'Checked in Microsoft, '}
                        {formatDate(s.doneAt)}
                      </div>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {o.status === 'CHECKLIST' && waiting.length > 0 && canRun ? (
        <section className="panel no-print">
          <h2>Checklist</h2>
          <p>
            Only an administrator can do these, in Microsoft. Do each, then record what you found.
          </p>
          {o.licenses.length > 0 ? (
            <p className="muted">
              Licenses held:{' '}
              {o.licenses
                .map(
                  (l) =>
                    `${l.partNumber ?? l.skuId}${l.source === 'GROUP' ? ' (from a group)' : ''}`,
                )
                .join(', ')}
            </p>
          ) : null}
          {waiting.map((s) => (
            <form key={s.step} action={confirmChecklistStep} className="filters">
              <input type="hidden" name="requestId" value={o.id} />
              <input type="hidden" name="stepName" value={s.step} />
              <h3>{STEPS[s.step].title}</h3>
              <p className="muted">{STEPS[s.step].how}</p>
              <label>
                Outcome
                <select name="outcome" defaultValue="DONE">
                  <option value="DONE">Done</option>
                  {s.step !== 'HOLDS_CHECKED' ? (
                    <option value="NOT_NEEDED">Not needed</option>
                  ) : null}
                </select>
              </label>
              <label>
                What you found
                <input type="text" name="note" required maxLength={1000} />
              </label>
              <button type="submit">Record</button>
            </form>
          ))}
        </section>
      ) : null}
    </AppShell>
  );
}
