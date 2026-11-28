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
  type OptimizationPolicy,
  type OptimizationRun,
  type Recommendation,
} from '@/lib/api';
import { formatMoney } from '@/lib/format';
import {
  reviewRecommendation,
  savePolicy,
  signOffAssessment,
  startAssessment,
} from '@/lib/optimization-actions';
import { requestFromRecommendations } from '@/lib/license-change-actions';
import { CHANGE_ERRORS } from '@/lib/license-changes';
import { BLOCKING, REASONS, RULES, savingsText, STATUS, targetName } from '@/lib/rules';

/** Rules whose approved recommendations can become a license change request (D36, ADR-026). */
const CHANGEABLE = new Set(['OPT-002', 'OPT-003', 'OPT-004', 'OPT-005', 'OPT-009']);

/**
 * Ticks approved recommendations on this page into one request, which is dry-run against
 * Microsoft and then needs someone else's approval. Nothing changes Microsoft 365 here.
 */
function RequestChange({
  recommendations,
  connectionId,
  back,
}: {
  recommendations: Recommendation[];
  connectionId: string;
  back: string;
}) {
  const approved = recommendations.filter((r) => r.status === 'APPROVED' && r.user);
  if (approved.length === 0) return null;
  return (
    <form action={requestFromRecommendations} className="panel">
      <h3>Request these changes</h3>
      <p>
        Approved recommendations can become a license change request. Unyzo checks each one against
        Microsoft 365 in a dry run, then someone other than you approves it. Nothing changes yet.
      </p>
      <input type="hidden" name="connectionId" value={connectionId} />
      <input type="hidden" name="back" value={back} />
      <ul className="plain-list">
        {approved.map((r) => (
          <li key={r.id}>
            <label>
              <input type="checkbox" name="recommendationId" value={r.id} defaultChecked />{' '}
              {r.user?.displayName ?? r.user?.userPrincipalName}
              {r.sku?.skuPartNumber ? (
                <span className="muted"> · {r.sku.skuPartNumber}</span>
              ) : null}
            </label>
          </li>
        ))}
      </ul>
      <label>
        Reason
        <input
          type="text"
          name="reason"
          maxLength={1000}
          placeholder="From the assessment’s approved recommendations"
        />
      </label>
      <button type="submit">Request change</button>
    </form>
  );
}

type Tone = 'accent' | 'success' | 'warning' | 'danger' | undefined;

const STATUS_TONE: Record<Recommendation['status'], Tone> = {
  NEW: 'accent',
  REVIEW: 'warning',
  APPROVED: 'success',
  REJECTED: undefined,
  APPLIED: 'success',
};

const LEVEL_TONE: Record<'confidence' | 'risk', Record<Recommendation['risk'], Tone>> = {
  confidence: { HIGH: 'success', MEDIUM: 'accent', LOW: undefined },
  risk: { HIGH: 'danger', MEDIUM: 'warning', LOW: 'success' },
};

const ERRORS: Record<string, string> = {
  NO_DATA: 'There is nothing to assess yet: wait for a sync to complete.',
  VERSION_CONFLICT: 'Someone else changed this first. Check it and try again.',
  PERMISSION_DENIED: 'Your role can’t do that.',
  INVALID_TRANSITION: 'That step doesn’t apply any more: someone may have moved it on already.',
  NOTE_REQUIRED: 'Say why when rejecting a recommendation.',
  NOT_READY: 'Decide every recommendation before signing the assessment off.',
  SIGNED_OFF:
    'This assessment is signed off, so its decisions are locked. Run a new one to change them.',
  export: 'The file couldn’t be downloaded. Try again shortly.',
};

interface Reviewer {
  canPropose: boolean;
  canApprove: boolean;
  /** Signed off: decisions are locked, and only approved items can be marked done (D16). */
  locked: boolean;
  /** Where the page is, so a review step returns to it. */
  place: { run: string; rule: string; cursor?: string | undefined };
}

/** What can be saved, and when, in words that don't overstate it (ADR-020, DON'T 06). */
function SavingsLine({ recommendation }: { recommendation: Recommendation }) {
  const text = savingsText(recommendation);
  return text ? <p>{text}</p> : null;
}

