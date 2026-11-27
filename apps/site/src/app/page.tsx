import type { CSSProperties } from 'react';
import Link from 'next/link';
import { icons } from '@/components/icons';
import { SavingsCard } from '@/components/savings-card';
import { ArrowLink, CtaBand, SectionHeading, StatusBadge } from '@/components/ui';
import { INTEGRATIONS, MODULES } from '@/lib/content';

const STEPS = [
  {
    title: 'Connect',
    body: 'Approve read-only access to your Microsoft 365 tenant. No passwords shared, nothing changed.',
  },
  {
    title: 'Sync',
    body: 'Unyzo reads licenses, subscriptions, users and usage, and keeps them current.',
  },
  {
    title: 'Assess',
    body: 'Explainable rules find unused seats, inactive users, oversized plans and renewals due.',
  },
  {
    title: 'Review',
    body: 'Your team checks each finding, approves or rejects it, and every decision is recorded.',
  },
  {
    title: 'Save',
    body: 'Act before renewals with savings you can actually realize, in a signed-off report.',
  },
];

const AUDIENCES = [
  {
    title: 'Businesses',
    body: 'Run IT with a small team. See every license, who uses it and what it costs.',
  },
  {
    title: 'IT administrators',
    body: 'Less repetitive work. Evidence for every recommendation, not guesses.',
  },
  {
    title: 'Owners and CFOs',
    body: 'Control software spend with numbers that respect your contracts and terms.',
  },
  {
    title: 'Microsoft partners and MSPs',
    body: 'Manage customer tenants from one place, only as far as each customer allows.',
  },
];

