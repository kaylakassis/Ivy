// /account - settings page. Currently exposes the GDPR controls:
//   • Profile (read-only summary of the authenticated user)
//   • Export your data - downloads a JSON dump of every workspace row
//   • Delete account - irreversible; requires re-typing the email
//   • (Super-admin only) Admin panel: run migrations, test email, etc.
//
// Future tabs (billing, team, notifications) will mount alongside.
import React, { useEffect, useRef, useState } from 'react';
import { isNative, isIos } from '../../lib/platform.js';
import AccountabilityPartnerRow from './AccountabilityPartnerRow.jsx';
import { redeemIapOfferCode, identifyIapUser, iapUnavailableReason, iapIdentifyRefusal } from '../../lib/iap.js';
import { biometryInfo, biometricUnlock, isLockEnabled, setLockEnabled } from '../../lib/biometric.js';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import SavedOnPhoneCard from '../../components/offline/SavedOnPhoneCard.jsx';
import { Icons } from '../../components/Icons.jsx';
import { useAuth } from '../../lib/auth.jsx';
import { useUserContext } from '../../lib/userContext.jsx';
import Referrals from '../referrals/Referrals.jsx';
import SignOutEverywhere from './SignOutEverywhere.jsx';
import TwoFactor from './TwoFactor.jsx';
import { api, apiFetch, httpError } from '../../lib/api.js';
import { BlockedCard, ReportsCard, ownerModeration } from '../../components/Moderation.jsx';
import { hideableNav } from '../../lib/nav.js';
import ExitInterviewForm from '../../components/ExitInterviewForm.jsx';
import { useIntervalWhenVisible } from '../../lib/useIntervalWhenVisible.js';
import { TRIAL_DAYS, IVY_PRICE } from '../../lib/pricing.js';
import { useIosCheckout, openWebCheckout } from '../../lib/iosCheckout.js';
import { openInSystemBrowser } from '../../lib/native.js';
import { FLAGS } from '../../lib/featureFlags.js';
import {
  pushSupported, permissionState, getSubscription,
  subscribePush, unsubscribePush,
} from '../../lib/push.js';

// The four pages of Account, and which one an address opens.
export const ACCOUNT_PAGES = [
  { id: 'profile', label: 'Profile' },
  { id: 'billing', label: 'Plan' },
  { id: 'notifications', label: 'Preferences' },
  { id: 'security', label: 'Security & data' },
];
export function accountPageFor(loc) {
  const params = new URLSearchParams(loc?.search || '');
  const tab = params.get('tab');
  if (loc?.hash === '#referrals' || tab === 'billing' || params.get('winback') === '1') return 'billing';
  if (tab === 'notifications') return 'notifications';
  if (['security', 'blocked', 'reports'].includes(tab)) return 'security';
  return 'profile';
}

