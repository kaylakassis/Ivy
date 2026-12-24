// "Use password instead" on the Face ID lock screen (NativeAppLock.jsx).
//
// Leaving the lock without Face ID must leave nothing of the account on
// the device: the real sign-out (useAuth().signOut) forgets the signed-in
// user held in memory, the stored token, and the offline copy of the
// schedule, clients and messages. The lock used to clear only the stored
// token and one flag by itself, so the account and its offline data were
// still in memory behind the sign-in screen: in airplane mode a shortcut
// into the app showed the offline client list.
//
// The lock stays up until the sign-out has finished (it clears the device
// even when there is no network), and only then is the sign-in screen
// shown.
export async function leaveLockedApp({ signOut, unlock, goToSignIn }) {
  try { await signOut(); } catch { /* signOut clears the device in its `finally`, network or not */ }
  unlock();
  goToSignIn();
}
