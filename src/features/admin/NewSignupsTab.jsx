// Admin > New sign-ups: who signed up lately and what looked off about it,
// so spam can be seen instead of guessed at. Data: GET /api/admin/new-signups
// (api/_lib/signupLog.js). Nothing on this screen changes an account; a
// business that needs acting on is handled in Admin > Risk.
import React, { useEffect, useState } from 'react';
import { api } from '../../lib/api.js';
import UserProfileSheet, { relTime } from './UserProfileSheet.jsx';

const PERIODS = [[1, 'Last 24 hours'], [7, 'Last 7 days'], [30, 'Last 30 days']];

const seg = (on) => ({
  padding: '6px 12px', borderRadius: 8, border: 0, fontSize: 12.5, fontWeight: 600, cursor: 'pointer', whiteSpace: 'nowrap',
  background: on ? 'var(--surface)' : 'transparent', color: on ? 'var(--fg)' : 'var(--muted)',
  boxShadow: on ? 'var(--shadow-sm)' : 'none',
});

function fillText(s) {
  if (s == null) return 'Form time not recorded';
  if (s < 60) return `Form open for ${s} ${s === 1 ? 'second' : 'seconds'}`;
  const m = Math.round(s / 60);
  return `Form open for ${m} ${m === 1 ? 'minute' : 'minutes'}`;
}

