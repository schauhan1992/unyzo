import Link from 'next/link';
import { redirect } from 'next/navigation';
import { AppShell } from '@/components/app-shell';
import { ReconciliationSection } from '@/components/reconciliation';
import { FailureNotice, Notice } from '@/components/states';
import {
  apiRequest,
  loadSession,
  type CurrentOrganization,
  type Reconciliation,
  type Renewal,
  type RenewalChoice,
  type RenewalList,
} from '@/lib/api';
import { saveRenewalDecision } from '@/lib/commercial-actions';
import { formatDay, formatMoney } from '@/lib/format';

const STAGES: Record<Renewal['stage'], string> = {
  NOTICE_PASSED: 'Notice deadline passed',
  DECIDE_SOON: 'Decide within 30 days',
  UPCOMING: 'Renews within 90 days',
  LATER: 'Later',
  NO_DATE: 'No renewal date known',
};

const CHOICES: Record<RenewalChoice, string> = {
  RENEW: 'Renew as it is',
  REDUCE: 'Reduce licenses',
  CANCEL: 'Cancel',
};

const ERRORS: Record<string, string> = {
  VERSION_CONFLICT:
    'Someone changed this first. It’s shown below as it is now: check it and save again.',
  VALIDATION_FAILED: 'Give how many licenses to keep when reducing, and only then.',
  PERMISSION_DENIED: 'Your role can’t record renewal decisions.',
  NOTE_REQUIRED: 'Say why when marking a difference.',
  NOT_FOUND: 'That difference isn’t there any more: it may have been fixed.',
};

function DecisionForm({ renewal }: { renewal: Renewal }) {
  const decision = renewal.decision;
  return (
    <details>
      <summary>{decision ? 'Change decision' : 'Record a decision'}</summary>
      <form action={saveRenewalDecision} className="filters">
        <input type="hidden" name="connectionId" value={renewal.connectionId} />
        <input type="hidden" name="subscriptionId" value={renewal.subscriptionId} />
        <input type="hidden" name="version" value={decision?.version ?? ''} />
        <label>
          Decision
          <select name="decision" defaultValue={decision?.decision ?? 'RENEW'}>
            {Object.entries(CHOICES).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Licenses to keep
          <input
            type="number"
            name="targetLicenses"
            min={0}
            defaultValue={decision?.targetLicenses ?? ''}
            placeholder="When reducing"
          />
        </label>
        <label>
          Note
          <input name="note" maxLength={1000} defaultValue={decision?.note ?? ''} />
        </label>
        <button type="submit">Save decision</button>
      </form>
    </details>
  );
}

/**
 * The renewals pipeline (UNY-030, ADR-021): every billed subscription, soonest notice deadline
 * first, with what the organization plans to do. Unyzo changes nothing in Microsoft 365.
 */
export default async function RenewalsPage({
  searchParams,
}: {
  searchParams: Promise<{ result?: string; error?: string; marked?: string }>;
}) {
  const { result, error, marked } = await searchParams;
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

  const [organization, renewals, reconciliation] = await Promise.all([
    apiRequest<CurrentOrganization>('/v1/organizations/current', { organizationId }),
    apiRequest<RenewalList>('/v1/renewals', { organizationId }),
    apiRequest<Reconciliation>('/v1/reconciliation', { organizationId }),
  ]);
  if ([organization, renewals, reconciliation].some((r) => r.kind === 'unauthenticated')) {
    redirect('/sign-in');
  }
  const canDecide =
    organization.kind === 'ok' && organization.data.permissions.includes('renewal.manage');

  return (
    <AppShell me={me} organizationId={organizationId}>
      <h1>Renewals</h1>
      <p className="subtitle">
        When each subscription renews, the last day to change it, and what you plan to do. Unyzo
        changes nothing in Microsoft 365: make the change with Microsoft or your partner.
      </p>
      {result === 'marked' ? (
        <Notice title="Saved" tone="success">
          The mark was recorded. Nothing changed in Microsoft 365.
        </Notice>
      ) : null}
      {result === 'decision-saved' ? (
        <Notice title="Saved" tone="success">
          The decision was recorded. Nothing changed in Microsoft 365.
        </Notice>
      ) : null}
      {error ? (
        <Notice title="That didn’t work" tone="warning">
          {ERRORS[error] ?? 'The decision couldn’t be saved. Try again.'}
        </Notice>
      ) : null}

      {renewals.kind !== 'ok' ? (
        <FailureNotice result={renewals} />
      ) : renewals.data.data.length === 0 ? (
        <Notice title="No billed subscriptions yet">
          Subscriptions appear after a sync of a connected tenant. Trials aren’t listed: they don’t
          renew. See the <Link href="/connections">Connections</Link> page.
        </Notice>
      ) : (
        <section className="panel">
          <p className="muted">
            Deadlines use the term end and notice days entered on the{' '}
            <Link href="/subscriptions">Subscriptions</Link> page, or Microsoft’s renewal date when
            none is entered. Costs are estimates from your price book, not an invoice.
          </p>
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th scope="col">Product</th>
                  <th scope="col">Where it stands</th>
                  <th scope="col">Renews</th>
                  <th scope="col">Decide by</th>
                  <th scope="col">Licenses</th>
                  <th scope="col">Monthly cost</th>
                  <th scope="col">Decision</th>
                </tr>
              </thead>
              <tbody>
                {renewals.data.data.map((r) => (
                  <tr key={`${r.connectionId}-${r.subscriptionId}`}>
                    <td>
                      {r.skuPartNumber}
                      <div className="muted">{r.commerceSubscriptionId ?? r.subscriptionId}</div>
                    </td>
                    <td>
                      {r.stage === 'NOTICE_PASSED' || r.stage === 'DECIDE_SOON' ? (
                        <strong>{STAGES[r.stage]}</strong>
                      ) : (
                        STAGES[r.stage]
                      )}
                    </td>
                    <td>
                      {r.renewsOn ? formatDay(r.renewsOn) : '—'}
                      <div className="muted">
                        {r.commitment ? r.commitment.toLowerCase() : 'terms not entered'}
                      </div>
                    </td>
                    <td>
                      {r.decideBy ? formatDay(r.decideBy) : '—'}
                      {r.daysToDecide !== null ? (
                        <div className="muted">
                          {r.daysToDecide < 0
                            ? `${-r.daysToDecide} days ago`
                            : `in ${r.daysToDecide} days`}
                        </div>
                      ) : null}
                    </td>
                    <td>
                      {r.totalLicenses} bought
                      <div className="muted">
                        {r.assignedLicenses === null
                          ? 'assigned unknown'
                          : `${r.assignedLicenses} assigned for this product`}
                      </div>
                    </td>
                    <td>
                      {r.monthlyCost
                        ? formatMoney(r.monthlyCost, renewals.data.currency)
                        : 'No price'}
                    </td>
                    <td>
                      {r.decision ? (
                        <p>
                          <strong>{CHOICES[r.decision.decision]}</strong>
                          {r.decision.decision === 'REDUCE'
                            ? ` to ${r.decision.targetLicenses}`
                            : ''}
                          {r.decision.note ? (
                            <span className="muted"> · {r.decision.note}</span>
                          ) : null}
                        </p>
                      ) : (
                        <p className="muted">None recorded</p>
                      )}
                      {canDecide ? <DecisionForm renewal={r} /> : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {reconciliation.kind === 'ok' ? (
        <ReconciliationSection
          items={reconciliation.data.data}
          canMark={canDecide}
          showMarked={marked === '1'}
        />
      ) : null}
    </AppShell>
  );
}
