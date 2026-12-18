"use strict";

const test = require("node:test");
const assert = require("node:assert");
const {
  fingerprintHours,
  attributeRunTimes,
  computeScoreboard,
  smoothHourly,
  computeComposite,
  assessObsQuality,
  circularSpreadDeg,
  speedGainFrom,
  buildCurves,
} = require("../verify.js");

const HOUR = 3600 * 1000;
const deg = (d) => (d * Math.PI) / 180;

// Build an hours array from [{lead_h, dir_deg, speed}] anchored at runTime.
function hoursFrom(runTime, spec) {
  return spec.map((s) => ({
    t: runTime + s.lead_h * HOUR,
    dir: deg(s.dir),
    speed: s.speed,
  }));
}

test("fingerprintHours is stable and content-sensitive", () => {
  const a = [{ t: 1, dir: 0.5, speed: 3 }, { t: 2, dir: 0.6, speed: 4 }];
  const b = [{ t: 1, dir: 0.5, speed: 3 }, { t: 2, dir: 0.6, speed: 4 }];
  const c = [{ t: 1, dir: 0.5, speed: 3 }, { t: 2, dir: 0.61, speed: 4 }];
  assert.strictEqual(fingerprintHours(a), fingerprintHours(b));
  assert.notStrictEqual(fingerprintHours(a), fingerprintHours(c));
});

test("attributeRunTimes collapses identical re-serves to first-seen", () => {
  const t0 = 1_000_000_000_000;
  const hours = hoursFrom(t0, [{ lead_h: 24, dir: 200, speed: 5 }]);
  // three fetches, identical content, 3h apart -> same run
  const forecasts = [
    { model: "m", location: "x", runTime: t0, hours },
    { model: "m", location: "x", runTime: t0 + 3 * HOUR, hours: hours.map((h) => ({ ...h })) },
    { model: "m", location: "x", runTime: t0 + 6 * HOUR, hours: hours.map((h) => ({ ...h })) },
    // a genuinely new run: content changed
    { model: "m", location: "x", runTime: t0 + 9 * HOUR, hours: hoursFrom(t0, [{ lead_h: 24, dir: 260, speed: 6 }]) },
  ];
  const out = attributeRunTimes(forecasts);
  assert.strictEqual(out[0]._runTime, t0);
  assert.strictEqual(out[1]._runTime, t0, "identical re-serve keeps first-seen runTime");
  assert.strictEqual(out[2]._runTime, t0);
  assert.strictEqual(out[3]._runTime, t0 + 9 * HOUR, "changed content is a new run");
});

test("identical re-serves do not inflate n; nRaw records the raw count", () => {
  const t0 = 1_000_000_000_000;
  const now = t0 + 30 * HOUR;
  // one run forecasting 6 valid times, re-served identically 3 times
  const spec = [1, 2, 3, 6, 12, 24].map((lead_h) => ({ lead_h, dir: 200, speed: 5 }));
  const hours = hoursFrom(t0, spec);
  const forecasts = [0, 3, 6].map((off) => ({
    model: "m",
    location: "x",
    runTime: t0 + off * HOUR,
    hours: hours.map((h) => ({ ...h })),
  }));
  // observation exactly matching the forecast at each valid time (error 0)
  const observations = spec.map((s) => ({
    t: t0 + s.lead_h * HOUR,
    location: "x",
    dir: deg(s.dir),
    speed: s.speed,
  }));

  const sb = computeScoreboard({ forecasts, observations, now, windowDays: 7 });
  const model = sb.locations[0].models[0];
  const sumN = model.buckets.reduce((a, b) => a + b.n, 0);
  const sumRaw = model.buckets.reduce((a, b) => a + b.nRaw, 0);

  assert.strictEqual(sumN, 6, "one verification per valid time, not per fetch");
  assert.strictEqual(sumRaw, 18, "three identical fetches counted raw");
  // perfect forecast -> score 1.0, dirMAE 0
  for (const b of model.buckets) {
    if (b.n === 0) continue;
    assert.ok(Math.abs(b.dirMAE_deg) < 1e-6, "zero direction error");
    assert.ok(b.score > 0.999, "perfect forecast scores ~1");
  }
});

