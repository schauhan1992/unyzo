import Link from 'next/link';
import type { ReactNode } from 'react';
import type { Status } from '@/lib/content';
import { icons } from './icons';

export function StatusBadge({ status }: { status: Status }) {
  const tone =
    status === 'Early access'
      ? 'ok'
      : status === 'In development'
        ? 'info'
        : status === 'Coming soon'
          ? 'warn'
          : 'muted';
  return <span className={`pill pill-${tone}`}>{status}</span>;
}

/** A page's opening section, used on every page except home. */
export function PageHero({
  eyebrow,
  title,
  children,
}: {
  eyebrow: string;
  title: ReactNode;
  children?: ReactNode;
}) {
  return (
    <section className="page-hero">
      <div className="hero-glow" aria-hidden="true" />
      <div className="container narrow">
        <p className="eyebrow">{eyebrow}</p>
        <h1>{title}</h1>
        {children ? <div className="lead">{children}</div> : null}
      </div>
    </section>
  );
}

export function SectionHeading({
  eyebrow,
  title,
  children,
  id,
}: {
  eyebrow?: string;
  title: ReactNode;
  children?: ReactNode;
  id?: string;
}) {
  return (
    <div className="section-heading reveal">
      {eyebrow ? <p className="eyebrow">{eyebrow}</p> : null}
      <h2 id={id}>{title}</h2>
      {children ? <p className="lead">{children}</p> : null}
    </div>
  );
}

export function ArrowLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Link href={href} className="arrow-link">
      {children}
      {icons.arrow}
    </Link>
  );
}

export function CtaBand({
  title = 'See what your Microsoft 365 licenses are really costing you',
  body = 'Connect a tenant read-only and get an explainable assessment. Nothing in Microsoft 365 changes.',
}: {
  title?: string;
  body?: string;
}) {
  return (
    <section className="section">
      <div className="container">
        <div className="cta-band reveal">
          <div className="cta-band-glow" aria-hidden="true" />
          <h2>{title}</h2>
          <p>{body}</p>
          <div className="button-row">
            <Link href="/contact" className="button button-light">
              Request a demo
              {icons.arrow}
            </Link>
            <Link href="/security" className="button button-ghost-light">
              How we keep it safe
            </Link>
          </div>
        </div>
      </div>
    </section>
  );
}

/** Marks content the owner still has to supply. Visible on purpose. */
export function Placeholder({ children }: { children: ReactNode }) {
  return (
    <div className="placeholder-note" role="note">
      <strong>Placeholder.</strong> {children}
    </div>
  );
}
