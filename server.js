#!/usr/bin/env node
// Standalone HTTP service: fetches forecasts, archives them, verifies them
// against observations, and serves the scoreboard + webapp. No Signal K
// runtime required — see STANDALONE.md for ingestion options.

const http = require("http");
const fs = require("fs");
const path = require("path");

const { loadConfig, saveConfig } = require("./config.js");
const createStore = require("./store.js");
const openMeteo = require("./providers/openMeteo.js");
const { circularMeanFromSums, computeScoreboard, buildCurves, pressureTrend, pressureOutlook } = require("./verify.js");
const { fetchStationIndex, fetchStationSamples } = require("./vivaLocations.js");
const { retryDelayMs, describeHealth } = require("./health.js");
const { buildMapStations } = require("./mapdata.js");

const PROVIDERS = [openMeteo];
const OBS_BUCKET_MS = 10 * 60 * 1000;
const SCOREBOARD_CACHE_MS = 5 * 60 * 1000;
const PUBLIC_DIR = path.join(__dirname, "public");

const cfg = loadConfig();
cfg.models = cfg.models || openMeteo.defaultModels;

fs.mkdirSync(cfg.dataDir, { recursive: true });
const store = createStore(cfg.dataDir, (msg) => console.error("[store]", msg));
store.prune(cfg.retentionDays);

let dirPaths = new Map(); // label -> label (kept for parity with plugin's path-keyed lookup)
let knownSlugs = new Set(cfg.locations.map((l) => l.label));
let stationIndex = null; // slug -> { latitude, longitude, name } from ViVa
let scoreboardCache = null;
let buckets = new Map(); // label -> { start, sumSin, sumCos, nDir, sumSpeed, nSpeed }
let counters = {
  forecastRuns: 0,
  fetchErrors: 0,
  obsRecords: 0,
  pressureRecords: 0,
  lastFetchAt: null,
  lastError: null,
};

// Tracks where each active location came from, so unchecking a station in
// the settings panel actually stops it being fetched — 'manual' (config
// file locations[]) and 'api' (POST /api/observations) entries are never
// auto-removed, only 'viva' entries whose station id drops out of
// vivaStationIds.
let locationSource = new Map(); // label -> { type: 'manual'|'viva'|'api', stationId? }
for (const l of cfg.locations) locationSource.set(l.label, { type: "manual" });

function locationByLabel(label) {
  return cfg.locations.find((l) => l.label === label);
}

function addLocation(loc, source) {
  cfg.locations.push(loc);
  knownSlugs.add(loc.label);
  locationSource.set(loc.label, source || { type: "manual" });
  console.log(`[locations] added '${loc.label}' at ${loc.latitude.toFixed(3)}, ${loc.longitude.toFixed(3)}`);
}

function removeLocation(label) {
  cfg.locations = cfg.locations.filter((l) => l.label !== label);
  knownSlugs.delete(label);
  locationSource.delete(label);
  buckets.delete(label);
  pressureBuckets.delete(label);
  pressureLabels.delete(label);
  console.log(`[locations] removed '${label}' — no longer in vivaStationIds`);
}

function flushBucket(label, force) {
  const b = buckets.get(label);
  if (!b || b.nDir === 0) return;
  if (!force && Date.now() - b.start < OBS_BUCKET_MS) return;
  store.append("observations", {
    t: b.start + Math.round(OBS_BUCKET_MS / 2),
    location: label,
    dir: circularMeanFromSums(b.sumSin, b.sumCos),
    speed: b.nSpeed > 0 ? b.sumSpeed / b.nSpeed : null,
    n: b.nDir,
  });
  counters.obsRecords++;
  buckets.delete(label);
}

// Barometer readings, bucketed the same way as wind: ten-minute means.
// Pressure follows the station selection. Any selected ViVa station that has
// a Lufttryck sample is archived, whether or not it also reports wind.
const pressureBuckets = new Map(); // label -> { start, sum, n }
const pressureLabels = new Set();  // locations whose station has reported pressure
const pressureCapable = new Map(); // ViVa station id -> bool, from the daily probe
let lastPressureProbeAt = 0;

