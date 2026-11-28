import { redirect } from 'next/navigation';
import { AppShell } from '@/components/app-shell';
import { formatDate } from '@/components/inventory-state';
import { FailureNotice, Notice } from '@/components/states';
import { apiRequest, loadSession, type PortfolioCustomer, type PortfolioRenewal } from '@/lib/api';
import { selectOrganization } from '@/lib/actions';
import { formatDay, formatMoney } from '@/lib/format';

const NOT_GRANTED = <span className="muted">Not granted</span>;

const STAGES: Record<PortfolioRenewal['stage'], string> = {
  NOTICE_PASSED: 'Notice deadline passed',
  DECIDE_SOON: 'Decide within 30 days',
  UPCOMING: 'Renews within 90 days',
  LATER: 'Later',
  NO_DATE: 'No renewal date known',
};

function Connection({ value }: { value: PortfolioCustomer['connection'] }) {
  if (!value.granted) return NOT_GRANTED;
  if (!value.connection) return <span className="muted">Not connected</span>;
  return (
    <>
      {value.connection.status.toLowerCase()}
      <div className="muted">
        {value.connection.lastSyncedAt
          ? `synced ${formatDate(value.connection.lastSyncedAt)}`
          : 'not synced yet'}
      </div>
    </>
  );
}

function Licenses({ value }: { value: PortfolioCustomer['licenses'] }) {
  if (!value.granted) return NOT_GRANTED;
  if (!value.totals) return <span className="muted">No sync yet</span>;
  return (
    <>
      {value.totals.assigned} of {value.totals.purchased} assigned
      <div className="muted">{value.totals.available} spare</div>
    </>
  );
}

function Assessment({ row }: { row: PortfolioCustomer }) {
  const value = row.assessment;
  if (!value.granted) return NOT_GRANTED;
  if (!value.assessment) return <span className="muted">None yet</span>;
  const a = value.assessment;
  return (
    <>
      {formatMoney(a.potentialMonthly, row.customer.currency)} a month potential
      <div className="muted">
        {formatMoney(a.realizableNowMonthly, row.customer.currency)} from the next bill ·{' '}
        {formatDay(a.createdAt)}
        {a.signedOff ? ' · signed off' : ''}
      </div>
    </>
  );
}

function Renewals({ value }: { value: PortfolioCustomer['renewals'] }) {
  if (!value.granted) return NOT_GRANTED;
  if (value.dueIn90Days === 0) return <span className="muted">None in 90 days</span>;
  return (
    <>
      {value.dueIn90Days} in 90 days
      {value.nextDecideBy ? (
        <div className="muted">decide by {formatDay(value.nextDecideBy)}</div>
      ) : null}
    </>
  );
}

/**
 * A partner's portfolio (ADR-025): the customers that granted you access, and across them, the
 * renewals coming up. Each figure appears only where the customer granted it.
 */
export default async function PortfolioPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const { error } = await searchParams;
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
  const [portfolio, renewals] = await Promise.all([
    apiRequest<{ data: PortfolioCustomer[] }>('/v1/portfolio'),
    apiRequest<{ today: string; data: PortfolioRenewal[] }>('/v1/portfolio/renewals'),
  ]);
  if ([portfolio, renewals].some((r) => r.kind === 'unauthenticated')) redirect('/sign-in');

  return (
    <AppShell me={me} organizationId={organizationId}>
      <h1>Portfolio</h1>
      <p className="subtitle">
        The customers that granted you access. You see only what each one granted, and each
        customer’s audit log records what you export.
      </p>
      {error ? (
        <Notice title="That didn’t work" tone="warning">
          The file couldn’t be downloaded. Try again shortly.
        </Notice>
      ) : null}

      {portfolio.kind !== 'ok' ? (
        <FailureNotice result={portfolio} />
      ) : portfolio.data.data.length === 0 ? (
        <Notice title="No customers yet">
          When a customer grants you access through your organization’s partnership, they appear
          here.
        </Notice>
      ) : (
        <>
          <section className="panel">
            <h2>
              Customers <span className="muted">{portfolio.data.data.length}</span>
            </h2>
            <p>
              <a href="/portfolio/export/customers">Download as CSV</a>
            </p>
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Customer</th>
                    <th scope="col">Microsoft 365</th>
                    <th scope="col">Licenses</th>
                    <th scope="col">Latest assessment</th>
                    <th scope="col">Renewals</th>
                    <th scope="col">
                      <span className="visually-hidden">Open</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {portfolio.data.data.map((row) => (
                    <tr key={row.customer.id}>
                      <td>
                        {row.customer.name}
                        <div className="muted">
                          for {row.partner.name}, until {formatDay(row.grant.validUntil)}
                        </div>
                      </td>
                      <td>
                        <Connection value={row.connection} />
                      </td>
                      <td>
                        <Licenses value={row.licenses} />
                      </td>
                      <td>
                        <Assessment row={row} />
                      </td>
                      <td>
                        <Renewals value={row.renewals} />
                      </td>
                      <td>
                        <form action={selectOrganization}>
                          <input type="hidden" name="organizationId" value={row.customer.id} />
                          <button type="submit">Open</button>
                        </form>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="muted">
              Savings are estimates from each customer’s own assessment, never verified against a
              bill.
            </p>
          </section>

          <section className="panel">
            <h2>Renewals across customers</h2>
            {renewals.kind !== 'ok' ? (
              <FailureNotice result={renewals} />
            ) : renewals.data.data.length === 0 ? (
              <p className="muted">
                No renewals to show. Only customers that let you see subscriptions and renewals
                appear here.
              </p>
            ) : (
              <>
                <p>
                  <a href="/portfolio/export/renewals">Download as CSV</a>
                </p>
                <div className="table-scroll">
                  <table>
                    <thead>
                      <tr>
                        <th scope="col">Customer</th>
                        <th scope="col">Product</th>
                        <th scope="col">Where it stands</th>
                        <th scope="col">Decide by</th>
                        <th scope="col">Monthly cost</th>
                      </tr>
                    </thead>
                    <tbody>
                      {renewals.data.data.map((r) => (
                        <tr key={`${r.customer.id}-${r.subscriptionId}`}>
                          <td>{r.customer.name}</td>
                          <td>
                            {r.skuPartNumber}
                            <div className="muted">{r.totalLicenses} licenses</div>
                          </td>
                          <td>{STAGES[r.stage]}</td>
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
                            {r.monthlyCost ? formatMoney(r.monthlyCost, r.currency) : 'No price'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </section>
        </>
      )}
    </AppShell>
  );
}
