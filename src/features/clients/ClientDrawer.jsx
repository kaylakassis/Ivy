// Right-side drawer for editing one client.
// Inline-editable: name, email, lifetime value. Stage, tags, notes also editable.
// Shows a "Saved" / error banner after each save so failures aren't silent.
import React, { useState, useEffect, useRef } from 'react';
import { safeHref } from '../../lib/safeHref.js';
import { useNavigate } from 'react-router-dom';
import { Icons } from '../../components/Icons.jsx';
import { useAnimatedClose } from '../../components/motion/useExitAnimation.js';
import { api } from '../../lib/api.js';
import { uploadFile as upload } from '../../lib/blobUpload.js';
import { processImageForUpload } from '../../lib/imagePipeline.js';
import ClientGallery from './ClientGallery.jsx';
import PolicyAcceptances from './PolicyAcceptances.jsx';
import ClientReminders from './ClientReminders.jsx';
import ClientDetails from './ClientDetails.jsx';
import { confirmAction } from '../../lib/confirm.js';

export default function ClientDrawer({ client, onClose: onCloseNow, onUpdate, onDelete, analyticsWindowDays, onOpenFolder, onMakeFolder, onMergeWith }) {
  // Slide out (140ms) before the parent unmounts us; every close path in
  // this component goes through `onClose`.
  const { closing, close: onClose } = useAnimatedClose(onCloseNow);
  const initials = (client.name || '?').split(' ').map((n) => n[0]).slice(0, 2).join('').toUpperCase();
  const [confirmDel, setConfirmDel] = useState(false);
  const [busyDel, setBusyDel] = useState(false);
  const [saveStatus, setSaveStatus] = useState(null); // { kind: 'ok' | 'error', text }
  const [actBusy, setActBusy] = useState(null); // 'message' | 'invoice' | 'book' | null
  const statusTimer = useRef(null);
  const navigate = useNavigate();

  // Quick actions from the drawer footer. Each routes to the right page
  // with a deep-link param so the destination can prefill / open
  // straight to the right modal.
  const startMessage = async () => {
    setActBusy('message');
    try {
      // POST /api/messages upserts a thread for this client and returns
      // it. /messages?threadId=X already opens that thread automatically.
      const r = await api.post('/messages', { clientId: client.id });
      const tid = r.thread?.id;
      navigate(tid ? `/messages?threadId=${tid}` : '/messages');
    } catch {
      navigate('/messages');
    } finally { setActBusy(null); }
  };
  const startInvoice = () => {
    navigate(`/finance?newInvoice=${client.id}`);
  };
  const startBooking = () => {
    navigate(`/calendar?newBooking=${client.id}`);
  };

  // Wrap onUpdate so we always show a status indicator for saves.
  const safeUpdate = async (patch) => {
    clearTimeout(statusTimer.current);
    setSaveStatus({ kind: 'pending', text: 'Saving…' });
    try {
      await onUpdate(patch);
      setSaveStatus({ kind: 'ok', text: 'Saved' });
    } catch (e) {
      setSaveStatus({ kind: 'error', text: e.message || 'Save failed - try again' });
    } finally {
      statusTimer.current = setTimeout(() => setSaveStatus(null), 2400);
    }
  };

  useEffect(() => () => clearTimeout(statusTimer.current), []);

  const stageButton = (s) => ({
    flex: 1, padding: '8px 10px', borderRadius: 8, fontSize: 12.5, fontWeight: 550,
    textTransform: 'capitalize', cursor: 'pointer',
    border: '1px solid ' + (client.stage === s ? 'var(--accent)' : 'var(--border)'),
    background: client.stage === s ? 'var(--accent-soft)' : 'var(--surface)',
    color: client.stage === s ? 'var(--accent)' : 'var(--fg-2)',
  });

  const handleDelete = async () => {
    setBusyDel(true);
    try {
      await onDelete();
      // Parent closes the drawer on successful delete.
    } catch (e) {
      setBusyDel(false);
      setSaveStatus({ kind: 'error', text: e.message || 'Delete failed - try again' });
      setTimeout(() => setSaveStatus(null), 4000);
    }
  };

  return (
    <div onClick={onClose} className={`motion-backdrop${closing ? ' is-closing' : ''}`} style={{
      position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.45)', zIndex: 110,
      display: 'flex', alignItems: 'stretch', justifyContent: 'flex-end',
    }}>
      <div onClick={(e) => e.stopPropagation()} className="scroll motion-drawer" style={{
        width: '100%', maxWidth: 560, background: 'var(--surface)',
        borderLeft: '1px solid var(--border)',
        display: 'flex', flexDirection: 'column',
      }}>
        {/* Header - name + email inline-editable */}
        <div style={{
          padding: '20px 24px', borderBottom: '1px solid var(--border)',
          display: 'flex', alignItems: 'flex-start', gap: 14,
        }}>
          <ClientAvatar
            initials={initials}
            photoUrl={client.photoUrl}
            onChange={(photoUrl) => safeUpdate({ photoUrl })}
          />
          <div style={{ flex: 1, minWidth: 0 }}>
            <InlineText
              value={client.name || ''}
              onSave={(v) => safeUpdate({ name: v.trim() || client.name })}
              placeholder="Name"
              style={{ fontSize: 18, fontWeight: 600 }}
              editStyle={{ fontSize: 18, fontWeight: 600 }}
              required
            />
            <InlineText
              value={client.email || ''}
              onSave={(v) => safeUpdate({ email: v.trim() || null })}
              placeholder="Add email"
              style={{ fontSize: 12.5, color: 'var(--muted)', marginTop: 4 }}
              editStyle={{ fontSize: 13 }}
              type="email"
            />
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 4 }}>
              <InlineText
                value={client.phone || ''}
                onSave={(v) => safeUpdate({ phone: v.trim() || null })}
                placeholder="Add phone"
                style={{ fontSize: 12.5, color: 'var(--muted)' }}
                editStyle={{ fontSize: 13 }}
                type="tel"
              />
              {client.phone && (
                <SmsConsentToggle
                  consentAt={client.smsConsentAt}
                  stoppedAt={client.smsStoppedAt}
                  onToggle={(next) => safeUpdate({ smsConsent: next })}
                />
              )}
            </div>
          </div>
          <button className="btn btn-ghost" onClick={onClose} style={{ padding: 8 }} aria-label="Close">
            <Icons.X size={15}/>
          </button>
        </div>

        {/* Status banner */}
        {saveStatus && (
          <div style={{
            padding: '8px 24px', fontSize: 12.5, fontWeight: 500,
            background: saveStatus.kind === 'error'
              ? 'rgba(155,44,44,0.10)'
              : saveStatus.kind === 'ok'
                ? 'color-mix(in srgb, var(--ok) 12%, transparent)'
                : 'var(--surface-2)',
            color: saveStatus.kind === 'error' ? 'var(--danger)'
                  : saveStatus.kind === 'ok' ? 'var(--ok)'
                  : 'var(--muted)',
            borderBottom: '1px solid var(--border)',
            display: 'flex', alignItems: 'center', gap: 8,
          }}>
            {saveStatus.kind === 'ok'   && <Icons.Check size={13} sw={2.4}/>}
            {saveStatus.kind === 'error' && <Icons.X size={13} sw={2.4}/>}
            {saveStatus.text}
          </div>
        )}

        <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: 24, display: 'flex', flexDirection: 'column', gap: 20 }}>
          {/* Stage */}
          <div>
            <Section label="Stage"/>
            <div style={{ display: 'flex', gap: 6 }}>
              {['active', 'lead', 'paused'].map((s) => (
                <button key={s} onClick={() => safeUpdate({ stage: s })} style={stageButton(s)}>{s}</button>
              ))}
            </div>
          </div>

          {/* Notes near the top (owners read them before every session),
              then the richer record: address, birthday, emergency contact,
              custom fields (ClientDetails.jsx). */}
          <Notes client={client} onSave={safeUpdate}/>
          <ClientDetails client={client} onSave={onUpdate}/>

          {/* Portal claim status + resend-invite affordance. Only shows
              when the client has an email AND hasn't claimed yet. */}
          {client.email && !client.hasClaimedPortal && (
            <PortalInviteRow client={client}/>
          )}

          {/* Email opt-outs (read-only; only the client can resubscribe). */}
          <EmailOptOutRow clientId={client.id}/>

          {/* Appointment reminders for this client (default / off / custom). */}
          <ClientReminders client={client} onSave={safeUpdate}/>

          {/* KPIs - lifetime value editable, others read-only */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(110px, 1fr))', gap: 10 }}>
            <EditableMoneyStat
              label="Lifetime"
              value={client.lifetimeValue || 0}
              onSave={(v) => safeUpdate({ lifetimeValue: v })}
            />
            <MiniStat label="Since"     value={client.joinedAt ? new Date(client.joinedAt).toLocaleDateString([], { month: 'short', year: '2-digit' }) : '-'}/>
            <MiniStat label="Last seen" value={client.lastSeenAt ? Math.round((Date.now() - new Date(client.lastSeenAt).getTime()) / 86400e3) + 'd ago' : '-'}/>
          </div>

          {/* Live health metrics - sessions left, due date, monthly $, 30d revenue */}
          <ClientHealthMetrics clientId={client.id}/>

          {/* Tags */}
          <Tags client={client} onSave={safeUpdate}/>

          {/* Referred by - the record that powers referral reward rules
              (Rewards → type 'referral'). Until who-sent-whom is stored,
              those rules can never detect an earned reward. */}
          <ReferredByRow client={client} onSave={safeUpdate}/>

          {/* Packages */}
          <ClientPackages client={client}/>

          <PolicyAcceptances clientId={client.id}/>

          {/* Projects tied to this client - read-only summary list with
              a "+ New project" shortcut. Full management lives at the
              /projects tab; this section gives the client-centric view
              for owners who think client-first. */}
          <ClientFoldersBlock client={client} onOpenFolder={onOpenFolder} onMakeFolder={onMakeFolder}/>

          {/* Per-client analytics - fetched fresh from
              /api/clients/analytics so show rate / cadence / signed-doc
              count reflect the current state every time the drawer
              opens. Skipped for fresh leads (no bookings yet). */}
          <ClientAnalyticsBlock client={client} windowDays={analyticsWindowDays}/>

          {/* Photo gallery - active clients only. Trainers stash
              before/after, stylists keep transformation albums,
              contractors document job-site progress. Leads don't
              get a gallery per the product spec. */}
          {client.stage === 'active' && (
            <ClientGallery client={client} onSave={safeUpdate}/>
          )}

          {/* Service log - every completion entry across this client's
              bookings, newest first. Powered by /api/clients/:id/completions
              which unpacks the per-occurrence JSONB on bookings.completion_log. */}
          <ServiceLog clientId={client.id}/>

          {/* Documents - files attached directly to this client. Per-row
              shape: { url, type, name, uploadedAt }. Trainers stash
              before/after photos here; intake-form scans, consent
              forms, and similar live here too. */}
          <ClientAttachments client={client} onSave={safeUpdate}/>

        </div>

        <div style={{
          padding: '14px 16px', borderTop: '1px solid var(--border)',
          display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap',
        }}>
          {confirmDel ? (
            <>
              <span style={{ fontSize: 12, color: 'var(--danger)', flex: 1 }}>Permanently delete this client?</span>
              <button className="btn btn-ghost" onClick={() => setConfirmDel(false)} disabled={busyDel}>Cancel</button>
              <button className="btn btn-primary" style={{ background: 'var(--danger)', color: 'white', opacity: busyDel ? 0.6 : 1 }}
                disabled={busyDel} onClick={handleDelete}>
                {busyDel ? 'Deleting…' : 'Delete'}
              </button>
            </>
          ) : (
            <>
              <button className="btn btn-ghost" onClick={() => setConfirmDel(true)}
                style={{ color: 'var(--danger)', padding: '8px 12px' }}>
                <Icons.Trash size={13}/>Delete
              </button>
              {onMergeWith && (
                <button className="btn btn-ghost" onClick={onMergeWith} style={{ padding: '8px 12px' }}
                  title="Combine this client with another record of the same person">
                  <Icons.MoveTo size={13}/>Merge with…
                </button>
              )}
              <div style={{ flex: 1 }}/>
              <button className="btn btn-outline" onClick={startMessage} disabled={!!actBusy}>
                <Icons.Chat size={13}/>{actBusy === 'message' ? '…' : 'Message'}
              </button>
              <button className="btn btn-outline" onClick={startInvoice} disabled={!!actBusy}>
                <Icons.Dollar size={13}/>Invoice
              </button>
              <button className="btn btn-primary" onClick={startBooking} disabled={!!actBusy}>
                <Icons.Calendar size={13}/>Book
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function Section({ label }) {
  return <div className="metric-label" style={{ marginBottom: 8 }}>{label}</div>;
}

function MiniStat({ label, value }) {
  return (
    <div style={{ padding: 12, borderRadius: 10, background: 'var(--surface-2)', border: '1px solid var(--border)' }}>
      <div className="metric-label" style={{ fontSize: 10 }}>{label}</div>
      <div className="mono-num" style={{ fontSize: 14, fontWeight: 600, marginTop: 3 }}>{value}</div>
    </div>
  );
}

function EditableMoneyStat({ label, value, onSave }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(String(value));

  useEffect(() => { setDraft(String(value || 0)); }, [value]);

  const commit = () => {
    const n = Number(draft);
    if (Number.isFinite(n) && n >= 0 && n !== value) onSave(n);
    setEditing(false);
  };

  return (
    <div style={{
      padding: 12, borderRadius: 10,
      background: editing ? 'var(--surface)' : 'var(--surface-2)',
      border: editing ? '1px solid var(--accent)' : '1px solid var(--border)',
      cursor: 'text',
    }} onClick={() => !editing && setEditing(true)}>
      <div className="metric-label" style={{ fontSize: 10 }}>{label}</div>
      {editing ? (
        <input
          type="number" min={0} step={1}
          autoFocus value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.target.blur();
            if (e.key === 'Escape') { setDraft(String(value || 0)); setEditing(false); }
          }}
          style={{
            width: '100%', marginTop: 3,
            border: 0, outline: 'none',
            background: 'transparent', color: 'var(--fg)',
            fontSize: 14, fontWeight: 600,
            fontFamily: 'inherit',
            fontVariantNumeric: 'tabular-nums',
          }}
        />
      ) : (
        <div className="mono-num" style={{ fontSize: 14, fontWeight: 600, marginTop: 3 }}>
          {value > 0 ? '$' + Number(value).toLocaleString() : '-'}
        </div>
      )}
    </div>
  );
}

