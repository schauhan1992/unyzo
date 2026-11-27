'use client';

import { useEffect, useRef, useState } from 'react';

/**
 * A whole number that counts up to its value when it first appears. The real value is rendered on
 * the server and read by screen readers; the count is decoration, skipped for reduced motion.
 */
export function CountUp({ value, durationMs = 900 }: { value: number; durationMs?: number }) {
  const [shown, setShown] = useState(value);
  const started = useRef(false);

  useEffect(() => {
    if (started.current || value <= 0) return;
    started.current = true;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    let frame = 0;
    const start = performance.now();
    const tick = (now: number) => {
      const progress = Math.min(1, (now - start) / durationMs);
      const eased = 1 - Math.pow(1 - progress, 3);
      setShown(Math.round(value * eased));
      if (progress < 1) frame = requestAnimationFrame(tick);
    };
    setShown(0);
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [value, durationMs]);

  return (
    <>
      <span aria-hidden="true">{shown.toLocaleString('en-GB')}</span>
      <span className="visually-hidden">{value.toLocaleString('en-GB')}</span>
    </>
  );
}
