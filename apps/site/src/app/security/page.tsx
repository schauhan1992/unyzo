import type { Metadata } from 'next';
import type { CSSProperties } from 'react';
import { icons, type IconName } from '@/components/icons';
import { CtaBand, PageHero } from '@/components/ui';

export const metadata: Metadata = {
  title: 'Security and trust',
  description:
    'How Unyzo protects your Microsoft 365 tenant: read-only access, tenant isolation, a full audit trail, secrets in a vault, and no change without approval.',
};

const PRINCIPLES: { icon: IconName; title: string; body: string }[] = [
  {
    icon: 'eye',
    title: 'Read-only by default',
    body: 'Unyzo connects through a Microsoft app that you consent to, with read permissions only. It can see your licenses and usage. It cannot change them.',
  },
  {
    icon: 'layers',
    title: 'Every organization isolated',
    body: 'Each customer’s data is separated at the database, enforced by row-level security, not only by application code. Tests check that one organization can never read another’s.',
  },
  {
    icon: 'list',
    title: 'A full audit trail',
    body: 'Connections, syncs, reviews, approvals and exports are recorded with who did what and when. The trail is append-only.',
  },
  {
    icon: 'key',
    title: 'No plaintext secrets',
    body: 'Credentials live in Azure Key Vault, never in the database, code or logs.',
  },
  {
    icon: 'secure',
    title: 'Nothing changed without approval',
    body: 'Write access will be a separate consent you give on purpose. Every change is a dry run first, then needs a person to approve it, and is checked against Microsoft afterwards.',
  },
  {
    icon: 'ai',
    title: 'AI that asks first',
    body: 'Planned AI features are read-only by default, see only data you’ve authorized, and need explicit permission and approval for anything sensitive.',
  },
];

const PERMISSIONS = [
  ['Read licenses, subscriptions and users', 'Inventory and optimization', 'Read'],
  ['Read usage reports', 'Inactive users and plan sizing', 'Read'],
  [
    'Assign or remove licenses',
    'Approved license changes (in development)',
    'Write, separate consent',
  ],
];

export default function SecurityPage() {
  return (
    <>
      <PageHero
        eyebrow="Security and trust"
        title={
          <>
            Built to be trusted with <span className="gradient-text">your tenant</span>
          </>
        }
      >
        <p>
          Unyzo looks at your Microsoft 365 tenant, it doesn&rsquo;t take it over. These are the
          rules the product is built on.
        </p>
      </PageHero>

      <section className="section" style={{ paddingTop: 0 }} aria-label="Security principles">
        <div className="container grid grid-3">
          {PRINCIPLES.map((principle, index) => (
            <div
              key={principle.title}
              className="card card-hover reveal"
              style={{ '--d': index % 3 } as CSSProperties}
            >
              <span className="icon-tile" style={{ marginBottom: 16 }}>
                {icons[principle.icon]}
              </span>
              <h3>{principle.title}</h3>
              <p>{principle.body}</p>
            </div>
          ))}
        </div>
      </section>

      <section className="section section-alt" aria-labelledby="permissions-title">
        <div className="container">
          <div className="section-heading reveal">
            <p className="eyebrow">Least privilege</p>
            <h2 id="permissions-title">Only the permissions each capability needs</h2>
            <p className="lead">
              You see every Microsoft permission before you consent, and why it&rsquo;s needed.
            </p>
          </div>
          <div className="table-wrap reveal">
            <table>
              <caption className="sr-only">Microsoft permissions by capability</caption>
              <thead>
                <tr>
                  <th scope="col">What Unyzo does</th>
                  <th scope="col">Used for</th>
                  <th scope="col">Access</th>
                </tr>
              </thead>
              <tbody>
                {PERMISSIONS.map(([what, why, access]) => (
                  <tr key={what}>
                    <td>{what}</td>
                    <td>{why}</td>
                    <td>
                      <span className={`pill ${access === 'Read' ? 'pill-ok' : 'pill-warn'}`}>
                        {access}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      <section className="section" aria-labelledby="engineering-title">
        <div className="container split">
          <div className="reveal">
            <p className="eyebrow">Engineering guardrails</p>
            <h2 id="engineering-title">Careful by design</h2>
            <p className="lead" style={{ marginTop: 16 }}>
              Microsoft&rsquo;s APIs throttle and sometimes fail. Unyzo is built to handle that
              without guessing.
            </p>
          </div>
          <ul className="check-list reveal" style={{ '--d': 2 } as CSSProperties}>
            {[
              'Every write can run only once, even if it’s retried',
              'After an unknown failure, Unyzo reads Microsoft’s state before trying again',
              'A license that comes from a group is never removed from the user directly',
              'Recommendations say when evidence is missing, instead of guessing',
              'Success is never simulated: a change counts only when Microsoft shows it',
            ].map((item) => (
              <li key={item}>
                {icons.check}
                <span>{item}</span>
              </li>
            ))}
          </ul>
        </div>
      </section>

      <section className="section" style={{ paddingTop: 0 }} aria-labelledby="certifications-title">
        <div className="container narrow">
          <h2 id="certifications-title" className="sr-only">
            Certifications
          </h2>
          <div className="placeholder-note reveal" role="note">
            <strong>Certifications.</strong> Unyzo doesn&rsquo;t hold security certifications such
            as ISO 27001 or SOC 2 yet. We&rsquo;ll list them here once they&rsquo;re achieved. For a
            security questionnaire, contact us.
          </div>
        </div>
      </section>

      <CtaBand
        title="Questions from your security team?"
        body="We’ll walk them through the permissions, data handling and audit trail."
      />
    </>
  );
}
