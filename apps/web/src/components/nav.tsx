'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useState, type ReactNode } from 'react';
import { icons, type IconName } from './icons';

export interface NavItem {
  href: string;
  label: string;
  icon: IconName;
}

function isCurrent(pathname: string, href: string): boolean {
  return href === '/' ? pathname === '/' : pathname === href || pathname.startsWith(`${href}/`);
}

/** The sidebar's links, with the current page marked for the eye and for screen readers. */
export function NavLinks({ items, label }: { items: NavItem[]; label: string }) {
  const pathname = usePathname();
  return (
    <nav aria-label={label} className="nav-links">
      {items.map((item) => (
        <Link
          key={item.href}
          href={item.href}
          className="nav-link"
          aria-current={isCurrent(pathname, item.href) ? 'page' : undefined}
        >
          {icons[item.icon]}
          <span>{item.label}</span>
        </Link>
      ))}
    </nav>
  );
}

/**
 * The page frame. On a narrow screen the sidebar becomes a drawer, opened from the top bar and
 * closed by Escape, the scrim, or moving to another page.
 */
export function ShellFrame({
  brand,
  sidebar,
  children,
}: {
  brand: ReactNode;
  sidebar: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const pathname = usePathname();

  useEffect(() => {
    setOpen(false);
  }, [pathname]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  return (
    <div className="app" data-menu={open ? 'open' : 'closed'}>
      <header className="mobile-bar">
        {brand}
        <button
          type="button"
          aria-expanded={open}
          aria-controls="sidebar"
          onClick={() => setOpen((value) => !value)}
        >
          {open ? icons.close : icons.menu}
          <span className="visually-hidden">{open ? 'Close menu' : 'Open menu'}</span>
        </button>
      </header>
      {sidebar}
      {open ? <div className="scrim" aria-hidden="true" onClick={() => setOpen(false)} /> : null}
      <div className="content">{children}</div>
    </div>
  );
}
