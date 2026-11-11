import Link from 'next/link';
import { redirect } from 'next/navigation';
import { AppShell } from '@/components/app-shell';
import { formatDate } from '@/components/inventory-state';
import { FailureNotice, Notice } from '@/components/states';
import {
  apiRequest,
  loadSession,
  primaryConnection,
  type Connection,
  type CurrentOrganization,
  type OptimizationRun,
  type Recommendation,
} from '@/lib/api';
import { formatDay, formatMoney } from '@/lib/format';
import { reviewRecommendation, savePolicy, startAssessment } from '@/lib/optimization-actions';

/** What each rule looks for, in plain words (PRD section 7). */
const RULES: Record<string, { title: string; about: string }> = {
  'OPT-001': {
    title: 'Paid seats nobody holds',
    about: 'Licenses bought but not assigned. Reassign them before buying more.',
  },
  'OPT-002': {
    title: 'Inactive users',
    about:
      'Enabled users with licenses and no Microsoft 365 activity for the set number of days, according to the usage report.',
  },
  'OPT-003': {
    title: 'Disabled accounts still licensed',
    about: 'Accounts that can’t sign in but still hold licenses.',
  },
  'OPT-004': {
    title: 'Licensed directly and through a group',
    about:
      'The same license given twice. Microsoft counts one, so no seat is freed: the direct copy is just redundant.',
  },
  'OPT-008': {
    title: 'Not enough evidence',
    about: 'Where activity data is missing, Unyzo says so instead of guessing.',
  },
};

/** Each blocking reason, as something a person can act on. */
const BLOCKING: Record<string, string> = {
  SEAT_REDUCTION_DEPENDS_ON_TERMS:
    'Paying for fewer seats depends on the subscription’s terms. Annual and three-year terms usually can’t be reduced before they end.',
  CHECK_LEAVE_RETENTION_SECURITY:
    'Check for leave, retention or security needs first: usage reports can’t see them.',
  CHECK_MAILBOX_AND_LEGAL_HOLD:
    'Check the mailbox and any legal hold first: removing the license can lose data.',
  INHERITED_FROM_GROUP:
    'At least one license comes from a group, and can only be removed by changing the group.',
  KEEP_GROUP_ASSIGNMENT: 'Remove only the direct copy. The group keeps the user licensed.',
  INSUFFICIENT_EVIDENCE: 'No recommendation can be made from this without activity data.',
};

const REASONS: Record<string, string> = {
  PERMISSION_MISSING: 'Unyzo doesn’t have the Reports.Read.All permission yet.',
  CONCEALED: 'Your tenant hides user names in usage reports.',
  UNAVAILABLE: 'Microsoft didn’t provide the usage report in the last sync.',
  NOT_READ: 'The last sync was before Unyzo read activity. Sync again.',
  STALE_REPORT: 'The usage report is more than a week old.',
  NOT_IN_REPORT: 'These licensed users weren’t in the usage report.',
};

const ERRORS: Record<string, string> = {
  NO_DATA: 'There is nothing to assess yet: wait for a sync to complete.',
  VERSION_CONFLICT: 'Someone else changed this first. Check it and try again.',
  PERMISSION_DENIED: 'Your role can’t do that.',
  INVALID_TRANSITION: 'That step doesn’t apply any more: someone may have moved it on already.',
  NOTE_REQUIRED: 'Say why when rejecting a recommendation.',
};

const STATUS: Record<Recommendation['status'], string> = {
  NEW: 'New',
  REVIEW: 'In review',
  APPROVED: 'Approved',
  REJECTED: 'Rejected',
  APPLIED: 'Done',
};

interface Reviewer {
  canPropose: boolean;
  canApprove: boolean;
  /** Where the page is, so a review step returns to it. */
  place: { run: string; rule: string; cursor?: string | undefined };
}

