import type { Metadata } from 'next';
import type { CSSProperties, ReactNode } from 'react';
import { icons } from '@/components/icons';
import { CtaBand, PageHero, StatusBadge } from '@/components/ui';
import { MODULES, RULES, type Module } from '@/lib/content';

export const metadata: Metadata = {
  title: 'Platform',
  description:
    'Unyzo modules for Microsoft 365: license optimization, management, MSP portfolios and Migration Studio, with each module’s status shown plainly.',
};

function moduleBySlug(slug: string): Module {
  const found = MODULES.find((mod) => mod.slug === slug);
  if (!found) throw new Error(`Unknown module ${slug}`);
  return found;
}

function ModuleSection({
  slug,
  title,
  lead,
  children,
}: {
  slug: string;
  title: string;
  lead: ReactNode;
  children: ReactNode;
}) {
  const mod = moduleBySlug(slug);
  return (
    <section id={slug} className="module-section" aria-labelledby={`${slug}-title`}>
      <div className="reveal">
        <div className="module-title">
          <span className="icon-tile icon-tile-gradient">{icons[mod.icon]}</span>
          <StatusBadge status={mod.status} />
        </div>
        <p className="eyebrow">Unyzo {mod.name}</p>
        <h2 id={`${slug}-title`}>{title}</h2>
        <p className="lead" style={{ marginTop: 16 }}>
          {lead}
        </p>
      </div>
      <div className="reveal" style={{ '--d': 2 } as CSSProperties}>
        {children}
      </div>
    </section>
  );
}

function Checks({ items }: { items: string[] }) {
  return (
    <ul className="check-list">
      {items.map((item) => (
        <li key={item}>
          {icons.check}
          <span>{item}</span>
        </li>
      ))}
    </ul>
  );
}

const MIGRATION_PATHS = [
  ['Microsoft 365', 'Microsoft 365, Google Workspace, Zoho Mail'],
  ['Google Workspace', 'Microsoft 365, Google Workspace'],
  ['Zoho Mail', 'Microsoft 365, Google Workspace'],
  ['IMAP email', 'Microsoft 365, Google Workspace'],
  ['Exchange Server', 'Microsoft 365'],
  ['File servers, Google Drive, Dropbox', 'SharePoint and OneDrive'],
];

const PLANNED = ['automate', 'secure', 'insights', 'helpdesk', 'backup', 'connect'];

const PLANNED_DETAIL: Record<string, string[]> = {
  automate: [
    'Onboarding and offboarding with manager approval',
    'Guest and temporary access that expires on a date',
    'Renewal and mailbox capacity alerts',
  ],
  secure: [
    'Users without MFA and privileged accounts',
    'Unexpected admin changes and configuration drift',
    'SPF, DKIM and DMARC monitoring',
  ],
  insights: [
    'Scheduled and on-demand management reports',
    'An AI assistant that is read-only by default',
    'Sensitive actions only with permission and approval',
  ],
  helpdesk: ['Employee IT and license requests', 'Manager and admin approvals', 'Full history'],
  backup: ['Backup and recovery integrations', 'Alerts when a backup fails'],
  connect: [
    'Google Workspace, then Adobe, Autodesk and Zoho',
    'Sophos, Acronis, Veeam, Dropbox and others',
    'Depends on each vendor’s API and access',
  ],
};

