import type { Metadata } from 'next';
import { PageHero, Placeholder } from '@/components/ui';

export const metadata: Metadata = {
  title: 'Terms',
  description: 'Unyzo terms of service (draft placeholder).',
};

// TODO(owner): replace with the terms of service reviewed by your legal adviser.
export default function TermsPage() {
  return (
    <>
      <PageHero eyebrow="Legal" title="Terms of service" />
      <section className="section" style={{ paddingTop: 0 }}>
        <div className="container prose">
          <Placeholder>
            This page is a draft outline, not legal text. The final terms of service will be
            published here before launch.
          </Placeholder>
          <h2>What the terms will cover</h2>
          <ul>
            <li>Who can use Unyzo, and the accounts involved</li>
            <li>Subscriptions, billing and renewals</li>
            <li>Acceptable use</li>
            <li>Customer data, and the permissions you grant</li>
            <li>Partner and MSP access on behalf of customers</li>
            <li>Service availability, liability and termination</li>
          </ul>
        </div>
      </section>
    </>
  );
}
