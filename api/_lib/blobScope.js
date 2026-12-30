// Workspace scoping for Vercel Blob objects.
//
// Every file the app uploads goes through a per-route token endpoint
// (api/**/upload-token.js, photo-token.js, branding-logo-token.js). The
// browser picks the pathname, the server signs a token for it, and the
// browser PUTs straight to Blob storage. Because the pathname is chosen
// client-side, the token routes refuse any ws/<id>/ prefix that is not the
// uploader's own (see assertUploadPathname). That makes the prefix a proof
// of origin: a pathname under ws/<id>/ was uploaded with a token minted for
// workspace <id>.
//
// Delete paths (completion attachments, gallery photos, orphan prune)
// must therefore only ever del() pathnames that carry the caller's own
// prefix. blobPathnameForWorkspace() is the single check for that, and
// it derives the pathname from the stored URL rather than trusting a
// client-supplied `blobPathname` field. Legacy objects uploaded before
// the prefix existed fail the check and are simply left in storage.
export const UPLOAD_ROOT = 'ws';

// Hosts Vercel Blob serves from. Public stores use
// <store>.public.blob.vercel-storage.com; the bare host also appears.
const BLOB_HOST_RE = /^(?:[a-z0-9-]+\.)*blob\.vercel-storage\.com$/i;

// ── This app's own storage ──────────────────────────────────────────────
// Anyone can open a Blob store of their own, put a file at ws/<their
// workspace id>/..., and replace it whenever they like. So "it is on Blob
// storage" proves nothing: a stored address is ours only when it is in
// OUR store. The store's id is the fourth part of the storage token
// (vercel_blob_rw_<storeId>_<secret>, the same rule the storage library
// uses) and is the first label of every address the store serves:
//   <storeId>.public.blob.vercel-storage.com
//   <storeId>.private.blob.vercel-storage.com
// BLOB_EXTRA_STORE_IDS (comma-separated store ids) names any older store
// whose files are still referenced, should the project ever change stores.
// Without a token there is no store to compare with: outside production
// (local runs, tests) any Blob host passes as before; in production
// nothing does.
function ownStoreIds() {
  const ids = [];
  const fromToken = String(process.env.BLOB_READ_WRITE_TOKEN || '').split('_')[3];
  if (fromToken) ids.push(fromToken);
  for (const extra of String(process.env.BLOB_EXTRA_STORE_IDS || '').split(',')) {
    if (extra.trim()) ids.push(extra.trim());
  }
  return ids.map((id) => id.toLowerCase()).filter((id) => /^[a-z0-9][a-z0-9-]*$/.test(id));
}

// True when `host` serves this app's own Blob store.
export function isOwnBlobHost(host) {
  if (typeof host !== 'string' || !BLOB_HOST_RE.test(host)) return false;
  const ids = ownStoreIds();
  if (ids.length === 0) {
    return !(process.env.NODE_ENV === 'production' || process.env.VERCEL_ENV === 'production');
  }
  const h = host.toLowerCase();
  return ids.some((id) => h === `${id}.public.blob.vercel-storage.com`
    || h === `${id}.private.blob.vercel-storage.com`
    || h === `${id}.blob.vercel-storage.com`);
}

// True when `url` is a plain https address of a file in this app's own
// store (no sign-in part, no port). Says nothing about whose file it is:
// pair it with blobPathnameForWorkspace / blobPathnameForUser for that.
export function isOwnBlobUrl(url) {
  let u;
  try { u = new URL(String(url)); } catch { return false; }
  return u.protocol === 'https:' && !u.username && !u.password && !u.port && isOwnBlobHost(u.hostname);
}

export class UploadScopeError extends Error {
  constructor(message = 'Upload path must be inside your workspace') {
    super(message);
    this.status = 400;
  }
}

function validWorkspaceId(workspaceId) {
  return typeof workspaceId === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(workspaceId);
}

// `ws/<workspaceId>/` - what every upload pathname must start with.
export function uploadPrefix(workspaceId) {
  if (!validWorkspaceId(workspaceId)) throw new UploadScopeError('Unknown workspace');
  return `${UPLOAD_ROOT}/${workspaceId}/`;
}

// True when `host` serves this app's own Blob store (isOwnBlobHost above).
// It used to accept any Blob host, which let a file kept in someone
// else's store pass every check below.
export function isBlobHost(host) {
  return isOwnBlobHost(host);
}

// Resolve a stored URL or bare pathname to the Blob pathname IF it
// belongs to `workspaceId`; null otherwise. Accepts:
//   • an https URL in this app's own Blob store whose path starts with the prefix
//   • a bare pathname (no scheme) that starts with the prefix
// Anything else - another host, another workspace's prefix, a legacy
// unprefixed pathname, path traversal, garbage - is null, and callers
// treat null as "do not touch this object".
export function blobPathnameForWorkspace(urlOrPathname, workspaceId) {
  if (typeof urlOrPathname !== 'string' || !urlOrPathname) return null;
  if (!validWorkspaceId(workspaceId)) return null;
  let pathname;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(urlOrPathname)) {
    let u;
    try { u = new URL(urlOrPathname); } catch { return null; }
    if (u.protocol !== 'https:') return null;
    if (!isBlobHost(u.hostname)) return null;
    try { pathname = decodeURIComponent(u.pathname); } catch { return null; }
    pathname = pathname.replace(/^\/+/, '');
  } else {
    if (/^\/\//.test(urlOrPathname)) return null; // protocol-relative URL
    pathname = urlOrPathname.replace(/^\/+/, '');
  }
  if (!pathname || pathname.length > 1024) return null;
  if (pathname.includes('\0') || pathname.split('/').some((seg) => seg === '..' || seg === '')) return null;
  const prefix = `${UPLOAD_ROOT}/${workspaceId}/`;
  if (!pathname.startsWith(prefix)) return null;
  if (pathname.length === prefix.length) return null; // the folder itself
  return pathname;
}

