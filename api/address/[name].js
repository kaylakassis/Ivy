// GET /api/address/:name            joinivy.ai/<name>  (vercel.json sends it here)
// GET /api/address/:name?json=1     the same answer as data, for the app
//
// A business's Ivy address (api/_lib/ivyAddress.js). When the name belongs
// to a business the visitor is sent on to its website or booking page.
// When it belongs to nobody, the visitor gets the normal app page, exactly
// as before this route existed: the app then shows its own screen for that
// path, or "we can't find that page".
//
// This sits in front of first-level paths, so it must never fail: any
// problem at all ends in the normal app page.
//
// Two things keep it from being a way to find out who has an account:
//   • a name only answers once its business has pages to show. Sign-up
//     seeds the name from the person's own name, and an account that
//     never started a trial or plan has no public pages; its booking page
//     answers "not found" and so does this (same rule, same helper).
//   • one visitor can look up a limited number of names a minute. Past
//     that the answer is "not found" for everything until the minute is up.
import fs from 'node:fs';
import path from 'node:path';
import { resolveIvyAddress, cleanAddressName, isReservedName } from '../_lib/ivyAddress.js';
import { loadWorkspaceAccess } from '../_lib/businessAccess.js';
import { rateLimit, getClientIp } from '../_lib/rate-limit.js';
import { hostShowsWorkspace } from '../_lib/customDomains.js';

export const ADDRESS_LOOKUPS_PER_MINUTE = 40;

// Names are looked up often and change rarely: remember answers briefly.
const CACHE = new Map();
const TTL_MS = 60 * 1000;
const MAX = 500;
async function lookup(name) {
  const hit = CACHE.get(name);
  if (hit && hit.until > Date.now()) return hit.value;
  let value = await resolveIvyAddress(name);
  if (value) {
    const access = await loadWorkspaceAccess(value.workspaceId);
    if (!access.active && !access.everActive) value = null;
  }
  if (CACHE.size >= MAX) CACHE.delete(CACHE.keys().next().value);
  CACHE.set(name, { value, until: Date.now() + TTL_MS });
  return value;
}

let shell = null;
async function appShell(req) {
  if (shell) return shell;
  for (const p of [path.join(process.cwd(), 'dist', 'index.html'), path.join(process.cwd(), '..', 'dist', 'index.html')]) {
    try { shell = fs.readFileSync(p, 'utf8'); return shell; } catch { /* try the next place */ }
  }
  // Not packaged with this function: fetch the same file the site serves.
  try {
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    if (host) {
      const r = await fetch(`https://${host}/index.html`, { headers: { accept: 'text/html' } });
      if (r.ok) { shell = await r.text(); return shell; }
    }
  } catch { /* fall through */ }
  return null;
}

async function sendApp(req, res) {
  const html = await appShell(req).catch(() => null);
  if (!html) {
    // Last resort: the home page, which always exists.
    res.statusCode = 302; res.setHeader('Location', '/'); res.setHeader('Cache-Control', 'no-store');
    return res.end();
  }
  res.statusCode = 200;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  return res.end(html);
}

export default async function handler(req, res) {
  const wantsJson = String(req.query?.json || '') === '1';
  try {
    const name = cleanAddressName(req.query?.name);
    const real = !!name && !isReservedName(name);
    // Counted only for something that could be a business's name, so the
    // app's own pages and stray paths cost nothing. If the limiter itself
    // has a problem the look-up goes ahead: this route must not fail.
    let limited = false;
    if (real) {
      const lim = await rateLimit({ key: `address:ip:${getClientIp(req)}`, max: ADDRESS_LOOKUPS_PER_MINUTE, windowSeconds: 60 })
        .catch(() => ({ allowed: true }));
      limited = lim && lim.allowed === false;
    }
    if (limited) {
      if (wantsJson) {
        res.statusCode = 429;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Retry-After', '60');
        return res.end(JSON.stringify({ found: false, error: 'Too many requests. Please wait a minute and try again.' }));
      }
      return await sendApp(req, res);
    }
    let found = real ? await lookup(name) : null;
    // On a business's own connected domain a first-level path is one of
    // that site's pages. A name that leads to some OTHER business is not
    // followed there (api/_lib/customDomains.js): the visitor stays on the
    // site they came to.
    if (found && !(await hostShowsWorkspace(req, found.workspaceId).catch(() => false))) found = null;
    if (wantsJson) {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=60');
      return res.end(JSON.stringify(found ? { found: true, kind: found.kind, path: found.path } : { found: false }));
    }
    if (found) {
      // Temporary on purpose: a name can move to a new business, or the
      // business can publish a website later and the target changes.
      res.statusCode = 302;
      res.setHeader('Location', found.path);
      res.setHeader('Cache-Control', 'public, max-age=60');
      return res.end();
    }
    return await sendApp(req, res);
  } catch (err) {
    console.error('[address] failed:', err?.message);
    if (wantsJson) {
      res.statusCode = 200; res.setHeader('Content-Type', 'application/json; charset=utf-8');
      return res.end(JSON.stringify({ found: false }));
    }
    return sendApp(req, res).catch(() => { res.statusCode = 302; res.setHeader('Location', '/'); res.end(); });
  }
}
