import Link from 'next/link';
import type { ReconciliationItem } from '@/lib/api';
import { markReconciliation } from '@/lib/commercial-actions';
import { formatDate } from './inventory-state';

/** What each check means, and where it's fixed (ADR-028, D43). */
const CHECKS: Record<
  ReconciliationItem['check'],
  { title: string; fix: string; href: string | null }
> = {
  TERM_END_DIFFERS: {
    title: 'Term end differs from Microsoft',
    fix: 'Correct the term end, or confirm Microsoft’s date with your partner',
    href: '/subscriptions',
  },
  NO_TERMS: {
    title: 'No terms entered',
    fix: 'Enter the commitment and notice period, so the deadline is known',
    href: '/subscriptions',
  },
  REDUCTION_NOT_MADE: {
    title: 'Reduction not made yet',
    fix: 'Reduce the seats with Microsoft or your partner before renewal',
    href: null,
  },
  CANCELLATION_NOT_MADE: {
    title: 'Cancellation not made yet',
    fix: 'Cancel with Microsoft or your partner before renewal',
    href: null,
  },
  SEATS_DONT_ADD_UP: {
    title: 'Seats don’t add up',
    fix: 'Check the subscriptions for this license with Microsoft or your partner',
    href: '/subscriptions',
  },
  NEEDS_ATTENTION: {
    title: 'Needs attention in Microsoft',
    fix: 'Renew, pay or convert it in Microsoft before access is lost',
    href: null,
  },
  NO_PRICE: {
    title: 'No price',
    fix: 'Add the price, so costs and savings include it',
    href: '/subscriptions',
  },
  FREED_SEATS_STILL_BOUGHT: {
    title: 'Seats freed by changes, still bought',
    fix: 'Decide to reduce at renewal, or give the seats to someone',
    href: null,
  },
};

function MarkForm({ item }: { item: ReconciliationItem }) {
  return (
    <details>
      <summary>{item.mark ? 'Change the mark' : 'Mark it'}</summary>
      <form action={markReconciliation} className="filters">
        <input type="hidden" name="connectionId" value={item.connectionId} />
        <input type="hidden" name="key" value={item.key} />
        <input type="hidden" name="fingerprint" value={item.fingerprint} />
        <label>
          Mark
          <select name="mark" defaultValue={item.mark?.status ?? 'RESOLVED'}>
            <option value="RESOLVED">Resolved: fixed somewhere</option>
            <option value="EXPECTED">Expected: it’s fine as it is</option>
            {item.mark ? <option value="">Clear the mark</option> : null}
          </select>
        </label>
        <label>
          Note
          <input type="text" name="note" maxLength={1000} defaultValue={item.mark?.note ?? ''} />
        </label>
        <button type="submit">Save</button>
      </form>
    </details>
  );
}

/**
 * Where Microsoft and Unyzo's records disagree (UNY-035, ADR-028). Worked out each time the page
 * opens. Nothing here changes Microsoft 365.
 */
export function ReconciliationSection({
  items,
  canMark,
  showMarked,
}: {
  items: ReconciliationItem[];
  canMark: boolean;
  showMarked: boolean;
}) {
  const open = items.filter((i) => !i.mark);
  const shown = showMarked ? items : open;
  return (
    <section className="panel" id="reconciliation">
      <h2>
        Reconciliation <span className="muted">{open.length} open</span>
      </h2>
      <p>
        Where Microsoft and what’s recorded in Unyzo disagree. Worked out now from the latest sync;
        a mark lasts only while the figures stay the same.
      </p>
      {items.length > open.length ? (
        <p>
          {showMarked ? (
            <Link href="/renewals#reconciliation">Hide marked items</Link>
          ) : (
            <Link href="/renewals?marked=1#reconciliation">
              Show {items.length - open.length} marked
            </Link>
          )}
        </p>
      ) : null}
      {shown.length === 0 ? (
        <p className="muted">Nothing to reconcile.</p>
      ) : (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">Difference</th>
                <th scope="col">Microsoft</th>
                <th scope="col">Unyzo</th>
                <th scope="col">What to do</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((item) => {
                const check = CHECKS[item.check];
                return (
                  <tr key={`${item.connectionId}-${item.key}`}>
                    <td>
                      {check.title}
                      <div className="muted">{item.skuPartNumber ?? item.skuId}</div>
                    </td>
                    <td>{item.microsoft}</td>
                    <td>{item.unyzo}</td>
                    <td>
                      {check.href ? <Link href={check.href}>{check.fix}</Link> : check.fix}
                      {item.mark ? (
                        <div className="muted">
                          {item.mark.status === 'RESOLVED' ? 'Resolved' : 'Expected'} by{' '}
                          {item.mark.by?.displayName ?? 'someone'} on {formatDate(item.mark.at)}:{' '}
                          {item.mark.note}
                        </div>
                      ) : null}
                      {canMark ? <MarkForm item={item} /> : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
