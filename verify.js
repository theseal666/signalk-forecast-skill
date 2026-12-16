// Pure math for circular quantities and forecast verification.
// No I/O in this module — everything here is unit-testable in isolation.

function normalize(diff) {
  while (diff > Math.PI) diff -= 2 * Math.PI;
  while (diff < -Math.PI) diff += 2 * Math.PI;
  return diff;
}

function normalize2pi(angle) {
  return ((angle % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
}

function circularMeanFromSums(sumSin, sumCos) {
  return normalize2pi(Math.atan2(sumSin, sumCos));
}

// Lead-time buckets: a pair lands in the first bucket whose upper bound
// (hours between model run and valid time) it fits under
const BUCKETS = [
  { id: "1h", maxHours: 1 },
  { id: "2h", maxHours: 2 },
  { id: "3h", maxHours: 3 },
  { id: "6h", maxHours: 6 },
  { id: "12h", maxHours: 12 },
  { id: "24h", maxHours: 24 },
  { id: "2d", maxHours: 48 },
  { id: "3d", maxHours: 72 },
  { id: "5d", maxHours: 120 },
  { id: "7d", maxHours: 168 },
];

function bucketIndexForLead(leadMs) {
  const h = leadMs / 3600000;
  for (let i = 0; i < BUCKETS.length; i++) {
    if (h <= BUCKETS[i].maxHours) return i;
  }
  return -1;
}

// Binary search for the observation nearest to t (arr sorted by t)
function nearestObs(obsSorted, t, tolMs) {
  let lo = 0;
  let hi = obsSorted.length - 1;
  let best = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const o = obsSorted[mid];
    if (best === null || Math.abs(o.t - t) < Math.abs(best.t - t)) best = o;
    if (o.t < t) lo = mid + 1;
    else hi = mid - 1;
  }
  return best && Math.abs(best.t - t) <= tolMs ? best : null;
}

// --- Composite skill score helpers ---

// Unwrap a direction series to avoid zigzag artifacts at the 0/2π boundary.
// pts: [{t, v}] sorted by t, v in radians.
function unwrapDir(pts) {
  if (!pts.length) return [];
  const out = [{ t: pts[0].t, v: pts[0].v }];
  for (let i = 1; i < pts.length; i++) {
    let diff = pts[i].v - pts[i - 1].v;
    while (diff > Math.PI) diff -= 2 * Math.PI;
    while (diff < -Math.PI) diff += 2 * Math.PI;
    out.push({ t: pts[i].t, v: out[i - 1].v + diff });
  }
  return out;
}

// Detect inflection points where the series reverses by >= threshold.
// Returns [{t, v}] at confirmed extrema (peaks and troughs).
function zigzagEvents(pts, threshold) {
  if (pts.length < 3) return [];
  const events = [];
  let extreme = pts[0];
  let trend = 0; // 0 = not yet established, +1 = rising, -1 = falling
  for (let i = 1; i < pts.length; i++) {
    const p = pts[i];
    const d = p.v - extreme.v;
    if (trend === 0) {
      if (d >= threshold) { trend = 1; extreme = p; }
      else if (d <= -threshold) { trend = -1; extreme = p; }
    } else if (trend === 1) {
      if (p.v >= extreme.v) {
        extreme = p;
      } else if (extreme.v - p.v >= threshold) {
        events.push(extreme); extreme = p; trend = -1;
      }
    } else {
      if (p.v <= extreme.v) {
        extreme = p;
      } else if (p.v - extreme.v >= threshold) {
        events.push(extreme); extreme = p; trend = 1;
      }
    }
  }
  return events;
}

// Collapse a point series into hourly bins (circular-mean direction, mean
// speed) so change-event detection sees tactically real shifts, not the
// minute-scale sensor noise a weather model can never resolve. Forecasts are
// already hourly; smoothing the observations puts both on the same footing.
// pts: [{t, dir (rad), speed?}] sorted by t  ->  [{t, dir, speed}] sorted by t
function smoothHourly(pts) {
  const bins = new Map();
  for (const p of pts) {
    const h = Math.floor(p.t / 3600000) * 3600000;
    if (!bins.has(h)) bins.set(h, { t: h, sumSin: 0, sumCos: 0, sumSpeed: 0, nSpeed: 0 });
    const b = bins.get(h);
    b.sumSin += Math.sin(p.dir);
    b.sumCos += Math.cos(p.dir);
    if (typeof p.speed === "number") { b.sumSpeed += p.speed; b.nSpeed++; }
  }
  return [...bins.values()]
    .sort((a, b) => a.t - b.t)
    .map((b) => ({
      t: b.t,
      dir: Math.atan2(b.sumSin, b.sumCos),
      speed: b.nSpeed > 0 ? b.sumSpeed / b.nSpeed : null,
    }));
}

// Match each observed event to the nearest forecast event within toleranceMs
// (greedy, shortest-distance-first). Returns { hits, misses, falseAlarms }.
function matchEvents(obsEvents, fcstEvents, toleranceMs) {
  const usedFcst = new Set();
  const hits = [];
  const misses = [];
  for (const obs of obsEvents) {
    let bestIdx = -1;
    let bestDt = Infinity;
    for (let i = 0; i < fcstEvents.length; i++) {
      if (usedFcst.has(i)) continue;
      const dt = Math.abs(fcstEvents[i].t - obs.t);
      if (dt <= toleranceMs && dt < bestDt) { bestDt = dt; bestIdx = i; }
    }
    if (bestIdx >= 0) {
      hits.push({ obs, fcst: fcstEvents[bestIdx] });
      usedFcst.add(bestIdx);
    } else {
      misses.push(obs);
    }
  }
  const falseAlarms = fcstEvents.filter((_, i) => !usedFcst.has(i));
  return { hits, misses, falseAlarms };
}

// Per-bucket score normalisation scale for wind speed (M6).
// A |speed_error| of this many m/s maps to score = 0; smaller errors score higher.
// 5 m/s ≈ 10 kts — a large but plausible error in coastal sailing conditions.
const SCORE_SPEED_SCALE_MS = 5.0;

// Wind-speed gain = mean(observed) / mean(forecast): the factor to multiply a
// forecast by to land on reality. Reported alongside dirBias because the
// coarse global models smooth the land/sea roughness contrast, and at an
// exposed station that is not a trim-level error — ECMWF at 0.25° has read
// under half the true speed at some stations in these waters.
//
// A multiplicative gain travels better than an absolute m/s bias: the
// under-reading scales with the wind, so one factor holds across strengths
// where a fixed offset would be wrong at both ends. It needs real wind and a
// real sample to mean anything, hence the floors below.
const GAIN_MIN_PAIRS = 20;
const GAIN_MIN_MEAN_SPEED_MS = 1.0;

// Mean observed over mean forecast, or null when there is too little wind or
// too few pairs for the ratio to be anything but noise.
function speedGainFrom(nSpeed, sumFSpeed, sumOSpeed) {
  if (nSpeed < GAIN_MIN_PAIRS) return null;
  const meanF = sumFSpeed / nSpeed;
  const meanO = sumOSpeed / nSpeed;
  if (meanF < GAIN_MIN_MEAN_SPEED_MS || meanO < GAIN_MIN_MEAN_SPEED_MS) return null;
  return meanO / meanF;
}

// Composite score constants — calibrated for racing use.
// ±3h is the matching window: an observed shift with a predicted shift
// inside it counts as a catch, full stop — no partial credit for being
// early or late within that window. Getting the shift at all is what
// matters; how early/late it landed is reported separately (timingBiasMin),
// not folded into the score. Magnitude still scores on a soft falloff:
// ±15°/±1.5 m/s is "perfect", 0 at the tolerance boundary.
const COMPOSITE_DIR_THRESHOLD_RAD = (20 * Math.PI) / 180; // ≥20° swing confirms a tactically real dir shift
const COMPOSITE_SPD_THRESHOLD_MS = 2.0;                   // ≥2.0 m/s swing confirms spd event
const COMPOSITE_TIMING_TOL_MS = 3 * 3600 * 1000;          // ±3h matching window ("did it catch it")
const COMPOSITE_DIR_TOL_DEG = 15;                         // ±15° magnitude tolerance
const COMPOSITE_SPD_TOL_MS = 1.5;                         // ±1.5 m/s magnitude tolerance
const COMPOSITE_MIN_OBS_EVENTS = 2;                       // refuse to score with < 2 observed events
const COMPOSITE_MAX_LEAD_MS = 48 * 3600 * 1000;           // only score forecasts ≤ 48h lead

// Mean signed timing offset over a set of matched hits, in minutes.
// Positive = the model predicted the shift later than it actually happened
// ("runs late" — trust it, but nudge your mental clock earlier).
// Negative = the model called it before it actually happened ("runs early").
function meanTimingBiasMin(hits) {
  if (hits.length === 0) return null;
  const sumMs = hits.reduce((s, h) => s + (h.fcst.t - h.obs.t), 0);
  return Math.round(sumMs / hits.length / 60000);
}

// Composite score for one (location, model) pair over the verification window.
//
// "How reliably does this model catch the wind shifts that actually happen,
// at the right time and size?" Per quality dimension the component is
//   component = F1(recall, precision) × mean_hit_quality
// where F1 is the harmonic mean of recall and precision. F1 penalises both
// missed shifts and false alarms, but — unlike the old recall×precision
// product — does not collapse toward zero, so scores spread across 0–1 and
// rank models meaningfully.
//
// "Timing" components score whether the shift was caught at all (any hit
// within the ±3h window = full credit) — a shift that lands 5 minutes late
// scores identically to one that lands bang on time. "Magnitude" components
// still use a soft falloff. How early/late hits land on average is reported
// separately via dirTimingBiasMin/speedTimingBiasMin, informational only.
//
// Component weights (renormalised over whatever data is present):
//   0.35 — direction-event timing (catch rate)
//   0.20 — direction-event magnitude
//   0.20 — speed-event timing (catch rate)
//   0.15 — speed-event magnitude
//
// Returns an object:
//   { score, recall, precision, hits, obsEvents, dirTimingBiasMin, speedTimingBiasMin }
// where recall/hits/obsEvents describe the DIRECTION shifts (used for the
// plain-language "catches N of M shifts" summary). score is null when there
// are not enough observed events to judge. *TimingBiasMin is null when there
// are no hits to average.
//
// obsPts: [{t, dir (rad), speed? (m/s)}] sorted by t
// fcstPts: [{t, dir (rad), speed? (m/s)}] — ≤48h lead, deduped by valid time (latest run wins)
function computeComposite(obsPts, fcstPts) {
  const NONE = {
    score: null,
    recall: null,
    precision: null,
    hits: 0,
    obsEvents: 0,
    dirTimingBiasMin: null,
    speedTimingBiasMin: null,
  };
  if (obsPts.length < 5 || fcstPts.length < 5) return NONE;

  // Smooth observations to hourly so we score real shifts, not sensor noise.
  const obsPtsH = smoothHourly(obsPts);

  const obsDir = unwrapDir(obsPtsH.map((p) => ({ t: p.t, v: p.dir })));
  const fcstDir = unwrapDir(fcstPts.map((p) => ({ t: p.t, v: p.dir })));
  const obsEvents = zigzagEvents(obsDir, COMPOSITE_DIR_THRESHOLD_RAD);
  const fcstEvents = zigzagEvents(fcstDir, COMPOSITE_DIR_THRESHOLD_RAD);

  const obsSpd = obsPtsH.filter((p) => p.speed != null).map((p) => ({ t: p.t, v: p.speed }));
  const fcstSpd = fcstPts.filter((p) => p.speed != null).map((p) => ({ t: p.t, v: p.speed }));
  const obsSpdEvents = zigzagEvents(obsSpd, COMPOSITE_SPD_THRESHOLD_MS);
  const fcstSpdEvents = zigzagEvents(fcstSpd, COMPOSITE_SPD_THRESHOLD_MS);

  const hasDirEvents = obsEvents.length >= COMPOSITE_MIN_OBS_EVENTS;
  const hasSpdEvents = obsSpdEvents.length >= COMPOSITE_MIN_OBS_EVENTS;
  if (!hasDirEvents && !hasSpdEvents) return NONE;

  let totalWeight = 0;
  let totalScore = 0;

  // One component: weight × F1(recall, precision) × mean-hit-score.
  function applyComponent(recall, precision, hits, weight, scoreFn) {
    const f1 = recall + precision > 0 ? (2 * recall * precision) / (recall + precision) : 0;
    const meanHit =
      hits.length > 0 ? hits.reduce((s, h) => s + scoreFn(h), 0) / hits.length : 0;
    totalScore += weight * f1 * meanHit;
    totalWeight += weight;
  }

  let dirRecall = null;
  let dirPrecision = null;
  let dirHits = 0;
  let dirObs = 0;
  let dirTimingBiasMin = null;
  let speedTimingBiasMin = null;

  if (hasDirEvents) {
    const { hits, misses, falseAlarms } = matchEvents(
      obsEvents,
      fcstEvents,
      COMPOSITE_TIMING_TOL_MS
    );
    const nObs = hits.length + misses.length;
    const nFcst = hits.length + falseAlarms.length;
    const recall = nObs > 0 ? hits.length / nObs : 0;
    const precision = nFcst > 0 ? hits.length / nFcst : 0;
    dirRecall = recall;
    dirPrecision = precision;
    dirHits = hits.length;
    dirObs = nObs;
    dirTimingBiasMin = meanTimingBiasMin(hits);
    // Timing: any hit within the ±3h window is a full-credit catch — being
    // early or late inside that window doesn't reduce the score.
    applyComponent(recall, precision, hits, 0.35, () => 1);
    // Magnitude: 0 at boundary (15°), 1 at perfect (0°)
    applyComponent(recall, precision, hits, 0.20, (h) =>
      Math.max(
        0,
        1 - ((Math.abs(h.fcst.v - h.obs.v) * 180) / Math.PI) / COMPOSITE_DIR_TOL_DEG
      )
    );
  }

  if (hasSpdEvents) {
    const { hits, misses, falseAlarms } = matchEvents(
      obsSpdEvents,
      fcstSpdEvents,
      COMPOSITE_TIMING_TOL_MS
    );
    const nObs = hits.length + misses.length;
    const nFcst = hits.length + falseAlarms.length;
    const recall = nObs > 0 ? hits.length / nObs : 0;
    const precision = nFcst > 0 ? hits.length / nFcst : 0;
    speedTimingBiasMin = meanTimingBiasMin(hits);
    applyComponent(recall, precision, hits, 0.20, () => 1);
    applyComponent(recall, precision, hits, 0.15, (h) =>
      Math.max(0, 1 - Math.abs(h.fcst.v - h.obs.v) / COMPOSITE_SPD_TOL_MS)
    );
  }

  const score = totalWeight > 0 ? totalScore / totalWeight : null;
  return {
    score,
    recall: dirRecall,
    precision: dirPrecision,
    hits: dirHits,
    obsEvents: dirObs,
    dirTimingBiasMin,
    speedTimingBiasMin,
  };
}

// Cheap stable fingerprint of a forecast's hourly payload. Two fetches whose
// hours are identical are the *same* model run re-served by the provider.
function fingerprintHours(hours) {
  let s = "";
  for (const h of hours) s += h.t + ":" + h.dir + ":" + h.speed + ";";
  return s;
}

// Attribute every fetched run to the true model run that produced it.
//
// Open-Meteo does not report model init time and re-serves the same run across
// several fetches (measured on real data: ~2.9× on average, up to 7× for
// ECMWF). Left uncorrected, one run is treated as many, each stamped with a
// different fetch time — so a single forecast for a given valid time is scored
// at several different (fake) lead times. Here we detect identical re-serves
// per (model, location) and rewrite each run's effective run time to the
// *first* fetch at which that exact content appeared. That first-seen time is
// the best available proxy for init time and the correct origin for lead time.
//
// Note: first-seen still lags true init by the provider's publish latency
// (larger for ECMWF than for MET Norway); recovering absolute init would need a
// provider that reports it or a per-model schedule table. What this fixes is
// the dominant error — the same run being counted at many phantom lead times.
//
// Returns the records sorted by fetch time, each carrying `_runTime`.
function attributeRunTimes(forecasts) {
  const sorted = [...forecasts].sort((a, b) => a.runTime - b.runTime);
  const firstSeen = new Map(); // "model|loc" -> Map<fingerprint, runTime>
  for (const r of sorted) {
    const key = `${r.model}|${r.location}`;
    if (!firstSeen.has(key)) firstSeen.set(key, new Map());
    const seen = firstSeen.get(key);
    const fp = fingerprintHours(r.hours);
    if (!seen.has(fp)) seen.set(fp, r.runTime);
    r._runTime = seen.get(fp);
  }
  return sorted;
}

// Below this measured speed the wind direction is mostly noise, so those hours
// count for speed but not for direction. The cut is on the observation only:
// cutting on each model's own forecast would give every model different hours.
const DIR_MIN_SPEED_MS = 5 * 0.514444; // 5 knots

const directionCounts = (obs) =>
  typeof obs.speed !== "number" || obs.speed >= DIR_MIN_SPEED_MS;

const matchScoreFrom = (nDir, sumDirScore, nSpeed, sumSpeedScore) => {
  if (!nDir) return null; // no usable direction, so no match score either
  const dir = sumDirScore / nDir;
  return nSpeed ? 0.7 * dir + 0.3 * (sumSpeedScore / nSpeed) : dir;
};

// Reduce a bucket's deduplicated (valid-time -> pair) map into aggregate stats.
function reduceCell(pairMap) {
  let n = 0, nDir = 0, sumAbs = 0, sumSigned = 0, sumDirScore = 0;
  let nSpeed = 0, sumSpeedAbs = 0, sumSpeedScore = 0, sumVec2 = 0;
  let sumSpeedSigned = 0, sumFSpeed = 0, sumOSpeed = 0;
  let nPersist = 0, sumPersistAbs = 0;
  for (const p of pairMap.values()) {
    const dErr = normalize(p.fDir - p.o.dir);
    const dErrDeg = (Math.abs(dErr) * 180) / Math.PI;
    const useDir = directionCounts(p.o);
    n++;
    if (useDir) {
      nDir++;
      sumAbs += Math.abs(dErr);
      sumSigned += dErr;
      sumDirScore += Math.max(0, 1 - dErrDeg / 90);
    }
    if (p.fSpeed != null && typeof p.o.speed === "number") {
      const sErr = Math.abs(p.fSpeed - p.o.speed);
      nSpeed++;
      sumSpeedAbs += sErr;
      sumSpeedSigned += p.fSpeed - p.o.speed;
      sumFSpeed += p.fSpeed;
      sumOSpeed += p.o.speed;
      sumSpeedScore += Math.max(0, 1 - sErr / SCORE_SPEED_SCALE_MS);
      const dx = p.fSpeed * Math.sin(p.fDir) - p.o.speed * Math.sin(p.o.dir);
      const dy = p.fSpeed * Math.cos(p.fDir) - p.o.speed * Math.cos(p.o.dir);
      sumVec2 += dx * dx + dy * dy;
    }
    if (useDir && p.baseObs) {
      nPersist++;
      sumPersistAbs += Math.abs(normalize(p.baseObs.dir - p.o.dir));
    }
  }
  return {
    n, nDir, sumAbs, sumSigned, sumDirScore,
    nSpeed, sumSpeedAbs, sumSpeedScore, sumVec2,
    sumSpeedSigned, sumFSpeed, sumOSpeed,
    nPersist, sumPersistAbs,
  };
}

// ---------- same hours for every model ----------
// cellsByModel: model -> BUCKETS.map(Map<validTime, pair>). Within a bucket,
// keep only the hours that every model with data in that bucket has, so no
// model wins by having been absent on a hard day.
function keepCommonHours(cellsByModel) {
  BUCKETS.forEach((_, i) => {
    const maps = [...cellsByModel.values()].map((c) => c[i]).filter((m) => m.size);
    const common = maps.length
      ? [...maps[0].keys()].filter((t) => maps.every((m) => m.has(t)))
      : [];
    const keep = new Set(common);
    for (const m of maps) for (const t of [...m.keys()]) if (!keep.has(t)) m.delete(t);
  });
}

// ---------- too close to call ----------
const HORIZON_GROUPS = {
  race: ["1h", "2h", "3h", "6h", "12h"],
  now: ["1h", "2h", "3h"],
  morning: ["6h", "12h"],
  before: ["24h", "2d"],
};
const VERDICT_MIN_DAYS = 5;
// two-sided 95 % Student t, indexed by degrees of freedom
const T95 = [0, 12.71, 4.30, 3.18, 2.78, 2.57, 2.45, 2.36, 2.31, 2.26, 2.23,
  2.20, 2.18, 2.16, 2.14, 2.13, 2.12, 2.11, 2.10, 2.09, 2.09];

function groupScore(pairs) {
  const c = reduceCell(pairs);
  return matchScoreFrom(c.nDir, c.sumDirScore, c.nSpeed, c.sumSpeedScore);
}

// Rank the models over one horizon and mark those that cannot be told apart
// from the leader. Errors within a day are strongly correlated, so the day is
// the unit: `tied` unless the 95 % interval of the daily score difference to
// the leader lies entirely above zero.
function horizonVerdict(cellsByModel, ids) {
  const idx = ids.map((id) => BUCKETS.findIndex((b) => b.id === id));
  const rows = [];
  for (const [model, cells] of cellsByModel) {
    const all = new Map();
    const days = new Map();
    for (const i of idx) {
      for (const [t, p] of cells[i]) {
        const key = `${i}|${t}`;
        const day = Math.floor(t / 86400000);
        all.set(key, p);
        if (!days.has(day)) days.set(day, new Map());
        days.get(day).set(key, p);
      }
    }
    const score = groupScore(all);
    if (score == null) continue;
    const daily = new Map();
    for (const [day, pairs] of days) {
      const s = groupScore(pairs);
      if (s != null) daily.set(day, s);
    }
    rows.push({ model, score, n: all.size, daily });
  }
  rows.sort((a, b) => b.score - a.score);
  if (!rows.length) return null;

  const lead = rows[0];
  const models = rows.map((r) => {
    const diff = [...lead.daily]
      .filter(([day]) => r.daily.has(day))
      .map(([day, s]) => s - r.daily.get(day));
    let tied = true;
    if (r !== lead && diff.length >= VERDICT_MIN_DAYS) {
      const mean = diff.reduce((a, b) => a + b, 0) / diff.length;
      const variance =
        diff.reduce((a, b) => a + (b - mean) ** 2, 0) / (diff.length - 1);
      const t = T95[diff.length - 1] || 1.96;
      tied = mean - t * Math.sqrt(variance / diff.length) <= 0;
    }
    return { model: r.model, score: r.score, n: r.n, tied };
  });
  // Shared first place is unbroken from the top: a model ranked above one that
  // is level with the leader is shown as level too, never below it.
  for (let i = models.length - 2; i >= 0; i--) {
    if (models[i + 1].tied) models[i].tied = true;
  }
  return { days: lead.daily.size, models };
}

// ---------- observation quality gate ----------
//
// A station that reports a constant wind direction still looks healthy from
// the outside: the speed varies, the samples arrive on time, nothing errors.
// Every model is then scored against a value that never moves. At Måseskär
// that ran for two weeks and handed all five models 102–115° of direction
// error, which is worse than guessing, since 90° is the mean error of a
// random direction. Numbers like that are not merely useless, they drag down
// any comparison the station takes part in.
//
// So a station has to show that its direction actually moves before it is
// allowed to judge a forecast. Working stations in these waters spread over
// 79–86° of circular standard deviation across a fortnight. A dead feed sits
// at zero. The threshold below is nowhere near either, so it catches the dead
// feed without ever questioning a real one.
const QC_MIN_OBS = 48;                // ~8 h of 10-minute means
const QC_MIN_DIR_SPREAD_DEG = 2.0;

// Circular standard deviation in degrees, the honest spread measure for an
// angle. 0 means every sample pointed the same way.
function circularSpreadDeg(dirsRad) {
  const n = dirsRad.length;
  if (n === 0) return null;
  let sumSin = 0, sumCos = 0;
  for (const d of dirsRad) {
    sumSin += Math.sin(d);
    sumCos += Math.cos(d);
  }
  const R = Math.min(1, Math.hypot(sumSin, sumCos) / n);
  if (R >= 1) return 0;
  if (R <= 0) return 180;
  return (Math.sqrt(-2 * Math.log(R)) * 180) / Math.PI;
}

// { ok, reasons[], nObs, dirSpread_deg } for one location's observations
// inside the verification window. `ok: false` means nothing scored against
// this station should be believed, and the webapp says so rather than
// quietly ranking models on it.
function assessObsQuality(obsPts) {
  const dirs = obsPts.filter((o) => typeof o.dir === "number").map((o) => o.dir);
  const spread = circularSpreadDeg(dirs);
  const reasons = [];

  if (dirs.length < QC_MIN_OBS) {
    reasons.push("too-few-observations");
  } else if (spread != null && spread < QC_MIN_DIR_SPREAD_DEG) {
    reasons.push("direction-stuck");
  }

  const speeds = obsPts
    .map((o) => o.speed)
    .filter((v) => typeof v === "number");
  if (speeds.length >= QC_MIN_OBS && new Set(speeds).size === 1) {
    reasons.push("speed-stuck");
  }

  return {
    ok: reasons.length === 0,
    reasons,
    nObs: dirs.length,
    dirSpread_deg: spread,
  };
}

// Pair archived forecasts with observations and aggregate error statistics
// per (location, model, lead-time bucket) over the verification window.
//
// Two corrections vs. a naive point-by-point pass:
//   1. Lead time is measured from each forecast's *attributed run time*
//      (see attributeRunTimes), not from the fetch that happened to serve it.
//   2. Each (bucket, valid time) contributes exactly one verification — the
//      freshest run whose lead lands in that bucket — instead of one per fetch.
//      This removes a ~28× autocorrelated over-count that made `n` and every
//      error average misleading. The pre-dedup count is kept as `nRaw`.
//
// Every pair also gets a persistence comparison: "the wind stays as it was at
// the run's init". A model only has skill if it beats that.
//
// Each model entry also receives a `composite` score (0–1) computed from
// change-event detection across the full ≤48h lead-time horizon.
function computeScoreboard({ forecasts, observations, now, windowDays }) {
  const TOL_MS = 15 * 60 * 1000;
  const windowStart = now - windowDays * 86400000;

  const obsByLoc = new Map();
  for (const o of observations) {
    if (typeof o.dir !== "number") continue;
    if (!obsByLoc.has(o.location)) obsByLoc.set(o.location, []);
    obsByLoc.get(o.location).push(o);
  }
  for (const arr of obsByLoc.values()) arr.sort((a, b) => a.t - b.t);

  // Collapse re-served fetches back onto their true runs before scoring.
  const runs = attributeRunTimes(forecasts);

  // acc: loc -> model -> BUCKETS.map(Map<validTime, pair>) — deduped pairs.
  // rawCounts: loc -> model -> BUCKETS.map(int) — pairs before dedup (nRaw).
  const acc = new Map();
  const rawCounts = new Map();

  // forecastSeries: "loc|model" -> Map<validTime_ms, {t, dir, speed, runTime}>
  // Latest run's forecast per valid time, for composite scoring.
  const forecastSeries = new Map();

  const cellsFor = (loc, model) => {
    if (!acc.has(loc)) {
      acc.set(loc, new Map());
      rawCounts.set(loc, new Map());
    }
    const m = acc.get(loc);
    const rc = rawCounts.get(loc);
    if (!m.has(model)) {
      m.set(model, BUCKETS.map(() => new Map()));
      rc.set(model, BUCKETS.map(() => 0));
    }
    return { cells: m.get(model), raw: rc.get(model) };
  };

  for (const run of runs) {
    const runTime = run._runTime != null ? run._runTime : run.runTime;
    const obs = obsByLoc.get(run.location);
    if (!obs || obs.length === 0) continue;
    const baseObs = nearestObs(obs, runTime, 2 * TOL_MS);
    const seriesKey = `${run.location}|${run.model}`;

    for (const h of run.hours) {
      if (h.t > now || h.t < windowStart || h.t < runTime) continue;
      const leadMs = h.t - runTime;
      const bi = bucketIndexForLead(leadMs);

      // One deduped verification per (bucket, valid time): freshest run wins.
      if (bi >= 0) {
        const o = nearestObs(obs, h.t, TOL_MS);
        if (o) {
          const { cells, raw } = cellsFor(run.location, run.model);
          raw[bi]++;
          const cellMap = cells[bi];
          const existing = cellMap.get(h.t);
          if (!existing || runTime > existing.runTime) {
            cellMap.set(h.t, {
              runTime,
              o,
              fDir: h.dir,
              fSpeed: typeof h.speed === "number" ? h.speed : null,
              baseObs,
            });
          }
        }
      }

      // Build deduplicated forecast series for composite (≤48h lead only)
      if (leadMs <= COMPOSITE_MAX_LEAD_MS) {
        if (!forecastSeries.has(seriesKey)) forecastSeries.set(seriesKey, new Map());
        const series = forecastSeries.get(seriesKey);
        const existing = series.get(h.t);
        if (!existing || runTime > existing.runTime) {
          series.set(h.t, {
            t: h.t,
            dir: h.dir,
            speed: typeof h.speed === "number" ? h.speed : null,
            runTime,
          });
        }
      }
    }
  }

  const toDeg = (r) => (r * 180) / Math.PI;
  const locations = [];
  for (const [loc, models] of acc) {
    const obsPts = (obsByLoc.get(loc) || []).filter(
      (o) => o.t >= windowStart && o.t <= now
    );
    const rcModels = rawCounts.get(loc);
    keepCommonHours(models);
    const entry = { label: loc, quality: assessObsQuality(obsPts), models: [] };
    entry.verdicts = Object.fromEntries(
      Object.entries(HORIZON_GROUPS).map(([k, ids]) => [k, horizonVerdict(models, ids)])
    );
    for (const [model, cells] of models) {
      const seriesKey = `${loc}|${model}`;
      const seriesMap = forecastSeries.get(seriesKey);
      const fcstPts = seriesMap
        ? [...seriesMap.values()].sort((a, b) => a.t - b.t)
        : [];
      const raw = rcModels.get(model);

      entry.models.push({
        model,
        composite: computeComposite(obsPts, fcstPts),
        buckets: cells.map((pairMap, i) => {
          const c = reduceCell(pairMap);
          const dirMAE = c.nDir ? c.sumAbs / c.nDir : null;
          const persistMAE = c.nPersist ? c.sumPersistAbs / c.nPersist : null;
          const dirSkill = dirMAE != null && persistMAE ? 1 - dirMAE / persistMAE : null;
          const speedMAE = c.nSpeed ? c.sumSpeedAbs / c.nSpeed : null;
          // 0.7 × direction + 0.3 × speed. Direction is averaged over the
          // hours with enough wind to have one, speed over all hours.
          const score = matchScoreFrom(c.nDir, c.sumDirScore, c.nSpeed, c.sumSpeedScore);
          return {
            id: BUCKETS[i].id,
            n: c.n,           // deduped — honest independent-ish sample count
            nDir: c.nDir,     // of those, hours with ≥ 5 kn to judge direction on
            nRaw: raw[i],     // pre-dedup pairs (for transparency/debugging)
            score,
            dirMAE_deg: dirMAE != null ? toDeg(dirMAE) : null,
            dirBias_deg: c.nDir ? toDeg(c.sumSigned / c.nDir) : null,
            speedMAE_ms: speedMAE,
            speedBias_ms: c.nSpeed ? c.sumSpeedSigned / c.nSpeed : null,
            speedGain: speedGainFrom(c.nSpeed, c.sumFSpeed, c.sumOSpeed),
            vectorRMSE_ms: c.nSpeed ? Math.sqrt(c.sumVec2 / c.nSpeed) : null,
            persistenceMAE_deg: persistMAE != null ? toDeg(persistMAE) : null,
            skill: dirSkill,
          };
        }),
      });
    }
    entry.models.sort((a, b) => a.model.localeCompare(b.model));
    locations.push(entry);
  }
  locations.sort((a, b) => a.label.localeCompare(b.label));

  return { generatedAt: now, windowDays, buckets: BUCKETS, locations };
}

// Per-model forecast track + observed track for one location, for the
// spaghetti/scroll chart: observed stops at `now` (can't observe the
// future); each model's forecast line continues into the future from its
// latest run. Past portion uses the same freshest-run-wins dedup as the
// scoreboard, so the line matches what verification actually scored against
// — not just the single oldest run's stale prediction.
//
// Returns { location, generatedAt, windowStart, windowEnd,
//           observed: [{t, dir, speed}], models: { <model>: [{t, dir, speed}] } }
function buildCurves({ forecasts, observations, location, now, pastHours, futureHours }) {
  const windowStart = now - pastHours * 3600000;
  const windowEnd = now + futureHours * 3600000;

  const runs = attributeRunTimes(forecasts.filter((f) => f.location === location));

  // model -> Map<validTime, {t, dir, speed, runTime}> — freshest run wins per valid time.
  const series = new Map();
  for (const run of runs) {
    const runTime = run._runTime != null ? run._runTime : run.runTime;
    if (!series.has(run.model)) series.set(run.model, new Map());
    const m = series.get(run.model);
    for (const h of run.hours) {
      if (h.t < windowStart || h.t > windowEnd) continue;
      const existing = m.get(h.t);
      // On a tie (the same run re-served), keep the copy that has pressure.
      const upgrade = existing && runTime === existing.runTime && existing.p == null && typeof h.p === "number";
      if (!existing || runTime > existing.runTime || upgrade) {
        m.set(h.t, {
          t: h.t,
          dir: h.dir,
          speed: typeof h.speed === "number" ? h.speed : null,
          p: typeof h.p === "number" ? h.p : null,
          runTime,
        });
      }
    }
  }

  const models = {};
  for (const [model, m] of series) {
    models[model] = [...m.values()]
      .sort((a, b) => a.t - b.t)
      .map((p) => ({ t: p.t, dir: p.dir, speed: p.speed, p: p.p }));
  }

  const observed = observations
    .filter((o) => o.location === location && o.t >= windowStart && o.t <= now && typeof o.dir === "number")
    .map((o) => ({ t: o.t, dir: o.dir, speed: typeof o.speed === "number" ? o.speed : null }))
    .sort((a, b) => a.t - b.t);

  return { location, generatedAt: now, windowStart, windowEnd, observed, models };
}

// ---------- pressure trend ----------
// The three-hour tendency is the number every barometer reading comes down to.
// Thresholds follow the WMO wording for a 3 h change: 1.6 hPa is "falling",
// 3.6 is "falling quickly", 6.0 is "falling very rapidly". A fast fall is the
// early tell of a front or a blow, often before the wind has moved at all.
const PRESSURE_WINDOW_MS = 3 * 3600 * 1000;
const PRESSURE_MIN_POINTS = 6;          // of up to 18 ten-minute means
const PRESSURE_MIN_SPAN_MS = 90 * 60 * 1000;
const PRESSURE_MAX_AGE_MS = 45 * 60 * 1000;

// pts: [{t, hpa}]. Least-squares slope over the last three hours, expressed as
// hPa per 3 h. A straight fit rather than last minus first, so one noisy
// reading at either end cannot set off or hide an alert. `unknown` when the
// barometer has gone quiet, rather than reporting an old trend as current.
function pressureTrend(pts, now) {
  const w = pts
    .filter((p) => typeof p.hpa === "number" && p.t > now - PRESSURE_WINDOW_MS && p.t <= now)
    .sort((a, b) => a.t - b.t);
  const latest = w[w.length - 1] || null;
  const unknown = {
    level: "unknown",
    hpa: latest ? latest.hpa : null,
    change3h: null,
    nPoints: w.length,
  };
  if (w.length < PRESSURE_MIN_POINTS) return unknown;
  if (latest.t - w[0].t < PRESSURE_MIN_SPAN_MS) return unknown;
  if (now - latest.t > PRESSURE_MAX_AGE_MS) return unknown;

  const hours = w.map((p) => (p.t - w[0].t) / 3600000);
  const meanX = hours.reduce((a, b) => a + b, 0) / w.length;
  const meanY = w.reduce((a, p) => a + p.hpa, 0) / w.length;
  let sxy = 0;
  let sxx = 0;
  w.forEach((p, i) => {
    sxy += (hours[i] - meanX) * (p.hpa - meanY);
    sxx += (hours[i] - meanX) ** 2;
  });
  const change3h = (sxy / sxx) * 3;

  const a = Math.abs(change3h);
  const dir = change3h < 0 ? "fall" : "rise";
  let level = "steady";
  if (a >= 6) level = `very-fast-${dir}`;
  else if (a >= 3.6) level = `fast-${dir}`;
  else if (a >= 1.6) level = dir;
  return { level, hpa: latest.hpa, change3h, nPoints: w.length };
}

// ---------- pressure outlook ----------
// When does each model expect the next pressure fall, and do they agree? Checked
// against four months of SMHI measurements at Vinga (33 falls of 1.6 hPa per 3 h
// or more): when all four models, or three of them, put a fall at the same time
// a day ahead, it happened in 14 of 15 and 6 of 9 cases (within 6 h), with the
// timing right to about an hour. Two of four was right about every other time,
// one of four about one time in five. So agreement is the confidence.
const OUTLOOK_FALL = 1.6;
const OUTLOOK_STRONG = 3.6;
const OUTLOOK_GROUP_MS = 6 * 3600 * 1000;

// pts: [{t, p}] hourly. Falls of `limit` hPa per 3 h or more, each as
// { onset, last, peak, rate, onsetStrong } with peak the steepest hour.
function fallEpisodes(pts, limit = OUTLOOK_FALL, gapMs = 12 * 3600 * 1000) {
  const m = new Map(pts.filter((p) => typeof p.p === "number").map((p) => [p.t, p.p]));
  const keys = [...m.keys()].sort((a, b) => a - b);
  const out = [];
  let cur = null;
  for (const t of keys) {
    if (!m.has(t - 3 * 3600000)) continue;
    const x = m.get(t) - m.get(t - 3 * 3600000);
    if (x > -limit) continue;
    if (!cur || t - cur.last > gapMs) {
      cur = { onset: t, last: t, peak: t, rate: x, onsetStrong: null };
      out.push(cur);
    }
    cur.last = t;
    if (x < cur.rate) {
      cur.rate = x;
      cur.peak = t;
    }
    if (cur.onsetStrong == null && x <= -OUTLOOK_STRONG) cur.onsetStrong = t;
  }
  return out;
}

const medianOf = (a) => {
  const s = [...a].sort((x, y) => x - y);
  return s[Math.floor(s.length / 2)];
};

// modelSeries: { model: [{t, p}] }. Falls whose steepest hour lies between now
// and now + horizonHours, grouped across models, soonest first.
function pressureOutlook(modelSeries, now, horizonHours = 48) {
  const end = now + horizonHours * 3600000;
  const withData = Object.entries(modelSeries).filter(([, pts]) =>
    pts.some((p) => p.t >= now && p.t <= end && typeof p.p === "number")
  );
  const of = withData.length;
  const eps = [];
  for (const [model, pts] of withData) {
    for (const e of fallEpisodes(pts)) {
      if (e.peak >= now && e.peak <= end) eps.push({ ...e, model });
    }
  }
  eps.sort((a, b) => a.peak - b.peak);

  const groups = [];
  for (const e of eps) {
    const g = groups.find((x) => Math.abs(e.peak - x.first) <= OUTLOOK_GROUP_MS && !x.models.has(e.model));
    if (g) {
      g.models.add(e.model);
      g.eps.push(e);
    } else {
      groups.push({ first: e.peak, models: new Set([e.model]), eps: [e] });
    }
  }

  return groups
    .map((g) => {
      const rate = medianOf(g.eps.map((e) => e.rate));
      const strongOnsets = g.eps.map((e) => e.onsetStrong).filter((t) => t != null);
      const share = g.models.size / of;
      return {
        peak: medianOf(g.eps.map((e) => e.peak)),
        onset: medianOf(g.eps.map((e) => e.onset)),
        onsetStrong: strongOnsets.length ? medianOf(strongOnsets) : null,
        rate,
        level: rate <= -6 ? "very-fast-fall" : rate <= -OUTLOOK_STRONG ? "fast-fall" : "fall",
        agree: g.models.size,
        of,
        models: [...g.models].sort(),
        confidence: share >= 0.75 ? "high" : share >= 0.5 ? "medium" : "low",
      };
    })
    .sort((a, b) => a.peak - b.peak);
}

module.exports = {
  pressureOutlook,
  fallEpisodes,
  pressureTrend,
  normalize,
  normalize2pi,
  circularMeanFromSums,
  BUCKETS,
  assessObsQuality,
  circularSpreadDeg,
  speedGainFrom,
  DIR_MIN_SPEED_MS,
  bucketIndexForLead,
  nearestObs,
  unwrapDir,
  zigzagEvents,
  matchEvents,
  smoothHourly,
  computeComposite,
  fingerprintHours,
  attributeRunTimes,
  computeScoreboard,
  buildCurves,
};
