// Why an upload was refused, in words an owner can act on.
//
// The upload library reports every refusal by our own server the same way
// ("Failed to retrieve the client token"), whatever the server said. The
// one refusal an owner can do something about is a full storage allowance
// (api/_lib/storageAllowance.js), so ask the server whether that is it and
// say so in its words. Anything else gets one plain sentence instead of
// the library's.
//
// No imports at the top, so tests can load this file on its own.
export const UPLOAD_REFUSED_MESSAGE = 'That upload could not start. Please wait a moment and try again.';

export async function explainRefusal(err, { getStorage } = {}) {
  if (!/retrieve the client token/i.test(String(err?.message || ''))) return err;
  try {
    const ask = getStorage || (async () => (await import('./api.js')).api.get('/account/storage', { retry: false }));
    const storage = await ask();
    if (storage?.full && storage.message) return Object.assign(new Error(storage.message), { code: 'storage-full' });
  } catch { /* fall through to the general message */ }
  return new Error(UPLOAD_REFUSED_MESSAGE);
}