export default function AccountPage() {
  const { user, refresh } = useAuth();
  const { ctx } = useUserContext();
  const nav = useNavigate();
  const [busyExport, setBusyExport] = useState(false);
  const [exportErr, setExportErr]   = useState(null);
  const [busyEmail, setBusyEmail]   = useState(false);
  const [emailedNote, setEmailedNote] = useState(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  // Account is four short pages instead of one long one. Existing links
  // keep working: /account?tab=billing (dunning, trial and win-back emails
  // and pushes), /account#referrals, /account?tab=security (sign-in
  // alerts), ?tab=blocked or ?tab=reports (messaging moderation),
  // ?tab=notifications and ?support=1 each open the page that holds that
  // card, then scroll to it.
  const [page, setPage] = useState(() => accountPageFor(window.location));
  const location = useLocation();
  useEffect(() => { setPage(accountPageFor(window.location)); }, [location.search, location.hash]);
  useEffect(() => {
    const tab = new URLSearchParams(window.location.search).get('tab');
    const target = window.location.hash === '#referrals' ? 'referrals'
      : ['billing', 'security', 'blocked', 'reports'].includes(tab) ? tab
      : null;
    if (!target) return undefined;
    const t = setTimeout(() => document.getElementById(target)?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 250);
    return () => clearTimeout(t);
  }, [location.search, location.hash]);
  const openPage = (id) => {
    // Keeps the address in step so a refresh or the back button returns here.
    // (viaTabs: the owner is browsing, so long lists start folded. A link
    // from an email opens the same page with them unfolded.)
    nav({ pathname: '/account', search: id === 'profile' ? '' : `?tab=${id}` }, { replace: true, state: { viaTabs: true } });
    setPage(id);
  };

  const downloadExport = async () => {
    setBusyExport(true);
    setExportErr(null);
    try {
      const res = await apiFetch('GET', '/account/export');
      if (!res.ok) throw await httpError(res);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `ivy-export-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      setExportErr(err.message || 'Could not export');
    } finally {
      setBusyExport(false);
    }
  };

  const emailExport = async () => {
    setBusyEmail(true);
    setExportErr(null);
    setEmailedNote(null);
    try {
      const j = (await api.post('/account/export')) || {};
      setEmailedNote(j.attached
        ? `Sent. Check ${user?.email || 'your inbox'} for your data as a .json attachment.`
        : `Your export was too large to attach, so we emailed you instructions to download it instead.`);
    } catch (err) {
      setExportErr(err.message || 'Could not email your export');
    } finally {
      setBusyEmail(false);
    }
  };

  return (
    <div className="page-pad" style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
      <div>
        <h2 className="page-title" style={{ margin: 0, fontSize: 32 }}>Account</h2>
        <div style={{ color: 'var(--muted)', fontSize: 13, marginTop: 4 }}>
          Your profile, your plan, your preferences, and your security and data.
        </div>
      </div>

      <div className="tab-row" role="tablist" aria-label="Account">
        {ACCOUNT_PAGES.map((p) => (
          <button key={p.id} type="button" role="tab" aria-selected={page === p.id} data-account-page={p.id}
            onClick={() => openPage(p.id)} className="seg-btn" style={{
              padding: '8px 16px', borderRadius: 8, border: 0, fontSize: 13.5, fontWeight: 650, cursor: 'pointer',
              background: page === p.id ? 'var(--surface)' : 'transparent',
              color: page === p.id ? 'var(--fg)' : 'var(--muted)',
              boxShadow: page === p.id ? 'var(--shadow-sm)' : 'none',
              whiteSpace: 'nowrap',
            }}>{p.label}</button>
        ))}
      </div>

      {page === 'profile' && (
      <>
      {/* Profile */}
      <div className="card" style={{ padding: 22 }}>
        <div className="metric-label" style={{ marginBottom: 12 }}>Profile</div>
        <Row label="Name"  value={user?.name || '-'}/>
        <Row label="Email" value={user?.email || '-'}/>
        <Row label="Email verified" value={user?.email_verified_at ? 'Yes' : 'No'}/>
        <Row label="Member since" value={user?.created_at ? new Date(user.created_at).toLocaleDateString([], { dateStyle: 'long' }) : '-'}/>
      </div>

      <BrandingCard/>

      <SupportCard/>

      <WalkthroughCard/>

      <SetupReplayCard/>
      </>
      )}

      {page === 'billing' && (
      <>
      <SubscriptionCard/>

      {/* Referrals (was its own tab): refer a friend, get a free week.
          Tabled behind FLAGS.referrals. */}
      {ctx?.isOwner && FLAGS.referrals && (
        <div id="referrals" style={{ scrollMarginTop: 80 }}>
          <div className="metric-label" style={{ marginBottom: 12 }}>Refer a friend</div>
          <Referrals embedded/>
        </div>
      )}

      </>
      )}

      {page === 'notifications' && (
      <>
      <NotificationsCard/>

      <NavigationCard/>
      </>
      )}

      {page === 'security' && (
      <>
      <SecurityCard/>

      {/* Export */}
      <div className="card" style={{ padding: 22 }}>
        <div className="metric-label" style={{ marginBottom: 8 }}>Your data</div>
        <h3 style={{ margin: '0 0 6px', fontSize: 16, fontWeight: 600 }}>Export your data</h3>
        <p style={{ margin: '0 0 14px', fontSize: 13, color: 'var(--fg-2)', lineHeight: 1.55 }}>
          Download a single JSON file with the records you keep in Ivy:
          clients, services, calendar and bookings, invoices, quotes and
          payments, messages, documents, programs, products, packages,
          memberships, gift cards, automations, reviews, goals, rewards,
          your website and Ivy chats. Yours to keep, search, or import
          elsewhere. Files you uploaded are not inside it. Need something
          that is not in the file? Email support@joinivy.ai.
        </p>
        {exportErr && (
          <div style={{
            padding: '8px 12px', borderRadius: 8, marginBottom: 12,
            background: 'rgba(155,44,44,0.08)', border: '1px solid rgba(155,44,44,0.25)',
            color: 'var(--danger)', fontSize: 12.5,
          }}>{exportErr}</div>
        )}
        {emailedNote && (
          <div style={{
            padding: '8px 12px', borderRadius: 8, marginBottom: 12,
            background: 'rgba(80,140,60,0.10)', border: '1px solid rgba(80,140,60,0.30)',
            color: 'var(--fg)', fontSize: 12.5,
          }}>{emailedNote}</div>
        )}
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          {/* The iPhone app cannot save a downloaded file; "Email me a copy" is the way there. */}
          {!isNative() && (
            <button className="btn btn-outline" onClick={downloadExport} disabled={busyExport}>
              <Icons.Doc size={14}/> {busyExport ? 'Preparing…' : 'Download my data'}
            </button>
          )}
          <button className="btn btn-ghost" onClick={emailExport} disabled={busyEmail}>
            <Icons.Mail size={14}/> {busyEmail ? 'Sending…' : 'Email me a copy'}
          </button>
        </div>
      </div>

      {/* iPhone app: the copy kept on this phone for use without signal. */}
      {isNative() && <SavedOnPhoneCard/>}

      {/* Messaging moderation: who you've blocked, what you've reported. */}
      <BlockedCard id="blocked"
        hint="Blocked clients cannot message you and you cannot message them. You can unblock any time."
        load={ownerModeration.loadBlocks}
        labelOf={(b) => b.clientName || b.clientEmail || 'Client'}
        unblock={(b) => ownerModeration.unblock(b.clientId)}/>
      <ReportsCard id="reports" load={ownerModeration.loadReports} subjectOf={(r) => r.clientName}/>

      {/* Danger zone */}
      <div className="card" style={{ padding: 22, borderColor: 'var(--danger)' }}>
        <div className="metric-label" style={{ marginBottom: 8, color: 'var(--danger)' }}>Danger zone</div>
        <h3 style={{ margin: '0 0 6px', fontSize: 16, fontWeight: 600 }}>Delete your account</h3>
        <p style={{ margin: '0 0 14px', fontSize: 13, color: 'var(--fg-2)', lineHeight: 1.55 }}>
          Permanently removes your account, your workspace, and every row tied
          to it - clients, invoices, documents, messages, the lot. This is{' '}
          <strong>irreversible</strong> and takes effect immediately. We don't
          keep backups beyond 30 days, so the data is truly gone after that.
        </p>
        <button className="btn btn-outline" onClick={() => setDeleteOpen(true)}
          style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}>
          <Icons.Trash size={14}/> Delete my account
        </button>
      </div>

      {user?.isSuperAdmin && <AdminPanel/>}
      </>
      )}

      {deleteOpen && (
        <DeleteAccountModal
          email={user?.email}
          onCancel={() => setDeleteOpen(false)}
          onConfirmed={async () => {
            // Auth state cleared server-side; refresh local state and bounce
            // to the marketing surface.
            await refresh();
            nav('/signin', { replace: true });
          }}
        />
      )}
    </div>
  );
}

function Row({ label, value }) {
  return (
    <div style={{
      display: 'flex', alignItems: 'baseline', justifyContent: 'space-between',
      gap: 12, padding: '8px 0', borderTop: '1px solid var(--border)',
    }}>
      <span style={{ fontSize: 12, color: 'var(--muted)' }}>{label}</span>
      <span style={{ fontSize: 13.5, color: 'var(--fg)', textAlign: 'right' }}>{value}</span>
    </div>
  );
}

function DeleteAccountModal({ email, onCancel, onConfirmed }) {
  const [confirm, setConfirm] = useState('');
  // The server asks for the password too: the email alone is no secret to
  // someone using a session that was left open or copied.
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr]   = useState(null);
  // Optional: why they are leaving. Sent just before the account goes; it
  // is kept without their name or email (api/_lib/exitInterview.js).
  const [why, setWhy] = useState({ reasons: [], comment: '' });
  const matches = confirm.trim().toLowerCase() === (email || '').toLowerCase();

  const submit = async (e) => {
    e.preventDefault();
    if (!matches) { setErr("Email doesn't match"); return; }
    setBusy(true); setErr(null);
    try {
      if (why.reasons.length > 0 || why.comment.trim()) {
        // Never in the way of deleting: a failure here is ignored.
        await api.post('/me/exit-interview', { source: 'delete', reasons: why.reasons, comment: why.comment }).catch(() => {});
      }
      // api.post, not fetch: it reaches the server from the iPhone app and
      // carries the app's sign-in. A bare fetch failed there, so an account
      // could not be deleted from inside the app.
      await api.post('/account/delete', { confirmEmail: confirm.trim(), password });
      onConfirmed();
    } catch (ex) {
      setErr(ex.message || 'Could not delete account');
      setBusy(false);
    }
  };

  return (
    <div onClick={onCancel} role="dialog" style={{
      position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.55)', zIndex: 130,
      display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20,
    }}>
      <form onSubmit={submit} onClick={(e) => e.stopPropagation()}
        className="card" style={{ width: '100%', maxWidth: 460, padding: 24, maxHeight: '90vh', overflowY: 'auto' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12 }}>
          <div style={{
            width: 34, height: 34, borderRadius: 10,
            background: 'rgba(155,44,44,0.12)', color: 'var(--danger)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
          }}><Icons.Trash size={16}/></div>
          <h3 style={{ margin: 0, fontSize: 17, fontWeight: 600, flex: 1 }}>Delete account?</h3>
          <button type="button" onClick={onCancel} className="btn btn-ghost" style={{ padding: 6 }} aria-label="Close"><Icons.X size={15}/></button>
        </div>

        <p style={{ margin: '4px 0 14px', fontSize: 13.5, color: 'var(--fg-2)', lineHeight: 1.55 }}>
          This is permanent. Your workspace, every client, invoice, document,
          message, and AI conversation will be deleted. We won't be able to
          recover it.
        </p>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 14 }}>
          <span style={{ fontSize: 12, fontWeight: 550, color: 'var(--fg-2)' }}>
            To confirm, type your email: <span style={{ color: 'var(--fg)' }}>{email}</span>
          </span>
          <input type="email" value={confirm} onChange={(e) => setConfirm(e.target.value)}
            autoFocus required autoComplete="off"
            placeholder={email}
            style={{
              width: '100%', padding: '10px 12px', borderRadius: 10,
              border: '1px solid ' + (confirm.length > 0 && !matches ? 'var(--danger)' : 'var(--border-strong)'),
              background: 'var(--surface)', outline: 'none',
              fontSize: 14, color: 'var(--fg)',
            }}/>
        </label>

        <label style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 14 }}>
          <span style={{ fontSize: 12, fontWeight: 550, color: 'var(--fg-2)' }}>Your password</span>
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)}
            required autoComplete="current-password"
            style={{
              width: '100%', padding: '10px 12px', borderRadius: 10,
              border: '1px solid var(--border-strong)',
              background: 'var(--surface)', outline: 'none',
              fontSize: 14, color: 'var(--fg)',
            }}/>
        </label>

        <details data-delete-why style={{ marginBottom: 14 }}>
          <summary style={{ fontSize: 13, fontWeight: 550, color: 'var(--fg-2)', cursor: 'pointer' }}>
            Would you tell us why you are leaving? (optional)
          </summary>
          <div style={{ marginTop: 10 }}>
            <ExitInterviewForm compact reasons={why.reasons} comment={why.comment} onChange={setWhy}/>
            <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 6 }}>Kept without your name or email, to help make Ivy better.</div>
          </div>
        </details>

        {err && (
          <div style={{
            padding: '8px 12px', borderRadius: 8, marginBottom: 12,
            background: 'rgba(155,44,44,0.08)', border: '1px solid rgba(155,44,44,0.25)',
            color: 'var(--danger)', fontSize: 12.5,
          }}>{err}</div>
        )}

        <div style={{ display: 'flex', gap: 10 }}>
          <button type="button" className="btn btn-outline" onClick={onCancel}
            style={{ flex: 1, justifyContent: 'center' }}>Cancel</button>
          <button type="submit" className="btn btn-primary"
            disabled={busy || !matches || !password}
            style={{
              flex: 2, justifyContent: 'center',
              background: 'var(--danger)', borderColor: 'var(--danger)',
              color: '#fff',
              opacity: (busy || !matches || !password) ? 0.6 : 1,
            }}>
            {busy ? 'Deleting…' : 'Delete forever'}
          </button>
        </div>
      </form>
    </div>
  );
}

// ---- Admin panel (visible only to SUPER_ADMIN_EMAIL) ----
// Replaces the curl playbook for the most common admin operations.
// Each button is a one-shot fetch with a tiny status indicator below it.
function AdminPanel() {
  return (
    <div className="card" style={{
      padding: 22, borderColor: 'var(--accent)',
      borderWidth: 1, borderStyle: 'solid',
      background: 'color-mix(in srgb, var(--accent-soft) 60%, var(--surface))',
    }}>
      <div className="metric-label" style={{ marginBottom: 8, color: 'var(--accent)' }}>
        Admin
      </div>
      <h3 style={{ margin: '0 0 6px', fontSize: 16, fontWeight: 600 }}>Operator console</h3>
      <p style={{ margin: '0 0 18px', fontSize: 13, color: 'var(--fg-2)', lineHeight: 1.55 }}>
        One-click versions of the curl commands. Visible to you because your
        email matches <code>SUPER_ADMIN_EMAIL</code>; hidden from everyone else.
      </p>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <ActionRow
          label="Run database migrations"
          desc="Applies any new schema changes from the latest deploy. Safe to re-run."
          fetcher={() => api.post('/admin/migrate')}
          actionLabel="Run migrate"
          successText={(r) => `Applied ${r.applied} statements.`}
        />
        <ActionRow
          label="Check email-domain status"
          desc="Pulls Resend's verification state for your sending domains."
          fetcher={() => api.get('/admin/email-status')}
          actionLabel="Check status"
          successText={(r) => {
            if (!r.domains?.length) return `No domains in Resend yet. From: ${r.from}`;
            return r.domains.map((d) => `${d.name}: ${d.status}`).join(' · ');
          }}
        />
        <SendTestEmailRow/>
        <ActionRow
          label="Trigger booking-reminder cron now"
          desc="Forces an immediate scan of upcoming bookings for due reminders."
          fetcher={() => api.post('/cron/booking-reminders')}
          actionLabel="Run now"
          successText={(r) => `Scanned ${r.scanned}, sent ${r.sent}, failed ${r.failed}.`}
        />
        <ActionRow
          label="Trigger document-reminder cron now"
          desc="Pings owners (and clients) about documents still unsigned 3+ days after sending."
          fetcher={() => api.post('/cron/doc-reminders')}
          actionLabel="Run now"
          successText={(r) => `Scanned ${r.scanned}, pinged ${r.pinged}.`}
        />
      </div>
    </div>
  );
}

function ActionRow({ label, desc, fetcher, actionLabel, successText }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const [err, setErr] = useState(null);

  const run = async () => {
    setBusy(true); setErr(null); setResult(null);
    try {
      const r = await fetcher();
      setResult(successText ? successText(r) : 'OK');
    } catch (e) {
      setErr(e.message || 'Failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{
      padding: '12px 14px', borderRadius: 10,
      background: 'var(--surface)', border: '1px solid var(--border)',
      display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap',
    }}>
      <div style={{ flex: 1, minWidth: 240 }}>
        <div style={{ fontSize: 13.5, fontWeight: 600 }}>{label}</div>
        <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>{desc}</div>
        {result && (
          <div style={{ fontSize: 11.5, color: 'var(--ok)', marginTop: 6, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <Icons.Check size={11} sw={2.4}/> {result}
          </div>
        )}
        {err && (
          <div style={{ fontSize: 11.5, color: 'var(--danger)', marginTop: 6 }}>
            {err}
          </div>
        )}
      </div>
      <button onClick={run} disabled={busy}
        className="btn btn-outline" style={{ padding: '6px 12px', fontSize: 12 }}>
        {busy ? 'Running…' : actionLabel}
      </button>
    </div>
  );
}

function SendTestEmailRow() {
  const [to, setTo] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const [err, setErr] = useState(null);

  const run = async () => {
    if (!to.trim()) { setErr('Enter an email'); return; }
    setBusy(true); setErr(null); setResult(null);
    try {
      const r = await api.post('/admin/email-test', { to: to.trim() });
      setResult(`Sent. Check ${to} in a minute (incl. spam folder).`);
    } catch (e) {
      setErr(e.message || 'Failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{
      padding: '12px 14px', borderRadius: 10,
      background: 'var(--surface)', border: '1px solid var(--border)',
      display: 'flex', flexDirection: 'column', gap: 8,
    }}>
      <div>
        <div style={{ fontSize: 13.5, fontWeight: 600 }}>Send test email</div>
        <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
          Sends a deliverability-check email through the same path the rest of the app uses.
        </div>
      </div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <input type="email" value={to} onChange={(e) => setTo(e.target.value)}
          placeholder="you@example.com"
          style={{
            flex: 1, minWidth: 200, padding: '8px 12px', borderRadius: 8,
            background: 'var(--surface-2)', border: '1px solid var(--border-strong)',
            color: 'var(--fg)', fontSize: 13, outline: 'none',
          }}/>
        <button onClick={run} disabled={busy || !to.trim()}
          className="btn btn-outline" style={{ padding: '6px 12px', fontSize: 12 }}>
          {busy ? 'Sending…' : 'Send test'}
        </button>
      </div>
      {result && (
        <div style={{ fontSize: 11.5, color: 'var(--ok)', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <Icons.Check size={11} sw={2.4}/> {result}
        </div>
      )}
      {err && (
        <div style={{ fontSize: 11.5, color: 'var(--danger)' }}>{err}</div>
      )}
    </div>
  );
}

function Stat({ label, value }) {
  return (
    <div>
      <div style={{ fontFamily: 'var(--font-display)', fontSize: 24, fontWeight: 600, lineHeight: 1 }}>{value}</div>
      <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 4 }}>{label}</div>
    </div>
  );
}

// Subscription panel - shows current state for owners and links to the
// Stripe billing portal when there's a customer record. For client-only
// Pre-checkout auto-renewal disclosure. California SB-313 and the FTC
// ROSCA rule both require recurring-charge consumers to see, BEFORE
// authorizing the first charge, (1) renewal cadence, (2) renewal
// price source, (3) how to cancel. Stripe Checkout shows the price on
// the next page; we own the framing here so the consent is clear.
// Owners click Subscribe → this modal → Continue → Stripe Checkout.
function AutoRenewalDisclosureModal({ onCancel, onConfirm, busy }) {
  return (
    <div role="dialog" aria-modal="true" aria-labelledby="auto-renew-title"
      style={{
        position: 'fixed', inset: 0, zIndex: 1000,
        background: 'rgba(20, 18, 14, 0.55)',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        padding: 20,
      }}>
      <div className="card" style={{
        maxWidth: 460, padding: 28, background: 'var(--surface)',
        boxShadow: '0 24px 60px rgba(0,0,0,0.18)',
      }}>
        <h2 id="auto-renew-title" style={{
          margin: '0 0 8px', fontFamily: 'var(--font-display)',
          fontSize: 20, fontWeight: 500, letterSpacing: '-0.01em',
        }}>Confirm your subscription</h2>
        <p style={{ margin: '0 0 16px', fontSize: 13.5, color: 'var(--fg-2)', lineHeight: 1.55 }}>
          Before you continue to Stripe, here's the plain-English version:
        </p>
        <ul style={{ margin: '0 0 18px 18px', padding: 0, fontSize: 13.5, color: 'var(--fg)', lineHeight: 1.65 }}>
          <li><strong>Auto-renews.</strong> Ivy Weekly is ${IVY_PRICE} every week. Your plan renews by itself and your card is charged at the start of each week until you cancel.</li>
          <li><strong>Free trial.</strong> If you have not had one yet, Stripe's next page shows your {TRIAL_DAYS} free days and the date of your first charge. Cancel before that date and you are not charged.</li>
          <li><strong>Price.</strong> The exact amount, with any discount or tax, is shown on Stripe's checkout page. It doesn't change without notice.</li>
          <li><strong>Cancel anytime.</strong> From <em>Account, then Plan, then Manage subscription</em> here. You keep access through the end of the current billing period; no partial refunds.</li>
          <li><strong>Receipts</strong> are emailed to you after every successful charge.</li>
        </ul>
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
          <button className="btn btn-ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          <button className="btn btn-primary" onClick={onConfirm} disabled={busy} autoFocus>
            {busy ? 'Redirecting…' : 'Agree and continue to payment'}
          </button>
        </div>
      </div>
    </div>
  );
}

// users it renders nothing (no business workspace to subscribe).
function SubscriptionCard() {
  const { ctx, refresh } = useUserContext();
  const iosPay = useIosCheckout(ctx);
  const [busy, setBusy] = useState(false);
  const [err, setErr]   = useState(null);
  // CA SB-313 + FTC ROSCA: auto-renewal terms must be disclosed
  // clearly + conspicuously BEFORE the customer authorizes the
  // charge. Stripe Checkout shows the price; we own the renewal-
  // cadence + cancellation-method explanation. confirmingSubscribe
  // holds the click while the disclosure modal is up.
  const [confirmingSubscribe, setConfirmingSubscribe] = useState(false);

  if (!ctx?.isOwner) return null;
  const sub = ctx.subscription || { status: 'inactive', isActive: false };

  const openPortal = async () => {
    setBusy(true); setErr(null);
    try {
      const r = await api.post('/billing/portal', {});
      if (!r.url) throw new Error('No portal URL returned');
      // iPhone app: managing a plan bought on the web happens on the web.
      if (isNative() && isIos()) { openInSystemBrowser(r.url); setBusy(false); return; }
      window.location.href = r.url;
    } catch (e) {
      setErr(e.message || 'Could not open billing portal');
      setBusy(false);
    }
  };

  // Triggered when the owner clicks Subscribe/Resubscribe - opens the
  // disclosure modal instead of jumping straight to Stripe. The actual
  // redirect happens in confirmSubscribe below after they accept.
  // Apple offer code on iOS: Apple's sheet redeems it, we refresh after.
  const redeemCode = async () => {
    setBusy(true); setErr(null);
    try {
      const identified = await identifyIapUser(ctx?.owns?.id);
      if (!identified) { setErr(iapIdentifyRefusal() || iapUnavailableReason() || 'Could not open the redemption screen.'); return; }
      const r = await redeemIapOfferCode();
      if (!r.ok) { setErr(r.error || 'Could not open the redemption screen.'); return; }
      await new Promise((res) => setTimeout(res, 1500));
      await refresh();
    } catch (e) {
      setErr(e.message || 'Could not redeem the code');
    } finally {
      setBusy(false);
    }
  };

  const subscribeNow = () => {
    setErr(null);
    setConfirmingSubscribe(true);
  };

  const confirmSubscribe = async () => {
    setBusy(true); setErr(null);
    try {
      // iPhone app: the checkout opens in the phone's browser, out of the
      // app, and comes back to the app when it is done.
      if (isNative() && isIos()) {
        const r = await openWebCheckout({ plan: 'monthly' });
        if (!r.url && !r.trialStarted) throw new Error('No checkout URL returned');
        setBusy(false); setConfirmingSubscribe(false);
        if (r.trialStarted) await refresh?.();
        return;
      }
      const r = await api.post('/billing/checkout', { shown: 'account-confirm' });
      if (!r.url) throw new Error('No checkout URL returned');
      window.location.href = r.url;
    } catch (e) {
      setErr(e.message || 'Could not open checkout');
      setBusy(false);
      setConfirmingSubscribe(false);
    }
  };

  // Paid subscribers show "Active"; everyone else gets the plain state label.
  const statusLabel = {
    active:   'Active',
    trialing: 'Free trial',
    past_due: 'Past due',
    suspended:'Suspended',
    cancelled:'Cancelled',
    inactive: 'Inactive',
  }[sub.status] || sub.status;
  const tone =
    sub.status === 'active'    ? 'var(--ok)'
  : sub.status === 'trialing'  ? 'var(--accent)'
  : sub.status === 'past_due'  ? 'var(--warn)'
  : sub.status === 'suspended' ? 'var(--danger)'
  : 'var(--muted)';

  return (
    <div id="billing" className="card" style={{ padding: 22, scrollMarginTop: 80 }}>
      <div className="metric-label" style={{ marginBottom: 8 }}>Subscription</div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12 }}>
        <span style={{
          padding: '3px 10px', borderRadius: 99,
          background: 'color-mix(in srgb, ' + tone + ' 14%, transparent)',
          color: tone, fontSize: 11, fontWeight: 700, letterSpacing: '0.06em',
          textTransform: 'uppercase',
        }}>{statusLabel}</span>
        {sub.cancelAtPeriodEnd && sub.isActive && sub.periodEndsAt && (
          <span style={{ fontSize: 12.5, color: 'var(--warn)' }}>
            Cancelled. Access until {new Date(sub.periodEndsAt).toLocaleDateString()}.
          </span>
        )}
        {!sub.cancelAtPeriodEnd && sub.daysRemaining != null && (sub.status === 'trialing' || sub.status === 'active') && (
          <span style={{ fontSize: 12.5, color: 'var(--fg-2)' }}>
            {sub.daysRemaining === 0
              ? 'Renews today'
              : `${sub.status === 'trialing' ? 'Trial ends' : 'Renews'} in ${sub.daysRemaining} day${sub.daysRemaining === 1 ? '' : 's'}`}
          </span>
        )}
      </div>

      <p style={{ margin: '0 0 10px', fontSize: 12.5, color: 'var(--muted)', lineHeight: 1.5 }}>
        Includes 600 Ivy assistant messages a month, reset on the 1st. The meter on the <Link to="/ivy" style={{ color: 'var(--accent)' }}>Ivy page</Link> shows where you stand.
      </p>

      <p style={{ margin: '0 0 14px', fontSize: 13, color: 'var(--fg-2)', lineHeight: 1.55 }}>
        {sub.status === 'active' && sub.source === 'apple'
          ? 'Your subscription is billed by Apple. Change or cancel it in the App Store; access runs to the end of the paid period.'
        : sub.status === 'active'
          ? 'Open the Stripe billing portal to update your card, view past invoices, or cancel.'
        : sub.status === 'past_due'
          ? "Stripe couldn't charge your card. Open the billing portal to update it - your access will resume automatically once the next attempt succeeds."
        : sub.status === 'trialing' && sub.trialHasCard && sub.cancelAtPeriodEnd
          ? 'You are on the free trial and renewal is off, so you will not be charged. Your business tools switch off when the trial ends.'
        : sub.status === 'trialing' && sub.trialHasCard
          ? (sub.source === 'apple'
              ? `You are on the free trial. When it ends${sub.trialEndsAt ? ` on ${new Date(sub.trialEndsAt).toLocaleDateString()}` : ''}, Apple charges your Apple ID and the plan renews by itself until you cancel. To avoid the charge, cancel at least a day before in the App Store.`
              : `You are on the free trial. When it ends${sub.trialEndsAt ? ` on ${new Date(sub.trialEndsAt).toLocaleDateString()}` : ''}, your card is charged and the plan renews by itself until you cancel. To avoid the charge, cancel before then with Manage subscription.`)
        : sub.status === 'trialing'
          ? `You're on the free trial. Subscribe any time to keep access after it ends.`
          : 'Subscribe to keep using the business app. The client portal stays free either way.'}
      </p>

      {err && (
        <div style={{
          padding: '8px 12px', borderRadius: 8, marginBottom: 12,
          background: 'rgba(155,44,44,0.08)', border: '1px solid rgba(155,44,44,0.25)',
          color: 'var(--danger)', fontSize: 12.5,
        }}>{err}</div>
      )}

      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
        {sub.stripeCustomerId || sub.trialHasCard || sub.status === 'active' || sub.status === 'past_due' || sub.status === 'cancelled' ? (
          <button className="btn btn-outline" onClick={openPortal} disabled={busy}>
            {busy ? 'Opening…' : (sub.source === 'apple' ? 'Manage in the App Store' : 'Manage subscription')} <Icons.Arrow size={12} sw={2}/>
          </button>
        ) : null}
        {isNative() && isIos() && (
          <button className="btn btn-outline" onClick={redeemCode} disabled={busy}>
            {busy ? 'Opening…' : 'Redeem a promo code'}
          </button>
        )}
        {/* Also during a trial with no card on file: this is where that owner
            subscribes (the "trial ends soon" banner sends them here). */}
        {/* iPhone app: this button starts Ivy's web checkout, so it shows only
            where that is offered; Apple's purchase lives on the paywall. */}
        {(!sub.isActive || (sub.status === 'trialing' && !sub.trialHasCard)) && (!(isNative() && isIos()) || iosPay.web) && (
          <button className="btn btn-primary" onClick={subscribeNow} disabled={busy} data-plan-subscribe>
            {busy ? 'Redirecting…' : (sub.status === 'cancelled' ? 'Resubscribe' : 'Subscribe')} <Icons.Arrow size={12} sw={2}/>
          </button>
        )}
        {confirmingSubscribe && (
          <AutoRenewalDisclosureModal
            onCancel={() => setConfirmingSubscribe(false)}
            onConfirm={confirmSubscribe}
            busy={busy}
          />
        )}
      </div>
    </div>
  );
}

// Push-notifications opt-in. Real `Notification.requestPermission()` only
// works inside a user gesture, so the toggle has to be a plain button -
// no auto-prompt on mount. Once granted, the browser remembers; we just
// reflect the current state on every render.
function NotificationsCard() {
  const [supported, setSupported] = useState(true);
  const [perm, setPerm]   = useState('default');
  const [active, setActive] = useState(false);
  const [busy, setBusy]   = useState(false);
  const [err, setErr]     = useState(null);
  const cardRef = useRef(null);
  const [searchParams] = useSearchParams();

  // Honor /account?tab=notifications (used by email unsubscribe links)
  // by scrolling the card into view on first paint.
  useEffect(() => {
    if (searchParams.get('tab') !== 'notifications') return;
    const node = cardRef.current;
    if (!node) return;
    const t = setTimeout(() => node.scrollIntoView({ behavior: 'smooth', block: 'start' }), 100);
    return () => clearTimeout(t);
  }, [searchParams]);

  const refresh = async () => {
    if (!pushSupported()) { setSupported(false); return; }
    setPerm(permissionState());
    try {
      const sub = await getSubscription();
      setActive(!!sub);
    } catch {
      setActive(false);
    }
  };

  useEffect(() => { refresh(); }, []);

  const enable = async () => {
    setBusy(true); setErr(null);
    try {
      await subscribePush();
      await refresh();
    } catch (e) {
      setErr(e.message || 'Could not enable notifications');
    } finally {
      setBusy(false);
    }
  };

  const disable = async () => {
    setBusy(true); setErr(null);
    try {
      await unsubscribePush();
      await refresh();
    } catch (e) {
      setErr(e.message || 'Could not disable notifications');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div ref={cardRef} id="notifications" className="card" style={{ padding: 22, scrollMarginTop: 80 }}>
      <div className="metric-label" style={{ marginBottom: 8 }}>Notifications</div>
      <h3 style={{ margin: '0 0 6px', fontSize: 16, fontWeight: 600 }}>Push notifications</h3>
      <p style={{ margin: '0 0 14px', fontSize: 13, color: 'var(--fg-2)', lineHeight: 1.55 }}>
        Get notified the moment something needs you - new messages, signed
        documents, paid invoices, booking confirmations, and reminders for
        clients who haven't completed their forms yet. We never use these for
        marketing.
      </p>

      {!supported && (
        <div style={{
          padding: '8px 12px', borderRadius: 8, fontSize: 12.5,
          background: 'var(--surface-2)', color: 'var(--fg-2)',
        }}>
          This browser doesn't support push notifications. Try Chrome, Edge,
          Firefox, or install Ivy to your home screen on iOS.
        </div>
      )}

      {supported && perm === 'denied' && (
        <div style={{
          padding: '10px 12px', borderRadius: 8, fontSize: 12.5,
          background: 'rgba(155,44,44,0.08)', border: '1px solid rgba(155,44,44,0.25)',
          color: 'var(--danger)',
        }}>
          Notifications are blocked for this site. Open your browser's site
          settings, allow notifications for Ivy, and reload this page.
        </div>
      )}

      {supported && perm !== 'denied' && (
        <>
          {err && (
            <div style={{
              padding: '8px 12px', borderRadius: 8, marginBottom: 12,
              background: 'rgba(155,44,44,0.08)', border: '1px solid rgba(155,44,44,0.25)',
              color: 'var(--danger)', fontSize: 12.5,
            }}>{err}</div>
          )}
          {active ? (
            <>
              <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', marginBottom: 14 }}>
                <span style={{ fontSize: 12, color: 'var(--ok)', display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                  <Icons.Check size={12} sw={2.4}/> Notifications are on for this device.
                </span>
                <button className="btn btn-outline" onClick={disable} disabled={busy}
                  style={{ padding: '6px 12px', fontSize: 12 }}>
                  {busy ? 'Turning off…' : 'Turn off on this device'}
                </button>
              </div>
              <NotificationPrefs/>
            </>
          ) : (
            <button className="btn btn-primary" onClick={enable} disabled={busy}>
              {busy ? 'Enabling…' : 'Enable notifications'}
            </button>
          )}
        </>
      )}
      {/* Email choices do not depend on this browser's push: when push is
          off or unsupported here, still show the email switches (including
          Ivy marketing and finish sign-up reminders). */}
      {!(supported && perm !== 'denied' && active) && (
        <div style={{ marginTop: 18 }}><NotificationPrefs emailOnly/></div>
      )}
      <DigestPrefs/>
    </div>
  );
}

// Group-chat digest opt-in for the owner. Mirrors the client-portal
// section in ClientNotifications.jsx so owners can also turn it off.
function DigestPrefs() {
  const [prefs, setPrefs] = useState(null);
  const [err, setErr] = useState(null);
  useEffect(() => {
    api.get('/me/notification-prefs').then((r) => setPrefs(r.prefs))
      .catch(() => { /* silent - defaults */ });
  }, []);
  const toggle = async () => {
    const next = !(prefs?.digestGroupsDaily !== false);
    setPrefs((p) => ({ ...(p || {}), digestGroupsDaily: next }));
    try {
      const r = await api.patch('/me/notification-prefs', { digestGroupsDaily: next });
      setPrefs(r.prefs);
    } catch (e) {
      setPrefs((p) => ({ ...(p || {}), digestGroupsDaily: !next }));
      setErr(e.message || 'Could not update');
    }
  };
  return (
    <div style={{ marginTop: 18, paddingTop: 18, borderTop: '1px solid var(--border)' }}>
      <h3 style={{ margin: '0 0 6px', fontSize: 16, fontWeight: 600 }}>Group chat digest</h3>
      {err && <div style={{ color: 'var(--danger)', fontSize: 12, marginBottom: 8 }}>{err}</div>}
      <label style={{ display: 'flex', alignItems: 'flex-start', gap: 12, padding: '8px 0', cursor: 'pointer' }}>
        <input type="checkbox"
          checked={prefs?.digestGroupsDaily !== false}
          onChange={toggle} style={{ marginTop: 2 }}/>
        <div>
          <div style={{ fontSize: 14, fontWeight: 500 }}>Daily group recap email</div>
          <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2, lineHeight: 1.45 }}>
            One morning email summarizing every unread group message. Turn off if push is enough.
          </div>
        </div>
      </label>
    </div>
  );
}

// Per-type opt-out toggles. Lives below the device-level enable/disable
// row so the workflow reads top-down: turn ON in this browser, then
// pick which notification types you want to receive. Each toggle PATCHes
// /api/me/notifications optimistically - server is authoritative on
// the next page load.
const PUSH_LABELS = {
  messages:  { label: 'Messages',  hint: 'New chat messages from clients (or businesses, if you\'re a client).' },
  bookings:  { label: 'Booking alerts',  hint: 'New bookings and reminders about your upcoming appointments. Choose when reminders come in Calendar > Reminders.' },
  documents: { label: 'Documents', hint: 'Documents to sign, signatures completed, overdue reminders.' },
  payments:  { label: 'Payments',  hint: 'Invoices paid by clients via Stripe.' },
  support:   { label: 'Support',   hint: 'When Ivy Support replies to your conversation.' },
  engagement: { label: 'Streak and setup nudges', hint: 'An evening reminder to keep your streak going (never on a day your accountability partner already checked in), and setup tips.' },
  client_optouts: { label: 'Client email opt-outs', hint: 'When a client unsubscribes from your emails.' },
  shops: { label: 'Shop pages', hint: 'Shop page invites, and when a business joins or leaves a shop page you run.' },
};
const EMAIL_LABELS = {
  bookings:  { label: 'Booking alerts',  hint: 'Booking, cancellation and reminder emails about your appointments. Choose when reminders come in Calendar > Reminders.' },
  invoices:  { label: 'Invoices',  hint: 'Invoices and quotes you receive, plus paid-receipt emails.' },
  documents: { label: 'Documents', hint: 'Signature requests + reminders when a document is waiting.' },
  messages:  { label: 'Messages',  hint: 'When the other side of a chat thread replies.' },
  marketing: { label: 'Tips, product news and offers from Ivy', hint: 'Optional. The same choice as the box at sign-up. Turn it on or off any time.' },
  billing:   { label: 'Subscription billing', hint: 'Trial tips, plan-ending notices and cancellation confirmations. Emails about a charge (your purchase, a renewal, a trial about to become a paid plan, a failed payment) always send.' },
  reports:   { label: 'Weekly business recap', hint: 'Your weekly recap of bookings and revenue, plus setup reminders.' },
  client_optouts: { label: 'Client email opt-outs', hint: 'An email when a client unsubscribes from your emails, at most one per client per day. Only the client can turn their emails back on.' },
  signup_reminders: { label: 'Finish sign-up reminders', hint: 'Up to three short emails if you create an account but have not started your trial yet. They stop once you start.' },
  shops: { label: 'Shop pages', hint: 'An email when a shop page invites you, and when a business joins or leaves a shop page you run.' },
};

function NotificationPrefs({ emailOnly = false }) {
  const arrivedByTabs = !!useLocation().state?.viaTabs;
  const [emailsOpen, setEmailsOpen] = useState(!arrivedByTabs);
  const [pushPrefs, setPushPrefs] = useState(null);
  const [emailPrefs, setEmailPrefs] = useState(null);
  const [pushTypes, setPushTypes] = useState([]);
  const [emailTypes, setEmailTypes] = useState([]);
  const [busy, setBusy] = useState(null);
  const [err, setErr] = useState(null);
  // Ivy marketing consent (users.marketing_consent_at). Shown in place of
  // the bare 'marketing' category switch so there is one clear choice.
  const [marketingOn, setMarketingOn] = useState(null);

  useEffect(() => {
    let cancelled = false;
    api.get('/me/notification-prefs')
      .then((r) => { if (!cancelled) setMarketingOn(!!r?.prefs?.marketingEmails); })
      .catch(() => { if (!cancelled) setMarketingOn(false); });
    api.get('/me/notifications')
      .then((r) => {
        if (cancelled) return;
        setPushPrefs(r.pushPrefs || r.prefs || {});
        setEmailPrefs(r.emailPrefs || {});
        // 'shops' is left out of the server lists (1.0.5 has no label for it);
        // this app draws it whenever the server knows the setting.
        const withShops = (list, prefs) => (prefs && 'shops' in prefs && !list.includes('shops') ? [...list, 'shops'] : list);
        setPushTypes(withShops(r.pushTypes || r.types || [], r.pushPrefs || r.prefs));
        // 'programs' emails go to clients (their own per-business switch), never to owners.
        setEmailTypes(withShops((r.emailTypes || []).filter((t) => t !== 'programs'), r.emailPrefs));
      })
      .catch((e) => { if (!cancelled) setErr(e.message); });
    return () => { cancelled = true; };
  }, []);

  const togglePush = async (type) => {
    if (!pushPrefs) return;
    const next = !pushPrefs[type];
    setPushPrefs((p) => ({ ...p, [type]: next }));
    setBusy(`push-${type}`); setErr(null);
    try {
      const r = await api.patch('/me/notifications', { pushPrefs: { [type]: next } });
      setPushPrefs(r.pushPrefs || r.prefs);
    } catch (e) {
      setPushPrefs((p) => ({ ...p, [type]: !next }));
      setErr(e.message || 'Could not update');
    } finally { setBusy(null); }
  };

  const toggleMarketing = async () => {
    const next = !marketingOn;
    setMarketingOn(next);
    setBusy('email-marketing'); setErr(null);
    try {
      const r = await api.patch('/me/notification-prefs', { marketingEmails: next });
      setMarketingOn(!!r?.prefs?.marketingEmails);
      setEmailPrefs((p) => (p ? { ...p, marketing: next } : p));
    } catch (e) {
      setMarketingOn(!next);
      setErr(e.message || 'Could not update');
    } finally { setBusy(null); }
  };

  const toggleEmail = async (type) => {
    if (type === 'marketing') return toggleMarketing();
    if (!emailPrefs) return;
    const next = !emailPrefs[type];
    setEmailPrefs((p) => ({ ...p, [type]: next }));
    setBusy(`email-${type}`); setErr(null);
    try {
      const r = await api.patch('/me/notifications', { emailPrefs: { [type]: next } });
      setEmailPrefs(r.emailPrefs);
    } catch (e) {
      setEmailPrefs((p) => ({ ...p, [type]: !next }));
      setErr(e.message || 'Could not update');
    } finally { setBusy(null); }
  };

  return (
    <div style={{ borderTop: '1px solid var(--border)', paddingTop: 14 }}>
      {err && (
        <div style={{
          padding: '6px 10px', borderRadius: 8, fontSize: 12,
          background: 'rgba(155,44,44,0.08)', color: 'var(--danger)',
          border: '1px solid rgba(155,44,44,0.25)', marginBottom: 10,
        }}>{err}</div>
      )}
      {!pushPrefs && !emailPrefs && (
        <div style={{ fontSize: 12.5, color: 'var(--muted)' }}>Loading preferences…</div>
      )}

      {pushPrefs && !emailOnly && (
        <>
          <div className="metric-label" style={{ marginBottom: 8 }}>Push notifications</div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 18 }}>
            <AccountabilityPartnerRow/>
            {pushTypes.map((t) => {
              const meta = PUSH_LABELS[t] || { label: t, hint: '' };
              const on = pushPrefs[t] !== false;
              const busyKey = `push-${t}`;
              return (
                <label key={t} style={{
                  display: 'flex', alignItems: 'flex-start', gap: 12,
                  padding: '10px 12px', borderRadius: 10,
                  background: 'var(--surface-2)', border: '1px solid var(--border)',
                  cursor: busy === busyKey ? 'wait' : 'pointer',
                }}>
                  <Switch checked={on} disabled={busy === busyKey} onChange={() => togglePush(t)}/>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 13, fontWeight: 600 }}>{meta.label}</div>
                    <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 2, lineHeight: 1.45 }}>
                      {meta.hint}
                    </div>
                  </div>
                </label>
              );
            })}
          </div>
        </>
      )}

      {/* Push is off on this device, so the push list above is hidden: the
          accountability partner's switch still shows (it also covers email
          and the in-app reminders). */}
      {emailOnly && (
        <div style={{ marginBottom: 18 }}><AccountabilityPartnerRow/></div>
      )}
      {emailPrefs && emailTypes.length > 0 && (
        <>
          {/* A dozen switches is a lot to scroll past, so the list is folded
              until asked for. A "manage your emails" link from an email
              arrives with it open. */}
          <button type="button" onClick={() => setEmailsOpen((o) => !o)} aria-expanded={emailsOpen} data-email-prefs-toggle
            style={{ width: '100%', display: 'flex', alignItems: 'center', gap: 10, padding: '2px 0', marginBottom: emailsOpen ? 8 : 0, cursor: 'pointer', textAlign: 'left' }}>
            <span className="metric-label" style={{ flex: 1 }}>Email notifications</span>
            <span style={{ fontSize: 12.5, color: 'var(--muted)' }}>
              {emailTypes.filter((t) => (t === 'marketing' ? !!marketingOn : emailPrefs[t] !== false)).length} of {emailTypes.length} on
            </span>
            <Icons.ArrowDown size={13} sw={1.8} stroke="var(--muted)" style={{ transform: emailsOpen ? 'rotate(180deg)' : 'none', transition: 'transform .15s' }}/>
          </button>
          {emailsOpen && (<>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {emailTypes.map((t) => {
              const meta = EMAIL_LABELS[t] || { label: t, hint: '' };
              const on = t === 'marketing' ? !!marketingOn : emailPrefs[t] !== false;
              const busyKey = `email-${t}`;
              return (
                <label key={t} style={{
                  display: 'flex', alignItems: 'flex-start', gap: 12,
                  padding: '10px 12px', borderRadius: 10,
                  background: 'var(--surface-2)', border: '1px solid var(--border)',
                  cursor: busy === busyKey ? 'wait' : 'pointer',
                }}>
                  <Switch checked={on} disabled={busy === busyKey} onChange={() => toggleEmail(t)}/>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 13, fontWeight: 600 }}>{meta.label}</div>
                    <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 2, lineHeight: 1.45 }}>
                      {meta.hint}
                    </div>
                  </div>
                </label>
              );
            })}
          </div>
          <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 10, lineHeight: 1.5 }}>
            Account-critical emails (sign-up verification, password reset, payment failure, account deletion) always send.
          </div>
          </>)}
        </>
      )}
    </div>
  );
}

