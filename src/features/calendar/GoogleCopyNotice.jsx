// Calendar page: tells an owner, plainly, when Ivy is copying their bookings
// into their Google Calendar, and gives them the way to stop it.
//
// Calendar sync is switched off (src/lib/calendarSync.js), so the Sync drawer
// that used to show this, and hold the Disconnect button, is hidden. A
// business that connected Google before, or through the appointment import
// as it used to work, was left with bookings being copied to Google and no
// screen that said so. This is that screen. It shows only for a connection
// that copies; nothing is shown, and nothing is asked, for anyone else.
import React, { useEffect, useState } from 'react';
import { api } from '../../lib/api.js';
import { Icons } from '../../components/Icons.jsx';
import { CALENDAR_SYNC_ENABLED } from '../../lib/calendarSync.js';

const SEEN_KEY = 'ivy_google_copy_checked';

export default function GoogleCopyNotice() {
  const [status, setStatus] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const [done, setDone] = useState(false);
  const [confirming, setConfirming] = useState(false);

  useEffect(() => {
    // With sync switched on, the Sync drawer is the place for this.
    if (CALENDAR_SYNC_ENABLED) return undefined;
    // Asked once per sitting: most businesses have no Google connection.
    try { if (sessionStorage.getItem(SEEN_KEY) === 'none') return undefined; } catch { /* private mode */ }
    let live = true;
    api.get('/calendar/google/status')
      .then((r) => {
        if (!live) return;
        setStatus(r);
        if (!r?.copying) { try { sessionStorage.setItem(SEEN_KEY, 'none'); } catch { /* private mode */ } }
      })
      .catch(() => {});
    return () => { live = false; };
  }, []);

  const disconnect = async () => {
    setBusy(true); setErr(null);
    try {
      await api.post('/calendar/google/disconnect', {});
      setDone(true); setConfirming(false);
      try { sessionStorage.setItem(SEEN_KEY, 'none'); } catch { /* private mode */ }
    } catch (e) {
      setErr(e.message || 'Could not disconnect. Please try again.');
    } finally { setBusy(false); }
  };

  if (done) {
    return (
      <div role="status" data-google-copy-notice="off" className="card" style={{ padding: '12px 14px', marginBottom: 14, fontSize: 13, color: 'var(--fg-2)', lineHeight: 1.5 }}>
        Google Calendar is disconnected. Ivy no longer copies your bookings there. The "Ivy Bookings" calendar and what is already in it stay in your Google account until you remove them.
      </div>
    );
  }
  if (!status?.copying) return null;

  return (
    <div role="status" data-google-copy-notice="on" className="card" style={{ padding: '12px 14px', marginBottom: 14, display: 'flex', gap: 12, alignItems: 'flex-start', flexWrap: 'wrap' }}>
      <Icons.Calendar size={16} style={{ color: 'var(--accent)', marginTop: 2, flexShrink: 0 }}/>
      <div style={{ flex: 1, minWidth: 220, fontSize: 13, color: 'var(--fg-2)', lineHeight: 1.5 }}>
        <strong style={{ color: 'var(--fg)' }}>Your Google Calendar is connected{status.email ? ` (${status.email})` : ''}.</strong>{' '}
        New and changed bookings are copied into the "Ivy Bookings" calendar in your Google account. You can stop this at any time.
        {err && <div style={{ color: 'var(--danger)', marginTop: 6 }}>{err}</div>}
      </div>
      {confirming ? (
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <span style={{ fontSize: 12.5, color: 'var(--fg-2)' }}>Stop copying bookings to Google?</span>
          <button type="button" className="btn btn-outline" onClick={disconnect} disabled={busy} data-google-copy-confirm style={{ padding: '6px 12px', fontSize: 12.5 }}>
            {busy ? 'Disconnecting…' : 'Yes, disconnect'}
          </button>
          <button type="button" className="btn btn-ghost" onClick={() => setConfirming(false)} disabled={busy} style={{ padding: '6px 10px', fontSize: 12.5 }}>Keep it</button>
        </div>
      ) : (
        <button type="button" className="btn btn-outline" onClick={() => setConfirming(true)} data-google-copy-disconnect style={{ padding: '6px 12px', fontSize: 12.5 }}>
          Disconnect
        </button>
      )}
    </div>
  );
}