export default function PlatformPage() {
  return (
    <>
      <PageHero
        eyebrow="Platform"
        title={
          <>
            Every module, and <span className="gradient-text">exactly where it stands</span>
          </>
        }
      >
        <p>
          Unyzo is one platform built in modules, starting with Microsoft 365. Each module below
          says whether it&rsquo;s in early access, in development or planned.
        </p>
      </PageHero>

      <div className="container">
        <ModuleSection
          slug="optimize"
          title="License optimization you can explain"
          lead="Nine rules look for license waste across your tenant. Each finding shows the users, the evidence and what to check before acting, and says plainly when there isn't enough data."
        >
          <ul className="rule-list">
            {RULES.map(([code, title]) => (
              <li key={code}>
                <span className="finding-rule">{code}</span>
                {title}
              </li>
            ))}
          </ul>
          <Checks
            items={[
              'Potential and realizable savings, kept apart',
              'Annual and three-year NCE terms respected',
              'Review and approval for every recommendation',
              'Signed-off assessment report and CSV exports',
            ]}
          />
        </ModuleSection>

        <ModuleSection
          slug="manage"
          title="See every license, user and renewal"
          lead="Unyzo syncs your Microsoft 365 licenses, subscriptions, users, assignments and usage, and keeps the inventory current. Administration from Unyzo itself is on the roadmap."
        >
          <div className="card">
            <h3>In early access</h3>
            <Checks
              items={[
                'Licenses, subscriptions and who holds what',
                'Direct and group-based assignments told apart',
                'Renewals and notice deadlines',
                'Activity from Microsoft usage reports',
                'Exports for finance and audit',
              ]}
            />
          </div>
          <div className="card" style={{ marginTop: 16 }}>
            <h3>Planned</h3>
            <p>
              Users, groups, shared mailboxes, bulk changes, storage, domains and service health,
              each one only with the permission it needs.
            </p>
          </div>
        </ModuleSection>

        <ModuleSection
          slug="msp"
          title="Customer portfolios with permission built in"
          lead="Partners see each customer that has granted them access, and nothing else. Customers choose who, what and for how long, and can revoke at any moment."
        >
          <Checks
            items={[
              'Customer approves the partner, then grants named staff specific actions',
              'Portfolio of customers, renewals and assessment totals',
              'License changes as a dry run, then an approval, then one write',
              'Every change checked against Microsoft afterwards',
              'Partners never see each other’s work',
            ]}
          />
        </ModuleSection>

        <ModuleSection
          slug="migrate"
          title="Migration Studio"
          lead="A paid add-on for moving mail and files into Microsoft 365 and Google Workspace, with every batch verified item by item. Not built yet: these are the paths we plan to support."
        >
          <div className="table-wrap">
            <table>
              <caption className="sr-only">Planned migration paths</caption>
              <thead>
                <tr>
                  <th scope="col">From</th>
                  <th scope="col">To</th>
                </tr>
              </thead>
              <tbody>
                {MIGRATION_PATHS.map(([from, to]) => (
                  <tr key={from}>
                    <td>{from}</td>
                    <td>{to}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <ol className="flow" style={{ marginTop: 16 }} aria-label="Planned migration steps">
            {[
              'Preflight',
              'Mapping',
              'Pilot',
              'Batches',
              'Incremental sync',
              'Cutover',
              'Reconcile and sign off',
            ].map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ol>
        </ModuleSection>
      </div>

      <section className="section section-alt" aria-labelledby="roadmap-title">
        <div className="container">
          <div className="section-heading reveal">
            <p className="eyebrow">On the roadmap</p>
            <h2 id="roadmap-title">What comes next</h2>
            <p className="lead">
              Planned modules, not available today. Order and scope may change as we learn from
              early customers.
            </p>
          </div>
          <div className="grid grid-3">
            {PLANNED.map((slug, index) => {
              const mod = moduleBySlug(slug);
              return (
                <div
                  key={slug}
                  id={slug}
                  className="card card-hover reveal"
                  style={{ '--d': index % 3 } as CSSProperties}
                >
                  <div className="card-head">
                    <span className="icon-tile">{icons[mod.icon]}</span>
                    <StatusBadge status={mod.status} />
                  </div>
                  <h3>Unyzo {mod.name}</h3>
                  <p>{mod.short}</p>
                  <Checks items={PLANNED_DETAIL[slug] ?? []} />
                </div>
              );
            })}
          </div>
        </div>
      </section>

      <CtaBand />
    </>
  );
}
