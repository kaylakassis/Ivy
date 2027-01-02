// Owner-facing CRUD for package templates. New / Edit / Deactivate.
// Templates are workspace-wide; selling them to a specific client is a
// separate action from the ClientDrawer.
//
// Mounted from the Calendar action menu (next to Services + Availability)
// since packages are an extension of "what you offer", not "who you sold
// it to".
import React, { useEffect, useState } from 'react';
import { Icons } from '../../components/Icons.jsx';
import Drawer, { inputSty } from './Drawer.jsx';
import VisibilityPicker from '../../components/VisibilityPicker.jsx';
import { api } from '../../lib/api.js';

import { labelled } from '../../lib/labelled.js';
export default function PackagesDrawer({ services, settings = null, onPatchSettings = null, onClose, inline = false }) {
  const [packages, setPackages] = useState(null);
  const [editing, setEditing]   = useState(null); // null = list view, {} = new, row = edit
  const [confirmDelete, setConfirmDelete] = useState(null); // { pkg, outstanding }
  const [err, setErr]           = useState(null);

  const load = async () => {
    try {
      const r = await api.get('/packages');
      setPackages(r.packages || []);
    } catch (e) { setErr(e.message); }
  };
  useEffect(() => { load(); }, []);

  const hide = async (id) => {
    setErr(null);
    try { await api.del('/packages/' + id); await load(); }
    catch (e) { setErr(e.message); }
  };

  // Two-phase delete: first attempt hard-delete; if outstanding credits
  // exist the API returns 409 with { outstanding } so we can surface the
  // warning. Confirming re-runs with confirm=1.
  const startDelete = async (pkg) => {
    setErr(null);
    try {
      await api.del('/packages/' + pkg.id + '?hard=1');
      await load();
    } catch (e) {
      // 409 from the API → re-show as a confirmation dialog. api.js
      // attaches the parsed body on `e.details`. Fall back to row-level
      // stats if the server didn't surface them (older deployments).
      const outstanding = e?.details?.outstanding
        || { clients: pkg.outstandingClients || 0, credits: pkg.outstandingCredits || 0 };
      if (e?.status === 409 || (outstanding.clients || 0) > 0) {
        setConfirmDelete({ pkg, outstanding });
      } else {
        setErr(e.message || 'Could not delete package');
      }
    }
  };
  const confirmHardDelete = async () => {
    if (!confirmDelete?.pkg) return;
    setErr(null);
    try {
      await api.del('/packages/' + confirmDelete.pkg.id + '?hard=1&confirm=1');
      setConfirmDelete(null);
      await load();
    } catch (e) {
      setErr(e.message || 'Could not delete package');
      setConfirmDelete(null);
    }
  };

  const sub = editing
    ? <PackageEditor pkg={editing} services={services} onCancel={() => setEditing(null)}
        onSaved={async () => { await load(); setEditing(null); }}/>
    : <>
        <PackageList packages={packages} services={services}
          onNew={() => setEditing({})} onEdit={(p) => setEditing(p)}
          onHide={hide} onDelete={startDelete}/>
        {settings && onPatchSettings && (
          <UseOnSetting value={settings.packageUseOn || 'booking'} onSave={onPatchSettings}/>
        )}
      </>;

  return (
    <Drawer title="Packages"
      subtitle="Bundle multiple sessions into one upfront purchase. To give one to a client, open the client and press Sell package."
      onClose={onClose} inline={inline}>
      {err && (
        <div style={{
          padding: '8px 12px', borderRadius: 8, marginBottom: 12,
          background: 'rgba(155,44,44,0.08)', border: '1px solid rgba(155,44,44,0.25)',
          color: 'var(--danger)', fontSize: 12.5,
        }}>{err}</div>
      )}
      {sub}
      {confirmDelete && (
        <DeleteWarning pkg={confirmDelete.pkg} outstanding={confirmDelete.outstanding}
          onCancel={() => setConfirmDelete(null)} onConfirm={confirmHardDelete}/>
      )}
    </Drawer>
  );
}

