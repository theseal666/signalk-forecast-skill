// Map tab: what was observed at each station, and what each model believed,
// at any hour from two days back to two days ahead. Arrows point the way the
// wind blows and grow with its speed.

(function () {
  const PAST_H = 48;
  const FUTURE_H = 48;
  const HOUR = 3600000;
  // Everything drawn in pixels scales with the screen: small on a phone,
  // large on a 27-inch monitor. The label text follows through --ms.
  function mapScale() {
    const w = window.innerWidth;
    return w < 760 ? 0.9 : w < 1500 ? 1 : w < 1900 ? 1.2 : w < 2400 ? 1.35 : 1.5;
  }
  let SC = mapScale();
  const sizePx = () => Math.round(120 * SC);

  let map = null;
  let data = null;
  let slider = null;
  let markers = new Map();
  let followNow = true;
  let playTimer = null;
  const el = (id) => document.getElementById(id);

  // ---------- tabs ----------
  function showTab(name) {
    const onMap = name === "map";
    el("dashboard").classList.toggle("on-map", onMap);
    el("score-view").hidden = onMap;
    el("map-view").hidden = !onMap;
    document.querySelectorAll("#tabs button").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
    if (history.replaceState) history.replaceState(null, "", onMap ? "#map" : "#score");
    if (onMap) {
      ensureMap();
      load();
    } else {
      stopPlay();
    }
  }
  document.querySelectorAll("#tabs button").forEach((b) => b.addEventListener("click", () => showTab(b.dataset.tab)));

  // ---------- map ----------
  function ensureMap() {
    if (map) {
      setTimeout(() => map.invalidateSize(), 0);
      return;
    }
    map = L.map("map", { zoomControl: true }).setView([57.85, 11.55], 9);
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 18,
      attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    }).addTo(map);
    L.tileLayer("https://tiles.openseamap.org/seamark/{z}/{x}/{y}.png", {
      maxZoom: 18,
      attribution: '© <a href="https://www.openseamap.org">OpenSeaMap</a>',
    }).addTo(map);
  }

  async function load() {
    try {
      const res = await fetch(`/api/map?pastHours=${PAST_H}&futureHours=${FUTURE_H}`);
      if (!res.ok) throw new Error("HTTP " + res.status);
      data = await res.json();
    } catch (e) {
      el("map-time-label").textContent = "could not load: " + e.message;
      return;
    }
    setupControls();
    fitOnce();
    render();
  }

  // Fit everything in view. Done again whenever the page changes size until
  // the user pans or zooms for themselves: a phone settles its layout (address
  // bar, rotation) after the first draw, and a fit made before that is wrong.
  let fitted = false;
  let userMoved = false;
  function fitAll() {
    if (!data || !data.stations.length) return;
    map.invalidateSize();
    const pts = [...data.stations, ...data.barometers].map((s) => [s.lat, s.lon]);
    // labels hang to the right of and below each marker, so leave room there
    const k = mapScale();
    map.fitBounds(pts, { paddingTopLeft: [60 * k, 60 * k], paddingBottomRight: [(window.innerWidth < 760 ? 175 : 150) * k, 140 * k], maxZoom: 12, animate: false });
  }

  function fitOnce() {
    if (fitted) return;
    fitted = true;
    fitAll();
    const box = el("map");
    const stop = () => (userMoved = true);
    box.addEventListener("pointerdown", stop);
    box.addEventListener("wheel", stop, { passive: true });
    if (window.ResizeObserver) {
      new ResizeObserver(() => {
        if (!userMoved && !el("map-view").hidden) fitAll();
      }).observe(box);
    }
  }

  el("map-fit").addEventListener("click", () => {
    userMoved = false;
    fitAll();
  });

  // ---------- controls ----------
  function hourAligned(t) {
    return Math.round(t / HOUR) * HOUR;
  }

  function setupControls() {
    const sel = el("map-model");
    const keep = sel.value || "all";
    const models = [...new Set(data.stations.flatMap((s) => Object.keys(s.models)))];
    sel.innerHTML = "";
    sel.add(new Option("All models", "all"));
    for (const m of models) sel.add(new Option(data.modelLabels[m] || m, m));
    sel.value = [...sel.options].some((o) => o.value === keep) ? keep : "all";

    slider = el("map-time");
    const start = hourAligned(data.windowStart);
    const end = hourAligned(data.windowEnd);
    const wasMs = slider.dataset.t ? Number(slider.dataset.t) : null;
    slider.min = 0;
    slider.max = Math.round((end - start) / HOUR);
    slider.dataset.start = start;
    const target = followNow || wasMs == null ? hourAligned(data.generatedAt) : wasMs;
    slider.value = Math.max(0, Math.min(Number(slider.max), Math.round((target - start) / HOUR)));
    slider.dataset.t = start + Number(slider.value) * HOUR;
    renderLegend(models);
  }

  function currentT() {
    return Number(slider.dataset.start) + Number(slider.value) * HOUR;
  }

  el("map-time").addEventListener("input", () => {
    slider.dataset.t = currentT();
    followNow = Math.abs(currentT() - hourAligned(data.generatedAt)) < HOUR;
    render();
  });
  el("map-model").addEventListener("change", () => {
    renderLegend([...el("map-model").options].map((o) => o.value).filter((v) => v !== "all"));
    render();
  });
  el("map-now").addEventListener("click", () => {
    followNow = true;
    slider.value = Math.round((hourAligned(data.generatedAt) - Number(slider.dataset.start)) / HOUR);
    slider.dataset.t = currentT();
    render();
  });
  el("map-play").addEventListener("click", () => (playTimer ? stopPlay() : startPlay()));

  function startPlay() {
    el("map-play").textContent = "❚❚";
    playTimer = setInterval(() => {
      let v = Number(slider.value) + 1;
      if (v > Number(slider.max)) v = 0;
      slider.value = v;
      slider.dataset.t = currentT();
      followNow = false;
      render();
    }, 450);
  }
  function stopPlay() {
    if (playTimer) clearInterval(playTimer);
    playTimer = null;
    el("map-play").textContent = "▶";
  }

  function renderLegend(models) {
    const sel = el("map-model").value;
    const list = sel === "all" ? models : [sel];
    const items = [`<span><span class="swatch" style="border-color:#fff"></span>Observed (until now)</span>`];
    for (const m of list) {
      items.push(`<span><span class="swatch" style="border-color:${colorForModel(m)}"></span>${data.modelLabels[m] || m}</span>`);
    }
    items.push(`<span>Arrows point downwind and grow with speed.</span>`);
    el("map-legend").innerHTML = items.join("");
  }

  // ---------- drawing ----------
  function nearest(series, t, tolMs) {
    let best = null;
    for (const p of series) if (best === null || Math.abs(p[0] - t) < Math.abs(best[0] - t)) best = p;
    return best && Math.abs(best[0] - t) <= tolMs ? best : null;
  }

  function arrow(dir, speed, color, width, outline) {
    const C = sizePx() / 2;
    const len = Math.min(50, 12 + (speed || 0) * 2.6) * SC;
    const head = (5 + width * 1.2) * SC;
    const g = (stroke, w, op) =>
      `<g transform="rotate(${(dir + 180) % 360} ${C} ${C})" stroke="${stroke}" fill="${stroke}" stroke-width="${w * SC}" stroke-linecap="round" opacity="${op}">` +
      `<line x1="${C}" y1="${C}" x2="${C}" y2="${C - len}"/>` +
      `<polygon points="${C},${C - len - head} ${C - head * 0.55},${C - len + 1} ${C + head * 0.55},${C - len + 1}" stroke-width="1"/></g>`;
    return (outline ? g("#000", width + 3, 0.55) : "") + g(color, width, 1);
  }

  const angDiff = (a, b) => ((a - b + 540) % 360) - 180; // a minus b, -180..180
  const sign = (x) => (x > 0 ? "+" : x < 0 ? "−" : "±");
  const errClass = (d) => (Math.abs(d) < 15 ? "good" : Math.abs(d) < 30 ? "ok" : "bad");

  // Shared by the map label and the table: what the station and each chosen
  // model say at time t.
  function readAt(s, t, which) {
    const obs = t <= data.generatedAt + 30 * 60000 ? nearest(s.observed, t, 30 * 60000) : null;
    const names = which === "all" ? Object.keys(s.models) : Object.keys(s.models).filter((m) => m === which);
    const fcst = names.map((m) => ({ m, p: nearest(s.models[m], t, 31 * 60000) })).filter((x) => x.p);
    return { obs, fcst };
  }

  // A reading is shown on the station that owns the barometer. A station that
  // borrows one from further away does not repeat it; the note says where it
  // comes from.
  const ownPressure = (s) => (s.pressure && s.pressure.distKm < 1 ? s.pressure : null);

  // "Stenungsund (Petroport)" is a long label on a small map. The table has the full name.
  const shortName = (n) => n.replace(/\s*\(.*\)\s*$/, "");

  const pressureText = (pr) => {
    if (!pr || pr.hpa == null) return "";
    const ch = pr.change3h;
    return `${Math.round(pr.hpa)} hPa${ch == null ? "" : " " + (ch > 0 ? "↑" : ch < 0 ? "↓" : "") + Math.abs(ch).toFixed(1) + "/3 h"}`;
  };

  // The map itself stays light: arrows, a name and the measured wind. The
  // comparison between models lives in the table underneath.
  function stationHtml(s, t, which) {
    const { obs, fcst } = readAt(s, t, which);
    const SIZE = sizePx();
    const C = SIZE / 2;
    let svg = `<svg width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">`;
    for (const f of fcst) svg += arrow(f.p[1], f.p[2], colorForModel(f.m), fcst.length === 1 ? 3.2 : 2, false);
    if (obs) svg += arrow(obs[1], obs[2], "#ffffff", 3.6, true);
    svg += `<circle cx="${C}" cy="${C}" r="${4 * SC}" fill="#222" stroke="#fff" stroke-width="${1.5 * SC}"/></svg>`;
    const own = ownPressure(s);
    const fast = own && /fast/.test(own.level || "");
    const line = obs
      ? `<div class="obs">${obs[2] == null ? "" : obs[2].toFixed(1) + " m/s "}${String(obs[1]).padStart(3, "0")}°</div>`
      : `<div class="none">${t > data.generatedAt ? "forecast" : "no reading"}</div>`;
    const press = own && own.hpa != null ? `<div class="press${fast ? " fast" : ""}">${pressureText(own)}</div>` : "";
    return `${svg}<div class="map-card"><div class="nm">${shortName(s.name)}</div>${line}${press}</div>`;
  }

  // Station by model. Where there is an observation each cell is the error
  // (forecast minus observed), coloured by how far off the direction is.
  function renderTable(t, which) {
    const models = [...new Set(data.stations.flatMap((s) => Object.keys(s.models)))].filter((m) => which === "all" || m === which);
    let head = `<tr><th>Station</th><th>Observed</th>${models.map((m) => `<th><span class="dot" style="background:${colorForModel(m)}"></span>${(data.modelLabels[m] || m).split(" ")[0]}</th>`).join("")}</tr>`;
    const sums = new Map(models.map((m) => [m, { d: 0, n: 0 }]));
    let body = "";
    for (const s of data.stations) {
      const { obs, fcst } = readAt(s, t, which);
      let row = `<tr data-label="${s.label}"><td class="st">${s.name}${ownPressure(s) && ownPressure(s).hpa != null ? `<div class="press${/fast/.test(ownPressure(s).level || "") ? " fast" : ""}">${pressureText(ownPressure(s))}</div>` : ""}</td>`;
      row += obs ? `<td class="obs">${String(obs[1]).padStart(3, "0")}° ${obs[2] == null ? "" : obs[2].toFixed(1)}</td>` : `<td class="none">—</td>`;
      for (const m of models) {
        const f = fcst.find((x) => x.m === m);
        if (!f) {
          row += `<td class="none">—</td>`;
        } else if (obs) {
          const de = angDiff(f.p[1], obs[1]);
          const se = f.p[2] != null && obs[2] != null ? f.p[2] - obs[2] : null;
          const acc = sums.get(m);
          acc.d += Math.abs(de);
          acc.n++;
          row += `<td><span class="${errClass(de)}">${sign(de)}${Math.abs(Math.round(de))}°</span>${se == null ? "" : ` <span class="press">${sign(se)}${Math.abs(se).toFixed(1)}</span>`}</td>`;
        } else {
          row += `<td>${String(f.p[1]).padStart(3, "0")}° ${f.p[2] == null ? "" : f.p[2].toFixed(1)}</td>`;
        }
      }
      body += row + "</tr>";
    }
    let foot = "";
    if ([...sums.values()].some((a) => a.n)) {
      foot = `<tr class="sum"><td class="st">Mean direction error</td><td></td>${models.map((m) => { const a = sums.get(m); return a.n ? `<td><span class="${errClass(a.d / a.n)}">${Math.round(a.d / a.n)}°</span></td>` : `<td class="none">—</td>`; }).join("")}</tr>`;
    }
    const note = [...sums.values()].some((a) => a.n)
      ? "Direction and speed error, forecast minus observed (m/s). Green under 15°, amber under 30°."
      : "Forecast only for this hour: direction and speed (m/s).";
    const baros = [];
    for (const s of data.stations) if (ownPressure(s)) baros.push(`${s.name} ${pressureText(ownPressure(s))}`);
    for (const b of data.barometers) baros.push(`${b.name} ${pressureText(b)}`);
    const baroNote = baros.length ? ` Barometer${baros.length > 1 ? "s" : ""} now: ${baros.join(", ")}.` : "";
    el("map-table").innerHTML = `<table><thead>${head}</thead><tbody>${body}${foot}</tbody></table><div class="map-note">${note}${baroNote}</div>`;
  }

  function baroHtml(b) {
    const ch = b.change3h;
    const fast = /fast/.test(b.level || "");
    return `<div class="map-card"><div class="nm">${shortName(b.name)}</div><div class="press${fast ? " fast" : ""}">${b.hpa == null ? "no reading" : Math.round(b.hpa) + " hPa"}${ch == null ? "" : " " + (ch > 0 ? "↑" : ch < 0 ? "↓" : "") + Math.abs(ch).toFixed(1) + "/3 h"}</div></div>`;
  }

  function put(key, lat, lon, cls, html, size) {
    let m = markers.get(key);
    const icon = L.divIcon({ className: cls, html, iconSize: size, iconAnchor: [size[0] / 2, size[1] / 2] });
    if (!m) {
      m = L.marker([lat, lon], { icon, interactive: false, keyboard: false }).addTo(map);
      markers.set(key, m);
    } else {
      m.setIcon(icon);
    }
  }

  function render() {
    if (!data || !map) return;
    SC = mapScale();
    el("map-view").style.setProperty("--ms", SC);
    const t = currentT();
    const which = el("map-model").value;
    const nowT = hourAligned(data.generatedAt);
    const off = Math.round((t - nowT) / HOUR);
    const when = `${formatSwedishDate(t)} ${formatSwedishTime(t).slice(0, 5)}`;
    el("map-time-label").textContent = off === 0 ? `${when} · now` : `${when} · ${off > 0 ? "+" : "−"}${Math.abs(off)} h`;
    for (const s of data.stations) put("s:" + s.label, s.lat, s.lon, "map-station", stationHtml(s, t, which), [sizePx(), sizePx()]);
    for (const b of data.barometers) put("b:" + b.label, b.lat, b.lon, "map-station map-baro", baroHtml(b), [10, 10]);    for (const b of data.barometers) put("b:" + b.label, b.lat, b.lon, "map-station map-baro", baroHtml(b), [10, 10]);
    renderTable(t, which);
  }

  el("map-table").addEventListener("click", (e) => {
    const tr = e.target.closest("tr[data-label]");
    const st = tr && data.stations.find((x) => x.label === tr.dataset.label);
    if (st) map.flyTo([st.lat, st.lon], Math.max(map.getZoom(), 11), { duration: 0.6 });
  });

  let resizeTimer = null;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (map && !el("map-view").hidden) {
        map.invalidateSize();
        render();
      }
    }, 200);
  });

  setInterval(() => {
    if (!el("map-view").hidden && !playTimer) load();
  }, 5 * 60 * 1000);

  if (location.hash === "#map") showTab("map");
})();
