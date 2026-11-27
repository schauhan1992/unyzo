import type { Recommendation } from './api';
import { formatDay, formatMoney } from './format';

/** What each rule looks for, in plain words (PRD section 7). Shared by Optimize and the report. */
export const RULES: Record<string, { title: string; about: string }> = {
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
  'OPT-005': {
    title: 'Bigger plan than needed',
    about:
      'Users whose plan’s premium features are all turned off, so a smaller plan would give them the same. Unyzo can’t see whether they need those features: check before changing.',
  },
  'OPT-006': {
    title: 'Renewals coming up',
    about:
      'Subscriptions renewing within 90 days, or whose notice deadline is within 30. Decide what to keep before the deadline, or the term renews as it is.',
  },
  'OPT-007': {
    title: 'Duplicate subscriptions',
    about:
      'More than one subscription for the same product. Merging them depends on their end dates and prices, so this is for review.',
  },
  'OPT-009': {
    title: 'Premium plan used only for mail',
    about:
      'Users on a premium plan whose usage report shows only mail, or mail and Teams. A smaller plan may do, but the report can’t see desktop Office apps or security features: check with the user first.',
  },
  'OPT-008': {
    title: 'Not enough evidence',
    about: 'Where activity data is missing, Unyzo says so instead of guessing.',
  },
};

/** Each blocking reason, as something a person can act on. */
export const BLOCKING: Record<string, string> = {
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
  CHECK_PREMIUM_FEATURES:
    'Check the user doesn’t need the premium features listed, such as advanced security or compliance, before moving them to the smaller plan.',
  DECIDE_BY_NOTICE_DEADLINE:
    'Changes have to reach Microsoft or your partner before the notice deadline.',
  CHECK_WHAT_REPORTS_CANNOT_SEE:
    'Usage reports can’t see desktop Office apps, Defender, Intune, Conditional Access, retention or legal hold. Check none of them is needed before moving to the smaller plan.',
  CHECK_COTERMINATION_AND_PRICING:
    'Check whether the subscriptions end on the same date and at the same price before merging them.',
};

export const REASONS: Record<string, string> = {
  PERMISSION_MISSING: 'Unyzo doesn’t have the Reports.Read.All permission yet.',
  CONCEALED: 'Your tenant hides user names in usage reports.',
  UNAVAILABLE: 'Microsoft didn’t provide the usage report in the last sync.',
  NOT_READ: 'The last sync was before Unyzo read activity. Sync again.',
  STALE_REPORT: 'The usage report is more than a week old.',
  NOT_IN_REPORT: 'These licensed users weren’t in the usage report.',
};

export const STATUS: Record<Recommendation['status'], string> = {
  NEW: 'New',
  REVIEW: 'In review',
  APPROVED: 'Approved',
  REJECTED: 'Rejected',
  APPLIED: 'Done',
};

/** Who or what a recommendation is about. */
export function targetName(r: Recommendation): string {
  return (
    r.user?.displayName ??
    r.user?.userPrincipalName ??
    r.sku?.skuPartNumber ??
    r.evidence.find((e) => e.label === 'Product')?.value ??
    'Your tenant'
  );
}

/** What can be saved, and when, in words that don't overstate it (ADR-020, DON'T 06). */
export function savingsText(r: Recommendation): string | null {
  if (r.billingRealization === null) return null;
  if (r.billingRealization === 'UNCONFIRMED') {
    return r.potentialMonthly === null
      ? 'Possible saving unknown: a plan involved has no price in the price book.'
      : `Possible saving ${formatMoney(r.potentialMonthly, r.currency)} a month, if someone confirms the smaller plan is enough. Not counted in the totals.`;
  }
  if (r.billingRealization === 'NONE') {
    if (r.ruleCode === 'OPT-005') {
      return 'No separate saving: this user’s licenses are already counted as inactive.';
    }
    if (r.ruleCode === 'OPT-006' || r.ruleCode === 'OPT-007') {
      return 'No saving is estimated: this is for review.';
    }
    return 'No saving: no license is freed.';
  }
  const unpriced =
    r.unpricedLicenses > 0
      ? ` ${r.unpricedLicenses} ${r.unpricedLicenses === 1 ? 'license has' : 'licenses have'} no price in the price book.`
      : '';
  if (r.potentialMonthly === null) return `Estimated saving unknown.${unpriced}`;
  const when =
    r.billingRealization === 'NOW'
      ? 'from the next bill (monthly terms)'
      : r.billingRealization === 'AT_RENEWAL' && r.realizationDate
        ? `only from ${formatDay(r.realizationDate)}, when the committed term ends`
        : 'once the subscription’s terms are entered on the Subscriptions page';
  return `Estimated saving ${formatMoney(r.potentialMonthly, r.currency)} a month, ${when}.${unpriced}`;
}
