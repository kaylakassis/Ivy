// /integrations - what Ivy talks to. Keep the list honest: only
// list integrations that work today. Square + PayPal had a feature
// flag here but the UX is not finished, so leaving the cards in - even
// gated - was inviting someone to flip the flag without auditing first.
// When those providers are truly shipping, add them back explicitly.
import React from 'react';
import { Link } from 'react-router-dom';
import { Icons } from '../../components/Icons.jsx';
import MarketingShell, { SimpleNav, SimpleFooter } from './MarketingShell.jsx';
import { TRIAL_DAYS } from '../../lib/pricing.js';
import { usePageMeta, siteUrl } from '../../lib/pageMeta.js';
import { useSiteMotion } from './site/motion.js';

const LIVE = [
  { name: 'Stripe',           icon: 'Dollar',   sub: 'Clients pay with cards, Apple Pay, Google Pay, Link, Amazon Pay, Cash App Pay, ACH bank debit, and buy now, pay later with Klarna, Affirm and Afterpay, wherever Stripe offers them. Card on file, auto-charged deposits, no-show fees & tips. Your money, your account.' },
  { name: 'In-person checkout', icon: 'Phone',  sub: 'Ring up in-person sales from your phone: show a QR code and the client pays on theirs - Apple Pay, Google Pay, or card. Cash logging built in.' },
  { name: 'Video meetings',   icon: 'Camera',   sub: 'Virtual bookings auto-mint a private video room - or drop in your own link.' },
  // Calendars: only what works today. Two-way sync with Google and the
  // subscription link for Apple and Outlook are built but switched off
  // (api/_lib/calendarSync.js); they go back on this list the day that
  // switch is turned on, not before.
  { name: 'Add to calendar',  icon: 'Calendar', sub: 'Every booking confirmation lets your client add the appointment to Apple, Google or Outlook Calendar in one tap.' },
  { name: 'Calendar import',  icon: 'Calendar', sub: 'Switching to Ivy? Bring your upcoming appointments over from your old calendar and pick which ones become bookings.' },
  { name: 'Form webhooks',    icon: 'Globe',    sub: 'Route your website form submissions to Zapier or any URL you choose.' },
  { name: 'Embeddable widget', icon: 'Doc',     sub: 'One-line script to embed booking on any external site.' },
  { name: 'Your Ivy address', icon: 'Globe',    sub: 'joinivy.ai/yourbusiness, live the moment you publish. One short link for your website and booking page, with nothing to buy or connect.' },
  { name: 'CSV import',       icon: 'FileIcon', sub: 'Bring your client list over from any other tool; duplicates are matched by email.' },
  { name: 'Email (Resend)',   icon: 'Mail',     sub: 'Transactional + reminder email sent from your branded domain when configured.' },
  { name: 'SMS (Twilio)',     icon: 'Phone',    sub: 'Booking reminders + automated SMS steps in your workflows.' },
];

export default function IntegrationsPage() {
  usePageMeta({
    title: 'Ivy Integrations - Stripe, SMS, Webhooks, Add to Calendar',
    description: 'Ivy connects to Stripe, Twilio SMS and webhooks, with add-to-calendar for Apple, Google and Outlook, a booking widget and your own joinivy.ai address.',
    canonical: siteUrl('/integrations'),
  });
  const rootRef = useSiteMotion('[data-rv]');
  return (
    <MarketingShell>
      <SimpleNav/>
      <main ref={rootRef} style={{ maxWidth: 1000, margin: '0 auto', padding: '48px 24px 64px' }}>

        <header style={{ marginBottom: 36, textAlign: 'center' }}>
          <div className="metric-label">Integrations</div>
          <h1 style={{
            margin: '8px 0 0', fontFamily: 'var(--font-display)',
            fontSize: 'clamp(32px, 4vw, 44px)', fontWeight: 500,
            letterSpacing: '-0.025em', lineHeight: 1.1,
          }}>
            Plays well with what you already use.
          </h1>
          <p style={{
            margin: '14px auto 0', maxWidth: 580,
            fontSize: 16, lineHeight: 1.6, color: 'var(--fg-2)',
          }}>
            We don't try to be every tool - we connect to the ones you'd otherwise
            run alongside us. Payments, calendars, your web address, your email.
          </p>
        </header>

        <section style={{ marginBottom: 48 }}>
          <div className="metric-label" style={{ marginBottom: 12 }}>Available today</div>
          <div style={{
            display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 14,
          }}>
            {LIVE.map((it) => {
              const Icon = Icons[it.icon] || Icons.More;
              return (
                <div key={it.name} data-rv="" style={{
                  padding: 18, borderRadius: 12,
                  background: 'var(--surface)', border: '1px solid var(--border)',
                }}>
                  <Icon size={20} sw={1.7} style={{ color: 'var(--accent)' }}/>
                  <div style={{ marginTop: 8, fontWeight: 600, fontSize: 14.5 }}>{it.name}</div>
                  <div style={{ marginTop: 4, fontSize: 12.5, color: 'var(--muted)', lineHeight: 1.55 }}>{it.sub}</div>
                </div>
              );
            })}
          </div>
        </section>

        <section data-rv="" style={{ textAlign: 'center' }}>
          <p style={{ fontSize: 14.5, color: 'var(--fg-2)' }}>
            Need a specific integration? Email <a href="mailto:hello@joinivy.ai" style={{ color: 'var(--accent)' }}>hello@joinivy.ai</a> - we prioritize integrations that owners actually ask for.
          </p>
          <Link to="/signup" className="btn btn-primary"
            style={{ marginTop: 16, padding: '12px 22px', fontSize: 14, fontWeight: 600 }}>
            Start your {TRIAL_DAYS}-day free trial <Icons.Arrow size={13} sw={2}/>
          </Link>
        </section>
      </main>
      <SimpleFooter/>
    </MarketingShell>
  );
}
