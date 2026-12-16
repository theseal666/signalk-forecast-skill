// Auto-discovery of ViVa station coordinates. Independent of the viva
// plugin's code — this uses the same public Sjöfartsverket API and the same
// slug convention, so labels line up with the paths viva publishes.

const STATION_LIST_URL =
  "https://services.viva.sjofartsverket.se:8080/output/vivaoutputservice.svc/vivastation/";

// Must produce the same slugs as the signalk-viva plugin
function slugify(name) {
  return (
    name
      .replace(/\(.*?\)/g, "")
      .normalize("NFD")
      .replace(/\p{M}/gu, "")
      .replace(/[^a-zA-Z0-9]+/g, "")
      .toLowerCase() || "station"
  );
}

// Returns { bySlug, byId } where:
//   bySlug: slug -> { latitude, longitude, name, slug }
//   byId:   stationNumber -> same entry  (keyed by the integer station ID from the ViVa API)
//
// Two stations can slugify to the same string — slugify() strips
// parenthetical suffixes, so e.g. "Stenungsund (Petroport)" and
// "Stenungsund (Borealis)" both collapse to "stenungsund". Since every
// location is keyed by slug throughout this app, an un-disambiguated
// collision would silently make the second station unreachable (it'd never
// get added, never show up in /api/stations, nothing — no error, just
// missing). First-seen keeps the plain slug (matches signalk-viva's
// convention, and doesn't change labels already in use by archived data);
// any later station sharing that slug gets its ID appended so it stays
// distinct and reachable.
async function fetchStationIndex() {
  const res = await fetch(STATION_LIST_URL, {
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ViVa station list`);
  const json = await res.json();
  const bySlug = new Map();
  const byId = new Map();
  for (const s of json.GetStationsResult.Stations) {
    if (typeof s.Lat !== "number" || typeof s.Lon !== "number") continue;
    const baseSlug = slugify(s.Name);
    // ViVa API field name for station number: try ID then StationID
    const id = s.ID ?? s.StationID;
    const slug = bySlug.has(baseSlug) ? `${baseSlug}-${id}` : baseSlug;
    const entry = { latitude: s.Lat, longitude: s.Lon, name: s.Name, slug, id: id != null ? Number(id) : null };
    bySlug.set(slug, entry);
    if (id != null) byId.set(Number(id), entry);
  }
  return { bySlug, byId };
}

// Live per-station samples — same base URL as the station list, with the
// station ID appended. Conventions (Medelvind = average wind, direction
// from Heading in degrees, numeric value extraction) match signalk-viva
// so the two report identically for the same station.
function parseWindValue(sample) {
  const match = String(sample.Value).replace(",", ".").match(/-?\d+(\.\d+)?/);
  if (!match) return sample.Calm ? 0 : null;
  return parseFloat(match[0]); // ViVa wind samples are already m/s
}

// { speedMs, dirDeg, updated } from the Medelvind (average wind) sample, or
// null if there is no usable wind sample.
function windFromSamples(samples) {
  const sample = (samples || []).find((s) => /^medelvind/i.test(s.Name));
  if (!sample) return null;
  const speedMs = parseWindValue(sample);
  if (speedMs == null || typeof sample.Heading !== "number") return null;
  return { speedMs, dirDeg: sample.Heading, updated: sample.Updated };
}

// { hpa, updated } from the Lufttryck sample, or null. Only 17 of 185
// stations have a barometer. The range check drops a sensor that reports
// nonsense rather than letting it set off a pressure-drop alert.
function pressureFromSamples(samples) {
  const sample = (samples || []).find((s) => s.Type === "pressure" || /^lufttryck/i.test(s.Name));
  if (!sample) return null;
  const m = String(sample.Value).replace(",", ".").match(/-?\d+(\.\d+)?/);
  if (!m) return null;
  let hpa = parseFloat(m[0]);
  const unit = String(sample.Unit || "hPa").trim().toLowerCase();
  if (unit === "pa") hpa /= 100;
  else if (unit === "kpa") hpa *= 10;
  if (!(hpa > 850 && hpa < 1090)) return null;
  return { hpa, updated: sample.Updated };
}

// One call per station gives everything it reports: { wind, pressure }, each
// null when the station has no such sensor.
async function fetchStationSamples(stationId) {
  const res = await fetch(`${STATION_LIST_URL}${stationId}`, {
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ViVa station ${stationId}`);
  const json = await res.json();
  const result = json.GetSingleStationResult;
  if (!result) throw new Error(`no data for ViVa station ${stationId}`);
  return { wind: windFromSamples(result.Samples), pressure: pressureFromSamples(result.Samples) };
}

async function fetchStationWind(stationId) {
  return (await fetchStationSamples(stationId)).wind;
}

module.exports = {
  slugify,
  fetchStationIndex,
  fetchStationWind,
  fetchStationSamples,
  pressureFromSamples,
};