function flushPressure(label, force) {
  const b = pressureBuckets.get(label);
  if (!b || b.n === 0) return;
  if (!force && Date.now() - b.start < OBS_BUCKET_MS) return;
  store.append("pressure", {
    t: b.start + Math.round(OBS_BUCKET_MS / 2),
    location: label,
    hpa: b.sum / b.n,
    n: b.n,
  });
  counters.pressureRecords++;
  pressureBuckets.delete(label);
}

function addPressure(label, hpa) {
  let b = pressureBuckets.get(label);
  if (b && Date.now() - b.start >= OBS_BUCKET_MS) {
    flushPressure(label, true);
    b = null;
  }
  if (!b) {
    b = { start: Date.now(), sum: 0, n: 0 };
    pressureBuckets.set(label, b);
  }
  b.sum += hpa;
  b.n++;
}

// value: radians. Mirrors index.js's bucketing so store.js/verify.js need no changes.
function addObservation(label, kind, value) {
  let b = buckets.get(label);
  if (b && Date.now() - b.start >= OBS_BUCKET_MS) {
    flushBucket(label, true);
    b = null;
  }
  if (!b) {
    b = { start: Date.now(), sumSin: 0, sumCos: 0, nDir: 0, sumSpeed: 0, nSpeed: 0 };
    buckets.set(label, b);
  }
  if (kind === "dir") {
    b.sumSin += Math.sin(value);
    b.sumCos += Math.cos(value);
    b.nDir++;
  } else {
    b.sumSpeed += value;
    b.nSpeed++;
  }
}

let unresolvedVivaStationIds = [];

const startedAt = Date.now();

// Why the station index matters enough to track: with no index there are no
// locations, and with no locations the service archives nothing at all while
// still looking idle rather than broken.
let stationIndexState = {
  loaded: false,
  attempts: 0,
  lastError: null,
  lastLoadedAt: null,
  nextRetryAt: null,
};
let stationRetryTimer = null;

function expectsVivaStations() {
  return cfg.autoDiscoverViva || cfg.vivaStationIds.length > 0;
}

function currentHealth() {
  return describeHealth({
    now: Date.now(),
    startedAt,
    locationCount: cfg.locations.length,
    expectsVivaStations: expectsVivaStations(),
    stationIndexLoaded: stationIndexState.loaded,
    stationIndexError: stationIndexState.lastError,
    lastFetchAt: counters.lastFetchAt,
    forecastRuns: counters.forecastRuns,
    fetchIntervalHours: cfg.fetchIntervalHours,
  });
}

async function refreshStationIndex() {
  try {
    stationIndex = await fetchStationIndex();
    if (stationRetryTimer) {
      clearTimeout(stationRetryTimer);
      stationRetryTimer = null;
    }
    stationIndexState = {
      loaded: true,
      attempts: 0,
      lastError: null,
      lastLoadedAt: Date.now(),
      nextRetryAt: null,
    };
    console.log(`[viva] station index loaded: ${stationIndex.bySlug.size} slugs`);
    unresolvedVivaStationIds = [];
    const wantedIds = new Set(cfg.vivaStationIds.map(Number));
    for (const id of cfg.vivaStationIds) {
      const st = stationIndex.byId.get(Number(id));
      if (!st) {
        console.log(`[viva] station ID ${id} not found in index — check the number`);
        unresolvedVivaStationIds.push(Number(id));
        continue;
      }
      if (knownSlugs.has(st.slug)) continue;
      addLocation(
        { label: st.slug, latitude: st.latitude, longitude: st.longitude },
        { type: "viva", stationId: st.id }
      );
    }
    // vivaStationIds is authoritative for which viva-sourced stations stay
    // active — anything unchecked in the settings panel stops being fetched.
    for (const [label, src] of [...locationSource]) {
      if (src.type === "viva" && !wantedIds.has(Number(src.stationId))) {
        removeLocation(label);
      }
    }
  } catch (e) {
    // Without a retry a boot-time failure costs a full day of collection,
    // because the only other attempt is the daily refresh.
    stationIndexState.attempts++;
    stationIndexState.lastError = e.message;
    const delay = retryDelayMs(stationIndexState.attempts);
    stationIndexState.nextRetryAt = Date.now() + delay;
    console.error(
      `[viva] station index fetch failed (attempt ${stationIndexState.attempts}): ${e.message} — ` +
        `retrying in ${Math.round(delay / 1000)}s, ${cfg.locations.length} location(s) active meanwhile`
    );
    if (stationRetryTimer) clearTimeout(stationRetryTimer);
    stationRetryTimer = setTimeout(refreshStationIndex, delay);
  }
}

