// "Is this link a file in the app's own upload storage?"
//
// Message attachments and client photos arrive from the browser as a URL
// (the file itself went straight to Blob storage through a token route).
// They used to be kept whenever the URL started with https://, so a link
// to any server could be stored: opening the chat then fetched that
// server (telling it who opened the chat, and when), and an attachment
// named "invoice.pdf" could point anywhere.
//
// The host rule is the one in api/_lib/blobScope.js (isBlobHost), so there
// is one definition of "our storage" and tightening it there applies here.
// The pathname is deliberately not tied to one workspace: a chat has two
// sides who upload under different folders, and app builds already in the
// App Store upload without a folder (see assertUploadPathname).
import { isBlobHost } from './blobScope.js';

// The URL as given when it is an https link to our storage, else null.
export function ownStorageUrl(url) {
  if (typeof url !== 'string' || !url || url.length > 1000) return null;
  let u;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
  return isBlobHost(u.hostname) ? url : null;
}