test("dedup keeps the freshest run whose lead lands in the same bucket", () => {
  const t0 = 1_000_000_000_000;
  const V = t0 + 24 * HOUR; // valid time
  const now = V + 2 * HOUR;
  // run 1 at t0: lead 24h -> "24h" bucket, forecasts 200°
  // run 2 at t0+3h (changed content): lead 21h -> also "24h" bucket, forecasts 260°
  const run1 = { model: "m", location: "x", runTime: t0, hours: [{ t: V, dir: deg(200), speed: 5 }] };
  const run2 = { model: "m", location: "x", runTime: t0 + 3 * HOUR, hours: [{ t: V, dir: deg(260), speed: 5 }] };
  // observation is 200° -> run1 would be perfect, run2 off by 60°
  const observations = [{ t: V, location: "x", dir: deg(200), speed: 5 }];

  const sb = computeScoreboard({ forecasts: [run1, run2], observations, now, windowDays: 7 });
  const cell = sb.locations[0].models[0].buckets.find((b) => b.id === "24h");
  assert.strictEqual(cell.n, 1, "single verification for this valid time+bucket");
  assert.strictEqual(cell.nRaw, 2, "both runs seen before dedup");
  assert.ok(Math.abs(cell.dirMAE_deg - 60) < 1e-6, "freshest (run2) wins -> 60° error");
});

test("smoothHourly bins to the hour with a circular mean direction", () => {
  const H = 3600 * 1000;
  const base = 10 * H; // an exact hour boundary
  // three samples in the same hour straddling north (350°, 10°, 0°) -> mean ~0°
  const pts = [
    { t: base + 1, dir: deg(350), speed: 4 },
    { t: base + 2, dir: deg(10), speed: 6 },
    { t: base + 3, dir: deg(0), speed: 5 },
    { t: base + H + 1, dir: deg(90), speed: 8 }, // next hour
  ];
  const out = smoothHourly(pts);
  assert.strictEqual(out.length, 2, "two hourly bins");
  const meanDeg = ((out[0].dir * 180) / Math.PI + 360) % 360;
  assert.ok(meanDeg < 2 || meanDeg > 358, "circular mean near 0°, not ~120°");
  assert.ok(Math.abs(out[0].speed - 5) < 1e-9, "mean speed of first bin");
  assert.ok(out[0].t % H === 0, "bin timestamp on the hour");
});

test("computeComposite returns a shift-catch object; empty input is well-formed", () => {
  const empty = computeComposite([], []);
  assert.strictEqual(empty.score, null);
  assert.strictEqual(empty.hits, 0);
  assert.strictEqual(empty.obsEvents, 0);

  // A model that perfectly reproduces the observed series should score > 0 and
  // catch every observed shift (recall = 1).
  const H = 3600 * 1000;
  const t0 = Math.floor(1_000_000_000_000 / H) * H; // hour-aligned, so obs smoothing (bins to the hour) doesn't shift it
  const pts = [];
  for (let i = 0; i < 40; i++) {
    // a slow triangle wave that crosses the 20° threshold several times
    const phase = Math.sin(i / 3) * deg(35);
    pts.push({ t: t0 + i * H, dir: phase < 0 ? phase + 2 * Math.PI : phase, speed: 5 });
  }
  const obs = pts.map((p) => ({ ...p }));
  const fcst = pts.map((p) => ({ ...p }));
  const c = computeComposite(obs, fcst);
  assert.ok(c.obsEvents >= 2, "detected real shifts");
  assert.strictEqual(c.hits, c.obsEvents, "perfect forecast catches them all");
  assert.ok(c.score > 0.5, "perfect forecast scores well above zero");
  assert.strictEqual(c.dirTimingBiasMin, 0, "zero offset when forecast and observed times match exactly");
});