// Poll live wind for every ViVa-sourced location and feed it into the same
// bucketing pipeline POST /api/observations uses — makes standalone mode
// self-sufficient for ViVa stations without any external bridge.
async function pollVivaObservations() {
  const vivaLocations = [...locationSource].filter(([, src]) => src.type === "viva");
  for (const [label, src] of vivaLocations) {
    try {
      const { wind, pressure } = await fetchStationSamples(src.stationId);
      if (wind) {
        addObservation(label, "dir", (wind.dirDeg * Math.PI) / 180);
        addObservation(label, "speed", wind.speedMs);
      }
      if (pressure) {
        pressureLabels.add(label);
        addPressure(label, pressure.hpa);
      }
    } catch (e) {
      console.error(`[viva] poll failed for '${label}' (#${src.stationId}):`, e.message);
    }
  }
}

// Which of the 185 stations have a barometer, so the settings panel can say so
// before you pick one. One call per station, a few at a time, once a day.
async function probePressureStations() {
  if (!stationIndex || Date.now() - lastPressureProbeAt < 20 * 3600 * 1000) return;
  lastPressureProbeAt = Date.now();
  const ids = [...stationIndex.byId.keys()];
  let next = 0;
  async function worker() {
    while (next < ids.length) {
      const id = ids[next++];
      try {
        pressureCapable.set(id, (await fetchStationSamples(id)).pressure != null);
      } catch (e) {
        // leave unknown; tried again tomorrow
      }
    }
  }
  await Promise.all([worker(), worker(), worker(), worker()]);
  const n = [...pressureCapable.values()].filter(Boolean).length;
  console.log(`[viva] barometer probe done: ${n} of ${pressureCapable.size} stations report pressure`);
}

const KM_PER_RAD = 6371;
function distanceKm(a, b) {
  const t = (x) => (x * Math.PI) / 180;
  const h =
    Math.sin(t(b.latitude - a.latitude) / 2) ** 2 +
    Math.cos(t(a.latitude)) * Math.cos(t(b.latitude)) * Math.sin(t(b.longitude - a.longitude) / 2) ** 2;
  return 2 * KM_PER_RAD * Math.asin(Math.sqrt(h));
}

// A barometer 30 km away reads the same weather system. Past 60 km it stops
// being the same weather, so no reading is better than a borrowed one.
const PRESSURE_MAX_KM = 60;

function barometerFor(label) {
  const loc = locationByLabel(label);
  if (!loc) return null;
  if (pressureLabels.has(label)) return { label, distKm: 0 };
  let best = null;
  for (const other of pressureLabels) {
    const o = locationByLabel(other);
    if (!o) continue;
    const d = distanceKm(loc, o);
    if (d <= PRESSURE_MAX_KM && (!best || d < best.distKm)) best = { label: other, distKm: d };
  }
  return best;
}

let fetchInProgress = false;

