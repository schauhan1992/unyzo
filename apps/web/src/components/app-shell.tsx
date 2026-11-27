import Link from 'next/link';
import type { ReactNode } from 'react';
import type { Me } from '@/lib/api';
import { selectOrganization, signOut } from '@/lib/actions';
import { formatDay } from '@/lib/format';

export function AppShell({
  me,
  organizationId,
  children,
}: {
  me: Me;
  organizationId: string | null;
  children: ReactNode;
}) {
  // Acting for a customer through a partner's grant (ADR-024): said on every page.
  const acting = me.grants.find((g) => g.organizationId === organizationId);
  const choices = me.memberships.length + me.grants.length;
  return (
    <>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="topbar">
        <strong className="brand">Unyzo</strong>
        <nav aria-label="Main">
          <Link href="/">Overview</Link>
          <Link href="/licenses">Licenses</Link>
          <Link href="/users">Users</Link>
          <Link href="/subscriptions">Subscriptions</Link>
          <Link href="/renewals">Renewals</Link>
          <Link href="/optimize">Optimize</Link>
          <Link href="/connections">Connections</Link>
          {acting ? null : <Link href="/partners">Partners</Link>}
          <Link href="/audit">Audit log</Link>
          {me.platformPermissions.includes('platform.feature.manage') ? (
            <>
              <Link href="/platform/feature-flags">Feature flags</Link>
              <Link href="/platform/optimization">Platform defaults</Link>
            </>
          ) : null}
        </nav>
        <div className="topbar-end">
          {choices > 1 ? (
            <form action={selectOrganization} className="inline-form">
              <label htmlFor="organizationId">Organization</label>
              <select
                id="organizationId"
                name="organizationId"
                defaultValue={organizationId ?? undefined}
              >
                {me.memberships.map((membership) => (
                  <option key={membership.organizationId} value={membership.organizationId}>
                    {membership.organizationName}
                  </option>
                ))}
                {me.grants.length > 0 ? (
                  <optgroup label="Customers">
                    {me.grants.map((grant) => (
                      <option key={grant.organizationId} value={grant.organizationId}>
                        {grant.organizationName} (for {grant.partnerOrganizationName})
                      </option>
                    ))}
                  </optgroup>
                ) : null}
              </select>
              <button type="submit">Switch</button>
            </form>
          ) : null}
          <span className="user-name">{me.user.displayName}</span>
          <form action={signOut}>
            <button type="submit">Sign out</button>
          </form>
        </div>
      </header>
      {acting ? (
        <p className="acting-banner" role="status">
          You’re working for <strong>{acting.organizationName}</strong> through{' '}
          {acting.partnerOrganizationName}’s access, until {formatDay(acting.validUntil)}. You can
          only do what they granted, and everything you do is recorded in their audit log.
        </p>
      ) : null}
      <main id="main">{children}</main>
    </>
  );
}