/** What can be saved, and when, in words that don't overstate it (ADR-020, DON'T 06). */
function SavingsLine({ recommendation: r }: { recommendation: Recommendation }) {
  if (r.billingRealization === null) return null;
  if (r.billingRealization === 'NONE') return <p>No saving: no license is freed.</p>;
  const unpriced =
    r.unpricedLicenses > 0
      ? ` ${r.unpricedLicenses} ${r.unpricedLicenses === 1 ? 'license has' : 'licenses have'} no price in the price book.`
      : '';
  if (r.potentialMonthly === null) return <p>Estimated saving unknown.{unpriced}</p>;
  const when =
    r.billingRealization === 'NOW'
      ? 'from the next bill (monthly terms)'
      : r.billingRealization === 'AT_RENEWAL' && r.realizationDate
        ? `only from ${formatDay(r.realizationDate)}, when the committed term ends`
        : 'once the subscription’s terms are entered on the Subscriptions page';
  return (
    <p>
      Estimated saving <strong>{formatMoney(r.potentialMonthly, r.currency)} a month</strong>,{' '}
      {when}.{unpriced}
    </p>
  );
}

/** The review steps this person may take from the current status. Nothing changes Microsoft 365. */
function ReviewControls({
  recommendation: r,
  reviewer,
}: {
  recommendation: Recommendation;
  reviewer: Reviewer;
}) {
  const open = r.status === 'NEW' || r.status === 'REVIEW';
  const steps = [
    { action: 'review', label: 'Start review', allowed: reviewer.canPropose && r.status === 'NEW' },
    { action: 'approve', label: 'Approve', allowed: reviewer.canApprove && open },
    { action: 'reject', label: 'Reject', allowed: reviewer.canApprove && open },
    {
      action: 'mark-applied',
      label: 'Mark as done',
      allowed: reviewer.canPropose && r.status === 'APPROVED',
    },
    {
      action: 'reopen',
      label: 'Reopen',
      allowed: reviewer.canPropose && (r.status === 'APPROVED' || r.status === 'REJECTED'),
    },
  ].filter((s) => s.allowed);
  if (steps.length === 0) return null;
  return (
    <form action={reviewRecommendation} className="filters">
      <input type="hidden" name="recommendationId" value={r.id} />
      <input type="hidden" name="version" value={r.version} />
      <input type="hidden" name="run" value={reviewer.place.run} />
      <input type="hidden" name="rule" value={reviewer.place.rule} />
      {reviewer.place.cursor ? (
        <input type="hidden" name="cursor" value={reviewer.place.cursor} />
      ) : null}
      <label>
        Note
        <input name="note" maxLength={1000} placeholder="Needed to reject" />
      </label>
      {steps.map((s) => (
        <button key={s.action} type="submit" name="action" value={s.action}>
          {s.label}
        </button>
      ))}
    </form>
  );
}

function single(value: string | string[] | undefined): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function RecommendationItem({
  recommendation: r,
  reviewer,
}: {
  recommendation: Recommendation;
  reviewer: Reviewer;
}) {
  const name =
    r.user?.displayName ?? r.user?.userPrincipalName ?? r.sku?.skuPartNumber ?? 'Your tenant';
  const reason =
    r.ruleCode === 'OPT-008' ? r.evidence.find((e) => e.label === 'Reason') : undefined;
  return (
    <li className="panel">
      <h3>
        {name}
        {r.user ? <span className="muted"> · {r.user.userPrincipalName}</span> : null}
      </h3>
      <p className="muted">
        {r.seats}{' '}
        {r.targetType === 'CONNECTION'
          ? r.seats === 1
            ? 'licensed user'
            : 'licensed users'
          : r.seats === 1
            ? 'license'
            : 'licenses'}{' '}
        · confidence {r.confidence.toLowerCase()} · risk {r.risk.toLowerCase()} ·{' '}
        <strong>{STATUS[r.status]}</strong>
      </p>
      {r.statusNote ? <p className="muted">Note: {r.statusNote}</p> : null}
      <SavingsLine recommendation={r} />
      {reason ? <p>{REASONS[reason.value] ?? reason.value}</p> : null}
      <dl className="evidence">
        {r.evidence
          .filter((e) => e.label !== 'Reason')
          .map((e) => (
            <div key={e.label}>
              <dt>{e.label}</dt>
              <dd>{e.value}</dd>
            </div>
          ))}
      </dl>
      {r.blockingReasons.length > 0 ? (
        <ul className="plain-list">
          {r.blockingReasons.map((code) => (
            <li key={code}>⚠ {BLOCKING[code] ?? code}</li>
          ))}
        </ul>
      ) : null}
      {r.ruleCode === 'OPT-008' ? null : <ReviewControls recommendation={r} reviewer={reviewer} />}
    </li>
  );
}

