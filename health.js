// Startup resilience and an honest answer to "is this thing actually working".
//
// The station index is the only thing standing between a fresh process and
// having any locations at all. Fetched once at startup and then daily, a
// failure at boot leaves the service with nothing to fetch and nothing to
// poll for a full day. That is not hypothetical: a machine that comes back
// up starts this service before the network is ready, the one fetch fails,
// and the next attempt is 24 hours away.
//
// What made it expensive was not the gap but the silence. The log said
// "0 runs archived total, 0 errors", which reads like a quiet night rather
// than a dead service, and /api/status showed counters at zero without
// saying why. So this module does two things: it spaces out the retries,
// and it turns the raw counters into a verdict that names what is wrong.

// Climbing delays, settling at ten minutes. The early steps are short
// because the usual cause is a network that comes up seconds later; the
// later ones are long because the usual cause then is an upstream that is
// down, and hammering it helps nobody.
const STATION_RETRY_DELAYS_MS = [15000, 30000, 60000, 120000, 300000, 600000];

// Delay before retry number `attempt` (1-based), capped at the last step.
function retryDelayMs(attempt) {
  const n = Number.isFinite(attempt) && attempt >= 1 ? Math.floor(attempt) : 1;
  return STATION_RETRY_DELAYS_MS[Math.min(n, STATION_RETRY_DELAYS_MS.length) - 1];
}

// The first fetch is deliberately scheduled a minute after startup, so a
// freshly started service has not failed at anything yet.
const FIRST_FETCH_GRACE_MS = 5 * 60 * 1000;

// A fetch cycle is late once two intervals have passed, and never sooner
// than two hours, so a short interval does not cry wolf over one slow cycle.
function stalledAfterMs(fetchIntervalHours) {
  const h = Number.isFinite(fetchIntervalHours) && fetchIntervalHours > 0 ? fetchIntervalHours : 3;
  return Math.max(2 * h * 3600 * 1000, 2 * 3600 * 1000);
}

const PROBLEM_TEXT = {
  "station-index-unavailable": "the ViVa station index has never loaded, so no station could be resolved",
  "no-locations": "no locations are active, so there is nothing to fetch or verify",
  "never-fetched": "no fetch cycle has completed since startup",
  "fetch-stalled": "the last fetch cycle is older than it should be",
  "nothing-archived": "fetch cycles are running but no forecast run has been archived",
};

// { ok, problems: [{ id, detail }] } — ok only when nothing is wrong.
// Problems are ordered cause before effect, so the first one is the one
// worth acting on.
function describeHealth({
  now,
  startedAt,
  locationCount,
  expectsVivaStations,
  stationIndexLoaded,
  stationIndexError,
  lastFetchAt,
  forecastRuns,
  fetchIntervalHours,
}) {
  const problems = [];
  const add = (id, detail) => problems.push({ id, detail: detail || PROBLEM_TEXT[id] });

  if (expectsVivaStations && !stationIndexLoaded) {
    add("station-index-unavailable", stationIndexError
      ? `${PROBLEM_TEXT["station-index-unavailable"]} (${stationIndexError})`
      : undefined);
  }

  if (!locationCount) {
    add("no-locations");
  } else if (lastFetchAt == null) {
    // Only worth saying once there are locations to fetch for, and once the
    // first scheduled cycle has had time to happen.
    if (now - startedAt > FIRST_FETCH_GRACE_MS) add("never-fetched");
  } else {
    const limit = stalledAfterMs(fetchIntervalHours);
    if (now - lastFetchAt > limit) {
      const hours = ((now - lastFetchAt) / 3600000).toFixed(1);
      add("fetch-stalled", `the last fetch cycle completed ${hours} h ago`);
    }
    if (!forecastRuns) add("nothing-archived");
  }

  return { ok: problems.length === 0, problems };
}

module.exports = {
  STATION_RETRY_DELAYS_MS,
  FIRST_FETCH_GRACE_MS,
  retryDelayMs,
  stalledAfterMs,
  describeHealth,
};
