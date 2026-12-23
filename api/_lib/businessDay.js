// "Today" for a business, as a calendar date.
//
// The server's clock is UTC. new Date().toISOString().slice(0, 10) and the
// database's CURRENT_DATE both give the UTC date, which is already
// tomorrow from 4pm in Los Angeles and 7pm in New York (and still
// yesterday until mid-morning in Sydney). An invoice written in the
// evening was dated the next day, and its "due in 14 days" was a day late
// with it. Anything that stamps a date on a document a customer will read
// asks for the business's own today here.
import { workspaceTimeZone } from './calendar.js';
import { todayISOInZone } from './tz.js';

// 'YYYY-MM-DD' for today where the business is. `now` is for tests.
export async function workspaceToday(workspaceId, now = new Date()) {
  return todayISOInZone(await workspaceTimeZone(workspaceId), now);
}

// A calendar date n days after another calendar date. Pure date
// arithmetic: no time of day, so no time zone or daylight-saving drift.
export function addDaysISO(dateISO, n) {
  const d = new Date(`${dateISO}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + Number(n || 0));
  return d.toISOString().slice(0, 10);
}
