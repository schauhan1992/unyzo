import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { AppShell } from '@/components/app-shell';
import { formatDate } from '@/components/inventory-state';
import { PrintButton } from '@/components/print-button';
import { FailureNotice, Notice } from '@/components/states';
import {
  apiRequest,
  loadSession,
  type ApiResult,
  type CurrentOrganization,
  type OptimizationRun,
  type Recommendation,
} from '@/lib/api';
import { formatMoney } from '@/lib/format';
import { BLOCKING, REASONS, RULES, savingsText, STATUS, targetName } from '@/lib/rules';

/** Every recommendation of the assessment, following its pages. */
async function allRecommendations(
  runId: string,
  organizationId: string,
): Promise<ApiResult<Recommendation[]>> {
  const found: Recommendation[] = [];
  let cursor: string | null = null;
  do {
    const page: ApiResult<{ data: Recommendation[]; nextCursor: string | null }> = await apiRequest(
      `/v1/optimization-runs/${runId}/recommendations?limit=200${cursor ? `&cursor=${cursor}` : ''}`,
      { organizationId },
    );
    if (page.kind !== 'ok') return page;
    found.push(...page.data.data);
    cursor = page.data.nextCursor;
  } while (cursor);
  return { kind: 'ok', data: found };
}

/**
 * The assessment report (UNY-029, D15): everything in one assessment, laid out to print or save as a
 * PDF from the browser. Figures are the assessment's own and never change afterwards (ADR-020).
 */
