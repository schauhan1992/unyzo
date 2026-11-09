import Link from 'next/link';
import { redirect } from 'next/navigation';
import { AppShell } from '@/components/app-shell';
import { InventoryState } from '@/components/inventory-state';
import { FailureNotice, Notice } from '@/components/states';
import {
  apiRequest,
  loadSession,
  primaryConnection,
  type CommercialSubscription,
  type Commitment,
  type Connection,
  type CurrentOrganization,
  type PriceBookEntry,
  type SubscriptionList,
} from '@/lib/api';
import { addPrice, removePrice, saveTerms } from '@/lib/commercial-actions';

const COMMITMENTS: Record<Commitment, string> = {
  MONTHLY: 'Monthly',
  ANNUAL: 'Annual',
  TRIENNIAL: 'Three years',
};

const RESULTS: Record<string, string> = {
  'terms-saved': 'The terms were saved.',
  'price-added': 'The price was added.',
  'price-removed': 'The price was removed.',
};

const ERRORS: Record<string, string> = {
  VERSION_CONFLICT:
    'Someone else changed these terms first. They’re shown below: check and save again.',
  PRICE_EXISTS: 'That product already has a price from that date. Remove it first to replace it.',
  VALIDATION_FAILED:
    'Something in the form wasn’t valid. Prices need up to 4 decimal places, such as 1234.50.',
  PERMISSION_DENIED: 'Your role can’t change prices or terms.',
};

/**
 * A decimal string such as "12345.5000" shown as "12,345.50", by text alone: the amount never
 * becomes a JavaScript number (DON'T 16). Places beyond two are kept only when they aren't zero.
 */
function formatMoney(amount: string, currency: string): string {
  const [whole = '0', fraction = ''] = amount.split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const decimals = fraction.replace(/0+$/, '').padEnd(2, '0');
  return `${currency} ${grouped}.${decimals}`;
}

