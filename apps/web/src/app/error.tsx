'use client';

export default function ErrorPage({ reset }: { error: Error; reset: () => void }) {
  return (
    <main>
      <section className="notice notice-warning" role="alert">
        <h2>Something went wrong</h2>
        <p>This page didn&apos;t load. Nothing was changed.</p>
        <button type="button" onClick={reset}>
          Try again
        </button>
      </section>
    </main>
  );
}
