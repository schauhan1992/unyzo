import Link from 'next/link';
import { PageHero } from '@/components/ui';

export default function NotFound() {
  return (
    <PageHero eyebrow="Page not found" title="We couldn’t find that page">
      <p>It may have moved, or the link may be mistyped.</p>
      <p style={{ marginTop: 28 }}>
        <Link href="/" className="button button-primary">
          Back to home
        </Link>
      </p>
    </PageHero>
  );
}
