// Calendar sync (Google both ways, and the subscription link for Apple and
// Outlook) is built but switched off: the Privacy Policy says it is not
// active, and owners are meant to treat the Ivy calendar as the one that
// counts. While this is false:
//   - nobody can start a sync, whatever a page or an older app asks for;
//   - connecting Google is for the one-time appointment import only. Ivy
//     reads the owner's events to list them and never writes to Google.
//
// The app has the same switch in src/lib/calendarSync.js (it hides the
// Sync button). The two must be changed together; a test holds them equal.
export const CALENDAR_SYNC_ENABLED = false;

// A Google connection made only for the import is dropped by itself after
// this long, so no access to anyone's calendar is left lying around.
export const IMPORT_CONNECTION_HOURS = 24;
