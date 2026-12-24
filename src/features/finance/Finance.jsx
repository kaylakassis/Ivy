// Finance dashboard + invoices list. Multi-processor settings live in
// PaymentProviderCard near the top of the page.
import { createPortal } from 'react-dom';
import React, { useState, useEffect, useMemo, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { Icons } from '../../components/Icons.jsx';
import ResendVerifyLink from '../../components/ResendVerifyLink.jsx';
import EmptyNote from '../../components/EmptyNote.jsx';
import { SkelPageHeader, SkelStatGrid, SkelRowList } from '../../components/Skeleton.jsx';
import { useInvoices } from './state.js';
import { api, apiUrl } from '../../lib/api.js';
import { fmtMoney as fmtMoneyShared } from '../../lib/money.js';
import { fmtDateOnly } from '../../lib/dateOnly.js';
import { useViewport } from '../../lib/viewport.js';
import InvoiceEditor from './InvoiceEditor.jsx';
import CountUp from '../../components/motion/CountUp.jsx';
import Loader from '../../components/motion/Loader.jsx';
import { stagger } from '../../components/motion/stagger.jsx';
import SendInvoiceModal from './SendInvoiceModal.jsx';
import PaymentProviderCard from './PaymentProviderCard.jsx';
import ManualMethodsCard from './ManualMethodsCard.jsx';
import InvoiceDesignCard from './InvoiceDesignCard.jsx';
import Recurring from './Recurring.jsx';
import Memberships from './Memberships.jsx';
import Quotes from './Quotes.jsx';
import GiftCards from './GiftCards.jsx';
import Products from './Products.jsx';
import PointOfSale from './PointOfSale.jsx';
import FinanceServices from './Services.jsx';
import FinancePackages from './Packages.jsx';
import { usePullRefresh } from '../../lib/pullRefresh.js';
import { invoiceMoney, invoiceActions } from '../../lib/invoiceRules.js';
import { askText, showNotice } from '../../lib/confirm.js';
import { isNative } from '../../lib/platform.js';

const STATUS_META = {
  draft:    { label: 'Draft',    color: 'var(--muted)' },
  sent:     { label: 'Sent',     color: 'var(--warn)' },
  paid:     { label: 'Paid',     color: 'var(--ok)' },
  overdue:  { label: 'Overdue',  color: 'var(--danger)' },
  voided:   { label: 'Voided',   color: 'var(--muted-2)' },
  refunded: { label: 'Refunded', color: 'var(--muted-2)' },
};

// The Money screen in three groups. Order inside a group is most-used first.
export const MONEY_GROUPS = [
  { id: 'getpaid', label: 'Get paid', sections: [
    { id: 'invoices',  label: 'Invoices' },
    { id: 'quotes',    label: 'Estimates' },
    { id: 'recurring', label: 'Recurring' },
    { id: 'pos',       label: 'Sell in person' },
  ] },
  { id: 'sell', label: 'What I sell', sections: [
    { id: 'services',    label: 'Services' },
    { id: 'products',    label: 'Products' },
    { id: 'packages',    label: 'Packages' },
    { id: 'memberships', label: 'Memberships' },
    { id: 'giftcards',   label: 'Gift cards' },
  ] },
];
export const moneyGroupOf = (section) => MONEY_GROUPS.find((g) => g.sections.some((x) => x.id === section)) || MONEY_GROUPS[0];

export default function Finance() {
  // Money opens on who owes you: unpaid invoices, overdue ones first.
  const [tab, setTab]               = useState('owed');
  // One page (50) of the current tab at a time, from the server; counts
  // and totals are the server's (GET /api/finance).
  const {
    invoices, linked, summary, loading, listLoading, error,
    create, update, remove, send, resend, markPaid, void: voidInvoice, refund, clearClaim, archive,
    hasMore, loadMore, loadingMore, ensureInvoice,
    reload: reloadInvoices,
  } = useInvoices({ tab });
  usePullRefresh(reloadInvoices);

  // Expense tracking was retired; an owner who logged some keeps the exports.
  const hasPastExpenses = (summary?.pastEntries?.expenses || 0) > 0;
  const [section, setSection]       = useState('invoices'); // 'invoices' | 'recurring' | ...
  // Payment processor, other ways to pay and invoice design live behind the
  // Settings button now, not on top of the invoice list. Coming back from
  // connecting a processor (?stripe= / ?square= / ?paypal=) lands there, so
  // the result is on screen.
  const [settingsOpen, setSettingsOpen] = useState(() => {
    const p = new URLSearchParams(window.location.search);
    return p.get('settings') === '1' || p.get('design') === '1' || ['stripe', 'square', 'paypal'].some((k) => p.has(k));
  });
  const cardsReady = useCardPayments();
  const [openId, setOpenId]         = useState(null);
  const [creatingBusy, setCreating] = useState(false);
  const [sendingId, setSending]     = useState(null);

  const [exportMenuOpen, setExportMenuOpen] = useState(false);

  // Prompt for year and trigger a CSV download. Used for the Schedule-C
  // summary AND the QuickBooks/Xero importable exports - all three share
  // the year-pick UX, only the URL differs.
  const downloadCSV = async (path) => {
    const year = new Date().getFullYear();
    const input = await askText({ title: 'Which year?', defaultValue: String(year), inputMode: 'numeric', maxLength: 4, confirmLabel: 'Download' });
    if (!input) return;
    const y = parseInt(input, 10);
    if (!Number.isInteger(y) || y < 2000 || y > 2100) {
      showNotice('Year must be a 4-digit number.');
      return;
    }
    setExportMenuOpen(false);
    // The iPhone app cannot save a downloaded file, and sending the app's
    // own screen to this address would leave it on a blank page.
    if (isNative()) {
      showNotice('Exports download as a file, which the app cannot save. Open Ivy in a browser on your computer to download this one.');
      return;
    }
    // Cookie auth carries because /api is same-origin.
    window.location.href = apiUrl(path + (path.includes('?') ? '&' : '?') + 'year=' + y);
  };

  // Archived invoices (settled ones the owner hid) only show under the
  // Archived tab; every other tab and count leaves them out.
  const counts = useMemo(() => ({
    owed:    (summary?.counts?.sent ?? invoices.filter((i) => i.status === 'sent').length)
           + (summary?.counts?.overdue ?? invoices.filter((i) => i.status === 'overdue').length),
    all:     summary?.counts?.all ?? invoices.filter((i) => !i.archivedAt).length,
    // Fully-optional chain: a summary without counts (defensive against
    // schema drift) falls through to the local recount instead of
    // throwing on .counts.draft of undefined.
    draft:   summary?.counts?.draft   ?? invoices.filter((i) => i.status === 'draft').length,
    sent:    summary?.counts?.sent    ?? invoices.filter((i) => i.status === 'sent').length,
    overdue: summary?.counts?.overdue ?? invoices.filter((i) => i.status === 'overdue').length,
    paid:    summary?.counts?.paid    ?? invoices.filter((i) => i.status === 'paid').length,
    voided:  summary?.counts?.voided  ?? invoices.filter((i) => i.status === 'voided').length,
    refunded: summary?.counts?.refunded ?? invoices.filter((i) => i.status === 'refunded' && !i.archivedAt).length,
    archived: summary?.counts?.archived ?? invoices.filter((i) => i.archivedAt).length,
  }), [summary, invoices]);

  const rows = useMemo(() => {
    if (tab === 'archived') return invoices.filter((i) => i.archivedAt);
    const live = invoices.filter((i) => !i.archivedAt);
    if (tab === 'all') return live;
    if (tab === 'owed') {
      // Overdue first, then whatever is due soonest.
      const due = (i) => (i.dueDate ? String(i.dueDate) : '9999');
      return live.filter((i) => i.status === 'sent' || i.status === 'overdue')
        .sort((a, b) => (a.status === b.status ? due(a).localeCompare(due(b)) : a.status === 'overdue' ? -1 : 1));
    }
    return live.filter((i) => i.status === tab);
  }, [invoices, tab]);

  // An invoice opened by link may be on a page not loaded yet: fetch it.
  const findInv = (id) => (id ? invoices.find((i) => i.id === id) || (linked?.id === id ? linked : null) : null);
  const openInv = findInv(openId);
  const sendingInv = findInv(sendingId);
  useEffect(() => {
    if (openId && !openInv) ensureInvoice(openId).then((inv) => { if (!inv) setOpenId(null); });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openId]);
  const remaining = Math.max(0, (counts[tab] ?? 0) - rows.length);

  const startNew = async (clientId = null) => {
    if (creatingBusy) return;
    setCreating(true);
    try {
      const inv = await create({
        items: [{ id: 'li1', description: '', quantity: 1, rate: 0 }],
        // taxRate omitted on purpose - the server seeds the workspace's
        // default sales tax onto new drafts.
        discount: 0,
        ...(clientId ? { clientId } : {}),
      });
      setOpenId(inv.id);
    } finally { setCreating(false); }
  };

  // Deep link from ClientDrawer's Invoice button: ?newInvoice=<clientId>
  // → create a fresh draft for that client and open the editor. Strip
  // the param so a refresh doesn't re-create.
  //
  // Cmd+K palette deep-links:
  //   /finance?invoice=<id> → open invoice for read/edit
  //   /finance?quote=<id>   → switch to Quotes tab + open that quote
  const location = useLocation();
  const navigate = useNavigate();
  const consumedRef = useRef(false);
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const cid = params.get('newInvoice');
    const invoiceId = params.get('invoice');
    const quoteId   = params.get('quote');

    if (cid && !consumedRef.current) {
      consumedRef.current = true;
      params.delete('newInvoice');
      navigate({ pathname: location.pathname, search: params.toString() }, { replace: true });
      // ?newInvoice=new (dashboard quick action) starts one with no client.
      startNew(cid === 'new' ? null : cid);
      return;
    }
    if (invoiceId) {
      setOpenId(invoiceId);
      params.delete('invoice');
      navigate({ pathname: location.pathname, search: params.toString() }, { replace: true });
      return;
    }
    if (quoteId) {
      // Quotes is a SECTION (not a tab - `tab` is invoice-status
      // filter). Switch section so the Quotes component mounts; it
      // reads ?quote on its own and strips it after consumption.
      setSection('quotes');
      // Leave ?quote in the URL - Quotes.jsx consumes + strips it.
    }
    // ?section=<id> - used by the Calendar → /finance redirect for the
    // legacy ?service= deep link and any future tab-switch links.
    // ?service=<id> is left in place for the Services section to consume.
    const sectionParam = params.get('section');
    // ?filter=<status> - invoice status filter (weekly recap "Chase them"
    // link uses ?filter=overdue). Only known statuses are honored.
    const filterParam = params.get('filter');
    const filterOk = filterParam && ['owed', 'all', 'draft', 'sent', 'overdue', 'paid', 'refunded', 'voided', 'archived'].includes(filterParam);
    if (filterOk) { setTab(filterParam); setSection('invoices'); }
    // An old link to a section that was retired (expenses, time) opens Invoices.
    if (sectionParam && MONEY_GROUPS.some((g) => g.sections.some((x) => x.id === sectionParam))) setSection(sectionParam);
    // ?settings=1 opens Money settings (payment processor, other ways to
    // pay, invoice design). ?design=1 is the invoice design shortcut, which
    // lives there too; it is left for the design card to read and strip.
    if (params.get('settings') === '1' || params.get('design') === '1') setSettingsOpen(true);
    if (sectionParam || filterParam || params.has('settings')) {
      params.delete('section');
      params.delete('filter');
      params.delete('settings');
      navigate({ pathname: location.pathname, search: params.toString() }, { replace: true });
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.search]);

  if (loading) {
    return (
      <div className="page-pad" style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
        <SkelPageHeader/>
        <SkelStatGrid count={2}/>
        <SkelRowList rows={6}/>
        <Loader/>
      </div>
    );
  }
  if (error) {
    return (
      <div style={{ padding: 48 }}>
        <div className="card" style={{ padding: 40 }}>
          <EmptyNote icon="Dollar" title="Couldn't load finance" hint={error.message || 'Try refreshing.'}/>
        </div>
      </div>
    );
  }

  return (
    <div className="page-pad" style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
      <StripeErrorBanner search={location.search} navigate={navigate}/>
      <div style={{
        display: 'flex', alignItems: 'flex-end', gap: 12, flexWrap: 'wrap',
      }}>
        <div style={{ flex: 1, minWidth: 240 }}>
          <h2 className="page-title" style={{ margin: 0, fontSize: 32 }}>Money</h2>
          <div style={{ color: 'var(--muted)', fontSize: 13, marginTop: 4 }}>
            Send invoices, track payments, watch revenue grow.
          </div>
        </div>
        <button className="btn btn-outline" data-money-settings onClick={() => setSettingsOpen(true)}
          title="Payment processor, other ways to get paid, invoice design">
          <Icons.Settings size={13}/> Settings
        </button>
        <div style={{ position: 'relative' }}>
          <button className="btn btn-outline" onClick={() => setExportMenuOpen((v) => !v)}
            title="Year-end CSV exports - for taxes or accounting software">
            <Icons.Doc size={13}/> Export ▾
          </button>
          {exportMenuOpen && (
            <>
              {/* Backdrop catches outside clicks. */}
              <div onClick={() => setExportMenuOpen(false)}
                style={{ position: 'fixed', inset: 0, zIndex: 80 }}/>
              <div style={{
                position: 'absolute', top: 'calc(100% + 6px)', right: 0, zIndex: 90,
                minWidth: 260, padding: 6,
                background: 'var(--surface)', border: '1px solid var(--border)',
                borderRadius: 10, boxShadow: '0 10px 30px rgba(0,0,0,0.18)',
              }}>
                <ExportMenuHeader label="Taxes"/>
                <ExportMenuItem
                  label="Year-end income summary"
                  hint="For your accountant"
                  onClick={() => downloadCSV('/finance/tax-export')}
                />
                <ExportMenuHeader label="QuickBooks Online"/>
                <ExportMenuItem
                  label="Sales (invoices)"
                  hint="Import as sales transactions"
                  onClick={() => downloadCSV('/finance/accounting-export?format=quickbooks&type=invoices')}
                />
                {hasPastExpenses && (
                  <ExportMenuItem
                    label="Expenses you logged"
                    hint="Expense tracking was retired; these are yours to keep"
                    onClick={() => downloadCSV('/finance/accounting-export?format=quickbooks&type=expenses')}
                  />
                )}
                <ExportMenuHeader label="Xero"/>
                <ExportMenuItem
                  label="Sales (invoices)"
                  hint="Import as sales invoices"
                  onClick={() => downloadCSV('/finance/accounting-export?format=xero&type=invoices')}
                />
                {hasPastExpenses && (
                  <ExportMenuItem
                    label="Expenses you logged"
                    hint="Expense tracking was retired; these are yours to keep"
                    onClick={() => downloadCSV('/finance/accounting-export?format=xero&type=expenses')}
                  />
                )}
              </div>
            </>
          )}
        </div>
        {section === 'invoices' && !settingsOpen && (
          // Arrow wraps startNew so the click's SyntheticEvent doesn't
          // land as the clientId arg - `...(clientId ? {clientId} : {})`
          // below would otherwise spread the event into the API payload.
          <button className="btn btn-primary" onClick={() => startNew()} disabled={creatingBusy}>
            <Icons.Plus size={13} sw={2}/> {creatingBusy ? 'Creating…' : 'New invoice'}
          </button>
        )}
      </div>

      {settingsOpen ? (
        <div data-money-settings-panel className="panel-enter" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div>
            <button type="button" className="btn btn-ghost" onClick={() => setSettingsOpen(false)}
              style={{ padding: '6px 10px', fontSize: 13, color: 'var(--muted)', marginLeft: -10 }}>
              <Icons.Arrow size={12} sw={1.9} style={{ transform: 'rotate(180deg)' }}/> Back to Money
            </button>
            <h3 style={{ margin: '6px 0 0', fontSize: 18, fontWeight: 700 }}>Money settings</h3>
            <div style={{ color: 'var(--muted)', fontSize: 13, marginTop: 3 }}>How you get paid, and how your invoices look.</div>
          </div>
          <PaymentProviderCard/>
          <ManualMethodsCard/>
          <InvoiceDesignCard/>
        </div>
      ) : (
      <>
      {/* Three groups instead of eleven tabs in a row. Each group shows only
          its own few sections, so the owner picks "what am I here to do"
          first and never scans a wall of labels. The section ids are
          unchanged, so every ?section= link still lands on its screen. */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 }}>
        <div className="tab-row money-groups" role="tablist" aria-label="Money">
          {MONEY_GROUPS.map((g) => {
            const on = g.id === moneyGroupOf(section).id;
            return (
              <button key={g.id} role="tab" aria-selected={on} data-money-group={g.id}
                onClick={() => { if (!on) setSection(g.sections[0].id); }}
                className="seg-btn" style={{
                  padding: '8px 16px', borderRadius: 8, border: 0, fontSize: 13.5, fontWeight: 650, cursor: 'pointer',
                  background: on ? 'var(--surface)' : 'transparent',
                  color: on ? 'var(--fg)' : 'var(--muted)',
                  boxShadow: on ? 'var(--shadow-sm)' : 'none',
                  whiteSpace: 'nowrap',
                }}>{g.label}</button>
            );
          })}
        </div>
        <div className="money-sections" role="tablist" aria-label={moneyGroupOf(section).label}>
          {moneyGroupOf(section).sections.map(({ id, label }) => (
            <button key={id} role="tab" aria-selected={section === id} onClick={() => setSection(id)}
              data-section={id} className="seg-btn" style={{
                padding: '6px 14px', borderRadius: 99, fontSize: 12.5, fontWeight: 600, cursor: 'pointer',
                border: `1px solid ${section === id ? 'var(--accent)' : 'var(--border-strong)'}`,
                background: section === id ? 'var(--accent-soft)' : 'transparent',
                color: section === id ? 'var(--fg)' : 'var(--fg-2)',
                whiteSpace: 'nowrap',
              }}>{label}</button>
          ))}
        </div>
      </div>

      {/* Section switches crossfade the panel (120ms) instead of remounting
          the page: the wrapper is keyed on the section id. display:contents
          would have no box to animate, so it's a real flex column that
          keeps the page's 20px gap between the panel's children. */}
      <div key={section} className="panel-enter" style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
      {section === 'pos' ? (
        <PointOfSale/>
      ) : section === 'services' ? (
        <FinanceServices/>
      ) : section === 'products' ? (
        <Products/>
      ) : section === 'packages' ? (
        <FinancePackages/>
      ) : section === 'quotes' ? (
        <Quotes/>
      ) : section === 'recurring' ? (
        <Recurring/>
      ) : section === 'memberships' ? (
        <Memberships/>
      ) : section === 'giftcards' ? (
        <GiftCards/>
      ) : (
        <InvoicesSection
          invoices={invoices} summary={summary} counts={counts} rows={rows}
          tab={tab} setTab={setTab}
          openInv={openInv} sendingInv={sendingInv}
          setOpenId={setOpenId} setSending={setSending}
          update={update} remove={remove} send={send} resend={resend}
          markPaid={markPaid} voidInvoice={voidInvoice} refund={refund} clearClaim={clearClaim}
          archive={archive} onOpenRecurring={() => { setOpenId(null); setSection('recurring'); }}
          hasMore={hasMore} loadMore={loadMore} loadingMore={loadingMore}
          listLoading={listLoading} remaining={remaining}
          cardsReady={cardsReady} onOpenSettings={() => setSettingsOpen(true)} onNew={() => startNew()}
        />
      )}
      </div>
      </>
      )}
    </div>
  );
}