test("computeComposite: a late-but-caught shift scores identically to an on-time one, and reports the lag", () => {
  const H = 3600 * 1000;
  const t0 = Math.floor(1_000_000_000_000 / H) * H; // hour-aligned, so obs smoothing (bins to the hour) doesn't shift it
  const pts = [];
  for (let i = 0; i < 40; i++) {
    const phase = Math.sin(i / 3) * deg(35);
    pts.push({ t: t0 + i * H, dir: phase < 0 ? phase + 2 * Math.PI : phase, speed: 5 });
  }
  const obs = pts.map((p) => ({ ...p }));
  const onTimeFcst = pts.map((p) => ({ ...p }));
  // Same shape and magnitude, but every predicted shift lands 1h after the
  // real one — well inside the ±3h matching window, so it still counts as
  // caught. The composite score should not be penalized for this at all;
  // only dirTimingBiasMin should reflect the 1h lag.
  const lateFcst = pts.map((p) => ({ ...p, t: p.t + H }));

  const onTime = computeComposite(obs, onTimeFcst);
  const late = computeComposite(obs, lateFcst);

  assert.strictEqual(late.hits, late.obsEvents, "still catches every shift despite the 1h lag");
  assert.strictEqual(
    late.score,
    onTime.score,
    "a 1h-late catch scores exactly the same as an on-time catch — timing is informational, not penalized"
  );
  assert.strictEqual(late.dirTimingBiasMin, 60, "reports the model as running ~60min late");
  assert.strictEqual(onTime.dirTimingBiasMin, 0);
});

test("computeComposite: a shift caught late scores fully even near the 3h matching boundary", () => {
  const H = 3600 * 1000;
  const t0 = Math.floor(2_000_000_000_000 / H) * H; // hour-aligned, so obs smoothing (bins to the hour) doesn't shift it
  const pts = [];
  for (let i = 0; i < 40; i++) {
    const phase = Math.sin(i / 3) * deg(35);
    pts.push({ t: t0 + i * H, dir: phase < 0 ? phase + 2 * Math.PI : phase, speed: 5 });
  }
  const obs = pts.map((p) => ({ ...p }));
  // 2h55m late — inside the window, should still be full timing credit.
  const nearBoundaryFcst = pts.map((p) => ({ ...p, t: p.t + 2.9167 * H }));
  const onTime = pts.map((p) => ({ ...p }));

  const c = computeComposite(obs, nearBoundaryFcst);
  const perfect = computeComposite(obs, onTime);
  assert.strictEqual(c.hits, c.obsEvents, "still caught, even close to the tolerance boundary");
  assert.strictEqual(c.score, perfect.score, "no falloff for being close to the matching boundary");
});

// ---------- observation quality gate ----------

test("circularSpreadDeg is zero for a stuck direction and large for a real one", () => {
  const stuck = new Array(200).fill(deg(0));
  assert.strictEqual(circularSpreadDeg(stuck), 0);

  const varied = Array.from({ length: 200 }, (_, i) => deg((i * 360) / 200));
  assert.ok(circularSpreadDeg(varied) > 90, "a full sweep spreads widely");

  assert.strictEqual(circularSpreadDeg([]), null);
});

test("assessObsQuality rejects a station whose direction never moves", () => {
  // The Måseskär case: speed varies normally, direction is pinned at north.
  const stuck = Array.from({ length: 300 }, (_, i) => ({
    t: i * 600000,
    location: "dead",
    dir: 0,
    speed: 4 + (i % 17) * 0.3,
  }));
  const q = assessObsQuality(stuck);
  assert.strictEqual(q.ok, false);
  assert.ok(q.reasons.includes("direction-stuck"));
  assert.strictEqual(q.nObs, 300);
  assert.ok(q.dirSpread_deg < 2);
});

test("assessObsQuality passes a station that actually veers", () => {
  const live = Array.from({ length: 300 }, (_, i) => ({
    t: i * 600000,
    location: "alive",
    dir: deg(180 + 40 * Math.sin(i / 20)),
    speed: 6 + (i % 13) * 0.4,
  }));
  const q = assessObsQuality(live);
  assert.strictEqual(q.ok, true);
  assert.deepStrictEqual(q.reasons, []);
  assert.ok(q.dirSpread_deg > 2);
});

test("assessObsQuality holds off judging a station with barely any data", () => {
  const few = Array.from({ length: 10 }, (_, i) => ({
    t: i * 600000,
    location: "new",
    dir: deg(i * 30),
    speed: 5,
  }));
  const q = assessObsQuality(few);
  assert.strictEqual(q.ok, false);
  assert.ok(q.reasons.includes("too-few-observations"));
  assert.ok(!q.reasons.includes("direction-stuck"), "too little data is not the same as stuck");
});