// Warns the owner before hard-deleting a package template that still
// has active client_packages tied to it. Existing buyers keep their
// credits (FK is ON DELETE SET NULL) - the consequence is purely that
// the template disappears from the templates list and can no longer be
// resold under that name.
function DeleteWarning({ pkg, outstanding, onCancel, onConfirm }) {
  const [busy, setBusy] = useState(false);
  const submit = async () => { setBusy(true); await onConfirm(); };
  const { clients, credits } = outstanding || {};
  return (
    <div role="dialog" onClick={onCancel} style={{
      position: 'fixed', inset: 0, zIndex: 240,
      background: 'rgba(0,0,0,0.55)',
      display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20,
    }}>
      <div onClick={(e) => e.stopPropagation()} className="card"
        style={{ width: '100%', maxWidth: 420, padding: 24 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12 }}>
          <div style={{
            width: 34, height: 34, borderRadius: 10,
            background: 'rgba(155,44,44,0.12)', color: 'var(--danger)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
          }}><Icons.Trash size={16}/></div>
          <h3 style={{ margin: 0, fontSize: 16, fontWeight: 600, flex: 1 }}>
            Delete this package template?
          </h3>
        </div>
        <p style={{ margin: '4px 0 10px', fontSize: 13, color: 'var(--fg-2)', lineHeight: 1.55 }}>
          <strong>{clients}</strong> client{clients === 1 ? '' : 's'} still
          {' '}{clients === 1 ? 'has' : 'have'} an active <em>{pkg.name}</em> with
          {' '}<strong>{credits}</strong> credit{credits === 1 ? '' : 's'} remaining.
        </p>
        <p style={{ margin: '0 0 14px', fontSize: 13, color: 'var(--fg-2)', lineHeight: 1.55 }}>
          They'll keep being able to redeem those sessions - their package
          stays linked to their account. You just won't be able to sell
          this template again. (If you'd rather keep it around but hide
          it from the sale picker, use <strong>Hide</strong> instead.)
        </p>
        <div style={{ display: 'flex', gap: 10 }}>
          <button onClick={onCancel} className="btn btn-outline"
            style={{ flex: 1, justifyContent: 'center' }}>Cancel</button>
          <button onClick={submit} disabled={busy} className="btn btn-primary"
            style={{
              flex: 1, justifyContent: 'center',
              background: 'var(--danger)', borderColor: 'var(--danger)', color: '#fff',
              opacity: busy ? 0.6 : 1,
            }}>
            {busy ? 'Deleting…' : 'Delete forever'}
          </button>
        </div>
      </div>
    </div>
  );
}

