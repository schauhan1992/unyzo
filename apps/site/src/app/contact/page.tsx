import type { Metadata } from 'next';
import { icons } from '@/components/icons';
import { PageHero, Placeholder } from '@/components/ui';

export const metadata: Metadata = {
  title: 'Request a demo',
  description: 'Request a demo of Unyzo for your organization or your MSP practice.',
};

export default function ContactPage() {
  return (
    <>
      <PageHero
        eyebrow="Request a demo"
        title={
          <>
            See Unyzo on <span className="gradient-text">your own tenant</span>
          </>
        }
      >
        <p>
          Tell us a little about your organization. We&rsquo;ll show you what a read-only assessment
          finds, and answer your security team&rsquo;s questions.
        </p>
      </PageHero>

      <section className="section" style={{ paddingTop: 0 }} aria-label="Demo request form">
        <div className="container narrow">
          <div className="card reveal" style={{ padding: 'clamp(20px, 4vw, 40px)' }}>
            {/*
              TODO(owner): this form has no backend yet. Choose one:
              1. A mailto: link to a sales address you provide, or
              2. A form handler (an API route, or a form service) that stores or emails requests.
              Until then the submit button stays disabled so no request is silently lost.
            */}
            <form className="form" aria-describedby="form-status">
              <div className="form-row">
                <div className="field">
                  <label htmlFor="name">Full name</label>
                  <input id="name" name="name" type="text" autoComplete="name" required />
                </div>
                <div className="field">
                  <label htmlFor="email">Work email</label>
                  <input
                    id="email"
                    name="email"
                    type="email"
                    autoComplete="email"
                    placeholder="name@company.com"
                    required
                  />
                </div>
              </div>
              <div className="form-row">
                <div className="field">
                  <label htmlFor="company">Company</label>
                  <input
                    id="company"
                    name="company"
                    type="text"
                    autoComplete="organization"
                    required
                  />
                </div>
                <div className="field">
                  <label htmlFor="type">You are</label>
                  <select id="type" name="type" defaultValue="">
                    <option value="" disabled>
                      Choose one
                    </option>
                    <option>A business using Microsoft 365</option>
                    <option>A Microsoft partner or MSP</option>
                    <option>Interested in Migration Studio</option>
                    <option>Something else</option>
                  </select>
                </div>
              </div>
              <div className="field">
                <label htmlFor="users">Number of Microsoft 365 users</label>
                <select id="users" name="users" defaultValue="">
                  <option value="" disabled>
                    Choose a range
                  </option>
                  <option>Under 50</option>
                  <option>50 to 250</option>
                  <option>250 to 1,000</option>
                  <option>Over 1,000</option>
                  <option>Across several customers</option>
                </select>
              </div>
              <div className="field">
                <label htmlFor="message">What would you like to see?</label>
                <textarea
                  id="message"
                  name="message"
                  aria-describedby="message-hint"
                  placeholder="We renew our Microsoft 365 subscriptions in March and want to know what we can cut."
                />
                <span className="hint" id="message-hint">
                  Optional. Please don&rsquo;t include passwords or other secrets.
                </span>
              </div>
              <div id="form-status">
                <Placeholder>
                  This form isn&rsquo;t connected yet, so it can&rsquo;t send. Requests will be
                  enabled before launch.
                </Placeholder>
              </div>
              <div>
                <button type="submit" className="button button-primary" disabled>
                  Request a demo
                  {icons.arrow}
                </button>
              </div>
            </form>
          </div>
        </div>
      </section>
    </>
  );
}
