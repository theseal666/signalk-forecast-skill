// Everything the map page needs in one payload: for every station with wind
// data, what was observed and what each model believes, hour by hour, so the
// page can move a time slider without asking the server again.

const { buildCurves } = require("./verify.js");

const toDeg = (rad) => Math.round((((rad * 180) / Math.PI) % 360 + 360) % 360);
const r1 = (x) => Math.round(x * 10) / 10;

// locations: [{ label, name, latitude, longitude }]. A location with no
// observed wind in the window is left out: a barometer-only station has
// forecasts but nothing to compare them with.
//
// Series are [t, directionDegrees, speedMs] triples to keep the payload small.
function buildMapStations({ locations, forecasts, observations, now, pastHours, futureHours }) {
  const stations = [];
  for (const loc of locations) {
    const c = buildCurves({ forecasts, observations, location: loc.label, now, pastHours, futureHours });
    if (c.observed.length === 0) continue;
    const triple = (p) => [p.t, toDeg(p.dir), p.speed == null ? null : r1(p.speed)];
    const models = {};
    for (const [m, pts] of Object.entries(c.models)) models[m] = pts.map(triple);
    stations.push({
      label: loc.label,
      name: loc.name || loc.label,
      lat: loc.latitude,
      lon: loc.longitude,
      observed: c.observed.map(triple),
      models,
    });
  }
  return stations;
}

module.exports = { buildMapStations };
