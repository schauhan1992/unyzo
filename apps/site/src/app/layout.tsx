import type { Metadata, Viewport } from 'next';
import Script from 'next/script';
import { Geist, Geist_Mono } from 'next/font/google';
import type { ReactNode } from 'react';
import { Footer } from '@/components/footer';
import { Header } from '@/components/header';
import { RevealObserver } from '@/components/reveal-observer';
import './globals.css';

const geist = Geist({ subsets: ['latin'], variable: '--font-geist', display: 'swap' });
const geistMono = Geist_Mono({
  subsets: ['latin'],
  variable: '--font-geist-mono',
  display: 'swap',
});

export const metadata: Metadata = {
  title: {
    default: 'Unyzo · Manage, optimize and secure your IT workspace',
    template: '%s · Unyzo',
  },
  description:
    'Unyzo connects to Microsoft 365 read-only, finds license waste with explainable rules, and shows savings you can actually realize. Built for businesses, Microsoft partners and MSPs.',
};

export const viewport: Viewport = {
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#fbfbfe' },
    { media: '(prefers-color-scheme: dark)', color: '#07081a' },
  ],
};

/**
 * Runs before the first paint: applies the saved theme (or the system's), and allows the scroll
 * reveal animations only when the visitor hasn't asked for reduced motion.
 */
const BOOT_SCRIPT = `(function(){var d=document.documentElement;var t=null;try{t=localStorage.getItem('unyzo-theme')}catch(e){}if(t!=='light'&&t!=='dark'){t=matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'}d.dataset.theme=t;if(!matchMedia('(prefers-reduced-motion: reduce)').matches){d.dataset.motion='ok'}})();`;

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`${geist.variable} ${geistMono.variable}`} suppressHydrationWarning>
      <body>
        <Script id="unyzo-boot" strategy="beforeInteractive">
          {BOOT_SCRIPT}
        </Script>
        <a href="#main" className="skip-link">
          Skip to content
        </a>
        <Header />
        <main id="main" tabIndex={-1}>
          {children}
        </main>
        <Footer />
        <RevealObserver />
      </body>
    </html>
  );
}