function formatDay(value: string): string {
  return new Date(`${value.slice(0, 10)}T00:00:00Z`).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

function TermsForm({
  connectionId,
  subscription,
}: {
  connectionId: string;
  subscription: CommercialSubscription;
}) {
  const terms = subscription.terms;
  return (
    <details>
      <summary>{terms ? 'Edit terms' : 'Add terms'}</summary>
      <form action={saveTerms} className="filters">
        <input type="hidden" name="connectionId" value={connectionId} />
        <input type="hidden" name="subscriptionId" value={subscription.subscriptionId} />
        <input type="hidden" name="version" value={terms?.version ?? ''} />
        <label>
          Commitment
          <select name="commitment" defaultValue={terms?.commitment ?? 'ANNUAL'}>
            {Object.entries(COMMITMENTS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Billed
          <select name="billingFrequency" defaultValue={terms?.billingFrequency ?? 'MONTHLY'}>
            {Object.entries(COMMITMENTS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Term ends
          <input type="date" name="termEnd" defaultValue={terms?.termEnd ?? ''} />
        </label>
        <label>
          Notice (days)
          <input
            type="number"
            name="noticeDays"
            min={0}
            max={365}
            defaultValue={terms?.noticeDays ?? 0}
          />
        </label>
        <button type="submit">Save terms</button>
      </form>
      <p className="muted">
        Leave the end date empty to use Microsoft’s renewal date. Notice is how many days before the
        end a change must be made.
      </p>
    </details>
  );
}

export default async function SubscriptionsPage({
  searchParams,
}: {
  searchParams: Promise<{ result?: string; error?: string }>;
}) {
  const { result, error } = await searchParams;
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

  const [organization, connections, priceBook] = await Promise.all([
    apiRequest<CurrentOrganization>('/v1/organizations/current', { organizationId }),
    apiRequest<{ data: Connection[] }>('/v1/connections', { organizationId }),
    apiRequest<{ currency: string; data: PriceBookEntry[] }>('/v1/price-book', { organizationId }),
  ]);
  if ([organization, connections, priceBook].some((r) => r.kind === 'unauthenticated')) {
    redirect('/sign-in');
  }
  const canEdit =
    organization.kind === 'ok' && organization.data.permissions.includes('renewal.manage');
  const connection =
    connections.kind === 'ok' ? primaryConnection(connections.data.data) : undefined;
  const list = connection
    ? await apiRequest<SubscriptionList>(`/v1/connections/${connection.id}/subscriptions`, {
        organizationId,
      })
    : null;
  if (list?.kind === 'unauthenticated') redirect('/sign-in');

  const products = new Map<string, string>();
  if (list?.kind === 'ok') {
    for (const s of list.data.data) products.set(s.skuId, s.skuPartNumber);
  }
  if (priceBook.kind === 'ok') {
    for (const p of priceBook.data.data) {
      if (!products.has(p.skuId)) products.set(p.skuId, p.skuPartNumber ?? p.skuId);
    }
  }

  return (
    <AppShell me={me} organizationId={organizationId}>
      <h1>Subscriptions</h1>
      <p className="subtitle">
        What your organization subscribes to, its contract terms, and what you pay per license.
      </p>
      {result && RESULTS[result] ? <Notice title="Saved">{RESULTS[result]}</Notice> : null}
      {error ? (
        <Notice title="That didn’t work" tone="warning">
          {ERRORS[error] ?? 'The change couldn’t be saved. Try again.'}
        </Notice>
      ) : null}

      {!connection ? (
        connections.kind === 'ok' ? (
          <Notice title="No Microsoft 365 tenant connected">
            Connect your tenant on the <Link href="/connections">Connections</Link> page to see its
            subscriptions.
          </Notice>
        ) : (
          <FailureNotice result={connections} />
        )
      ) : !list || list.kind !== 'ok' ? (
        list ? (
          <FailureNotice result={list} />
        ) : null
      ) : (
        <>
          <InventoryState connection={connection} syncedAt={list.data.syncedAt} noun="figures" />
          {list.data.subscriptions?.status === 'PERMISSION_MISSING' ? (
            <Notice title="Subscriptions need one more permission" tone="warning">
              Unyzo needs the read-only Organization.Read.All permission to read subscriptions and
              renewal dates. An administrator can add it to the Unyzo Inventory app, then choose
              Update permissions on the <Link href="/connections">Connections</Link> page.
            </Notice>
          ) : list.data.subscriptions?.status === 'UNAVAILABLE' ? (
            <Notice title="Microsoft didn’t provide subscriptions this time" tone="warning">
              They’ll be read again at the next sync.
            </Notice>
          ) : null}

          {list.data.data.length === 0 ? (
            list.data.subscriptions?.status === 'AVAILABLE' ? (
              <Notice title="No subscriptions found">
                Microsoft reported no subscriptions for this tenant.
              </Notice>
            ) : null
          ) : (
            <section className="panel">
              <h2>Subscriptions</h2>
              <p className="muted">
                Costs are estimates from your price book × licenses, not an invoice.
              </p>
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Product</th>
                      <th scope="col" className="numeric">
                        Licenses
                      </th>
                      <th scope="col">Term ends</th>
                      <th scope="col">Decide by</th>
                      <th scope="col" className="numeric">
                        Per month
                      </th>
                      <th scope="col">Terms</th>
                    </tr>
                  </thead>
                  <tbody>
                    {list.data.data.map((s) => (
                      <tr key={s.subscriptionId}>
                        <td>
                          <span className="mono">{s.skuPartNumber}</span>
                          <br />
                          <span className="muted">
                            {s.status}
                            {s.isTrial ? ' · trial' : ''}
                          </span>
                        </td>
                        <td className="numeric">{s.totalLicenses}</td>
                        <td>
                          {s.termEnd ? formatDay(s.termEnd) : 'Not known'}
                          <br />
                          <span className="muted">
                            {s.terms?.termEnd
                              ? 'from your terms'
                              : s.termEnd
                                ? 'from Microsoft'
                                : ''}
                          </span>
                        </td>
                        <td>{s.decideBy ? formatDay(s.decideBy) : '—'}</td>
                        <td className="numeric">
                          {s.monthlyCost && s.price ? (
                            <>
                              {formatMoney(s.monthlyCost, s.price.currency)}
                              <br />
                              <span className="muted">
                                {formatMoney(s.price.unitPriceMonthly, s.price.currency)} each
                              </span>
                            </>
                          ) : (
                            <span className="muted">No price</span>
                          )}
                        </td>
                        <td>
                          {s.terms
                            ? `${COMMITMENTS[s.terms.commitment]}, billed ${COMMITMENTS[
                                s.terms.billingFrequency
                              ].toLowerCase()}${s.terms.noticeDays ? `, ${s.terms.noticeDays} days’ notice` : ''}`
                            : 'Not entered'}
                          {canEdit ? (
                            <TermsForm connectionId={connection.id} subscription={s} />
                          ) : null}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}
        </>
      )}

      <section className="panel">
        <h2>Price book</h2>
        {priceBook.kind !== 'ok' ? (
          <FailureNotice result={priceBook} />
        ) : (
          <>
            <p className="muted">
              What you pay per license per month, in {priceBook.data.currency}, from a date until
              the next price for the same product.
            </p>
            {priceBook.data.data.length === 0 ? (
              <p>No prices yet.</p>
            ) : (
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Product</th>
                      <th scope="col">From</th>
                      <th scope="col" className="numeric">
                        Per license per month
                      </th>
                      {canEdit ? (
                        <th scope="col">
                          <span className="visually-hidden">Actions</span>
                        </th>
                      ) : null}
                    </tr>
                  </thead>
                  <tbody>
                    {priceBook.data.data.map((p) => (
                      <tr key={p.id}>
                        <td className="mono">{p.skuPartNumber ?? p.skuId}</td>
                        <td>{formatDay(p.effectiveFrom)}</td>
                        <td className="numeric">{formatMoney(p.unitPriceMonthly, p.currency)}</td>
                        {canEdit ? (
                          <td>
                            <form action={removePrice}>
                              <input type="hidden" name="entryId" value={p.id} />
                              <button type="submit">Remove</button>
                            </form>
                          </td>
                        ) : null}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {canEdit && products.size > 0 ? (
              <form action={addPrice} className="filters">
                <label>
                  Product
                  <select name="skuId" required>
                    {[...products].map(([skuId, name]) => (
                      <option key={skuId} value={skuId}>
                        {name}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Price per license per month ({priceBook.data.currency})
                  <input
                    name="unitPriceMonthly"
                    inputMode="decimal"
                    pattern="\d{1,10}(\.\d{1,4})?"
                    placeholder="1234.50"
                    required
                  />
                </label>
                <label>
                  From
                  <input type="date" name="effectiveFrom" required />
                </label>
                <button type="submit">Add price</button>
              </form>
            ) : null}
          </>
        )}
      </section>
    </AppShell>
  );
}
