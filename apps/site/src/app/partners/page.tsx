import type { Metadata } from 'next';
import type { CSSProperties } from 'react';
import { icons, type IconName } from '@/components/icons';
import { CtaBand, PageHero } from '@/components/ui';

export const metadata: Metadata = {
  title: 'Partners and MSPs',
  description:
    'Unyzo for Microsoft CSP partners and MSPs: customer portfolios, delegated access the customer controls, and approved license changes.',
};

const CAPABILITIES: { icon: IconName; title: string; body: string }[] = [
  {
    icon: 'msp',
    title: 'One portfolio',
    body: 'Every customer that has granted you access: connection health, licenses, the latest assessment and renewals due, soonest first.',
  },
  {
    icon: 'key',
    title: 'Access the customer controls',
    body: 'The customer approves your organization, then grants named technicians specific actions, for a set time. They can revoke at any moment.',
  },
  {
    icon: 'secure',
    title: 'Changes with approval',
    body: 'Remove or assign licenses from a reviewed recommendation: a dry run, an approval, one write, then a check against Microsoft.',
  },
  {
    icon: 'insights',
    title: 'Reports your customers trust',
    body: 'Signed-off assessment reports that separate potential from realizable savings, ready for a quarterly review.',
  },
  {
    icon: 'calendar',
    title: 'Renewals across customers',
    body: 'Notice deadlines for every granted customer in one list, so no term renews unreviewed.',
  },
  {
    icon: 'layers',
    title: 'Strict separation',
    body: 'You only ever see data a customer has granted. Two partners serving the same customer never see each other’s work.',
  },
];

const HIERARCHY = [
  { title: 'Unyzo platform', body: 'Runs the service' },
  { title: 'Partner organization', body: 'Your MSP or CSP practice' },
  { title: 'Customer organization', body: 'Grants and revokes your access' },
  { title: 'Customer tenants', body: 'Only those explicitly authorized' },
];

export default function PartnersPage() {
  return (
    <>
      <PageHero
        eyebrow="For partners and MSPs"
        title={
          <>
            Run every customer tenant <span className="gradient-text">from one place</span>
          </>
        }
      >
        <p>
          For Microsoft CSP partners, resellers and MSPs. Find license waste across your customers,
          bring them evidence, and make approved changes, only as far as each customer allows.
        </p>
        <p style={{ marginTop: 16 }}>
          <span className="pill pill-info">In development</span>
        </p>
      </PageHero>

      <section className="section" style={{ paddingTop: 0 }} aria-label="Partner capabilities">
        <div className="container grid grid-3">
          {CAPABILITIES.map((capability, index) => (
            <div
              key={capability.title}
              className="card card-hover reveal"
              style={{ '--d': index % 3 } as CSSProperties}
            >
              <span className="icon-tile" style={{ marginBottom: 16 }}>
                {icons[capability.icon]}
              </span>
              <h3>{capability.title}</h3>
              <p>{capability.body}</p>
            </div>
          ))}
        </div>
      </section>

      <section className="section section-alt" aria-labelledby="model-title">
        <div className="container split">
          <div className="reveal">
            <p className="eyebrow">How access works</p>
            <h2 id="model-title">The customer stays in control</h2>
            <p className="lead" style={{ marginTop: 16 }}>
              A partner never owns a customer&rsquo;s data and nothing is inherited. Direct
              customers can use Unyzo without a partner, and customers don&rsquo;t need to buy
              licenses from you to use it.
            </p>
          </div>
          <ol className="steps-vertical reveal" style={{ '--d': 2 } as CSSProperties}>
            {HIERARCHY.map((level, index) => (
              <li key={level.title} className="card" style={{ marginLeft: `${index * 16}px` }}>
                <h3>{level.title}</h3>
                <p>{level.body}</p>
              </li>
            ))}
          </ol>
        </div>
      </section>

      <section className="section" aria-labelledby="pilot-title">
        <div className="container narrow">
          <div className="section-heading center reveal">
            <p className="eyebrow">Partner programme</p>
            <h2 id="pilot-title">Become a pilot partner</h2>
            <p className="lead">
              We&rsquo;re working with a small number of partners while the MSP module is built.
              Tell us about your practice and the customers you serve.
            </p>
          </div>
        </div>
      </section>

      <CtaBand
        title="Bring evidence to your next customer review"
        body="Talk to us about the partner pilot and pricing for MSPs."
      />
    </>
  );
}
