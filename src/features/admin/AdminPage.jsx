// /admin - operator console for super-admins.
// Sub-tabs:
//   Overview   → analytics counters + churn (configurable date range)
//   Accountability partner → reach, sends, did it help, turn-offs (counts only)
//   Users      → search/filter/list every user, manage type, reset password,
//                send reset link, create new user with a chosen type
//   Affiliates → CRUD affiliate rows + per-affiliate use & revenue stats
//   Support    → reply to support threads
//
// The route lives in App.jsx; this component just renders. Visibility on
// the sidebar is filtered via NAV.superAdminOnly. The API endpoints
// behind /api/admin/* enforce real super-admin auth, so even if a
// non-admin lands here directly they'll see error states.
import React, { useEffect, useMemo, useState } from 'react';
import { Icons } from '../../components/Icons.jsx';
import EmptyNote from '../../components/EmptyNote.jsx';
import { api, apiUrl } from '../../lib/api.js';
import { useAuth } from '../../lib/auth.jsx';
import { useIntervalWhenVisible } from '../../lib/useIntervalWhenVisible.js';
import { US_STATE_NAME } from '../../lib/locations.js';
import { CATEGORIES } from '../../lib/categories.js';
import UserProfileSheet, { relTime, fmtDateTime } from './UserProfileSheet.jsx';
import AccountabilityPartnerTab from './AccountabilityPartnerTab.jsx';
import RiskTab from './RiskTab.jsx';
import FirstWeekTab from './FirstWeekTab.jsx';
import ExitAnswersTab from './ExitAnswersTab.jsx';
import NewSignupsTab from './NewSignupsTab.jsx';
import AssistantChecksTab from './AssistantChecksTab.jsx';
import { confirmAction, showNotice } from '../../lib/confirm.js';

import { labelled } from '../../lib/labelled.js';
import { isIvyWebPage } from '../../lib/publicUrl.js';
const TABS = [
  { id: 'overview',   label: 'Overview',   icon: 'Trending' },
  { id: 'readiness',  label: 'Readiness',  icon: 'Check' },
  { id: 'ivychecks',  label: 'Assistant checks', icon: 'Spark' },
  { id: 'partner',    label: 'Accountability partner', icon: 'Bell' },
  { id: 'users',      label: 'Users',      icon: 'Users' },
  { id: 'signups',    label: 'New sign-ups', icon: 'Users' },
  { id: 'firstweek',  label: 'First week', icon: 'Trending' },
  { id: 'exits',      label: 'Exit answers', icon: 'Chat' },
  { id: 'risk',       label: 'Risk',       icon: 'Lock' },
  { id: 'affiliates', label: 'Affiliates', icon: 'Gift' },
  { id: 'referrals',  label: 'Referrals',  icon: 'Users' },
  { id: 'support',    label: 'Support',    icon: 'Chat' },
  { id: 'bugs',       label: 'Bug reports', icon: 'Spark' },
  { id: 'appeals',    label: 'Review appeals', icon: 'Star' },
  { id: 'reports',    label: 'Reports',    icon: 'EyeOff' },
  { id: 'marketing',  label: 'Marketing list', icon: 'Mail' },
  { id: 'blast',      label: 'Email blast', icon: 'Spark' },
  { id: 'waitlist',   label: 'Waitlist',   icon: 'Mail' },
  { id: 'audit',      label: 'Audit log',  icon: 'Clock' },
  { id: 'export',     label: 'Export',     icon: 'Doc' },
  { id: 'settings',   label: 'Settings',   icon: 'Settings' },
];