async function fetchAll() {
  if (fetchInProgress) {
    console.log("[fetch] cycle already running — skipped");
    return;
  }
  // "0 runs archived total, 0 errors" is what a cycle with no locations used
  // to log, which reads like a quiet night rather than a dead service.
  if (cfg.locations.length === 0) {
    const why = !expectsVivaStations()
      ? "no locations in the config and ViVa discovery is off"
      : stationIndexState.loaded
        ? "the station index loaded but resolved none of the configured stations"
        : `the station index has not loaded yet (${stationIndexState.lastError || "no attempt has succeeded"})`;
    console.error(`[fetch] nothing to fetch — ${why}`);
    return;
  }
  fetchInProgress = true;
  counters.lastFetchAt = Date.now();
  try {
    for (const provider of PROVIDERS) {
      for (const model of cfg.models) {
        if (!provider.models.includes(model)) {
          console.log(`[fetch] unknown model '${model}' for provider ${provider.name} — skipped`);
          continue;
        }
        for (const loc of [...cfg.locations]) {
          try {
            const run = await provider.fetchRun(model, loc);
            run.location = loc.label;
            store.append("forecasts", run);
            counters.forecastRuns++;
          } catch (e) {
            counters.fetchErrors++;
            counters.lastError = `${model}@${loc.label}: ${e.message}`;
            console.error(`[fetch] failed for ${model} at ${loc.label}: ${e.message}`);
          }
          await new Promise((resolve) => setTimeout(resolve, 300));
        }
      }
    }
    console.log(`[fetch] cycle done — ${counters.forecastRuns} runs archived total, ${counters.fetchErrors} errors`);
  } finally {
    fetchInProgress = false;
  }
}

function buildScoreboard() {
  const now = Date.now();
  if (scoreboardCache && now - scoreboardCache.generatedAt < SCOREBOARD_CACHE_MS) {
    return scoreboardCache;
  }
  const forecasts = store.readSince("forecasts", now - (cfg.verifyWindowDays + 8) * 86400000);
  const observations = store.readSince("observations", now - cfg.verifyWindowDays * 86400000 - 3600000);
  const sb = computeScoreboard({ forecasts, observations, now, windowDays: cfg.verifyWindowDays });
  const byLabel = new Map(cfg.locations.map((l) => [l.label, l]));
  for (const loc of sb.locations) {
    const known = byLabel.get(loc.label);
    if (known) {
      loc.latitude = known.latitude;
      loc.longitude = known.longitude;
    }
  }
  sb.modelLabels = openMeteo.modelLabels;
  scoreboardCache = sb;
  return sb;
}

// ---- ingestion: generic HTTP push, e.g. from NMEA/boat-instrument bridges ----
// POST /api/observations  { location, latitude?, longitude?, dirDeg, speedMs?, t? }
// If `location` is unknown and latitude/longitude are given, it is
// auto-registered (same behavior as ViVa auto-discovery had in the plugin).
function handleObservationPost(body) {
  const { location, latitude, longitude, dirDeg, speedMs } = body;
  if (!location || typeof dirDeg !== "number") {
    throw new Error("required: location (string), dirDeg (number)");
  }
  if (!knownSlugs.has(location)) {
    if (typeof latitude !== "number" || typeof longitude !== "number") {
      throw new Error(`unknown location '${location}' — include latitude/longitude to register it`);
    }
    addLocation({ label: location, latitude, longitude }, { type: "api" });
  }
  addObservation(location, "dir", (dirDeg * Math.PI) / 180);
  if (typeof speedMs === "number") addObservation(location, "speed", speedMs);
}

// ---- PUT /api/config: settings-panel edits ----
function applyConfigUpdate(body) {
  if (body.vivaStationIds !== undefined) {
    if (!Array.isArray(body.vivaStationIds)) throw new Error("vivaStationIds must be an array of numbers");
    const ids = body.vivaStationIds.map(Number).filter((n) => Number.isFinite(n) && n > 0);
    cfg.vivaStationIds = [...new Set(ids)];
  }
  if (body.models !== undefined) {
    if (!Array.isArray(body.models) || body.models.length === 0) {
      throw new Error("models must be a non-empty array");
    }
    const valid = new Set(openMeteo.models);
    for (const m of body.models) {
      if (!valid.has(m)) throw new Error(`unknown model '${m}'`);
    }
    cfg.models = [...new Set(body.models)];
  }
  for (const [key, min] of [
    ["fetchIntervalHours", 1],
    ["retentionDays", 1],
    ["verifyWindowDays", 1],
  ]) {
    if (body[key] === undefined) continue;
    const n = Number(body[key]);
    if (!Number.isFinite(n) || n < min) throw new Error(`${key} must be a number >= ${min}`);
    cfg[key] = n;
  }
  rescheduleFetchTimer();
}

