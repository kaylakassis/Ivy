// Figures for the client rows on screen (sessions left, monthly payment,
// due date, 30-day revenue), asked for a page at a time.
//
// The list is paged, so the figures are too: only rows that are showing
// and do not have their figures yet are asked for, in requests no larger
// than the server accepts (MAX_IDS in api/clients/metrics.js).
export const METRICS_PER_REQUEST = 100;

const CLIENT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The ids still to ask for, split into requests.
export function metricsRequests(ids, loaded, per = METRICS_PER_REQUEST) {
  const want = [...new Set((ids || []).map((id) => String(id)))]
    .filter((id) => CLIENT_ID_RE.test(id) && !loaded.has(id));
  const out = [];
  for (let i = 0; i < want.length; i += per) out.push(want.slice(i, i + per));
  return out;
}

// Fetch them. `loaded` (a Set) gains an id only once its figures have
// been handed to onMetrics, so a request that fails, or whose answer
// arrives after the screen has moved on (isLive() false), is asked for
// again next time. Throws what `get` throws. Returns the number of
// requests made.
export async function loadMissingMetrics({ ids, loaded, get, onMetrics, isLive = () => true }) {
  let made = 0;
  for (const chunk of metricsRequests(ids, loaded)) {
    // eslint-disable-next-line no-await-in-loop
    const r = await get('/clients/metrics?ids=' + chunk.join(','));
    made += 1;
    if (!isLive()) return made;
    chunk.forEach((id) => loaded.add(id));
    onMetrics(r?.metrics || {});
  }
  return made;
}