// Brief "Saved" that fades in (shared enter animation) each time a field
// autosave lands, then clears itself after 1.8s.
function SavedHint({ tick }) {
  const [show, setShow] = useState(false);
  useEffect(() => {
    if (!tick) return undefined;
    setShow(true);
    const t = setTimeout(() => setShow(false), 1800);
    return () => clearTimeout(t);
  }, [tick]);
  if (!show) return null;
  return (
    <div key={tick} className="page-enter" style={{ fontSize: 11.5, color: 'var(--ok)', marginTop: 6, fontWeight: 600 }}>
      Saved
    </div>
  );
}

// Tiny iOS-style toggle. Inline-styled because we already have a few
// in the app and another generic component is not worth it.
function Switch({ checked, disabled, onChange }) {
  return (
    <button type="button" role="switch" aria-checked={checked}
      onClick={onChange} disabled={disabled}
      style={{
        flexShrink: 0, marginTop: 1,
        width: 36, height: 22, borderRadius: 999,
        background: checked ? 'var(--accent)' : 'var(--border-strong)',
        border: 0, padding: 2,
        cursor: disabled ? 'wait' : 'pointer',
        opacity: disabled ? 0.6 : 1,
      }}>
      <span className="switch-thumb" style={{
        display: 'block',
        width: 18, height: 18, borderRadius: 999,
        background: '#fff',
        transform: checked ? 'translateX(14px)' : 'translateX(0)',
        boxShadow: '0 1px 2px rgba(0,0,0,0.15)',
      }}/>
    </button>
  );
}