export default function HomePage() {
  return (
    <>
      <section className="hero">
        <div className="hero-bg" aria-hidden="true">
          <span className="blob blob-1" />
          <span className="blob blob-2" />
          <span className="blob blob-3" />
        </div>
        <div className="container hero-grid">
          <div className="hero-copy">
            <Link href="/platform#optimize" className="announce">
              <span className="pill">Early access</span>
              License optimization for Microsoft 365
            </Link>
            <h1>
              Manage, optimize and secure your IT workspace{' '}
              <span className="gradient-text">from one platform</span>
            </h1>
            <p className="lead">
              Unyzo starts with Microsoft 365. It connects read-only, finds the licenses you pay for
              but don&rsquo;t use, and shows the savings you can actually realize, with the evidence
              behind each one.
            </p>
            <div className="button-row">
              <Link href="/contact" className="button button-primary">
                Request a demo
                {icons.arrow}
              </Link>
              <a href="#how-it-works" className="button button-secondary">
                See how it works
              </a>
            </div>
            <ul className="hero-points">
              <li>
                {icons.check}
                Read-only access
              </li>
              <li>
                {icons.check}
                Every finding explained
              </li>
              <li>
                {icons.check}
                Nothing changed without approval
              </li>
            </ul>
          </div>
          <div className="hero-visual">
            <SavingsCard />
          </div>
        </div>
      </section>

      <section className="trust-strip" aria-label="How Unyzo treats your tenant">
        <div className="container">
          <ul>
            <li>
              {icons.eye}
              Read-only Microsoft access
            </li>
            <li>
              {icons.layers}
              Each organization isolated
            </li>
            <li>
              {icons.list}
              Full audit trail
            </li>
            <li>
              {icons.key}
              Secrets kept in a vault
            </li>
          </ul>
        </div>
      </section>

      <section className="section" aria-labelledby="how-it-works">
        <div className="container">
          <SectionHeading
            eyebrow="How it works"
            title="From connection to savings in five steps"
            id="how-it-works"
          >
            A clear path from what you own to what you can stop paying for, with a person approving
            every decision.
          </SectionHeading>
          <ol className="steps reveal">
            {STEPS.map((step, index) => (
              <li key={step.title} className="step" style={{ '--i': index } as CSSProperties}>
                <span className="step-number" aria-hidden="true">
                  {index + 1}
                </span>
                <h3>{step.title}</h3>
                <p>{step.body}</p>
              </li>
            ))}
          </ol>
        </div>
      </section>

      <section className="section section-alt" aria-labelledby="honest-savings">
        <div className="container split">
          <div className="reveal">
            <p className="eyebrow">Savings you can trust</p>
            <h2 id="honest-savings">Potential is not the same as realizable</h2>
            <p className="lead" style={{ marginTop: 16 }}>
              Removing a license doesn&rsquo;t always lower the bill. Annual and three-year terms
              usually can&rsquo;t shrink until they renew. Unyzo shows both numbers, tells you when
              each saving becomes real, and never calls a figure verified without your actual bills.
            </p>
            <div style={{ marginTop: 24 }}>
              <ArrowLink href="/platform#optimize">How the rules work</ArrowLink>
            </div>
          </div>
          <div className="compare reveal" style={{ '--d': 2 } as CSSProperties}>
            <div className="compare-row">
              <strong>Potential savings</strong>
              <span className="pill pill-muted">Everything found</span>
              <p>Every unused or oversized license, priced from list or your own prices.</p>
            </div>
            <div className="compare-row highlight">
              <strong>Realizable savings</strong>
              <span className="pill pill-ok">What you can act on</span>
              <p>
                What you can actually stop paying, and when, given each subscription&rsquo;s term
                and notice deadline.
              </p>
            </div>
            <div className="compare-row">
              <strong>Verified savings</strong>
              <span className="pill pill-warn">Needs your bills</span>
              <p>
                Only claimed once real invoices confirm the change. Until then, it says estimated.
              </p>
            </div>
          </div>
        </div>
      </section>

      <section className="section" aria-labelledby="platform">
        <div className="container">
          <SectionHeading
            eyebrow="The platform"
            title="One platform, built module by module"
            id="platform"
          >
            Optimize and Manage are in early access today. The rest of the platform follows, each
            module labelled with where it stands.
          </SectionHeading>
          <div className="grid grid-4">
            {MODULES.map((mod, index) => (
              <Link
                key={mod.slug}
                href={`/platform#${mod.slug}`}
                className="card card-hover module-card reveal"
                style={{ '--d': index % 4 } as CSSProperties}
              >
                <div className="card-head">
                  <span
                    className={`icon-tile${mod.status === 'Early access' ? ' icon-tile-gradient' : ''}`}
                  >
                    {icons[mod.icon]}
                  </span>
                  <StatusBadge status={mod.status} />
                </div>
                <h3>Unyzo {mod.name}</h3>
                <p>{mod.short}</p>
              </Link>
            ))}
          </div>
        </div>
      </section>

      <section className="section section-alt" aria-labelledby="who">
        <div className="container">
          <SectionHeading
            eyebrow="Who it's for"
            title="For the people who run and pay for IT"
            id="who"
          />
          <div className="grid grid-4">
            {AUDIENCES.map((audience, index) => (
              <div
                key={audience.title}
                className="card reveal"
                style={{ '--d': index } as CSSProperties}
              >
                <h3>{audience.title}</h3>
                <p>{audience.body}</p>
              </div>
            ))}
          </div>
          <div className="reveal" style={{ marginTop: 28 }}>
            <ArrowLink href="/partners">Unyzo for partners and MSPs</ArrowLink>
          </div>
        </div>
      </section>

      <section className="section" aria-labelledby="integrations">
        <div className="container">
          <SectionHeading
            eyebrow="Integrations"
            title="Microsoft first, then the rest of your stack"
            id="integrations"
          />
          <ol className="roadmap">
            {INTEGRATIONS.map((integration, index) => (
              <li
                key={integration.name}
                className="reveal"
                style={{ '--d': index } as CSSProperties}
              >
                <span className="step-label">Step {index + 1}</span>
                <h3>{integration.name}</h3>
                <p>{integration.scope}</p>
                <span className={`pill ${index === 0 ? 'pill-ok' : 'pill-muted'}`}>
                  {integration.status}
                </span>
              </li>
            ))}
          </ol>
          <p className="fine-print">
            What each integration can do depends on what the vendor&rsquo;s API, licensing and
            partner access allow.
          </p>
        </div>
      </section>

      <CtaBand />
    </>
  );
}