export default function AdminPage() {
  const { user } = useAuth();
  // /admin?tab=<id> (push-test and bug-report notifications) opens that
  // tab directly; anything unknown falls back to the overview.
  const [tab, setTab] = useState(() => {
    const want = new URLSearchParams(window.location.search).get('tab');
    return TABS.some((t) => t.id === want) ? want : 'overview';
  });
  // Total unread support messages across all threads - drives the
  // red badge on the Support tab so the operator can see "someone's
  // waiting for me" at a glance without clicking through. Polled
  // every 30s so a fresh message lights up without manual refresh.
  const [supportUnread, setSupportUnread] = useState(0);
  const [bugsOpen, setBugsOpen]           = useState(0);
  const [reportsOpen, setReportsOpen]     = useState(0);
  useEffect(() => {
    if (!user?.isSuperAdmin) return undefined;
    let live = true;
    const load = async () => {
      try {
        const [s, b, a] = await Promise.all([
          api.get('/admin/support').catch(() => ({ threads: [] })),
          api.get('/admin/bug-reports?status=open').catch(() => ({ openCount: 0 })),
          api.get('/admin/reports?status=open').catch(() => ({ openCount: 0 })),
        ]);
        if (!live) return;
        const total = (s.threads || []).reduce((sum, t) => sum + (t.unreadAdmin || 0), 0);
        setSupportUnread(total);
        setBugsOpen(b.openCount || 0);
        setReportsOpen(a.openCount || 0);
      } catch { /* ignore - badges degrade to zero, not a blocker */ }
    };
    load();
    const id = setInterval(() => { if (!document.hidden) load(); }, 30_000);
    const onVisible = () => { if (!document.hidden) load(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [user?.isSuperAdmin, tab]);

  if (!user?.isSuperAdmin) {
    return (
      <div className="page-pad">
        <EmptyNote icon="Settings" title="Admins only"
          hint="This page is restricted to super-admin operators."/>
      </div>
    );
  }

  return (
    <div className="page-pad" style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      <div>
        <h2 className="page-title" style={{ margin: 0, fontSize: 30 }}>Admin</h2>
        <div style={{ color: 'var(--muted)', fontSize: 13, marginTop: 4 }}>
          Operator console - analytics, users, affiliates, support.
        </div>
      </div>

      <div className="tab-row" style={{ display: 'flex', gap: 6 }}>
        {TABS.map((t) => {
          const Icon = Icons[t.icon] || Icons.Check;
          const active = tab === t.id;
          const badge =
              t.id === 'support' && supportUnread > 0 ? supportUnread
            : t.id === 'bugs'    && bugsOpen       > 0 ? bugsOpen
            : t.id === 'reports' && reportsOpen    > 0 ? reportsOpen
            : 0;
          return (
            <button key={t.id} onClick={() => setTab(t.id)}
              className={`btn ${active ? 'btn-primary' : 'btn-outline'}`}
              style={{ padding: '7px 14px', fontSize: 13, whiteSpace: 'nowrap', position: 'relative' }}>
              <Icon size={13} sw={1.7}/> {t.label}
              {badge > 0 && (
                <span aria-label={`${badge} open item${badge === 1 ? '' : 's'}`}
                  style={{
                    marginLeft: 6, padding: '0 6px', borderRadius: 99,
                    background: active ? 'var(--accent-ink)' : 'var(--danger, #B23A48)',
                    color: active ? 'var(--accent)' : '#fff',
                    fontSize: 10.5, fontWeight: 700,
                    display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                    minWidth: 16, height: 16,
                  }}>{badge > 99 ? '99+' : badge}</span>
              )}
            </button>
          );
        })}
      </div>

      {tab === 'overview'   && <Overview/>}
      {tab === 'readiness'  && <ReadinessTab/>}
      {tab === 'ivychecks'  && <AssistantChecksTab/>}
      {tab === 'partner'    && <AccountabilityPartnerTab/>}
      {tab === 'users'      && <UsersTab/>}
      {tab === 'signups'    && <NewSignupsTab labels={ONB_LABELS}/>}
      {tab === 'risk'       && <RiskTab labels={ONB_LABELS}/>}
      {tab === 'firstweek'  && <FirstWeekTab/>}
      {tab === 'exits'      && <ExitAnswersTab/>}
      {tab === 'affiliates' && <AffiliatesTab/>}
      {tab === 'referrals' && <ReferralsTab/>}
      {tab === 'support'    && <SupportTab/>}
      {tab === 'bugs'       && <BugsTab/>}
      {tab === 'appeals'    && <AppealsTab/>}
      {tab === 'reports'    && <ReportsTab onChanged={(n) => setReportsOpen(n)}/>}
      {tab === 'marketing'  && <MarketingTab/>}
      {tab === 'blast'      && <><LegalNoticeCard/><BlastTab/></>}
      {tab === 'waitlist'   && <WaitlistTab/>}
      {tab === 'audit'      && <AuditTab/>}
      {tab === 'export'     && <ExportTab/>}
      {tab === 'settings'   && <SettingsTab/>}
    </div>
  );
}

// ---------- Bug reports tab ----------
// Beta-feedback inbox. Users POST to /api/bug-reports from the
// 'Report a bug' sidebar menu; this tab lists them newest-first with
// status filter, severity badge, and an inline triage panel.
const BUG_STATUSES = [
  { id: 'open',      label: 'Open',      tone: 'var(--danger, #B23A48)' },
  { id: 'triaged',   label: 'Triaged',   tone: 'var(--accent)' },
  { id: 'resolved',  label: 'Resolved',  tone: 'var(--ok)' },
  { id: 'dismissed', label: 'Dismissed', tone: 'var(--muted)' },
];
const BUG_SEVERITIES = {
  critical: { label: 'Critical', tone: 'var(--danger, #B23A48)' },
  major:    { label: 'Major',    tone: 'var(--warn, #C68B2C)' },
  minor:    { label: 'Minor',    tone: 'var(--accent)' },
  info:     { label: 'Info',     tone: 'var(--muted)' },
};
function BugsTab() {
  const [status, setStatus]   = useState('open');
  const [reports, setReports] = useState(null);
  const [active, setActive]   = useState(null);
  const [err, setErr]         = useState(null);

  const reload = async () => {
    setReports(null); setErr(null);
    try {
      const r = await api.get(`/admin/bug-reports?status=${encodeURIComponent(status)}`);
      setReports(r.reports || []);
    } catch (e) { setErr(e.message); }
  };
  useEffect(() => { reload(); }, [status]);

  const triage = async (patch) => {
    if (!active) return;
    try {
      const r = await api.patch('/admin/bug-reports', { id: active.id, ...patch });
      setActive(r.report);
      reload();
    } catch (e) { setErr(e.message); }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        {BUG_STATUSES.map((s) => (
          <button key={s.id} onClick={() => setStatus(s.id)}
            className={`btn ${status === s.id ? 'btn-primary' : 'btn-outline'}`}
            style={{ padding: '5px 12px', fontSize: 12 }}>
            {s.label}
          </button>
        ))}
      </div>
      {err && <ErrCard msg={err}/>}
      <div className="support-grid" style={{ minHeight: 420 }}>
        <div className="card" style={{ padding: 0, overflow: 'auto', maxHeight: 600 }}>
          {!reports && !err && <div style={{ padding: 12, fontSize: 13, color: 'var(--muted)' }}>Loading…</div>}
          {reports && reports.length === 0 && (
            <div style={{ padding: 18 }}>
              <EmptyNote icon="Spark" title="Nothing here"
                hint={status === 'open' ? 'No open bug reports right now. 🎉' : `No ${status} reports.`}/>
            </div>
          )}
          {reports && reports.map((r) => {
            const sev = BUG_SEVERITIES[r.severity] || BUG_SEVERITIES.minor;
            return (
              <button key={r.id} onClick={() => setActive(r)}
                style={{
                  display: 'block', width: '100%', textAlign: 'left',
                  padding: 12, borderTop: '1px solid var(--border)',
                  background: active?.id === r.id ? 'var(--surface-2)' : 'transparent',
                  cursor: 'pointer',
                }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span style={{
                    fontSize: 9.5, fontWeight: 700, letterSpacing: '0.06em',
                    padding: '2px 6px', borderRadius: 99,
                    background: `color-mix(in srgb, ${sev.tone} 16%, transparent)`,
                    color: sev.tone, textTransform: 'uppercase',
                  }}>{sev.label}</span>
                  <span style={{ fontWeight: 600, fontSize: 13, flex: 1, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}>
                    {r.title}
                  </span>
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 3, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <span>{r.userEmail || '(deleted user)'}</span>
                  <span>·</span>
                  <span>{new Date(r.createdAt).toLocaleString()}</span>
                </div>
              </button>
            );
          })}
        </div>
        <div>
          {active ? <BugDetail report={active} onTriage={triage}/>
                  : <div className="card" style={{ padding: 28 }}>
                      <EmptyNote icon="Spark" title="Pick a report" hint="Click a row on the left."/>
                    </div>}
        </div>
      </div>
    </div>
  );
}

function BugDetail({ report, onTriage }) {
  const [notes, setNotes] = useState(report.adminNotes || '');
  // Reset notes when switching reports.
  useEffect(() => { setNotes(report.adminNotes || ''); }, [report.id, report.adminNotes]);
  const sev = BUG_SEVERITIES[report.severity] || BUG_SEVERITIES.minor;
  const Row = ({ k, v }) => (
    <div style={{ display: 'flex', gap: 10, fontSize: 12.5, padding: '3px 0' }}>
      <div style={{ color: 'var(--muted)', minWidth: 96 }}>{k}</div>
      <div style={{ flex: 1, wordBreak: 'break-word', color: 'var(--fg)' }}>{v || '-'}</div>
    </div>
  );
  return (
    <div className="card" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 12, minHeight: 420 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <span style={{
          fontSize: 9.5, fontWeight: 700, letterSpacing: '0.06em',
          padding: '2px 6px', borderRadius: 99,
          background: `color-mix(in srgb, ${sev.tone} 16%, transparent)`,
          color: sev.tone, textTransform: 'uppercase',
        }}>{sev.label}</span>
        <span style={{ fontWeight: 600, fontSize: 15, flex: 1 }}>{report.title}</span>
        <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>{report.status}</span>
      </div>
      {report.body && (
        <div style={{
          background: 'var(--surface-2)', borderRadius: 10, padding: 12,
          fontSize: 13, lineHeight: 1.55, color: 'var(--fg)',
          border: '1px solid var(--border)', whiteSpace: 'pre-wrap',
        }}>{report.body}</div>
      )}
      <div>
        <Row k="From"        v={report.userEmail || '(deleted user)'}/>
        <Row k="Submitted"   v={new Date(report.createdAt).toLocaleString()}/>
        <Row k="On page"     v={report.url ? (isIvyWebPage(report.url) ? <a href={report.url} target="_blank" rel="noopener noreferrer" style={{ color: 'var(--accent)' }}>{report.url}</a> : report.url) : '-'}/>
        <Row k="Viewport"    v={report.viewport}/>
        <Row k="App version" v={report.appVersion ? <code>{report.appVersion}</code> : '-'}/>
        <Row k="User agent"  v={report.userAgent}/>
      </div>

      <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        <span className="metric-label">Triage notes</span>
        <textarea value={notes} onChange={(e) => setNotes(e.target.value)}
          placeholder="What's the disposition? Ticket / commit / 'fixed in …'"
          rows={3} maxLength={2000}
          style={{
            padding: '10px 12px', borderRadius: 10,
            background: 'var(--surface-2)', border: '1px solid var(--border-strong)',
            color: 'var(--fg)', fontSize: 13, outline: 'none',
            fontFamily: 'inherit', resize: 'vertical',
          }}/>
        <button onClick={() => onTriage({ adminNotes: notes })}
          className="btn btn-outline"
          style={{ padding: '5px 12px', fontSize: 12, alignSelf: 'flex-start' }}>
          Save notes
        </button>
      </label>

      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        {BUG_STATUSES.filter((s) => s.id !== report.status).map((s) => (
          <button key={s.id} onClick={() => onTriage({ status: s.id })}
            className="btn btn-outline" style={{ padding: '5px 12px', fontSize: 12 }}>
            Mark {s.label.toLowerCase()}
          </button>
        ))}
      </div>
    </div>
  );
}

// ---------- Review appeals tab ----------
// Business owners can't hide reviews; they appeal, and the appeal lands here
// for the support team to approve (remove the review) or deny (keep it).
function AppealsTab() {
  const [appeals, setAppeals] = useState(null);
  const [err, setErr] = useState(null);
  const [busyId, setBusyId] = useState(null);

  const load = () => api.get('/admin/review-appeals')
    .then((r) => { setAppeals(r.appeals || []); setErr(null); })
    .catch(setErr);
  useEffect(() => { load(); }, []);

  const resolve = async (reviewId, action) => {
    setBusyId(reviewId);
    try { await api.post('/admin/review-appeals', { reviewId, action }); await load(); }
    catch (e) { setErr(e); }
    finally { setBusyId(null); }
  };

  if (!appeals) return <div style={{ color: 'var(--muted)', fontSize: 13 }}>Loading…</div>;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {err && <div className="card" style={{ padding: 12, color: 'var(--danger)', fontSize: 13 }}>{err.message}</div>}
      {appeals.length === 0 ? (
        <EmptyNote icon="Star" title="No open appeals"
          hint="When a business owner appeals a review, it shows up here to approve (remove) or deny (keep)."/>
      ) : appeals.map((a) => (
        <div key={a.id} className="card" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <span style={{ fontWeight: 600 }}>{a.businessName}</span>
            <span style={{ color: '#E0B645', letterSpacing: 1 }}>{'★'.repeat(Math.max(0, Math.min(5, a.rating)))}</span>
            <span style={{ fontSize: 12, color: 'var(--muted)' }}>by {a.reviewerName}</span>
          </div>
          {a.text && <div style={{ fontSize: 13.5, color: 'var(--fg-2)', lineHeight: 1.5 }}>“{a.text}”</div>}
          <div style={{ fontSize: 12.5, color: 'var(--fg-2)', borderLeft: '2px solid var(--accent)', paddingLeft: 10 }}>
            <span style={{ fontWeight: 600 }}>Appeal reason:</span> {a.appealReason}
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="btn btn-primary" disabled={busyId === a.id} onClick={() => resolve(a.id, 'approve')} style={{ fontSize: 12.5 }}>Approve (remove review)</button>
            <button className="btn btn-ghost" disabled={busyId === a.id} onClick={() => resolve(a.id, 'deny')} style={{ fontSize: 12.5 }}>Deny (keep review)</button>
          </div>
        </div>
      ))}
    </div>
  );
}

// ---------- Abuse reports tab ----------
// The operator's review queue for report + block (App Review). Owners
// file from Messages → ⋯ → Report, clients from the portal's Messages.
// Every new report also emails SUPER_ADMIN_EMAIL; this tab is where it
// gets marked reviewed or dismissed, with an optional note.
const REPORT_TARGET_LABELS = {
  client: 'Contact', business: 'Business', message: 'Message',
  group_message: 'Group message', review: 'Review', program_post: 'Program post',
};

function ReportsTab({ onChanged }) {
  const [status, setStatus] = useState('open');
  const [data, setData] = useState(null);
  const [err, setErr] = useState(null);
  const [busyId, setBusyId] = useState(null);
  const [expanded, setExpanded] = useState({});

  const load = async () => {
    setErr(null);
    try {
      const r = await api.get(`/admin/reports?status=${encodeURIComponent(status)}`);
      setData(r);
      onChanged?.(r.openCount || 0);
    } catch (e) { setErr(e.message || 'Load failed'); }
  };
  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status]);

  const resolve = async (id, next) => {
    if (busyId) return;
    const note = window.prompt(next === 'reviewed'
      ? 'Optional note (what you did about it):'
      : 'Optional note (why this is dismissed):', '');
    if (note === null) return;
    setBusyId(id); setErr(null);
    try {
      await api.patch('/admin/reports', { id, status: next, resolutionNote: note.trim() || undefined });
      await load();
    } catch (e) { setErr(e.message || 'Update failed'); }
    finally { setBusyId(null); }
  };

  const reports = data?.reports || [];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div className="card" style={{ padding: 18, display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <h3 style={{ margin: 0, fontSize: 16, fontWeight: 600, flex: 1 }}>
            Reports {data ? `· ${data.openCount || 0} open` : ''}
          </h3>
          <select className="input" value={status} onChange={(e) => setStatus(e.target.value)} style={{ padding: '8px 11px', fontSize: 13 }}>
            <option value="open">Open</option>
            <option value="reviewed">Reviewed</option>
            <option value="dismissed">Dismissed</option>
            <option value="all">All</option>
          </select>
        </div>
        <div style={{ fontSize: 12.5, color: 'var(--muted)', lineHeight: 1.5 }}>
          Business owners and their clients can report each other and block each other from their Messages pages.
          Every report lands here and is emailed to the operator address. Review each one within 24 hours:
          mark it <b>Reviewed</b> once you have acted on it, or <b>Dismiss</b> it if nothing needs doing.
        </div>
      </div>

      {err && <ErrCard msg={err}/>}

      <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
        {!data ? (
          <div style={{ padding: 18, fontSize: 13, color: 'var(--muted)' }}>Loading…</div>
        ) : reports.length === 0 ? (
          <EmptyNote icon="EyeOff" title={status === 'open' ? 'No open reports' : 'Nothing here'}
            hint={status === 'open' ? 'When someone reports a contact, a business or a message, it shows up here.' : ''}/>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
              <thead>
                <tr style={{ textAlign: 'left' }}>
                  <Th>Date</Th><Th>Reported by</Th><Th>Business</Th><Th>Client</Th>
                  <Th>Target</Th><Th>Reason</Th><Th>Details</Th><Th>Status</Th><Th></Th>
                </tr>
              </thead>
              <tbody>
                {reports.map((r) => {
                  const long = (r.details || '').length > 120;
                  const open = !!expanded[r.id];
                  return (
                    <tr key={r.id} style={{ borderTop: '1px solid var(--border)' }}>
                      <Td><span style={{ whiteSpace: 'nowrap', color: 'var(--muted)' }}>{new Date(r.createdAt).toLocaleDateString()}</span></Td>
                      <Td>
                        <div style={{ fontWeight: 600, textTransform: 'capitalize' }}>{r.reporterRole}</div>
                        {r.reporterEmail && <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>{r.reporterEmail}</div>}
                      </Td>
                      <Td>{r.businessName}</Td>
                      <Td>
                        {r.clientName || <span style={{ color: 'var(--muted)' }}>None</span>}
                        {r.clientEmail && <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>{r.clientEmail}</div>}
                      </Td>
                      <Td>
                        {REPORT_TARGET_LABELS[r.targetType] || r.targetType}
                        {r.targetId && <div style={{ fontSize: 10.5, color: 'var(--muted)', fontFamily: 'monospace' }}>{r.targetId.slice(0, 8)}</div>}
                      </Td>
                      <Td><span style={{ fontWeight: 600 }}>{r.reasonLabel || r.reason}</span></Td>
                      <Td>
                        <div style={{ maxWidth: 320, whiteSpace: 'pre-wrap', wordBreak: 'break-word', color: 'var(--fg-2)' }}>
                          {r.details ? (open || !long ? r.details : r.details.slice(0, 120) + '…') : <span style={{ color: 'var(--muted)' }}>No details</span>}
                          {long && (
                            <button type="button" className="btn btn-ghost" style={{ padding: '0 4px', fontSize: 12, marginLeft: 4 }}
                              onClick={() => setExpanded((m) => ({ ...m, [r.id]: !open }))}>
                              {open ? 'Less' : 'More'}
                            </button>
                          )}
                        </div>
                        {r.resolutionNote && (
                          <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 4 }}>Note: {r.resolutionNote}</div>
                        )}
                      </Td>
                      <Td>
                        <span style={{ fontSize: 11.5, padding: '2px 8px', borderRadius: 999, background: 'var(--surface-2)', color: 'var(--fg-2)', whiteSpace: 'nowrap' }}>
                          {r.status}
                        </span>
                        {r.resolvedByEmail && <div style={{ fontSize: 10.5, color: 'var(--muted)', marginTop: 3 }}>{r.resolvedByEmail}</div>}
                      </Td>
                      <Td>
                        {r.status === 'open' ? (
                          <div style={{ display: 'flex', gap: 6, whiteSpace: 'nowrap' }}>
                            <button className="btn btn-primary" disabled={busyId === r.id} onClick={() => resolve(r.id, 'reviewed')} style={{ fontSize: 12 }}>Mark reviewed</button>
                            <button className="btn btn-ghost" disabled={busyId === r.id} onClick={() => resolve(r.id, 'dismissed')} style={{ fontSize: 12 }}>Dismiss</button>
                          </div>
                        ) : (
                          <span style={{ color: 'var(--muted)', fontSize: 12 }}>
                            {r.resolvedAt ? new Date(r.resolvedAt).toLocaleDateString() : ''}
                          </span>
                        )}
                      </Td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

// ---------- Date range picker (shared across tabs that need it) ----------

const PRESETS = [
  { id: '1h',   label: 'Last hour',   ms: 60 * 60 * 1000 },
  { id: '24h',  label: 'Last 24h',    ms: 24 * 60 * 60 * 1000 },
  { id: '2d',   label: 'Last 2 days', ms: 2  * 24 * 60 * 60 * 1000 },
  { id: '7d',   label: 'Last 7 days', ms: 7  * 24 * 60 * 60 * 1000 },
  { id: '30d',  label: 'Last 30 days', ms: 30 * 24 * 60 * 60 * 1000 },
  { id: '1y',   label: 'Last year',   ms: 365 * 24 * 60 * 60 * 1000 },
  { id: 'all',  label: 'All time',    ms: null },
  { id: 'custom', label: 'Custom…',   ms: null },
];

function useDateRange(defaultPreset = '30d') {
  const [presetId, setPresetId] = useState(defaultPreset);
  const [customFrom, setCustomFrom] = useState('');
  const [customTo,   setCustomTo]   = useState('');

  const range = useMemo(() => {
    const now = new Date();
    // Safe ISO conversion - `new Date(invalidString).toISOString()` throws
    // RangeError. Fall back to the epoch if parsing fails, so a typo in
    // the date picker doesn't crash the admin dashboard.
    const safeIso = (raw, fallback) => {
      if (!raw) return fallback;
      const d = new Date(raw);
      return Number.isNaN(d.getTime()) ? fallback : d.toISOString();
    };
    if (presetId === 'all') {
      return { from: '1970-01-01T00:00:00Z', to: now.toISOString() };
    }
    if (presetId === 'custom') {
      const from = safeIso(customFrom, '1970-01-01T00:00:00Z');
      const to   = safeIso(customTo,   now.toISOString());
      return { from, to };
    }
    const p = PRESETS.find((x) => x.id === presetId);
    const from = p?.ms ? new Date(now.getTime() - p.ms).toISOString() : '1970-01-01T00:00:00Z';
    return { from, to: now.toISOString() };
  }, [presetId, customFrom, customTo]);

  return { range, presetId, setPresetId, customFrom, setCustomFrom, customTo, setCustomTo };
}

function DateRangeBar({ presetId, setPresetId, customFrom, setCustomFrom, customTo, setCustomTo }) {
  return (
    <div style={{
      display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap',
      padding: 10, borderRadius: 10,
      background: 'var(--surface-2)', border: '1px solid var(--border)',
    }}>
      <span style={{ fontSize: 11.5, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
        Range
      </span>
      {PRESETS.map((p) => (
        <button key={p.id} onClick={() => setPresetId(p.id)}
          className={`btn ${presetId === p.id ? 'btn-primary' : 'btn-outline'}`}
          style={{ padding: '4px 10px', fontSize: 11.5 }}>
          {p.label}
        </button>
      ))}
      {presetId === 'custom' && (
        <>
          <input type="datetime-local" value={customFrom} onChange={(e) => setCustomFrom(e.target.value)}
            style={inputSty}/>
          <span style={{ fontSize: 12, color: 'var(--muted)' }}>→</span>
          <input type="datetime-local" value={customTo} onChange={(e) => setCustomTo(e.target.value)}
            style={inputSty}/>
        </>
      )}
    </div>
  );
}

const inputSty = {
  padding: '4px 8px', borderRadius: 6, fontSize: 12,
  background: 'var(--surface)', border: '1px solid var(--border-strong)',
  color: 'var(--fg)', outline: 'none',
};

// ---------- Overview tab ----------

function Overview() {
  const dr = useDateRange('30d');
  const [data, setData] = useState(null);
  const [err, setErr]   = useState(null);
  const [fetchedAt, setFetchedAt] = useState(null);
  const [tick, setTick] = useState(0); // bump to force a refetch

  useEffect(() => {
    let cancelled = false;
    // Keep the previous numbers on screen during auto-refreshes (only
    // blank the view on the initial load / range change, not every 30s).
    if (tick === 0) { setData(null); }
    setErr(null);
    api.get(`/admin/analytics?from=${encodeURIComponent(dr.range.from)}&to=${encodeURIComponent(dr.range.to)}`)
      .then((r) => { if (!cancelled) { setData(r); setFetchedAt(new Date()); } })
      .catch((e) => { if (!cancelled) setErr(e.message); });
    return () => { cancelled = true; };
  }, [dr.range.from, dr.range.to, tick]);

  // Auto-refresh every 30s while the tab is visible - the operator
  // shouldn't have to reload to see a signup land. Pairs with the
  // server's 60s cache revalidation for near-real-time numbers.
  useIntervalWhenVisible(() => setTick((t) => t + 1), 30_000);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <EmailHealthBanner/>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <div style={{ flex: 1, minWidth: 240 }}><DateRangeBar {...dr}/></div>
        <div style={{ fontSize: 11.5, color: 'var(--muted)', display: 'flex', alignItems: 'center', gap: 8 }}>
          {fetchedAt && <span>Updated {fetchedAt.toLocaleTimeString()}</span>}
          <button className="btn btn-ghost" style={{ padding: '4px 10px', fontSize: 11.5 }}
            onClick={() => setTick((t) => t + 1)}>
            Refresh
          </button>
        </div>
      </div>
      {err && <ErrCard msg={err}/>}
      {!data && !err && <div style={{ fontSize: 13, color: 'var(--muted)' }}>Loading…</div>}
      {data && (
        <>
          <div style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 10 }}>
            Real customers only: beta, comped, super-admin and flagged test accounts are left out of every number here. Manage those under Users → "Testers · excluded".
          </div>
          <div className="grid-auto" style={{ gap: 12 }}>
            <Stat label="Total users"            value={fmtN(data.totals.users)}/>
            <Stat label="New signups (window)"   value={fmtN(data.totals.newSignups)} accent/>
            <Stat label="Business - Active"      value={fmtN(data.totals.businessActive)}/>
            <Stat label="Business - Trial"       value={fmtN(data.totals.businessTrial)}/>
            <Stat label="Sponsored"              value={fmtN(data.totals.sponsored)}/>
            <Stat label="Affiliates"             value={fmtN(data.totals.affiliate)}/>
            <Stat label="Client-only"            value={fmtN(data.totals.clientOnly)}/>
          </div>
          <div className="grid-auto" style={{ gap: 12 }}>
            <Stat label="Active owners - today" value={fmtN(data.totals.activeOwnersDay)} accent
              hint="Owners who used the app in the last 24h (last_active_at)"/>
            <Stat label="Active owners - 7d"    value={fmtN(data.totals.activeOwnersWeek)}
              hint="Weekly active owners"/>
            <Stat label="Active owners - 30d"   value={fmtN(data.totals.activeOwnersMonth)}
              hint="Monthly active owners"/>
            <Stat label="Stickiness (DAU/MAU)"
              value={data.totals.activeOwnersMonth ? `${Math.round((data.totals.activeOwnersDay / data.totals.activeOwnersMonth) * 100)}%` : '—'}
              hint="Daily-active ÷ monthly-active — higher = more habitual"/>
          </div>
          <div className="grid-auto" style={{ gap: 12 }}>
            <Stat label="Revenue (window)"  value={fmtMoney(data.totals.revenueWindow)}  accent/>
            <Stat label="Revenue (all time)" value={fmtMoney(data.totals.revenueAllTime)}/>
            <Stat label="Cancelled (window)" value={fmtN(data.churn.cancelledInWindow)}/>
            <Stat label="Churn rate"        value={`${data.churn.ratePct}%`}
              hint={`${data.churn.cancelledInWindow} cancelled / ${data.churn.activeAtWindowStart} active at window start`}/>
          </div>
          {data.funnel && <FunnelCard funnel={data.funnel}/>}
          {data.onboarding && <OnboardingInsightsCard onboarding={data.onboarding}/>}
          {data.platformImpact && <PlatformImpactCard impact={data.platformImpact}/>}
          <SystemCard/>
        </>
      )}
    </div>
  );
}

// Acquisition funnel for the selected window's signup cohort:
//   signed up → started onboarding → finished onboarding → hit the
//   paywall → subscribed.
// Each bar is sized as a % of signups so drop-off is visible at a
// glance; the two headline rates (overall signup→paid and the
// paywall→paid "wall conversion") sit on top. Data comes from
// /admin/analytics `funnel` (raw counts); all percentages are computed
// here so the math lives in one place.
function FunnelCard({ funnel }) {
  const steps = [
    { key: 'signups',           label: 'Signed up',            n: funnel.signups },
    { key: 'onboardingStarted', label: 'Started onboarding',   n: funnel.onboardingStarted },
    { key: 'onboardingDone',    label: 'Finished onboarding',  n: funnel.onboardingDone },
    { key: 'paywallSeen',       label: 'Hit the paywall',      n: funnel.paywallSeen },
    // trialStarted = card-backed trial commit (Stripe trial-with-card on
    // web, Apple intro offer on iOS). Stamped by the webhooks on first
    // 'trialing' status. The "did the priming work?" step in the funnel.
    { key: 'trialStarted',      label: 'Started a trial',      n: funnel.trialStarted || 0 },
    { key: 'converted',         label: 'Subscribed (paid)',    n: funnel.converted },
  ];
  const platform = funnel.byPlatform || {};
  const onbSteps = Array.isArray(funnel.steps) ? funnel.steps : [];
  const top = funnel.signups || 0;
  const pctOf = (n) => (top > 0 ? Math.round((n / top) * 1000) / 10 : 0);
  // Clamp at 100%: a cohort straddling the paywall deploy can have
  // converted > paywallSeen (converted_at backfilled, paywall_first_seen_at
  // only stamped post-deploy), which would otherwise render a nonsense
  // >100% or negative drop-off.
  const rate = (num, den) => (den > 0 ? Math.min(100, Math.round((num / den) * 1000) / 10) : 0);

  const overallPct = rate(funnel.converted, funnel.signups);
  // The wall-conversion rate is only meaningful when paywallSeen actually
  // captured the converters - for an inverted (pre-deploy) cohort show
  // "-" rather than a clamped-but-misleading number.
  const wallPct = funnel.paywallSeen >= funnel.converted
    ? rate(funnel.converted, funnel.paywallSeen)
    : null;

  return (
    <div className="card" style={{ padding: 22 }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, marginBottom: 4 }}>
        <div style={{ flex: 1, fontSize: 15, fontWeight: 600 }}>Acquisition funnel</div>
        <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>
          signups in window · {fmtN(top)} cohort
        </div>
      </div>

      {top === 0 ? (
        <div style={{ fontSize: 13, color: 'var(--muted)', padding: '10px 0' }}>
          No signups in this window.
        </div>
      ) : (
        <>
          {/* Headline rates */}
          <div className="grid-auto" style={{ gap: 12, margin: '12px 0 18px' }}>
            <Stat label="Signup → paid" value={`${overallPct}%`} accent
              hint={`${fmtN(funnel.converted)} of ${fmtN(funnel.signups)} signups`}/>
            <Stat label="Paywall → paid (wall conversion)"
              value={wallPct == null ? '-' : `${wallPct}%`}
              hint={wallPct == null
                ? 'cohort predates the paywall - not measurable'
                : `${fmtN(funnel.converted)} of ${fmtN(funnel.paywallSeen)} who hit the wall`}/>
          </div>

          {/* Funnel bars */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {steps.map((s, i) => {
              const prev = i > 0 ? steps[i - 1].n : null;
              const stepRetention = prev != null ? rate(s.n, prev) : null;
              const drop = prev != null ? prev - s.n : null;
              return (
                <div key={s.key}>
                  <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, marginBottom: 4 }}>
                    <span style={{ fontSize: 13, fontWeight: 500, flex: 1 }}>{s.label}</span>
                    <span style={{ fontSize: 13, fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>{fmtN(s.n)}</span>
                    <span style={{ fontSize: 11.5, color: 'var(--muted)', width: 44, textAlign: 'right' }}>
                      {pctOf(s.n)}%
                    </span>
                  </div>
                  <div style={{ height: 8, borderRadius: 99, background: 'var(--surface-2)', overflow: 'hidden' }}>
                    <div style={{
                      width: `${Math.max(pctOf(s.n), s.n > 0 ? 1.5 : 0)}%`, height: '100%',
                      background: s.key === 'converted' ? 'var(--ok)' : 'var(--accent)',
                      borderRadius: 99, transition: 'width 0.3s ease',
                    }}/>
                  </div>
                  {stepRetention != null && (
                    <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 3 }}>
                      {stepRetention}% continued
                      {drop > 0 && <span style={{ color: 'var(--warn)' }}> · {fmtN(drop)} dropped off</span>}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {/* Per-onboarding-step drop-off. Shows where in the wizard
              owners stall before reaching the paywall. Only renders for
              cohorts where at least one user has step-timestamp data
              (older cohorts predate the stamping). */}
          {onbSteps.some((s) => s.reached > 0) && (
            <div style={{ marginTop: 22, paddingTop: 16, borderTop: '1px solid var(--border)' }}>
              <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 8 }}>
                Onboarding step drop-off
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {onbSteps.map((s, i) => {
                  const prev = i > 0 ? onbSteps[i - 1].reached : null;
                  const continued = prev != null && prev > 0
                    ? Math.round((s.reached / prev) * 1000) / 10
                    : null;
                  return (
                    <div key={s.step} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }}>
                      <span style={{ flex: 1, color: 'var(--fg-2)', textTransform: 'capitalize' }}>
                        {String(s.step).replace(/_/g, ' ')}
                      </span>
                      <span style={{ fontVariantNumeric: 'tabular-nums', fontWeight: 600 }}>{fmtN(s.reached)}</span>
                      <span style={{ width: 64, textAlign: 'right', color: 'var(--muted)' }}>
                        {continued == null ? '-' : `${continued}% kept`}
                      </span>
                    </div>
                  );
                })}
              </div>
              <div style={{ fontSize: 11, color: 'var(--muted-2)', marginTop: 8, lineHeight: 1.5 }}>
                "Kept" = % of users who reached the previous step who also reached this one.
                Per-step timestamps started recording when stepTimestamps shipped, so older cohorts under-report.
              </div>
            </div>
          )}

          {/* Aha-moment funnel: did the post-onboarding walkthrough's
              "Get my booking link" CTA actually drive owners to take the
              first-booking action? Click-rate here is the leading signal
              for the activationPct lagging metric. Only renders once
              telemetry is flowing (newer cohorts only). */}
          {funnel.aha?.walkthroughStarted > 0 && (
            <div style={{ marginTop: 22, paddingTop: 16, borderTop: '1px solid var(--border)' }}>
              <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 8 }}>
                Aha moment (walkthrough)
              </div>
              {(() => {
                const ws = funnel.aha.walkthroughStarted || 0;
                const clicked = funnel.aha.ctaClicked || 0;
                const skipped = funnel.aha.ctaSkipped || 0;
                const clickPct = ws > 0 ? Math.round((clicked / ws) * 1000) / 10 : 0;
                return (
                  <div className="grid-auto" style={{ gap: 10 }}>
                    <Stat label="Opened walkthrough" value={fmtN(ws)}
                      hint={`${fmtN(funnel.onboardingDone)} finished onboarding`}/>
                    <Stat label="Took the booking-link CTA" value={fmtN(clicked)}
                      hint={`${clickPct}% click-through`}/>
                    <Stat label="Skipped the aha step" value={fmtN(skipped)}/>
                  </div>
                );
              })()}
              <div style={{ fontSize: 11, color: 'var(--muted-2)', marginTop: 8, lineHeight: 1.5 }}>
                Telemetry started recording when the walkthrough endpoint shipped, so older cohorts under-report.
              </div>
            </div>
          )}

          {/* Platform mix on the two billing-driven steps. Apple takes a
              15-30% cut, so the iOS vs web split is the ARPU lever to
              watch alongside raw counts. */}
          {(platform.trialStartedApple || platform.trialStartedWeb || platform.convertedApple || platform.convertedWeb) ? (
            <div style={{ marginTop: 22, paddingTop: 16, borderTop: '1px solid var(--border)' }}>
              <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 8 }}>
                Platform mix (trials + conversions)
              </div>
              <div className="grid-auto" style={{ gap: 10 }}>
                <Stat label="Trials · web (Stripe)"
                  value={fmtN(platform.trialStartedWeb || 0)}
                  hint={`${fmtN(platform.convertedWeb || 0)} converted`}/>
                <Stat label="Trials · iOS (Apple)"
                  value={fmtN(platform.trialStartedApple || 0)}
                  hint={`${fmtN(platform.convertedApple || 0)} converted`}/>
              </div>
            </div>
          ) : null}

          <div style={{ fontSize: 11, color: 'var(--muted-2)', marginTop: 14, lineHeight: 1.5 }}>
            "Hit the paywall", "Started a trial", and "Subscribed" only began
            recording when the hard paywall + card-backed trial shipped, so
            cohorts from before that deploy under-report those steps.
          </div>
        </>
      )}
    </div>
  );
}

// Onboarding "About you" answer distributions for the signup cohort in
// the selected window. Marketing + product intel: goal mix, top
// challenges, acquisition channels, business stage. PRIVACY: aggregate
// only - counts per preset option, never per-workspace rows or the
// free-text answers (those feed Ivy, not this surface).
const ONB_LABELS = {
  goal: {
    grow_revenue: 'Grow revenue', more_clients: 'Get more clients',
    save_time: 'Save time on admin', look_pro: 'Look more professional', other: 'Other',
  },
  challenge: {
    leads: 'Not enough leads', no_shows: 'No-shows & cancellations',
    getting_paid: 'Getting paid on time', organized: 'Staying organized',
    marketing: 'Marketing themselves', other: 'Other',
  },
  heardFrom: {
    instagram: 'Instagram', tiktok: 'TikTok', google: 'Google',
    referral: 'Friend / referral', other: 'Other',
  },
  stage: {
    starting: 'Just starting out', side_hustle: 'Side hustle',
    established: 'Established & steady', scaling: 'Ready to scale',
  },
  switchFrom: {
    square: 'Square Appointments', acuity: 'Acuity', vagaro: 'Vagaro', glossgenius: 'GlossGenius',
    booksy: 'Booksy', calendly: 'Calendly', mindbody: 'Mindbody', fresha: 'Fresha', ptminder: 'PTminder', futureform: 'FutureForm', momence: 'Momence',
    spreadsheet: 'A spreadsheet', phone: 'Phone contacts', paper: 'Paper book or notes',
    google: 'Google Calendar', other: 'Somewhere else', new: 'Just getting started',
  },
  // Two-letter US state codes, plus 'intl' for a business outside the US.
  location: { ...US_STATE_NAME, intl: 'Outside the US' },
  locationCountry: {},
};

function OnboardingInsightsCard({ onboarding }) {
  const { cohort, answered } = onboarding;
  const answerRate = cohort > 0 ? Math.round((answered / cohort) * 1000) / 10 : 0;
  const groups = [
    { key: 'goal',      title: '#1 goal' },
    { key: 'challenge', title: 'Biggest challenge' },
    { key: 'heardFrom', title: 'How they heard about us' },
    { key: 'stage',     title: 'Business stage' },
    { key: 'switchFrom', title: 'Switching from' },
    { key: 'location',  title: 'Where they are based', limit: 10 },
    ...((onboarding.locationCountry || []).length ? [{ key: 'locationCountry', title: 'Outside the US', limit: 10 }] : []),
  ];
  return (
    <div className="card" style={{ padding: 22 }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, marginBottom: 4 }}>
        <div style={{ flex: 1, fontSize: 15, fontWeight: 600 }}>Onboarding insights</div>
        <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>
          {fmtN(answered)} of {fmtN(cohort)} signups answered · {answerRate}%
        </div>
      </div>

      {answered === 0 ? (
        <div style={{ fontSize: 13, color: 'var(--muted)', padding: '10px 0' }}>
          No onboarding answers in this window yet.
        </div>
      ) : (
        <div style={{ display: 'grid', gap: 18, gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', marginTop: 12 }}>
          {groups.map((g) => (
            <DistList key={g.key} title={g.title} rows={onboarding[g.key] || []} labels={ONB_LABELS[g.key]} limit={g.limit}/>
          ))}
        </div>
      )}
    </div>
  );
}

// A single labelled distribution: option rows with a bar sized to the
// share of the group's total, sorted by frequency (server already sorts).
function DistList({ title, rows, labels, limit }) {
  const [showAll, setShowAll] = useState(false);
  const total = rows.reduce((s, r) => s + r.n, 0);
  const visible = limit && !showAll ? rows.slice(0, limit) : rows;
  return (
    <div>
      <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--fg-2)', marginBottom: 8 }}>{title}</div>
      {total === 0 ? (
        <div style={{ fontSize: 12, color: 'var(--muted)' }}>-</div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
          {visible.map((r) => {
            const pct = Math.round((r.n / total) * 1000) / 10;
            return (
              <div key={r.k}>
                <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, fontSize: 12.5, marginBottom: 3 }}>
                  <span style={{ flex: 1 }}>{(labels && labels[r.k]) || r.k}</span>
                  {limit ? <span style={{ color: 'var(--muted)', fontVariantNumeric: 'tabular-nums' }}>{fmtN(r.n)} ·</span> : null}
                  <span style={{ color: 'var(--muted)', fontVariantNumeric: 'tabular-nums' }}>{pct}%</span>
                </div>
                <div style={{ height: 6, borderRadius: 99, background: 'var(--surface-2)', overflow: 'hidden' }}>
                  <div style={{ width: `${pct}%`, height: '100%', background: 'var(--accent)', borderRadius: 99 }}/>
                </div>
              </div>
            );
          })}
          {limit && rows.length > limit && (
            <button type="button" className="btn btn-ghost" onClick={() => setShowAll((v) => !v)}
              style={{ alignSelf: 'flex-start', padding: '3px 8px', fontSize: 12, color: 'var(--muted)' }}>
              {showAll ? 'Show fewer' : `Show all ${rows.length}`}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

// Platform-impact snapshot - marketing-friendly aggregates that the
// super-admin can copy verbatim into landing copy, pitch decks, or
// social posts. Window is 90 days (rolling), labeled inline so the
// number is auditable later. PRIVACY: every value here is an aggregate
// across the active business base - no individual workspace data
// crosses this surface, intentional by design.
function PlatformImpactCard({ impact }) {
  const [copied, setCopied] = useState(null);
  const copy = async (key, text) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(key);
      setTimeout(() => setCopied((k) => (k === key ? null : k)), 1500);
    } catch { /* clipboard blocked - silent */ }
  };
  const snippets = [
    {
      key: 'noshow', label: 'Average no-show rate', value: `${impact.noShowRatePct}%`,
      copy: `Ivy business owners see an average no-show rate of ${impact.noShowRatePct}% across the last ${impact.lookbackDays} days.`,
    },
    {
      key: 'completion', label: 'Booking completion rate', value: `${impact.completionRatePct}%`,
      copy: `${impact.completionRatePct}% of bookings on Ivy complete successfully (last ${impact.lookbackDays} days).`,
    },
    {
      key: 'cancellation', label: 'Cancellation rate', value: `${impact.cancellationRatePct}%`,
      copy: `Cancellation rate across Ivy businesses: ${impact.cancellationRatePct}% (last ${impact.lookbackDays} days).`,
    },
    {
      key: 'avg-monthly-rev', label: 'Avg monthly revenue per active workspace',
      value: fmtMoney(impact.avgMonthlyRevenuePerActive),
      copy: `Active Ivy business owners earn an average of ${fmtMoney(impact.avgMonthlyRevenuePerActive)} per month through the platform.`,
    },
    {
      key: 'avg-clients', label: 'Avg clients per workspace',
      value: fmtN(impact.avgClientsPerActive),
      copy: `The average Ivy business manages ${fmtN(impact.avgClientsPerActive)} clients.`,
    },
    {
      key: 'avg-bookings-90d', label: 'Avg bookings per workspace (90 days)',
      value: fmtN(impact.avgBookingsPerActive90d),
      copy: `Active Ivy businesses run an average of ${fmtN(impact.avgBookingsPerActive90d)} bookings every 90 days.`,
    },
    {
      key: 'workflows', label: 'Workflow automation adoption',
      value: `${impact.workflowAdoptionPct}%`,
      copy: `${impact.workflowAdoptionPct}% of active Ivy businesses have at least one automation running.`,
    },
    {
      key: 'ivy', label: 'Ivy AI assistant adoption',
      value: `${impact.ivyAdoptionPct}%`,
      copy: `${impact.ivyAdoptionPct}% of active Ivy businesses use Ivy, our built-in AI operator.`,
    },
    {
      key: 'activation', label: 'Activation rate (signup → first booking in 7d)',
      value: `${impact.activationPct}%`,
      copy: `${impact.activationPct}% of Ivy signups take their first booking within 7 days.`,
    },
    {
      key: 'rating', label: 'Avg published review rating',
      value: impact.reviews.count > 0
        ? `${impact.reviews.avgRating.toFixed(2)}★`
        : '-',
      copy: impact.reviews.count > 0
        ? `Customers leave Ivy businesses an average rating of ${impact.reviews.avgRating.toFixed(2)}★ across ${fmtN(impact.reviews.count)} published reviews.`
        : '',
    },
  ];
  return (
    <div className="card" style={{ padding: 22 }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, marginBottom: 6 }}>
        <div style={{ flex: 1 }}>
          <div className="metric-label">Platform impact</div>
          <h3 style={{ margin: '4px 0 0', fontSize: 16, fontWeight: 600 }}>
            Marketing-ready stats across the active business base
          </h3>
          <p style={{ margin: '6px 0 0', fontSize: 12.5, color: 'var(--muted)', lineHeight: 1.55 }}>
            Window: rolling {impact.lookbackDays} days · {fmtN(impact.bookingsCounted)} bookings counted.
            Click any card to copy a sentence ready for landing copy, pitch decks, or social.
            Aggregates only - no individual-workspace data is in this view.
          </p>
        </div>
      </div>
      <div className="grid-auto" style={{ gap: 12, marginTop: 14 }}>
        {snippets.map((s) => (
          <button key={s.key} onClick={() => s.copy && copy(s.key, s.copy)}
            type="button"
            disabled={!s.copy}
            title={s.copy || 'Not enough data yet'}
            style={{
              textAlign: 'left', background: 'var(--surface-2)',
              border: '1px solid var(--border)', borderRadius: 12,
              padding: '14px 16px', cursor: s.copy ? 'pointer' : 'default',
              position: 'relative',
              transition: 'border-color .12s, background .12s',
            }}
            onMouseEnter={(e) => { if (s.copy) e.currentTarget.style.borderColor = 'var(--accent)'; }}
            onMouseLeave={(e) => { e.currentTarget.style.borderColor = 'var(--border)'; }}
          >
            <div style={{ fontSize: 11, letterSpacing: '0.06em', textTransform: 'uppercase', color: 'var(--muted)', fontWeight: 600 }}>
              {s.label}
            </div>
            <div style={{ fontFamily: 'var(--font-display)', fontSize: 26, fontWeight: 500, marginTop: 4, letterSpacing: '-0.02em' }}>
              {s.value}
            </div>
            <div style={{
              fontSize: 11, color: copied === s.key ? 'var(--accent)' : 'var(--muted-2)',
              marginTop: 6, fontWeight: copied === s.key ? 600 : 400,
            }}>
              {copied === s.key ? '✓ Copied' : (s.copy ? 'Tap to copy as sentence' : 'Not enough data yet')}
            </div>
          </button>
        ))}
      </div>
    </div>
  );
}

// One-click migration trigger. Re-running the schema is idempotent -
// every statement uses IF NOT EXISTS / IF EXISTS - so this is safe to
// click after any deploy that adds columns or tweaks constraints.
// Lives at the bottom of the Overview tab so it's discoverable without
// owning a whole tab. Shows last-run state inline so you can tell
// whether anyone has applied the latest schema yet.
function SystemCard() {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const [err, setErr] = useState(null);

  const run = async () => {
    setBusy(true); setErr(null); setResult(null);
    try {
      const r = await api.post('/admin/migrate');
      setResult(r);
    } catch (e) {
      setErr(e.message || 'Migration failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card" style={{ padding: 18 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 13, fontWeight: 600 }}>Database schema</div>
          <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
            Re-applies every CREATE / ALTER in the schema file. Safe to click - every
            statement is idempotent. Run after any deploy that adds a new column.
          </div>
        </div>
        <button className="btn btn-outline" onClick={run} disabled={busy}
          style={{ flexShrink: 0 }}>
          {busy ? 'Running…' : 'Run migrations'}
        </button>
      </div>
      {result && (
        <div style={{
          marginTop: 12, padding: '8px 12px', borderRadius: 8,
          background: 'color-mix(in srgb, var(--ok) 8%, var(--surface-2))',
          border: '1px solid var(--ok)', color: 'var(--ok)', fontSize: 12,
        }}>
          ✓ Applied {result.applied} statements.
        </div>
      )}
      {err && (
        <div style={{
          marginTop: 12, padding: '8px 12px', borderRadius: 8,
          background: 'rgba(155,44,44,0.08)', border: '1px solid rgba(155,44,44,0.25)',
          color: 'var(--danger)', fontSize: 12,
        }}>
          {err}
        </div>
      )}
    </div>
  );
}

// Email-delivery health banner. Hidden when everything's healthy. Loud
// when EMAIL_FROM is the Resend sandbox or the configured sending
// domain isn't verified - those states mean welcome / verification /
// reset / invoice emails will silently fail to deliver to real users.
function EmailHealthBanner() {
  const [state, setState] = useState({ loading: true });
  useEffect(() => {
    let cancelled = false;
    api.get('/admin/email-status')
      .then((r) => { if (!cancelled) setState({ loading: false, data: r }); })
      .catch((e) => { if (!cancelled) setState({ loading: false, err: e.message }); });
    return () => { cancelled = true; };
  }, []);

  if (state.loading || state.err) return null;
  const { from, domains = [] } = state.data || {};
  const onSandbox = !from || /resend\.dev/i.test(from);
  const verified = domains.find((d) => d.status === 'verified');
  if (!onSandbox && verified) return null;

  // Pull the From-domain so the link to Resend's dashboard is unambiguous.
  const fromDomain = (() => {
    const m = (from || '').match(/<([^>]+)>/);
    return ((m ? m[1] : from) || '').split('@').pop() || '';
  })();

  return (
    <div role="alert" style={{
      padding: 14, borderRadius: 12,
      background: 'rgba(155,44,44,0.08)',
      border: '1px solid var(--danger)',
      display: 'flex', flexDirection: 'column', gap: 8,
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <Icons.Settings size={14} sw={2} stroke="var(--danger)"/>
        <strong style={{ color: 'var(--danger)', fontSize: 13 }}>
          Email delivery is broken
        </strong>
      </div>
      <div style={{ fontSize: 12.5, color: 'var(--fg-2)', lineHeight: 1.55 }}>
        {onSandbox ? (
          <>
            <code>EMAIL_FROM</code> is on Resend's sandbox
            (<code>{from || 'onboarding@resend.dev'}</code>).
            That address only delivers to your own verified Resend-account email,
            so welcome, verification, reset, and invoice emails are silently
            failing for everyone else.
          </>
        ) : (
          <>
            The sending domain <code>{fromDomain}</code> isn't verified in
            Resend yet, so emails will be rejected at send time.
          </>
        )}
      </div>
      <div style={{ fontSize: 12, color: 'var(--fg-2)', lineHeight: 1.6 }}>
        <strong>To fix:</strong>
        <ol style={{ margin: '4px 0 0 18px', padding: 0 }}>
          <li>
            Add a domain at{' '}
            <a href="https://resend.com/domains" target="_blank" rel="noopener noreferrer"
              style={{ color: 'var(--accent)', fontWeight: 600 }}>
              resend.com/domains
            </a>{' '}
            and copy the SPF / DKIM / DMARC records into your DNS provider.
          </li>
          <li>Wait for Resend to mark the domain <strong>verified</strong> (usually &lt;30 min).</li>
          <li>
            Set <code>EMAIL_FROM='Ivy &lt;noreply@your-domain.com&gt;'</code> in
            Vercel project settings (and optionally <code>EMAIL_REPLY_TO</code>).
          </li>
          <li>Redeploy. This banner disappears when everything checks out.</li>
        </ol>
      </div>
    </div>
  );
}

function Stat({ label, value, accent, hint }) {
  return (
    <div className="card" style={{ padding: 18 }}>
      <div className="metric-label" style={{ marginBottom: 6 }}>{label}</div>
      <div className="metric-value" style={{
        fontSize: 28, fontWeight: 600,
        color: accent ? 'var(--accent)' : 'var(--fg)',
      }}>{value}</div>
      {hint && <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 4 }}>{hint}</div>}
    </div>
  );
}

// ---------- Users tab ----------

const USER_FILTERS = [
  { id: '',                 label: 'All' },
  { id: 'business-active',  label: 'Business · Active' },
  { id: 'business-trial',   label: 'Business · Trial' },
  { id: 'sponsored',        label: 'Sponsored' },
  { id: 'beta',             label: 'Beta' },
  { id: 'affiliate',        label: 'Affiliate' },
  { id: 'client-only',      label: 'Client-only' },
  { id: 'real',             label: 'Real users' },
  { id: 'testers',          label: 'Testers · excluded' },
  { id: 'missing-answers',  label: 'Missing onboarding answers' },
];

// Sortable columns: [descending key, ascending key]. Keys map to fixed
// ORDER BY clauses on the server (api/admin/users.js SORTS).
const USER_SORTS = {
  joined:     ['', 'joined_asc'],
  lastLogin:  ['last_login', 'last_login_asc'],
  lastActive: ['last_active', 'last_active_asc'],
  revenue:    ['revenue', 'revenue'],
};

function UsersTab() {
  const [q, setQ]           = useState('');
  const [filter, setFilter] = useState('');
  const [page, setPage]     = useState(1);
  const [data, setData]     = useState(null);
  const [err, setErr]       = useState(null);
  const [creating, setCreating] = useState(false);
  const [active, setActive] = useState(null);
  const [sort, setSort]     = useState('');
  // Rows whose onboarding answers are expanded inline.
  const [openAnswers, setOpenAnswers] = useState(() => new Set());
  const toggleAnswers = (id) => setOpenAnswers((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const reload = () => {
    setData(null); setErr(null);
    const qs = new URLSearchParams();
    if (q) qs.set('q', q);
    if (filter) qs.set('type', filter);
    if (sort) qs.set('sort', sort);
    if (page > 1) qs.set('page', String(page));
    api.get(`/admin/users?${qs.toString()}`)
      .then((r) => setData(r))
      .catch((e) => setErr(e.message));
  };
  useEffect(reload, [filter, page, sort]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <input value={q} onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') { setPage(1); reload(); } }}
          placeholder="Search email or name…"
          style={{
            flex: 1, minWidth: 200, padding: '8px 12px', borderRadius: 8,
            background: 'var(--surface)', border: '1px solid var(--border-strong)',
            color: 'var(--fg)', fontSize: 13, outline: 'none',
          }}/>
        <button className="btn btn-outline" onClick={() => { setPage(1); reload(); }}>Search</button>
        <button className="btn btn-primary" onClick={() => setCreating(true)}>
          <Icons.Plus size={13} sw={2}/> New user
        </button>
      </div>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
        <span style={{ fontSize: 11.5, color: 'var(--muted)', marginRight: 2 }}>Sort</span>
        {[['', 'Newest'], ['revenue', 'Top revenue'], ['last_login', 'Last login'], ['last_active', 'Last active']].map(([id, label]) => (
          <button key={id || 'newest'} onClick={() => { setSort(id); setPage(1); }}
            className={`btn ${sort === id ? 'btn-primary' : 'btn-outline'}`}
            style={{ padding: '4px 10px', fontSize: 11.5 }}>
            {label}
          </button>
        ))}
      </div>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        {USER_FILTERS.map((f) => (
          <button key={f.id || 'all'} onClick={() => { setFilter(f.id); setPage(1); }}
            className={`btn ${filter === f.id ? 'btn-primary' : 'btn-outline'}`}
            style={{ padding: '4px 10px', fontSize: 11.5 }}>
            {f.label}
          </button>
        ))}
      </div>

      {err && <ErrCard msg={err}/>}
      {!data && !err && <div style={{ fontSize: 13, color: 'var(--muted)' }}>Loading…</div>}
      {data && (
        <>
          <div style={{ fontSize: 12, color: 'var(--muted)' }}>
            {data.total.toLocaleString()} total · page {data.page} of {Math.max(1, Math.ceil(data.total / data.pageSize))}
          </div>
          <div className="card" style={{ padding: 0, overflow: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
              <thead style={{ background: 'var(--surface-2)' }}>
                <tr style={{ textAlign: 'left' }}>
                  <Th>Email</Th><Th>Name</Th><Th>Type</Th>
                  <SortTh label="Revenue in Ivy" keys={USER_SORTS.revenue} sort={sort} onSort={(k) => { setSort(k); setPage(1); }}/>
                  <SortTh label="Joined" keys={USER_SORTS.joined} sort={sort} onSort={(k) => { setSort(k); setPage(1); }}/>
                  <SortTh label="Last login" keys={USER_SORTS.lastLogin} sort={sort} onSort={(k) => { setSort(k); setPage(1); }}/>
                  <SortTh label="Last active" keys={USER_SORTS.lastActive} sort={sort} onSort={(k) => { setSort(k); setPage(1); }}/>
                  <Th>Verified</Th><Th>Onboarding</Th><Th></Th>
                </tr>
              </thead>
              <tbody>
                {data.users.map((u) => (
                  <React.Fragment key={u.id}>
                  <tr style={{ borderTop: '1px solid var(--border)' }}>
                    <Td>
                      {u.email}
                      {u.workspaceCount > 1 && (
                         <span title="This person has more than one business record (usually two created at sign-up). The app uses the oldest one."
                           style={{ marginLeft: 6, fontSize: 10.5, fontWeight: 600, padding: '1px 6px', borderRadius: 99, background: 'var(--warn-soft, rgba(234,179,8,.15))', color: 'var(--warn)' }}>
                           {u.workspaceCount} businesses
                         </span>
                       )}
                     </Td>
                    <Td>{u.name || <span style={{ color: 'var(--muted)' }}>-</span>}</Td>
                    <Td>
                      <Pill text={u.classification}/>
                      {u.excludedFromAnalytics && <TesterPill flagged={u.isTester}/>}
                      {u.workspace && u.workspace.active === false && <ArchivedPill/>}
                      {u.workspace?.dataDeletionAt && <DeletionPill at={u.workspace.dataDeletionAt}/>}
                      {u.workspace?.dataPurgedAt && !u.workspace?.dataDeletionAt && u.workspace.active === false && <DeletionPill purged/>}
                      {u.workspace?.comped && (
                        <span style={{
                          marginLeft: 6, fontSize: 10, fontWeight: 700,
                          letterSpacing: '0.06em', textTransform: 'uppercase',
                          padding: '2px 8px', borderRadius: 99,
                          background: 'color-mix(in srgb, var(--ok) 14%, transparent)',
                          color: 'var(--ok)',
                        }}>Comp</span>
                      )}
                    </Td>
                    <Td><RevenueCell revenue={u.revenue}/></Td>
                    <Td><WhenCell iso={u.createdAt}/></Td>
                    <Td><WhenCell iso={u.lastLoginAt}/></Td>
                    <Td><WhenCell iso={u.lastActiveAt || u.lastLoginAt}/></Td>
                    <Td>{u.emailVerifiedAt ? '✓' : <span style={{ color: 'var(--muted)' }}>-</span>}</Td>
                    <Td>
                      {u.workspace ? (
                        <button onClick={() => toggleAnswers(u.id)} className="btn btn-ghost"
                          aria-expanded={openAnswers.has(u.id)}
                          style={{ padding: '4px 10px', fontSize: 12, whiteSpace: 'nowrap', gap: 5 }}>
                          {openAnswers.has(u.id) ? 'Hide answers ▴' : 'Answers ▾'}
                        </button>
                      ) : <span style={{ color: 'var(--muted)' }}>-</span>}
                      {u.workspace && u.onboardingAnswersMissing > 0 && (
                        <div title="Required onboarding questions they still have to answer. They are asked in the app the next time they open it."
                          style={{ fontSize: 11, fontWeight: 600, color: 'var(--warn)', marginTop: 2, whiteSpace: 'nowrap', paddingLeft: 10 }}>
                          {u.onboardingAnswersMissing} missing
                        </div>
                      )}
                    </Td>
                    <Td>
                      <button onClick={() => setActive(u)} className="btn btn-ghost"
                        style={{ padding: '4px 10px', fontSize: 12 }}>
                        Manage
                      </button>
                    </Td>
                  </tr>
                  {openAnswers.has(u.id) && (
                    <tr>
                      <td colSpan={10} style={{ padding: '0 12px 14px' }}>
                        {/* Sticky so the panel stays in view when the wide
                            table is scrolled sideways on a phone. */}
                        <div style={{ position: 'sticky', left: 12, maxWidth: 'min(760px, calc(100vw - 56px))' }}>
                          <OnboardingAnswersPanel userId={u.id}/>
                        </div>
                      </td>
                    </tr>
                  )}
                  </React.Fragment>
                ))}
                {data.users.length === 0 && (
                  <tr><td colSpan={10} style={{ padding: 28 }}>
                    <EmptyNote icon="Users" title="No users match" hint="Try a different filter or search."/>
                  </td></tr>
                )}
              </tbody>
            </table>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button onClick={() => setPage((p) => Math.max(1, p - 1))} disabled={page <= 1}
              className="btn btn-outline">Prev</button>
            <button onClick={() => setPage((p) => p + 1)}
              disabled={(data.users.length || 0) < data.pageSize}
              className="btn btn-outline">Next</button>
          </div>
        </>
      )}

      {creating && <CreateUserModal onClose={() => setCreating(false)}
        onCreated={() => { setCreating(false); reload(); }}/>}
      {active   && <UserDetailModal user={active} onClose={() => setActive(null)}
        onChanged={() => { reload(); setActive(null); }}/>}
    </div>
  );
}

// Per-workspace metrics panel - fetched on-demand from /api/admin/
// users/[id]/metrics. Counts + sums only; no client identities, no
// message text, no document content. The endpoint enforces this on
// the server side too - we display the privacy disclaimer it returns.
function WorkspaceMetricsPanel({ metrics, err }) {
  if (err) {
    return (
      <div style={{
        padding: '10px 12px', borderRadius: 8, fontSize: 12.5,
        background: 'rgba(155,44,44,0.08)', color: 'var(--danger)',
        border: '1px solid rgba(155,44,44,0.25)',
      }}>{err}</div>
    );
  }
  if (!metrics) {
    return <div style={{ fontSize: 12.5, color: 'var(--muted)' }}>Loading…</div>;
  }
  if (!metrics.workspace) {
    return (
      <div style={{
        padding: '10px 12px', borderRadius: 8, fontSize: 12.5,
        background: 'var(--surface-2)', border: '1px solid var(--border)',
        color: 'var(--fg-2)',
      }}>{metrics.message || 'This account has no business workspace.'}</div>
    );
  }
  const { counts, revenue, rates, workspace, lastActivity } = metrics;
  const Row = ({ k, v, hint }) => (
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, fontSize: 13, padding: '4px 0' }}>
      <div style={{ color: 'var(--muted)', flex: 1 }}>{k}{hint && <span style={{ marginLeft: 6, color: 'var(--muted-2)', fontSize: 11 }}>{hint}</span>}</div>
      <div style={{ fontWeight: 600, fontFamily: 'var(--font-sans)' }}>{v}</div>
    </div>
  );
  return (
    <div style={{
      background: 'var(--surface-2)', borderRadius: 12,
      border: '1px solid var(--border)', padding: 14,
      display: 'flex', flexDirection: 'column', gap: 10,
    }}>
      <div style={{
        fontSize: 11.5, color: 'var(--muted-2)', lineHeight: 1.5,
        padding: '6px 10px', borderRadius: 8, background: 'var(--surface)',
        border: '1px solid var(--border)',
      }}>
        🔒 {metrics.privacyNote || 'Aggregates only - no client identities or message text shown.'}
      </div>

      <div className="metric-label">Workspace</div>
      <Row k="Created" v={workspace.createdAt ? new Date(workspace.createdAt).toLocaleDateString() : '-'}/>
      <Row k="Subscription" v={workspace.subscriptionStatus || '-'}/>
      {workspace.trialEndsAt && (
        <Row k="Trial ends" v={new Date(workspace.trialEndsAt).toLocaleDateString()}/>
      )}
      <Row k="Last activity" v={lastActivity ? new Date(lastActivity).toLocaleDateString() : '-'}/>

      <div className="metric-label" style={{ marginTop: 6 }}>Counts</div>
      <Row k="Clients" v={fmtN(counts.clients)}/>
      <Row k="Bookings (all-time)" v={fmtN(counts.bookings.all)}/>
      <Row k="Bookings (last 30d)" v={fmtN(counts.bookings.last30d)}/>
      <Row k="Bookings (last 90d)" v={fmtN(counts.bookings.last90d)}/>
      <Row k="Upcoming bookings" v={fmtN(counts.bookings.upcoming)}/>
      <Row k="Completed" v={fmtN(counts.bookings.completed)}/>
      <Row k="No-shows" v={fmtN(counts.bookings.noShows)}/>
      <Row k="Cancelled" v={fmtN(counts.bookings.cancelled)}/>
      <Row k="Invoices (all/paid/overdue)" v={`${fmtN(counts.invoices.all)} / ${fmtN(counts.invoices.paid)} / ${fmtN(counts.invoices.overdue)}`}/>
      <Row k="Documents (sent/completed)" v={`${fmtN(counts.documents.all)} / ${fmtN(counts.documents.completed)}`}/>
      <Row k="Workflows (enabled/total)" v={`${fmtN(counts.workflows.enabled)} / ${fmtN(counts.workflows.total)}`}/>
      <Row k="Reviews" v={counts.reviews.count > 0 ? `${fmtN(counts.reviews.count)} · ${counts.reviews.avgRating.toFixed(2)}★` : '-'}/>
      <Row k="Message threads" v={fmtN(counts.messageThreads)} hint="(counts only)"/>

      <div className="metric-label" style={{ marginTop: 6 }}>Revenue</div>
      <Row k="All-time paid" v={fmtMoney(revenue.allTime)}/>
      <Row k="Last 30 days" v={fmtMoney(revenue.last30d)}/>
      <Row k="Last 90 days" v={fmtMoney(revenue.last90d)}/>
      <Row k="Avg booking value" v={revenue.avgBookingValue > 0 ? fmtMoney(revenue.avgBookingValue) : '-'}/>

      <div className="metric-label" style={{ marginTop: 6 }}>Rates</div>
      <Row k="No-show rate" v={`${rates.noShowPct}%`}/>
      <Row k="Cancellation rate" v={`${rates.cancellationPct}%`}/>
      <Row k="Completion rate" v={`${rates.completionPct}%`}/>
      <Row k="Paid-invoice rate" v={`${rates.paidInvoicePct}%`}/>
    </div>
  );
}

// Wizard step ids → the names owners see (src/features/onboarding/
// OnboardingPage.jsx stepsFor). Unknown ids show as-is.
const ONB_STEP_LABELS = {
  welcome: 'Welcome', business: 'Business', about: 'About you', services: 'Services',
  availability: 'Availability', first_product: 'First product', switch: 'Switching to Ivy?',
  payments: 'Payments', branding: 'Branding', first_client: 'First client', website: 'Website',
  impact: 'Your upside', ready: 'Ready', tour: 'Tour', done: 'Done',
};
const fmtWhen = (iso) => {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
};

// The required onboarding questions (api/_lib/onboardingAnswers.js keys).
const REQUIRED_LABELS = {
  heardFrom: 'how they heard', location: 'where they are based', stage: 'business stage',
  goals: 'goals', challenges: "what's draining them",
};

// One owner's onboarding answers, fetched on demand from
// /api/admin/users/:id/onboarding (super-admin only). Shown inline under a
// row in the Users table and inside the user detail sheet. Questions an
// older account never saw read "Not answered".
function OnboardingAnswersPanel({ userId }) {
  const [data, setData] = useState(null);
  const [err, setErr] = useState(null);
  useEffect(() => {
    let live = true;
    setData(null); setErr(null);
    api.get(`/admin/users/${userId}/onboarding`)
      .then((r) => { if (live) setData(r); })
      .catch((e) => { if (live) setErr(e.message || 'Could not load answers'); });
    return () => { live = false; };
  }, [userId]);

  const shell = {
    background: 'var(--surface-2)', borderRadius: 12, border: '1px solid var(--border)',
    padding: 14, display: 'flex', flexDirection: 'column', gap: 10, fontSize: 13,
  };
  if (err) return <ErrCard msg={err}/>;
  if (!data) return <div style={{ fontSize: 12.5, color: 'var(--muted)' }}>Loading answers…</div>;
  if (!data.workspace) {
    return <div style={{ ...shell, color: 'var(--fg-2)' }}>{data.message || 'This account has no business.'}</div>;
  }

  const a = data.answers || {};
  const none = <span style={{ color: 'var(--muted)' }}>Not answered</span>;
  const list = (ids, labels, other, otherPrefix = 'Other') => {
    const parts = (ids || []).map((id) => labels[id] || id);
    if (other) parts.push(`${otherPrefix}: "${other}"`);
    return parts.length ? parts.join(', ') : null;
  };
  const heard = list(a.heardFrom, ONB_LABELS.heardFrom, a.heardFromOther);
  const location = a.locationState
    ? `${US_STATE_NAME[a.locationState] || a.locationState}, United States`
    : (a.locationCountry ? `Outside the US: ${a.locationCountry}` : null);
  const categoryLabel = data.workspace.category
    ? (CATEGORIES.find((c) => c.id === data.workspace.category)?.label || data.workspace.category)
    : null;

  const prog = data.progress || {};
  const stamps = prog.stepTimestamps || {};
  const stepIds = Array.from(new Set([
    ...Object.keys(stamps), ...(prog.completedSteps || []), ...(prog.skippedSteps || []),
  ])).sort((x, y) => String(stamps[x] || '9').localeCompare(String(stamps[y] || '9')));
  const statusOf = (id) => {
    if ((prog.skippedSteps || []).includes(id)) return { label: 'Skipped', color: 'var(--warn)' };
    if ((prog.completedSteps || []).includes(id)) return { label: 'Done', color: 'var(--ok)' };
    if (prog.currentStep === id && !prog.finishedAt) return { label: 'Here now', color: 'var(--accent)' };
    return { label: 'Seen', color: 'var(--muted)' };
  };

  const Row = ({ k, children }) => (
    <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', padding: '3px 0' }}>
      <div style={{ color: 'var(--muted)', flex: '0 0 150px', minWidth: 120 }}>{k}</div>
      <div style={{ flex: '1 1 220px', minWidth: 0, overflowWrap: 'anywhere', color: 'var(--fg)' }}>{children}</div>
    </div>
  );

  return (
    <div style={shell} data-testid="onboarding-answers">
      {data.required && (
        <div data-testid="required-status" style={{
          padding: '7px 10px', borderRadius: 8, fontSize: 12.5, fontWeight: 550,
          background: data.required.answered ? 'color-mix(in srgb, var(--ok) 10%, transparent)' : 'color-mix(in srgb, var(--warn) 12%, transparent)',
          color: data.required.answered ? 'var(--ok)' : 'var(--warn)',
        }}>
          Required questions: {data.required.answered
            ? 'answered'
            : `missing (${data.required.missing.length}): ${data.required.missing.map((k) => REQUIRED_LABELS[k] || k).join(', ')}`}
          {!data.required.answered && (
            <div style={{ fontWeight: 400, color: 'var(--fg-2)', marginTop: 2 }}>
              They are asked these in the app (web and iPhone 1.0.5 or later) until they answer.
            </div>
          )}
        </div>
      )}
      <div className="metric-label">Answers</div>
      <Row k="How they heard">{heard || none}</Row>
      {(a.referralName || (a.heardFrom || []).includes('referral')) && (
        <Row k="Referred by">{a.referralName || none}</Row>
      )}
      {data.signupReferral && (
        <Row k="Signed up with code">
          {data.signupReferral.code} <span style={{ color: 'var(--muted)' }}>({data.signupReferral.kind === 'affiliate' ? 'partner' : 'friend'} link)</span>
        </Row>
      )}
      <Row k="Based in">{location || none}</Row>
      <Row k="Business stage">{list(a.stage, ONB_LABELS.stage) || none}</Row>
      <Row k="Goals">{list(a.goals, ONB_LABELS.goal, a.goalOther) || none}</Row>
      <Row k="Draining them">{list(a.challenges, ONB_LABELS.challenge, a.challengeOther) || none}</Row>
      <Row k="Ideal client">{a.idealClient ? `"${a.idealClient}"` : none}</Row>
      <Row k="Switching from">{data.switchFrom ? (ONB_LABELS.switchFrom[data.switchFrom] || data.switchFrom) : none}</Row>

      <div className="metric-label" style={{ marginTop: 6 }}>Business</div>
      <Row k="Name">{data.workspace.businessName || none}</Row>
      <Row k="Category">{categoryLabel || none}</Row>

      <div className="metric-label" style={{ marginTop: 6 }}>Progress</div>
      <Row k="Finished">
        {prog.finishedAt
          ? fmtWhen(prog.finishedAt)
          : <span style={{ color: 'var(--warn)' }}>Not yet{prog.currentStep ? ` (on ${ONB_STEP_LABELS[prog.currentStep] || prog.currentStep})` : ''}</span>}
      </Row>
      {stepIds.length === 0 ? (
        <div style={{ color: 'var(--muted)' }}>No step history recorded.</div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
          {stepIds.map((id) => {
            const s = statusOf(id);
            return (
              <div key={id} style={{ display: 'flex', gap: 10, alignItems: 'baseline', flexWrap: 'wrap', fontSize: 12.5 }}>
                <span style={{ flex: '0 0 130px', fontWeight: 550 }}>{ONB_STEP_LABELS[id] || id}</span>
                <span style={{ flex: '0 0 70px', color: s.color, fontWeight: 600 }}>{s.label}</span>
                <span style={{ color: 'var(--muted)' }}>{fmtWhen(stamps[id]) ? `first seen ${fmtWhen(stamps[id])}` : ''}</span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function CreateUserModal({ onClose, onCreated }) {
  const [email, setEmail] = useState('');
  const [name, setName]   = useState('');
  const [userType, setUserType] = useState('business-active');
  const [code, setCode] = useState('');
  const [sendInvite, setSendInvite] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr]   = useState(null);

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true); setErr(null);
    try {
      const body = { email: email.trim().toLowerCase(), name: name.trim() || null, userType, sendInvite };
      if (userType === 'affiliate' && code.trim()) body.code = code.trim();
      await api.post('/admin/users', body);
      onCreated();
    } catch (e2) {
      setErr(e2.message || 'Could not create user');
      setBusy(false);
    }
  };

  return (
    <Modal title="New user" onClose={onClose}>
      <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <Field label="Email">
          <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required style={fieldSty}/>
        </Field>
        <Field label="Name (optional)">
          <input value={name} onChange={(e) => setName(e.target.value)} style={fieldSty}/>
        </Field>
        <Field label="Type">
          <select value={userType} onChange={(e) => setUserType(e.target.value)} style={fieldSty}>
            <option value="business-active">Business - Active (paying)</option>
            <option value="business-trial">Business - Trial (14-day)</option>
            <option value="sponsored">Sponsored (comp full access)</option>
            <option value="beta">Beta (free, no card, no subscription)</option>
            <option value="affiliate">Affiliate (with referral code)</option>
            <option value="regular">Regular (no workspace)</option>
          </select>
        </Field>
        {userType === 'affiliate' && (
          <Field label="Affiliate code (optional)" hint="Leave blank to auto-generate.">
            <input value={code} onChange={(e) => setCode(e.target.value.toUpperCase())}
              placeholder="e.g. KAYLA10"
              style={fieldSty}/>
          </Field>
        )}
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5 }}>
          <input type="checkbox" checked={sendInvite} onChange={(e) => setSendInvite(e.target.checked)}/>
          Send a welcome email with password-set link
        </label>
        {err && <ErrCard msg={err}/>}
        <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
          <button type="button" onClick={onClose} className="btn btn-outline">Cancel</button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? 'Creating…' : 'Create user'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

// Roles surfaced in the modal - five buttons that fully reconcile
// users.user_type AND workspace subscription state on the server side.
// Order goes from "no perks" → "all perks" so the row reads left-to-right.
const ROLES = [
  { id: 'regular',         label: 'Regular',          desc: 'Default. Honors normal billing.' },
  { id: 'business-trial',  label: 'Business · Trial', desc: '14-day full-access trial.' },
  { id: 'business-active', label: 'Business · Active', desc: 'Manually flag as paying.' },
  { id: 'sponsored',       label: 'Sponsored',        desc: 'Comp full access, no sub.' },
  { id: 'beta',            label: 'Beta',             desc: 'Beta-program full access, no card.' },
  { id: 'affiliate',       label: 'Affiliate',        desc: 'Auto-creates a referral code.' },
];

// Map a user's current state onto a single ROLES.id so the active button
// gets the primary highlight. Subscription state takes precedence over
// user_type when classifying - a sponsored user shows "Sponsored" even
// if their workspace also happens to be 'active'.
function currentRole(user) {
  if (user.userType === 'sponsored') return 'sponsored';
  if (user.userType === 'beta')      return 'beta';
  if (user.userType === 'affiliate') return 'affiliate';
  const ws = user.workspace;
  if (ws?.status === 'active')   return 'business-active';
  if (ws?.status === 'trialing'
    && ws.trialEndsAt && new Date(ws.trialEndsAt) > new Date()) return 'business-trial';
  return 'regular';
}

function UserDetailModal({ user, onClose, onChanged }) {
  const [busy, setBusy] = useState(null);
  const [err, setErr] = useState(null);
  const [info, setInfo] = useState(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  // Workspace metrics - fetched once when the user expands the panel.
  // Counts + sums only; PRIVACY: no client identities or message text
  // are returned by /api/admin/users/[id]/metrics by design.
  const [metricsOpen, setMetricsOpen] = useState(false);
  const [answersOpen, setAnswersOpen] = useState(false);
  const [metrics, setMetrics] = useState(null);
  const [metricsErr, setMetricsErr] = useState(null);
  useEffect(() => {
    if (!metricsOpen || metrics) return;
    let live = true;
    api.get(`/admin/users/${user.id}/metrics`)
      .then((r) => { if (live) setMetrics(r); })
      .catch((e) => { if (live) setMetricsErr(e.message); });
    return () => { live = false; };
  }, [metricsOpen, metrics, user.id]);

  // `keepOpen` skips the onChanged callback so the modal stays open and
  // the success message is visible. Use for fire-and-forget actions
  // that don't change anything visible in the modal (e.g. resending an
  // email, where the row in the list doesn't need to reload either).
  const action = async (label, fn, { keepOpen = false } = {}) => {
    setBusy(label); setErr(null); setInfo(null);
    try {
      const result = await fn();
      setInfo(`${label} ✓`);
      if (!keepOpen) onChanged?.();
      return result;
    }
    catch (e) { setErr(e.message); return null; }
    finally { setBusy(null); }
  };

  const setRole = (r) => action(
    `Set role → ${r}`,
    () => api.patch(`/admin/users/${user.id}`, { role: r }),
  );

  const doDelete = async () => {
    setBusy('Deleting'); setErr(null); setInfo(null);
    try {
      await api.del(`/admin/users/${user.id}`);
      onChanged?.();   // closes modal + refreshes list
    } catch (e) { setErr(e.message); setBusy(null); setConfirmDelete(false); }
  };

  const active = currentRole(user);

  return (
    <Modal title={user.name ? `${user.name} · ${user.email}` : user.email} onClose={onClose} wide>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12, fontSize: 13 }}>
        <UserProfileSheet userId={user.id} labels={ONB_LABELS}/>
        {user.revenue && <Row k="Revenue in Ivy" v={<RevenueBreakdown revenue={user.revenue}/>}/>}
        <Row k="Classification" v={<><Pill text={user.classification}/>{user.excludedFromAnalytics && <TesterPill flagged={user.isTester}/>}</>}/>
        <Row k="Analytics" v={user.excludedFromAnalytics
          ? (user.isTester ? 'Excluded: marked as a test account' : 'Excluded automatically (beta, sponsored, super admin or comped)')
          : 'Counted as a real user'}/>
        {user.workspace?.active === false && (
          <Row k="Booking page" v={<>Archived<ArchivedPill/></>}/>
        )}
        {user.affiliateCode && <Row k="Affiliate code" v={<code>{user.affiliateCode}</code>}/>}
        {user.workspace?.storage && (
          <Row k="File storage" v={<StorageLine storage={user.workspace.storage}/>}/>
        )}

        <hr style={{ border: 0, borderTop: '1px solid var(--border)', margin: '6px 0' }}/>

        <div className="metric-label" style={{ marginBottom: 4 }}>Role</div>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {ROLES.map((r) => (
            <button key={r.id} disabled={!!busy} onClick={() => setRole(r.id)}
              title={r.desc}
              className={`btn ${active === r.id ? 'btn-primary' : 'btn-outline'}`}
              style={{ padding: '5px 12px', fontSize: 12 }}>
              {busy === `Set role → ${r.id}` ? '…' : r.label}
            </button>
          ))}
        </div>
        <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: -4 }}>
          {ROLES.find((r) => r.id === active)?.desc}
        </div>

        <div className="metric-label" style={{ marginTop: 8 }}>Actions</div>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          <button disabled={!!busy} className="btn btn-outline" style={{ padding: '5px 12px', fontSize: 12 }}
            onClick={() => action('Reset link sent',
              () => api.patch(`/admin/users/${user.id}`, { sendResetLink: true }),
              { keepOpen: true })}>
            {busy === 'Reset link sent' ? '…' : 'Send password-reset link'}
          </button>
          <button disabled={!!busy || !!user.emailVerifiedAt} className="btn btn-outline" style={{ padding: '5px 12px', fontSize: 12 }}
            title={user.emailVerifiedAt ? 'Already verified - no need to resend.' : 'Send a fresh email-verification link.'}
            onClick={async () => {
              const r = await action('Verification link sent',
                () => api.patch(`/admin/users/${user.id}`, { sendVerificationLink: true }),
                { keepOpen: true });
              if (r?.alreadyVerified) setInfo('Already verified - no email sent.');
            }}>
            {busy === 'Verification link sent' ? '…' : 'Send verification email'}
          </button>
          <button disabled={!!busy} className="btn btn-outline" style={{ padding: '5px 12px', fontSize: 12 }}
            onClick={async () => {
              const pw = prompt('New password (min 8 chars):'); if (!pw) return;
              await action('Password set', () => api.patch(`/admin/users/${user.id}`, { password: pw }));
            }}>
            {busy === 'Password set' ? '…' : 'Set password manually'}
          </button>
          <button disabled={!!busy} className="btn btn-outline" style={{ padding: '5px 12px', fontSize: 12 }}
            onClick={async () => {
              if (!(await confirmAction({ title: `Sign in as ${user.email}?`, body: 'You will see the app exactly as they do, with a banner up top to stop.', confirmLabel: 'Sign in as them' }))) return;
              setBusy('Impersonating'); setErr(null);
              try {
                await api.post('/admin/impersonate', { userId: user.id });
                window.location.href = '/dashboard';
              } catch (e) { setErr(e.message); setBusy(null); }
            }}>
            View as user →
          </button>
          <button disabled={!!busy} className="btn btn-outline" style={{ padding: '5px 12px', fontSize: 12 }}
            title="Re-send the welcome email this user got at signup."
            onClick={() => action('Welcome email sent',
              () => api.patch(`/admin/users/${user.id}`, { resendWelcome: true }),
              { keepOpen: true })}>
            {busy === 'Welcome email sent' ? '…' : 'Resend welcome email'}
          </button>
          {/* Test account: leaves every Admin → Overview number. Beta,
              sponsored, super-admin and comped accounts are excluded
              automatically; this flag is for real-looking accounts that are
              yours or your testers'. */}
          <button disabled={!!busy} className="btn btn-outline" style={{ padding: '5px 12px', fontSize: 12 }}
            title={user.isTester ? 'Count this account in analytics again' : 'Exclude this account from every analytics number'}
            onClick={() => action(user.isTester ? 'Counted again' : 'Marked as test account',
              () => api.patch(`/admin/users/${user.id}`, { isTester: !user.isTester }))}>
            {busy === 'Marked as test account' || busy === 'Counted again' ? '…' : (user.isTester ? 'Count in analytics' : 'Mark as test account')}
          </button>
          {/* File storage allowance for this business. Empty = the default. */}
          {user.workspace?.storage && (
            <button disabled={!!busy} className="btn btn-outline" style={{ padding: '5px 12px', fontSize: 12 }}
              title="Change how much file storage this business may use"
              onClick={() => {
                const cur = user.workspace.storage;
                const answer = window.prompt(
                  `File storage allowance for this business, in GB.\nNow: ${cur.allowanceGb} GB${cur.custom ? '' : ' (the default)'}.\nLeave empty to use the default.`,
                  cur.custom ? String(cur.allowanceGb) : '',
                );
                if (answer === null) return;
                const trimmed = answer.trim();
                action('Storage allowance saved',
                  () => api.patch(`/admin/users/${user.id}`, { storageAllowanceGb: trimmed === '' ? null : Number(trimmed) }));
              }}>
              {busy === 'Storage allowance saved' ? '…' : 'Set storage allowance'}
            </button>
          )}
          {/* Complimentary access: bypasses the paywall with no card and no
              Stripe object. Grant asks for a duration (blank = permanent);
              revoke returns the workspace to the normal trial/paywall. */}
          {user.workspace?.comped ? (
            <button disabled={!!busy} className="btn btn-outline" style={{ padding: '5px 12px', fontSize: 12, color: 'var(--danger)' }}
              title="Remove free access - they return to the normal trial/paywall."
              onClick={async () => {
                if (!(await confirmAction({ title: `Revoke free access for ${user.email}?`, body: 'They return to the normal trial and paywall.', confirmLabel: 'Revoke', danger: true }))) return;
                await action('Free access revoked',
                  () => api.del('/admin/comp-invites?email=' + encodeURIComponent(user.email)));
              }}>
              {busy === 'Free access revoked' ? '…' : 'Revoke free access'}
            </button>
          ) : (
            <button disabled={!!busy} className="btn btn-outline" style={{ padding: '5px 12px', fontSize: 12 }}
              title="Comp this account: the paywall never appears - no card, no Stripe."
              onClick={async () => {
                const m = prompt('Free access for how many months? Leave blank for permanent.');
                if (m === null) return;
                const months = m.trim() ? Number(m.trim()) : null;
                if (m.trim() && (!Number.isFinite(months) || months <= 0)) { showNotice('Enter a positive number of months, or leave blank.'); return; }
                await action('Free access granted',
                  () => api.post('/admin/comp-invites', { email: user.email, months, note: 'Granted from Users tab' }));
              }}>
              {busy === 'Free access granted' ? '…' : 'Grant free access'}
            </button>
          )}
        </div>

        {user.workspace && (
          <>
            <div className="metric-label" style={{ marginTop: 8 }}>Onboarding answers</div>
            {!answersOpen ? (
              <button onClick={() => setAnswersOpen(true)} className="btn btn-outline"
                style={{ padding: '6px 12px', fontSize: 12, alignSelf: 'flex-start' }}>
                <Icons.Doc size={12} sw={1.7}/> Show answers
              </button>
            ) : (
              <OnboardingAnswersPanel userId={user.id}/>
            )}
          </>
        )}

        <div className="metric-label" style={{ marginTop: 8 }}>Workspace metrics</div>
        {!metricsOpen ? (
          <button onClick={() => setMetricsOpen(true)} className="btn btn-outline"
            style={{ padding: '6px 12px', fontSize: 12, alignSelf: 'flex-start' }}>
            <Icons.Trending size={12} sw={1.7}/> Load metrics
          </button>
        ) : (
          <WorkspaceMetricsPanel metrics={metrics} err={metricsErr}/>
        )}

        <div className="metric-label" style={{ marginTop: 8, color: 'var(--danger)' }}>Danger zone</div>
        <button disabled={!!busy} className="btn btn-outline"
          onClick={() => setConfirmDelete(true)}
          style={{
            padding: '7px 12px', fontSize: 12,
            color: 'var(--danger)', borderColor: 'var(--danger)',
            alignSelf: 'flex-start',
          }}>
          <Icons.Trash size={12}/> Delete this user permanently
        </button>

        {info && <div style={{ fontSize: 12, color: 'var(--ok)' }}>{info}</div>}
        {err && <ErrCard msg={err}/>}

        <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end', marginTop: 6 }}>
          <button onClick={onClose} className="btn btn-outline">Close</button>
        </div>
      </div>

      {confirmDelete && (
        <ConfirmDeleteUser email={user.email}
          busy={busy === 'Deleting'}
          onCancel={() => setConfirmDelete(false)}
          onConfirm={doDelete}/>
      )}
    </Modal>
  );
}

// Email-typing confirm prevents the "I clicked it by accident" mistake.
// Cascades through the FK chain server-side, so this really wipes the
// account and everything tied to it.
function ConfirmDeleteUser({ email, busy, onCancel, onConfirm }) {
  const [typed, setTyped] = useState('');
  const matches = typed.trim().toLowerCase() === email.toLowerCase();
  return (
    <div role="dialog" onMouseDown={(e) => { if (e.target === e.currentTarget) onCancel(); }}
      style={{
        position: 'fixed', inset: 0, zIndex: 220,
        background: 'rgba(0,0,0,0.6)',
        display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20,
      }}>
      <div className="card" onClick={(e) => e.stopPropagation()}
        style={{ width: '100%', maxWidth: 460, padding: 24 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12 }}>
          <div style={{
            width: 34, height: 34, borderRadius: 10,
            background: 'rgba(155,44,44,0.12)', color: 'var(--danger)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
          }}><Icons.Trash size={16}/></div>
          <h3 style={{ margin: 0, fontSize: 16, fontWeight: 600, flex: 1 }}>Delete this user?</h3>
        </div>
        <p style={{ margin: '4px 0 14px', fontSize: 13, color: 'var(--fg-2)', lineHeight: 1.55 }}>
          Permanently removes <strong>{email}</strong> and everything tied to
          their account - workspace, clients, invoices, documents, messages,
          Ivy chats, support thread, push subscriptions. There is no undo.
        </p>
        <label style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 14, fontSize: 12 }}>
          <span style={{ color: 'var(--fg-2)', fontWeight: 550 }}>
            Type <code>{email}</code> to confirm:
          </span>
          <input value={typed} onChange={(e) => setTyped(e.target.value)}
            autoFocus autoComplete="off" placeholder={email}
            style={{
              width: '100%', padding: '10px 12px', borderRadius: 10,
              border: '1px solid ' + (typed && !matches ? 'var(--danger)' : 'var(--border-strong)'),
              background: 'var(--surface)', outline: 'none',
              fontSize: 14, color: 'var(--fg)',
            }}/>
        </label>
        <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
          <button onClick={onCancel} className="btn btn-outline">Cancel</button>
          <button onClick={onConfirm} disabled={!matches || busy}
            className="btn btn-primary"
            style={{
              background: 'var(--danger)', borderColor: 'var(--danger)', color: '#fff',
              opacity: (!matches || busy) ? 0.6 : 1,
            }}>
            {busy ? 'Deleting…' : 'Delete forever'}
          </button>
        </div>
      </div>
    </div>
  );
}

// ---------- Affiliates tab ----------

function AffiliatesTab() {
  const dr = useDateRange('30d');
  const [data, setData]   = useState(null);
  const [err, setErr]     = useState(null);
  const [editing, setEditing] = useState(null);

  const reload = () => {
    setData(null); setErr(null);
    api.get(`/admin/affiliates?from=${encodeURIComponent(dr.range.from)}&to=${encodeURIComponent(dr.range.to)}`)
      .then(setData).catch((e) => setErr(e.message));
  };
  useEffect(reload, [dr.range.from, dr.range.to]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <DateRangeBar {...dr}/>
      <div style={{ fontSize: 12, color: 'var(--muted)' }}>
        Create affiliates from the Users tab (set type → Affiliate).
        This view shows every affiliate's per-window stats.
      </div>
      {err && <ErrCard msg={err}/>}
      {!data && !err && <div style={{ fontSize: 13, color: 'var(--muted)' }}>Loading…</div>}
      {data && data.affiliates.length === 0 && (
        <div className="card" style={{ padding: 28 }}>
          <EmptyNote icon="Gift" title="No affiliates yet"
            hint="Go to the Users tab → New user → Type: Affiliate."/>
        </div>
      )}
      {data && data.affiliates.length > 0 && (
        <div className="card" style={{ padding: 0, overflow: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
            <thead style={{ background: 'var(--surface-2)' }}>
              <tr style={{ textAlign: 'left' }}>
                <Th>Code</Th><Th>User</Th>
                <Th>24h</Th><Th>7d</Th><Th>30d</Th><Th>Total</Th>
                <Th>Rev (window)</Th><Th>Rev (all time)</Th>
                <Th></Th>
              </tr>
            </thead>
            <tbody>
              {data.affiliates.map((a) => (
                <tr key={a.id} style={{ borderTop: '1px solid var(--border)' }}>
                  <Td>
                    <code style={{
                      background: 'var(--surface-2)', padding: '2px 8px', borderRadius: 6,
                    }}>{a.code}</code>
                    {!a.active && <span style={{ marginLeft: 6, fontSize: 10.5, color: 'var(--muted)' }}>INACTIVE</span>}
                  </Td>
                  <Td>{a.user?.email}</Td>
                  <Td>{a.uses.last24h}</Td>
                  <Td>{a.uses.last7d}</Td>
                  <Td>{a.uses.last30d}</Td>
                  <Td>{a.uses.total}</Td>
                  <Td>{fmtMoney((a.revenue.windowCents || 0) / 100)}</Td>
                  <Td>{fmtMoney((a.revenue.totalCents || 0) / 100)}</Td>
                  <Td>
                    <button onClick={() => setEditing(a)} className="btn btn-ghost"
                      style={{ padding: '4px 10px', fontSize: 12 }}>Edit</button>
                  </Td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {editing && (
        <EditAffiliateModal a={editing}
          onClose={() => setEditing(null)}
          onChanged={() => { setEditing(null); reload(); }}/>
      )}
    </div>
  );
}

// ---------- Referrals tab (self-serve "refer a friend, get a free week") ----------

function RefStat({ label, value }) {
  return (
    <div className="card" style={{ padding: '14px 18px', minWidth: 130 }}>
      <div style={{ fontFamily: 'var(--font-display)', fontSize: 24, fontWeight: 600, lineHeight: 1 }}>{value}</div>
      <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 5 }}>{label}</div>
    </div>
  );
}

function ReferralsTab() {
  const dr = useDateRange('30d');
  const [data, setData] = useState(null);
  const [err, setErr]   = useState(null);

  const reload = () => {
    setData(null); setErr(null);
    api.get(`/admin/referrals?from=${encodeURIComponent(dr.range.from)}&to=${encodeURIComponent(dr.range.to)}`)
      .then(setData).catch((e) => setErr(e.message));
  };
  useEffect(reload, [dr.range.from, dr.range.to]);

  const t = data?.totals;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <DateRangeBar {...dr}/>
      <div style={{ fontSize: 12, color: 'var(--muted)' }}>
        The self-serve program every owner can use: the owner whose code was used gets one free week
        when a referred owner subscribes. Distinct from the paid Affiliates program.
      </div>
      {err && <ErrCard msg={err}/>}
      {!data && !err && <div style={{ fontSize: 13, color: 'var(--muted)' }}>Loading…</div>}

      {t && (
        <>
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
            <RefStat label="Referrals (window)" value={t.referralsWindow}/>
            <RefStat label="Converted (window)" value={t.convertedWindow}/>
            <RefStat label="Conversion rate" value={`${t.conversionRate}%`}/>
            <RefStat label="Free weeks paid" value={t.referrerRewarded + t.referredRewarded}/>
            <RefStat label="Reward payout" value={fmtMoney((t.rewardCents || 0) / 100)}/>
          </div>

          <div className="card" style={{ padding: 0, overflow: 'auto' }}>
            <div style={{ padding: '12px 16px', fontWeight: 600, fontSize: 13 }}>Top referrers</div>
            {(!data.topReferrers || data.topReferrers.length === 0) ? (
              <div style={{ padding: '0 16px 16px' }}>
                <EmptyNote icon="Users" title="No referrals yet" hint="Owners share their code from the Referrals page."/>
              </div>
            ) : (
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                <thead style={{ background: 'var(--surface-2)' }}>
                  <tr style={{ textAlign: 'left' }}><Th>Referrer</Th><Th>Referred</Th><Th>Subscribed</Th></tr>
                </thead>
                <tbody>
                  {data.topReferrers.map((r, i) => (
                    <tr key={i} style={{ borderTop: '1px solid var(--border)' }}>
                      <Td>{r.user?.email || '—'}</Td>
                      <Td>{r.referred}</Td>
                      <Td>{r.converted}</Td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          {data.recent && data.recent.length > 0 && (
            <div className="card" style={{ padding: 0, overflow: 'auto' }}>
              <div style={{ padding: '12px 16px', fontWeight: 600, fontSize: 13 }}>Recent conversions</div>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                <thead style={{ background: 'var(--surface-2)' }}>
                  <tr style={{ textAlign: 'left' }}><Th>When</Th><Th>Referred</Th><Th>Referrer</Th></tr>
                </thead>
                <tbody>
                  {data.recent.map((r, i) => (
                    <tr key={i} style={{ borderTop: '1px solid var(--border)' }}>
                      <Td>{r.convertedAt ? new Date(r.convertedAt).toLocaleDateString() : '—'}</Td>
                      <Td>{r.referred}</Td>
                      <Td>{r.referrer}</Td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function EditAffiliateModal({ a, onClose, onChanged }) {
  const [code, setCode]       = useState(a.code);
  const [active, setActive]   = useState(a.active);
  const [busy, setBusy]       = useState(false);
  const [err, setErr]         = useState(null);

  const save = async () => {
    setBusy(true); setErr(null);
    try {
      await api.patch(`/admin/affiliates/${a.id}`, { code: code.toUpperCase(), active });
      onChanged();
    } catch (e) { setErr(e.message); setBusy(false); }
  };
  const remove = async () => {
    if (!(await confirmAction({ title: `Delete affiliate ${a.code}?`, body: 'Past attribution rows will also be removed.', confirmLabel: 'Delete', danger: true }))) return;
    setBusy(true); setErr(null);
    try { await api.del(`/admin/affiliates/${a.id}`); onChanged(); }
    catch (e) { setErr(e.message); setBusy(false); }
  };

  return (
    <Modal title={`Edit ${a.code}`} onClose={onClose}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12, fontSize: 13 }}>
        <Field label="Code" hint="3–40 chars; A–Z, 0–9, _ or -.">
          <input value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} style={fieldSty}/>
        </Field>
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5 }}>
          <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)}/>
          Active (uncheck to stop accepting new signups via this code)
        </label>
        {err && <ErrCard msg={err}/>}
        <div style={{ display: 'flex', gap: 10, justifyContent: 'space-between' }}>
          <button onClick={remove} disabled={busy} className="btn btn-outline"
            style={{ color: 'var(--danger)', borderColor: 'var(--danger)' }}>Delete</button>
          <div style={{ display: 'flex', gap: 10 }}>
            <button onClick={onClose} className="btn btn-outline">Cancel</button>
            <button onClick={save} disabled={busy} className="btn btn-primary">Save</button>
          </div>
        </div>
      </div>
    </Modal>
  );
}

// ---------- Support tab ----------

function SupportTab() {
  const [threads, setThreads] = useState(null);
  const [active,  setActive]  = useState(null);
  const [err, setErr]         = useState(null);

  const reload = async () => {
    try {
      const r = await api.get('/admin/support');
      setThreads(r.threads);
    } catch (e) { setErr(e.message); }
  };
  useEffect(() => { reload(); }, []);

  return (
    <div className="support-grid" style={{ minHeight: 420 }}>
      <div className="card" style={{ padding: 0, overflow: 'auto', maxHeight: 600 }}>
        {err && <div style={{ padding: 12 }}><ErrCard msg={err}/></div>}
        {!threads && !err && <div style={{ padding: 12, fontSize: 13, color: 'var(--muted)' }}>Loading…</div>}
        {threads && threads.length === 0 && <div style={{ padding: 18 }}>
          <EmptyNote icon="Chat" title="Inbox is empty" hint="When a user sends a support message, it'll show here."/>
        </div>}
        {threads && threads.map((t) => (
          <button key={t.id} onClick={() => setActive(t)}
            style={{
              display: 'block', width: '100%', textAlign: 'left',
              padding: 12, borderTop: '1px solid var(--border)',
              background: active?.id === t.id ? 'var(--surface-2)' : 'transparent',
              cursor: 'pointer',
            }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span style={{ fontWeight: 600, fontSize: 13 }}>{t.user.email}</span>
              {t.unreadAdmin > 0 && (
                <span style={{
                  fontSize: 10, padding: '0 6px', borderRadius: 99,
                  background: 'var(--accent)', color: 'var(--accent-ink)',
                }}>{t.unreadAdmin}</span>
              )}
              <span style={{ marginLeft: 'auto', fontSize: 10.5, color: 'var(--muted)' }}>
                {t.status}
              </span>
            </div>
            <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 3, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}>
              {t.lastPreview || '-'}
            </div>
          </button>
        ))}
      </div>
      <div>
        {active ? <SupportConversation thread={active} onChanged={reload}/>
                : <div className="card" style={{ padding: 28 }}>
                    <EmptyNote icon="Chat" title="Pick a conversation" hint="Click a row on the left."/>
                  </div>}
      </div>
    </div>
  );
}

function SupportConversation({ thread, onChanged }) {
  const [data, setData] = useState(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);

  const load = async () => {
    const r = await api.get(`/admin/support?threadId=${thread.id}`);
    setData(r);
  };
  useEffect(() => { load(); }, [thread.id]);

  const send = async () => {
    const t = text.trim(); if (!t) return;
    setBusy(true);
    try {
      await api.post('/admin/support', { threadId: thread.id, text: t });
      setText('');
      await load();
      onChanged?.();
    } finally { setBusy(false); }
  };
  const toggleStatus = async () => {
    await api.patch('/admin/support', {
      threadId: thread.id,
      status: data?.thread.status === 'open' ? 'closed' : 'open',
    });
    await load();
    onChanged?.();
  };

  return (
    <div className="card" style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 10, minHeight: 420 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <div style={{ flex: 1 }}>
          <div style={{ fontWeight: 600, fontSize: 14 }}>{data?.thread.user.email}</div>
          <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>Status: {data?.thread.status}</div>
        </div>
        <button onClick={toggleStatus} className="btn btn-outline" style={{ padding: '4px 10px', fontSize: 12 }}>
          {data?.thread.status === 'open' ? 'Close' : 'Re-open'}
        </button>
      </div>
      <div style={{
        flex: 1, overflow: 'auto', background: 'var(--surface-2)',
        borderRadius: 10, padding: 10,
        display: 'flex', flexDirection: 'column', gap: 8,
      }}>
        {data?.messages.map((m) => (
          <div key={m.id} style={{
            alignSelf: m.sender === 'admin' ? 'flex-end' : 'flex-start',
            maxWidth: '80%',
            padding: '8px 12px', borderRadius: 12, fontSize: 13, lineHeight: 1.45,
            background: m.sender === 'admin' ? 'var(--accent)' : 'var(--surface)',
            color: m.sender === 'admin' ? 'var(--accent-ink)' : 'var(--fg)',
            border: m.sender === 'admin' ? 'none' : '1px solid var(--border)',
            whiteSpace: 'pre-wrap',
          }}>{m.text}</div>
        ))}
        {(!data || data.messages.length === 0) && (
          <div style={{ fontSize: 12, color: 'var(--muted)', textAlign: 'center', padding: 20 }}>
            No messages yet.
          </div>
        )}
      </div>
      <div style={{ display: 'flex', gap: 8 }}>
        <input value={text} onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); send(); } }}
          placeholder="Type your reply…" disabled={busy}
          style={{ flex: 1, padding: '10px 12px', borderRadius: 10,
            background: 'var(--surface-2)', border: '1px solid var(--border-strong)',
            color: 'var(--fg)', fontSize: 13.5, outline: 'none' }}/>
        <button onClick={send} disabled={busy || !text.trim()} className="btn btn-primary"
          style={{ padding: '8px 14px' }}>Send</button>
      </div>
    </div>
  );
}

// ---------- Email blast tab ----------

// ---------- Marketing list tab ----------
// Everyone who opted in to Ivy's tips, product news and offers and has
// not withdrawn (api/admin/marketing-list.js). Withdrawing anywhere
// (settings switch, unsubscribe link) removes them from this list.
function MarketingTab() {
  const [q, setQ] = useState('');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const [data, setData] = useState(null);
  const [err, setErr] = useState(null);

  useEffect(() => {
    let live = true;
    setErr(null);
    const qs = new URLSearchParams();
    if (query) qs.set('q', query);
    if (page > 1) qs.set('page', String(page));
    api.get(`/admin/marketing-list?${qs.toString()}`)
      .then((r) => { if (live) setData(r); })
      .catch((e) => { if (live) setErr(e.message || 'Could not load the list'); });
    return () => { live = false; };
  }, [query, page]);

  const search = (e) => { e?.preventDefault?.(); setPage(1); setQuery(q.trim()); };
  const exportCsv = () => {
    const qs = new URLSearchParams({ format: 'csv' });
    if (query) qs.set('q', query);
    window.location.href = apiUrl(`/admin/marketing-list?${qs.toString()}`);
  };
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  const date = (iso) => (iso ? new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : '');

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }} data-testid="marketing-list">
      <div className="card" style={{ padding: 18, display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' }}>
          <div style={{ fontSize: 16, fontWeight: 600 }}>Marketing list</div>
          <div style={{ fontSize: 13, color: 'var(--muted)' }} data-testid="marketing-count">
            {data ? `${data.total.toLocaleString()} ${data.total === 1 ? 'person' : 'people'} opted in` : 'Loading…'}
          </div>
        </div>
        <div style={{ fontSize: 12.5, color: 'var(--fg-2)', lineHeight: 1.55 }}>
          People who chose to get tips, product news and offers from Ivy, at sign-up or in their settings.
          Anyone who turns it off or unsubscribes drops off this list right away.
        </div>
        <form onSubmit={search} style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search name, email or business"
            style={{ ...fieldSty, flex: '1 1 220px' }} aria-label="Search the marketing list"/>
          <button type="submit" className="btn btn-outline">Search</button>
          <button type="button" className="btn btn-outline" onClick={exportCsv} disabled={!data || data.total === 0}>
            <Icons.Doc size={13}/> Export CSV
          </button>
        </form>
      </div>

      {err && <ErrCard msg={err}/>}
      {data && data.people.length === 0 && (
        <div className="card" style={{ padding: 28 }}>
          <EmptyNote icon="Mail" title={query ? 'No one matches that search' : 'No one has opted in yet'}
            hint={query ? 'Try a different name or email.' : 'People who tick the marketing box at sign-up show up here.'}/>
        </div>
      )}
      {data && data.people.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {data.people.map((p) => (
            <div key={p.id} className="card" style={{ padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 4 }}>
              <div style={{ display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' }}>
                <div style={{ fontSize: 14, fontWeight: 600, overflowWrap: 'anywhere' }}>{p.name || p.email}</div>
                <div style={{ fontSize: 12.5, color: 'var(--muted)', overflowWrap: 'anywhere' }}>{p.email}</div>
              </div>
              <div style={{ display: 'flex', gap: '4px 14px', flexWrap: 'wrap', fontSize: 12.5, color: 'var(--fg-2)' }}>
                <span>{p.accountTypes.length ? p.accountTypes.map((t) => t[0].toUpperCase() + t.slice(1)).join(' + ') : 'No role yet'}</span>
                <span>Opted in {date(p.optedInAt)}{p.sourceLabel ? ` · ${p.sourceLabel}` : ''}</span>
                {p.businessName && <span>{p.businessName}{p.state ? `, ${p.state}` : ''}</span>}
                {!p.businessName && p.state && <span>{p.state}</span>}
                {p.planStatus && <span>{p.planStatus}</span>}
              </div>
            </div>
          ))}
          {pages > 1 && (
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <button onClick={() => setPage((x) => Math.max(1, x - 1))} disabled={page <= 1} className="btn btn-outline">Prev</button>
              <span style={{ fontSize: 12.5, color: 'var(--muted)' }}>Page {page} of {pages}</span>
              <button onClick={() => setPage((x) => Math.min(pages, x + 1))} disabled={page >= pages} className="btn btn-outline">Next</button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

const BLAST_SEGMENTS = [
  { id: 'marketing-opted-in', label: 'Marketing list (everyone opted in)' },
  { id: 'business-active', label: 'Business - Active' },
  { id: 'business-trial',  label: 'Business - Trial' },
  { id: 'sponsored',       label: 'Sponsored' },
  { id: 'beta',            label: 'Beta' },
  { id: 'affiliate',       label: 'Affiliates' },
  { id: 'client-only',     label: 'Client-only' },
  { id: 'all',             label: 'Everyone' },
];

const BLAST_PURPOSES = [
  { id: 'marketing', label: 'Marketing (opted-in people only)' },
  { id: 'service',   label: 'Service notice (whole segment)' },
];

// The "we updated our Terms of Service and Privacy Policy" email for
// existing users. Separate from the blast below on purpose: it goes to
// everyone who has not yet accepted the current versions, whatever their
// marketing choices, and never to the same person twice.
function LegalNoticeCard() {
  const [info, setInfo] = useState(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState(null);
  const [err, setErr] = useState(null);
  const [preview, setPreview] = useState(false);
  const load = () => api.get('/admin/legal-notice').then(setInfo).catch((e) => setErr(e.message));
  useEffect(() => { load(); }, []);
  const send = async () => {
    if (!info?.waiting) return;
    if (!(await confirmAction({
      title: `Email ${info.waiting} ${info.waiting === 1 ? 'person' : 'people'} about the updated Terms of Service and Privacy Policy?`,
      body: 'Once it is sent it cannot be called back. Nobody is sent it twice.',
      confirmLabel: 'Send the notice',
    }))) return;
    setBusy(true); setErr(null); setNote(null);
    try {
      const r = await api.post('/admin/legal-notice', { confirm: true });
      setNote(`Sent ${r.sent}${r.failed ? `, ${r.failed} could not be delivered` : ''}. ${r.remaining ? `${r.remaining} still to go: press Send again.` : 'Everyone has been sent it.'}`);
      await load();
    } catch (e) { setErr(e.message); }
    finally { setBusy(false); }
  };
  return (
    <div className="card" data-legal-notice style={{ padding: 22, display: 'flex', flexDirection: 'column', gap: 12, marginBottom: 16 }}>
      <div className="metric-label">Terms of Service and Privacy Policy update</div>
      <div style={{ fontSize: 13, color: 'var(--fg-2)', lineHeight: 1.55 }}>
        Emails everyone who has not yet accepted the current Terms of Service and Privacy Policy, to tell them
        the documents were updated and take effect on {info?.effective || 'the effective date'}. It goes out whatever
        their marketing choices, to verified addresses only, and never to the same person twice. It does not say
        what changed.
      </div>
      {info && (
        <div style={{ fontSize: 13, color: 'var(--fg)' }} data-legal-notice-counts>
          <strong>{info.waiting}</strong> still to be emailed · <strong>{info.alreadySent}</strong> already sent
        </div>
      )}
      {note && <div style={{ fontSize: 12.5, color: 'var(--ok)' }}>{note}</div>}
      {err && <ErrCard msg={err}/>}
      {preview && info?.previewLines && (
        <div data-legal-notice-preview style={{ padding: '14px 16px', border: '1px solid var(--border)', borderRadius: 10, background: 'var(--surface-2)', fontSize: 13, lineHeight: 1.6, color: 'var(--fg)' }}>
          <div style={{ fontWeight: 650, marginBottom: 8 }}>Subject: {info.subject}</div>
          {info.previewLines.map((l, i) => <p key={i} style={{ margin: '0 0 8px' }}>{l}</p>)}
          <div style={{ color: 'var(--muted)', fontSize: 12 }}>Their own first name replaces "Alex". Ends with a "Read the Terms of Service" button.</div>
        </div>
      )}
      <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
        <button className="btn btn-outline" onClick={() => setPreview((v) => !v)} disabled={!info}>
          {preview ? 'Hide the email' : 'See the email'}
        </button>
        <button className="btn btn-primary" onClick={send} disabled={busy || !info?.waiting} data-legal-notice-send>
          {busy ? 'Sending…' : (info?.waiting ? `Send the notice to ${info.waiting}` : 'Nobody left to email')}
        </button>
      </div>
    </div>
  );
}

function BlastTab() {
  const [segment, setSegment] = useState('business-active');
  const [purpose, setPurpose] = useState('marketing');
  const [subject, setSubject] = useState('');
  const [heading, setHeading] = useState('');
  const [html, setHtml] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const [err, setErr] = useState(null);

  const dryRun = async () => {
    setBusy(true); setErr(null); setResult(null);
    try {
      const r = await api.post('/admin/email-blast', { segment, purpose, subject, html, heading, dryRun: true });
      setResult(`Dry run: would send to ${r.recipients} recipient${r.recipients === 1 ? '' : 's'}.`);
    } catch (e) { setErr(e.message); }
    finally { setBusy(false); }
  };
  const send = async () => {
    if (!(await confirmAction({ title: `Send to every "${BLAST_SEGMENTS.find((s) => s.id === segment)?.label}" recipient?`, body: 'Once it is sent it cannot be called back.', confirmLabel: 'Send' }))) return;
    setBusy(true); setErr(null); setResult(null);
    try {
      const r = await api.post('/admin/email-blast', { segment, purpose, subject, html, heading });
      setResult(`Sent ${r.sent} of ${r.recipients} (${r.failed} failed).`);
    } catch (e) { setErr(e.message); }
    finally { setBusy(false); }
  };

  return (
    <div className="card" style={{ padding: 22, display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div style={{ fontSize: 13, color: 'var(--fg-2)', lineHeight: 1.55 }}>
        Sends a one-off email to a filtered segment of your users. Only
        verified addresses receive it (unverified ones bounce and hurt
        deliverability). The body supports HTML - keep it simple, the
        branded shell wraps it for you.
      </div>

      <Field label="Segment">
        <select value={segment} onChange={(e) => setSegment(e.target.value)} style={fieldSty}>
          {BLAST_SEGMENTS.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
        </select>
      </Field>
      <Field label="What kind of email is this?"
        hint={purpose === 'marketing'
          ? 'Tips, news, offers, anything promotional. Goes only to people who opted in to marketing emails, whatever the segment.'
          : 'Only for news about the service people already use: changes, outages, policy updates. Never for offers or promotions.'}>
        <select value={purpose} onChange={(e) => setPurpose(e.target.value)} style={fieldSty} data-testid="blast-purpose">
          {BLAST_PURPOSES.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
        </select>
      </Field>
      <Field label="Subject" hint="What lands in their inbox preview.">
        <input value={subject} onChange={(e) => setSubject(e.target.value)} style={fieldSty}/>
      </Field>
      <Field label="Heading (shown big at the top of the email)">
        <input value={heading} onChange={(e) => setHeading(e.target.value)} style={fieldSty}
          placeholder="Defaults to the subject if left blank."/>
      </Field>
      <Field label="Body (HTML)" hint="Use <p>, <ul>, <strong>. The shell adds branding + footer.">
        <textarea value={html} onChange={(e) => setHtml(e.target.value)} rows={10}
          style={{ ...fieldSty, fontFamily: 'monospace', fontSize: 12.5 }}/>
      </Field>

      {result && <div style={{ fontSize: 12.5, color: 'var(--ok)' }}>{result}</div>}
      {err && <ErrCard msg={err}/>}

      <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
        <button disabled={busy || !segment} onClick={dryRun} className="btn btn-outline">
          {busy ? 'Counting…' : 'Dry run · count recipients'}
        </button>
        <button disabled={busy || !subject || !html} onClick={send} className="btn btn-primary">
          {busy ? 'Sending…' : 'Send blast'}
        </button>
      </div>
    </div>
  );
}

// ---------- Audit log tab ----------

function AuditTab() {
  const [data, setData]   = useState(null);
  const [page, setPage]   = useState(1);
  const [actor, setActor] = useState('');
  const [target, setTarget] = useState('');
  const [action, setAction] = useState('');
  const [err, setErr]     = useState(null);

  const reload = () => {
    setData(null); setErr(null);
    const qs = new URLSearchParams();
    if (actor)  qs.set('actor', actor);
    if (target) qs.set('target', target);
    if (action) qs.set('action', action);
    if (page > 1) qs.set('page', String(page));
    api.get(`/admin/audit?${qs.toString()}`)
      .then(setData).catch((e) => setErr(e.message));
  };
  useEffect(reload, [page]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <input value={actor} onChange={(e) => setActor(e.target.value)} placeholder="Actor email…"
          style={{ ...fieldSty, flex: '1 1 200px' }}/>
        <input value={target} onChange={(e) => setTarget(e.target.value)} placeholder="Target email…"
          style={{ ...fieldSty, flex: '1 1 200px' }}/>
        <input value={action} onChange={(e) => setAction(e.target.value)} placeholder="Action (e.g. user.set_type)"
          style={{ ...fieldSty, flex: '1 1 200px' }}/>
        <button onClick={() => { setPage(1); reload(); }} className="btn btn-outline">Search</button>
      </div>

      {err && <ErrCard msg={err}/>}
      {!data && !err && <div style={{ fontSize: 13, color: 'var(--muted)' }}>Loading…</div>}
      {data && (
        <>
          <div style={{ fontSize: 12, color: 'var(--muted)' }}>
            {data.total.toLocaleString()} total events · page {data.page}
          </div>
          <div className="card" style={{ padding: 0, overflow: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
              <thead style={{ background: 'var(--surface-2)' }}>
                <tr style={{ textAlign: 'left' }}>
                  <Th>When</Th><Th>Actor</Th><Th>Action</Th><Th>Target</Th><Th>Detail</Th>
                </tr>
              </thead>
              <tbody>
                {data.events.map((e) => (
                  <tr key={e.id} style={{ borderTop: '1px solid var(--border)' }}>
                    <Td>{new Date(e.createdAt).toLocaleString()}</Td>
                    <Td>{e.actorEmail || <span style={{ color: 'var(--muted)' }}>system</span>}</Td>
                    <Td><code>{e.action}</code></Td>
                    <Td>{e.targetEmail || <span style={{ color: 'var(--muted)' }}>-</span>}</Td>
                    <Td><code style={{ fontSize: 11 }}>{JSON.stringify(e.meta)}</code></Td>
                  </tr>
                ))}
                {data.events.length === 0 && (
                  <tr><td colSpan={5} style={{ padding: 28 }}>
                    <EmptyNote icon="Clock" title="No matching events" hint="Try clearing filters."/>
                  </td></tr>
                )}
              </tbody>
            </table>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button onClick={() => setPage((p) => Math.max(1, p - 1))} disabled={page <= 1}
              className="btn btn-outline">Prev</button>
            <button onClick={() => setPage((p) => p + 1)}
              disabled={(data.events.length || 0) < data.pageSize}
              className="btn btn-outline">Next</button>
          </div>
        </>
      )}
    </div>
  );
}

// ---------- Export tab ----------

function ExportTab() {
  const get = (kind) => {
    // Direct download - let the browser handle the CSV save dialog.
    window.location.href = apiUrl(`/admin/export?kind=${encodeURIComponent(kind)}`);
  };
  return (
    <div className="card" style={{ padding: 22, display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div style={{ fontSize: 13, color: 'var(--fg-2)', lineHeight: 1.55 }}>
        One-click CSV exports for offline analysis or sending to your accountant.
        Includes everything you'd see in the Users / Affiliates tabs.
      </div>
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
        <button className="btn btn-outline" onClick={() => get('users')}>
          <Icons.Users size={13}/> Download users CSV
        </button>
        <button className="btn btn-outline" onClick={() => get('affiliates')}>
          <Icons.Gift size={13}/> Download affiliates CSV
        </button>
      </div>
    </div>
  );
}

// ---------- Tiny shared bits ----------

function Modal({ title, onClose, children, wide = false }) {
  return (
    <div role="dialog" aria-modal="true" aria-label={typeof title === 'string' ? title : undefined} onClick={onClose} style={{
      position: 'fixed', inset: 0, zIndex: 200,
      background: 'rgba(0,0,0,0.55)',
      display: 'flex', alignItems: 'center', justifyContent: 'center', padding: wide ? 12 : 20,
    }}>
      {/* Scrolls inside the card so a long sheet (the user profile) never
          runs off the screen on a phone. */}
      <div onClick={(e) => e.stopPropagation()} className="card"
        style={{ width: '100%', maxWidth: wide ? 680 : 520, maxHeight: '100%', overflowY: 'auto', padding: wide ? 18 : 22 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 14 }}>
          <h3 style={{ margin: 0, fontSize: 16, fontWeight: 600, flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>{title}</h3>
          <button onClick={onClose} className="btn btn-ghost" style={{ padding: 6 }} aria-label="Close">
            <Icons.X size={14}/>
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

function ErrCard({ msg }) {
  return (
    <div style={{
      padding: '8px 12px', borderRadius: 8, fontSize: 12.5,
      background: 'rgba(155,44,44,0.08)', border: '1px solid rgba(155,44,44,0.25)',
      color: 'var(--danger)',
    }}>{msg}</div>
  );
}

function Field({ label, hint, children }) {
  return (
    <div>
      <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--fg)', marginBottom: 4 }}>{label}</div>
      {labelled(children, label)}
      {hint && <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 4 }}>{hint}</div>}
    </div>
  );
}
const fieldSty = {
  width: '100%', padding: '8px 12px', borderRadius: 8,
  background: 'var(--surface)', border: '1px solid var(--border-strong)',
  color: 'var(--fg)', fontSize: 13, outline: 'none',
};

function Th({ children }) {
  return <th style={{ padding: '10px 12px', fontSize: 11.5, fontWeight: 600, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '0.06em' }}>{children}</th>;
}
function Td({ children }) {
  return <td style={{ padding: '10px 12px', verticalAlign: 'top' }}>{children}</td>;
}
// Table date: short local date + relative label underneath; the full local
// date and time on hover. "Never" when nothing was recorded.
function WhenCell({ iso }) {
  const full = fmtDateTime(iso);
  if (!full) return <span style={{ color: 'var(--muted)' }}>Never</span>;
  const d = new Date(iso);
  return (
    <span title={full} style={{ whiteSpace: 'nowrap' }}>
      {d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' })}
      <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>{relTime(iso)}</div>
    </span>
  );
}
// Column header that sorts the list: first click newest first, second
// click oldest first (or "Never" first for sign-ins).
function SortTh({ label, keys, sort, onSort }) {
  const [desc, asc] = keys;
  const on = sort === desc || sort === asc;
  const isAsc = sort === asc && asc !== desc;
  const next = sort === desc && asc !== desc ? asc : desc;
  return (
    <th aria-sort={on ? (isAsc ? 'ascending' : 'descending') : 'none'}
      style={{ padding: '10px 12px', fontSize: 11.5, fontWeight: 600, color: on ? 'var(--fg)' : 'var(--muted)', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
      <button type="button" onClick={() => onSort(next)}
        style={{ all: 'unset', position: 'relative', cursor: 'pointer', whiteSpace: 'nowrap', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
        {label}<span aria-hidden="true" style={{ opacity: on ? 1 : 0.35 }}>{on ? (isAsc ? '▲' : '▼') : '▾'}</span>
      </button>
    </th>
  );
}
// Revenue a business has collected through Ivy (workspace_revenue view).
// Operator-only. Covered by the Privacy Policy "Business totals" section.

function RevenueCell({ revenue }) {
  if (!revenue) return <span style={{ color: 'var(--muted)' }}>-</span>;
  if (!revenue.total) return <span style={{ color: 'var(--muted)' }}>$0</span>;
  return (
    <span style={{ fontVariantNumeric: 'tabular-nums', fontWeight: 600 }} title="Collected through Ivy, net of refunds. Membership and subscription renewals are not included yet.">
      {fmtMoney(revenue.total)}{revenue.mixedCurrencies ? ' *' : ''}
    </span>
  );
}

function RevenueBreakdown({ revenue }) {
  const parts = [
    ['Invoices', revenue.invoices], ['Online store', revenue.storeOrders], ['Programs', revenue.programs],
    ['Session packages', revenue.packages], ['Gift cards', revenue.giftCards], ['Deposits, tips and fees', revenue.bookingPayments],
  ].filter(([, v]) => v > 0);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <div style={{ fontSize: 15, fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>{fmtMoney(revenue.total)}</div>
      {parts.map(([label, v]) => (
        <div key={label} style={{ display: 'flex', justifyContent: 'space-between', gap: 16, fontSize: 12.5, color: 'var(--fg-2)' }}>
          <span>{label}</span><span style={{ fontVariantNumeric: 'tabular-nums' }}>{fmtMoney(v)}</span>
        </div>
      ))}
      <div style={{ fontSize: 11.5, color: 'var(--muted)', lineHeight: 1.45 }}>
        Net of refunds. Invoices paid with a gift card count once. Membership and subscription renewals are not included yet.
        {revenue.mixedCurrencies ? ' This business invoices in more than one currency; amounts are added as recorded.' : ''}
      </div>
    </div>
  );
}

function Row({ k, v }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, padding: '4px 0' }}>
      <span style={{ color: 'var(--muted)', fontSize: 12 }}>{k}</span>
      <span style={{ fontSize: 13, textAlign: 'right' }}>{v}</span>
    </div>
  );
}
// Inactive owner (ended trial, cancelled, suspended, lapsed period): the
// public booking page, website and client portal are archived for them.
function DeletionPill({ at, purged }) {
  const label = purged ? 'Data deleted' : `Deletes ${new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`;
  return (
    <span title={purged ? 'Workspace data was permanently deleted 7 days after the subscription ended' : 'Workspace data is permanently deleted on this date unless they resubscribe'} style={{
      marginLeft: 6, fontSize: 10, fontWeight: 700, letterSpacing: '0.06em', textTransform: 'uppercase',
      padding: '2px 8px', borderRadius: 99, background: 'var(--danger-soft, rgba(220,60,60,.12))', color: 'var(--danger, #c0392b)',
    }}>{label}</span>
  );
}

// "1.2 GB of 50 GB (340 files)". Nothing measured yet reads as such: the
// figure is taken from the file store at a business's next upload.
function fmtStorage(bytes) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}
function StorageLine({ storage }) {
  const limit = `${storage.allowanceGb} GB${storage.custom ? ' (set for this business)' : ''}`;
  if (storage.usedBytes == null) return <>Not measured yet · allowance {limit}</>;
  const full = storage.usedBytes >= storage.allowanceGb * 1024 ** 3;
  return (
    <span style={full ? { color: 'var(--danger)' } : undefined}>
      {fmtStorage(storage.usedBytes)} of {limit} · {storage.files} file{storage.files === 1 ? '' : 's'}{full ? ' · full, uploads are refused' : ''}
    </span>
  );
}

function TesterPill({ flagged }) {
  return (
    <span title={flagged ? 'Marked as a test account: excluded from analytics' : 'Excluded from analytics automatically (beta, sponsored, super admin or comped)'} style={{
      marginLeft: 6, fontSize: 10, fontWeight: 700, letterSpacing: '0.06em', textTransform: 'uppercase',
      padding: '2px 8px', borderRadius: 99, background: 'var(--surface-2)', color: 'var(--muted)', border: '1px solid var(--border)',
    }}>{flagged ? 'Test' : 'Excluded'}</span>
  );
}

function ArchivedPill() {
  return (
    <span title="Subscription inactive: booking page, website and client portal are archived until they resubscribe." style={{
      marginLeft: 6, fontSize: 10, fontWeight: 700,
      letterSpacing: '0.06em', textTransform: 'uppercase',
      padding: '2px 8px', borderRadius: 99,
      background: 'var(--surface-2)', color: 'var(--muted)', border: '1px solid var(--border)',
    }}>Archived</span>
  );
}

function Pill({ text }) {
  const tone = (() => {
    if (text === 'Sponsored') return 'var(--accent)';
    if (text === 'Affiliate') return 'var(--accent)';
    if (text === 'Business-Active') return 'var(--ok)';
    if (text === 'Business-Trial') return 'var(--warn)';
    if (text === 'Client-only') return 'var(--muted)';
    if (text === 'Helper') return 'var(--accent)';
    return 'var(--muted)';
  })();
  return (
    <span style={{
      fontSize: 10.5, fontWeight: 600, letterSpacing: '0.06em', textTransform: 'uppercase',
      padding: '2px 8px', borderRadius: 99,
      background: `color-mix(in srgb, ${tone} 14%, transparent)`,
      color: tone,
    }}>{text}</span>
  );
}

function fmtN(n) { return Number(n || 0).toLocaleString(); }
function fmtMoney(n) {
  return '$' + Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// ─── Settings tab ────────────────────────────────────────────────────
// Holds operator-level toggles. Currently only the temporary "early
// access" password gate that blocks new signups + logins. Flip the
// toggle off to remove the gate instantly; setting the password to
// empty also clears it.
function SettingsTab() {
  const [state, setState] = useState(null);
  const [busy, setBusy]   = useState(false);
  const [pwField, setPwField] = useState('');
  const [showPw, setShowPw]   = useState(false);
  const [msg, setMsg] = useState(null);
  const [err, setErr] = useState(null);

  const load = async () => {
    try {
      const r = await api.get('/admin/early-access');
      setState(r);
    } catch (e) {
      setErr(e.message || 'Failed to load gate settings');
    }
  };
  useEffect(() => { load(); }, []);

  const save = async (patch) => {
    setBusy(true); setErr(null); setMsg(null);
    try {
      const r = await api.patch('/admin/early-access', patch);
      setState(r);
      setMsg('Saved');
      setTimeout(() => setMsg(null), 2500);
      if ('password' in patch) setPwField('');
    } catch (e) {
      setErr(e.message || 'Save failed');
    } finally {
      setBusy(false);
    }
  };

  if (!state) {
    return <div style={{ fontSize: 13, color: 'var(--muted)' }}>Loading settings…</div>;
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      <div className="card" style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 16 }}>
        <div>
          <h3 style={{ margin: 0, fontSize: 17, fontWeight: 600 }}>Early access password gate</h3>
          <p style={{ margin: '6px 0 0', fontSize: 13, color: 'var(--muted)', lineHeight: 1.5, maxWidth: 600 }}>
            When this is on, new visitors must enter the access password before
            they can sign up or sign in. Already-signed-in sessions and the
            public booking pages aren't affected. Turn it off to disable.
          </p>
        </div>

        {/* Toggle row */}
        <div style={{
          display: 'flex', alignItems: 'center', gap: 14,
          padding: '12px 14px', borderRadius: 10,
          background: 'var(--surface-2)', border: '1px solid var(--border)',
        }}>
          <div style={{ flex: 1 }}>
            <div style={{ fontSize: 14, fontWeight: 500 }}>
              {state.enabled ? 'Gate is ON' : 'Gate is OFF'}
            </div>
            <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
              {state.enabled
                ? 'Signup and login require the access password.'
                : 'Signup and login are open to anyone.'}
            </div>
          </div>
          <button
            type="button"
            onClick={() => save({ enabled: !state.enabled })}
            disabled={busy || (!state.hasPassword && !state.enabled)}
            className={`btn ${state.enabled ? 'btn-outline' : 'btn-primary'}`}
            title={(!state.hasPassword && !state.enabled) ? 'Set a password before enabling' : ''}
          >
            {state.enabled ? 'Turn off' : 'Turn on'}
          </button>
        </div>

        {/* Password set / change */}
        <div>
          <div style={{ fontSize: 12.5, color: 'var(--fg-2)', fontWeight: 500, marginBottom: 6 }}>
            {state.hasPassword ? 'Change password' : 'Set password'}
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <div style={{ flex: 1, position: 'relative' }}>
              <input
                type={showPw ? 'text' : 'password'}
                value={pwField}
                onChange={(e) => setPwField(e.target.value)}
                placeholder={state.hasPassword ? 'New password' : 'Pick a password (6+ chars)'}
                className="input"
                style={{ width: '100%', padding: '9px 70px 9px 12px', fontSize: 13.5 }}
              />
              <button type="button"
                onClick={() => setShowPw(!showPw)}
                style={{
                  position: 'absolute', right: 8, top: '50%', transform: 'translateY(-50%)',
                  fontSize: 11, color: 'var(--muted)', padding: '4px 8px',
                }}>
                {showPw ? 'Hide' : 'Show'}
              </button>
            </div>
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy || pwField.length < 6}
              onClick={() => save({ password: pwField })}
            >
              Save
            </button>
          </div>
          {state.hasPassword && (
            <button
              type="button"
              onClick={() => save({ password: '' })}
              disabled={busy}
              style={{
                marginTop: 8, fontSize: 11.5, color: 'var(--danger)',
                padding: '4px 0', background: 'transparent',
              }}
            >
              Clear password (also turns gate off)
            </button>
          )}
          {state.updatedAt && (
            <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 8 }}>
              Last changed {new Date(state.updatedAt).toLocaleString()}
            </div>
          )}
        </div>

        {msg && <div style={{ fontSize: 12, color: 'var(--ok)' }}>✓ {msg}</div>}
        {err && <ErrCard msg={err}/>}
      </div>

      <LaunchControlCard/>
      <PushTestCard/>
      <EmailPreviewCard/>
    </div>
  );
}

// "Send me a preview of THIS template" — picks a transactional template,
// renders it with sample merge data via the same render* function the
// production notify path uses, and emails it to the operator. Lets her
// iterate on copy + see how it lands in her inbox without spinning up
// throwaway users or waiting for the real send to fire.
function EmailPreviewCard() {
  const { user } = useAuth();
  // Template catalogue — kept in sync by hand with the server-side
  // catalogue in api/admin/email-preview.js. If the server adds a new
  // template, surfacing it here is a one-line addition.
  const TEMPLATES = [
    // Account
    { group: 'Account',  id: 'verify_email',             label: 'Verify your email' },
    { group: 'Account',  id: 'password_reset',           label: 'Password reset' },
    { group: 'Account',  id: 'account_deletion_request', label: 'Account deletion request' },
    { group: 'Account',  id: 'account_restored',         label: 'Account restored (welcome back)' },
    { group: 'Account',  id: 'data_export_ready',        label: 'Data export ready (attachment)' },
    { group: 'Account',  id: 'data_export_too_big',      label: 'Data export ready (too big, link)' },
    // Welcome
    { group: 'Welcome',  id: 'welcome_owner',            label: 'Welcome: business owner' },
    { group: 'Welcome',  id: 'welcome_client',           label: 'Welcome: client' },
    // Finish sign-up reminders
    { group: 'Finish sign-up', id: 'signup_reminder_1', label: 'Finish sign-up 1 of 3 (about 3 hours)' },
    { group: 'Finish sign-up', id: 'signup_reminder_2', label: 'Finish sign-up 2 of 3 (about 24 hours)' },
    { group: 'Finish sign-up', id: 'signup_reminder_3', label: 'Finish sign-up 3 of 3 (about 3 days)' },
    // Reports
    { group: 'Reports',  id: 'weekly_recap',             label: 'Weekly business recap (Monday digest)' },
    // Accountability partner
    { group: 'Accountability partner', id: 'partner_digest',  label: 'Daily digest' },
    { group: 'Accountability partner', id: 'partner_away_3d', label: 'Away 3 days check-in' },
    { group: 'Accountability partner', id: 'partner_away_7d', label: 'Away 7 days check-in (last one)' },
    // Admin invites
    { group: 'Admin invites', id: 'admin_invite_sponsored',       label: 'Admin invite: Sponsored' },
    { group: 'Admin invites', id: 'admin_invite_beta',            label: 'Admin invite: Beta' },
    { group: 'Admin invites', id: 'admin_invite_business_trial',  label: 'Admin invite: Business Trial' },
    { group: 'Admin invites', id: 'admin_invite_business_active', label: 'Admin invite: Business Active' },
    { group: 'Admin invites', id: 'admin_invite_affiliate',       label: 'Admin invite: Affiliate' },
    { group: 'Admin invites', id: 'admin_deliverability_test',    label: 'Deliverability test (DKIM/SPF/DMARC)' },
    // Trial + Billing + Win-back
    { group: 'Trial',     id: 'trial_reminder_7d',         label: 'Trial reminder: 7 days left' },
    { group: 'Trial',     id: 'trial_reminder_1d',         label: 'Trial reminder: 1 day left' },
    { group: 'Trial',     id: 'trial_reminder_expired',    label: 'Trial expired (auto-downgrade)' },
    { group: 'Billing',   id: 'subscription_started',      label: 'Subscription confirmed (first paid)' },
    { group: 'Billing',   id: 'subscription_renewal',      label: 'Upcoming renewal' },
    { group: 'Billing',   id: 'subscription_cancelled',    label: 'Subscription cancelled' },
    { group: 'Billing',   id: 'payment_failed',            label: 'Payment failed / dunning' },
    { group: 'Win-back',  id: 'winback_offer',             label: 'Win-back: 30% off offer' },
    // Security
    { group: 'Security',  id: 'security_new_signin',       label: 'Security alert: new sign-in' },
    { group: 'Security',  id: 'security_password_changed', label: 'Security alert: password changed' },
    { group: 'Security',  id: 'security_two_factor_on',    label: 'Security alert: 2FA turned on' },
    { group: 'Security',  id: 'security_two_factor_off',   label: 'Security alert: 2FA turned off' },
    // End-customer (white-labeled with workspace branding)
    { group: 'End-customer', id: 'booking_confirmation_client', label: 'Booking confirmation (to client)' },
    { group: 'End-customer', id: 'booking_request_received',    label: 'We got your request (booking request, to client)' },
    { group: 'End-customer', id: 'booking_reminder',            label: 'Booking reminder (to client)' },
    { group: 'End-customer', id: 'booking_cancellation_client', label: 'Booking cancelled (to client)' },
    { group: 'End-customer', id: 'invoice_sent',                label: 'Invoice sent' },
    { group: 'End-customer', id: 'invoice_paid_receipt',        label: 'Invoice paid: receipt' },
    { group: 'End-customer', id: 'invoice_due_soon',            label: 'Invoice due soon (3-day heads-up)' },
    { group: 'End-customer', id: 'invoice_overdue',             label: 'Invoice overdue reminder' },
    { group: 'End-customer', id: 'lead_instant_reply',          label: 'Lead instant auto-reply' },
    { group: 'End-customer', id: 'review_request',              label: 'Review request (post-service)' },
    { group: 'End-customer', id: 'rebook_link',                 label: 'Rebook link (owner button, Ivy, after a visit)' },
    { group: 'End-customer', id: 'automation_birthday',         label: 'Birthday message (default words)' },
    { group: 'End-customer', id: 'automation_quiet',            label: "We'd love to see you again (default words)" },
  ];
  const [template, setTemplate] = useState(TEMPLATES[0].id);
  const [to, setTo] = useState(user?.email || '');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  const [err, setErr] = useState(null);

  const send = async () => {
    if (busy) return;
    setBusy(true); setErr(null); setMsg(null);
    try {
      const r = await api.post('/admin/email-preview', { template, to: to.trim() || undefined });
      setMsg(`Sent to ${r.to} — check your inbox (and the spam folder, just in case).`);
    } catch (e) {
      setErr(e.message || 'Could not send preview');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card" style={{ padding: 22 }}>
      <div className="metric-label" style={{ marginBottom: 8 }}>Email previews</div>
      <h3 style={{ margin: '0 0 6px', fontSize: 16, fontWeight: 600 }}>Send me a preview of THIS template</h3>
      <p style={{ margin: '0 0 14px', fontSize: 13, color: 'var(--fg-2)', lineHeight: 1.55 }}>
        Renders with sample data and emails it to you so you can see how the
        copy lands in a real inbox. The preview is byte-identical to what
        production sends — same renderer, same shell. Subjects are prefixed
        <code style={{ background: 'var(--surface)', padding: '1px 5px', borderRadius: 4, fontSize: 12 }}>[PREVIEW]</code>
        so they don't get confused with real sends.
      </p>

      <div style={{ display: 'grid', gridTemplateColumns: '2fr 1.5fr', gap: 10, marginBottom: 12 }}>
        <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <span style={{ fontSize: 12, color: 'var(--muted)', fontWeight: 600 }}>Template</span>
          <select value={template} onChange={(e) => setTemplate(e.target.value)}
            style={{ padding: '9px 12px', borderRadius: 8, background: 'var(--surface-2)',
              border: '1px solid var(--border)', color: 'var(--fg)', fontSize: 13 }}>
            {['Account', 'Welcome', 'Reports', 'Admin invites', 'Trial', 'Billing', 'Win-back', 'Security', 'End-customer'].map((g) => (
              <optgroup key={g} label={g}>
                {TEMPLATES.filter((t) => t.group === g).map((t) => (
                  <option key={t.id} value={t.id}>{t.label}</option>
                ))}
              </optgroup>
            ))}
          </select>
        </label>
        <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <span style={{ fontSize: 12, color: 'var(--muted)', fontWeight: 600 }}>Send to</span>
          <input type="email" value={to} onChange={(e) => setTo(e.target.value)}
            placeholder={user?.email || 'you@example.com'}
            style={{ padding: '9px 12px', borderRadius: 8, background: 'var(--surface-2)',
              border: '1px solid var(--border)', color: 'var(--fg)', fontSize: 13 }}/>
        </label>
      </div>

      {msg && (
        <div style={{ padding: '8px 12px', borderRadius: 8, marginBottom: 10,
          background: 'rgba(80,140,60,0.10)', border: '1px solid rgba(80,140,60,0.30)',
          color: 'var(--fg)', fontSize: 12.5 }}>{msg}</div>
      )}
      {err && (
        <div style={{ padding: '8px 12px', borderRadius: 8, marginBottom: 10,
          background: 'rgba(155,44,44,0.08)', border: '1px solid rgba(155,44,44,0.25)',
          color: 'var(--danger)', fontSize: 12.5 }}>{err}</div>
      )}

      <button className="btn btn-primary" onClick={send} disabled={busy || !template}>
        <Icons.Mail size={14}/> {busy ? 'Sending…' : 'Send preview'}
      </button>
    </div>
  );
}

// Controlled-launch switch. 'waitlist' = pre-launch (public sees the
// waitlist landing page, signup blocked except beta-bypass); 'open' =
// launched. The beta-bypass password is the early-access password set
// in the card above. Flipping to 'open' lazily mints the shared coupon.
function LaunchControlCard() {
  const [state, setState] = useState(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  const [err, setErr] = useState(null);

  const load = async () => {
    try { setState(await api.get('/admin/launch')); }
    catch (e) { setErr(e.message || 'Load failed'); }
  };
  useEffect(() => { load(); }, []);

  const flip = async (launchMode) => {
    setBusy(true); setErr(null); setMsg(null);
    try {
      const r = await api.patch('/admin/launch', { launchMode });
      setState(r);
      setMsg(launchMode === 'waitlist' ? 'Pre-launch waitlist is live' : "You're launched 🎉");
      setTimeout(() => setMsg(null), 3000);
    } catch (e) {
      setErr(e.message || 'Save failed');
    } finally {
      setBusy(false);
    }
  };

  if (!state) return <div className="card" style={{ padding: 20, fontSize: 13, color: 'var(--muted)' }}>Loading launch settings…</div>;

  const isWaitlist = state.launchMode === 'waitlist';
  return (
    <div className="card" style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div>
        <h3 style={{ margin: 0, fontSize: 17, fontWeight: 600 }}>App launch</h3>
        <p style={{ margin: '6px 0 0', fontSize: 13, color: 'var(--muted)', lineHeight: 1.5, maxWidth: 600 }}>
          In <b>waitlist</b> mode, the public site shows the waitlist landing page and
          signups are blocked — except beta testers who enter the early-access password above.
          Flip to <b>launched</b> to open signups; anyone who signs up with a waitlisted email
          automatically gets 20% off for 12 months.
        </p>
      </div>

      <div style={{
        display: 'flex', alignItems: 'center', gap: 14, padding: '12px 14px', borderRadius: 10,
        background: 'var(--surface-2)', border: '1px solid var(--border)',
      }}>
        <div style={{ flex: 1 }}>
          <div style={{ fontSize: 14, fontWeight: 500 }}>
            {isWaitlist ? 'Pre-launch (waitlist mode)' : 'Launched (open signups)'}
          </div>
          <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
            {state.waitlistCount} on the waitlist · discount coupon {state.couponReady ? 'ready' : 'not yet created'}
          </div>
        </div>
        <button
          type="button"
          onClick={() => flip(isWaitlist ? 'open' : 'waitlist')}
          disabled={busy}
          className={`btn ${isWaitlist ? 'btn-primary' : 'btn-outline'}`}
        >
          {isWaitlist ? 'Launch now' : 'Switch to waitlist'}
        </button>
      </div>

      {/* Live preview of the public waitlist screen. The /waitlist route
          renders WaitlistPage directly (no gate, no bypass-cookie check),
          so this always shows exactly what a logged-out visitor sees —
          even though your own browser is bypassed/logged in. */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <a
          href="/waitlist" target="_blank" rel="noopener noreferrer"
          className="btn btn-outline"
          style={{ fontSize: 13, padding: '8px 14px', textDecoration: 'none' }}
        >
          Preview waitlist ↗
        </a>
        <span style={{ fontSize: 11.5, color: 'var(--muted)' }}>
          Opens the public waitlist screen in a new tab — ignores your login/bypass cookie.
        </span>
      </div>

      {msg && <div style={{ fontSize: 12, color: 'var(--ok)' }}>✓ {msg}</div>}
      {err && <ErrCard msg={err}/>}
    </div>
  );
}

// ---------- Waitlist tab ----------
// Lists waitlist signups (paginated + searchable), exports CSV, and
// sends the launch announcement to everyone not yet notified.
function WaitlistTab() {
  const [data, setData] = useState(null);
  const [page, setPage] = useState(1);
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('');
  const [err, setErr] = useState(null);
  const [announceBusy, setAnnounceBusy] = useState(false);
  const [announceMsg, setAnnounceMsg] = useState(null);
  const [inviteBusy, setInviteBusy] = useState(null);   // row id being invited
  const [inviteLinks, setInviteLinks] = useState({});    // id → link, after inviting

  const invite = async (row) => {
    if (inviteBusy) return;
    setInviteBusy(row.id); setErr(null);
    try {
      const r = await api.post('/admin/waitlist-invite', { id: row.id });
      setInviteLinks((m) => ({ ...m, [row.id]: r.link }));
      setAnnounceMsg(r.emailed ? `Invite emailed to ${row.email}. The link is also below if you want to text it.` : `Email failed, but here is the link to send ${row.email} yourself.`);
      load();
    } catch (e) {
      setErr(e.message || 'Invite failed');
    } finally {
      setInviteBusy(null);
    }
  };
  const copy = async (text) => { try { await navigator.clipboard.writeText(text); setAnnounceMsg('Link copied.'); } catch { /* shown inline anyway */ } };

  const load = async () => {
    setErr(null);
    try {
      const params = new URLSearchParams({ page: String(page) });
      if (q) params.set('q', q);
      if (status) params.set('status', status);
      setData(await api.get(`/admin/waitlist?${params.toString()}`));
    } catch (e) {
      setErr(e.message || 'Load failed');
    }
  };
  useEffect(() => { load(); }, [page, status]);

  const announce = async (dryRun) => {
    setAnnounceBusy(true); setAnnounceMsg(null); setErr(null);
    try {
      const r = await api.post('/admin/waitlist-announce', { dryRun });
      if (dryRun) {
        setAnnounceMsg(`${r.recipients} people would be emailed.`);
      } else {
        setAnnounceMsg(`Sent ${r.sent}/${r.recipients} announcements${r.failed ? ` (${r.failed} failed)` : ''}.`);
        load();
      }
    } catch (e) {
      setErr(e.message || 'Announce failed');
    } finally {
      setAnnounceBusy(false);
    }
  };

  const totalPages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div className="card" style={{ padding: 18, display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <h3 style={{ margin: 0, fontSize: 16, fontWeight: 600, flex: 1 }}>
            Waitlist {data ? `· ${data.total}` : ''}
          </h3>
          <a className="btn btn-outline" href={apiUrl('/admin/waitlist?format=csv')} style={{ fontSize: 13 }}>Export CSV</a>
          <button className="btn btn-outline" disabled={announceBusy} onClick={() => announce(true)} style={{ fontSize: 13 }}>
            Preview announcement
          </button>
          <button className="btn btn-primary" disabled={announceBusy} onClick={() => announce(false)} style={{ fontSize: 13 }}>
            {announceBusy ? 'Sending…' : 'Send launch announcement'}
          </button>
        </div>
        {announceMsg && <div style={{ fontSize: 12.5, color: 'var(--ok)' }}>✓ {announceMsg}</div>}
        <div style={{ fontSize: 12.5, color: 'var(--muted)', lineHeight: 1.5 }}>
          Turn the waitlist on or off in the <b>Launch</b> tab. While it is on, nobody can sign up unless you
          press <b>Invite</b> on their row (they get a personal link that works for 30 days) or they have the beta code.
          {data && (data.sheetConfigured
            ? ' Every new signup is also added to your Google Sheet.'
            : ' Google Sheet mirror is not set up yet: add WAITLIST_SHEET_WEBHOOK_URL in Vercel (see docs/waitlist-sheet.md).')}
        </div>

        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <form onSubmit={(e) => { e.preventDefault(); setPage(1); load(); }} style={{ flex: '1 1 220px', display: 'flex', gap: 6 }}>
            <input className="input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search email or name" style={{ flex: 1, padding: '8px 11px', fontSize: 13 }} />
            <button type="submit" className="btn" style={{ fontSize: 13 }}>Search</button>
          </form>
          <select className="input" value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }} style={{ padding: '8px 11px', fontSize: 13 }}>
            <option value="">All statuses</option>
            <option value="pending">Pending</option>
            <option value="invited">Invited</option>
            <option value="notified">Notified</option>
            <option value="converted">Converted</option>
          </select>
        </div>
      </div>

      {err && <ErrCard msg={err}/>}

      <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
        {!data ? (
          <div style={{ padding: 18, fontSize: 13, color: 'var(--muted)' }}>Loading…</div>
        ) : data.items.length === 0 ? (
          <EmptyNote icon="Mail" title="No waitlist signups yet" />
        ) : (
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
            <thead>
              <tr style={{ textAlign: 'left', color: 'var(--muted)', fontSize: 11.5, textTransform: 'uppercase', letterSpacing: '0.03em' }}>
                <th style={{ padding: '10px 14px' }}>Name</th>
                <th style={{ padding: '10px 14px' }}>Email</th>
                <th style={{ padding: '10px 14px' }}>Phone</th>
                <th style={{ padding: '10px 14px' }}>OK to contact</th>
                <th style={{ padding: '10px 14px' }}>Status</th>
                <th style={{ padding: '10px 14px' }}>Joined</th>
                <th style={{ padding: '10px 14px' }}></th>
              </tr>
            </thead>
            <tbody>
              {data.items.map((r) => (
                <tr key={r.id} style={{ borderTop: '1px solid var(--border)' }}>
                  <td style={{ padding: '10px 14px' }}>{[r.firstName, r.lastName].filter(Boolean).join(' ') || r.name || '—'}</td>
                  <td style={{ padding: '10px 14px' }}>{r.email}</td>
                  <td style={{ padding: '10px 14px', color: 'var(--muted)' }}>{r.phone || '—'}</td>
                  <td style={{ padding: '10px 14px', color: r.consent ? 'var(--ok)' : 'var(--muted)' }}>{r.consent == null ? '—' : r.consent ? 'Yes' : 'No'}</td>
                  <td style={{ padding: '10px 14px' }}>
                    <span style={{
                      fontSize: 11.5, padding: '2px 8px', borderRadius: 999,
                      background: 'var(--surface-2)', color: 'var(--fg-2)',
                    }}>{r.status}</span>
                  </td>
                  <td style={{ padding: '10px 14px', color: 'var(--muted)' }}>{new Date(r.createdAt).toLocaleDateString()}</td>
                  <td style={{ padding: '10px 14px', whiteSpace: 'nowrap' }}>
                    {r.status === 'converted' ? (
                      <span style={{ color: 'var(--muted)' }}>Signed up</span>
                    ) : inviteLinks[r.id] ? (
                      <button className="btn btn-outline" onClick={() => copy(inviteLinks[r.id])} style={{ fontSize: 12 }}>Copy link</button>
                    ) : (
                      <button className="btn btn-primary" disabled={inviteBusy === r.id} onClick={() => invite(r)} style={{ fontSize: 12 }}>
                        {inviteBusy === r.id ? 'Sending…' : r.invitedAt ? 'Invite again' : 'Invite'}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {data && totalPages > 1 && (
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 12, fontSize: 13 }}>
          <button className="btn btn-outline" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>Prev</button>
          <span style={{ color: 'var(--muted)' }}>Page {page} / {totalPages}</span>
          <button className="btn btn-outline" disabled={page >= totalPages} onClick={() => setPage((p) => p + 1)}>Next</button>
        </div>
      )}
    </div>
  );
}

// One-click "what does a notification look like" preview. Hits
// /api/admin/push-test which fires a webpush to the admin's own
// subscriptions (or, with a selected target user, that user's
// subscriptions) - so the operator can sanity-check VAPID config,
// browser permission state, the actual rendering, AND show a customer
// what a real notification looks like in support.
function PushTestCard() {
  const [target, setTarget]   = useState(null);   // null = self
  const [query, setQuery]     = useState('');
  const [matches, setMatches] = useState(null);   // null = idle, [] = no results, [User] = list
  const [searching, setSearching] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);     // last server response (for device list + sent count)
  const [msg, setMsg]   = useState(null);
  const [err, setErr]   = useState(null);

  // Live search, debounced so we don't flood /admin/users on every
  // keystroke. Min 2 chars (the API will happily accept anything,
  // but 1-char queries return ~everyone and are useless visually).
  useEffect(() => {
    if (!query.trim() || query.trim().length < 2) { setMatches(null); return undefined; }
    let live = true;
    const handle = setTimeout(async () => {
      setSearching(true);
      try {
        const r = await api.get(`/admin/users?q=${encodeURIComponent(query.trim())}`);
        if (live) setMatches(Array.isArray(r?.users) ? r.users.slice(0, 8) : []);
      } catch {
        if (live) setMatches([]);
      } finally {
        if (live) setSearching(false);
      }
    }, 220);
    return () => { live = false; clearTimeout(handle); };
  }, [query]);

  const pick = (u) => {
    setTarget({ id: u.id, email: u.email, name: u.name || null });
    setQuery(''); setMatches(null);
  };

  const send = async () => {
    setBusy(true); setErr(null); setMsg(null); setResult(null);
    try {
      const body = target ? { userId: target.id } : {};
      const r = await api.post('/admin/push-test', body);
      setResult(r);
      if (r?.ok === false && r?.reason === 'not configured') {
        setErr('Web push is not configured on this deploy - set VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT in Vercel and redeploy.');
      } else if ((r?.sent || 0) === 0 && (r?.devices?.length || 0) === 0) {
        // Most common cause when this fires for SELF: the operator has
        // toggled their email-notification PREFERENCES on in /account
        // (which doesn't enroll any browser for push) and never clicked
        // the actual 'Enable push notifications' button — which has to
        // be done IN EACH BROWSER they want notifications on. Push
        // subscriptions are per-browser-per-device, not per-account.
        const who = r?.target?.isSelf ? 'your account' : (r?.target?.email || 'that user');
        const action = r?.target?.isSelf
          ? <>Open <a href="/account?tab=notifications#notifications" style={{ color: 'var(--accent)' }}>Account → Notifications</a> and click <strong>Enable push notifications</strong> in this browser. (You'll see a browser permission prompt — accept it.) Then come back here and resend the test.</>
          : <>Ask them to open <code>/account → Notifications</code> and click <strong>Enable push notifications</strong> in the browser they want pings on.</>;
        setMsg(<><strong>Sent to 0 devices.</strong> No push subscriptions are registered for {who} on ANY browser. {action} <em style={{ color: 'var(--muted)' }}>Note: push enrollment is per-browser — even if you enabled it in another browser, you need to enable it again here.</em></>);
      } else if ((r?.sent || 0) === 0) {
        setMsg(`Sent to 0 of ${r?.devices?.length || 0} devices. All subscriptions appear dead - they may have been cleared just now (see device list below).`);
      } else {
        const who = r?.target?.isSelf ? 'your devices' : (r?.target?.email || 'the target user');
        const removed = r?.removed ? `, removed ${r.removed} dead` : '';
        setMsg(`Sent to ${r.sent} device${r.sent === 1 ? '' : 's'}${removed} (${who}). Check the notification tray.`);
      }
    } catch (e) {
      setErr(e.message || 'Failed to send test push');
    } finally {
      setBusy(false);
    }
  };

  const targetLabel = target ? (target.email || target.name || target.id) : 'yourself';

  return (
    <div className="card" style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div>
        <h3 style={{ margin: 0, fontSize: 17, fontWeight: 600 }}>Test push notification</h3>
        <p style={{ margin: '6px 0 0', fontSize: 13, color: 'var(--muted)', lineHeight: 1.5, maxWidth: 600 }}>
          Fires a sample push notification to preview the look + tap-through, or to verify VAPID is
          wired correctly. Defaults to your own devices; search for a user below to send it to them
          instead. The test bypasses per-type notification preferences and does NOT add a row to
          the in-app notification feed.
        </p>
      </div>

      {/* Target picker */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ fontSize: 12.5, color: 'var(--fg-2)', fontWeight: 500 }}>Send to</div>
        {target ? (
          <div style={{
            display: 'flex', alignItems: 'center', gap: 10,
            padding: '8px 12px', borderRadius: 8,
            background: 'var(--surface-2)', border: '1px solid var(--border)',
          }}>
            <div style={{ flex: 1, fontSize: 13.5 }}>
              <div style={{ fontWeight: 600 }}>{target.email}</div>
              {target.name && (
                <div style={{ fontSize: 12, color: 'var(--muted)' }}>{target.name}</div>
              )}
            </div>
            <button
              type="button"
              onClick={() => setTarget(null)}
              style={{
                fontSize: 11.5, padding: '4px 10px', borderRadius: 6,
                background: 'transparent', color: 'var(--muted)',
                border: '1px solid var(--border)',
              }}
            >
              Clear (send to self)
            </button>
          </div>
        ) : (
          <div style={{ position: 'relative' }}>
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search by email or name… (leave empty to send to yourself)"
              className="input"
              style={{
                width: '100%', padding: '9px 12px', fontSize: 13.5,
                background: 'var(--surface)', border: '1px solid var(--border-strong)',
                borderRadius: 8, color: 'var(--fg)',
              }}
            />
            {/* Results dropdown */}
            {matches !== null && (
              <div style={{
                position: 'absolute', top: '100%', left: 0, right: 0, marginTop: 4,
                background: 'var(--surface)', border: '1px solid var(--border-strong)',
                borderRadius: 8, boxShadow: '0 8px 24px rgba(0,0,0,0.18)',
                maxHeight: 260, overflowY: 'auto', zIndex: 10,
              }}>
                {searching && (
                  <div style={{ padding: '10px 12px', fontSize: 12, color: 'var(--muted)' }}>
                    Searching…
                  </div>
                )}
                {!searching && matches.length === 0 && (
                  <div style={{ padding: '10px 12px', fontSize: 12, color: 'var(--muted)' }}>
                    No users match.
                  </div>
                )}
                {!searching && matches.map((u) => (
                  <button
                    key={u.id}
                    type="button"
                    onClick={() => pick(u)}
                    style={{
                      width: '100%', textAlign: 'left', padding: '9px 12px',
                      background: 'transparent', border: 'none',
                      borderBottom: '1px solid var(--border)', cursor: 'pointer',
                      fontSize: 13,
                    }}
                  >
                    <div style={{ fontWeight: 600 }}>{u.email}</div>
                    {u.name && (
                      <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 1 }}>{u.name}</div>
                    )}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      <div>
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy}
          onClick={send}
        >
          {busy ? 'Sending…' : `Send test push to ${targetLabel}`}
        </button>
      </div>

      {msg && <div style={{ fontSize: 12.5, color: 'var(--ok)', lineHeight: 1.5 }}>{msg}</div>}
      {err && <ErrCard msg={err}/>}

      {/* Device list - surfaced after every send so the operator can
          see exactly which subscriptions were attempted. */}
      {result?.devices && result.devices.length > 0 && (
        <div style={{
          marginTop: 4, padding: 12, borderRadius: 8,
          background: 'var(--surface-2)', border: '1px solid var(--border)',
        }}>
          <div style={{ fontSize: 12, color: 'var(--fg-2)', fontWeight: 600, marginBottom: 8 }}>
            Subscriptions on file ({result.devices.length})
          </div>
          <ul style={{ margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 6 }}>
            {result.devices.map((d) => (
              <li key={d.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', fontSize: 12 }}>
                <span style={{ fontWeight: 500 }}>{d.label}</span>
                <span style={{ color: 'var(--muted)', fontSize: 11 }}>
                  {d.lastUsedAt ? `last used ${new Date(d.lastUsedAt).toLocaleString()}` : 'never used'}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

// "Do server errors actually reach the crash reporter?" One click sends a
// labelled test error through the same sender a real fault uses
// (/api/admin/error-test) and shows how the service answered.
function ErrorTestCard() {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const [err, setErr] = useState(null);

  const send = async () => {
    setBusy(true); setErr(null); setResult(null);
    try {
      setResult(await api.post('/admin/error-test', {}));
    } catch (e) {
      setErr(e.message || 'Could not send the test error');
    } finally { setBusy(false); }
  };

  const told = {
    sent: 'The crash reporter accepted it. Look for it there within a minute or two.',
    off: 'Nothing was sent: SENTRY_DSN is missing or is not a valid address on this deploy. Set it in Vercel and redeploy.',
    paused: 'Not sent: the crash reporter said it is receiving too many reports and asked us to wait. Try again later.',
    refused: 'The crash reporter answered with an error. The DSN is probably for a deleted or different project.',
    failed: 'The crash reporter did not answer. Check that SENTRY_DSN points at the right address.',
  };

  return (
    <div className="card" style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div>
        <h3 style={{ margin: 0, fontSize: 17, fontWeight: 600 }}>Test error reporting</h3>
        <p style={{ margin: '6px 0 0', fontSize: 13, color: 'var(--muted)', lineHeight: 1.5, maxWidth: 600 }}>
          Sends one test error, named IvyTestError, to the crash reporter the same way a real server
          fault is sent. Nothing breaks and no customer sees anything.
        </p>
      </div>
      <div>
        <button className="btn btn-outline" onClick={send} disabled={busy} style={{ padding: '8px 14px', fontSize: 13 }}>
          {busy ? 'Sending…' : 'Send a test error'}
        </button>
      </div>
      {err && <div role="alert" style={{ fontSize: 13, color: 'var(--danger)' }}>{err}</div>}
      {result && (
        <div role="status" style={{ fontSize: 13, lineHeight: 1.6, color: result.outcome === 'sent' ? 'var(--fg-2)' : 'var(--danger)' }}>
          <div>{told[result.outcome] || 'The test finished with an answer this page does not recognise.'}</div>
          {result.eventId && result.outcome === 'sent' && (
            <div style={{ marginTop: 4, color: 'var(--muted)' }}>
              Search for this id: <code style={{ userSelect: 'all' }}>{result.eventId}</code> (environment: {result.environment})
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// Jobs that are run once after an update. They used to be scripts for the
// operator's own machine, which cannot be given the production keys, so
// they run on the server (/api/admin/one-off-jobs) a piece at a time: this
// card keeps asking for the next piece until the server says it is done.
const ONE_OFF_JOBS = [
  {
    id: 'saved_cards',
    title: 'Take saved cards off payment pages',
    about: 'A card a client saved before this was fixed can be offered back on a Stripe payment page, as "Pay with the card ending 4242". This turns that off for every saved card. No card is removed and nobody is charged. Automatic payments keep working.',
    progress: (t) => `${t.businesses + t.skipped + t.unreachable + t.badKey} businesses and ${t.customers} customers looked at so far`,
    confirm: 'Turn this off for every saved card now?',
  },
  {
    id: 'course_files',
    title: 'Move lesson files to new addresses',
    about: 'Members used to be given permanent addresses for lesson videos, audio, images and PDFs. This gives every lesson file a new address. Lessons look and play the same, and the old addresses stop working after the next nightly clean-up.',
    progress: (t) => `${t.lessons} lessons read so far`,
    confirm: 'Move every lesson file to a new address now?',
  },
];

function OneOffJobRow({ job }) {
  const [busy, setBusy] = useState(null);      // 'check' | 'apply' | null
  const [progress, setProgress] = useState(null);
  const [result, setResult] = useState(null);  // { apply, summary, clean, notes }
  const [err, setErr] = useState(null);
  const [checked, setChecked] = useState(false);

  const run = async (apply) => {
    if (apply && !(await confirmAction({ title: job.confirm, body: 'It is safe to run again if it is interrupted.', confirmLabel: 'Apply' }))) return;
    setBusy(apply ? 'apply' : 'check'); setErr(null); setResult(null); setProgress(null);
    try {
      let state; const notes = [];
      // One piece per request, until the server says it is done.
      for (;;) {
        const r = await api.post('/admin/one-off-jobs', { job: job.id, apply, ...(state ? { state } : {}) });
        for (const n of r.notes || []) if (notes.length < 200) notes.push(n);
        if (r.done) { setResult({ apply, summary: r.summary || [], clean: r.clean !== false, notes }); break; }
        state = r.state;
        setProgress(job.progress(r.totals));
      }
      if (!apply) setChecked(true);
    } catch (e) {
      setErr(`${e.message || 'The job stopped'} Nothing is left half done: press the button again and it skips what is finished.`);
    } finally { setBusy(null); setProgress(null); }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingTop: 14, borderTop: '1px solid var(--border)' }}>
      <div style={{ fontSize: 14, fontWeight: 600 }}>{job.title}</div>
      <p style={{ margin: 0, fontSize: 13, color: 'var(--muted)', lineHeight: 1.5, maxWidth: 600 }}>{job.about}</p>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <button className="btn btn-outline" onClick={() => run(false)} disabled={!!busy} style={{ padding: '8px 14px', fontSize: 13 }}>
          {busy === 'check' ? 'Checking…' : 'Check'}
        </button>
        <button className="btn btn-outline" onClick={() => run(true)} disabled={!!busy || !checked} style={{ padding: '8px 14px', fontSize: 13 }}>
          {busy === 'apply' ? 'Working…' : 'Apply'}
        </button>
        {!checked && !busy && <span style={{ fontSize: 12, color: 'var(--muted)' }}>Check first. It only looks and reports.</span>}
      </div>
      {busy && <div role="status" style={{ fontSize: 13, color: 'var(--muted)' }}>{progress || 'Starting…'} Keep this page open.</div>}
      {err && <div role="alert" style={{ fontSize: 13, color: 'var(--danger)' }}>{err}</div>}
      {result && (
        <div role="status" style={{ fontSize: 13, lineHeight: 1.6 }}>
          <div style={{ fontWeight: 600, color: result.clean ? 'var(--fg-2)' : 'var(--danger)' }}>
            {result.apply
              ? (result.clean ? 'Done.' : 'Finished, but not everything went through. See below, then run it again.')
              : (result.clean ? 'Checked. Nothing was changed.' : 'Checked, but some of it could not be looked at. See below.')}
          </div>
          {result.summary.map((line, i) => <div key={i} style={{ color: 'var(--fg-2)', whiteSpace: 'pre-wrap' }}>{line}</div>)}
          {result.notes.length > 0 && (
            <details style={{ marginTop: 6 }}>
              <summary style={{ cursor: 'pointer', color: 'var(--muted)' }}>Details ({result.notes.length})</summary>
              <div style={{ marginTop: 6, fontFamily: 'ui-monospace, monospace', fontSize: 12, color: 'var(--muted)', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                {result.notes.join('\n')}
              </div>
            </details>
          )}
        </div>
      )}
    </div>
  );
}

function OneOffJobsCard() {
  return (
    <div className="card" style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div>
        <h3 style={{ margin: 0, fontSize: 17, fontWeight: 600 }}>One-time jobs</h3>
        <p style={{ margin: '6px 0 0', fontSize: 13, color: 'var(--muted)', lineHeight: 1.5, maxWidth: 600 }}>
          Clean-up jobs to run once after an update. Check only looks and reports. Apply makes the change.
          Each is safe to run again: a second run finds nothing to do.
        </p>
      </div>
      {ONE_OFF_JOBS.map((job) => <OneOffJobRow key={job.id} job={job}/>)}
    </div>
  );
}

// Production-readiness probe. Polls /api/admin/prod-readiness and
// renders each env-var/feature check color-coded so the operator can
// see at a glance what's still missing before flipping the public DNS.
function ReadinessTab() {
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr]   = useState(null);

  const refresh = async () => {
    setBusy(true); setErr(null);
    try {
      const r = await api.get('/admin/prod-readiness');
      setData(r);
    } catch (e) {
      setErr(e.message || 'Probe failed');
    } finally { setBusy(false); }
  };
  useEffect(() => { refresh(); }, []);

  if (!data && !err) {
    return <div style={{ padding: 32, color: 'var(--muted)', fontSize: 13 }}>Probing…</div>;
  }
  if (err) return <ErrCard msg={err}/>;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div style={{
        padding: '16px 18px', borderRadius: 12,
        background: data.ok ? 'rgba(56, 142, 60, 0.08)' : 'rgba(155, 44, 44, 0.08)',
        border: '1px solid ' + (data.ok ? 'var(--ok)' : 'var(--danger)'),
        display: 'flex', alignItems: 'center', gap: 14,
      }}>
        <div style={{ flex: 1 }}>
          <div style={{ fontSize: 16, fontWeight: 700, marginBottom: 4 }}>
            {data.ok ? '✓ All required config present' : `${data.blockers} blocker${data.blockers === 1 ? '' : 's'} remaining`}
          </div>
          <div style={{ fontSize: 13, color: 'var(--fg-2)', lineHeight: 1.5 }}>
            {data.goLive}
          </div>
        </div>
        <button className="btn btn-outline" onClick={refresh} disabled={busy}
          style={{ padding: '8px 14px', fontSize: 13 }}>
          {busy ? 'Probing…' : 'Re-probe'}
        </button>
      </div>

      <div className="card" style={{ overflow: 'hidden' }}>
        {(data.checks || []).map((c, i) => (
          <div key={c.key} style={{
            padding: '12px 16px', display: 'flex', gap: 12, alignItems: 'flex-start',
            borderTop: i === 0 ? 'none' : '1px solid var(--border)',
          }}>
            <div style={{
              width: 8, height: 8, borderRadius: '50%', marginTop: 8, flexShrink: 0,
              background: c.level === 'ok' ? 'var(--ok)'
                : c.level === 'warn' ? 'var(--warn)' : 'var(--danger)',
            }}/>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13.5, fontWeight: 600 }}>{c.label}</div>
              {c.detail && (
                <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 3, lineHeight: 1.5 }}>
                  {c.detail}
                </div>
              )}
            </div>
            <div style={{
              fontSize: 10.5, fontWeight: 700, letterSpacing: '0.06em',
              padding: '3px 8px', borderRadius: 6, alignSelf: 'flex-start',
              background: c.level === 'ok' ? 'rgba(56, 142, 60, 0.12)'
                : c.level === 'warn' ? 'rgba(217, 119, 6, 0.12)' : 'rgba(155, 44, 44, 0.12)',
              color: c.level === 'ok' ? 'var(--ok)'
                : c.level === 'warn' ? 'var(--warn)' : 'var(--danger)',
            }}>
              {c.level === 'ok' ? 'READY' : c.level === 'warn' ? 'WARN' : 'BLOCKER'}
            </div>
          </div>
        ))}
      </div>

      <ErrorTestCard/>

      <OneOffJobsCard/>

      <div style={{ fontSize: 12, color: 'var(--muted)', lineHeight: 1.6 }}>
        <strong>BLOCKER</strong> = launch is unsafe until fixed.
        <strong> WARN</strong> = the feature won't work but the app boots fine without it.
        See LAUNCH.md in the repo for the full go-live runbook.
      </div>
    </div>
  );
}


