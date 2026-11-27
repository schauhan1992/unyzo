'use client';

import { icons } from './icons';

/**
 * Switches between light and dark and remembers the choice. The theme script in the root layout
 * applies it before the first paint, so the page never flashes the wrong theme. The icon shown is
 * chosen in CSS from `data-theme`, so the server and client render the same markup.
 */
export function ThemeToggle() {
  function toggle() {
    const root = document.documentElement;
    const next = root.dataset.theme === 'dark' ? 'light' : 'dark';
    root.dataset.theme = next;
    try {
      localStorage.setItem('unyzo-theme', next);
    } catch {
      // Storage can be blocked. The theme still changes for this visit.
    }
  }

  return (
    <button
      type="button"
      className="icon-button theme-toggle"
      onClick={toggle}
      aria-label="Switch between light and dark theme"
    >
      <span className="theme-icon-light">{icons.moon}</span>
      <span className="theme-icon-dark">{icons.sun}</span>
    </button>
  );
}
