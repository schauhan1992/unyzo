import Link from 'next/link';
import type { ReactNode } from 'react';
import type { Me } from '@/lib/api';
import { selectOrganization, signOut } from '@/lib/actions';

export function AppShell({
  me,
  organizationId,
  children,
}: {
  me: Me;
  organizationId: string | null;
  children: ReactNode;
}) {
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
          <Link href="/audit">Audit log</Link>
          {me.platformPermissions.includes('platform.feature.manage') ? (
            <>
              <Link href="/platform/feature-flags">Feature flags</Link>
              <Link href="/platform/optimization">Platform defaults</Link>
            </>
          ) : null}
        </nav>
        <div className="topbar-end">
          {me.memberships.length > 1 ? (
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
      <main id="main">{children}</main>
    </>
  );
}