test("assessObsQuality flags a frozen anemometer", () => {
  const frozen = Array.from({ length: 300 }, (_, i) => ({
    t: i * 600000,
    location: "frozen",
    dir: deg(180 + 40 * Math.sin(i / 20)),
    speed: 7.4,
  }));
  const q = assessObsQuality(frozen);
  assert.strictEqual(q.ok, false);
  assert.ok(q.reasons.includes("speed-stuck"));
});

test("computeScoreboard attaches a quality verdict per location", () => {
  const t0 = 1_000_000_000_000;
  const now = t0 + 30 * HOUR;
  const spec = [1, 2, 3, 6, 12, 24].map((lead_h) => ({ lead_h, dir: 200, speed: 5 }));
  const forecasts = [{ model: "m", location: "x", runTime: t0, hours: hoursFrom(t0, spec) }];
  const observations = spec.map((sp) => ({
    t: t0 + sp.lead_h * HOUR,
    location: "x",
    dir: deg(sp.dir),
    speed: sp.speed,
  }));
  const sb = computeScoreboard({ forecasts, observations, now, windowDays: 7 });
  const q = sb.locations[0].quality;
  assert.ok(q, "every location carries a quality verdict");
  assert.strictEqual(q.ok, false, "six observations is far too few to judge");
  assert.ok(q.reasons.includes("too-few-observations"));
});

// ---------- wind-speed bias and gain ----------

test("speedGainFrom refuses a ratio it cannot stand behind", () => {
  // too few pairs
  assert.strictEqual(speedGainFrom(5, 50, 60), null);
  // enough pairs, but near-calm: the ratio would be noise
  assert.strictEqual(speedGainFrom(100, 50, 60), null);
  // real wind, real sample: 8 m/s observed against 5 m/s forecast
  const g = speedGainFrom(100, 500, 800);
  assert.ok(Math.abs(g - 1.6) < 1e-9);
});

test("computeScoreboard reports speed bias and the gain to multiply by", () => {
  const t0 = 1_000_000_000_000;
  const now = t0 + 40 * HOUR;
  // 30 valid times in the 24h bucket so the gain clears GAIN_MIN_PAIRS,
  // every one forecasting 5 m/s against an observed 8 m/s from the same
  // direction — the shape of ECMWF at an exposed station.
  const leads = Array.from({ length: 30 }, (_, i) => 24 - i * 0.5);
  const forecasts = leads.map((lead_h, i) => ({
    model: "m",
    location: "x",
    runTime: t0 + i,
    hours: [{ t: t0 + lead_h * HOUR, dir: deg(200), speed: 5 }],
  }));
  const observations = leads.map((lead_h) => ({
    t: t0 + lead_h * HOUR,
    location: "x",
    dir: deg(200),
    speed: 8,
  }));

  const sb = computeScoreboard({ forecasts, observations, now, windowDays: 7 });
  const cell = sb.locations[0].models[0].buckets.find((b) => b.id === "24h");
  assert.ok(cell.n >= 20, `expected a usable sample, got n=${cell.n}`);
  assert.ok(Math.abs(cell.speedBias_ms + 3) < 1e-9, "forecast reads 3 m/s low");
  assert.ok(Math.abs(cell.speedGain - 1.6) < 1e-9, "multiply the forecast by 1.6");
  assert.ok(Math.abs(cell.dirMAE_deg) < 1e-9, "direction was perfect throughout");
});

// Build a week of hourly observations and one run per hour per model.
function week(models, obsSpeed) {
  const t0 = Math.floor(1_000_000_000_000 / HOUR) * HOUR;
  const observations = [];
  const forecasts = [];
  for (let i = 1; i <= 7 * 24; i++) {
    const t = t0 + i * HOUR;
    observations.push({ t, location: "x", dir: deg(200), speed: obsSpeed });
    for (const [model, offset] of Object.entries(models)) {
      const off = offset(i);
      if (off == null) continue;
      forecasts.push({
        model,
        location: "x",
        runTime: t - HOUR,
        hours: [{ t, dir: deg(200 + off), speed: obsSpeed }],
      });
    }
  }
  return computeScoreboard({ forecasts, observations, now: t0 + 8 * 24 * HOUR, windowDays: 9 }).locations[0];
}

const bucket1h = (loc, model) =>
  loc.models.find((m) => m.model === model).buckets.find((b) => b.id === "1h");

