// /api/calendar/services/photo-token
//   POST → mint a Vercel Blob client-upload token for a service photo.
//          Image-only, 5 MB cap (services often want crisp full-bleed
//          photography of treatment rooms / the actual service).
//
// After upload, the browser sends the returned URL as `photoUrl` on
// the next PATCH /api/calendar/services. The token itself doesn't
// commit anything - it just opens an upload window. If the owner
// changes their mind and never saves, the file lingers in Blob until
// it's GC'd by an eventual cleanup pass.
//
// Mirrors api/account/branding-logo-token.js + api/messages/upload-token.js.
//
// IMPORTANT: this endpoint receives TWO request types from the
// @vercel/blob/client `upload()` flow:
//   1. 'blob.generate-client-token' - from the BROWSER with the session
//      cookie. Authenticated normally.
//   2. 'blob.upload-completed' - a server-to-server callback from Vercel
//      Blob's network the moment the upload finishes. It has NO session
//      cookie and NO matching Origin header. handleUpload validates it
//      via its own signed bearer token internally, so we must NOT block
//      it with requireUser/requireSameOrigin - if we do, the browser's
//      `upload()` promise hangs forever ("Uploading..." spinner that
//      never resolves) even though the blob uploaded successfully.
import { handleUpload } from '@vercel/blob/client';
import { assertUploadPathname, UploadScopeError } from '../../_lib/blobScope.js';
import { requireUser } from '../../_lib/auth.js';
import { uploadsLimited } from '../../_lib/uploadPace.js';
import { storageFull } from '../../_lib/storageAllowance.js';
import { ensureActiveWorkspace } from '../../_lib/workspaceGate.js';
import { readBody } from '../../_lib/body.js';
import { requireSameOrigin } from '../../_lib/security.js';
import { badRequest, methodNotAllowed, ok, serverError } from '../../_lib/json.js';

const ALLOWED = [
  'image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif',
];
const MAX_BYTES = 5 * 1024 * 1024;

export default async function handler(req, res) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  try {
    if (!process.env.BLOB_READ_WRITE_TOKEN) {
      return badRequest(res, 'Uploads aren\'t available right now - please try again later or contact support');
    }

    const body = await readBody(req);

    // Completion callback - server-to-server from Vercel Blob.
    // Don't try to auth it; handleUpload checks the signed token
    // internally. Relay it so the browser's upload() resolves.
    if (body?.type === 'blob.upload-completed') {
      const done = await handleUpload({
        body,
        request: req,
        onBeforeGenerateToken: async () => ({ allowedContentTypes: ALLOWED, maximumSizeInBytes: MAX_BYTES }),
        onUploadCompleted: async () => { /* no-op; the URL is bound on the next PATCH */ },
      });
      return ok(res, done);
    }

    // Token-generation path - from the browser, needs full auth.
    if (!requireSameOrigin(req, res)) return;
    const user = await requireUser(req, res);
    if (!user) return;
    const workspaceId = await ensureActiveWorkspace(user, req, res);
    if (!workspaceId) return;
    // Counted once per file (api/_lib/uploadPace.js).
    if (await uploadsLimited(req, res, user)) return;
    // The business's total stored files (api/_lib/storageAllowance.js).
    if (await storageFull(req, res, workspaceId)) return;

    const result = await handleUpload({
      body,
      request: req,
      onBeforeGenerateToken: async (pathname) => {
        // The browser picks the pathname; it must sit under this
        // workspace's prefix (api/_lib/blobScope.js) or no token is
        // minted. The prefix is what later scopes deletes per workspace.
        assertUploadPathname(pathname, workspaceId);
        return {
          allowedContentTypes: ALLOWED,
          maximumSizeInBytes: MAX_BYTES,
          addRandomSuffix: true,
          tokenPayload: JSON.stringify({ workspaceId }),
        };
      },
      onUploadCompleted: async () => { /* no-op - the URL is bound on the next services PATCH */ },
    });
    return ok(res, result);
  } catch (err) {
    if (err instanceof UploadScopeError) return badRequest(res, err.message);
    return serverError(res, err);
  }
}