function PackageList({ packages, services, onNew, onEdit, onHide, onDelete }) {
  const serviceById = new Map((services || []).map((s) => [s.id, s]));

  if (packages === null) {
    return <div style={{ fontSize: 12, color: 'var(--muted)' }}>Loading…</div>;
  }
  return (
    <>
      <button onClick={onNew} className="btn btn-primary"
        style={{ width: '100%', justifyContent: 'center', marginBottom: 14 }}>
        <Icons.Plus size={13} sw={2}/> New package
      </button>

      {packages.length === 0 ? (
        <div style={{
          padding: 24, borderRadius: 10, border: '1px dashed var(--border-strong)',
          textAlign: 'center', color: 'var(--muted)', fontSize: 13, lineHeight: 1.5,
        }}>
          No packages yet. Common shapes:<br/>
          "5 sessions for $400" · "10-pack of any service" · "Monthly retainer"
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {packages.map((p) => (
            <div key={p.id} className="card" style={{
              padding: 14, display: 'flex', alignItems: 'center', gap: 12,
              opacity: p.active ? 1 : 0.55,
            }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <span style={{ fontWeight: 600, fontSize: 14 }}>{p.name}</span>
                  {!p.active && (
                    <span style={{ fontSize: 10, padding: '1px 7px', borderRadius: 99,
                      background: 'var(--surface-2)', color: 'var(--muted)',
                      letterSpacing: '0.06em', textTransform: 'uppercase', fontWeight: 600 }}>
                      Hidden
                    </span>
                  )}
                </div>
                <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 3 }}>
                  {p.sessionCount} session{p.sessionCount === 1 ? '' : 's'}
                  {' · '}${Number(p.price).toFixed(0)}
                  {p.expiryDays ? ` · expires after ${p.expiryDays}d` : ''}
                  {p.serviceIds?.length > 0
                    ? ` · Good for: ${p.serviceIds.map((id) => serviceById.get(id)?.name).filter(Boolean).join(', ') || 'a removed service'}`
                    : ' · Good for: any service'}
                </div>
                {p.description && (
                  <div style={{ fontSize: 12, color: 'var(--fg-2)', marginTop: 4 }}>{p.description}</div>
                )}
              </div>
              <button onClick={() => onEdit(p)} className="btn btn-ghost" style={{ padding: '4px 10px', fontSize: 12 }}>
                Edit
              </button>
              {p.active && (
                <button onClick={() => onHide(p.id)} className="btn btn-ghost"
                  style={{ padding: '4px 10px', fontSize: 12, color: 'var(--muted)' }}
                  title="Stop selling this package without affecting existing buyers">
                  Hide
                </button>
              )}
              <button onClick={() => onDelete(p)} className="btn btn-ghost"
                style={{ padding: '4px 8px', fontSize: 12, color: 'var(--danger)' }}
                title={p.outstandingClients > 0
                  ? `${p.outstandingClients} client${p.outstandingClients === 1 ? '' : 's'} still using this - you'll get a confirmation`
                  : 'Delete this template'}>
                <Icons.Trash size={12}/>
              </button>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

function PackageEditor({ pkg, services, onCancel, onSaved }) {
  const isNew = !pkg.id;
  const [name, setName]                 = useState(pkg.name || '');
  const [description, setDescription]   = useState(pkg.description || '');
  const [sessionCount, setSessionCount] = useState(pkg.sessionCount ?? 5);
  const [price, setPrice]               = useState(pkg.price ?? '');
  const [expiryDays, setExpiryDays]     = useState(pkg.expiryDays ?? '');
  const [serviceIds, setServiceIds]     = useState(pkg.serviceIds || []);
  // 'any' = every service (stored as an empty list), 'some' = only the
  // ticked ones. Kept separately so "Only these" with nothing ticked yet
  // doesn't silently mean "any".
  const [scope, setScope]               = useState((pkg.serviceIds || []).length > 0 ? 'some' : 'any');
  const [active, setActive]             = useState(pkg.active !== false);
  const [visibility, setVisibility]     = useState(pkg.visibility || 'public');
  const [busy, setBusy] = useState(false);
  const [err, setErr]   = useState(null);

  const submit = async (e) => {
    e.preventDefault();
    if (scope === 'some' && serviceIds.length === 0) {
      setErr('Tick at least one service, or choose Any service.');
      return;
    }
    setBusy(true); setErr(null);
    try {
      const body = {
        name: name.trim(),
        description: description.trim() || null,
        sessionCount: Number(sessionCount),
        price: Number(price || 0),
        expiryDays: expiryDays === '' ? null : Number(expiryDays),
        serviceIds: scope === 'any' ? [] : serviceIds,
        active,
        visibility,
      };
      if (isNew) await api.post('/packages', body);
      else       await api.patch('/packages/' + pkg.id, body);
      onSaved();
    } catch (e2) {
      setErr(e2.message || 'Could not save');
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 14 }}>
        <button type="button" onClick={onCancel}
          className="btn btn-ghost" style={{ padding: 6 }} aria-label="Back">
          <Icons.Arrow size={14} sw={2} style={{ transform: 'rotate(180deg)' }}/>
        </button>
        <span style={{ fontSize: 13.5, fontWeight: 600 }}>
          {isNew ? 'New package' : 'Edit package'}
        </span>
      </div>

      <Field label="Name">
        <input value={name} onChange={(e) => setName(e.target.value.slice(0, 120))}
          placeholder="10-pack of Cut & Style" style={inputSty} required/>
      </Field>

      <div className="form-2col">
        <Field label="Sessions" hint="Total credits the bundle includes.">
          <input type="number" min="1" max="1000"
            value={sessionCount} onChange={(e) => setSessionCount(e.target.value)}
            style={inputSty} required/>
        </Field>
        <Field label="Price" hint="USD. Free packages are allowed (e.g. comp credits).">
          <input type="number" min="0" step="0.01"
            value={price} onChange={(e) => setPrice(e.target.value)}
            placeholder="0.00" style={inputSty}/>
        </Field>
      </div>

      <Field label="Expires after" hint="Days from purchase. Leave blank for no expiry.">
        <input type="number" min="1" max="3650"
          value={expiryDays} onChange={(e) => setExpiryDays(e.target.value)}
          placeholder="e.g. 90" style={inputSty}/>
      </Field>

      <Field label="Description">
        <textarea value={description} onChange={(e) => setDescription(e.target.value.slice(0, 1000))}
          rows={3} placeholder="Optional - what's included, who it's for…"
          style={{ ...inputSty, resize: 'vertical', fontFamily: 'inherit' }}/>
      </Field>

      <Field label="Which services can it be used for?"
        hint={isNew
          ? 'Clients can only book these services with this package.'
          : 'Changes apply to packages you sell from now on. Packages already sold keep the services they were bought for.'}>
        <ServicePicker services={services} scope={scope} onScope={setScope}
          selected={serviceIds} onChange={setServiceIds}/>
      </Field>

      <Field label="Visibility"
        hint={
          visibility === 'only_me'
            ? "Hidden from everyone except you. Good for drafts."
            : visibility === 'private'
            ? "Hidden from your booking page. Sellable by direct link only."
            : "Listed wherever your packages are sold."
        }>
        <VisibilityPicker value={visibility} onChange={setVisibility}/>
      </Field>

      {!isNew && (
        <label style={{ display: 'flex', gap: 10, alignItems: 'center', marginBottom: 14, fontSize: 13 }}>
          <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)}/>
          Active (uncheck to hide from sale)
        </label>
      )}

      {err && (
        <div style={{
          padding: '8px 12px', borderRadius: 8, marginBottom: 14,
          background: 'rgba(155,44,44,0.08)', border: '1px solid rgba(155,44,44,0.25)',
          color: 'var(--danger)', fontSize: 12.5,
        }}>{err}</div>
      )}

      <div style={{ display: 'flex', gap: 10 }}>
        <button type="button" onClick={onCancel}
          className="btn btn-outline" style={{ flex: 1, justifyContent: 'center' }}>
          Cancel
        </button>
        <button type="submit" disabled={busy}
          className="btn btn-primary" style={{ flex: 2, justifyContent: 'center' }}>
          {busy ? 'Saving…' : (isNew ? 'Create package' : 'Save changes')}
        </button>
      </div>
    </form>
  );
}

function ServicePicker({ services, scope, onScope, selected, onChange }) {
  const all = services || [];
  const toggle = (id) => {
    if (selected.includes(id)) onChange(selected.filter((x) => x !== id));
    else onChange([...selected, id]);
  };
  const choice = (value, label, sub) => {
    const on = scope === value;
    return (
      <label style={{
        display: 'flex', alignItems: 'flex-start', gap: 10, padding: '10px 12px', borderRadius: 10,
        border: '1px solid ' + (on ? 'var(--accent)' : 'var(--border)'),
        background: on ? 'var(--accent-soft)' : 'var(--surface)', cursor: 'pointer',
      }}>
        <input type="radio" name="pkg-scope" checked={on} onChange={() => onScope(value)} style={{ marginTop: 2 }}/>
        <span style={{ flex: 1, minWidth: 0 }}>
          <span style={{ display: 'block', fontSize: 13, fontWeight: 600, color: on ? 'var(--accent)' : 'var(--fg)' }}>{label}</span>
          <span style={{ display: 'block', fontSize: 11.5, color: 'var(--muted)', marginTop: 2 }}>{sub}</span>
        </span>
      </label>
    );
  };
  const picked = all.filter((s) => selected.includes(s.id)).map((s) => s.name);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      {choice('any', 'Any service', 'Good for every service you offer, now and later.')}
      {choice('some', 'Only certain services', picked.length > 0
        ? `Good for: ${picked.join(', ')}`
        : 'Pick the services below.')}
      {scope === 'some' && (
        all.length === 0 ? (
          <div style={{ fontSize: 12, color: 'var(--muted)', padding: '4px 10px' }}>
            Add a service first, then come back to limit this package.
          </div>
        ) : (
          <div role="group" aria-label="Services this package covers" style={{
            display: 'flex', flexDirection: 'column', gap: 2, padding: 6,
            border: '1px solid var(--border)', borderRadius: 10, background: 'var(--surface-2)',
          }}>
            {all.map((s) => {
              const on = selected.includes(s.id);
              return (
                <label key={s.id} style={{
                  display: 'flex', alignItems: 'center', gap: 8, padding: '8px 10px', minHeight: 40,
                  borderRadius: 8, background: on ? 'var(--surface)' : 'transparent',
                  cursor: 'pointer', fontSize: 13,
                }}>
                  <input type="checkbox" checked={on} onChange={() => toggle(s.id)}/>
                  <span style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>{s.name}</span>
                  <span style={{ color: 'var(--muted)' }}>${Number(s.price || 0).toFixed(0)}</span>
                </label>
              );
            })}
          </div>
        )
      )}
    </div>
  );
}

function Field({ label, hint, children }) {
  return (
    <div style={{ marginBottom: 12 }}>
      <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--fg)', marginBottom: 4 }}>{label}</div>
      {labelled(children, label)}
      {hint && <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 4 }}>{hint}</div>}
    </div>
  );
}