// The invoice lists. Four tabs cover the day-to-day; the rest sit in a short
// menu beside them. "Owed to you" is sent and overdue together.
const MAIN_TABS = [
  { id: 'owed', label: 'Owed to you' },
  { id: 'draft', label: 'Drafts' },
  { id: 'paid', label: 'Paid' },
  { id: 'all', label: 'All' },
];
const OTHER_TABS = [
  { id: 'overdue', label: 'Overdue only' },
  { id: 'sent', label: 'Sent, not due yet' },
  { id: 'refunded', label: 'Refunded' },
  { id: 'voided', label: 'Voided' },
  { id: 'archived', label: 'Archived' },
];

// Whether a client can pay this business by card (any processor connected).
// null while it is not known, so nothing is claimed either way.
function useCardPayments() {
  const [ready, setReady] = useState(null);
  useEffect(() => {
    let live = true;
    api.get('/finance/payment-providers')
      .then((r) => { if (live) setReady(Object.values(r?.providers || {}).some((p) => p?.connected)); })
      .catch(() => { /* unknown: say nothing */ });
    return () => { live = false; };
  }, []);
  return ready;
}

function InvoicesSection({
  summary, counts, rows, tab, setTab, openInv, sendingInv,
  setOpenId, setSending, update, remove, send, resend, markPaid, voidInvoice, refund, clearClaim,
  archive, onOpenRecurring,
  hasMore, loadMore, loadingMore, listLoading, remaining,
  cardsReady, onOpenSettings, onNew,
}) {
  // On phones the 7-column invoice grid forces sideways scrolling to see
  // status/total. Below this width we render each invoice as a stacked card.
  const { isMobile, isTablet } = useViewport();
  // The invoice table needs about 900px; an iPad held upright gets the
  // card list instead of a row whose last button runs off the edge.
  const cardList = isMobile || isTablet;
  // Bulk archive: "Select" turns on checkboxes for the rows that can be
  // archived (paid, refunded, void) or, on the Archived tab, brought back.
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState(() => new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkNote, setBulkNote] = useState(null);
  const unarchiving = tab === 'archived';
  const canPick = (i) => {
    const a = i.allowed || invoiceActions(i);
    return unarchiving ? !!a.unarchive?.ok : !!a.archive?.ok;
  };
  const pickable = rows.filter(canPick);
  useEffect(() => { setSelecting(false); setSelected(new Set()); setBulkNote(null); }, [tab]);
  const toggle = (id) => setSelected((cur) => {
    const next = new Set(cur);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const runBulk = async () => {
    if (selected.size === 0) return;
    setBulkBusy(true); setBulkNote(null);
    try {
      const r = await archive([...selected], !unarchiving);
      const skipped = r.skipped || [];
      setBulkNote(`${unarchiving ? 'Brought back' : 'Archived'} ${r.changed} invoice${r.changed === 1 ? '' : 's'}.`
        + (skipped.length ? ` ${skipped.length} skipped: ${skipped[0].why}` : ''));
      setSelected(new Set()); setSelecting(false);
    } catch (e) {
      setBulkNote(e.message || 'Could not update those invoices.');
    } finally { setBulkBusy(false); }
  };
  const showArchiveExplainer = ['paid', 'refunded', 'voided', 'archived'].includes(tab);
  const tabLabel = [...MAIN_TABS, ...OTHER_TABS].find((t) => t.id === tab)?.label || '';
  return (
    <>
      {/* Who owes you, in one box. (This used to be three settings cards
          and four number tiles before the first invoice.) */}
      <div className="card" data-money-owed style={{ padding: 18, display: 'flex', gap: 18, flexWrap: 'wrap', alignItems: 'flex-end' }}>
        <div style={{ flex: '1 1 220px', minWidth: 0 }}>
          <div className="metric-label">Owed to you</div>
          <div style={{ fontSize: 32, fontWeight: 700, lineHeight: 1.15, marginTop: 4, color: summary?.totalOverdue > 0 ? 'var(--warn)' : 'var(--fg)' }}>
            <CountUp value={Number(summary?.totalOutstanding || 0)} format={(n) => fmtMoney(n)}/>
          </div>
          <div style={{ fontSize: 13, color: 'var(--fg-2)', marginTop: 4 }}>
            {counts.owed === 0
              ? 'Nobody owes you right now.'
              : `${counts.owed} unpaid ${counts.owed === 1 ? 'invoice' : 'invoices'}${summary?.totalOverdue > 0 ? `, ${fmtMoney(summary.totalOverdue)} of it overdue` : ''}`}
          </div>
        </div>
        <div style={{ flex: '0 1 auto', minWidth: 0 }}>
          <div className="metric-label">Paid this month</div>
          <div style={{ fontSize: 20, fontWeight: 650, marginTop: 4 }}>{fmtMoney(summary?.monthPaid)}</div>
          <div style={{ fontSize: 12.5, color: 'var(--muted)', marginTop: 2 }}>{fmtMoney(summary?.yearPaid)} this year</div>
        </div>
        {cardsReady === false && (
          <div style={{ flexBasis: '100%', fontSize: 13, color: 'var(--fg-2)', borderTop: '1px solid var(--border)', paddingTop: 10 }}>
            Clients cannot pay you by card yet.{' '}
            <button type="button" onClick={onOpenSettings} style={{ color: 'var(--accent)', fontWeight: 600, fontSize: 13, textDecoration: 'underline', cursor: 'pointer' }}>
              Set up payments
            </button>
          </div>
        )}
      </div>

      {/* Four tabs, with the rarely used ones in a short menu. */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0 }}>
        <div className="tab-row" style={{ flex: '0 1 auto', minWidth: 0 }}>
          {MAIN_TABS.map(({ id, label }) => (
            <button key={id} onClick={() => setTab(id)} data-tab={id} style={{
              padding: '6px 14px', borderRadius: 8, border: 0, fontSize: 12.5, fontWeight: 550, cursor: 'pointer',
              background: tab === id ? 'var(--surface)' : 'transparent',
              color: tab === id ? 'var(--fg)' : 'var(--muted)',
              boxShadow: tab === id ? 'var(--shadow-sm)' : 'none',
              display: 'inline-flex', alignItems: 'center', gap: 6,
            }}>
              {label}
              <span style={{
                fontSize: 10.5, padding: '1px 6px', borderRadius: 99,
                background: tab === id ? 'var(--surface-2)' : 'var(--surface)',
                color: 'var(--muted)', fontWeight: 600,
              }}>{counts[id]}</span>
            </button>
          ))}
        </div>
        <select aria-label="More invoice lists" data-tab-more value={OTHER_TABS.some((t) => t.id === tab) ? tab : ''}
          onChange={(e) => { if (e.target.value) setTab(e.target.value); }}
          style={{
            padding: '7px 10px', borderRadius: 8, fontSize: 12.5, fontWeight: 550, cursor: 'pointer',
            border: `1px solid ${OTHER_TABS.some((t) => t.id === tab) ? 'var(--accent)' : 'var(--border-strong)'}`,
            background: 'var(--surface)', color: 'var(--fg-2)',
          }}>
          <option value="">More lists</option>
          {OTHER_TABS.map(({ id, label }) => <option key={id} value={id}>{label} ({counts[id]})</option>)}
        </select>
      </div>

      {(showArchiveExplainer || pickable.length > 0 || bulkNote) && (
        <div className="card" data-testid="archive-bar" style={{
          padding: '10px 14px', display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap',
          fontSize: 12.5, color: 'var(--fg-2)',
        }}>
          {selecting ? (
            <>
              <span style={{ fontWeight: 600 }}>{selected.size} selected</span>
              <button type="button" className="btn btn-ghost" style={{ fontSize: 12, padding: '5px 10px' }}
                onClick={() => setSelected(new Set(pickable.map((i) => i.id)))}>
                {/* With paging, only the loaded invoices can be picked; say so. */}
                {hasMore ? `Select all ${pickable.length} shown` : `Select all ${pickable.length}`}
              </button>
              <div style={{ flex: 1 }}/>
              <button type="button" className="btn btn-ghost" style={{ fontSize: 12, padding: '5px 10px' }}
                onClick={() => { setSelecting(false); setSelected(new Set()); }} disabled={bulkBusy}>Cancel</button>
              <button type="button" className="btn btn-primary" data-testid="bulk-archive" style={{ fontSize: 12, padding: '6px 12px' }}
                onClick={runBulk} disabled={bulkBusy || selected.size === 0}>
                <Icons.Folder size={13}/> {bulkBusy ? 'Working…' : `${unarchiving ? 'Unarchive' : 'Archive'} ${selected.size || ''}`.trim()}
              </button>
            </>
          ) : (
            <>
              <span style={{ flex: '1 1 220px', lineHeight: 1.5 }}>
                {bulkNote || (unarchiving
                  ? 'Archived invoices are hidden from your other lists. Nothing was deleted and your revenue is unchanged.'
                  : "Paid and refunded invoices can't be deleted because money moved, but you can archive them to hide them. Archiving never changes your revenue.")}
              </span>
              {pickable.length > 0 && (
                <button type="button" className="btn btn-outline" data-testid="select-archive" style={{ fontSize: 12, padding: '6px 12px' }}
                  onClick={() => { setSelecting(true); setBulkNote(null); }}>
                  <Icons.Folder size={13}/> {unarchiving ? 'Select to unarchive' : 'Select to archive'}
                </button>
              )}
            </>
          )}
        </div>
      )}

      {/* Table (desktop) / stacked cards (mobile) */}
      {/* table-scroll forces a 760px minimum on phones (for real tables);
          the stacked cards don't want it - it made the page scroll sideways. */}
      <div className={cardList ? 'card' : 'card table-scroll'} style={{ overflow: cardList ? 'visible' : 'auto' }}>
        <div className="stagger">
          {!cardList && (
            <div style={{
              display: 'grid', gridTemplateColumns: '110px 2fr 110px 130px 130px 130px 104px 40px',
              padding: '12px 20px', fontSize: 10.5, letterSpacing: '0.08em', textTransform: 'uppercase',
              fontWeight: 600, color: 'var(--muted)', borderBottom: '1px solid var(--border)',
              background: 'var(--surface-2)',
            }}>
              <div>Number</div><div>Client</div><div>Status</div><div>Issued</div><div>Due</div>
              <div style={{ textAlign: 'right' }}>Total</div><div/><div/>
            </div>
          )}
          {rows.length === 0 && listLoading ? (
            <div style={{ padding: 16 }}><SkelRowList rows={6}/></div>
          ) : rows.length === 0 ? (
            <div style={{ padding: 48 }}>
              <EmptyNote
                icon="Dollar"
                title={tab === 'all' ? 'No invoices yet' : tab === 'owed' ? 'Nobody owes you right now' : tab === 'archived' ? 'Nothing archived' : `Nothing under ${tabLabel}`}
                hint={tab === 'all'
                  ? 'Click "New invoice" to send your first.'
                  : tab === 'owed'
                    ? (counts.all > 0 ? 'Every invoice you sent has been paid. New ones show up here until they are.' : 'Send an invoice and it shows up here until it is paid.')
                    : tab === 'archived'
                      ? 'Paid, refunded and void invoices you archive show up here. Archiving hides them without deleting anything.'
                      : 'Try a different list.'}
              />
              {tab === 'owed' && (
                <div style={{ textAlign: 'center', marginTop: 14 }}>
                  <button type="button" className="btn btn-primary" onClick={onNew}><Icons.Plus size={13} sw={2}/> New invoice</button>
                </div>
              )}
            </div>
          ) : rows.map((i, idx) => (
            <InvoiceRow key={i.id} invoice={i} first={idx === 0} index={idx} isMobile={cardList}
              onOpen={() => (selecting ? (canPick(i) && toggle(i.id)) : setOpenId(i.id))}
              onMarkPaid={(method) => markPaid(i.id, method)}
              selecting={selecting} selectable={canPick(i)} selected={selected.has(i.id)}/>
          ))}

          {/* Next page of this tab from the server. */}
          {hasMore && (
            <div style={{ padding: 16, textAlign: 'center', borderTop: '1px solid var(--border)' }}>
              <button
                type="button"
                className="btn btn-outline"
                data-testid="invoices-show-more"
                disabled={loadingMore}
                onClick={loadMore}
                style={{ padding: '8px 18px', fontSize: 13 }}>
                {loadingMore ? 'Loading…' : remaining ? `Show more (${remaining} more)` : 'Show more'}
              </button>
            </div>
          )}
        </div>
      </div>

      {openInv && (
        <InvoiceEditor
          invoice={openInv}
          onClose={(info) => {
            const inv = openInv;
            setOpenId(null);
            // A draft that was opened and closed without anything being
            // filled in is not kept as an empty invoice in the list.
            if (info?.discardBlank && inv?.status === 'draft') remove(inv.id).catch(() => {});
          }}
          onSave={(patch) => update(openInv.id, patch)}
          onDelete={async () => { await remove(openInv.id); setOpenId(null); }}
          onSend={() => setSending(openInv.id)}
          onResend={async () => { await resend(openInv.id); }}
          onMarkPaid={(method) => markPaid(openInv.id, method)}
          onVoid={(opts) => voidInvoice(openInv.id, opts)}
          onRefund={(args) => refund(openInv.id, args)}
          onClearClaim={(message) => clearClaim(openInv.id, message)}
          onArchive={(archived) => archive([openInv.id], archived)}
          onOpenRecurring={onOpenRecurring}
        />
      )}
      {sendingInv && (
        <SendInvoiceModal
          invoice={sendingInv}
          onSend={async (clientId) => { await send(sendingInv.id, clientId); setSending(null); }}
          onClose={() => setSending(null)}
        />
      )}
    </>
  );
}

// Quick "Mark paid" from the list: a small method picker so an owner who
// just saw the Venmo / Zelle / cash land can close the invoice without
// opening it. Clicks stop at the button so the row does not open too.
const QUICK_METHODS = [
  ['zelle', 'Zelle'], ['venmo', 'Venmo'], ['cashapp', 'Cash App'], ['cash', 'Cash'],
  ['check', 'Check'], ['card', 'Card'], ['transfer', 'Bank transfer'], ['other', 'Other'],
];
function MarkPaidMenu({ invoice, onMarkPaid, compact }) {
  const [open, setOpen] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [pos, setPos] = React.useState(null); // fixed-position so the table's scroll box cannot clip it
  const ref = React.useRef(null);
  const btnRef = React.useRef(null);
  const menuRef = React.useRef(null);
  React.useEffect(() => {
    if (!open) return undefined;
    const close = (e) => {
      const inBtn = ref.current && ref.current.contains(e.target);
      const inMenu = menuRef.current && menuRef.current.contains(e.target);
      if (!inBtn && !inMenu) setOpen(false);
    };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);
  const toggle = () => {
    if (!open && btnRef.current) {
      const r = btnRef.current.getBoundingClientRect();
      const menuH = 330;
      const up = r.bottom + menuH > window.innerHeight;
      setPos({ left: Math.max(8, r.right - 180), top: up ? undefined : r.bottom + 6, bottom: up ? window.innerHeight - r.top + 6 : undefined });
    }
    setOpen((v) => !v);
  };
  const claimed = invoice.paymentClaimedMethod;
  const options = claimed
    ? [[claimed, `Confirm ${(QUICK_METHODS.find(([k]) => k === claimed) || [claimed, claimed])[1]}`], ...QUICK_METHODS.filter(([k]) => k !== claimed)]
    : QUICK_METHODS;
  const pick = async (method) => {
    setBusy(true);
    try { await onMarkPaid(method); setOpen(false); }
    finally { setBusy(false); }
  };
  return (
    <div ref={ref} style={{ position: 'relative', flexShrink: 0 }} onClick={(e) => e.stopPropagation()}>
      <button ref={btnRef} type="button" className="btn btn-outline" disabled={busy}
        onClick={toggle} aria-haspopup="menu" aria-expanded={open}
        style={{ padding: compact ? '5px 10px' : '6px 11px', fontSize: 12, whiteSpace: 'nowrap' }}>
        {busy ? 'Saving…' : 'Mark paid'}
      </button>
      {open && createPortal(
        <div role="menu" className="card" ref={menuRef} onMouseDown={(e) => e.stopPropagation()} style={{
          position: 'fixed', left: pos?.left, top: pos?.top, bottom: pos?.bottom, zIndex: 200, width: 180, padding: 6,
          boxShadow: 'var(--shadow-md, 0 8px 24px rgba(0,0,0,0.18))',
        }}>
          <div style={{ fontSize: 10.5, color: 'var(--muted)', padding: '4px 8px 6px', textTransform: 'uppercase', letterSpacing: '0.04em' }}>Paid by</div>
          {options.map(([k, label]) => (
            <button key={k} type="button" role="menuitem" className="btn btn-ghost" onClick={() => pick(k)}
              style={{ display: 'block', width: '100%', textAlign: 'left', padding: '7px 10px', fontSize: 13, fontWeight: k === claimed ? 600 : 500 }}>
              {label}
            </button>
          ))}
        </div>,
        document.body,
      )}
    </div>
  );
}

function InvoiceRow({ invoice, first, onOpen, isMobile, index, onMarkPaid, selecting, selectable, selected }) {
  const canMarkPaid = !selecting && !!onMarkPaid && (invoice.status === 'sent' || invoice.status === 'overdue');
  const meta = STATUS_META[invoice.status] || STATUS_META.draft;
  // Under the total: what was refunded / what is still owed, so a refunded
  // invoice reads "Net $0.00" instead of looking like money owed.
  const money = invoice.money || invoiceMoney(invoice);
  const moneyNote = money.refunded > 0
    ? `${fmtMoney(money.refunded, invoice.currency)} refunded · net ${fmtMoney(money.net, invoice.currency)}`
    : (invoice.status === 'sent' || invoice.status === 'overdue') && money.owed < money.total
      ? `${fmtMoney(money.owed, invoice.currency)} owed`
      : invoice.status === 'voided' ? 'Nothing owed' : null;
  const checkbox = selecting ? (
    <span aria-hidden="true" style={{
      width: 18, height: 18, borderRadius: 5, flexShrink: 0,
      border: `1.5px solid ${selected ? 'var(--accent)' : 'var(--border-strong)'}`,
      background: selected ? 'var(--accent)' : 'transparent', opacity: selectable ? 1 : 0.35,
      display: 'inline-flex', alignItems: 'center', justifyContent: 'center', color: 'var(--accent-ink, #fff)',
    }}>{selected && <Icons.Check size={12} sw={2.6}/>}</span>
  ) : null;
  const archivedPill = invoice.archivedAt ? (
    <span style={{
      display: 'inline-flex', alignItems: 'center', padding: '2px 8px', borderRadius: 99,
      fontSize: 10.5, fontWeight: 600, background: 'var(--surface-2)', border: '1px solid var(--border)', color: 'var(--muted)',
    }}>Archived</span>
  ) : null;
  // The client tapped "I've sent it" on a manual method and the owner has
  // not confirmed yet. Only meaningful while the invoice is still unpaid.
  const saysPaid = !!invoice.paymentClaimedAt && (invoice.status === 'sent' || invoice.status === 'overdue');
  // A bank debit (ACH) was authorised and is settling. Shown instead of
  // "Says paid" so the owner does not chase a payment that is on its way.
  const processing = !!invoice.paymentProcessingAt && (invoice.status === 'sent' || invoice.status === 'overdue');
  const saysPaidPill = processing ? (
    <span title="A bank payment is on its way. It usually clears within 4 business days." style={{
      display: 'inline-flex', alignItems: 'center', padding: '2px 8px', borderRadius: 99,
      fontSize: 10.5, fontWeight: 700, letterSpacing: '0.02em',
      background: 'var(--accent-soft)', border: '1px solid var(--accent)', color: 'var(--fg)',
      whiteSpace: 'nowrap',
    }}>Payment processing</span>
  ) : saysPaid ? (
    <span title="The client says they paid. Open to confirm." style={{
      display: 'inline-flex', alignItems: 'center', padding: '2px 8px', borderRadius: 99,
      fontSize: 10.5, fontWeight: 700, letterSpacing: '0.02em',
      background: 'var(--accent-soft)', border: '1px solid var(--accent)', color: 'var(--fg)',
      whiteSpace: 'nowrap',
    }}>Says paid</span>
  ) : null;
  // Autopay: paid automatically, or the automatic charge failed while the
  // invoice is still open. Full sentence lives in the invoice drawer.
  const autopayOpen = invoice.status === 'sent' || invoice.status === 'overdue';
  const autopayFailed = autopayOpen && (invoice.autopayStatus === 'failed' || invoice.autopayStatus === 'retry_scheduled');
  const autopayPill = (invoice.autopayStatus === 'succeeded' || autopayFailed) ? (
    <span data-testid="autopay-pill" title={autopayFailed ? 'The automatic payment failed. Open for details.' : 'Paid automatically'} style={{
      display: 'inline-flex', alignItems: 'center', padding: '2px 8px', borderRadius: 99,
      fontSize: 10.5, fontWeight: 600, whiteSpace: 'nowrap',
      background: 'var(--surface-2)', border: `1px solid ${autopayFailed ? 'var(--danger)' : 'var(--border)'}`,
      color: autopayFailed ? 'var(--danger)' : 'var(--muted)',
    }}>{autopayFailed ? 'Autopay failed' : 'Autopay'}</span>
  ) : null;
  const statusPill = (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
      <span style={{
        display: 'inline-flex', alignItems: 'center', gap: 5, padding: '2px 10px', borderRadius: 99,
        fontSize: 11, fontWeight: 600,
        background: 'var(--surface-2)', border: '1px solid var(--border)', color: meta.color,
      }}>
        <span style={{ width: 5, height: 5, borderRadius: 99, background: meta.color }}/>{meta.label}
      </span>
      {saysPaidPill}
      {autopayPill}
      {archivedPill}
    </span>
  );

  if (isMobile) {
    // Stacked card: number + status on top, client, then due date + total.
    // Min 44px tall for a comfortable tap target.
    return (
      <div onClick={onOpen} data-invoice={invoice.number} role={selecting ? 'checkbox' : undefined} aria-checked={selecting ? !!selected : undefined} style={{
        padding: '14px 16px', cursor: 'pointer', minHeight: 44,
        borderTop: first ? 'none' : '1px solid var(--border)',
        display: 'flex', flexDirection: 'column', gap: 6, ...stagger(index),
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {checkbox}
          <span className="mono-num" style={{ fontSize: 13, fontWeight: 600 }}>{invoice.number}</span>
          <span style={{ marginLeft: 'auto' }}>{statusPill}</span>
        </div>
        <div style={{ fontSize: 13.5, fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
          {invoice.clientName || <span style={{ color: 'var(--muted-2)' }}>No client yet</span>}
        </div>
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
          <span style={{ fontSize: 11.5, color: invoice.status === 'overdue' ? 'var(--danger)' : 'var(--muted)' }}>
            {invoice.dueDate ? `Due ${fmtDateOnly(invoice.dueDate)}` : 'No due date'}
          </span>
          <span className="mono-num" style={{ marginLeft: 'auto', fontSize: 15, fontWeight: 700 }}>
            {fmtMoney(invoice.total, invoice.currency)}
          </span>
        </div>
        {moneyNote && (
          <div style={{ fontSize: 11.5, color: 'var(--muted)', textAlign: 'right' }}>{moneyNote}</div>
        )}
        {canMarkPaid && (
          <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 2 }}>
            <MarkPaidMenu invoice={invoice} onMarkPaid={onMarkPaid} compact/>
          </div>
        )}
      </div>
    );
  }

  return (
    <div onClick={onOpen} data-invoice={invoice.number} role={selecting ? 'checkbox' : undefined} aria-checked={selecting ? !!selected : undefined} style={{
      display: 'grid', gridTemplateColumns: '110px 2fr 110px 130px 130px 130px 104px 40px',
      padding: '14px 20px', alignItems: 'center', cursor: 'pointer',
      borderTop: first ? 'none' : '1px solid var(--border)',
      transition: 'background .1s', ...stagger(index),
    }}
      onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--surface-2)')}
      onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
    >
      <div className="mono-num" style={{ fontSize: 13, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 8 }}>{checkbox}{invoice.number}</div>
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: 13.5, fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
          {invoice.clientName || <span style={{ color: 'var(--muted-2)' }}>No client yet</span>}
        </div>
        <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
          {invoice.clientEmail || (invoice.items?.[0]?.description || '-')}
        </div>
      </div>
      <div>{statusPill}</div>
      <div style={{ fontSize: 12.5, color: 'var(--fg-2)' }}>
        {invoice.issueDate ? fmtDateOnly(invoice.issueDate) : '-'}
      </div>
      <div style={{ fontSize: 12.5, color: invoice.status === 'overdue' ? 'var(--danger)' : 'var(--fg-2)' }}>
        {invoice.dueDate ? fmtDateOnly(invoice.dueDate) : '-'}
      </div>
      <div className="mono-num" style={{ textAlign: 'right', fontSize: 14, fontWeight: 600 }}>
        {fmtMoney(invoice.total, invoice.currency)}
        {moneyNote && <div style={{ fontSize: 10.5, fontWeight: 500, color: 'var(--muted)', marginTop: 2, whiteSpace: 'nowrap' }}>{moneyNote}</div>}
      </div>
      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
        {canMarkPaid && <MarkPaidMenu invoice={invoice} onMarkPaid={onMarkPaid}/>}
      </div>
      <div style={{ textAlign: 'right' }}>
        <Icons.Arrow size={13} stroke="var(--muted)"/>
      </div>
    </div>
  );
}

function fmtMoney(n, currency = 'USD') {
  if (n == null) return '-';
  return fmtMoneyShared(n, currency);
}

// Tiny dropdown helpers for the Export menu. Inline styles only -
// nothing fancy, just a labeled group + clickable rows.
function ExportMenuHeader({ label }) {
  return (
    <div style={{
      padding: '8px 10px 4px', fontSize: 10.5, fontWeight: 600,
      color: 'var(--muted)', letterSpacing: '0.06em', textTransform: 'uppercase',
    }}>{label}</div>
  );
}

function ExportMenuItem({ label, hint, onClick }) {
  return (
    <button onClick={onClick}
      style={{
        width: '100%', textAlign: 'left', display: 'block',
        padding: '8px 10px', borderRadius: 6,
        background: 'transparent', border: 0, cursor: 'pointer',
      }}
      onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--surface-2)'; }}
      onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent'; }}
    >
      <div style={{ fontSize: 13, fontWeight: 550, color: 'var(--fg)' }}>{label}</div>
      {hint && <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 1 }}>{hint}</div>}
    </button>
  );
}