// Inline-editable text. Click to edit; Enter or blur saves; Esc cancels.
function InlineText({ value, onSave, placeholder, style, editStyle, required, type = 'text' }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);

  useEffect(() => { setDraft(value); }, [value]);

  const commit = () => {
    const v = (draft || '').trim();
    if (required && !v) { setDraft(value); setEditing(false); return; }
    if (v !== (value || '')) onSave(v);
    setEditing(false);
  };

  if (editing) {
    return (
      <input
        type={type}
        autoFocus value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.target.blur();
          if (e.key === 'Escape') { setDraft(value); setEditing(false); }
        }}
        placeholder={placeholder}
        style={{
          width: '100%',
          border: 0, outline: 'none',
          background: 'transparent', color: 'var(--fg)',
          padding: '2px 0', borderBottom: '1px solid var(--accent)',
          fontFamily: 'inherit', ...editStyle,
        }}
      />
    );
  }

  return (
    <button onClick={() => setEditing(true)} title="Click to edit" style={{
      display: 'block', width: '100%', textAlign: 'left',
      padding: '2px 0', border: 0, background: 'transparent', cursor: 'text',
      ...style,
    }}>
      {value || <span style={{ color: 'var(--muted-2)', fontStyle: 'italic' }}>{placeholder}</span>}
    </button>
  );
}

