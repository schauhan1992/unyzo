'use client';

import { icons } from '@/components/icons';

export default function ErrorPage({ reset }: { error: Error; reset: () => void }) {
  return (
    <main>
      <section className="notice notice-warning" role="alert">
        <span className="notice-icon">{icons.warning}</span>
        <div className="notice-body">
          <h2>Something went wrong</h2>
          <p>This page didn&apos;t load. Nothing was changed.</p>
          <button type="button" onClick={reset}>
            Try again
          </button>
        </div>
      </section>
    </main>
  );
}
