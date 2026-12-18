# signalk-forecast-skill

<p align="center">
  <img src="IMG/logo.png" alt="Forecast Skill" width="320">
</p>

A SignalK plugin that fetches wind forecasts from multiple weather models,
verifies them against real observations (ViVa weather stations, or any
SignalK wind source), and keeps a running **skill scoreboard** — which model
fits reality best, per location and forecast lead time.

Built for pre-race preparation: in the days before a start, the plugin
quietly collects each model's predictions and scores them as the weather
actually happens. By race morning you know whether to plan around ECMWF,
the high-resolution Nordic model, or neither — and whether your trusted
model habitually reads a few degrees left or right at your racecourse.

**Status: M3 + M5 + M6 live** — verification, composite skill score, forecast
track charts, and webapp running on KarukeraPi since July 2026, plus a
standalone deployment (this branch) since August 2026. See [PLAN.md](PLAN.md)
for architecture and roadmap.

Fully independent of (but a good neighbor to)
[signalk-windshift](https://github.com/theseal666/signalk-windshift) and
[signalk-viva](https://github.com/theseal666/signalk-viva-plugin):
integration is via SignalK paths and HTTP only.

**This `standalone` branch adds a second way to run it: a plain Node HTTP
service (`server.js`) with no Signal K runtime involved at all**, configured
through the webapp itself (a settings panel behind the ⚙ icon, top right) or
`config.json`. The Signal K plugin (`index.js`) still works exactly as
described below if you'd rather run it there. See
[STANDALONE.md](STANDALONE.md) for the standalone-specific setup, HTTP API,
and Docker deployment; the rest of this README (metrics, install-as-plugin,
how the scoring works) applies to both.

## The idea in one picture

```
forecasts (many models) ──┐
                          ├──▶ archive ──▶ compare as time passes ──▶ scoreboard
observations (stations) ──┘                                           + bias per model
```

A model only earns *skill* by beating **persistence** ("the wind stays as it
is now") — the honest baseline that separates real forecasting from noise.

![Forecast Skill webapp — recommendation, best-match ranking, and best-model-by-horizon at Mitholmarna](IMG/webapp-overview.png)

## How it works

1. **Fetch** — every 3 h the plugin downloads the latest 8-day hourly wind
   forecast from [Open-Meteo](https://open-meteo.com) (free, no API key).
   Models: ECMWF IFS 0.25°, NOAA GFS, DWD ICON, MET Norway Nordic.

2. **Archive** — forecast runs and 10-minute circular-mean observations are
   written to append-only ndjson files in the plugin data directory
   (`forecasts/YYYY-MM-DD.ndjson`, `observations/YYYY-MM-DD.ndjson`).
   Retention is 400 days by default, so a full year plus margin stays on
   disk and this spring can be held against last spring. Reckon on roughly
   1.3 MB per day for six stations and five models.

3. **Pair & score** — as time passes, each forecast hour is matched to the
   nearest observation (±15 min) and scored on every metric (see below).
   Pairs are grouped into **lead-time buckets**: 1 h / 2 h / 3 h / 6 h /
   12 h / 24 h / 2 d / 3 d / 5 d / 7 d.

4. **Display** — built-in webapp at `/plugins/forecast-skill/`, built to answer
   three questions directly:
   - **Which should I choose?** — a recommendation card per station, with the
     bias correction to apply.
   - **What's been the best match?** — models ranked, each with a plain-language
     line ("≈24° off · reads +8° · catches 9/17 shifts · runs ~40min late ·
     beats 'no change' from 6h"). Catching a shift scores fully regardless of
     exactly how early/late within the ±3h matching window it landed — the
     timing lean is reported separately, not folded into the score.
   - **Forecast tracks** — two scrollable charts (direction, speed) per
     station: solid line = observed (stops at "now"), dotted colored line per
     model continuing into the forecast horizon. Clock-aligned midnight/noon
     markers, hover for exact values.
   - **Pressure** — a banner when the barometer is falling or rising fast
     (WMO limits for a 3 h change: 1.6 hPa falling, 3.6 fast, 6.0 very fast),
     and a pressure chart with each model's forecast next to the reading.
     A fall like that is often the first sign of a front or a blow, before
     the wind has moved. Pressure comes with any selected station that has a
     barometer (marked "tryck" in the station picker, 15 of 185 stations);
     a station without one borrows the nearest barometer within 60 km.
   - **Pressure outlook** — the next fall of 1.6 hPa in 3 h or more, with
     time, size and how many of the four models with pressure agree. Three or
     more agreeing is shown as sure, two as even odds, one alone is left out.
     Checked on four months at Vinga: when all four put a fall at the same
     time a day ahead it happened in 14 of 15 cases, timing right to about an
     hour.
   - **Map** — a tab with a chart of your stations. Each station shows a
     white arrow for the measured wind (up to now) and a coloured arrow per
     model for what it believed, at any hour from two days back to two days
     ahead (slider, or play). Arrows point downwind and grow with speed. A
     table under the map gives direction and speed error per station and
     model, coloured by how far off the direction is. Uses OpenStreetMap and
     OpenSeaMap tiles, so the tiles need internet; the arrows and the table do
     not. Text and arrows scale up on large screens, and the page fits a phone.
   - **Reason to switch mid-race?** — best model by horizon (now / morning /
     day-before); if it flips, that's your signal.
   - **Advanced** (collapsible) — the full per lead-time metric chart.
   - **Station picker** — sorted nearest-to-boat when GPS is available.


## Metrics reference

Three rules apply before any model is compared with another:

- **Light air has no direction.** Hours with less than 5 knots measured count
  for wind speed but not for direction error, bias, skill or match score.
- **Same hours for every model.** Within a lead-time bucket only the hours that
  all models with data there have are scored.
- **Too close to call.** A model only ranks below the leader when the 95 %
  interval of the daily score difference is clear of zero, over at least five
  days. Otherwise they share first place and the app says so.

Every verified forecast hour contributes one (forecast, observation) pair.
Metrics are computed over all pairs inside the selected rolling window (default 7 days).

### Quick reference

| Metric | Unit | Range | Better = | Scale in webapp |
| :--- | :---: | :--- | :--- | :--- |
| **Score** | % | 0–100 | Higher | Absolute 0–100 %, green=high |
| **dirMAE** | ° | ≥ 0 | Lower | Relative (worst = full bar) |
| **dirBias** | ° | −180 to +180 | Closer to 0 | Relative |
| **speedMAE** | m/s | ≥ 0 | Lower | Relative |
| **speedBias** | m/s | −∞ to +∞ | Closer to 0 | Relative to 0 |
| **speedGain** | × | > 0 | Closer to 1 | Relative to 1× |
| **vectorRMSE** | m/s | ≥ 0 | Lower | Relative |
| **Skill** | — | −∞ to 1 | Higher | Relative |
| **Composite** | % | 0–100 | Higher | Absolute 0–100 %, green=high |

---

### Score (default metric) — 0 to 100 %

The primary metric. A weighted combination of direction accuracy and speed accuracy, on a fixed 0–100 % absolute scale.

```
score = 0.7 × dir_score + 0.3 × speed_score

dir_score   = max(0,  1 − |direction_error°| / 90 )
speed_score = max(0,  1 − |speed_error m/s| / 5.0 )
```

The direction scale is anchored so that **100 % = a perfect forecast and 0 % = no better than a random guess** — 90° is the average error of random directions. A 30° error scores 67 %, a 45° error scores 50 %. This deliberately spreads real-world performance (typically 25–40° error) across the usable range, so models can actually be told apart. (Earlier versions divided by 180°, which compressed every model into the 75–90 % band.)

**How to read it:**

| Score | What it means |
| :--- | :--- |
| 80–100 % | Excellent — ≤ ~18° direction error |
| 65–80 %  | Good — reliable tactical input |
| 50–65 %  | Fair — usable with caution; check the bias |
| < 50 %   | Poor — barely better than guessing |

The 70 / 30 weight reflects sailing priorities: being off by 20° on a layline costs more than being off by 1 m/s on speed. The 5 m/s speed scale is intentionally forgiving — a 5 m/s miss is a full Beaufort step error.

---

### Direction MAE (dirMAE) — degrees

Mean absolute circular error of wind direction.

```
dirMAE = mean( circular_distance(forecast_dir, observed_dir) )
```

"Circular distance" handles the 360°/0° wraparound correctly: the error between 355° and 005° is 10°, not 350°. Internally everything is computed in radians and converted to degrees for display.

**What the number means:**

| dirMAE | What it means |
| :--- | :--- |
| < 10° | Very good — well within tactical noise |
| 10–20° | Acceptable for planning; worth noting the bias |
| 20–35° | Marginal — check dirBias and decide whether to correct |
| > 35° | Unreliable at this lead time or station |

---

### Direction Bias (dirBias) — signed degrees

Mean *signed* circular error. Positive = model reads clockwise (right) of reality on average.

```
dirBias = circular_mean( forecast_dir − observed_dir )
```

**This is the most directly usable number for racing.** If ECMWF consistently reads +12° at Vinga, you know its NW forecast really means NNW. Apply this correction to tomorrow's forecast before drawing laylines.

**Examples:**

- `+15°` at a station → the model forecasts SW but reality is SSW; your port tack layline is further than the model suggests
- `−8°` → the model reads left of reality; starboard tack is favored more than it appears
- Near zero with high MAE → errors are random (no consistent bias); the model is generally poor at this station, not just biased

A large dirBias combined with a decent Score means the model is *consistent* but wrong in a predictable direction — a correctable error, much better than random scatter.

---

### Speed MAE (speedMAE) — m/s

Mean absolute error of wind speed (scalar, not vector).

```
speedMAE = mean( |forecast_speed_ms − observed_speed_ms| )
```

Typical values: 0.5–1.5 m/s is good for a coastal station. Values above 2 m/s at a sheltered fjord station are expected due to topographic channelling that models can't resolve. Convert to knots: 1 m/s ≈ 1.94 kt.

---

### Speed bias and speed gain — m/s and ×

speedMAE says how far off the speed was. It does not say in which direction,
and that turns out to be where the largest usable correction hides.

```
speedBias = mean( forecast_speed_ms − observed_speed_ms )
speedGain = mean( observed_speed_ms ) / mean( forecast_speed_ms )
```

A negative bias means the model reads low. The gain is the factor you
multiply the forecast speed by to land on reality, and it is the one the
webapp actually tells you to apply, because the under-reading scales with the
wind: a global model that reads 45 % low in 8 m/s reads roughly 45 % low in
14 m/s too, so a single factor holds across strengths where a fixed m/s
offset would be wrong at both ends.

The effect is a resolution artefact rather than a bad forecast. The coarse
global models smooth the roughness contrast between land and water, so an
exposed station in an archipelago sits in a grid cell that is largely land
and gets a wind that has been slowed down by terrain that is not there. In
these waters ECMWF IFS at 0.25° has run a gain of 1.8 at Skallen and KNMI
Harmonie 2.2 at Mitholmarna, while GFS and MET Norway Nordic have stayed
inside 1.06. A gain above roughly 1.15 is worth applying before choosing
sails.

The gain is reported as `null` rather than guessed when there are fewer than
20 pairs in the bucket, or when the mean wind is under 1 m/s, since a ratio
between two near-zero numbers is noise.

---

### Vector RMSE (vectorRMSE) — m/s

Root mean square error of the full wind vector. Punishes direction *and* speed errors together.

```
U = speed × sin(direction),  V = speed × cos(direction)  (east/north components)

vectorRMSE = sqrt( mean( (U_forecast − U_obs)² + (V_forecast − V_obs)² ) )
```

A direction error alone creates a vector error even if speeds match: at 10 m/s true wind, a 30° direction error is equivalent to about 5 m/s vector error. This metric is standard in meteorological verification and catches models that look OK on speed but consistently miss direction.

vectorRMSE is always ≥ speedMAE. The gap between them reflects direction error contribution.

---

### Skill vs persistence — dimensionless

Compares the model against the simplest possible forecast: *"assume the wind at the finish of the forecast run never changes."*

```
skill = 1 − dirMAE(model) / dirMAE(persistence)

persistence_error(pair) = circular_distance( observed_dir_at_run_time, observed_dir_at_t )
```

| Skill | What it means |
| :--- | :--- |
| 1.0 | Perfect (zero direction error) |
| 0.5 | Cuts direction error in half compared to "wind stays constant" |
| 0.0 | Same as persistence — the model adds no value |
| −0.5 | 50 % *worse* than just assuming nothing changes |
| Very negative | Common and expected at short lead times — see note below |

**Why negative skill at 1–3 h is normal:** at very short lead times the wind simply hasn't had time to change much since the forecast was issued. Persistence ("it was 240° so it'll stay 240°") is nearly perfect. The model's interpolated hourly value fluctuates slightly around that, introducing errors that persistence avoids. This is not a model failure — it is a fundamental property of short-range forecasting. Negative skill at 1–3 h means nothing about race-day usefulness; look at skill at 12–48 h to judge whether a model genuinely adds predictive value.

---

### Composite score — 0 to 100 %

A single headline number per model that focuses on *change events* rather than average accuracy. A model that nails steady-state wind but misses every frontal passage scores low composite despite good dirMAE — and that model is nearly useless before a race.

**How it works:**

Observations are first **smoothed to hourly** (circular mean), so event detection sees tactically real shifts — not the minute-scale sensor noise a weather model can never resolve. The algorithm then finds wind-shift events (zigzag analysis: **≥ 20° direction swing** or **≥ 2.0 m/s speed swing**). For each observed shift it asks: did the model predict it, at the right time, with the right magnitude?

| Event property | Threshold | Scoring scale |
| :--- | :--- | :--- |
| Direction swing threshold | ≥ 20° | — |
| Speed swing threshold | ≥ 2.0 m/s | — |
| Timing (catch) | — | Any hit inside ±3 h = full credit. Being 5 min or 2h55m late scores identically — timing does **not** softly degrade the score. |
| Direction magnitude error | — | 0 = ±15° off, 1 = exact |
| Speed magnitude error | — | 0 = ±1.5 m/s off, 1 = exact |

Each component score = `F1(recall, precision) × mean_hit_quality`, weighted 35 % dir-timing / 20 % dir-magnitude / 20 % speed-timing / 15 % speed-magnitude. **F1 (harmonic mean of recall and precision)** replaced an earlier `recall × precision` *product* that collapsed every model toward 0 %; F1 penalises both missed shifts and false alarms without pinning the score to zero.

**Catching the shift is what's scored, not how early or late** — a hit anywhere inside the ±3 h window gets full timing credit. How early/late it actually landed is reported separately as `dirTimingBiasMin` / `speedTimingBiasMin` (average minutes, signed: positive = the model calls the shift *later* than it really happens — "runs late"; negative = "runs early"), surfaced in the webapp ranking as e.g. *"runs ~38min late"*. This is informational only and never affects the score — the reasoning: a model that reliably catches shifts but is consistently ~40 min behind is still tactically useful once you know to mentally shift its clock; that shouldn't score worse than one that's dead-on but flakier about catching shifts at all.

Only ≤ 48 h lead-time forecast hours are used (event prediction beyond 48 h is speculative).

**In the webapp** the blended percentage is deliberately not shown as the headline — instead each model reports the plain, interpretable **"catches N of M shifts"** plus its timing lean. The raw counts (and the lean) are what a tactician actually wants.

**What to watch:** the composite needs a few days of actual wind-shift events to mean anything. In steady high pressure it will show few shifts to judge — correct, since there is nothing to score against.

---

## Observation quality gate

Everything here is scored against the observations, so a station that reports
nonsense quietly poisons every number that depends on it. The failure that
prompted this gate was not a loud one. A station kept delivering samples on
time, with a wind speed that varied normally from calm to 23 m/s, while its
direction sat at exactly north for two weeks. Nothing errored. All five
models were duly scored against a value that never moved, which handed each
of them 102 to 115 degrees of direction error, and since 90 degrees is the
mean error of a random guess, the station was rating every model as worse
than chance.

So each location's observations now have to earn the right to judge a
forecast. Inside the verification window the gate checks that there are at
least 48 observations, roughly eight hours of ten-minute means, that the
circular standard deviation of the direction is at least 2 degrees, and that
the speed is not frozen on a single repeated value. Working stations in these
waters spread over 55 to 86 degrees across a week, and a dead feed sits at
zero, so the threshold catches the dead feed without ever questioning a real
one.

Each location in `/api/scoreboard` carries the verdict.

```json
"quality": { "ok": false, "reasons": ["direction-stuck"], "nObs": 823, "dirSpread_deg": 0.3 }
```

When `ok` is false the webapp replaces the recommendation with what is wrong
and why, and puts the same notice above the ranking, rather than presenting a
pick nobody should act on. The per-model numbers are still shown underneath,
because hiding them would make the station look merely empty instead of
broken.

## Knowing it is still collecting

The quality gate above guards the observations. This one guards the service
itself, and it exists because the way this stops collecting is quiet rather
than loud.

The ViVa station index is fetched once at startup and then daily. Nothing
resolves a station without it, and nothing is fetched or polled without a
station, so a machine that starts the service before its network is ready
used to lose a full day: one line in the log about a failed fetch, then
`0 runs archived total, 0 errors` every cycle after it, which reads like a
quiet night rather than a dead service.

The index fetch now retries on its own, backing off from 15 seconds through
10 minutes and holding there until it succeeds, in the plugin as well as
standalone. A fetch cycle with no locations says why instead of reporting a
clean empty cycle. And `GET /api/status` ends with a verdict naming what is
wrong, cause before effect, so the first problem listed is the one to act on.

```json
"health": { "ok": false, "problems": [
  { "id": "station-index-unavailable", "detail": "the ViVa station index has never loaded, so no station could be resolved (fetch failed)" },
  { "id": "no-locations", "detail": "no locations are active, so there is nothing to fetch or verify" }
] }
```

## Installation

### As a Signal K plugin

```bash
cd ~/.signalk
npm install https://github.com/theseal666/signalk-forecast-skill.git
sudo systemctl restart signalk
```

Enable and configure the plugin in the SignalK admin UI under
**Server → Plugin Config → Forecast Skill**.

### Standalone (no Signal K)

```bash
cp config.example.json config.json
npm start
```

Open `http://localhost:8080` — configure stations and models from the ⚙
settings panel (no restart needed; a ↻ button next to it forces an
immediate fetch instead of waiting for the schedule). Full details,
Docker setup, and how observations get in without a Signal K delta bus:
[STANDALONE.md](STANDALONE.md).

## Configuration

Same settings either way — via the Signal K admin UI schema when run as a
plugin, or the ⚙ settings panel / `config.json` when run standalone:

| Setting | Default | Description |
| :--- | :--- | :--- |
| ViVa station numbers | — | Enter station numbers from viva.sjofartsverket.se/station/\<id\>, or pick them by name in the standalone settings panel, which lists every station with both name and number so you can check you have the right one. Fetches name and coordinates automatically. |
| Auto-discover ViVa | on | Plugin mode only — picks up every station the signalk-viva plugin publishes. Additive — does not replace station numbers. |
| Manual locations | — | Advanced: explicit label, lat/lon, and (plugin mode) SignalK paths. For boat instruments or non-ViVa sources; standalone, feed these via `POST /api/observations` instead. |
| Models | 4 Open-Meteo models | ECMWF IFS 0.25°, GFS, ICON, MET Norway Nordic (KNMI Harmonie AROME also available) |
| Fetch interval | 3 h | How often to re-download forecasts |
| Retention | 400 days | How long to keep archived files (~1.3 MB/day for six stations) |
| Verification window | 7 days | Rolling window for the scoreboard |

![Plugin config — station number input and auto-discover toggle](IMG/config-station-numbers.png)

![Plugin config — model list and fetch/retention settings](IMG/config-models-settings.png)

## HTTP endpoints

Plugin mode serves these under `/plugins/forecast-skill/`; standalone mode
serves them under `/api/` (see [STANDALONE.md](STANDALONE.md) for the full
list, including `POST /api/observations`, `GET/PUT /api/config`, and
`POST /api/fetch-now`).

| Endpoint | Description |
| :--- | :--- |
| `/scoreboard` | Full verification grid: models × locations × buckets + composites. Cached 5 min. |
| `/stations` | Full ViVa station index (slug, name, lat, lon). |
| `/status` | Plugin counters and pending observation buckets. |

## Tips for reading the results

**Sample count is the first thing to check.** The Advanced panel shows `n=` next
to every bar. As of v0.6 this is a **deduplicated** count — one verification per
valid time (the provider re-serves the same run across many fetches; those are
collapsed), so `n` is an honest independent-ish sample, not an inflated one.
`n < 10` is still not enough to trust a metric; give it 2–3 days per bucket.

**Score vs skill measure different things.** Score is absolute accuracy
(75 % = roughly 27° off and 1.5 m/s off). Skill compares against the
persistence baseline. A model can score 80 % but still have negative skill
at 1–3 h lead time — that is normal and expected (see the Skill section
above). Use skill to judge whether a model adds value over "nothing changes";
use Score and dirBias for concrete correction values.

**dirBias is the most directly actionable number for racing.** If a model
consistently reads +12° right of reality at your racecourse, subtract 12°
from its forecast before the start.

**Fjord stations** (Stenungsund, Uddevalla, etc.) show large errors and biases
at short lead times. This is not a model failure — it is topographic
channelling that no 10 km grid model can resolve. Use open-sea stations
(Vinga, Svenska Högarna, Landsort) as your primary reference and fjord
stations only as local wind pressure indicators.

**Multiple stations near the racecourse** tell different stories. Compare
the bias sign across stations: if all models read +10–15° right at Svenska
Högarna and near-zero at Vinga, that is a local Kattegat coastal jet effect
— plan your strategy around it, not around the model's raw number.

## What's next

- **M4** — SMHI and met.no Locationforecast adapters, SignalK path publishing, npm release
- **M7** — tab layout: Score / Detail / Tracks with URL-hash state
- **M11, rest** — feed the outlook into the composite's reserved baro slot, and
  test on more systems whether a confident fall predicts the wind; see the
  design note in [PLAN.md](PLAN.md)
