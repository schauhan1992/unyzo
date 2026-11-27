'use client';

import { type CSSProperties, useEffect, useRef, useState } from 'react';

/**
 * An illustrative assessment, animated as it comes into view. Every figure here is sample data and
 * the card says so: no real customer's numbers.
 */
const POTENTIAL = 37800;
const REALIZABLE = 14200;

const FINDINGS = [
  { rule: 'OPT-003', title: 'Disabled accounts still licensed', count: '9 users', tag: 'Review' },
  { rule: 'OPT-001', title: 'Paid seats nobody holds', count: '22 seats', tag: 'At renewal' },
  {
    rule: 'OPT-009',
    title: 'Premium plan used only for mail',
    count: '31 users',
    tag: 'Check first',
  },
];

const rupees = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  maximumFractionDigits: 0,
});

export function SavingsCard() {
  const ref = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [value, setValue] = useState(0);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    if (!('IntersectionObserver' in window)) {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { threshold: 0.3 },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!visible) return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setValue(POTENTIAL);
      return;
    }
    let frame = 0;
    const start = performance.now();
    const duration = 1600;
    const tick = (now: number) => {
      const progress = Math.min((now - start) / duration, 1);
      const eased = 1 - Math.pow(1 - progress, 3);
      setValue(Math.round(POTENTIAL * eased));
      if (progress < 1) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [visible]);

  return (
    <div
      ref={ref}
      className={`savings-card${visible ? ' is-in' : ''}`}
      role="group"
      aria-label="Illustrative example of an Unyzo assessment"
    >
      <div className="savings-card-head">
        <span className="pill pill-muted">Illustrative example</span>
        <span className="savings-card-tenant">Sample tenant · 485 users</span>
      </div>
      <p className="savings-label">Potential savings found, per month</p>
      <p className="savings-value" aria-live="off">
        <span className="sr-only">{rupees.format(POTENTIAL)}</span>
        <span aria-hidden="true">{rupees.format(value)}</span>
      </p>
      <div className="savings-bars">
        <div className="bar-row">
          <span>Potential</span>
          <span className="bar">
            <span className="bar-fill bar-potential" style={{ '--w': '100%' } as CSSProperties} />
          </span>
          <span className="bar-amount">{rupees.format(POTENTIAL)}</span>
        </div>
        <div className="bar-row">
          <span>Realizable this term</span>
          <span className="bar">
            <span
              className="bar-fill bar-realizable"
              style={{ '--w': `${Math.round((REALIZABLE / POTENTIAL) * 100)}%` } as CSSProperties}
            />
          </span>
          <span className="bar-amount">{rupees.format(REALIZABLE)}</span>
        </div>
      </div>
      <ul className="findings">
        {FINDINGS.map((finding, index) => (
          <li key={finding.rule} style={{ '--i': index } as CSSProperties}>
            <span className="finding-rule">{finding.rule}</span>
            <span className="finding-title">{finding.title}</span>
            <span className="finding-count">{finding.count}</span>
            <span className={`pill pill-${finding.tag === 'Review' ? 'ok' : 'warn'}`}>
              {finding.tag}
            </span>
          </li>
        ))}
      </ul>
      <p className="savings-note">Estimated from list prices until you add your real bills.</p>
    </div>
  );
}
