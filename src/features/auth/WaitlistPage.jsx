// Pre-launch waitlist screen. Shown by EarlyAccessGate on "/signin" and
// "/signup" (and the public "/waitlist" route) when launch_mode ===
// 'waitlist' and the visitor hasn't entered the beta bypass. The marketing
// home stays public; this only appears when a visitor clicks "Start free
// trial" / "Sign up". Split-hero: brand + headline + tagline + inline email
// capture on the left, a product visual on the right.
//
// Themed like the rest of the app: it self-wraps in `app-root dir-${dir}`
// so the design tokens (--accent, --page, --surface, --fg, --font-display…)
// resolve and the shared .btn/.input/.card primitives render correctly —
// without this wrapper the tokens are undefined and the page renders
// unstyled (no button fill, borderless input).
//
// Two actions:
//   • Join the waitlist  → POST /api/waitlist/join (honeypot + rate-limited)
//   • Beta access code    → POST /api/waitlist/verify; on success the
//     ea_pass cookie is set and we go to /signup, dropping the visitor into
//     the normal signup/app flow (onboarding etc. unchanged).
import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Icons } from '../../components/Icons.jsx';
import { api } from '../../lib/api.js';
import { useTweaks } from '../../lib/tweaks.js';

export default function WaitlistPage({ inviteError }) {
  const [tweaks] = useTweaks();
  const [email, setEmail] = useState('');
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [phone, setPhone] = useState('');
  const [consent, setConsent] = useState(false);
  const [hp, setHp] = useState(''); // honeypot - real users never fill this
  const [busy, setBusy] = useState(false);
  const [joined, setJoined] = useState(false);
  const [err, setErr] = useState(null);

  // Beta bypass panel.
  const [showBeta, setShowBeta] = useState(false);
  const [betaPw, setBetaPw] = useState('');
  const [betaBusy, setBetaBusy] = useState(false);
  const [betaErr, setBetaErr] = useState(null);

  useEffect(() => { document.title = 'Ivy - join the waitlist'; }, []);

  const join = async (e) => {
    e.preventDefault();
    setErr(null);
    if (!firstName.trim() || !lastName.trim()) { setErr('Enter your first and last name'); return; }
    if (!email.trim()) { setErr('Enter your email'); return; }
    if (!phone.trim()) { setErr('Enter your phone number'); return; }
    if (!consent) { setErr('Tick the box so we can let you know when Ivy is live'); return; }
    setBusy(true);
    try {
      await api.post('/waitlist/join', {
        firstName: firstName.trim(), lastName: lastName.trim(), email: email.trim(), phone: phone.trim(),
        consent: true, hp, source: 'waitlist-landing',
      });
      setJoined(true);
    } catch (e2) {
      setErr(e2.message || 'Something went wrong - try again');
    } finally {
      setBusy(false);
    }
  };

  const submitBeta = async (e) => {
    e.preventDefault();
    setBetaErr(null);
    if (!betaPw) { setBetaErr('Enter your access code'); return; }
    setBetaBusy(true);
    try {
      const r = await api.post('/waitlist/verify', { password: betaPw });
      // Cookie is set server-side; go to /signup so the gate re-checks
      // status, sees `bypassed: true`, and renders the normal signup flow.
      if (r.unlocked) window.location.assign('/signup');
    } catch (e2) {
      setBetaErr(e2.message || 'Wrong code');
      setBetaBusy(false);
    }
  };

  return (
    <div className={`app-root dir-${tweaks.direction}`} style={{ minHeight: '100vh', background: 'var(--page)', color: 'var(--fg)' }}>
      <div style={{
        maxWidth: 1180, margin: '0 auto', padding: '28px clamp(20px, 5vw, 64px)',
        display: 'flex', flexDirection: 'column', minHeight: '100vh',
      }}>
        {/* Brand */}
        <Link to="/" style={{ display: 'inline-flex', alignItems: 'center', gap: 10, textDecoration: 'none', color: 'inherit' }}>
          <div style={{
            width: 34, height: 34, borderRadius: 'var(--radius-sm, 9px)',
            background: '#042b25', overflow: 'hidden',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
          }}>
            <img src="/icon-512.png" alt="" draggable="false" style={{ width: '100%', height: '100%', display: 'block' }}/>
          </div>
          <span style={{ fontFamily: 'var(--font-display)', fontWeight: 600, fontSize: 20, letterSpacing: '-0.015em' }}>
            Ivy
          </span>
        </Link>

        {/* Split hero */}
        <div style={{
          flex: 1, display: 'grid', gap: 'clamp(32px, 6vw, 72px)',
          gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))',
          alignItems: 'center', padding: '40px 0',
        }}>
          {/* Left: copy + capture */}
          <div style={{ maxWidth: 520 }}>
            <span style={{
              display: 'inline-block', fontSize: 12.5, fontWeight: 600, letterSpacing: '0.04em',
              textTransform: 'uppercase', color: 'var(--accent)', background: 'var(--accent-soft)',
              padding: '5px 11px', borderRadius: 999, marginBottom: 20,
            }}>
              Private beta · launching soon
            </span>

            <h1 className="page-title" style={{
              fontFamily: 'var(--font-display)', fontSize: 'clamp(38px, 6vw, 60px)',
              lineHeight: 1.04, letterSpacing: '-0.02em', margin: '0 0 20px', fontWeight: 600,
            }}>
              The all-in-one home for your business.
            </h1>

            <p style={{ margin: '0 0 28px', color: 'var(--muted)', fontSize: 17, lineHeight: 1.55 }}>
              Booking, payments, clients and an AI copilot, all in one place.
              Join the waitlist and lock in <b style={{ color: 'var(--fg)' }}>20% off your first 12 months</b> 👀
            </p>

            {joined ? (
              <div style={{
                display: 'flex', alignItems: 'center', gap: 10,
                background: 'var(--accent-soft)', color: 'var(--accent)',
                padding: '16px 18px', borderRadius: 'var(--radius, 12px)', fontSize: 15, fontWeight: 500,
              }}>
                <Icons.Check size={18} sw={2}/>
                You're on the list. We'll reach out the moment Ivy is live.
              </div>
            ) : (
              <form onSubmit={join} style={{ display: 'grid', gap: 10, gridTemplateColumns: '1fr 1fr' }}>
                {/* Honeypot - visually hidden, off the tab order. */}
                <input
                  type="text" name="hp" value={hp} onChange={(e) => setHp(e.target.value)}
                  tabIndex={-1} autoComplete="off" aria-hidden="true"
                  style={{ position: 'absolute', left: '-9999px', width: 1, height: 1, opacity: 0 }}
                />
                <input type="text" value={firstName} onChange={(e) => setFirstName(e.target.value)}
                  placeholder="First name" autoComplete="given-name" autoFocus required className="input"
                  style={{ padding: '13px 15px', fontSize: 15 }}/>
                <input type="text" value={lastName} onChange={(e) => setLastName(e.target.value)}
                  placeholder="Last name" autoComplete="family-name" required className="input"
                  style={{ padding: '13px 15px', fontSize: 15 }}/>
                <input type="email" value={email} onChange={(e) => setEmail(e.target.value)}
                  placeholder="Email" autoComplete="email" required className="input"
                  style={{ padding: '13px 15px', fontSize: 15, gridColumn: '1 / -1' }}/>
                <input type="tel" value={phone} onChange={(e) => setPhone(e.target.value)}
                  placeholder="Phone number" autoComplete="tel" required className="input"
                  style={{ padding: '13px 15px', fontSize: 15, gridColumn: '1 / -1' }}/>
                <label style={{ gridColumn: '1 / -1', display: 'flex', gap: 10, alignItems: 'flex-start', fontSize: 13.5, color: 'var(--muted)', lineHeight: 1.45, cursor: 'pointer' }}>
                  <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} required
                    style={{ marginTop: 3, width: 16, height: 16, accentColor: 'var(--accent)' }}/>
                  <span>Yes, email or text me when Ivy is live. No spam, and you can opt out any time.</span>
                </label>
                <button
                  type="submit" className="btn btn-primary" disabled={busy}
                  style={{ padding: '13px 22px', fontSize: 15, whiteSpace: 'nowrap', gridColumn: '1 / -1', justifyContent: 'center' }}
                >
                  {busy ? 'Joining…' : 'Join the waitlist'}
                </button>
              </form>
            )}
            {err && <div style={{ color: 'var(--danger)', fontSize: 13, marginTop: 10 }}>{err}</div>}
            {inviteError && !err && <div style={{ color: 'var(--danger)', fontSize: 13, marginTop: 10 }}>{inviteError}</div>}

            {/* Beta access bypass. Always shown on the waitlist screen so the
                affordance is never missing; if no password is configured yet
                the server returns a clear "no beta access set" message. */}
            {!joined && (
              <div style={{ marginTop: 22 }}>
                {!showBeta ? (
                  <button
                    type="button" onClick={() => setShowBeta(true)}
                    style={{
                      background: 'none', border: 'none', padding: 0, cursor: 'pointer',
                      color: 'var(--muted)', fontSize: 13, textDecoration: 'underline',
                    }}
                  >
                    Have a beta access code?
                  </button>
                ) : (
                  <form onSubmit={submitBeta} style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                    <input
                      type="password" value={betaPw} onChange={(e) => setBetaPw(e.target.value)}
                      placeholder="Beta access code" autoComplete="off" autoFocus
                      className="input"
                      style={{ flex: '1 1 200px', padding: '11px 13px', fontSize: 14 }}
                    />
                    <button type="submit" className="btn btn-outline" disabled={betaBusy} style={{ padding: '11px 16px', fontSize: 14 }}>
                      {betaBusy ? 'Checking…' : 'Enter'}
                    </button>
                    {betaErr && <div style={{ color: 'var(--danger)', fontSize: 12.5, flexBasis: '100%' }}>{betaErr}</div>}
                  </form>
                )}
              </div>
            )}
          </div>

          {/* Right: product visual (CSS mock so it needs no image asset). */}
          <div aria-hidden="true" style={{ display: 'flex', justifyContent: 'center' }}>
            <div style={{
              width: '100%', maxWidth: 420, aspectRatio: '4 / 5', borderRadius: 'var(--radius-lg, 22px)',
              background: 'linear-gradient(160deg, var(--accent-soft), var(--surface))',
              border: '1px solid var(--border)',
              boxShadow: 'var(--shadow)',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              padding: 28,
            }}>
              <div className="card" style={{
                width: '100%', borderRadius: 'var(--radius, 14px)', background: 'var(--surface)',
                border: '1px solid var(--border)', overflow: 'hidden', padding: 0,
                boxShadow: 'var(--shadow-sm)',
              }}>
                <div style={{
                  display: 'flex', alignItems: 'center', gap: 8, padding: '11px 14px',
                  borderBottom: '1px solid var(--border)',
                }}>
                  <div style={{ width: 26, height: 26, borderRadius: 7, background: 'var(--accent)', color: 'var(--accent-ink)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                    <Icons.Spark size={14} sw={2}/>
                  </div>
                  <span style={{ fontFamily: 'var(--font-display)', fontWeight: 600, fontSize: 14 }}>Ivy</span>
                  <span style={{ marginLeft: 'auto', fontSize: 11, color: 'var(--muted)' }}>Today</span>
                </div>
                {[
                  { c: 'Calendar', t: '3 bookings today · next at 2:00pm' },
                  { c: 'Dollar',   t: 'Invoice #1042 paid · $180' },
                  { c: 'Chat',     t: '“Reply to Maya about Friday?”' },
                  { c: 'Check',    t: 'Follow-up sent to 4 clients' },
                ].map((row, i) => {
                  const Ico = Icons[row.c] || Icons.Check;
                  return (
                    <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 11, padding: '12px 14px', borderTop: i ? '1px solid var(--border)' : 'none' }}>
                      <div style={{ width: 30, height: 30, borderRadius: 8, background: 'var(--accent-soft)', color: 'var(--accent)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                        <Ico size={15} sw={1.8}/>
                      </div>
                      <span style={{ fontSize: 13, color: 'var(--fg)' }}>{row.t}</span>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </div>

        <footer style={{ paddingTop: 18, color: 'var(--muted)', fontSize: 12.5 }}>
          © {new Date().getFullYear()} Ivy AI LLC · <Link to="/privacy" style={{ color: 'inherit' }}>Privacy</Link> · <Link to="/terms" style={{ color: 'inherit' }}>Terms of Service</Link>
        </footer>
      </div>
    </div>
  );
}
