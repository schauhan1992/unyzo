'use server';

import { redirect } from 'next/navigation';
import { apiSend, errorCodeOf, loadSession } from './api';

/** The organization from the session, or back to sign-in. */
async function organizationOrRedirect(): Promise<string> {
  const session = await loadSession();
  if (session.kind === 'unauthenticated') redirect('/sign-in');
  const organizationId = session.kind === 'ok' ? session.data.organizationId : null;
  if (!organizationId) redirect('/subscriptions?error=failed');
  return organizationId;
}

function text(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === 'string' ? value.trim() : '';
}

const done = (status: number, body: unknown, result: string) =>
  redirect(
    status >= 200 && status < 300
      ? `/subscriptions?result=${result}`
      : `/subscriptions?error=${errorCodeOf(body) ?? 'failed'}`,
  );

/** Saves a subscription's terms. The version read with the form guards against a lost update. */
export async function saveTerms(form: FormData): Promise<void> {
  const organizationId = await organizationOrRedirect();
  const connectionId = text(form, 'connectionId');
  const subscriptionId = text(form, 'subscriptionId');
  const version = text(form, 'version');
  const result = await apiSend(
    `/v1/connections/${encodeURIComponent(connectionId)}/subscriptions/${encodeURIComponent(subscriptionId)}/terms`,
    {
      method: 'PUT',
      organizationId,
      body: {
        commitment: text(form, 'commitment'),
        billingFrequency: text(form, 'billingFrequency'),
        termEnd: text(form, 'termEnd') || null,
        noticeDays: Number.parseInt(text(form, 'noticeDays') || '0', 10),
        version: version ? Number.parseInt(version, 10) : null,
      },
    },
  );
  done(result.status, result.body, 'terms-saved');
}

/** Adds a price. The amount stays the text that was typed: it is never parsed as a number here. */
export async function addPrice(form: FormData): Promise<void> {
  const organizationId = await organizationOrRedirect();
  const result = await apiSend('/v1/price-book', {
    method: 'POST',
    organizationId,
    body: {
      skuId: text(form, 'skuId'),
      unitPriceMonthly: text(form, 'unitPriceMonthly'),
      effectiveFrom: text(form, 'effectiveFrom'),
    },
  });
  done(result.status, result.body, 'price-added');
}

export async function removePrice(form: FormData): Promise<void> {
  const organizationId = await organizationOrRedirect();
  const result = await apiSend(`/v1/price-book/${encodeURIComponent(text(form, 'entryId'))}`, {
    method: 'DELETE',
    organizationId,
  });
  done(result.status, result.body, 'price-removed');
}

const RENEWAL_CHOICES = new Set(['RENEW', 'REDUCE', 'CANCEL']);

/**
 * Records what the organization plans at renewal (D14), from the version shown. A record for people:
 * nothing changes Microsoft 365. Returns to the Renewals page.
 */
export async function saveRenewalDecision(form: FormData): Promise<void> {
  const session = await loadSession();
  if (session.kind === 'unauthenticated') redirect('/sign-in');
  const organizationId = session.kind === 'ok' ? session.data.organizationId : null;
  const decision = text(form, 'decision');
  if (!organizationId || !RENEWAL_CHOICES.has(decision)) redirect('/renewals?error=failed');
  const version = text(form, 'version');
  const keep = text(form, 'targetLicenses');
  const note = text(form, 'note');
  const result = await apiSend(
    `/v1/connections/${encodeURIComponent(text(form, 'connectionId'))}/subscriptions/${encodeURIComponent(text(form, 'subscriptionId'))}/renewal-decision`,
    {
      method: 'PUT',
      organizationId,
      body: {
        decision,
        targetLicenses: decision === 'REDUCE' && /^\d{1,7}$/.test(keep) ? Number(keep) : null,
        ...(note ? { note } : {}),
        version: version ? Number.parseInt(version, 10) : null,
      },
    },
  );
  redirect(
    result.status === 200
      ? '/renewals?result=decision-saved'
      : `/renewals?error=${errorCodeOf(result.body) ?? 'failed'}`,
  );
}

/**
 * Marks a reconciliation item Resolved or Expected, with a note, or clears its mark (ADR-028). The
 * figures shown go with it, so a mark never covers figures nobody saw. Changes nothing in Microsoft.
 */
export async function markReconciliation(form: FormData): Promise<void> {
  const session = await loadSession();
  if (session.kind === 'unauthenticated') redirect('/sign-in');
  const organizationId = session.kind === 'ok' ? session.data.organizationId : null;
  if (!organizationId) redirect('/renewals?error=failed');
  const mark = text(form, 'mark');
  const result = await apiSend('/v1/reconciliation/marks', {
    method: 'PUT',
    organizationId,
    body: {
      connectionId: text(form, 'connectionId'),
      key: text(form, 'key'),
      fingerprint: text(form, 'fingerprint'),
      mark: mark === 'RESOLVED' || mark === 'EXPECTED' ? mark : null,
      note: text(form, 'note') || null,
    },
  });
  redirect(
    result.status === 200
      ? '/renewals?result=marked#reconciliation'
      : `/renewals?error=${errorCodeOf(result.body) ?? 'failed'}#reconciliation`,
  );
}