// "Referred by" picker. Lazily loads the client list on first open so the
// drawer stays light; saving writes clients.referred_by_client_id, which is
// exactly what referral-type reward rules count when auto-detecting earned
// rewards.
function ReferredByRow({ client, onSave }) {
  const [others, setOthers] = useState(null); // null = not loaded yet
  useEffect(() => {
    let live = true;
    api.get('/clients')
      .then((r) => live && setOthers((r.clients || []).filter((c) => c.id !== client.id)))
      .catch(() => live && setOthers([]));
    return () => { live = false; };
  }, [client.id]);

  const referrer = (others || []).find((c) => c.id === client.referredByClientId);
  return (
    <div>
      <Section label="Referred by"/>
      <select
        value={client.referredByClientId || ''}
        onChange={(e) => onSave({ referredByClientId: e.target.value || null })}
        disabled={others === null}
        style={{
          width: '100%', padding: '7px 10px', borderRadius: 8, fontSize: 12.5,
          background: 'var(--surface)', border: '1px solid var(--border-strong)',
          color: client.referredByClientId ? 'var(--fg)' : 'var(--muted)', outline: 'none',
        }}>
        <option value="">No one / not a referral</option>
        {(others || []).map((c) => (
          <option key={c.id} value={c.id}>{c.name}{c.email ? ` · ${c.email}` : ''}</option>
        ))}
        {/* Keep an unknown/legacy referrer visible instead of silently blanking */}
        {client.referredByClientId && others !== null && !referrer && (
          <option value={client.referredByClientId}>(former client)</option>
        )}
      </select>
      <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 5 }}>
        Feeds referral rewards: if you have a referral rule in Rewards, the referrer earns it automatically.
      </div>
    </div>
  );
}

function Tags({ client, onSave }) {
  const [tagInput, setTagInput] = useState('');

  const addTag = () => {
    const t = tagInput.trim();
    if (!t) return;
    if ((client.tags || []).includes(t)) { setTagInput(''); return; }
    onSave({ tags: [...(client.tags || []), t] });
    setTagInput('');
  };
  const removeTag = (t) => onSave({ tags: (client.tags || []).filter((x) => x !== t) });

  return (
    <div>
      <Section label="Tags"/>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
        {(client.tags || []).map((t) => (
          <span key={t} style={{
            padding: '3px 10px', borderRadius: 99, background: 'var(--surface-2)',
            border: '1px solid var(--border)', fontSize: 11.5,
            display: 'inline-flex', alignItems: 'center', gap: 6,
          }}>
            {t}
            <button onClick={() => removeTag(t)} className="btn btn-ghost" style={{ padding: 0, color: 'var(--muted)' }} aria-label="Remove">
              <Icons.X size={10}/>
            </button>
          </span>
        ))}
        <input value={tagInput} onChange={(e) => setTagInput(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && addTag()}
          onBlur={addTag}
          placeholder="+ add tag"
          style={{
            padding: '3px 10px', borderRadius: 99, border: '1px dashed var(--border-strong)',
            background: 'transparent', fontSize: 11.5, outline: 0, width: 100, color: 'var(--fg)',
          }}/>
      </div>
    </div>
  );
}

function Notes({ client, onSave }) {
  const [draft, setDraft] = useState(client.notes || '');
  useEffect(() => { setDraft(client.notes || ''); }, [client.id, client.notes]);

  return (
    <div>
      <Section label="Private note"/>
      <textarea
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => draft !== (client.notes || '') && onSave({ notes: draft })}
        placeholder="Anything useful to remember about this client…"
        style={{
          width: '100%', padding: 12, borderRadius: 10,
          fontFamily: 'inherit', fontSize: 13,
          border: '1px solid var(--border-strong)', background: 'var(--surface-2)',
          color: 'var(--fg)', minHeight: 80, resize: 'vertical', outline: 0,
        }}/>
    </div>
  );
}

// Tiny chip + toggle: shows "SMS on/off" next to the phone number.
// Clicking flips smsConsent on the parent. Owners use this to record
// consent collected on paper / verbally; the public booking form sets
// it at booking time too.
function SmsConsentToggle({ consentAt, stoppedAt, onToggle }) {
  const on = !!consentAt;
  // The client texted STOP: only they can turn texts back on.
  if (!on && stoppedAt) {
    return (
      <span title={`Texted STOP on ${new Date(stoppedAt).toLocaleDateString([], { dateStyle: 'medium' })}. Only the client can turn texts back on, by texting START or in their own Ivy settings.`}
        style={{
          display: 'inline-flex', alignItems: 'center', gap: 5,
          padding: '2px 8px', borderRadius: 99, background: 'var(--surface-2)',
          border: '1px solid var(--border)', color: 'var(--muted)',
          fontSize: 10.5, fontWeight: 700, letterSpacing: '0.04em', textTransform: 'uppercase',
        }}>
        <span style={{ width: 6, height: 6, borderRadius: 99, background: 'var(--danger)' }}/>
        Texted STOP
      </span>
    );
  }
  return (
    <button type="button" onClick={() => onToggle(!on)}
      title={on
        ? `SMS consent recorded ${new Date(consentAt).toLocaleDateString([], { dateStyle: 'medium' })}. Click to revoke.`
        : 'No SMS consent on file. Click to record consent.'}
      style={{
        display: 'inline-flex', alignItems: 'center', gap: 5,
        padding: '2px 8px', borderRadius: 99,
        background: on ? 'color-mix(in srgb, var(--ok) 14%, transparent)' : 'var(--surface-2)',
        border: `1px solid ${on ? 'color-mix(in srgb, var(--ok) 35%, transparent)' : 'var(--border)'}`,
        color: on ? 'var(--ok)' : 'var(--muted)',
        fontSize: 10.5, fontWeight: 700, letterSpacing: '0.04em',
        textTransform: 'uppercase', cursor: 'pointer',
      }}>
      <span style={{
        width: 6, height: 6, borderRadius: 99,
        background: on ? 'var(--ok)' : 'var(--muted)',
      }}/>
      SMS {on ? 'on' : 'off'}
    </button>
  );
}

