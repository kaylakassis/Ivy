// Multi-processor payment settings card. Replaces the Stripe-only
// connect card with a row of three providers (Stripe / Square /
// PayPal) - each with its own Connect button + status. Owners pick
// which one is the active processor; only the active one mints the
// public-pay link on invoices + booking deposits.
//
// All three follow the same flow:
//   • Owner clicks "Connect" → server endpoint redirects them to the
//     provider's hosted onboarding.
//   • Provider redirects back to /api/finance/<provider>-{oauth,onboard}-callback
//     which persists the merchant id + (for Square) tokens.
//   • This card refetches and shows "Connected" with a Disconnect.
//
// "Make active" is the second action - refuses to flip until the
// target provider is connected. Server enforces the same rule.
import React, { useEffect, useState, useCallback } from 'react';
import { Icons } from '../../components/Icons.jsx';
import { api } from '../../lib/api.js';
import { isNative } from '../../lib/platform.js';
import { FLAGS } from '../../lib/featureFlags.js';
import { confirmAction } from '../../lib/confirm.js';

export default function PaymentProviderCard() {
  const [data, setData] = useState(null);
  const [err, setErr]   = useState(null);
  const [busy, setBusy] = useState(null); // 'stripe-connect' | 'square-connect' | 'paypal-connect' | 'switch'

  const refresh = useCallback(async () => {
    try {
      const r = await api.get('/finance/payment-providers');
      setData(r);
    } catch (e) {
      setErr(e.message || 'Could not load payment settings');
    }
  }, []);
  useEffect(() => { refresh(); }, [refresh]);
  // Phone: the processor's form runs in Safari. When the owner switches
  // back to the app, re-read the connection so the card updates itself.
  useEffect(() => {
    if (!isNative()) return undefined;
    const onShow = () => { if (document.visibilityState === 'visible') refresh(); };
    document.addEventListener('visibilitychange', onShow);
    return () => document.removeEventListener('visibilitychange', onShow);
  }, [refresh]);

  // Surface the ?stripe / ?square / ?paypal flags from OAuth callbacks
  // so the user gets immediate feedback on the connect attempt. The
  // callback uses `detail` (Stripe's existing pattern) or `msg`
  // (Square/PayPal); we read both so error reasons surface verbatim
  // instead of the generic "try again."
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const stripeFlag = params.get('stripe');
    const squareFlag = params.get('square');
    const paypalFlag = params.get('paypal');
    if (stripeFlag || squareFlag || paypalFlag) {
      const ok = stripeFlag === 'connected' || squareFlag === 'connected' || paypalFlag === 'connected';
      if (ok) refresh();
      else {
        const reason = params.get('msg') || params.get('detail') || '';
        setErr(reason
          ? `Connect failed - ${reason}`
          : 'Connect failed - try again.');
      }
      // strip the params so a refresh doesn't re-show the banner
      const u = new URL(window.location.href);
      ['stripe', 'square', 'paypal', 'msg', 'detail'].forEach((k) => u.searchParams.delete(k));
      window.history.replaceState({}, '', u.pathname + (u.search || '') + u.hash);
    }
  }, [refresh]);

  // While the first fetch is in flight, show a spinner. Once `err` is
  // set, fall through to the main render so the error banner is
  // visible - earlier versions of this file bailed on `!data` BEFORE
  // the error display, leaving the card stuck on "Loading…" forever
  // when /api/finance/payment-providers errored.
  if (!data && !err) {
    return <div className="card" style={{ padding: 20, fontSize: 13, color: 'var(--muted)' }}>Loading payment providers…</div>;
  }

  // Error before we ever got data - render a recoverable error card
  // instead of falling through to the (data-less) provider rows.
  if (!data && err) {
    return (
      <div className="card" style={{ padding: 20 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
          <Icons.Bank size={16} sw={1.7}/>
          <h3 style={{ margin: 0, fontSize: 15, fontWeight: 600 }}>Payment processor</h3>
        </div>
        <div style={{
          padding: '10px 12px', borderRadius: 8,
          background: 'rgba(155,44,44,0.08)', border: '1px solid rgba(155,44,44,0.25)',
          color: 'var(--danger)', fontSize: 12.5, marginBottom: 10,
        }}>
          Could not load payment settings - {err}
        </div>
        <button className="btn btn-outline" onClick={() => { setErr(null); refresh(); }}
          style={{ fontSize: 12, padding: '6px 12px' }}>
          Try again
        </button>
      </div>
    );
  }

  // Shape guard: a mis-shaped 200 (proxy error page, partial outage)
  // renders disconnected rows instead of crashing into the ErrorBoundary
  // on `data.providers` / `data.platform` of undefined.
  const providers = data?.providers || {};
  const platform  = data?.platform || {};

  const switchTo = async (id) => {
    setBusy('switch');
    setErr(null);
    try {
      await api.patch('/finance/payment-providers', { paymentProvider: id });
      await refresh();
    } catch (e) {
      setErr(e.message || 'Could not switch provider');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="card" style={{ padding: 20 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 4 }}>
        <Icons.Bank size={16} sw={1.7}/>
        <h3 style={{ margin: 0, fontSize: 15, fontWeight: 600 }}>Payment processor</h3>
      </div>
      <p style={{ margin: '6px 0 16px', fontSize: 12.5, color: 'var(--muted)', lineHeight: 1.55 }}>
        Connect one or more processors. The <strong style={{ color: 'var(--fg-2)' }}>active</strong> one
        powers the Pay button on every invoice and booking deposit. Clients pay
        through that processor's secure checkout page.
      </p>
      <p style={{ margin: '0 0 16px', fontSize: 12, color: 'var(--muted)', lineHeight: 1.55 }}>
        Your processor's
        standard card fee (Stripe: ~2.9% + 30¢ per payment) is deducted before payout,
        and payouts typically land in your bank in about 2 business days.
      </p>

      {err && (
        <div style={{
          padding: '8px 12px', borderRadius: 8, marginBottom: 12,
          background: 'rgba(155,44,44,0.08)', border: '1px solid rgba(155,44,44,0.25)',
          color: 'var(--danger)', fontSize: 12.5,
        }}>{err}</div>
      )}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <ProviderRow
          id="stripe" label="Stripe"
          description="Cards, Apple Pay, Google Pay, Link, Amazon Pay, Cash App Pay, ACH bank debit, Klarna, Affirm and Afterpay. Best for card-on-file + recurring billing."
          provider={providers.stripe}
          platformReady={platform.stripeReady}
          active={data?.active === 'stripe'}
          connectHref="/api/finance/stripe-oauth-init"
          disconnectPath="/finance/stripe-disconnect"
          onSwitch={() => switchTo('stripe')}
          onChanged={refresh}
          onError={setErr}
          busy={busy}
        />
        {FLAGS.square && (
            <ProviderRow
              id="square" label="Square"
              description="Cards and Cash App Pay on Square's hosted checkout."
              provider={providers.square}
              platformReady={platform.squareReady}
              active={data?.active === 'square'}
              connectHref="/api/finance/square-oauth-init"
              disconnectPath="/finance/square-disconnect"
              onSwitch={() => switchTo('square')}
              onChanged={refresh}
          onError={setErr}
              busy={busy}
            />
        )}
        {FLAGS.paypal && (
            <ProviderRow
              id="paypal" label="PayPal"
              description="PayPal balance, cards, Pay Later and Venmo on PayPal's hosted checkout."
              provider={providers.paypal}
              platformReady={platform.paypalReady}
              active={data?.active === 'paypal'}
              connectHref="/api/finance/paypal-onboard-init"
              disconnectPath="/finance/paypal-disconnect"
              onSwitch={() => switchTo('paypal')}
              onChanged={refresh}
          onError={setErr}
              busy={busy}
            />
        )}
      </div>

      <div style={{ marginTop: 12, fontSize: 11.5, color: 'var(--muted)', lineHeight: 1.55 }}>
        Wallets, bank debit and buy now, pay later options appear on your checkout automatically when Stripe
        offers them for your business and your client's location; Stripe decides eligibility per payment. Zelle is never a checkout method anywhere; list it under Other ways to get paid instead.
      </div>

      {(FLAGS.square || FLAGS.paypal) && (
        <div style={{
          marginTop: 14, padding: '8px 12px', borderRadius: 8,
          background: 'var(--surface-2)', fontSize: 11.5, color: 'var(--muted)', lineHeight: 1.55,
        }}>
          <strong style={{ color: 'var(--fg-2)' }}>Good to know:</strong> every connected provider accepts
          payments + refunds - even refunds you issue directly from the
          Square or PayPal dashboard show up in Ivy automatically.
          Saved-card auto-charges (no-show / late-cancel fees) and
          recurring invoice subscriptions still only run through Stripe.
        </div>
      )}
    </div>
  );
}

function ProviderRow({
  id, label, description,
  provider, platformReady, active,
  connectHref, disconnectPath,
  onSwitch, onChanged, onError, busy,
  comingSoon = false,
}) {
  const [disconnecting, setDisconnecting] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const disconnect = async () => {
    if (!(await confirmAction({ title: `Disconnect ${label}?`, confirmLabel: 'Disconnect', danger: true }))) return;
    setDisconnecting(true); onError?.(null);
    try {
      try {
        await api.post(disconnectPath);
      } catch (e) {
        // Clients are still being billed through this account (memberships,
        // program subscriptions, automatic invoice payments). The server
        // changed nothing; say what would end and ask before going ahead.
        if (e.details?.code !== 'live_billing') throw e;
        const live = e.details.live || {};
        const lines = [
          live.memberships ? `${live.memberships} ${live.memberships === 1 ? 'membership' : 'memberships'}` : null,
          live.programs ? `${live.programs} ${live.programs === 1 ? 'program subscription' : 'program subscriptions'}` : null,
          live.autopay ? `${live.autopay} ${live.autopay === 1 ? 'automatic invoice payment' : 'automatic invoice payments'}` : null,
        ].filter(Boolean).join(', ');
        const goAhead = await confirmAction({
          title: 'Clients are still being billed',
          body: `Still running through ${label}: ${lines}. Disconnecting will cancel these now. Your clients will not be charged again, each of them will be emailed to say it has ended, and they would need to sign up again if you reconnect later.`,
          confirmLabel: 'Cancel them and disconnect',
          danger: true,
        });
        if (!goAhead) return;
        await api.post(disconnectPath, { endLiveBilling: true });
      }
      await onChanged();
    } catch (e) {
      onError?.(e.message || `Could not disconnect ${label}. Please try again.`);
    } finally { setDisconnecting(false); }
  };
  const connected = !!provider?.connected;

  return (
    <div style={{
      padding: 14, borderRadius: 12,
      border: '1px solid ' + (active ? 'var(--accent)' : 'var(--border)'),
      background: active ? 'var(--accent-soft)' : 'var(--surface)',
      display: 'flex', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap',
      opacity: comingSoon ? 0.65 : 1,
    }}>
      <div style={{ flex: 1, minWidth: 220 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
          <strong style={{ fontSize: 13.5, color: 'var(--fg)' }}>{label}</strong>
          {comingSoon && (
            <span style={{
              padding: '2px 7px', borderRadius: 999,
              background: 'var(--surface-2)', color: 'var(--muted)',
              fontSize: 10, fontWeight: 700, letterSpacing: '0.04em', textTransform: 'uppercase',
            }}>Coming soon</span>
          )}
          {!comingSoon && active && (
            <span style={{
              padding: '2px 7px', borderRadius: 999,
              background: 'var(--accent)', color: 'var(--accent-ink)',
              fontSize: 10, fontWeight: 700, letterSpacing: '0.04em', textTransform: 'uppercase',
            }}>Active</span>
          )}
          {!comingSoon && connected && !active && (
            <span style={{
              padding: '2px 7px', borderRadius: 999,
              background: 'var(--surface-2)', color: 'var(--ok)',
              fontSize: 10, fontWeight: 700, letterSpacing: '0.04em', textTransform: 'uppercase',
            }}>Connected</span>
          )}
        </div>
        <div style={{ fontSize: 12, color: 'var(--muted)', lineHeight: 1.5 }}>{description}</div>
        {/* New business: card payments are capped until Stripe finishes
            verifying the account. Says what the caps are and that they
            lift on their own. */}
        {provider?.limits?.active && (
          <div role="note" style={{
            marginTop: 8, padding: '8px 10px', borderRadius: 8, fontSize: 12, lineHeight: 1.5, color: 'var(--fg-2)',
            background: 'color-mix(in srgb, var(--warn, #c98500) 10%, transparent)',
            border: '1px solid color-mix(in srgb, var(--warn, #c98500) 35%, transparent)',
          }}>
            <strong>Card payments are limited for now.</strong> {provider.limits.text}
          </div>
        )}
      </div>

      <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
        {comingSoon ? (
          <span style={{ fontSize: 11, color: 'var(--muted)', alignSelf: 'center' }}>
            Coming soon
          </span>
        ) : !platformReady ? (
          <span style={{ fontSize: 11, color: 'var(--muted)', alignSelf: 'center' }}>
            Not configured on this deploy
          </span>
        ) : !connected ? (
          isNative() ? (
            // Phone: a relative /api link would 404 inside the app bundle and
            // couldn't carry the Bearer token anyway. Ask the API for the
            // processor's URL, then open it in Safari.
            <button className="btn btn-primary" disabled={connecting}
              style={{ fontSize: 12, padding: '6px 14px' }}
              onClick={async () => {
                setConnecting(true); onError?.(null);
                try {
                  const r = await api.get(`${connectHref.replace(/^\/api/, '')}?mode=json&from=app`);
                  if (!r?.url) throw new Error('No connection link came back');
                  window.open(r.url, '_blank');
                } catch (e) {
                  onError?.(e.message || `Could not start the ${label} connection`);
                } finally {
                  setConnecting(false);
                }
              }}>
              {connecting ? 'Opening…' : 'Connect'}
            </button>
          ) : (
            <a className="btn btn-primary" href={connectHref}
              style={{ fontSize: 12, padding: '6px 14px', textDecoration: 'none' }}>
              Connect
            </a>
          )
        ) : (
          <>
            {!active && (
              <button className="btn btn-outline" onClick={onSwitch} disabled={busy === 'switch'}
                style={{ fontSize: 12, padding: '6px 12px' }}>
                {busy === 'switch' ? 'Saving…' : 'Make active'}
              </button>
            )}
            <button className="btn btn-ghost" onClick={disconnect} disabled={disconnecting}
              style={{ fontSize: 12, padding: '6px 10px', color: 'var(--muted)' }}>
              {disconnecting ? '…' : 'Disconnect'}
            </button>
          </>
        )}
      </div>
    </div>
  );
}
