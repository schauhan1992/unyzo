import type { Metadata } from 'next';
import { PageHero, Placeholder } from '@/components/ui';

export const metadata: Metadata = {
  title: 'Privacy',
  description: 'Unyzo privacy policy (draft placeholder).',
};

// TODO(owner): replace with the privacy policy reviewed by your legal adviser.
export default function PrivacyPage() {
  return (
    <>
      <PageHero eyebrow="Legal" title="Privacy policy" />
      <section className="section" style={{ paddingTop: 0 }}>
        <div className="container prose">
          <Placeholder>
            This page is a draft outline, not legal text. The final privacy policy will be published
            here before launch.
          </Placeholder>
          <h2>What the policy will cover</h2>
          <ul>
            <li>Who we are and how to contact us</li>
            <li>The data Unyzo reads from Microsoft 365, and why</li>
            <li>Where data is stored and for how long</li>
            <li>Who processes data on our behalf</li>
            <li>Your rights, and how to exercise them</li>
            <li>Cookies used on this website</li>
          </ul>
          <h2>This website</h2>
          <p>
            This website doesn&rsquo;t use analytics or advertising cookies. It stores only your
            light or dark theme choice in your browser.
          </p>
        </div>
      </section>
    </>
  );
}
