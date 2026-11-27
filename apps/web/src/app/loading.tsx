import { BrandMark } from '@/components/icons';

/**
 * A shimmering outline of the page while it loads, inside the same frame as the real page, so the
 * sidebar stays put and the shape arrives before the data.
 */
export default function Loading() {
  return (
    <div className="app">
      <aside className="sidebar" aria-hidden="true">
        <span className="brand">
          <BrandMark />
          Unyzo
        </span>
        {Array.from({ length: 8 }, (_, index) => (
          <span key={index} className="skeleton skeleton-nav" />
        ))}
      </aside>
      <div className="content">
        <main aria-busy="true">
          <p role="status" className="visually-hidden">
            Loading…
          </p>
          <span className="skeleton skeleton-title" />
          <span className="skeleton skeleton-line" />
          <div className="skeleton-grid">
            <span className="skeleton skeleton-card" />
            <span className="skeleton skeleton-card" />
            <span className="skeleton skeleton-card" />
            <span className="skeleton skeleton-card" />
          </div>
          <span className="skeleton skeleton-panel" />
        </main>
      </div>
    </div>
  );
}