// Per-client packages list + sell button. Loads on mount, refreshes
// after each sale / edit. Renders as a section inside the drawer body.
function ClientPackages({ client }) {
  const [packages, setPackages] = useState(null);
  const [templates, setTemplates] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr]   = useState(null);
  const [showSell, setShowSell] = useState(false);
  // "Offer a new one" on a used-up package preselects its template.
  const [sellPreset, setSellPreset] = useState(null);
  // Refund flow for a bundle bought online: confirm step with an amount
  // (dollars, blank = everything left) and a reason, like the invoice editor.
  const [refundId, setRefundId] = useState(null);
  const [refundAmount, setRefundAmount] = useState('');
  const [refundReason, setRefundReason] = useState('');
  const [refundNote, setRefundNote] = useState(null);

  const load = async () => {
    try {
      const [cp, tp] = await Promise.all([
        api.get(`/clients/${client.id}/packages`),
        api.get('/packages'),
      ]);
      setPackages(cp.packages || []);
      setTemplates((tp.packages || []).filter((p) => p.active));
    } catch (e) { setErr(e.message); }
  };
  useEffect(() => { load(); }, [client.id]);

  const sell = async (body) => {
    setBusy(true); setErr(null);
    try {
      await api.post(`/clients/${client.id}/packages`, body);
      await load();
      setShowSell(false);
    } catch (e) { setErr(e.message || 'Could not sell package'); }
    finally { setBusy(false); }
  };

  const adjustCredits = async (cpId, delta) => {
    try {
      await api.patch(`/clients/${client.id}/packages/${cpId}`, { addCredits: delta });
      await load();
    } catch (e) { setErr(e.message); }
  };

  const cancel = async (cpId) => {
    if (!(await confirmAction({ title: 'Cancel this package?', body: 'Outstanding credits will be lost.', confirmLabel: 'Cancel package', cancelLabel: 'Keep package', danger: true }))) return;
    try {
      await api.del(`/clients/${client.id}/packages/${cpId}`);
      await load();
    } catch (e) { setErr(e.message); }
  };

  const refund = async (p) => {
    setBusy(true); setErr(null);
    try {
      const amountCents = refundAmount === '' ? null : Math.round(Number(refundAmount) * 100);
      const r = await api.post('/packages/refund', { id: p.id, amountCents, reason: refundReason || null });
      setRefundNote(`Refunded $${(r.refund.amountCents / 100).toFixed(2)} on ${p.name}${r.refund.fullyRefunded ? '; the remaining sessions were cancelled.' : '.'}`);
      setRefundId(null); setRefundAmount(''); setRefundReason('');
      await load();
    } catch (e) { setErr(e.message || 'Refund failed'); }
    finally { setBusy(false); }
  };

  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
        <Section label="Packages"/>
        <button onClick={() => { setSellPreset(null); setShowSell(!showSell); }} className="btn btn-ghost"
          style={{ padding: '4px 10px', fontSize: 12, color: 'var(--accent)' }}>
          {showSell ? 'Cancel' : '+ Sell package'}
        </button>
      </div>

      {err && (
        <div style={{
          padding: '6px 10px', borderRadius: 8, marginBottom: 10,
          background: 'rgba(155,44,44,0.08)', border: '1px solid rgba(155,44,44,0.25)',
          color: 'var(--danger)', fontSize: 12,
        }}>{err}</div>
      )}

      {refundNote && <div style={{ fontSize: 12, color: 'var(--ok)', marginBottom: 10 }}>{refundNote}</div>}

      {showSell && templates !== null && (
        <SellPackageForm key={sellPreset || 'new'} templates={templates} busy={busy} presetId={sellPreset}
          onSubmit={sell} onCancel={() => setShowSell(false)}/>
      )}

      {packages === null ? (
        <div style={{ fontSize: 12, color: 'var(--muted)' }}>Loading packages…</div>
      ) : packages.length === 0 ? (
        <div style={{ fontSize: 12.5, color: 'var(--muted)' }}>
          No packages yet. Sell one to give them upfront credits.
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {packages.map((p) => {
            // One word from the server (older servers: derived here).
            const state = p.state || (p.status === 'cancelled' ? 'ended'
              : (p.creditsRemaining <= 0 || p.status === 'exhausted') ? 'used_up'
              : (p.expiresAt && p.daysToExpiry != null && p.daysToExpiry <= 0) ? 'expired' : 'active');
            const label = state === 'active' ? 'Active' : state === 'used_up' ? 'Used up' : state === 'expired' ? 'Expired' : 'Cancelled';
            const tone =
              state === 'active'  ? 'var(--ok)' :
              state === 'used_up' ? 'var(--muted)' :
              state === 'expired' ? 'var(--warn)' :
                                    'var(--danger)';
            const spent = state === 'used_up' || state === 'expired';
            const canOfferSame = spent && p.packageId && p.templateActive
              && (templates || []).some((t) => t.id === p.packageId);
            const priceCents = Math.round(Number(p.price || 0) * 100);
            const refundLeftCents = Math.max(0, priceCents - Number(p.refundedCents || 0));
            const refundable = p.paidOnline && refundLeftCents > 0;
            const confirming = refundId === p.id;
            return (
              <div key={p.id} style={{
                padding: 12, borderRadius: 10,
                background: 'var(--surface-2)', border: '1px solid var(--border)',
              }}>
                <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
                  <span style={{ fontSize: 13.5, fontWeight: 600 }}>{p.name}</span>
                  <span style={{
                    fontSize: 10, padding: '1px 7px', borderRadius: 99,
                    background: 'color-mix(in srgb, ' + tone + ' 14%, transparent)',
                    color: tone, fontWeight: 600,
                    letterSpacing: '0.06em', textTransform: 'uppercase',
                  }}>{label}</span>
                  <span style={{ marginLeft: 'auto', fontSize: 12, color: 'var(--muted)' }}>
                    ${Number(p.price).toFixed(0)}{Number(p.refundedCents) > 0 ? ` · $${(Number(p.refundedCents) / 100).toFixed(2)} refunded` : ''}
                  </span>
                </div>
                <div style={{
                  display: 'flex', alignItems: 'center', gap: 12, marginTop: 8,
                  fontSize: 12.5, color: 'var(--fg-2)',
                }}>
                  <span>
                    <strong>{p.creditsRemaining}</strong> of {p.creditsTotal} sessions left
                    {p.sessionsBooked > 0 ? ` · ${p.sessionsBooked} booked` : ''}
                  </span>
                  {p.expiresAt && (
                    <span style={{ color: 'var(--muted)' }}>
                      {p.daysToExpiry > 0 ? `expires in ${p.daysToExpiry}d` : 'expired'}
                    </span>
                  )}
                </div>
                <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 4, overflowWrap: 'anywhere' }}>
                  Good for: {p.serviceNames?.length > 0 ? p.serviceNames.join(', ') : (p.serviceIds?.length > 0 ? 'a removed service' : 'any service')}
                </div>
                {spent && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginTop: 8, fontSize: 12 }}>
                    <span style={{ color: 'var(--fg-2)', flex: '1 1 160px' }}>
                      {state === 'used_up' ? 'All sessions used.' : 'This package expired.'} Offer them a new one?
                    </span>
                    <button type="button" className="btn btn-primary" style={{ fontSize: 11.5, padding: '4px 10px' }}
                      onClick={() => { setSellPreset(canOfferSame ? p.packageId : null); setShowSell(true); setErr(null); }}>
                      Offer a new one
                    </button>
                  </div>
                )}
                {state === 'active' && (
                  <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
                    <button onClick={() => adjustCredits(p.id, +1)}
                      className="btn btn-ghost" style={{ fontSize: 11.5, padding: '3px 8px' }}>
                      +1 credit
                    </button>
                    <button onClick={() => adjustCredits(p.id, -1)}
                      className="btn btn-ghost" style={{ fontSize: 11.5, padding: '3px 8px' }}>
                      −1 credit
                    </button>
                    <button onClick={() => cancel(p.id)}
                      className="btn btn-ghost"
                      style={{ fontSize: 11.5, padding: '3px 8px', color: 'var(--danger)', marginLeft: 'auto' }}>
                      Cancel
                    </button>
                  </div>
                )}
                {(refundable || confirming) && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginTop: 8, fontSize: 11.5 }}>
                    {confirming ? (
                      <>
                        <span style={{ color: 'var(--muted)', width: '100%' }}>
                          Refund up to ${(refundLeftCents / 100).toFixed(2)} through the card they paid with. A full refund cancels the remaining sessions.
                        </span>
                        <input type="number" min="0.01" step="0.01" max={(refundLeftCents / 100).toFixed(2)} value={refundAmount}
                          onChange={(e) => setRefundAmount(e.target.value)} placeholder={(refundLeftCents / 100).toFixed(2)}
                          aria-label="Refund amount" style={{ width: 90, padding: '4px 8px', borderRadius: 6, border: '1px solid var(--border)', background: 'var(--surface)', color: 'var(--fg)', fontSize: 11.5 }}/>
                        <select value={refundReason} onChange={(e) => setRefundReason(e.target.value)} aria-label="Refund reason"
                          style={{ padding: '4px 6px', borderRadius: 6, border: '1px solid var(--border)', background: 'var(--surface)', color: 'var(--fg)', fontSize: 11.5 }}>
                          <option value="">Reason (optional)</option>
                          <option value="requested_by_customer">Customer requested</option>
                          <option value="duplicate">Charged twice</option>
                          <option value="fraudulent">Fraudulent</option>
                        </select>
                        <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => setRefundId(null)} style={{ fontSize: 11.5, padding: '3px 8px' }}>Cancel</button>
                        <button type="button" className="btn btn-primary" disabled={busy} onClick={() => refund(p)} style={{ fontSize: 11.5, padding: '3px 10px', background: 'var(--danger)' }}>
                          {busy ? 'Refunding…' : (refundAmount && Math.round(Number(refundAmount) * 100) < refundLeftCents ? 'Refund partial' : 'Refund full amount')}
                        </button>
                      </>
                    ) : (
                      <button type="button" className="btn btn-ghost" onClick={() => { setRefundId(p.id); setRefundAmount(''); setRefundReason(''); setErr(null); setRefundNote(null); }}
                        style={{ fontSize: 11.5, padding: '3px 8px', color: 'var(--danger)', marginLeft: 'auto' }}>
                        Refund{Number(p.refundedCents) > 0 ? ` ($${(refundLeftCents / 100).toFixed(2)} left)` : ''}
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function SellPackageForm({ templates, busy, onSubmit, onCancel, presetId = null }) {
  const [mode, setMode] = useState(templates.length > 0 ? 'template' : 'custom');
  const [packageId, setPackageId] = useState(
    (presetId && templates.some((t) => t.id === presetId)) ? presetId : (templates[0]?.id || ''));
  const [name, setName] = useState('');
  const [sessionCount, setSessionCount] = useState(5);
  const [price, setPrice] = useState('');
  const [expiryDays, setExpiryDays] = useState('');

  const submit = (e) => {
    e.preventDefault();
    if (mode === 'template') {
      if (!packageId) return;
      onSubmit({ packageId });
    } else {
      onSubmit({
        name: name.trim(),
        sessionCount: Number(sessionCount),
        price: Number(price || 0),
        expiryDays: expiryDays === '' ? null : Number(expiryDays),
      });
    }
  };

  return (
    <form onSubmit={submit} style={{
      padding: 12, marginBottom: 12, borderRadius: 10,
      background: 'var(--surface-2)', border: '1px dashed var(--border-strong)',
    }}>
      {templates.length > 0 && (
        <div style={{ display: 'flex', gap: 6, marginBottom: 10 }}>
          {[
            { id: 'template', label: 'From template' },
            { id: 'custom',   label: 'One-off' },
          ].map((t) => (
            <button key={t.id} type="button" onClick={() => setMode(t.id)}
              style={{
                fontSize: 12, padding: '4px 10px', borderRadius: 99, cursor: 'pointer',
                background: mode === t.id ? 'var(--fg)' : 'transparent',
                color: mode === t.id ? 'var(--page)' : 'var(--fg-2)',
                border: '1px solid ' + (mode === t.id ? 'var(--fg)' : 'var(--border)'),
              }}>{t.label}</button>
          ))}
        </div>
      )}

      {mode === 'template' ? (
        <select value={packageId} onChange={(e) => setPackageId(e.target.value)}
          style={{
            width: '100%', padding: '7px 10px', borderRadius: 8,
            border: '1px solid var(--border-strong)', background: 'var(--surface)',
            color: 'var(--fg)', fontSize: 13,
          }}>
          {templates.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name} - {p.sessionCount} sessions · ${Number(p.price).toFixed(0)}
            </option>
          ))}
        </select>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <input value={name} onChange={(e) => setName(e.target.value)}
            placeholder="Name (e.g. 5 comp sessions)" required
            style={{ padding: '7px 10px', borderRadius: 8, border: '1px solid var(--border-strong)',
              background: 'var(--surface)', color: 'var(--fg)', fontSize: 13 }}/>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 6 }}>
            <input type="number" min="1" value={sessionCount}
              onChange={(e) => setSessionCount(e.target.value)} placeholder="Sessions"
              style={{ padding: '7px 10px', borderRadius: 8, border: '1px solid var(--border-strong)',
                background: 'var(--surface)', color: 'var(--fg)', fontSize: 13 }}/>
            <input type="number" min="0" step="0.01" value={price}
              onChange={(e) => setPrice(e.target.value)} placeholder="Price"
              style={{ padding: '7px 10px', borderRadius: 8, border: '1px solid var(--border-strong)',
                background: 'var(--surface)', color: 'var(--fg)', fontSize: 13 }}/>
            <input type="number" min="1" value={expiryDays}
              onChange={(e) => setExpiryDays(e.target.value)} placeholder="Expiry days"
              style={{ padding: '7px 10px', borderRadius: 8, border: '1px solid var(--border-strong)',
                background: 'var(--surface)', color: 'var(--fg)', fontSize: 13 }}/>
          </div>
        </div>
      )}

      {/* Nothing is charged here, and a newcomer reading "Sell" assumes it is. */}
      <p data-testid="sell-package-no-charge" style={{ margin: '10px 0 0', fontSize: 12, lineHeight: 1.5, color: 'var(--fg-2)' }}>
        This adds the sessions to the client's account straight away. It does not take payment
        or send an invoice: collect the money yourself, or send an invoice from Money.
      </p>

      <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
        <button type="button" onClick={onCancel}
          className="btn btn-outline" style={{ flex: 1, fontSize: 12 }}>Cancel</button>
        <button type="submit" disabled={busy}
          className="btn btn-primary" style={{ flex: 2, fontSize: 12 }}>
          {busy ? 'Adding…' : 'Add sessions, no charge'}
        </button>
      </div>
    </form>
  );
}


