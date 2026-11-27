import type { Metadata } from 'next';
import type { CSSProperties } from 'react';
import Link from 'next/link';
import { icons } from '@/components/icons';
import { CtaBand, PageHero, Placeholder } from '@/components/ui';

export const metadata: Metadata = {
  title: 'Pricing',
  description: 'Unyzo plans for businesses, enterprises and MSPs. Prices to be confirmed.',
};

/**
 * Plan names and contents follow the Master Product Plan, section 10.
 * TODO(owner): the plan's prices are unvalidated proposals. Add confirmed prices here; until then
 * every plan shows "Price to be confirmed".
 */
const PLANS = [
  {
    name: 'Free',
    for: 'Try Unyzo on one tenant',
    features: ['License and user inventory', 'Limited reports'],
  },
  {
    name: 'Business',
    for: 'Small and mid-sized businesses',
    features: ['Everything in Free', 'Administration and license management', 'Exports'],
  },
  {
    name: 'Professional',
    for: 'Teams serious about cost and control',
    features: [
      'Everything in Business',
      'License optimization and savings review',
      'Automation and security, as they launch',
    ],
    featured: true,
  },
  {
    name: 'Enterprise',
    for: 'Larger organizations',
    features: [
      'Everything in Professional',
      'Advanced governance and compliance',
      'AI features, as they launch',
    ],
  },
  {
    name: 'MSP',
    for: 'Partners managing customer tenants',
    features: ['Multi-customer management', 'Delegated access per customer', 'Portfolio reports'],
  },
  {
    name: 'Migration',
    for: 'One-time projects',
    features: ['Priced per user or per project', 'Verified migration with sign-off', 'Coming soon'],
  },
];

const FAQ = [
  {
    q: 'Does Unyzo change anything in my Microsoft 365 tenant?',
    a: 'No. Unyzo connects read-only. License changes, when they arrive, need a separate consent from you and a person’s approval for each change.',
  },
  {
    q: 'Do I have to buy licenses from a particular partner?',
    a: 'No. Unyzo is independent of any reseller. You can use it directly, or through any partner you choose.',
  },
  {
    q: 'How do you work out savings?',
    a: 'From list prices, or your own prices if you add them. Savings stay estimated until real bills confirm them, and Unyzo shows when each saving can actually be realized under your subscription terms.',
  },
  {
    q: 'When will prices be confirmed?',
    a: 'Before general availability. Early access customers hear first. Contact us to join.',
  },
];

export default function PricingPage() {
  return (
    <>
      <PageHero
        eyebrow="Pricing"
        title={
          <>
            Plans that grow <span className="gradient-text">with your IT</span>
          </>
        }
      >
        <p>Start with inventory and optimization. Add modules as they launch.</p>
      </PageHero>

      <section className="section" style={{ paddingTop: 0 }} aria-label="Plans">
        <div className="container">
          <div style={{ marginBottom: 24 }}>
            <Placeholder>
              Prices are being finalized and will be confirmed before general availability. The
              plans below show what each one is designed to include.
            </Placeholder>
          </div>
          <div className="pricing-grid">
            {PLANS.map((plan, index) => (
              <div
                key={plan.name}
                className={`card card-hover price-card reveal${plan.featured ? ' featured' : ''}`}
                style={{ '--d': index % 3 } as CSSProperties}
              >
                <div className="card-head" style={{ marginBottom: 0 }}>
                  <h2 style={{ fontSize: '1.25rem' }}>{plan.name}</h2>
                  {plan.featured ? <span className="pill pill-info">Recommended</span> : null}
                </div>
                <p>{plan.for}</p>
                <p className="price">Price to be confirmed</p>
                <ul className="check-list">
                  {plan.features.map((feature) => (
                    <li key={feature}>
                      {icons.check}
                      <span>{feature}</span>
                    </li>
                  ))}
                </ul>
                <Link
                  href="/contact"
                  className={`button ${plan.featured ? 'button-primary' : 'button-secondary'}`}
                >
                  Talk to us
                </Link>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="section section-alt" aria-labelledby="faq-title">
        <div className="container narrow">
          <div className="section-heading center reveal">
            <h2 id="faq-title">Questions</h2>
          </div>
          <div className="faq reveal">
            {FAQ.map((item) => (
              <details key={item.q}>
                <summary>{item.q}</summary>
                <p>{item.a}</p>
              </details>
            ))}
          </div>
        </div>
      </section>

      <CtaBand />
    </>
  );
}
