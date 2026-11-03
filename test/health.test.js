"use strict";

const test = require("node:test");
const assert = require("node:assert");
const {
  STATION_RETRY_DELAYS_MS,
  FIRST_FETCH_GRACE_MS,
  retryDelayMs,
  stalledAfterMs,
  describeHealth,
} = require("../health.js");

const HOUR = 3600 * 1000;
const ids = (h) => h.problems.map((p) => p.id);

// A service that has been up for a while, resolved its stations, and is
// archiving. Individual tests bend one field away from this.
function healthy(over) {
  const now = 1_700_000_000_000;
  return describeHealth({
    now,
    startedAt: now - 6 * HOUR,
    locationCount: 6,
    expectsVivaStations: true,
    stationIndexLoaded: true,
    stationIndexError: null,
    lastFetchAt: now - 30 * 60 * 1000,
    forecastRuns: 180,
    fetchIntervalHours: 4,
    ...over,
  });
}

test("retryDelayMs climbs and then holds at the longest step", () => {
  assert.strictEqual(retryDelayMs(1), STATION_RETRY_DELAYS_MS[0]);
  assert.strictEqual(retryDelayMs(3), STATION_RETRY_DELAYS_MS[2]);
  const last = STATION_RETRY_DELAYS_MS[STATION_RETRY_DELAYS_MS.length - 1];
  assert.strictEqual(retryDelayMs(STATION_RETRY_DELAYS_MS.length), last);
  assert.strictEqual(retryDelayMs(99), last, "caps rather than growing forever");
  for (let i = 1; i < STATION_RETRY_DELAYS_MS.length; i++) {
    assert.ok(retryDelayMs(i + 1) > retryDelayMs(i), "each step waits longer");
  }
});

test("retryDelayMs survives a nonsense attempt number", () => {
  assert.strictEqual(retryDelayMs(0), STATION_RETRY_DELAYS_MS[0]);
  assert.strictEqual(retryDelayMs(-5), STATION_RETRY_DELAYS_MS[0]);
  assert.strictEqual(retryDelayMs(undefined), STATION_RETRY_DELAYS_MS[0]);
});

test("stalledAfterMs never cries wolf sooner than two hours", () => {
  assert.strictEqual(stalledAfterMs(4), 8 * HOUR);
  assert.strictEqual(stalledAfterMs(0.5), 2 * HOUR);
  assert.strictEqual(stalledAfterMs(undefined), 6 * HOUR);
});

test("a working service reports nothing wrong", () => {
  const h = healthy();
  assert.strictEqual(h.ok, true);
  assert.deepStrictEqual(h.problems, []);
});

test("the boot race is named, cause before effect", () => {
  // Exactly the state after a failed station index fetch at startup: the
  // config wants ViVa stations, none resolved, so nothing can be fetched.
  const h = healthy({
    locationCount: 0,
    stationIndexLoaded: false,
    stationIndexError: "fetch failed",
    lastFetchAt: null,
    forecastRuns: 0,
  });
  assert.strictEqual(h.ok, false);
  assert.deepStrictEqual(ids(h), ["station-index-unavailable", "no-locations"]);
  assert.match(h.problems[0].detail, /fetch failed/, "the upstream error is carried through");
});

test("a service with no locations is not also accused of never fetching", () => {
  const h = healthy({ locationCount: 0, lastFetchAt: null, forecastRuns: 0 });
  assert.ok(ids(h).includes("no-locations"));
  assert.ok(!ids(h).includes("never-fetched"), "one cause, not two symptoms");
});

test("a freshly started service is given time for its first cycle", () => {
  const now = 1_700_000_000_000;
  const young = healthy({ now, startedAt: now - 60 * 1000, lastFetchAt: null, forecastRuns: 0 });
  assert.strictEqual(young.ok, true, "the first fetch is scheduled, not late");

  const older = healthy({
    now,
    startedAt: now - FIRST_FETCH_GRACE_MS - 60 * 1000,
    lastFetchAt: null,
    forecastRuns: 0,
  });
  assert.deepStrictEqual(ids(older), ["never-fetched"]);
});

test("a stalled fetch cycle is reported with how long it has been", () => {
  const now = 1_700_000_000_000;
  const h = healthy({ now, lastFetchAt: now - 30 * HOUR, fetchIntervalHours: 4 });
  assert.strictEqual(h.ok, false);
  assert.ok(ids(h).includes("fetch-stalled"));
  assert.match(h.problems[0].detail, /30\.0 h ago/);
});

test("cycles that run but archive nothing are not mistaken for healthy", () => {
  const h = healthy({ forecastRuns: 0 });
  assert.strictEqual(h.ok, false);
  assert.deepStrictEqual(ids(h), ["nothing-archived"]);
});

test("a station index is only expected when the config asks for one", () => {
  // Locations written by hand, ViVa discovery off: no index, no complaint.
  const h = healthy({ expectsVivaStations: false, stationIndexLoaded: false });
  assert.strictEqual(h.ok, true);
});