// ─── Profile photo + attachments ────────────────────────────────────

// Avatar that doubles as a photo upload trigger. Click → file picker;
// a long-press would be nice on mobile but the regular tap is enough
// for the v1. Falls back to the initials chip when no photo is set.
function ClientAvatar({ initials, photoUrl, onChange }) {
  const fileRef = useRef(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);

  const pick = async (raw) => {
    if (!raw) return;
    if (!raw.type.startsWith("image/")) { setErr("Pick an image"); return; }
    if (raw.size > 16 * 1024 * 1024) { setErr("Under 16 MB"); return; }
    setErr(null); setBusy(true);
    try {
      // Resize + strip EXIF (incl. GPS) in the browser before upload.
      // See src/lib/imagePipeline.js - turns 8-MB phone photos into
      // 200-KB web-friendly JPEGs without privacy leaks.
      const file = await processImageForUpload(raw);
      const ext = (file.name.split(".").pop() || "jpg").toLowerCase().slice(0, 5);
      const blob = await upload(`clients/photo-${Date.now()}.${ext}`, file, {
        access: "public",
        handleUploadUrl: "/api/clients/upload-token",
        contentType: file.type || "image/jpeg",
      });
      onChange(blob.url);
    } catch (e) {
      setErr(e.message || "Upload failed");
    } finally { setBusy(false); }
  };

  return (
    <div style={{ position: "relative", flexShrink: 0 }}>
      <input ref={fileRef} type="file"
        accept="image/jpeg,image/png,image/webp,image/heic,image/heif"
        onChange={(e) => { pick(e.target.files?.[0]); e.target.value = ""; }}
        style={{ display: "none" }}/>
      <button type="button" onClick={() => fileRef.current?.click()} disabled={busy}
        title={photoUrl ? "Replace photo" : "Add photo"}
        aria-label={photoUrl ? "Replace photo" : "Add photo"}
        style={{
          width: 52, height: 52, borderRadius: 99, padding: 0,
          background: photoUrl ? `url(${photoUrl}) center/cover` : "var(--accent-soft)",
          color: "var(--accent)",
          border: photoUrl ? "1px solid var(--border)" : "none",
          display: "flex", alignItems: "center", justifyContent: "center",
          fontSize: 18, fontWeight: 600,
          cursor: busy ? "default" : "pointer",
          opacity: busy ? 0.6 : 1,
        }}>
        {!photoUrl && initials}
      </button>
      {photoUrl && (
        <button type="button" onClick={() => onChange("")} disabled={busy}
          title="Remove photo" aria-label="Remove photo"
          style={{
            position: "absolute", bottom: -4, right: -4,
            width: 20, height: 20, borderRadius: 999,
            border: "1px solid var(--border)",
            background: "var(--surface)", color: "var(--muted)",
            display: "flex", alignItems: "center", justifyContent: "center",
            cursor: "pointer",
          }}>
          <Icons.X size={10}/>
        </button>
      )}
      {err && (
        <div style={{
          position: "absolute", top: "100%", left: 0, marginTop: 4,
          fontSize: 10.5, color: "var(--danger)", whiteSpace: "nowrap",
        }}>{err}</div>
      )}
    </div>
  );
}