// Filter a list of stored pathnames down to the ones this workspace may
// delete. Used right before del().
export function scopedBlobPathnames(pathnames, workspaceId) {
  if (!Array.isArray(pathnames)) return [];
  const out = [];
  for (const p of pathnames) {
    const ok = blobPathnameForWorkspace(p, workspaceId);
    if (ok && !out.includes(ok)) out.push(ok);
  }
  return out;
}

// Token-route guard for the browser-chosen pathname.
//   • Under this workspace's prefix: allowed (and later deletable by it).
//   • Under ANY other ws/ prefix: refused, so nobody can plant a file in
//     another workspace's folder and later make it look like theirs.
//   • Unprefixed (the iPhone app builds already in the App Store upload
//     this way): allowed, so those uploads keep working until people
//     update. blobPathnameForWorkspace() never matches these, so no user
//     action can ever delete one; they are left in storage.
// Schemes, protocol-relative paths, traversal and empty segments: refused.
export function assertUploadPathname(pathname, workspaceId) {
  const raw = String(pathname || '');
  if (!raw || raw.length > 1024 || /^[a-z][a-z0-9+.-]*:/i.test(raw) || /^\/\//.test(raw)) {
    throw new UploadScopeError();
  }
  const ok = blobPathnameForWorkspace(raw, workspaceId);
  if (ok) return ok;
  const p = raw.replace(/^\/+/, '');
  if (p.includes('\0') || p.split('/').some((seg) => seg === '..' || seg === '')) throw new UploadScopeError();
  if (p === UPLOAD_ROOT || p.startsWith(`${UPLOAD_ROOT}/`)) throw new UploadScopeError();
  // The per-user folder (below) belongs to client-portal uploads only.
  if (p === USER_UPLOAD_ROOT || p.startsWith(`${USER_UPLOAD_ROOT}/`)) throw new UploadScopeError();
  return p;
}

// ── Per-user scope (client portal) ──────────────────────────────────────
// A client of a business has no workspace of their own, so their uploads
// (today: the profile photo) live under `user/<userId>/`. Same rules as the
// workspace prefix: the token route only signs pathnames under the
// signed-in user's own prefix, and anything that binds a stored URL checks
// it against that prefix rather than trusting a client-sent path. The
// workspace guard above refuses `user/` so a workspace token can never
// plant a file in someone's user folder.
export const USER_UPLOAD_ROOT = 'user';

function validUserId(userId) {
  return typeof userId === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(userId);
}

export function userUploadPrefix(userId) {
  if (!validUserId(userId)) throw new UploadScopeError('Unknown user');
  return `${USER_UPLOAD_ROOT}/${userId}/`;
}

// Resolve a stored URL or bare pathname to its Blob pathname IF it sits
// under `user/<userId>/`; null otherwise (other host, other user, legacy,
// traversal, garbage).
export function blobPathnameForUser(urlOrPathname, userId) {
  if (typeof urlOrPathname !== 'string' || !urlOrPathname) return null;
  if (!validUserId(userId)) return null;
  let pathname;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(urlOrPathname)) {
    let u;
    try { u = new URL(urlOrPathname); } catch { return null; }
    if (u.protocol !== 'https:') return null;
    if (!isBlobHost(u.hostname)) return null;
    try { pathname = decodeURIComponent(u.pathname); } catch { return null; }
    pathname = pathname.replace(/^\/+/, '');
  } else {
    if (/^\/\//.test(urlOrPathname)) return null;
    pathname = urlOrPathname.replace(/^\/+/, '');
  }
  if (!pathname || pathname.length > 1024) return null;
  if (pathname.includes('\0') || pathname.split('/').some((seg) => seg === '..' || seg === '')) return null;
  const prefix = `${USER_UPLOAD_ROOT}/${userId}/`;
  if (!pathname.startsWith(prefix) || pathname.length === prefix.length) return null;
  return pathname;
}

// Token-route guard for a user-scoped upload: the pathname MUST be under
// the signed-in user's own prefix. No legacy exception (the route is new,
// so no older app build uploads through it).
export function assertUserUploadPathname(pathname, userId) {
  const raw = String(pathname || '');
  if (!raw || raw.length > 1024 || /^[a-z][a-z0-9+.-]*:/i.test(raw) || /^\/\//.test(raw)) {
    throw new UploadScopeError('Upload path must be inside your own folder');
  }
  const ok = blobPathnameForUser(raw, userId);
  if (!ok) throw new UploadScopeError('Upload path must be inside your own folder');
  return ok;
}