// Navigation customization. Lets an owner hide sidebar tabs they don't use
// (and re-add them here). Persists to users.ui_prefs.hiddenNav via
// /api/me/nav-prefs; after each save we refresh the auth user so the sidebar,
// mobile drawer, bottom bar, and command palette all update immediately.
// Dashboard + Ivy are always shown (not listed here). Hiding is cosmetic:
// the routes still work via deep links + the command palette (⌘K).
function NavigationCard() {
  const { user, refresh } = useAuth();
  const items = hideableNav();
  const [hidden, setHidden] = useState(() => new Set(user?.ui_prefs?.hiddenNav || []));
  const [busy, setBusy] = useState(null); // nav id currently saving
  const [err, setErr] = useState(null);

  const persist = async (nextSet, savingId) => {
    setBusy(savingId); setErr(null);
    const prev = hidden;
    setHidden(nextSet); // optimistic
    try {
      await api.patch('/me/nav-prefs', { hiddenNav: [...nextSet] });
      await refresh(); // re-read the auth user so every nav surface updates
    } catch (e) {
      setHidden(prev); // rollback
      setErr(e.message || 'Could not save');
    } finally { setBusy(null); }
  };

  const toggle = (id) => {
    const next = new Set(hidden);
    if (next.has(id)) next.delete(id); else next.add(id);
    persist(next, id);
  };
  const showAll = () => { if (hidden.size) persist(new Set(), '__all__'); };

  const hiddenCount = hidden.size;

  return (
    <div className="card" style={{ padding: 22 }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' }}>
        <h2 style={{ margin: 0, fontSize: 16 }}>Navigation</h2>
        <span style={{ fontSize: 12.5, color: 'var(--muted)' }}>
          Show only the tabs you use. Hidden tabs still work from search (⌘K) and direct links.
        </span>
        {hiddenCount > 0 && (
          <button type="button" onClick={showAll} disabled={busy === '__all__'}
            className="btn btn-ghost" style={{ marginLeft: 'auto', fontSize: 12.5, padding: '4px 10px' }}>
            {busy === '__all__' ? 'Resetting…' : 'Show all'}
          </button>
        )}
      </div>

      {err && (
        <div style={{
          marginTop: 12, padding: '6px 10px', borderRadius: 8, fontSize: 12,
          background: 'rgba(155,44,44,0.08)', color: 'var(--danger)', border: '1px solid rgba(155,44,44,0.25)',
        }}>{err}</div>
      )}

      <div style={{ marginTop: 14, display: 'flex', flexDirection: 'column', gap: 4 }}>
        <NavToggleRow icon="Home" label="Home" section="Home" locked/>
        <NavToggleRow icon="Spark" label="Ivy" section="Home" locked/>
        {items.map((n) => (
          <NavToggleRow key={n.id} icon={n.icon} label={n.label} section={n.section}
            visible={!hidden.has(n.id)} busy={busy === n.id} onToggle={() => toggle(n.id)}/>
        ))}
      </div>
    </div>
  );
}

function NavToggleRow({ icon, label, section, visible = true, locked = false, busy = false, onToggle }) {
  const Icon = Icons[icon] || Icons.More;
  return (
    <div style={{
      display: 'flex', alignItems: 'center', gap: 12, padding: '9px 10px', borderRadius: 10,
      background: 'var(--surface-2)', border: '1px solid var(--border)',
    }}>
      <span style={{
        width: 28, height: 28, borderRadius: 8, flexShrink: 0,
        background: 'var(--surface)', color: visible || locked ? 'var(--accent)' : 'var(--muted-2)',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
      }}><Icon size={15} sw={1.8}/></span>
      <span style={{ flex: 1, minWidth: 0 }}>
        <span style={{ fontSize: 13.5, fontWeight: 600 }}>{label}</span>
        {section && <span style={{ fontSize: 11, color: 'var(--muted)', marginLeft: 8 }}>{section}</span>}
      </span>
      {locked ? (
        <span style={{ fontSize: 11.5, color: 'var(--muted)', fontWeight: 600 }}>Always on</span>
      ) : (
        <button type="button" role="switch" aria-checked={visible} aria-label={`${visible ? 'Hide' : 'Show'} ${label}`}
          onClick={onToggle} disabled={busy}
          style={{
            width: 42, height: 24, borderRadius: 999, position: 'relative', flexShrink: 0,
            border: 'none', cursor: busy ? 'wait' : 'pointer', transition: 'background .15s',
            background: visible ? 'var(--accent)' : 'var(--border-strong)', opacity: busy ? 0.6 : 1,
          }}>
          <span style={{
            position: 'absolute', top: 3, left: visible ? 21 : 3, width: 18, height: 18, borderRadius: 999,
            background: '#fff', transition: 'left .15s',
          }}/>
        </button>
      )}
    </div>
  );
}

// Lightweight support inbox. Users post a question, the super-admin sees
// it in /admin → Support and replies. Polls every 15s when the panel is
// open so a reply lands without a manual refresh.
function SupportCard() {
  const [data, setData] = useState(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr]   = useState(null);
  // Deep-link: the admin reply push notification routes to
  // /account?support=1 (see api/admin/support.js sendPushToUser).
  // Auto-open the chat so the user lands where their reply lives,
  // not on a collapsed card they have to find + click.
  const [searchParams, setSearchParams] = useSearchParams();
  const [open, setOpen] = useState(() => searchParams.get('support') === '1');
  useEffect(() => {
    if (searchParams.get('support') === '1' && !open) setOpen(true);
    // Strip the param after consuming so a refresh + later collapse
    // doesn't re-open against the user's later choice.
    if (searchParams.get('support')) {
      const next = new URLSearchParams(searchParams);
      next.delete('support');
      setSearchParams(next, { replace: true });
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const load = async () => {
    try {
      const r = await api.get('/support');
      setData(r);
    } catch (e) { setErr(e.message); }
  };

  // Initial load when the panel opens. The recurring poll is wired
  // through useIntervalWhenVisible below so a backgrounded tab stops
  // hammering /support - at scale that's the difference between
  // baseline RPS being "active users" and "every stale open tab."
  useEffect(() => { if (open) load(); }, [open]);
  useIntervalWhenVisible(load, 15000, open);

  const send = async () => {
    const t = text.trim();
    if (!t) return;
    setBusy(true); setErr(null);
    try {
      await api.post('/support', { text: t });
      setText('');
      await load();
    } catch (e) { setErr(e.message); }
    finally { setBusy(false); }
  };

  return (
    <div className="card" style={{ padding: 22 }}>
      <div className="metric-label" style={{ marginBottom: 8 }}>Help</div>
      <h3 style={{ margin: '0 0 6px', fontSize: 16, fontWeight: 600 }}>Contact support</h3>
      <p style={{ margin: '0 0 14px', fontSize: 13, color: 'var(--fg-2)', lineHeight: 1.55 }}>
        Stuck on something or have feedback? Send us a message - we'll
        reply right here. You'll get a push notification when we do
        (if you've enabled them).
      </p>
      {!open ? (
        <button onClick={() => setOpen(true)} className="btn btn-outline">
          <Icons.Chat size={13} sw={1.7}/> Open support chat
        </button>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{
            background: 'var(--surface-2)', borderRadius: 10, padding: 10,
            maxHeight: 320, overflow: 'auto',
            display: 'flex', flexDirection: 'column', gap: 8,
            border: '1px solid var(--border)',
          }}>
            {data?.messages?.length ? data.messages.map((m) => (
              <div key={m.id} style={{
                alignSelf: m.sender === 'user' ? 'flex-end' : 'flex-start',
                maxWidth: '82%',
                padding: '8px 12px', borderRadius: 12,
                fontSize: 13.5, lineHeight: 1.5,
                background: m.sender === 'user' ? 'var(--accent)' : 'var(--surface)',
                color: m.sender === 'user' ? 'var(--accent-ink)' : 'var(--fg)',
                border: m.sender === 'user' ? 'none' : '1px solid var(--border)',
                whiteSpace: 'pre-wrap',
              }}>{m.text}</div>
            )) : (
              <div style={{ fontSize: 12.5, color: 'var(--muted)', textAlign: 'center', padding: 16 }}>
                No messages yet. Send one below to start the conversation.
              </div>
            )}
          </div>
          {err && (
            <div style={{
              padding: '6px 10px', borderRadius: 8, fontSize: 12,
              background: 'rgba(155,44,44,0.08)', color: 'var(--danger)',
              border: '1px solid rgba(155,44,44,0.25)',
            }}>{err}</div>
          )}
          <div style={{ display: 'flex', gap: 8 }}>
            <input value={text} onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); send(); } }}
              placeholder="What's on your mind?" disabled={busy}
              style={{
                flex: 1, padding: '10px 12px', borderRadius: 10,
                background: 'var(--surface-2)', border: '1px solid var(--border-strong)',
                color: 'var(--fg)', fontSize: 13.5, outline: 'none',
              }}/>
            <button onClick={send} disabled={busy || !text.trim()}
              className="btn btn-primary" style={{ padding: '8px 14px' }} aria-label="Send">
              <Icons.Arrow size={13} sw={2}/>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// Replay walkthrough card. Resets walkthrough_completed_at server-side,
// then redirects to /dashboard?walkthrough=1 so AppShell auto-launches
// the tour from the override URL flag (no second refetch needed).
function WalkthroughCard() {
  const { ctx, refresh } = useUserContext();
  const nav = useNavigate();
  const [busy, setBusy] = useState(false);

  if (!ctx?.isOwner) return null;
  const seen = !!ctx.walkthroughCompletedAt;

  const replay = async () => {
    setBusy(true);
    try {
      await api.post('/me/walkthrough', { reset: true });
      await refresh();
      nav('/dashboard?walkthrough=1');
    } catch {
      // Best-effort - fall back to URL flag even if the reset POST hiccups.
      nav('/dashboard?walkthrough=1');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card" style={{ padding: 22 }}>
      <div className="metric-label" style={{ marginBottom: 8 }}>App tour</div>
      <h3 style={{ margin: '0 0 6px', fontSize: 16, fontWeight: 600 }}>
        {seen ? 'Replay the walkthrough' : 'Take the walkthrough'}
      </h3>
      <p style={{ margin: '0 0 14px', fontSize: 13, color: 'var(--fg-2)', lineHeight: 1.55 }}>
        A 1-minute tour through every section of Ivy. Doesn't touch any of
        your data - start it any time you'd like a refresher.
      </p>
      <button onClick={replay} disabled={busy}
        className="btn btn-outline">
        <Icons.Trending size={13} sw={1.7}/> {busy ? 'Loading…' : (seen ? 'Replay walkthrough' : 'Start walkthrough')}
      </button>
    </div>
  );
}

// Replay the setup wizard. Sends the owner to /onboarding?replay=1, which
// starts the wizard fresh at the welcome step with their existing settings
// pre-filled. It does NOT reset onboarded_at, so walking through again (or
// closing it midway) never re-traps them behind the onboarding gate.
function SetupReplayCard() {
  const { ctx } = useUserContext();
  const nav = useNavigate();
  if (!ctx?.isOwner) return null;

  return (
    <div className="card" style={{ padding: 22 }}>
      <div className="metric-label" style={{ marginBottom: 8 }}>Setup</div>
      <h3 style={{ margin: '0 0 6px', fontSize: 16, fontWeight: 600 }}>
        Replay setup
      </h3>
      <p style={{ margin: '0 0 14px', fontSize: 13, color: 'var(--fg-2)', lineHeight: 1.55 }}>
        Step back through the setup wizard - business details, services,
        availability, branding and more. Your current settings are pre-filled
        and nothing is reset.
      </p>
      <button onClick={() => nav('/onboarding?replay=1')} className="btn btn-outline">
        <Icons.Spark size={13} sw={1.7}/> Replay setup
      </button>
    </div>
  );
}

// Branding: logo + accent color + email signature + business name.
// Drives every client-facing email (invoices, documents, booking
// reminders, etc.) so the recipient sees the OWNER'S brand instead of
// Ivy's defaults. Saves field-by-field - no big "Save" button.
function BrandingCard() {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState(null);
  const [savingField, setSavingField] = useState(null);
  const [savedTick, setSavedTick] = useState(0); // bumps when a field save lands → brief "Saved"
  const [uploading, setUploading] = useState(false);

  // Local edit buffers so we can save on blur instead of every keystroke.
  const [name, setName] = useState('');
  const [accent, setAccent] = useState('#2E3168');
  const [signature, setSignature] = useState('');
  const [mailingAddress, setMailingAddress] = useState('');

  useEffect(() => {
    let live = true;
    api.get('/account/branding')
      .then((r) => {
        if (!live) return;
        setData(r.branding);
        setName((r.branding || {}).businessName || '');
        setAccent(r.branding.accentColor || '#2E3168');
        setSignature(r.branding.emailSignature || '');
        setMailingAddress(r.branding.mailingAddress || '');
      })
      .catch((e) => live && setErr(e))
      .finally(() => live && setLoading(false));
    return () => { live = false; };
  }, []);

  const save = async (patch, key) => {
    setSavingField(key); setErr(null);
    try {
      const r = await api.patch('/account/branding', patch);
      setData(r.branding);
      setSavedTick(Date.now());
    } catch (e) { setErr(e); }
    finally { setSavingField(null); }
  };

  const onPickLogo = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > 10 * 1024 * 1024) { setErr(new Error('Logo must be under 10 MB')); return; }
    setUploading(true); setErr(null);
    try {
      const { uploadFile: upload } = await import('../../lib/blobUpload.js');
      const { prepareLogoFile } = await import('../../lib/logoFile.js');
      const logo = await prepareLogoFile(file);
      const result = await upload(logo.name, logo, {
        access: 'public',
        handleUploadUrl: '/api/account/branding-logo-token',
        contentType: logo.type,
      });
      await save({ logoUrl: result.url, logoPathname: result.pathname }, 'logo');
    } catch (ex) { setErr(ex); }
    finally { setUploading(false); }
  };
  const removeLogo = () => save({ logoUrl: null, logoPathname: null }, 'logo');

  if (loading) {
    return (
      <div className="card" style={{ padding: 22 }}>
        <div className="metric-label" style={{ marginBottom: 8 }}>Email branding</div>
        <div style={{ fontSize: 13, color: 'var(--muted)' }}>Loading…</div>
      </div>
    );
  }

  return (
    <div className="card" style={{ padding: 22 }}>
      <div className="metric-label" style={{ marginBottom: 8 }}>Brand</div>
      <h3 style={{ margin: '0 0 6px', fontSize: 16, fontWeight: 600 }}>Make every email and invoice feel like yours</h3>
      <p style={{ margin: '0 0 18px', fontSize: 13, color: 'var(--fg-2)', lineHeight: 1.55 }}>
        Your logo and brand color appear on every invoice, document, and
        booking email your clients receive. Replies route to your inbox.
        Fonts and layouts for invoices live in{' '}
        <a href="/finance?design=1" style={{ color: 'var(--accent)' }}>Money → Invoice design</a>.
      </p>

      {/* Logo */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 16, marginBottom: 18 }}>
        <div style={{
          width: 88, height: 88, borderRadius: 12,
          background: 'var(--surface-2)', border: '1px solid var(--border)',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          overflow: 'hidden', flexShrink: 0,
        }}>
          {data?.logoUrl
            ? <img src={data.logoUrl} alt="" style={{ maxWidth: '85%', maxHeight: '85%', objectFit: 'contain' }}/>
            : <Icons.Image size={28} stroke="var(--muted)"/>}
        </div>
        <div style={{ flex: 1 }}>
          <div style={{ fontWeight: 600, fontSize: 13.5, marginBottom: 4 }}>Logo</div>
          <div style={{ fontSize: 11.5, color: 'var(--muted)', marginBottom: 10 }}>
            PNG, JPG, WebP, or SVG. Up to 10 MB. Renders at 42px tall in emails.
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <label className="btn btn-outline" style={{ cursor: 'pointer', fontSize: 12 }}>
              <Icons.Paperclip size={12}/> {uploading ? 'Uploading…' : (data?.logoUrl ? 'Replace' : 'Upload')}
              <input type="file" accept="image/*" onChange={onPickLogo}
                disabled={uploading} style={{ display: 'none' }}/>
            </label>
            {data?.logoUrl && (
              <button className="btn btn-ghost" onClick={removeLogo}
                disabled={savingField === 'logo'}
                style={{ color: 'var(--danger)', fontSize: 12 }}>
                Remove
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Business name */}
      <div style={{ marginBottom: 18 }}>
        <label style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 6, fontWeight: 500, display: 'block' }}>
          Business name
        </label>
        <input value={name} onChange={(e) => setName(e.target.value)}
          onBlur={() => name !== (data?.businessName || '') && save({ businessName: name }, 'name')}
          placeholder="e.g., Calm Hands Wellness"
          style={fieldStyle}/>
        <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 4 }}>
          Shown in email subjects ("Invoice INV-1001 from Calm Hands Wellness") and the email header.
        </div>
      </div>

      {/* Accent color */}
      <div style={{ marginBottom: 18 }}>
        <label style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 6, fontWeight: 500, display: 'block' }}>
          Brand accent color
        </label>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <input type="color" aria-label="Brand accent color" value={accent}
            onChange={(e) => setAccent(e.target.value)}
            onBlur={() => accent !== (data?.accentColor || '#2E3168') && save({ accentColor: accent }, 'accent')}
            style={{
              width: 48, height: 40, borderRadius: 10,
              border: '1px solid var(--border-strong)',
              background: 'var(--surface)', cursor: 'pointer', padding: 4,
            }}/>
          <input value={accent}
            onChange={(e) => setAccent(e.target.value)}
            onBlur={() => accent !== (data?.accentColor || '#2E3168') && save({ accentColor: accent }, 'accent')}
            placeholder="#2E3168"
            style={{ ...fieldStyle, width: 140, fontFamily: 'ui-monospace, monospace' }}/>
          <button type="button"
            onClick={() => { setAccent('#2E3168'); save({ accentColor: null }, 'accent'); }}
            className="btn btn-ghost" style={{ fontSize: 12 }}>Reset</button>
          <div style={{ flex: 1 }}/>
          <span style={{
            display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
            padding: '8px 16px', borderRadius: 10,
            background: accent, color: '#fff', fontSize: 12, fontWeight: 600,
          }}>Sample CTA</span>
        </div>
      </div>

      {/* Signature */}
      <div style={{ marginBottom: 8 }}>
        <label style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 6, fontWeight: 500, display: 'block' }}>
          Email signature (optional)
        </label>
        <textarea value={signature} onChange={(e) => setSignature(e.target.value)}
          onBlur={() => signature !== (data?.emailSignature || '') && save({ emailSignature: signature }, 'sig')}
          rows={4} maxLength={2000}
          placeholder={`- Kayla\nFounder, Calm Hands Wellness\n(415) 555-0123`}
          style={{ ...fieldStyle, fontFamily: 'inherit', resize: 'vertical', lineHeight: 1.5 }}/>
        <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 4 }}>
          Appended to every client-facing email under your message body. Plain text - line breaks are preserved.
        </div>
      </div>

      {/* Mailing address */}
      <div style={{ marginTop: 14, marginBottom: 8 }}>
        <label htmlFor="brand-mailing-address" style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 6, fontWeight: 500, display: 'block' }}>
          Business mailing address
        </label>
        <input id="brand-mailing-address" value={mailingAddress} onChange={(e) => setMailingAddress(e.target.value)}
          onBlur={() => mailingAddress.trim() !== (data?.mailingAddress || '') && save({ mailingAddress: mailingAddress.trim() }, 'addr')}
          maxLength={300} autoComplete="street-address"
          placeholder="Street or PO box, city, state, ZIP"
          style={fieldStyle}/>
        <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 4 }}>
          Shown at the bottom of the marketing emails Ivy sends for you (such as win-back messages). Email law requires a postal address on those; a PO box is fine. It is not added to booking confirmations or invoices.
        </div>
      </div>

      {savingField ? (
        <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 6 }}>Saving…</div>
      ) : (
        <SavedHint tick={savedTick}/>
      )}
      {err && (
        <div style={{
          marginTop: 10, padding: '8px 12px', borderRadius: 8,
          background: 'rgba(155,44,44,0.08)', border: '1px solid rgba(155,44,44,0.25)',
          color: 'var(--danger)', fontSize: 12.5,
        }}>{err.message || 'Save failed'}</div>
      )}
    </div>
  );
}