// ---- minimal static file server for public/ ----
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".json": "application/json",
};

function serveStatic(req, res, pathname) {
  const rel = pathname === "/" ? "/index.html" : pathname;
  const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403).end("forbidden");
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404).end("not found");
      return;
    }
    const ext = path.extname(filePath);
    res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
    res.end(data);
  });
}

function json(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > 1e6) req.destroy(new Error("body too large"));
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  const { pathname, searchParams } = new URL(req.url, `http://${req.headers.host}`);

  try {
    if (pathname === "/api/status" && req.method === "GET") {
      return json(res, 200, {
        config: {
          locations: cfg.locations.map((l) => l.label),
          models: cfg.models,
          autoDiscoverViva: cfg.autoDiscoverViva,
          fetchIntervalHours: cfg.fetchIntervalHours,
        },
        counters,
        pendingBuckets: [...buckets.keys()],
        stationIndex: {
          loaded: stationIndexState.loaded,
          slugs: stationIndex ? stationIndex.bySlug.size : 0,
          lastLoadedAt: stationIndexState.lastLoadedAt,
          failedAttempts: stationIndexState.attempts,
          lastError: stationIndexState.lastError,
          nextRetryAt: stationIndexState.nextRetryAt,
          unresolvedStationIds: unresolvedVivaStationIds,
        },
        health: currentHealth(),
      });
    }

    if (pathname === "/api/stations" && req.method === "GET") {
      if (!stationIndex) return json(res, 503, { error: "station index not yet loaded" });
      const list = [];
      for (const [slug, st] of stationIndex.bySlug) {
        list.push({
          id: st.id,
          slug,
          name: st.name || slug,
          latitude: st.latitude,
          longitude: st.longitude,
          hasPressure: pressureCapable.has(st.id) ? pressureCapable.get(st.id) : null,
        });
      }
      list.sort((a, b) => a.name.localeCompare(b.name));
      return json(res, 200, list);
    }

    if (pathname === "/api/scoreboard" && req.method === "GET") {
      return json(res, 200, buildScoreboard());
    }

    if (pathname === "/api/curves" && req.method === "GET") {
      const location = searchParams.get("location");
      if (!location) return json(res, 400, { error: "location query param required" });
      const pastHours = Math.max(1, Number(searchParams.get("pastHours")) || 48);
      const futureHours = Math.max(1, Number(searchParams.get("futureHours")) || 48);
      const now = Date.now();
      const windowStart = now - pastHours * 3600000;
      // Extra lookback so runs fetched before windowStart, whose hours[] still
      // reach into the window, aren't missed (provider gives ~8 days per run).
      const forecasts = store.readSince("forecasts", windowStart - 8 * 86400000);
      const observations = store.readSince("observations", windowStart);
      return json(res, 200, buildCurves({ forecasts, observations, location, now, pastHours, futureHours }));
    }

    if (pathname === "/api/pressure" && req.method === "GET") {
      const location = searchParams.get("location");
      if (!location) return json(res, 400, { error: "location query param required" });
      const src = barometerFor(location);
      if (!src) return json(res, 200, { available: false, location, maxKm: PRESSURE_MAX_KM });
      const pastHours = Math.max(1, Number(searchParams.get("pastHours")) || 48);
      const futureHours = Math.max(1, Number(searchParams.get("futureHours")) || 48);
      const now = Date.now();
      const windowStart = now - pastHours * 3600000;
      const forecasts = store.readSince("forecasts", windowStart - 8 * 86400000);
      const curves = buildCurves({ forecasts, observations: [], location: src.label, now, pastHours, futureHours });
      const observed = store
        .readSince("pressure", windowStart)
        .filter((r) => r.location === src.label)
        .map((r) => ({ t: r.t, p: r.hpa }))
        .sort((a, b) => a.t - b.t);
      const models = {};
      for (const [m, pts] of Object.entries(curves.models)) {
        const withP = pts.filter((p) => p.p != null).map((p) => ({ t: p.t, p: p.p }));
        if (withP.length) models[m] = withP;
      }
      const srcSource = locationSource.get(src.label);
      const st = srcSource && stationIndex ? stationIndex.byId.get(srcSource.stationId) : null;
      return json(res, 200, {
        available: true,
        location,
        source: { label: src.label, name: st ? st.name : src.label, distKm: src.distKm },
        generatedAt: now,
        windowStart: curves.windowStart,
        windowEnd: curves.windowEnd,
        observed,
        models,
        trend: pressureTrend(observed.map((o) => ({ t: o.t, hpa: o.p })), now),
        outlook: pressureOutlook(models, now, futureHours),
      });
    }

    if (pathname === "/api/map" && req.method === "GET") {
      const pastHours = Math.max(1, Number(searchParams.get("pastHours")) || 48);
      const futureHours = Math.max(1, Number(searchParams.get("futureHours")) || 48);
      const now = Date.now();
      const windowStart = now - pastHours * 3600000;
      const forecasts = store.readSince("forecasts", windowStart - 8 * 86400000);
      const observations = store.readSince("observations", windowStart);
      const named = cfg.locations.map((l) => {
        const src = locationSource.get(l.label);
        const st = src && src.stationId != null && stationIndex ? stationIndex.byId.get(src.stationId) : null;
        return { ...l, name: st ? st.name : l.label };
      });
      const stations = buildMapStations({ locations: named, forecasts, observations, now, pastHours, futureHours });

      // Latest reading and 3 h tendency for every barometer in use.
      const recent = store.readSince("pressure", now - 4 * 3600000);
      const baro = new Map();
      for (const label of pressureLabels) {
        const pts = recent.filter((r) => r.location === label).map((r) => ({ t: r.t, hpa: r.hpa }));
        const tr = pressureTrend(pts, now);
        const loc = named.find((l) => l.label === label);
        if (loc) baro.set(label, { label, name: loc.name, lat: loc.latitude, lon: loc.longitude, hpa: tr.hpa, change3h: tr.change3h, level: tr.level });
      }
      for (const s of stations) {
        const src = barometerFor(s.label);
        const b = src && baro.get(src.label);
        s.pressure = b ? { name: b.name, distKm: src.distKm, hpa: b.hpa, change3h: b.change3h, level: b.level } : null;
      }
      const shown = new Set(stations.filter((s) => baro.has(s.label)).map((s) => s.label));
      const barometers = [...baro.values()].filter((b) => !shown.has(b.label));
      return json(res, 200, {
        generatedAt: now,
        windowStart,
        windowEnd: now + futureHours * 3600000,
        modelLabels: openMeteo.modelLabels,
        stations,
        barometers,
      });
    }

    if (pathname === "/api/fetch-now" && req.method === "POST") {
      if (fetchInProgress) {
        return json(res, 409, { error: "a fetch cycle is already running" });
      }
      await refreshStationIndex();
      await Promise.all([fetchAll(), pollVivaObservations()]);
      for (const label of [...buckets.keys()]) flushBucket(label, true);
      for (const label of [...pressureBuckets.keys()]) flushPressure(label, true);
      scoreboardCache = null; // force the next /api/scoreboard to recompute
      return json(res, 200, { ok: true, counters, locations: cfg.locations.map((l) => l.label) });
    }

    if (pathname === "/api/models" && req.method === "GET") {
      return json(res, 200, {
        available: openMeteo.models.map((id) => ({ id, label: openMeteo.modelLabels[id] || id })),
        selected: cfg.models,
      });
    }

    if (pathname === "/api/config" && req.method === "GET") {
      return json(res, 200, {
        vivaStationIds: cfg.vivaStationIds,
        unresolvedVivaStationIds,
        models: cfg.models,
        fetchIntervalHours: cfg.fetchIntervalHours,
        retentionDays: cfg.retentionDays,
        verifyWindowDays: cfg.verifyWindowDays,
      });
    }

    if (pathname === "/api/config" && req.method === "PUT") {
      const raw = await readBody(req);
      let body;
      try {
        body = JSON.parse(raw);
      } catch (e) {
        return json(res, 400, { error: "invalid JSON" });
      }
      try {
        applyConfigUpdate(body);
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
      await refreshStationIndex();
      if (!stationTimer) stationTimer = setInterval(refreshStationIndex, 24 * 3600 * 1000);
      saveConfig(cfg);
      return json(res, 200, {
        vivaStationIds: cfg.vivaStationIds,
        unresolvedVivaStationIds,
        models: cfg.models,
        fetchIntervalHours: cfg.fetchIntervalHours,
        retentionDays: cfg.retentionDays,
        verifyWindowDays: cfg.verifyWindowDays,
      });
    }

    if (pathname === "/api/observations" && req.method === "POST") {
      const raw = await readBody(req);
      let body;
      try {
        body = JSON.parse(raw);
      } catch (e) {
        return json(res, 400, { error: "invalid JSON" });
      }
      try {
        handleObservationPost(body);
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
      return json(res, 202, { ok: true });
    }

    if (req.method === "GET") {
      return serveStatic(req, res, pathname);
    }

    json(res, 404, { error: "not found" });
  } catch (e) {
    console.error("[http] unhandled error:", e);
    json(res, 500, { error: "internal error" });
  }
});