export default function NewSignupsTab({ labels }) {
  const [days, setDays] = useState(7);
  const [onlyFlagged, setOnlyFlagged] = useState(false);
  const [data, setData] = useState(null);
  const [err, setErr] = useState(null);
  const [open, setOpen] = useState(null);

  useEffect(() => {
    let live = true;
    setData(null); setErr(null); setOpen(null);
    api.get(`/admin/new-signups?days=${days}`)
      .then((r) => { if (live) setData(r); })
      .catch((e) => { if (live) setErr(e.message || 'Could not load'); });
    return () => { live = false; };
  }, [days]);

  const rows = data ? data.signups.filter((r) => !onlyFlagged || r.flags.length) : [];

  return (
    <div data-new-signups style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div style={{ display: 'flex', alignItems: 'flex-end', gap: 12, flexWrap: 'wrap' }}>
        <div style={{ flex: 1, minWidth: 240 }}>
          <div style={{ fontSize: 16, fontWeight: 600 }}>New sign-ups</div>
          <div style={{ fontSize: 13, color: 'var(--muted)', marginTop: 3, lineHeight: 1.5, maxWidth: 660 }}>
            Everyone who signed up, with where they came from, how long the form was open, and how many sign-ups came from the same network address. Anything that looks off is marked. Nothing here changes an account.
          </div>
        </div>
        <div className="tab-row" role="tablist" aria-label="Period">
          {PERIODS.map(([d, label]) => (
            <button key={d} type="button" role="tab" aria-selected={days === d} data-signups-period={d} onClick={() => setDays(d)} className="seg-btn" style={seg(days === d)}>{label}</button>
          ))}
        </div>
      </div>

      {err && <div className="card" style={{ padding: 16, color: 'var(--danger)', fontSize: 13 }}>{err}</div>}
      {!data && !err && <div className="card" style={{ padding: 16, color: 'var(--muted)', fontSize: 13 }}>Loading…</div>}

      {data && (
        <>
          <div className="card" data-signups-summary style={{ padding: 16, fontSize: 13, color: 'var(--fg-2)', lineHeight: 1.6 }}>
            <strong style={{ fontSize: 22, color: 'var(--fg)' }}>{data.totals.all}</strong>{' '}
            {data.totals.all === 1 ? 'sign-up' : 'sign-ups'}:{' '}
            <strong style={{ color: 'var(--fg)' }}>{data.totals.businesses}</strong> {data.totals.businesses === 1 ? 'business' : 'businesses'},{' '}
            <strong style={{ color: 'var(--fg)' }}>{data.totals.clients}</strong> {data.totals.clients === 1 ? 'client' : 'clients'}.{' '}
            <strong style={{ color: 'var(--fg)' }}>{data.totals.confirmed}</strong> confirmed their email.{' '}
            <strong style={{ color: data.totals.flagged ? 'var(--danger)' : 'var(--fg)' }}>{data.totals.flagged}</strong> worth a look.
          </div>

          <div className="card" data-signups-turned-away style={{ padding: 16 }}>
            <div className="metric-label" style={{ marginBottom: 4 }}>Turned away before an account was made</div>
            <div style={{ fontSize: 12.5, color: 'var(--muted)', marginBottom: 10, lineHeight: 1.5 }}>
              Attempts Ivy refused in this period. Only the number is kept, no details. Counting started the day this screen was added.
            </div>
            {data.turnedAway.map((t) => (
              <div key={t.id} style={{ display: 'flex', gap: 10, padding: '5px 0', fontSize: 13, borderTop: '1px solid var(--border)' }}>
                <div style={{ flex: 1 }}>{t.label}</div>
                <div style={{ fontWeight: 600, color: t.count ? 'var(--fg)' : 'var(--muted)' }}>{t.count}</div>
              </div>
            ))}
            {data.mailCheckSkipped > 0 && (
              <div data-signups-check-skipped style={{ fontSize: 12.5, color: 'var(--muted)', marginTop: 10, lineHeight: 1.5 }}>
                The mail-server lookup could not be done for {data.mailCheckSkipped} {data.mailCheckSkipped === 1 ? 'sign-up' : 'sign-ups'}, so {data.mailCheckSkipped === 1 ? 'it was' : 'they were'} let through unchecked. A few is normal. If this is most of them, the lookup is not working.
              </div>
            )}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <div className="tab-row" role="tablist" aria-label="Which sign-ups">
              <button type="button" role="tab" aria-selected={!onlyFlagged} onClick={() => setOnlyFlagged(false)} className="seg-btn" style={seg(!onlyFlagged)}>Everyone ({data.totals.all})</button>
              <button type="button" role="tab" aria-selected={onlyFlagged} data-signups-flagged onClick={() => setOnlyFlagged(true)} className="seg-btn" style={seg(onlyFlagged)}>Worth a look ({data.totals.flagged})</button>
            </div>
          </div>

          {rows.length === 0 && (
            <div className="card" style={{ padding: 18, fontSize: 13.5, lineHeight: 1.55 }}>
              <strong>{onlyFlagged ? 'Nothing looks off in this period.' : 'No sign-ups in this period.'}</strong>
            </div>
          )}

          {rows.length > 0 && (
            <div className="card" style={{ padding: '4px 16px' }}>
              {rows.map((r, i) => (
                <div key={r.id} data-signup-row={r.flags.length ? 'flagged' : 'ok'} style={{ padding: '12px 0', borderTop: i ? '1px solid var(--border)' : 0 }}>
                  <div style={{ display: 'flex', gap: 10, alignItems: 'baseline', flexWrap: 'wrap' }}>
                    <div style={{ fontSize: 14, fontWeight: 600, overflowWrap: 'anywhere' }}>{r.name || 'No name'}</div>
                    <div style={{ fontSize: 13, color: 'var(--fg-2)', overflowWrap: 'anywhere' }}>{r.email}</div>
                    <div style={{ flex: 1 }}/>
                    <div style={{ fontSize: 12, color: 'var(--muted)', whiteSpace: 'nowrap' }} title={new Date(r.at).toLocaleString()}>{relTime(r.at)}</div>
                  </div>
                  <div style={{ fontSize: 12.5, color: 'var(--muted)', marginTop: 4, lineHeight: 1.6 }}>
                    {r.kind === 'business' ? 'Business' : 'Client'}
                    {r.plan ? ` · ${r.plan}` : ''}
                    {' · '}{r.confirmed ? 'Email confirmed' : 'Email not confirmed yet'}
                    {' · '}From {r.country || 'an unknown country'}
                    {' · '}{fillText(r.fillSeconds)}
                    {r.sameAddress != null && (
                      <> {' · '}{r.sameAddress === 1 ? 'Only sign-up from its network address' : `${r.sameAddress} from the same network address`}{r.sameAddress > 1 && r.addressTag ? ` (group ${r.addressTag})` : ''}</>
                    )}
                    {r.sameInbox > 1 && <> {' · '}{r.sameInbox} business accounts on the same inbox</>}
                  </div>
                  {r.flags.length > 0 && (
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 8 }}>
                      {r.flags.map((f) => (
                        <span key={f.id} data-signup-flag={f.id} style={{
                          fontSize: 12, fontWeight: 600, padding: '3px 9px', borderRadius: 99,
                          background: 'rgba(178,58,72,0.10)', border: '1px solid rgba(178,58,72,0.30)', color: 'var(--danger, #B23A48)',
                        }}>{f.label}</span>
                      ))}
                    </div>
                  )}
                  <button type="button" className="btn btn-ghost" onClick={() => setOpen(open === r.id ? null : r.id)}
                    style={{ marginTop: 8, padding: '4px 10px', fontSize: 12.5 }} aria-expanded={open === r.id}>
                    {open === r.id ? 'Hide account' : 'See account'}
                  </button>
                  {open === r.id && <div style={{ marginTop: 10 }}><UserProfileSheet userId={r.id} labels={labels}/></div>}
                </div>
              ))}
            </div>
          )}
          {data.more > 0 && !onlyFlagged && (
            <div style={{ fontSize: 12.5, color: 'var(--muted)' }}>Showing the newest sign-ups and every one worth a look ({data.signups.length} in all). {data.more} more in this period are not listed; pick a shorter period to see them all.</div>
          )}
        </>
      )}
    </div>
  );
}