function ClientAttachments({ client, onSave }) {
  const fileRef = useRef(null);
  const items = Array.isArray(client.attachments) ? client.attachments : [];
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);

  const addFile = async (file) => {
    if (!file) return;
    if (file.size > 10 * 1024 * 1024) { setErr("Each file must be under 10 MB"); return; }
    setErr(null); setBusy(true);
    try {
      const ext = (file.name.split(".").pop() || "bin").toLowerCase().slice(0, 5);
      const blob = await upload(`clients/${client.id}-${Date.now()}.${ext}`, file, {
        access: "public",
        handleUploadUrl: "/api/clients/upload-token",
        contentType: file.type || "application/octet-stream",
      });
      const next = [
        ...items,
        { url: blob.url, type: file.type || "application/octet-stream", name: file.name, uploadedAt: new Date().toISOString() },
      ];
      await onSave({ attachments: next });
    } catch (e) {
      setErr(e.message || "Upload failed");
    } finally { setBusy(false); }
  };

  const removeAt = async (i) => {
    const next = items.filter((_, idx) => idx !== i);
    await onSave({ attachments: next });
  };

  return (
    <div style={{ marginTop: 22 }}>
      <Section label="Documents"/>
      <div style={{
        marginTop: 8, padding: 12, borderRadius: 12,
        background: "var(--surface-2)", border: "1px solid var(--border)",
      }}>
        <input ref={fileRef} type="file"
          accept="image/*,application/pdf,.doc,.docx,.xls,.xlsx,.csv,.txt"
          onChange={(e) => { addFile(e.target.files?.[0]); e.target.value = ""; }}
          style={{ display: "none" }}/>

        {items.length === 0 ? (
          <div style={{ fontSize: 12.5, color: "var(--muted)", lineHeight: 1.55, marginBottom: 10 }}>
            No documents yet. Add intake forms, before / after photos, signed agreements - anything you need to keep with this client.
          </div>
        ) : (
          <ul style={{ listStyle: "none", padding: 0, margin: 0, display: "flex", flexDirection: "column", gap: 8 }}>
            {items.map((a, i) => {
              const isImage = (a.type || "").startsWith("image/");
              return (
                <li key={a.url + i} style={{
                  display: "flex", alignItems: "center", gap: 10,
                  padding: "8px 10px", borderRadius: 10,
                  background: "var(--surface)", border: "1px solid var(--border)",
                }}>
                  {isImage ? (
                    <a href={safeHref(a.url)} target="_blank" rel="noreferrer"
                      style={{ flexShrink: 0, lineHeight: 0 }}>
                      <img src={a.url} alt={a.name || ""}
                        style={{ width: 40, height: 40, borderRadius: 8, objectFit: "cover" }}/>
                    </a>
                  ) : (
                    <div style={{
                      width: 40, height: 40, borderRadius: 8, flexShrink: 0,
                      background: "var(--surface-2)", color: "var(--muted)",
                      display: "flex", alignItems: "center", justifyContent: "center",
                    }}><Icons.FileIcon size={18} sw={1.6}/></div>
                  )}
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <a href={safeHref(a.url)} target="_blank" rel="noreferrer"
                      style={{
                        fontSize: 13, fontWeight: 500, color: "var(--fg)",
                        textDecoration: "none",
                        overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
                        display: "block",
                      }}>
                      {a.name || "Untitled"}
                    </a>
                    <div style={{ fontSize: 11, color: "var(--muted)", marginTop: 2 }}>
                      {a.uploadedAt ? new Date(a.uploadedAt).toLocaleDateString() : ""}
                    </div>
                  </div>
                  <button type="button" onClick={() => removeAt(i)}
                    title="Remove" aria-label="Remove"
                    className="btn btn-ghost"
                    style={{ padding: 4, color: "var(--muted)" }}>
                    <Icons.X size={13}/>
                  </button>
                </li>
              );
            })}
          </ul>
        )}

        <button type="button" disabled={busy} onClick={() => fileRef.current?.click()}
          className="btn btn-outline"
          style={{
            marginTop: items.length === 0 ? 0 : 10,
            fontSize: 12.5, padding: "6px 12px",
          }}>
          <Icons.Plus size={11} sw={2.2}/> {busy ? "Uploading…" : "Add file"}
        </button>

        {err && (
          <div style={{
            marginTop: 8, fontSize: 11.5, color: "var(--danger)",
          }}>{err}</div>
        )}
      </div>
    </div>
  );
}

// ─── Service log ───────────────────────────────────────────────────
//
// Lists every completion entry across this client's bookings. Each
// entry is one completed occurrence; recurring weekly bookings produce
// one row per completed week. Read-only - edits happen from the
// calendar's EventDrawer where the booking lives.
function ServiceLog({ clientId }) {
  const [entries, setEntries] = useState(null);
  const [err, setErr] = useState(null);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    let live = true;
    api.get('/clients/' + clientId + '/completions')
      .then((r) => { if (live) setEntries(r.entries || []); })
      .catch((e) => { if (live) setErr(e.message || 'Failed to load'); });
    return () => { live = false; };
  }, [clientId]);

  if (entries === null && !err) return null;
  const list = entries || [];
  const visible = expanded ? list : list.slice(0, 5);

  return (
    <div style={{ marginTop: 22 }}>
      <Section label={`Service log${list.length ? ` · ${list.length}` : ''}`}/>
      <div style={{
        marginTop: 8, padding: 12, borderRadius: 12,
        background: 'var(--surface-2)', border: '1px solid var(--border)',
      }}>
        {err && <div style={{ fontSize: 12, color: 'var(--danger)' }}>{err}</div>}
        {!err && list.length === 0 && (
          <div style={{ fontSize: 12.5, color: 'var(--muted)', lineHeight: 1.55 }}>
            No completed sessions logged yet. Mark a past booking complete in the calendar to start.
          </div>
        )}
        {!err && list.length > 0 && (
          <ul style={{ listStyle: 'none', padding: 0, margin: 0, display: 'flex', flexDirection: 'column', gap: 10 }}>
            {visible.map((e) => <ServiceLogEntry key={e.bookingId + '-' + e.occurrenceDate} entry={e}/>)}
          </ul>
        )}
        {!err && list.length > 5 && (
          <button className="btn btn-ghost" style={{ marginTop: 10, fontSize: 12 }}
            onClick={() => setExpanded((x) => !x)}>
            {expanded ? 'Show less' : `Show all (${list.length})`}
          </button>
        )}
      </div>
    </div>
  );
}

function ServiceLogEntry({ entry }) {
  const date = entry.completedAt ? new Date(entry.completedAt) : null;
  const occDate = entry.occurrenceDate
    ? new Date(entry.occurrenceDate + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
    : '';
  return (
    <li style={{
      padding: '10px 12px', borderRadius: 10,
      background: 'var(--surface)', border: '1px solid var(--border)',
    }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, marginBottom: 6 }}>
        <div style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--fg)' }}>
          {entry.serviceName || 'Session'}
        </div>
        <div style={{ fontSize: 11, color: 'var(--muted)' }}>{occDate}</div>
        {entry.staffName && (
          <div style={{ fontSize: 11, color: 'var(--muted)', marginLeft: 'auto' }}>by {entry.staffName}</div>
        )}
      </div>
      {entry.notes && (
        <div style={{ fontSize: 12.5, color: 'var(--fg-2)', lineHeight: 1.55, whiteSpace: 'pre-wrap', marginBottom: 6 }}>
          {entry.notes}
        </div>
      )}
      {Array.isArray(entry.attachments) && entry.attachments.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
          {entry.attachments.map((a, i) => {
            const isImage = (a.mimeType || '').startsWith('image/');
            return (
              <a key={a.url + i} href={safeHref(a.url)} target="_blank" rel="noopener noreferrer"
                style={{ textDecoration: 'none' }}>
                {isImage ? (
                  <img src={a.url} alt={a.filename || ''}
                    style={{ width: 48, height: 48, borderRadius: 6, objectFit: 'cover',
                      border: '1px solid var(--border)' }}/>
                ) : (
                  <div style={{
                    width: 48, height: 48, borderRadius: 6,
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                    background: 'var(--surface-2)', border: '1px solid var(--border)',
                    color: 'var(--muted)',
                  }}>
                    <Icons.FileIcon size={16} sw={1.6}/>
                  </div>
                )}
              </a>
            );
          })}
        </div>
      )}
      {!entry.visibleToClient && (
        <div style={{ marginTop: 6, fontSize: 11, color: 'var(--muted)' }}>
          Hidden from client portal.
        </div>
      )}
    </li>
  );
}