export default async function ReportPage(props: PageProps<'/optimize/[runId]/report'>) {
  const { runId } = await props.params;
  if (!/^[0-9a-f-]{36}$/i.test(runId)) notFound();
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

  const [organization, run, recommendations] = await Promise.all([
    apiRequest<CurrentOrganization>('/v1/organizations/current', { organizationId }),
    apiRequest<OptimizationRun>(`/v1/optimization-runs/${runId}`, { organizationId }),
    allRecommendations(runId, organizationId),
  ]);
  if ([organization, run, recommendations].some((r) => r.kind === 'unauthenticated')) {
    redirect('/sign-in');
  }

  return (
    <AppShell me={me} organizationId={organizationId}>
      <p className="no-print">
        <Link href={`/optimize?run=${runId}`}>Back to the assessment</Link>
      </p>
      {run.kind !== 'ok' ? (
        <FailureNotice result={run} />
      ) : recommendations.kind !== 'ok' ? (
        <FailureNotice result={recommendations} />
      ) : (
        <article className="report">
          <h1>Microsoft 365 license assessment</h1>
          <p className="subtitle">
            {organization.kind === 'ok' ? `${organization.data.name} · ` : ''}
            Assessment from {formatDate(run.data.createdAt)}
          </p>
          <PrintButton />

          <section>
            <h2>Scope</h2>
            <dl className="evidence">
              <div>
                <dt>Tenant connection</dt>
                <dd>{run.data.connectionId}</dd>
              </div>
              <div>
                <dt>Snapshot read</dt>
                <dd>{run.data.sourceSnapshotId}</dd>
              </div>
              <div>
                <dt>Inactive after</dt>
                <dd>{run.data.inactiveDays} days</dd>
              </div>
              {run.data.mailOnlyDays ? (
                <div>
                  <dt>Mail-only window</dt>
                  <dd>{run.data.mailOnlyDays} days</dd>
                </div>
              ) : null}
              <div>
                <dt>Activity data</dt>
                <dd>
                  {run.data.activity.reportDate
                    ? `as of ${run.data.activity.reportDate}`
                    : (REASONS[run.data.activity.status ?? 'NOT_READ'] ?? 'Not available')}
                </dd>
              </div>
              <div>
                <dt>Rules</dt>
                <dd>
                  {Object.entries(run.data.ruleVersions)
                    .map(([code, version]) => `${code} v${version}`)
                    .join(', ')}
                </dd>
              </div>
            </dl>
          </section>

          <section>
            <h2>Estimated monthly savings</h2>
            <ul className="plain-list">
              <li>
                Potential:{' '}
                <strong>
                  {formatMoney(run.data.savings.potentialMonthly, run.data.savings.currency)}
                </strong>
                , if every recommendation is acted on
              </li>
              <li>
                Realizable from the next bill:{' '}
                {formatMoney(run.data.savings.realizableNowMonthly, run.data.savings.currency)}
              </li>
              <li>
                Realizable only once committed terms end:{' '}
                {formatMoney(
                  run.data.savings.realizableAtRenewalMonthly,
                  run.data.savings.currency,
                )}
              </li>
              {run.data.savings.unknownTermsCount > 0 ? (
                <li>
                  {run.data.savings.unknownTermsCount} recommendations without known terms, so
                  nothing realizable is claimed for them
                </li>
              ) : null}
              {run.data.savings.unconfirmedCount > 0 ? (
                <li>
                  Not included above:{' '}
                  {formatMoney(run.data.savings.unconfirmedMonthly, run.data.savings.currency)}{' '}
                  possible from {run.data.savings.unconfirmedCount} mail-only users, only if someone
                  confirms a smaller plan is enough
                </li>
              ) : null}
              {run.data.savings.unpricedLicenses > 0 ? (
                <li>
                  {run.data.savings.unpricedLicenses} licenses without a price, left out of every
                  amount
                </li>
              ) : null}
            </ul>
            <p className="muted">
              Estimates from the price book and contract terms on the assessment’s date. None is
              verified against a bill. Unyzo changed nothing in Microsoft 365.
            </p>
          </section>

          <section>
            <h2>Sign-off</h2>
            {run.data.signOff ? (
              <p>
                Signed off
                {run.data.signOff.signedOffBy?.displayName
                  ? ` by ${run.data.signOff.signedOffBy.displayName}`
                  : ''}{' '}
                on {formatDate(run.data.signOff.signedOffAt)}, with {run.data.signOff.approved}{' '}
                approved, {run.data.signOff.rejected} rejected and {run.data.signOff.applied} done,
                and a potential saving of{' '}
                {formatMoney(run.data.signOff.potentialMonthly, run.data.savings.currency)} a month.
              </p>
            ) : (
              <Notice title="Not signed off">
                {run.data.undecidedCount > 0
                  ? `${run.data.undecidedCount} recommendations are still New or In review.`
                  : 'Every recommendation is decided, but nobody has signed it off yet.'}
              </Notice>
            )}
          </section>

          {run.data.rules.length === 0 ? (
            <p>No rule found anything in this assessment.</p>
          ) : (
            run.data.rules.map((rule) => (
              <section key={rule.ruleCode} className="report-rule">
                <h2>
                  {RULES[rule.ruleCode]?.title ?? rule.ruleCode}{' '}
                  <span className="muted">
                    {rule.ruleCode} · {rule.count}
                  </span>
                </h2>
                <p>{RULES[rule.ruleCode]?.about}</p>
                <div className="table-scroll">
                  <table>
                    <thead>
                      <tr>
                        <th scope="col">About</th>
                        <th scope="col">Licenses</th>
                        <th scope="col">Confidence, risk</th>
                        <th scope="col">Status</th>
                        <th scope="col">Saving</th>
                        <th scope="col">Evidence and checks</th>
                      </tr>
                    </thead>
                    <tbody>
                      {recommendations.data
                        .filter((r) => r.ruleCode === rule.ruleCode)
                        .map((r) => (
                          <tr key={r.id}>
                            <td>
                              {targetName(r)}
                              {r.user ? (
                                <div className="muted">{r.user.userPrincipalName}</div>
                              ) : null}
                            </td>
                            <td>{r.seats}</td>
                            <td>
                              {r.confidence.toLowerCase()}, {r.risk.toLowerCase()}
                            </td>
                            <td>
                              {STATUS[r.status]}
                              {r.statusNote ? <div className="muted">{r.statusNote}</div> : null}
                            </td>
                            <td>{savingsText(r) ?? '—'}</td>
                            <td>
                              <ul className="plain-list">
                                {r.evidence.map((e) => (
                                  <li key={e.label}>
                                    {e.label}:{' '}
                                    {e.label === 'Reason' ? (REASONS[e.value] ?? e.value) : e.value}
                                  </li>
                                ))}
                                {r.blockingReasons.map((code) => (
                                  <li key={code}>⚠ {BLOCKING[code] ?? code}</li>
                                ))}
                              </ul>
                            </td>
                          </tr>
                        ))}
                    </tbody>
                  </table>
                </div>
              </section>
            ))
          )}
        </article>
      )}
    </AppShell>
  );
}
