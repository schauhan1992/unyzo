import Link from 'next/link';
import { BrandMark } from './brand-mark';

const COLUMNS = [
  {
    title: 'Product',
    links: [
      { href: '/platform', label: 'Platform' },
      { href: '/platform#optimize', label: 'License optimization' },
      { href: '/platform#migrate', label: 'Migration Studio' },
      { href: '/pricing', label: 'Pricing' },
    ],
  },
  {
    title: 'Company',
    links: [
      { href: '/security', label: 'Security and trust' },
      { href: '/partners', label: 'Partners and MSPs' },
      { href: '/contact', label: 'Request a demo' },
    ],
  },
  {
    title: 'Legal',
    links: [
      { href: '/privacy', label: 'Privacy' },
      { href: '/terms', label: 'Terms' },
    ],
  },
];

export function Footer() {
  return (
    <footer className="site-footer">
      <div className="container footer-grid">
        <div className="footer-brand">
          <Link href="/" className="brand" aria-label="Unyzo home">
            <BrandMark id="footer" />
            <span>Unyzo</span>
          </Link>
          <p>Manage, automate, secure and optimize your IT workspace from one platform.</p>
        </div>
        {COLUMNS.map((column) => (
          <nav key={column.title} aria-label={column.title} className="footer-column">
            <h2>{column.title}</h2>
            <ul>
              {column.links.map((link) => (
                <li key={link.href}>
                  <Link href={link.href}>{link.label}</Link>
                </li>
              ))}
            </ul>
          </nav>
        ))}
      </div>
      <div className="container footer-bottom">
        <p>© {new Date().getFullYear()} Unyzo. All rights reserved.</p>
        <p>
          Microsoft 365, Entra ID and related names are trademarks of Microsoft. Unyzo is not
          affiliated with or endorsed by Microsoft.
        </p>
      </div>
    </footer>
  );
}
