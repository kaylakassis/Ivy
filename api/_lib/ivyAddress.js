// A business's own Ivy address: joinivy.ai/<name>.
//
// Every business already has a name in Ivy: the handle of its website
// (joinivy.ai/site/<handle>) and the name of its booking page
// (joinivy.ai/book/<slug>). The Ivy address is the short form of those:
// joinivy.ai/<name> goes to the business's website when it has published
// one, and to its booking page otherwise.
//
// One name, one business. A name belongs to whoever holds it as a website
// handle; if nobody does, to whoever holds it as a booking-page name.
// New names are refused when another business already holds them in
// either place, or when they are one of Ivy's own pages (RESERVED_NAMES),
// so the short form can never send a visitor to the wrong business.
import { sql } from './db.js';

// The same shape a website handle has always had (api/website/index.js).
const NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

// Ivy's own first-level pages. A business cannot take one of these as a
// name, and joinivy.ai/<one of these> is always Ivy's page. Keep in step
// with the routes in src/App.jsx and the rewrites in vercel.json;
// tests/ivy-address.test.mjs fails when one is missing.
export const RESERVED_NAMES = [
  'about', 'accessibility', 'account', 'account-recover', 'admin', 'api', 'app', 'app-return', 'assets', 'automation',
  'badges',
  'billing', 'blog', 'book', 'calendar', 'campaigns', 'clients', 'compare', 'connected', 'contact', 'copyright',
  'dashboard', 'do-not-sell', 'documents', 'embed', 'exit', 'features', 'finance', 'fonts', 'for', 'forgot-password',
  'goals', 'help', 'helper', 'home', 'index', 'integrations', 'invite', 'invoice', 'ivy', 'legal', 'login', 'logout',
  'marketing', 'me', 'messages', 'mobile', 'money', 'more', 'onboarding', 'p', 'prerender', 'pricing', 'privacy',
  'programs', 'progress', 'projects', 'quote', 'referrals', 'reset-password', 'review', 'reviews', 'rewards',
  'security', 'settings', 'shop', 'shops', 'sign', 'signin', 'signup', 'site', 'sitemap', 'static', 'status',
  'support', 'terms', 'tools', 'tour', 'verify-email', 'video', 'vs', 'waitlist', 'website', 'welcome', 'workflows', 'www',
];
const RESERVED = new Set(RESERVED_NAMES);

export const IVY_ADDRESS_HOST = 'joinivy.ai';

export function cleanAddressName(name) {
  const n = String(name || '').trim().toLowerCase();
  return NAME_RE.test(n) ? n : null;
}
export const isReservedName = (name) => RESERVED.has(String(name || '').trim().toLowerCase());

// Where joinivy.ai/<name> leads: { kind: 'site' | 'book', path, workspaceId },
// or null when it is nobody's name. Never throws.
export async function resolveIvyAddress(name) {
  const n = cleanAddressName(name);
  if (!n || RESERVED.has(n)) return null;
  try {
    const { rows } = await sql`
      SELECT 1 AS rank, 'site' AS kind, w.workspace_id, w.handle AS target
        FROM websites w
       WHERE w.handle = ${n} AND (w.launched = TRUE OR w.published_at IS NOT NULL)
      UNION ALL
      -- a website that holds the name but is not published yet: its owner's booking page
      SELECT 2, 'book', w.workspace_id, cs.slug
        FROM websites w JOIN calendar_settings cs ON cs.workspace_id = w.workspace_id
       WHERE w.handle = ${n} AND cs.slug IS NOT NULL AND cs.slug <> ''
      UNION ALL
      SELECT 3, 'book', cs.workspace_id, cs.slug
        FROM calendar_settings cs
       WHERE cs.slug = ${n}
         AND NOT EXISTS (SELECT 1 FROM websites w2 WHERE w2.handle = ${n} AND w2.workspace_id <> cs.workspace_id)
      ORDER BY rank LIMIT 1
    `;
    const r = rows[0];
    if (!r || !r.target) return null;
    return { kind: r.kind, path: `/${r.kind === 'site' ? 'site' : 'book'}/${r.target}`, workspaceId: r.workspace_id };
  } catch (err) {
    console.error('[ivyAddress] resolve failed:', err?.message);
    return null;
  }
}

// The address to show a business: its website handle when the site is
// published, otherwise its booking-page name, and only if that name
// really leads to this business. null when it has no name yet, or when
// its name is one of Ivy's own pages or already leads somewhere else (it
// then keeps sharing the longer link, which always works).
export async function ivyAddressFor(workspaceId) {
  if (!workspaceId) return null;
  try {
    const { rows } = await sql`
      SELECT (SELECT handle FROM websites WHERE workspace_id = ${workspaceId}
                 AND (launched = TRUE OR published_at IS NOT NULL) LIMIT 1) AS handle,
             (SELECT slug FROM calendar_settings WHERE workspace_id = ${workspaceId} LIMIT 1) AS slug
    `;
    for (const candidate of [rows[0]?.handle, rows[0]?.slug]) {
      const n = cleanAddressName(candidate);
      if (!n || RESERVED.has(n)) continue;
      // eslint-disable-next-line no-await-in-loop
      const r = await resolveIvyAddress(n);
      if (r && r.workspaceId === workspaceId) {
        return { name: n, display: `${IVY_ADDRESS_HOST}/${n}`, url: `https://${IVY_ADDRESS_HOST}/${n}`, kind: r.kind };
      }
    }
    return null;
  } catch (err) {
    console.error('[ivyAddress] lookup failed:', err?.message);
    return null;
  }
}

// May this business take this name (as a website handle or a booking-page
// name)? Returns null when it may, or a plain reason when it may not.
export async function addressNameRefusal(name, workspaceId) {
  const n = cleanAddressName(name);
  if (!n) return null;                      // shape is checked by the caller's own rules
  try {
    // A name this business already holds stays theirs, whatever the rules
    // for new names say: saving settings unchanged must never be refused.
    const mine = await sql`
      SELECT 1 FROM websites WHERE handle = ${n} AND workspace_id = ${workspaceId}
      UNION ALL
      SELECT 1 FROM calendar_settings WHERE slug = ${n} AND workspace_id = ${workspaceId}
      LIMIT 1
    `;
    if (mine.rows.length) return null;
    if (RESERVED.has(n)) return 'That name is used by one of Ivy\'s own pages. Please choose another.';
    const { rows } = await sql`
      SELECT 1 FROM websites WHERE handle = ${n} AND workspace_id <> ${workspaceId}
      UNION ALL
      SELECT 1 FROM calendar_settings WHERE slug = ${n} AND workspace_id <> ${workspaceId}
      LIMIT 1
    `;
    return rows.length ? 'That name is already taken. Please choose another.' : null;
  } catch {
    return null;                            // never block a save on a failed look-up; the unique indexes still apply
  }
}