// Stripe-connect bounce-back banner. The /api/finance/stripe-oauth-init
// endpoint redirects here with ?stripeError=<code> when the connect
// flow fails (bad key, mode mismatch, Connect not enabled, etc.).
// We render an actionable banner and strip the query params so a
// refresh doesn't show the same banner forever.
const STRIPE_ERRORS = {
  // These four mean Ivy's own payment set-up needs attention. That is for
  // Ivy to fix, so the owner is told so in plain words; the detail lives
  // in Admin > Readiness, never on a customer's screen.
  no_key: {
    title: 'Card payments are not available right now',
    body: 'This is a set-up problem on Ivy\'s side, not yours. Email hello@joinivy.ai and we will fix it.',
  },
  bad_key: {
    title: 'Card payments are not available right now',
    body: 'This is a set-up problem on Ivy\'s side, not yours. Email hello@joinivy.ai and we will fix it.',
  },
  restricted_key: {
    title: 'Card payments are not available right now',
    body: 'This is a set-up problem on Ivy\'s side, not yours. Email hello@joinivy.ai and we will fix it.',
  },
  connect_not_enabled: {
    title: 'Card payments are not available right now',
    body: 'This is a set-up problem on Ivy\'s side, not yours. Email hello@joinivy.ai and we will fix it.',
  },
  wrong_mode: {
    title: 'Your Stripe connection needs to be redone',
    body: 'The Stripe account saved here no longer matches. Click Disconnect Stripe below, then connect again.',
  },
  unsupported_country: {
    title: 'Stripe rejected the account country',
    body: 'Ivy currently only supports US accounts. If you\'re outside the US, email hello@joinivy.ai and we\'ll enable your region.',
  },
  verify_email: {
    title: 'Confirm your email first',
    body: 'Before you can take card payments, we need to know your email address is yours. Open the link we emailed you when you signed up, then come back and connect Stripe.',
    resend: true,
  },
  on_hold: {
    title: 'This account is on hold',
    body: 'Card payments cannot be set up while your account is being reviewed. Email hello@joinivy.ai and we will sort it out.',
  },
  unknown: {
    title: 'Couldn\'t start the Stripe connection',
    body: null, // raw message from stripeMsg shown
  },
};
function StripeErrorBanner({ search, navigate }) {
  const params = new URLSearchParams(search);
  const code = params.get('stripeError');
  if (!code) return null;
  const info = STRIPE_ERRORS[code] || STRIPE_ERRORS.unknown;
  const raw = params.get('stripeMsg') || '';
  const dismiss = () => navigate('/finance', { replace: true });
  return (
    <div style={{
      padding: '14px 18px', borderRadius: 12,
      background: 'rgba(214, 88, 80, 0.10)',
      border: '1px solid rgba(214, 88, 80, 0.35)',
      color: 'var(--fg)',
      display: 'flex', alignItems: 'flex-start', gap: 14,
    }}>
      <div style={{
        flexShrink: 0, marginTop: 2,
        width: 22, height: 22, borderRadius: 99,
        background: 'rgba(214, 88, 80, 0.25)', color: 'var(--danger)',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        fontWeight: 700, fontSize: 13,
      }}>!</div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 14, fontWeight: 600 }}>{info.title}</div>
        {info.body && (
          <div style={{ marginTop: 4, fontSize: 13, color: 'var(--fg-2)', lineHeight: 1.55 }}>
            {info.body}
          </div>
        )}
        {info.resend && <ResendVerifyLink/>}
        {raw && (
          <details style={{ marginTop: 6, fontSize: 12, color: 'var(--muted)' }}>
            <summary style={{ cursor: 'pointer' }}>Technical detail</summary>
            <code style={{ display: 'block', marginTop: 4, padding: 8, background: 'var(--surface-2)', borderRadius: 6, wordBreak: 'break-word' }}>
              {raw}
            </code>
          </details>
        )}
      </div>
      <button onClick={dismiss}
        aria-label="Dismiss"
        style={{
          flexShrink: 0, padding: '4px 10px', fontSize: 12, cursor: 'pointer',
          background: 'transparent', color: 'var(--muted)',
          border: '1px solid var(--border)', borderRadius: 6,
        }}>Dismiss</button>
    </div>
  );
}