// Business setting: when does a package session count as used?
//   booking     (default) the session is used when the visit is booked
//   completion  the session is held when booked and counts as used once
//               the visit is marked complete (or a no-show); cancelling
//               releases it
// Bookings keep the rule they were made under, so switching is safe.
function UseOnSetting({ value, onSave }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const pick = async (v) => {
    if (v === value || busy) return;
    setBusy(true); setErr(null);
    try { await onSave({ packageUseOn: v }); }
    catch (e) { setErr(e.message || 'Could not save'); }
    finally { setBusy(false); }
  };
  const opt = (v, title, sub) => {
    const on = value === v;
    return (
      <label style={{
        display: 'flex', alignItems: 'flex-start', gap: 10, padding: '10px 12px', borderRadius: 10,
        border: '1px solid ' + (on ? 'var(--accent)' : 'var(--border)'),
        background: on ? 'var(--accent-soft)' : 'var(--surface)', cursor: busy ? 'default' : 'pointer',
      }}>
        <input type="radio" name="pkg-use-on" checked={on} disabled={busy} onChange={() => pick(v)} style={{ marginTop: 2 }}/>
        <span style={{ flex: 1, minWidth: 0 }}>
          <span style={{ display: 'block', fontSize: 13, fontWeight: 600, color: on ? 'var(--accent)' : 'var(--fg)' }}>{title}</span>
          <span style={{ display: 'block', fontSize: 11.5, color: 'var(--muted)', marginTop: 2, lineHeight: 1.45 }}>{sub}</span>
        </span>
      </label>
    );
  };
  return (
    <div className="card" style={{ padding: 14, marginTop: 16 }}>
      <div style={{ fontSize: 13.5, fontWeight: 600, marginBottom: 4 }}>Use package sessions when</div>
      <div style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 10, lineHeight: 1.45 }}>
        Either way, a client can never book more sessions than they have left.
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {opt('booking', 'The booking is made',
          'A session is used as soon as the visit is booked. Cancelling in time gives it back.')}
        {opt('completion', 'The session is completed',
          'A session is held when the visit is booked and counts as used when you mark it complete. A no-show also uses it. Cancelling always gives it back.')}
      </div>
      <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 8, lineHeight: 1.45 }}>
        Changing this only affects new bookings. Existing bookings keep the rule they were made with.
      </div>
      {err && <div style={{ fontSize: 12, color: 'var(--danger)', marginTop: 8 }}>{err}</div>}
    </div>
  );
}