test("light air counts for speed but not for direction", () => {
  const loc = week({ a: () => 90 }, 2);
  const b = bucket1h(loc, "a");
  assert.ok(b.n > 0);
  assert.strictEqual(b.nDir, 0);
  assert.strictEqual(b.dirMAE_deg, null);
  assert.strictEqual(b.score, null);
  assert.strictEqual(b.speedMAE_ms, 0);
});

test("models are compared on the hours they all have", () => {
  const loc = week({ a: () => 0, b: (i) => (i % 2 ? 10 : null) }, 6);
  assert.strictEqual(bucket1h(loc, "a").n, bucket1h(loc, "b").n);
});

test("a steady gap separates models, a see-saw one is too close to call", () => {
  const day = (i) => Math.floor(i / 24);
  const clear = week({ a: () => 0, b: () => 30 }, 6).verdicts.race.models;
  assert.deepStrictEqual(clear.map((m) => [m.model, m.tied]), [["a", true], ["b", false]]);
  const close = week({ a: (i) => (day(i) % 2 ? 5 : 20), b: (i) => (day(i) % 2 ? 22 : 5) }, 6).verdicts.race.models;
  assert.ok(close.every((m) => m.tied));
});

const { pressureTrend } = require("../verify.js");
const { pressureFromSamples } = require("../vivaLocations.js");

// ten-minute readings for the last three hours, ending 5 minutes ago
function pressureSeries(now, startHpa, per3h, count = 18, gapMin = 10) {
  const pts = [];
  for (let i = 0; i < count; i++) {
    const t = now - 5 * 60000 - (count - 1 - i) * gapMin * 60000;
    pts.push({ t, hpa: startHpa + (per3h * (i * gapMin)) / 180 });
  }
  return pts;
}

test("pressureTrend grades the three-hour tendency with the WMO limits", () => {
  const now = 1_800_000_000_000;
  const level = (per3h) => pressureTrend(pressureSeries(now, 1010, per3h), now).level;
  assert.strictEqual(level(0.3), "steady");
  assert.strictEqual(level(-2), "fall");
  assert.strictEqual(level(-4), "fast-fall");
  assert.strictEqual(level(-7), "very-fast-fall");
  assert.strictEqual(level(4), "fast-rise");
  const t = pressureTrend(pressureSeries(now, 1010, -4), now);
  assert.ok(Math.abs(t.change3h + 4) < 0.01, "slope is reported per 3 h");
});

test("pressureTrend does not guess from thin or stale data", () => {
  const now = 1_800_000_000_000;
  assert.strictEqual(pressureTrend(pressureSeries(now, 1010, -8, 4), now).level, "unknown");
  assert.strictEqual(pressureTrend(pressureSeries(now, 1010, -8, 12, 2), now).level, "unknown", "under 90 min of data");
  assert.strictEqual(pressureTrend(pressureSeries(now - 2 * 3600000, 1010, -8), now).level, "unknown", "old readings");
  assert.strictEqual(pressureTrend([], now).hpa, null);
});

test("pressureFromSamples reads ViVa's Lufttryck and refuses nonsense", () => {
  const sample = (over) => [{ Name: "Lufttryck", Type: "pressure", Value: "1002", Unit: "hPa", ...over }];
  assert.strictEqual(pressureFromSamples(sample({})).hpa, 1002);
  assert.strictEqual(pressureFromSamples(sample({ Value: "1 007,5" })), null, "a garbled value is refused");
  assert.strictEqual(pressureFromSamples(sample({ Value: "1007,5" })).hpa, 1007.5, "decimal comma is read");
  assert.strictEqual(pressureFromSamples(sample({ Value: "100200", Unit: "Pa" })).hpa, 1002);
  assert.strictEqual(pressureFromSamples(sample({ Value: "0" })), null);
  assert.strictEqual(pressureFromSamples([{ Name: "Medelvind", Type: "wind", Value: "SV 5" }]), null);
});

test("buildCurves keeps the re-served copy that carries pressure", () => {
  const t = Math.floor(1_800_000_000_000 / HOUR) * HOUR;
  const hour = (p) => [{ t: t + HOUR, dir: deg(200), speed: 5, ...(p == null ? {} : { p }) }];
  const forecasts = [
    { model: "m", location: "x", runTime: t, hours: hour(null) },
    { model: "m", location: "x", runTime: t + 4 * HOUR, hours: hour(1004.2) },
  ];
  const c = buildCurves({ forecasts, observations: [], location: "x", now: t + 5 * HOUR, pastHours: 6, futureHours: 6 });
  assert.strictEqual(c.models.m[0].p, 1004.2);
});