export default async function OptimizePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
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

  const [organization, connections, policy] = await Promise.all([
    apiRequest<CurrentOrganization>('/v1/organizations/current', { organizationId }),
    apiRequest<{ data: Connection[] }>('/v1/connections', { organizationId }),
    apiRequest<{ inactiveDays: number; version: number | null }>('/v1/optimization-policy', {
      organizationId,
    }),
  ]);
  if ([organization, connections, policy].some((r) => r.kind === 'unauthenticated')) {
    redirect('/sign-in');
  }
  const permissions: string[] = organization.kind === 'ok' ? organization.data.permissions : [];
  const canRun = permissions.includes('optimization.run');
  const connection =
    connections.kind === 'ok' ? primaryConnection(connections.data.data) : undefined;
  const runs = connection
    ? await apiRequest<{ data: OptimizationRun[] }>(
        `/v1/optimization-runs?connectionId=${connection.id}`,
        { organizationId },
      )
    : null;
  const runId = single(params.run) ?? (runs?.kind === 'ok' ? runs.data.data[0]?.id : undefined);
  const run = runs?.kind === 'ok' ? runs.data.data.find((r) => r.id === runId) : undefined;
  const rule = single(params.rule) ?? run?.rules[0]?.ruleCode;
  const cursor = single(params.cursor);
  const page =
    run && rule
      ? await apiRequest<{ data: Recommendation[]; nextCursor: string | null }>(
          `/v1/optimization-runs/${run.id}/recommendations?ruleCode=${rule}&limit=25${cursor ? `&cursor=${cursor}` : ''}`,
          { organizationId },
        )
      : null;
  const error = single(params.error);

  return (
    <AppShell me={me} organizationId={organizationId}>
      <h1>Optimize</h1>
      <p className="subtitle">
        Recommendations from fixed, explainable rules. Unyzo changes nothing in Microsoft 365: you
        decide what to do.
      </p>
      {single(params.result) === 'reviewed' ? (
        <Notice title="Saved">
          The recommendation’s status is updated. Nothing changed in Microsoft 365.
        </Notice>
      ) : null}
      {single(params.result) === 'policy-saved' ? (
        <Notice title="Saved">The new threshold applies to the next assessment.</Notice>
      ) : null}
      {error ? (
        <Notice title="That didn’t work" tone="warning">
          {ERRORS[error] ?? 'Try again shortly.'}
        </Notice>
      ) : null}

      {policy.kind === 'ok' ? (
        <section className="panel">
          <h2>Settings</h2>
          {canRun ? (
            <form action={savePolicy} className="filters">
              <input type="hidden" name="version" value={policy.data.version ?? ''} />
              <label>
                Inactive after
                <select name="inactiveDays" defaultValue={String(policy.data.inactiveDays)}>
                  <option value="30">30 days</option>
                  <option value="60">60 days</option>
                  <option value="90">90 days</option>
                </select>
              </label>
              <button type="submit">Save</button>
            </form>
          ) : (
            <p>Users count as inactive after {policy.data.inactiveDays} days without activity.</p>
          )}
        </section>
      ) : (
        <FailureNotice result={policy} />
      )}

      {!connection ? (
        <Notice title="No Microsoft 365 tenant connected">
          Connect your tenant on the <Link href="/connections">Connections</Link> page first.
        </Notice>
      ) : (
        <>
          {canRun ? (
            <form action={startAssessment}>
              <input type="hidden" name="connectionId" value={connection.id} />
              <button type="submit" className="primary-action">
                Run an assessment
              </button>
            </form>
          ) : null}

          {runs && runs.kind !== 'ok' ? (
            <FailureNotice result={runs} />
          ) : !run ? (
            <Notice title="No assessment yet">
              {canRun
                ? 'Run one to see recommendations from your last complete sync.'
                : 'Someone with permission to run assessments needs to start one.'}
            </Notice>
          ) : (
            <>
              <p className="freshness">
                Assessment from <strong>{formatDate(run.createdAt)}</strong>, inactive after{' '}
                {run.inactiveDays} days
                {run.activity.reportDate ? `, activity as of ${run.activity.reportDate}` : ''}.
              </p>
              {run.recommendationCount === 0 ? null : (
                <section className="panel">
                  <h2>Estimated monthly savings</h2>
                  <p>
                    <strong>
                      {formatMoney(run.savings.potentialMonthly, run.savings.currency)}
                    </strong>{' '}
                    if every recommendation is acted on, at the prices in force on the assessment’s
                    date. Of that:
                  </p>
                  <ul className="plain-list">
                    <li>
                      {formatMoney(run.savings.realizableNowMonthly, run.savings.currency)} from the
                      next bill, on monthly terms
                    </li>
                    <li>
                      {formatMoney(run.savings.realizableAtRenewalMonthly, run.savings.currency)}{' '}
                      only once annual or three-year terms end
                    </li>
                    {run.savings.unknownTermsCount > 0 ? (
                      <li>
                        {run.savings.unknownTermsCount}{' '}
                        {run.savings.unknownTermsCount === 1 ? 'recommendation' : 'recommendations'}{' '}
                        without known terms: enter them on the{' '}
                        <Link href="/subscriptions">Subscriptions</Link> page
                      </li>
                    ) : null}
                    {run.savings.unpricedLicenses > 0 ? (
                      <li>
                        {run.savings.unpricedLicenses}{' '}
                        {run.savings.unpricedLicenses === 1 ? 'license' : 'licenses'} without a
                        price, left out of these amounts
                      </li>
                    ) : null}
                  </ul>
                  <p className="muted">
                    Estimates, not verified against a bill. Unyzo changes nothing in Microsoft 365.
                  </p>
                </section>
              )}
              {run.rules.length === 0 ? (
                <Notice title="Nothing found">No rule found anything in this assessment.</Notice>
              ) : (
                <nav className="pager" aria-label="Rules">
                  {run.rules.map((r) => (
                    <Link
                      key={r.ruleCode}
                      href={`/optimize?run=${run.id}&rule=${r.ruleCode}`}
                      aria-current={r.ruleCode === rule ? 'page' : undefined}
                    >
                      {RULES[r.ruleCode]?.title ?? r.ruleCode} ({r.count})
                    </Link>
                  ))}
                </nav>
              )}

              {rule && page ? (
                page.kind !== 'ok' ? (
                  <FailureNotice result={page} />
                ) : (
                  <section>
                    <h2>
                      {RULES[rule]?.title ?? rule} <span className="muted">{rule}</span>
                    </h2>
                    <p>{RULES[rule]?.about}</p>
                    <ul className="plain-list recommendation-list">
                      {page.data.data.map((r) => (
                        <RecommendationItem
                          key={r.id}
                          recommendation={r}
                          reviewer={{
                            canPropose: permissions.includes('license.action.propose'),
                            canApprove: permissions.includes('license.action.approve'),
                            place: { run: run.id, rule, cursor },
                          }}
                        />
                      ))}
                    </ul>
                    <nav className="pager" aria-label="Pages">
                      {cursor ? (
                        <Link href={`/optimize?run=${run.id}&rule=${rule}`}>First page</Link>
                      ) : null}
                      {page.data.nextCursor ? (
                        <Link
                          href={`/optimize?run=${run.id}&rule=${rule}&cursor=${page.data.nextCursor}`}
                        >
                          Next page
                        </Link>
                      ) : null}
                    </nav>
                  </section>
                )
              ) : null}
            </>
          )}
        </>
      )}
    </AppShell>
  );
}