const fieldStyle = {
  width: '100%', padding: '10px 12px', borderRadius: 10,
  background: 'var(--surface)', border: '1px solid var(--border-strong)',
  color: 'var(--fg)', fontSize: 14, outline: 'none',
};


// Native only: "Unlock with Face ID" (or Touch ID). Rendered only when
// the device reports biometry is available. Turning it ON asks for one
// successful scan first so a phone that cannot do it never ends up
// locked; turning it OFF is immediate.
// Security card: password reset for everyone, plus the biometric app
// lock on the native app. Sign-in alert emails link here (?tab=security).
function SecurityCard() {
  const nav = useNavigate();
  const [info, setInfo] = useState(null);
  const [on, setOn] = useState(isLockEnabled());
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!isNative()) return undefined;
    let live = true;
    biometryInfo().then((i) => { if (live) setInfo(i); });
    return () => { live = false; };
  }, []);
  const toggle = async () => {
    if (busy) return;
    if (on) { setLockEnabled(false); setOn(false); return; }
    setBusy(true);
    try { await biometricUnlock(`Confirm ${info.label} to turn this on`); setLockEnabled(true); setOn(true); }
    catch { /* cancelled or failed - leave it off */ }
    finally { setBusy(false); }
  };
  return (
    <div id="security" className="card" style={{ padding: 22, scrollMarginTop: 80 }}>
      <div className="metric-label" style={{ marginBottom: 8 }}>Security</div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontWeight: 600 }}>Password</div>
          <div style={{ fontSize: 13, color: 'var(--muted)', marginTop: 3 }}>
            If a sign-in alert wasn't you, reset your password right away. We email you a reset link.
          </div>
        </div>
        <button type="button" className="btn btn-outline" onClick={() => nav('/forgot-password')}
          style={{ whiteSpace: 'nowrap' }}>
          Reset password
        </button>
      </div>
      <TwoFactor/>
      <SignOutEverywhere/>
      {info?.available && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 16, marginTop: 16, paddingTop: 16, borderTop: '1px solid var(--border)' }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontWeight: 600 }}>Unlock with {info.label}</div>
            <div style={{ fontSize: 13, color: 'var(--muted)', marginTop: 3 }}>
              Ask for {info.label} when Ivy opens, and again after a minute in the background.
            </div>
          </div>
          <button type="button" role="switch" aria-checked={on} onClick={toggle} disabled={busy}
            className={'btn ' + (on ? 'btn-primary' : 'btn-outline')} style={{ minWidth: 64, justifyContent: 'center' }}>
            {busy ? '…' : on ? 'On' : 'Off'}
          </button>
        </div>
      )}
    </div>
  );
}