const VIVA_POLL_INTERVAL_MS = 60 * 1000; // matches signalk-viva's default pollInterval

let stationTimer = null;
let flushTimer = null;
let pruneTimer = null;
let fetchTimer = null;
let vivaPollTimer = null;
let probeTimer = null;

// Re-armed whenever fetchIntervalHours changes via PUT /api/config.
function rescheduleFetchTimer() {
  if (fetchTimer) clearInterval(fetchTimer);
  fetchTimer = setInterval(fetchAll, cfg.fetchIntervalHours * 3600 * 1000);
}

function start() {
  if (cfg.autoDiscoverViva || cfg.vivaStationIds.length > 0) {
    refreshStationIndex();
    stationTimer = setInterval(refreshStationIndex, 24 * 3600 * 1000);
  } else if (cfg.locations.length === 0) {
    console.log("[start] no locations configured and auto-discovery is off — waiting for POST /api/observations to register one");
  }

  flushTimer = setInterval(() => {
    for (const label of [...buckets.keys()]) flushBucket(label, false);
    for (const label of [...pressureBuckets.keys()]) flushPressure(label, false);
  }, 60 * 1000);
  pruneTimer = setInterval(() => store.prune(cfg.retentionDays), 24 * 3600 * 1000);

  setTimeout(fetchAll, 60 * 1000);
  rescheduleFetchTimer();

  // Give station discovery a head start so the first poll has something to poll.
  setTimeout(pollVivaObservations, 15 * 1000);
  // Self-guarded to once a day, but checked often so a failed index load at
  // boot does not postpone the probe a whole day.
  setTimeout(probePressureStations, 120 * 1000);
  probeTimer = setInterval(probePressureStations, 15 * 60 * 1000);
  vivaPollTimer = setInterval(pollVivaObservations, VIVA_POLL_INTERVAL_MS);

  server.listen(cfg.port, () => {
    console.log(`forecast-skill standalone listening on :${cfg.port} (data dir: ${cfg.dataDir})`);
  });
}

function shutdown() {
  console.log("shutting down...");
  if (stationRetryTimer) {
    clearTimeout(stationRetryTimer);
    stationRetryTimer = null;
  }
  for (const t of [stationTimer, flushTimer, pruneTimer, fetchTimer, vivaPollTimer, probeTimer]) {
    if (t) clearInterval(t);
  }
  for (const label of [...buckets.keys()]) flushBucket(label, true);
  for (const label of [...pressureBuckets.keys()]) flushPressure(label, true);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

start();
