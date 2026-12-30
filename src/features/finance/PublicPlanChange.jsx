// /invoice/plan-change/:token (public) - a member agrees to, or turns
// down, a plan change their business asked for. A business can move a
// member to a plan that costs the same or less by itself; anything that
// could charge the member's card more lands here first, and nothing
// changes unless the member says yes (api/membership-change/[token].js).
import React, { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { Icons } from '../../components/Icons.jsx';
import EmptyNote from '../../components/EmptyNote.jsx';
import { useTweaks } from '../../lib/tweaks.js';
import { TermsNote } from '../../components/PrivacyNote.jsx';
import { apiUrl } from '../../lib/apiUrl.js';

const PER = { week: 'week', month: 'month', quarter: '3 months', year: 'year' };
function priceLabel(p) {
  const amount = '$' + (Number(p?.priceCents || 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${amount} every ${PER[p?.interval] || p?.interval || 'period'}`;
}

export default function PublicPlanChange() {
  const { token } = useParams();
  const [tweaks] = useTweaks();
  const [change, setChange] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [submitting, setSubmitting] = useState(null); // 'accept' | 'decline'
  const [submitErr, setSubmitErr] = useState(null);
  const [done, setDone] = useState(null); // 'accepted' | 'declined'

  useEffect(() => {
    let live = true;
    fetch(apiUrl('/membership-change/' + encodeURIComponent(token)), { credentials: 'omit' })
      .then(async (res) => {
        const j = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(j.error || 'This link is no longer active.');
        return j;
      })
      .then((r) => live && setChange(r.change))
      .catch((e) => live && setError(e))
      .finally(() => live && setLoading(false));
    return () => { live = false; };
  }, [token]);

  const answer = async (action) => {
    setSubmitting(action); setSubmitErr(null);
    try {
      const res = await fetch(apiUrl('/membership-change/' + encodeURIComponent(token)), {
        method: 'POST', credentials: 'omit',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error || 'Something went wrong. Please try again.');
      setDone(action === 'accept' ? 'accepted' : 'declined');
    } catch (e) {
      setSubmitErr(e.message || 'Something went wrong. Please try again.');
    } finally {
      setSubmitting(null);
    }
  };

  const accentColor = change?.business?.accentColor || null;
  const accent = accentColor || 'var(--accent)';
  const wrap = (children) => (
    <div className={`app-root dir-${tweaks.direction}`} style={{
      minHeight: '100vh', padding: '40px 24px 80px', background: 'var(--page)',
      ...(accentColor ? { '--accent': accentColor } : {}),
    }}>
      <div style={{ maxWidth: 560, margin: '0 auto' }}>{children}</div>
    </div>
  );

  if (loading) return wrap(<div style={{ color: 'var(--muted)', fontSize: 13 }}>Loading…</div>);
  if (error || !change) {
    return wrap(
      <div className="card" style={{ padding: 36 }}>
        <EmptyNote icon="Receipt" title="This link isn't active"
          hint={error?.message || 'It may have expired or already been answered.'}/>
      </div>,
    );
  }
  const business = change.business?.name || 'The business';

  if (done) {
    return wrap(
      <div className="card" style={{ padding: 40, textAlign: 'center' }}>
        <div style={{
          width: 56, height: 56, borderRadius: 99,
          background: done === 'accepted' ? accent : 'var(--surface-2)',
          color: done === 'accepted' ? '#fff' : 'var(--fg-2)',
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center', marginBottom: 16,
        }}>
          {done === 'accepted' ? <Icons.Check size={26} sw={2.4}/> : <Icons.X size={26} sw={2}/>}
        </div>
        <h1 className="page-title" style={{ margin: 0, fontSize: 26 }}>
          {done === 'accepted' ? 'Your plan is changed' : 'No change made'}
        </h1>
        <p style={{ color: 'var(--muted)', marginTop: 10, fontSize: 14, lineHeight: 1.55, maxWidth: 420, marginInline: 'auto' }}>
          {done === 'accepted'
            ? <>You are now on <strong>{change.next.name}</strong> with {business}, at {priceLabel(change.next)}.</>
            : <>You stay on <strong>{change.current.name}</strong> at {priceLabel(change.current)}. {business} has been told.</>}
        </p>
      </div>,
    );
  }

  const row = (label, p, strong) => (
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 16, padding: '12px 0',
      borderTop: '1px solid var(--border)', fontSize: 14 }}>
      <span style={{ color: 'var(--muted)' }}>{label}</span>
      <span style={{ textAlign: 'right', fontWeight: strong ? 700 : 500 }}>
        {p.name}<br/><span className="mono-num">{priceLabel(p)}</span>
      </span>
    </div>
  );

  return wrap(
    <>
      <div style={{ display: 'flex', alignItems: 'center', gap: 14, marginBottom: 22 }}>
        {change.business?.logoUrl ? (
          <img src={change.business.logoUrl} alt="" style={{ height: 48, maxWidth: 140, objectFit: 'contain' }}/>
        ) : (
          <div style={{ width: 44, height: 44, borderRadius: 12, background: accent, color: '#fff',
            display: 'flex', alignItems: 'center', justifyContent: 'center' }}><Icons.Receipt size={20}/></div>
        )}
        <div>
          <div className="metric-label">Membership</div>
          <h1 className="page-title" style={{ margin: 0, fontSize: 22 }}>{business}</h1>
        </div>
      </div>

      <div className="card" style={{ padding: 24, marginBottom: 16 }}>
        <p style={{ margin: '0 0 14px', fontSize: 14.5, lineHeight: 1.55 }}>
          {business} would like to move your membership to a different plan. It is your choice.
        </p>
        {row('Your plan now', change.current)}
        {row('New plan', change.next, true)}
        <p style={{ margin: '14px 0 0', fontSize: 12.5, color: 'var(--muted)', lineHeight: 1.55 }}>
          {change.sameInterval
            ? 'If you agree, the new price starts today. Your next bill includes the difference for the time left in the period you have already paid for.'
            : 'If you agree, the new plan starts today and your card is billed for it now, less the unused part of what you have already paid.'}
          {' '}If you say no, nothing changes.
        </p>
      </div>

      <div className="card" style={{ padding: 24 }}>
        {submitErr && (
          <div style={{ padding: '8px 12px', borderRadius: 8,
            background: 'rgba(155,44,44,0.08)', border: '1px solid rgba(155,44,44,0.25)',
            color: 'var(--danger)', fontSize: 12.5, marginBottom: 14 }}>{submitErr}</div>
        )}
        <TermsNote style={{ marginBottom: 14 }}/>
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          <button onClick={() => answer('decline')} disabled={!!submitting}
            className="btn btn-outline" style={{ flex: 1, justifyContent: 'center', minWidth: 140 }}>
            {submitting === 'decline' ? 'Saving…' : 'Keep my plan'}
          </button>
          <button onClick={() => answer('accept')} disabled={!!submitting}
            className="btn btn-primary" style={{ flex: 2, justifyContent: 'center', minWidth: 200 }}>
            {submitting === 'accept' ? 'Changing…' : `Agree to ${priceLabel(change.next)}`}
          </button>
        </div>
      </div>
    </>,
  );
}