/** The review steps this person may take from the current status. Nothing changes Microsoft 365. */
function ReviewControls({
  recommendation: r,
  reviewer,
}: {
  recommendation: Recommendation;
  reviewer: Reviewer;
}) {
  const open = !reviewer.locked && (r.status === 'NEW' || r.status === 'REVIEW');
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
      allowed:
        reviewer.canPropose &&
        !reviewer.locked &&
        (r.status === 'APPROVED' || r.status === 'REJECTED'),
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
  const name = targetName(r);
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
      </p>
      <p className="inline-actions">
        <span className="badge" data-tone={STATUS_TONE[r.status]}>
          {STATUS[r.status]}
        </span>
        <span className="badge" data-tone={LEVEL_TONE.confidence[r.confidence]}>
          Confidence {r.confidence.toLowerCase()}
        </span>
        <span className="badge" data-tone={LEVEL_TONE.risk[r.risk]}>
          Risk {r.risk.toLowerCase()}
        </span>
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
    apiRequest<OptimizationPolicy>('/v1/optimization-policy', {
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
        <Notice title="Saved" tone="success">
          The recommendation’s status is updated. Nothing changed in Microsoft 365.
        </Notice>
      ) : null}
      {single(params.result) === 'signed-off' ? (
        <Notice title="Signed off" tone="success">
          The assessment is signed off and its decisions are locked. Nothing changed in Microsoft
          365.
        </Notice>
      ) : null}
      {single(params.result) === 'policy-saved' ? (
        <Notice title="Saved" tone="success">
          The new threshold applies to the next assessment.
        </Notice>
      ) : null}
      {error ? (
        <Notice title="That didn’t work" tone="warning">
          {ERRORS[error] ?? CHANGE_ERRORS[error] ?? 'Try again shortly.'}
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
              <label>
                Mail-only window (days)
                <input
                  type="number"
                  name="mailOnlyDays"
                  min={14}
                  max={180}
                  defaultValue={policy.data.mailOnlyDaysOverride ?? ''}
                  placeholder={`Default: ${policy.data.platformMailOnlyDays}`}
                />
              </label>
              <button type="submit">Save</button>
            </form>
          ) : (
            <p>Users count as inactive after {policy.data.inactiveDays} days without activity.</p>
          )}
          <p className="muted">
            {RULES['OPT-009']?.title} looks at the last {policy.data.mailOnlyDays} days
            {policy.data.mailOnlyDaysOverride === null
              ? ', Unyzo’s default. Enter 14 to 180 days to use your own, or leave it empty.'
              : `, your organization’s own setting (Unyzo’s default is ${policy.data.platformMailOnlyDays}). Clear it to use the default.`}
          </p>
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
                {run.mailOnlyDays ? `, mail-only window ${run.mailOnlyDays} days` : ''}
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
                    {run.savings.unconfirmedCount > 0 ? (
                      <li>
                        Not included above:{' '}
                        {formatMoney(run.savings.unconfirmedMonthly, run.savings.currency)} possible
                        from {run.savings.unconfirmedCount} mail-only{' '}
                        {run.savings.unconfirmedCount === 1 ? 'user' : 'users'}, only if someone
                        confirms a smaller plan is enough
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
              <section className="panel">
                <h2>Report and sign-off</h2>
                <p>
                  <Link href={`/optimize/${run.id}/report`}>Open the assessment report</Link> to
                  print or save it as a PDF, or{' '}
                  <a href={`/optimize/${run.id}/export`}>download the recommendations as CSV</a>.
                </p>
                {run.signOff ? (
                  <p>
                    <strong>Signed off</strong>
                    {run.signOff.signedOffBy?.displayName
                      ? ` by ${run.signOff.signedOffBy.displayName}`
                      : ''}{' '}
                    on {formatDate(run.signOff.signedOffAt)}: {run.signOff.approved} approved,{' '}
                    {run.signOff.rejected} rejected, {run.signOff.applied} done. Its decisions are
                    locked; approved items can still be marked done.
                  </p>
                ) : run.undecidedCount > 0 ? (
                  <p>
                    {run.undecidedCount}{' '}
                    {run.undecidedCount === 1 ? 'recommendation is' : 'recommendations are'} still
                    New or In review. Decide each one before the assessment can be signed off.
                  </p>
                ) : permissions.includes('license.action.approve') ? (
                  <form action={signOffAssessment}>
                    <input type="hidden" name="run" value={run.id} />
                    <p>
                      Every recommendation is decided. Signing off records you, the date and these
                      totals, and locks the decisions.
                    </p>
                    <button type="submit">Sign off this assessment</button>
                  </form>
                ) : (
                  <p>
                    Every recommendation is decided. Someone who can approve recommendations can
                    sign it off.
                  </p>
                )}
              </section>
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
                            locked: run.signOff !== null,
                            place: { run: run.id, rule, cursor },
                          }}
                        />
                      ))}
                    </ul>
                    {connection &&
                    CHANGEABLE.has(rule) &&
                    permissions.includes('license.action.propose') ? (
                      <RequestChange
                        recommendations={page.data.data}
                        connectionId={connection.id}
                        back={`/optimize?run=${run.id}&rule=${rule}`}
                      />
                    ) : null}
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