// ─── Per-client analytics ───────────────────────────────────────────
//
// Fetches /api/clients/analytics?id=<id> on mount and renders a tight
// 4-cell stats grid (show rate, total bookings, no-shows, avg cadence)
// + a list of every signed document tied to this client. Skipped for
// fresh leads who have no bookings to roll up.
// Portal-claim status + resend-invite button. Visible only on the
// owner-side ClientDrawer when the client has an email but hasn't
// finished claiming their Ivy portal account. One-click resend
// hits /api/clients/:id/resend-invite which bypasses the
// idempotency guard on the normal invite path.
function PortalInviteRow({ client }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  // The stamp from the last resend in this drawer (the list row the drawer
  // reads from is not refetched), else the one the client came with.
  const [sentAt, setSentAt] = useState(client.inviteSentAt || null);
  useEffect(() => { setSentAt(client.inviteSentAt || null); }, [client.id, client.inviteSentAt]);
  const lastSent = sentAt
    ? new Date(sentAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
    : null;

  const resend = async () => {
    setBusy(true); setMsg(null);
    try {
      const r = await api.post('/clients/' + client.id + '/resend-invite');
      if (r.sent && r.inviteSentAt) setSentAt(r.inviteSentAt);
      setMsg(r.sent
        ? 'Invite sent.'
        : (r.reason === 'muted'
            ? 'They have turned off emails from your business, so the invite was not sent.'
            : r.reason === 'workspace-quota-exceeded'
              ? "Not sent: you reached today's email limit. Try again tomorrow."
              : 'Could not send the invite.'));
    } catch (e) {
      setMsg(e.message || 'Could not send the invite');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{
      padding: '10px 12px', borderRadius: 10,
      background: 'var(--surface-2)', border: '1px solid var(--border)',
      display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap',
    }}>
      <div style={{ flex: 1, minWidth: 0, fontSize: 12.5, color: 'var(--fg-2)', lineHeight: 1.5 }}>
        <strong style={{ color: 'var(--fg)' }}>Portal not claimed yet.</strong>{' '}
        {lastSent ? `Invite sent ${lastSent}.` : 'No invite sent yet.'}
      </div>
      <button
        type="button"
        className="btn btn-outline"
        onClick={resend}
        disabled={busy}
        style={{ fontSize: 12, padding: '6px 10px' }}>
        <Icons.Mail size={12}/> {busy ? 'Sending…' : (lastSent ? 'Resend invite' : 'Send invite')}
      </button>
      {msg && (
        <div style={{ width: '100%', fontSize: 11.5, color: 'var(--muted)' }}>{msg}</div>
      )}
    </div>
  );
}

// "Email preferences" line: shows when this client unsubscribed from
// some or all of the business's emails (link, one-click, or their own
// portal). Read-only by design: only the client can turn their emails
// back on, so there is no toggle here. Renders nothing when the client
// never opted out.
function EmailOptOutRow({ clientId }) {
  const [data, setData] = useState(null);
  useEffect(() => {
    let live = true;
    setData(null);
    api.get('/clients/' + clientId + '/email-optouts')
      .then((r) => { if (live) setData(r); })
      .catch(() => { /* quiet: the drawer works without it */ });
    return () => { live = false; };
  }, [clientId]);
  const active = (data?.history || []).filter((h) => h.active);
  if (active.length === 0) return null;
  const fmt = (d) => new Date(d).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  const all = active.find((h) => h.type === 'all');
  const lines = all
    ? [`Unsubscribed from all emails on ${fmt(all.createdAt)}`]
    : active.map((h) => `Unsubscribed from ${h.label} on ${fmt(h.createdAt)}`);
  return (
    <div>
      <Section label="Email preferences"/>
      <div style={{
        padding: '10px 12px', borderRadius: 10,
        background: 'var(--surface-2)', border: '1px solid var(--border)',
        fontSize: 12.5, color: 'var(--fg-2)', lineHeight: 1.5,
      }}>
        {lines.map((l) => <div key={l} style={{ color: 'var(--fg)' }}>{l}</div>)}
        <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 4 }}>
          Only the client can resubscribe, from their own notification settings. Receipts still reach them, and you can still message them in Ivy.
        </div>
      </div>
    </div>
  );
}

// ─── Live health metrics block ─────────────────────────────────────
//
// Surfaces the four data points the owner needs to make decisions
// about the client right now: sessions left, monthly payment they're
// on the hook for, next payment due date, and trailing-30-day revenue.
// Loaded async on drawer-open so opening a drawer never blocks on
// these queries.
function ClientHealthMetrics({ clientId }) {
  const [metrics, setMetrics] = useState(null);
  const [err, setErr] = useState(null);
  useEffect(() => {
    let live = true;
    api.get('/clients/metrics?id=' + clientId)
      .then((r) => { if (live) setMetrics(r.metrics || {}); })
      .catch((e) => { if (live) setErr(e.message || 'Failed to load'); });
    return () => { live = false; };
  }, [clientId]);

  if (err) return null;
  if (!metrics) return null;
  const hasAny = metrics.sessionsLeft > 0 || metrics.packagesExhausted > 0
    || metrics.monthlyPaymentCents > 0 || metrics.dueDate || metrics.revenue30dCents > 0;
  if (!hasAny) return null;

  // Reject Invalid Date so a corrupted timestamp from the API never
  // reaches .toLocaleDateString() below (which throws on Invalid Date).
  let dueDate = null;
  if (metrics.dueDate) {
    const d = new Date(metrics.dueDate);
    if (Number.isFinite(d.getTime())) dueDate = d;
  }
  const dueDays = dueDate ? Math.ceil((dueDate - Date.now()) / 86400e3) : null;
  const dueTone = dueDays == null ? 'default' : dueDays < 0 ? 'danger' : dueDays <= 3 ? 'warn' : 'default';

  return (
    <div style={{ marginTop: 14 }}>
      <Section label="Health"/>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 10, marginTop: 6 }}>
        {(metrics.sessionsLeft > 0 || metrics.packagesExhausted > 0) && (
          <HealthStat
            label="Sessions left"
            value={metrics.sessionsLeft > 0 ? String(metrics.sessionsLeft) : '0'}
            tone={metrics.sessionsLeft === 0 ? 'danger' : metrics.sessionsLeft <= 1 ? 'warn' : 'default'}
            hint={metrics.sessionsLeft === 0
              ? 'Active package exhausted - time to offer a renewal'
              : metrics.sessionsLeft <= 1 ? 'Almost out - good moment to upsell' : null}
          />
        )}
        {metrics.monthlyPaymentCents > 0 && (
          <HealthStat
            label="Monthly"
            value={'$' + (metrics.monthlyPaymentCents / 100).toFixed(2)}
            tone="default"
            hint="From active memberships"
          />
        )}
        {dueDate && (
          <HealthStat
            label="Next due"
            value={dueDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}
            tone={dueTone}
            hint={metrics.dueDateKind === 'invoice'
              ? (dueDays < 0 ? `Invoice ${Math.abs(dueDays)} day${Math.abs(dueDays) === 1 ? '' : 's'} overdue` : 'Earliest unpaid invoice')
              : 'Next subscription charge'}
          />
        )}
        {metrics.revenue30dCents > 0 && (
          <HealthStat
            label="Last 30 days"
            value={'$' + (metrics.revenue30dCents / 100).toFixed(2)}
            tone="default"
            hint="Revenue from this client"
          />
        )}
      </div>
    </div>
  );
}

function HealthStat({ label, value, tone, hint }) {
  const tones = {
    default: { bg: 'var(--surface-2)', border: 'var(--border)',         fg: 'var(--fg)' },
    warn:    { bg: 'rgba(220,180,50,0.08)', border: 'rgba(220,180,50,0.4)', fg: '#a78a1f' },
    danger:  { bg: 'rgba(155,44,44,0.08)',  border: 'rgba(155,44,44,0.4)',  fg: 'var(--danger)' },
  };
  const t = tones[tone] || tones.default;
  return (
    <div style={{
      padding: '10px 12px', borderRadius: 10,
      background: t.bg, border: '1px solid ' + t.border,
    }}>
      <div style={{ fontSize: 10.5, color: 'var(--muted)', letterSpacing: '0.06em',
        textTransform: 'uppercase', fontWeight: 600 }}>{label}</div>
      <div style={{ fontSize: 18, fontWeight: 600, marginTop: 4, color: t.fg, fontFamily: 'var(--font-display)' }}>
        {value}
      </div>
      {hint && (
        <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 4, lineHeight: 1.4 }}>{hint}</div>
      )}
    </div>
  );
}

