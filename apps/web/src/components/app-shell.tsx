import Link from 'next/link';
import type { ReactNode } from 'react';
import type { Me } from '@/lib/api';
import { selectOrganization, signOut } from '@/lib/actions';
import { formatDay } from '@/lib/format';
import { BrandMark, icons } from './icons';
import { NavLinks, ShellFrame, type NavItem } from './nav';

const WORKSPACE: NavItem[] = [
  { href: '/', label: 'Overview', icon: 'overview' },
  { href: '/licenses', label: 'Licenses', icon: 'licenses' },
  { href: '/users', label: 'Users', icon: 'users' },
  { href: '/subscriptions', label: 'Subscriptions', icon: 'subscriptions' },
  { href: '/renewals', label: 'Renewals', icon: 'renewals' },
  { href: '/optimize', label: 'Optimize', icon: 'optimize' },
  { href: '/changes', label: 'Changes', icon: 'changes' },
  { href: '/leavers', label: 'Leavers', icon: 'users' },
];

const ADMIN: NavItem[] = [
  { href: '/connections', label: 'Connections', icon: 'connections' },
  { href: '/partners', label: 'Partners', icon: 'partners' },
  { href: '/audit', label: 'Audit log', icon: 'audit' },
];

/** Shown to anyone a customer granted access, through a partner (ADR-025). */
const PARTNER: NavItem[] = [{ href: '/portfolio', label: 'Portfolio', icon: 'partners' }];

const PLATFORM: NavItem[] = [
  { href: '/platform/feature-flags', label: 'Feature flags', icon: 'flags' },
  { href: '/platform/optimization', label: 'Platform defaults', icon: 'settings' },
];

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const letters = parts.length > 1 ? [parts[0], parts[parts.length - 1]] : parts;
  return letters.map((part) => part?.[0]?.toUpperCase() ?? '').join('') || '?';
}

function Brand() {
  return (
    <Link href="/" className="brand">
      <BrandMark />
      Unyzo
    </Link>
  );
}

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
  const organizationName =
    me.memberships.find((m) => m.organizationId === organizationId)?.organizationName ??
    acting?.organizationName;
  // A partner's staff don't manage a customer's partners (D28).
  const admin = acting ? ADMIN.filter((item) => item.href !== '/partners') : ADMIN;
  const choices = me.memberships.length + me.grants.length;
  const sidebar = (
    <aside className="sidebar" id="sidebar">
      <Brand />
      <p className="nav-section">Workspace</p>
      <NavLinks items={WORKSPACE} label="Main" />
      {me.grants.length > 0 ? (
        <>
          <p className="nav-section">Customers</p>
          <NavLinks items={PARTNER} label="Customers" />
        </>
      ) : null}
      <p className="nav-section">Administration</p>
      <NavLinks items={admin} label="Administration" />
      {me.platformPermissions.includes('platform.feature.manage') ? (
        <>
          <p className="nav-section">Platform</p>
          <NavLinks items={PLATFORM} label="Platform" />
        </>
      ) : null}
      <div className="sidebar-footer">
        {choices > 1 ? (
          <form action={selectOrganization} className="inline-form">
            <label htmlFor="organizationId" className="visually-hidden">
              Organization
            </label>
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
        <div className="user-chip">
          <span className="avatar" aria-hidden="true">
            {initials(me.user.displayName)}
          </span>
          <span className="user-name">
            {me.user.displayName}
            {organizationName ? <span className="org-name">{organizationName}</span> : null}
          </span>
        </div>
        <form action={signOut}>
          <button type="submit" className="sign-out">
            {icons.signOut}
            Sign out
          </button>
        </form>
      </div>
    </aside>
  );

  return (
    <>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <ShellFrame brand={<Brand />} sidebar={sidebar}>
        {acting ? (
          <p className="acting-banner" role="status">
            You’re working for <strong>{acting.organizationName}</strong> through{' '}
            {acting.partnerOrganizationName}’s access, until {formatDay(acting.validUntil)}. You can
            only do what they granted, and everything you do is recorded in their audit log.
          </p>
        ) : null}
        <main id="main">{children}</main>
      </ShellFrame>
    </>
  );
}