const { pressureOutlook, fallEpisodes } = require("../verify.js");

// hourly pressure: flat 1010, then a fall of `rate` hPa per 3 h centred on `at`
function pressureWithFall(t0, hours, at, rate, width = 6) {
  const pts = [];
  let p = 1010;
  for (let i = 0; i < hours; i++) {
    const t = t0 + i * HOUR;
    if (Math.abs(i - at) <= width / 2) p += rate / 3;
    pts.push({ t, p });
  }
  return pts;
}

test("fallEpisodes finds one fall, its steepest hour and where the fast part starts", () => {
  const t0 = Math.floor(1_800_000_000_000 / HOUR) * HOUR;
  const eps = fallEpisodes(pressureWithFall(t0, 60, 30, -4.5));
  assert.strictEqual(eps.length, 1);
  assert.ok(eps[0].rate <= -4.4);
  assert.ok(eps[0].onsetStrong != null && eps[0].onsetStrong <= eps[0].peak);
  assert.strictEqual(fallEpisodes(pressureWithFall(t0, 60, 30, -0.3)).length, 0);
});

test("pressureOutlook groups models by time and grades agreement", () => {
  const t0 = Math.floor(1_800_000_000_000 / HOUR) * HOUR;
  const now = t0 + 2 * HOUR;
  const four = {
    a: pressureWithFall(t0, 60, 30, -4.5),
    b: pressureWithFall(t0, 60, 31, -4.0),
    c: pressureWithFall(t0, 60, 29, -4.8),
    d: pressureWithFall(t0, 60, 30, -4.2),
  };
  const sure = pressureOutlook(four, now, 48);
  assert.strictEqual(sure.length, 1);
  assert.strictEqual(sure[0].agree, 4);
  assert.strictEqual(sure[0].confidence, "high");
  assert.strictEqual(sure[0].level, "fast-fall");

  const split = pressureOutlook({ ...four, c: pressureWithFall(t0, 60, 30, -0.2), d: pressureWithFall(t0, 60, 30, -0.2) }, now, 48);
  assert.strictEqual(split[0].agree, 2);
  assert.strictEqual(split[0].confidence, "medium");

  const lone = pressureOutlook({ ...four, b: pressureWithFall(t0, 60, 30, 0), c: pressureWithFall(t0, 60, 30, 0), d: pressureWithFall(t0, 60, 30, 0) }, now, 48);
  assert.strictEqual(lone[0].confidence, "low");

  const far = pressureWithFall(t0, 120, 100, -4.5);
  assert.strictEqual(pressureOutlook({ a: far }, now, 48).length, 0, "a fall beyond the horizon is not announced");
  assert.strictEqual(pressureOutlook({}, now, 48).length, 0);
});

const { buildMapStations } = require("../mapdata.js");

test("buildMapStations packs series compactly and drops stations with no observed wind", () => {
  const t0 = Math.floor(1_800_000_000_000 / HOUR) * HOUR;
  const now = t0 + 3 * HOUR;
  const run = (location) => ({
    model: "m",
    location,
    runTime: t0,
    hours: [t0, t0 + HOUR, t0 + 2 * HOUR, t0 + 5 * HOUR].map((t) => ({ t, dir: deg(270), speed: 7.26, p: 1010 })),
  });
  const forecasts = [run("a"), run("b")];
  const observations = [{ t: t0 + 2 * HOUR, location: "a", dir: deg(250), speed: 6.04 }];
  const out = buildMapStations({
    locations: [
      { label: "a", name: "Alpha", latitude: 57.5, longitude: 11.5 },
      { label: "b", latitude: 57.6, longitude: 11.6 },
    ],
    forecasts,
    observations,
    now,
    pastHours: 6,
    futureHours: 6,
  });
  assert.strictEqual(out.length, 1, "b has no observed wind, so it is left out");
  assert.strictEqual(out[0].name, "Alpha");
  assert.deepStrictEqual(out[0].observed, [[t0 + 2 * HOUR, 250, 6]]);
  assert.deepStrictEqual(out[0].models.m[3], [t0 + 5 * HOUR, 270, 7.3]);
});