function ClientAnalyticsBlock({ client, windowDays }) {
  const navigate = useNavigate();
  const [data, setData] = useState(null);
  const [err, setErr] = useState(null);
  useEffect(() => {
    let live = true;
    setData(null); setErr(null);
    const qs = '/clients/analytics?id=' + encodeURIComponent(client.id)
      + (windowDays ? '&windowDays=' + encodeURIComponent(windowDays) : '');
    api.get(qs)
      .then((r) => { if (live) setData(r); })
      .catch((e) => { if (live) setErr(e); });
    return () => { live = false; };
  }, [client.id, windowDays]);

  if (err) return null; // silent - analytics are nice-to-have, never block the drawer
  if (!data) {
    return (
      <div style={{ marginTop: 18 }}>
        <Section label="Activity"/>
        <div style={{ fontSize: 12, color: 'var(--muted)', padding: '6px 2px' }}>Loading…</div>
      </div>
    );
  }

  // Hide the whole block if the client genuinely has nothing to report
  // (a brand-new lead with no bookings + no signed docs).
  const empty = data.totalBookings === 0 && data.signedDocumentsCount === 0;
  if (empty) return null;

  const showRatePct = data.showRate == null
    ? '-'
    : Math.round(data.showRate * 100) + '%';

  return (
    <div style={{ marginTop: 18 }}>
      <Section label="Activity"/>
      <div style={{
        display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: 8,
        marginTop: 6,
      }}>
        <MiniStat label="Show rate"   value={showRatePct}/>
        <MiniStat label="Bookings"    value={String(data.totalBookings)}/>
        <MiniStat label="No-shows"    value={String(data.noShowBookings)}/>
        <MiniStat
          label="Cadence"
          value={data.averageDaysBetweenBookings != null
            ? `${data.averageDaysBetweenBookings}d`
            : '-'}
        />
      </div>

      {data.totalBookings >= 3 && (
        <div style={{
          marginTop: 8, padding: '8px 10px',
          background: 'var(--surface-2)', borderRadius: 8,
          fontSize: 11.5, color: 'var(--muted)', lineHeight: 1.5,
        }}>
          {data.completedBookings} completed
          {data.cancelledBookings > 0 ? ` · ${data.cancelledBookings} cancelled` : ''}
          {data.totalRevenue > 0 ? ` · $${Math.round(data.totalRevenue).toLocaleString()} earned` : ''}
        </div>
      )}

      {data.signedDocumentsCount > 0 && (
        <div style={{ marginTop: 14 }}>
          <div style={{
            fontSize: 11, color: 'var(--muted)', textTransform: 'uppercase',
            letterSpacing: '0.06em', fontWeight: 600, marginBottom: 6,
          }}>
            Signed documents · {data.signedDocumentsCount}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {data.signedDocuments.map((d) => (
              // Opens the document, where the signed PDF and its
              // certificate are one tap away.
              <button type="button" key={d.id} onClick={() => navigate(`/documents?doc=${encodeURIComponent(d.id)}`)}
                title="Open the signed document"
                style={{
                display: 'flex', alignItems: 'center', gap: 8, width: '100%', textAlign: 'left', cursor: 'pointer',
                padding: '7px 10px', borderRadius: 8,
                background: 'var(--surface-2)', border: '1px solid var(--border)',
                fontSize: 12.5,
              }}>
                <Icons.Doc size={13} sw={1.7} stroke="var(--muted)"/>
                <span style={{
                  flex: 1, minWidth: 0,
                  overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                  color: 'var(--fg)',
                }}>{d.name}</span>
                <span style={{ fontSize: 11, color: 'var(--muted)' }}>
                  {d.signedAt
                    ? new Date(d.signedAt).toLocaleDateString([], { month: 'short', day: 'numeric', year: '2-digit' })
                    : ''}
                </span>
                <Icons.Arrow size={11} stroke="var(--muted)"/>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// ─── Folders for this client ─────────────────────────────────────────
// Every folder (project row) bound to this client, plus inline create.
// The full folder editor is the Folders view of the Clients tab;
// tapping a row hands the id back up so the page can open it there.
function ClientFoldersBlock({ client, onOpenFolder, onMakeFolder }) {
  const [projects, setProjects] = useState(null);
  const [adding, setAdding]     = useState(false);
  const [name, setName]         = useState('');
  const [busy, setBusy]         = useState(false);

  const load = () => {
    api.get('/projects?clientId=' + encodeURIComponent(client.id))
      .then((r) => setProjects(r.projects || []))
      .catch(() => setProjects([]));
  };
  useEffect(() => { load(); }, [client.id]);

  const createInline = async () => {
    if (!name.trim() || busy) return;
    setBusy(true);
    try {
      await api.post('/projects', { name: name.trim(), clientId: client.id });
      setName(''); setAdding(false);
      load();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ marginTop: 18 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
        <Section label="Folders"/>
        {!adding && (
          <button onClick={() => setAdding(true)} className="btn btn-ghost"
            style={{ padding: '4px 8px', fontSize: 11.5, color: 'var(--muted)' }}>
            + New
          </button>
        )}
      </div>

      {adding && (
        <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
          <input value={name} onChange={(e) => setName(e.target.value)}
            placeholder="Folder name (e.g. Smith wedding)"
            autoFocus disabled={busy}
            onKeyDown={(e) => { if (e.key === 'Enter') createInline(); if (e.key === 'Escape') { setAdding(false); setName(''); } }}
            style={{
              flex: 1, padding: '7px 10px', fontSize: 13,
              border: '1px solid var(--border)', borderRadius: 8,
              background: 'var(--surface-2)', outline: 'none',
            }}/>
          <button onClick={createInline} disabled={busy || !name.trim()} className="btn btn-primary"
            style={{ padding: '6px 10px', fontSize: 12 }}>
            {busy ? 'Saving…' : 'Create'}
          </button>
          <button onClick={() => { setAdding(false); setName(''); }} className="btn btn-ghost"
            style={{ padding: '6px 8px', fontSize: 12 }}>
            ×
          </button>
        </div>
      )}

      {projects === null ? (
        <div style={{ fontSize: 11.5, color: 'var(--muted)', padding: '4px 2px' }}>Loading…</div>
      ) : projects.length === 0 ? (
        !adding && (
          <button onClick={() => onMakeFolder?.()} style={{
            display: 'flex', alignItems: 'center', gap: 10, width: '100%', textAlign: 'left',
            padding: '10px 12px', borderRadius: 10, cursor: 'pointer', color: 'inherit',
            background: 'var(--surface-2)', border: '1px dashed var(--border-strong)',
          }}>
            <div style={{
              width: 32, height: 32, borderRadius: 9, flexShrink: 0,
              background: 'var(--accent-soft)', color: 'var(--accent)',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
            }}><Icons.Folder size={16} sw={1.8}/></div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>Turn {client.name.split(' ')[0]} into a folder</div>
              <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>All of their files in one place: bookings, invoices, quotes and documents.</div>
            </div>
          </button>
        )
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          {projects.map((p) => {
            // Build the counts subtitle once so we can skip the
            // orphan " · " separator when every count is zero.
            const countParts = p.counts
              ? Object.entries(p.counts)
                  .filter(([, v]) => v > 0)
                  .map(([k, v]) => `${v} ${k}`)
              : [];
            return (
              <button key={p.id}
                onClick={() => onOpenFolder?.(p.id)}
                style={{
                  display: 'flex', alignItems: 'center', gap: 8,
                  padding: '8px 10px', borderRadius: 8,
                  background: 'var(--surface-2)', border: '1px solid var(--border)',
                  color: 'var(--fg)', textAlign: 'left', cursor: 'pointer',
                }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 13, fontWeight: 550 }}>{p.name}</div>
                  <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 2 }}>
                    {[p.status, ...countParts].filter(Boolean).join(' · ')}
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
