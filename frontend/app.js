/* Kuhraguard Frontend — Tabler + MapLibre GL JS + Live Telemetry & Fog Model */

const QUERY_API = new URLSearchParams(window.location.search).get("api");
const IS_STATIC_HOST =
  window.location.hostname.endsWith("github.io") ||
  window.location.hostname.endsWith("netlify.app");
const API_BASE = QUERY_API
  ? QUERY_API.replace(/\/+$/, "")
  : window.location.protocol === "file:" ||
      (window.location.port && window.location.port !== "8000" && !IS_STATIC_HOST)
    ? "http://127.0.0.1:8000"
    : "";

const OPEN_METEO_URL = "https://api.open-meteo.com/v1/forecast";

const STATUS_COLORS = {
  clear: "#15803D",
  caution: "#B45309",
  severe: "#B91C1C",
};

const state = {
  region: "",
  needsBlankets: false,
  availableOnly: false,
  modelMode: "live_model", // "live_model" | "live_sensor"
  useStaticSeed: false,
  seedCache: null,
  liveTick: 0,
  liveTimer: null,
  hasInitialFit: false,
  corridors: [],
  shelters: [],
  map: null,
  mapReady: false,
  markers: [],
  activePopup: null,
};

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function classifyVisibility(visM) {
  if (visM < 100) {
    return {
      status: "severe",
      status_label: "Severe Disruption",
      delay_buffer_min: Math.max(35, Math.min(60, Math.round(55 - visM * 0.15))),
    };
  }
  if (visM < 250) {
    return {
      status: "caution",
      status_label: "Fog Delay",
      delay_buffer_min: Math.max(15, Math.min(34, Math.round(36 - visM * 0.08))),
    };
  }
  if (visM < 1000) {
    return {
      status: "caution",
      status_label: "Light Mist",
      delay_buffer_min: Math.max(5, Math.min(14, Math.round(15 - visM * 0.01))),
    };
  }
  return {
    status: "clear",
    status_label: "Clear / Open",
    delay_buffer_min: 0,
  };
}

function formatClock(isoOrNow) {
  const d = isoOrNow ? new Date(isoOrNow) : new Date();
  if (Number.isNaN(d.getTime())) {
    return new Date().toLocaleTimeString([], { hour12: false });
  }
  return d.toLocaleTimeString([], { hour12: false });
}

function updateLiveStamp(sourceLabel, isoTime) {
  const el = document.getElementById("live-updated-at");
  if (!el) return;
  const clock = formatClock(isoTime);
  const tag = sourceLabel === "open-meteo-live" ? "Sensor" : "Model";
  el.textContent = `${tag} · ${clock}`;
}

function haversineKm(lat1, lon1, lat2, lon2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(a));
}

async function loadStaticSeed() {
  if (state.seedCache) return state.seedCache;
  const res = await fetch("./data/ncr_winter_seed.json");
  if (!res.ok) throw new Error(`Unable to load static seed (${res.status})`);
  const data = await res.json();
  (data.corridors || []).forEach((c) => {
    c._base_vis = c.visibility_m;
  });
  state.seedCache = data;
  return state.seedCache;
}

async function syncStaticOpenMeteo() {
  const seed = await loadStaticSeed();
  const corridors = seed.corridors || [];
  if (corridors.length === 0) return "seed-fallback";

  const lats = corridors.map((c) => c.lat).join(",");
  const lons = corridors.map((c) => c.lon).join(",");
  const url = `${OPEN_METEO_URL}?latitude=${lats}&longitude=${lons}&current=visibility&timezone=Asia%2FKolkata`;

  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Open-Meteo ${res.status}`);
    const payload = await res.json();
    const records = Array.isArray(payload) ? payload : [payload];

    corridors.forEach((c, idx) => {
      const visVal = records[idx]?.current?.visibility;
      if (visVal === undefined || visVal === null) return;
      const visM = Math.max(10, Math.round(Number(visVal)));
      const cls = classifyVisibility(visM);
      c.visibility_m = visM;
      c.status = cls.status;
      c.status_label = cls.status_label;
      c.delay_buffer_min = cls.delay_buffer_min;
      c.telemetry_source = "open-meteo-live";
    });
    return "open-meteo-live";
  } catch (err) {
    console.warn("Open-Meteo fetch failed, retaining cached telemetry:", err);
    return "seed-fallback";
  }
}

async function stepStaticLiveModel() {
  const seed = await loadStaticSeed();
  state.liveTick += 1;
  const tick = state.liveTick;

  (seed.corridors || []).forEach((c, idx) => {
    const phase = tick * 0.55 + idx * 0.9;
    const baseVis = c._base_vis || c.visibility_m;
    const wave = Math.sin(phase) * 0.35 + Math.cos(phase * 0.5) * 0.15;
    const visM = Math.max(35, Math.min(1400, Math.round(baseVis * (1 + wave))));
    const cls = classifyVisibility(visM);
    c.visibility_m = visM;
    c.status = cls.status;
    c.status_label = cls.status_label;
    c.delay_buffer_min = cls.delay_buffer_min;
    c.telemetry_source = "live-fog-model";
  });

  (seed.shelters || []).forEach((s, idx) => {
    if ((tick + idx) % 2 === 0) {
      const delta = (tick + idx) % 4 === 0 ? 1 : -1;
      s.available_beds = Math.max(0, Math.min(s.total_beds, s.available_beds + delta));
    }
    if (s.blankets_in_stock > 0 && (tick + idx) % 3 === 0) {
      s.blankets_in_stock = Math.max(0, s.blankets_in_stock - 1);
      if (s.blankets_in_stock < 40 && s.blankets_needed === 0) {
        s.blankets_needed = 10;
        s.needs_blankets = true;
      }
    }
  });

  return "live-fog-model";
}

async function detectBackend() {
  if (IS_STATIC_HOST && !QUERY_API) {
    state.useStaticSeed = true;
    return;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1800);
  try {
    const res = await fetch(`${API_BASE}/health`, { signal: controller.signal });
    const contentType = res.headers.get("content-type") || "";
    if (!res.ok || !contentType.includes("application/json")) {
      state.useStaticSeed = true;
      return;
    }
    const body = await res.json();
    state.useStaticSeed = body?.status !== "ok";
  } catch {
    state.useStaticSeed = true;
  } finally {
    clearTimeout(timer);
  }
}

async function staticRouteCheck(corridorId) {
  const seed = await loadStaticSeed();
  const corridor = (seed.corridors || []).find((c) => c.id === corridorId);
  if (!corridor) throw new Error("Corridor not found");

  const shelters = (seed.shelters || []).filter((s) => s.available_beds > 0);
  const regional = shelters.filter(
    (s) => s.region.toLowerCase() === corridor.region.toLowerCase()
  );
  const pool = regional.length > 0 ? regional : shelters;
  const nearby = [...pool]
    .sort(
      (a, b) =>
        haversineKm(corridor.lat, corridor.lon, a.lat, a.lon) -
        haversineKm(corridor.lat, corridor.lon, b.lat, b.lon)
    )
    .slice(0, 3);

  const vis = corridor.visibility_m;
  const operationalAction =
    vis < 100
      ? "HOLD / BUFFER: Visibility below 100 m; activate station shelter routing."
      : vis < 250
        ? "CAUTION: Restricted signal visibility; maintain stated delay buffer."
        : vis < 1000
          ? "ADVISORY: Light mist conditions; maintain minor sectional headway buffer."
          : "NORMAL: Corridor visibility clear; standard headway applies.";

  const level =
    vis < 100
      ? "Severe fog hold advisory"
      : vis < 250
        ? "Fog delay caution"
        : vis < 1000
          ? "Light mist advisory"
          : "Corridor operating clear";

  const shelterNote =
    nearby.length > 0
      ? `Nearest open shelter: ${nearby[0].name} (${nearby[0].available_beds} beds open, ${nearby[0].blankets_in_stock} blankets in stock).`
      : "No open shelter beds available in immediate region; escalate to DUSIB control room.";

  return {
    found: true,
    mode: state.modelMode === "live_sensor" ? "open_meteo_live" : "live_model",
    corridor,
    operational_action: operationalAction,
    recommended_buffer_min: corridor.delay_buffer_min,
    nearby_shelters: nearby,
    advisory_summary: `${level} for ${corridor.name} (${corridor.train_leg}): visibility ${vis} m, recommended schedule buffer +${corridor.delay_buffer_min} min. ${corridor.advisory} ${shelterNote}`,
  };
}

async function staticSosDispatch(payload) {
  const seed = await loadStaticSeed();
  const region = payload.region || "Delhi-NCR";
  const passengers = Number(payload.passengers || 1);
  const corridors = seed.corridors || [];
  const regionalCorridors = corridors.filter(
    (c) => c.region.toLowerCase() === region.toLowerCase()
  );
  const corrPool = regionalCorridors.length > 0 ? regionalCorridors : corridors;
  const nearestCorridor = [...corrPool].sort((a, b) => a.visibility_m - b.visibility_m)[0];

  const openShelters = (seed.shelters || []).filter((s) => s.available_beds > 0);
  const regionalOpen = openShelters.filter(
    (s) => s.region.toLowerCase() === region.toLowerCase()
  );
  const shelterPool = regionalOpen.length > 0 ? regionalOpen : openShelters;
  const assigned =
    shelterPool.length > 0
      ? [...shelterPool].sort(
          (a, b) =>
            haversineKm(nearestCorridor.lat, nearestCorridor.lon, a.lat, a.lon) -
            haversineKm(nearestCorridor.lat, nearestCorridor.lon, b.lat, b.lon)
        )[0]
      : null;

  if (assigned) {
    const taken = Math.min(passengers, assigned.available_beds);
    assigned.available_beds = Math.max(0, assigned.available_beds - taken);
  }

  const now = new Date();
  const stamp = [now.getHours(), now.getMinutes(), now.getSeconds()]
    .map((n) => String(n).padStart(2, "0"))
    .join("");

  let summary = assigned
    ? `Assigned ${passengers} stranded commuter(s) near ${nearestCorridor.name} to ${assigned.name} (${assigned.available_beds} beds remaining, contact ${assigned.contact}).`
    : `No open shelter beds found; alert DUSIB central winter control for ${region}.`;
  if (assigned && assigned.needs_blankets) {
    summary += ` Flagged blanket replenishment: ${assigned.blankets_needed} blankets needed.`;
  }

  return {
    sos_id: `SOS-${stamp}`,
    status: "dispatched",
    mode: "live_model",
    region,
    passengers,
    nearest_corridor: nearestCorridor,
    assigned_shelter: assigned,
    dispatch_summary: summary,
    dispatch_steps: [
      `Logged priority cold-wave SOS for ${passengers} commuter(s) in ${region}.`,
      `Verified corridor visibility on ${nearestCorridor.name} (${nearestCorridor.visibility_m} m).`,
      assigned
        ? `Reserved transit relief slot at ${assigned.name} (${assigned.address}); ${assigned.available_beds} beds remaining.`
        : "Escalated capacity request to NCR Night Shelter Control Desk.",
    ],
  };
}

function statusBadgeHtml(status, label) {
  const cls =
    status === "severe"
      ? "kg-badge-severe"
      : status === "caution"
        ? "kg-badge-caution"
        : "kg-badge-clear";
  return `<span class="kg-badge ${cls}">${escapeHtml(label)}</span>`;
}

function initMap() {
  const osmStyle = {
    version: 8,
    sources: {
      osm: {
        type: "raster",
        tiles: ["https://tile.openstreetmap.org/{z}/{x}/{y}.png"],
        tileSize: 256,
        attribution: "&copy; OpenStreetMap contributors",
      },
    },
    layers: [
      {
        id: "osm-tiles",
        type: "raster",
        source: "osm",
        minzoom: 0,
        maxzoom: 19,
      },
    ],
  };

  state.map = new maplibregl.Map({
    container: "kg-map",
    style: osmStyle,
    center: [77.28, 28.68],
    zoom: 9.2,
  });

  state.map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");

  state.map.on("load", () => {
    state.map.addSource("corridor-routes", {
      type: "geojson",
      data: { type: "FeatureCollection", features: [] },
    });

    state.map.addLayer({
      id: "corridor-lines",
      type: "line",
      source: "corridor-routes",
      layout: { "line-join": "round", "line-cap": "round" },
      paint: {
        "line-color": ["get", "color"],
        "line-width": 3.5,
        "line-opacity": 0.85,
      },
    });

    state.mapReady = true;
    syncMapFeatures(true);
  });
}

function clearMapMarkers() {
  state.markers.forEach((m) => m.remove());
  state.markers = [];
}

function openMapPopup(lngLat, html) {
  if (!state.map) return;
  if (state.activePopup) {
    state.activePopup.remove();
  }
  state.activePopup = new maplibregl.Popup({ offset: 12, closeButton: true })
    .setLngLat(lngLat)
    .setHTML(html)
    .addTo(state.map);
}

function syncMapFeatures(shouldFitBounds = false) {
  if (!state.map) return;

  clearMapMarkers();

  if (state.mapReady && state.map.getSource("corridor-routes")) {
    const lineFeatures = state.corridors
      .filter((c) => Array.isArray(c.waypoints) && c.waypoints.length >= 2)
      .map((c) => ({
        type: "Feature",
        properties: {
          id: c.id,
          color: STATUS_COLORS[c.status] || "#0B5FFF",
        },
        geometry: {
          type: "LineString",
          coordinates: c.waypoints,
        },
      }));

    state.map.getSource("corridor-routes").setData({
      type: "FeatureCollection",
      features: lineFeatures,
    });
  }

  state.corridors.forEach((c) => {
    const el = document.createElement("div");
    el.className = "kg-marker-corridor";
    el.style.backgroundColor = STATUS_COLORS[c.status] || "#0B5FFF";
    el.title = `${c.name} (${c.visibility_m} m)`;

    const popupHtml = `
      <div class="kg-popup-title">${escapeHtml(c.name)}</div>
      <div class="kg-popup-meta">
        <div><strong>Leg:</strong> ${escapeHtml(c.train_leg)}</div>
        <div><strong>Visibility:</strong> <span class="tabular-nums">${c.visibility_m} m</span> &middot; <strong>Buffer:</strong> +${c.delay_buffer_min} min</div>
        <div class="mt-1">${statusBadgeHtml(c.status, c.status_label)}</div>
      </div>
    `;

    el.addEventListener("click", (ev) => {
      ev.stopPropagation();
      openMapPopup([c.lon, c.lat], popupHtml);
    });

    const marker = new maplibregl.Marker({ element: el })
      .setLngLat([c.lon, c.lat])
      .addTo(state.map);
    state.markers.push(marker);
  });

  state.shelters.forEach((s) => {
    const el = document.createElement("div");
    el.className = "kg-marker-shelter";
    if (s.available_beds === 0) {
      el.style.backgroundColor = "#B91C1C";
    } else if (s.needs_blankets) {
      el.style.backgroundColor = "#B45309";
    } else {
      el.style.backgroundColor = "#0B5FFF";
    }
    el.title = `${s.name} (${s.available_beds} beds)`;

    const blanketNote = s.needs_blankets
      ? `Needs ${s.blankets_needed} blankets (${s.blankets_in_stock} in stock)`
      : `Stocked (${s.blankets_in_stock} blankets)`;

    const popupHtml = `
      <div class="kg-popup-title">${escapeHtml(s.name)}</div>
      <div class="kg-popup-meta">
        <div>${escapeHtml(s.address)}</div>
        <div class="mt-1"><strong>Beds:</strong> <span class="tabular-nums">${s.available_beds}/${s.total_beds}</span> open</div>
        <div><strong>Blankets:</strong> ${escapeHtml(blanketNote)}</div>
        <div><strong>Desk:</strong> ${escapeHtml(s.contact)}</div>
      </div>
    `;

    el.addEventListener("click", (ev) => {
      ev.stopPropagation();
      openMapPopup([s.lon, s.lat], popupHtml);
    });

    const marker = new maplibregl.Marker({ element: el })
      .setLngLat([s.lon, s.lat])
      .addTo(state.map);
    state.markers.push(marker);
  });

  if (shouldFitBounds || !state.hasInitialFit) {
    const coords = [
      ...state.corridors.map((c) => [c.lon, c.lat]),
      ...state.shelters.map((s) => [s.lon, s.lat]),
    ];
    if (coords.length > 0) {
      const bounds = coords.reduce(
        (b, coord) => b.extend(coord),
        new maplibregl.LngLatBounds(coords[0], coords[0])
      );
      state.map.fitBounds(bounds, { padding: 48, maxZoom: 11.5, duration: 400 });
      state.hasInitialFit = true;
    }
  }
}

function renderCorridors() {
  const tbody = document.getElementById("corridors-tbody");
  const summary = document.getElementById("corridor-summary-text");
  const severeCount = state.corridors.filter((c) => c.status === "severe").length;
  summary.textContent = `${state.corridors.length} corridors · ${severeCount} severe`;

  if (state.corridors.length === 0) {
    tbody.innerHTML =
      '<tr><td colspan="4" class="text-secondary text-center py-3">No corridors match the active region.</td></tr>';
    return;
  }

  tbody.innerHTML = state.corridors
    .map(
      (c) => `
      <tr class="kg-row-clickable" data-corridor-id="${escapeHtml(c.id)}">
        <td>
          <div class="fw-semibold">${escapeHtml(c.name)}</div>
          <span class="kg-subtext">${escapeHtml(c.train_leg)} &middot; ${statusBadgeHtml(
            c.status,
            c.status_label
          )}</span>
        </td>
        <td class="text-end tabular-nums fw-semibold">${c.visibility_m} m</td>
        <td class="text-end tabular-nums">+${c.delay_buffer_min} min</td>
        <td class="text-end">
          <button
            type="button"
            class="btn btn-sm kg-check-btn"
            data-check-corridor="${escapeHtml(c.id)}"
          >
            Check Route
          </button>
        </td>
      </tr>`
    )
    .join("");

  tbody.querySelectorAll("tr[data-corridor-id]").forEach((row) => {
    row.addEventListener("click", (ev) => {
      if (ev.target.closest("button[data-check-corridor]")) return;
      const cid = row.getAttribute("data-corridor-id");
      const corridor = state.corridors.find((c) => c.id === cid);
      if (corridor && state.map) {
        state.map.flyTo({ center: [corridor.lon, corridor.lat], zoom: 11, duration: 450 });
        openMapPopup(
          [corridor.lon, corridor.lat],
          `<div class="kg-popup-title">${escapeHtml(corridor.name)}</div>
           <div class="kg-popup-meta">
             <div><strong>Leg:</strong> ${escapeHtml(corridor.train_leg)}</div>
             <div><strong>Visibility:</strong> <span class="tabular-nums">${corridor.visibility_m} m</span> &middot; <strong>Buffer:</strong> +${corridor.delay_buffer_min} min</div>
           </div>`
        );
      }
    });
  });

  tbody.querySelectorAll("button[data-check-corridor]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const cid = btn.getAttribute("data-check-corridor");
      await runRouteCheck(cid, btn);
    });
  });
}

function renderShelters() {
  const tbody = document.getElementById("shelters-tbody");
  if (state.shelters.length === 0) {
    tbody.innerHTML =
      '<tr><td colspan="3" class="text-secondary text-center py-3">No Rain Basera shelters match active filters.</td></tr>';
    return;
  }

  tbody.innerHTML = state.shelters
    .map((s) => {
      const bedBadge =
        s.available_beds === 0
          ? `<span class="kg-badge kg-badge-severe tabular-nums">0 / ${s.total_beds}</span>`
          : `<span class="kg-badge kg-badge-clear tabular-nums">${s.available_beds} / ${s.total_beds}</span>`;

      const blanketBadge = s.needs_blankets
        ? `<span class="kg-badge kg-badge-caution tabular-nums">Need ${s.blankets_needed}</span>`
        : `<span class="kg-badge kg-badge-clear tabular-nums">${s.blankets_in_stock} ok</span>`;

      return `
        <tr class="kg-row-clickable" data-shelter-id="${escapeHtml(s.id)}">
          <td>
            <div class="fw-semibold">${escapeHtml(s.name)}</div>
            <span class="kg-subtext">${escapeHtml(s.region)} &middot; ${escapeHtml(s.contact)}</span>
          </td>
          <td class="text-end">${bedBadge}</td>
          <td class="text-end">${blanketBadge}</td>
        </tr>
      `;
    })
    .join("");

  tbody.querySelectorAll("tr[data-shelter-id]").forEach((row) => {
    row.addEventListener("click", () => {
      const sid = row.getAttribute("data-shelter-id");
      const shelter = state.shelters.find((s) => s.id === sid);
      if (shelter && state.map) {
        state.map.flyTo({ center: [shelter.lon, shelter.lat], zoom: 12.2, duration: 450 });
        openMapPopup(
          [shelter.lon, shelter.lat],
          `<div class="kg-popup-title">${escapeHtml(shelter.name)}</div>
           <div class="kg-popup-meta">
             <div>${escapeHtml(shelter.address)}</div>
             <div class="mt-1"><strong>Beds:</strong> <span class="tabular-nums">${shelter.available_beds}/${shelter.total_beds}</span> open</div>
             <div><strong>Blankets in stock:</strong> <span class="tabular-nums">${shelter.blankets_in_stock}</span></div>
           </div>`
        );
      }
    });
  });
}

async function runRouteCheck(corridorId, buttonEl) {
  const originalText = buttonEl.textContent;
  buttonEl.disabled = true;
  buttonEl.textContent = "Checking...";

  try {
    let data;
    if (state.useStaticSeed) {
      data = await staticRouteCheck(corridorId);
    } else {
      const res = await fetch(`${API_BASE}/route-check`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ corridor_id: corridorId }),
      });
      if (!res.ok) throw new Error(`Route check failed (${res.status})`);
      data = await res.json();
    }

    const panel = document.getElementById("route-check-panel");
    document.getElementById("route-check-heading").textContent =
      `${data.corridor.name} (+${data.recommended_buffer_min} min buffer)`;
    const modeLabel =
      data.mode === "strands_agent"
        ? "Strands Agent"
        : data.mode === "open_meteo_live"
          ? "Open-Meteo Live"
          : data.mode === "live_model"
            ? "Live Fog Model"
            : "Strands Tool Fallback";
    document.getElementById("route-check-mode").textContent = modeLabel;
    document.getElementById("route-check-summary").textContent = data.advisory_summary;

    const chipContainer = document.getElementById("route-check-shelter-chip");
    if (data.nearby_shelters && data.nearby_shelters.length > 0) {
      const top = data.nearby_shelters[0];
      chipContainer.innerHTML = `
        <span class="kg-badge kg-badge-clear">Nearest Shelter: ${escapeHtml(top.name)} (${top.available_beds} beds)</span>
      `;
    } else {
      chipContainer.innerHTML = "";
    }

    panel.classList.remove("d-none");

    if (state.map && data.corridor) {
      state.map.flyTo({ center: [data.corridor.lon, data.corridor.lat], zoom: 10.8, duration: 500 });
      openMapPopup(
        [data.corridor.lon, data.corridor.lat],
        `<div class="kg-popup-title">${escapeHtml(data.corridor.name)}</div>
         <div class="kg-popup-meta">${escapeHtml(data.operational_action)}</div>`
      );
    }
  } catch (err) {
    console.error(err);
  } finally {
    buttonEl.disabled = false;
    buttonEl.textContent = originalText;
  }
}

async function fetchDashboardData({ advanceTick = false, fitBounds = false } = {}) {
  if (!state.useStaticSeed) {
    try {
      const regionParam = encodeURIComponent(state.region);
      const corridorUrl =
        `${API_BASE}/corridors?region=${regionParam}` +
        `&mode=${encodeURIComponent(state.modelMode)}` +
        `&tick=${advanceTick}`;
      const shelterUrl =
        `${API_BASE}/shelters?region=${regionParam}` +
        `&needs_blankets=${state.needsBlankets}` +
        `&available_only=${state.availableOnly}`;

      const [corridorRes, shelterRes] = await Promise.all([
        fetch(corridorUrl),
        fetch(shelterUrl),
      ]);

      if (corridorRes.ok && shelterRes.ok) {
        const cData = await corridorRes.json();
        const sData = await shelterRes.json();
        state.corridors = cData.corridors || [];
        state.shelters = sData.shelters || [];
        updateLiveStamp(cData.source, cData.updated_at);
        renderCorridors();
        renderShelters();
        syncMapFeatures(fitBounds);
        return;
      }
      state.useStaticSeed = true;
    } catch {
      state.useStaticSeed = true;
    }
  }

  let sourceLabel = "live-fog-model";
  if (state.modelMode === "live_sensor") {
    sourceLabel = await syncStaticOpenMeteo();
  } else if (advanceTick) {
    sourceLabel = await stepStaticLiveModel();
  } else {
    await loadStaticSeed();
  }

  const seed = await loadStaticSeed();
  const regionNorm = state.region.trim().toLowerCase();

  state.corridors = (seed.corridors || []).filter(
    (c) => !regionNorm || c.region.toLowerCase() === regionNorm
  );
  state.shelters = (seed.shelters || [])
    .filter((s) => {
      if (regionNorm && s.region.toLowerCase() !== regionNorm) return false;
      if (state.needsBlankets && !s.needs_blankets) return false;
      if (state.availableOnly && s.available_beds <= 0) return false;
      return true;
    })
    .sort((a, b) => b.available_beds - a.available_beds);

  updateLiveStamp(sourceLabel, null);
  renderCorridors();
  renderShelters();
  syncMapFeatures(fitBounds);
}

function restartLiveLoop() {
  if (state.liveTimer) {
    clearInterval(state.liveTimer);
    state.liveTimer = null;
  }
  const intervalMs = state.modelMode === "live_sensor" ? 30000 : 4000;
  state.liveTimer = setInterval(() => {
    fetchDashboardData({ advanceTick: true, fitBounds: false });
  }, intervalMs);
}

function applyTheme(theme) {
  const normalized = theme === "dark" ? "dark" : "light";
  document.documentElement.setAttribute("data-bs-theme", normalized);
  localStorage.setItem("kg-theme", normalized);

  const moonIcon = document.getElementById("theme-icon-moon");
  const sunIcon = document.getElementById("theme-icon-sun");
  const label = document.getElementById("theme-toggle-label");
  if (!moonIcon || !sunIcon || !label) return;

  if (normalized === "dark") {
    moonIcon.classList.add("d-none");
    sunIcon.classList.remove("d-none");
    label.textContent = "Light";
  } else {
    sunIcon.classList.add("d-none");
    moonIcon.classList.remove("d-none");
    label.textContent = "Dark";
  }
}

function bindEvents() {
  const themeBtn = document.getElementById("theme-toggle-btn");
  if (themeBtn) {
    themeBtn.addEventListener("click", () => {
      const current = document.documentElement.getAttribute("data-bs-theme") || "light";
      applyTheme(current === "dark" ? "light" : "dark");
    });
  }

  document.querySelectorAll("#model-mode-group .kg-mode-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      document
        .querySelectorAll("#model-mode-group .kg-mode-btn")
        .forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.modelMode = btn.getAttribute("data-mode") || "live_model";
      restartLiveLoop();
      await fetchDashboardData({ advanceTick: true, fitBounds: false });
    });
  });

  const refreshBtn = document.getElementById("live-refresh-btn");
  if (refreshBtn) {
    refreshBtn.addEventListener("click", async () => {
      await fetchDashboardData({ advanceTick: true, fitBounds: false });
    });
  }

  document.querySelectorAll("#region-filter-group .kg-region-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      document
        .querySelectorAll("#region-filter-group .kg-region-btn")
        .forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.region = btn.getAttribute("data-region") || "";
      if (state.region) {
        document.getElementById("sos-region").value = state.region;
      }
      await fetchDashboardData({ advanceTick: false, fitBounds: true });
    });
  });

  document.getElementById("filter-needs-blankets").addEventListener("change", async (e) => {
    state.needsBlankets = e.target.checked;
    await fetchDashboardData({ advanceTick: false, fitBounds: false });
  });

  document.getElementById("filter-beds-available").addEventListener("change", async (e) => {
    state.availableOnly = e.target.checked;
    await fetchDashboardData({ advanceTick: false, fitBounds: false });
  });

  document.getElementById("route-check-close").addEventListener("click", () => {
    document.getElementById("route-check-panel").classList.add("d-none");
  });

  document.getElementById("sos-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const submitBtn = document.getElementById("sos-submit-btn");
    submitBtn.disabled = true;
    submitBtn.textContent = "Dispatching...";

    try {
      const payload = {
        region: document.getElementById("sos-region").value,
        passengers: Number(document.getElementById("sos-passengers").value || 1),
        notes: document.getElementById("sos-notes").value.trim(),
      };
      let data;
      if (state.useStaticSeed) {
        data = await staticSosDispatch(payload);
      } else {
        const res = await fetch(`${API_BASE}/sos`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        if (!res.ok) throw new Error(`SOS dispatch failed (${res.status})`);
        data = await res.json();
      }

      document.getElementById("sos-result-id").textContent =
        `${data.sos_id} · ${data.region} (${data.passengers} commuter${data.passengers > 1 ? "s" : ""})`;
      document.getElementById("sos-result-summary").textContent = data.dispatch_summary;
      document.getElementById("sos-result-steps").innerHTML = (data.dispatch_steps || [])
        .map((step) => `<li>${escapeHtml(step)}</li>`)
        .join("");
      document.getElementById("sos-result-box").classList.remove("d-none");

      await fetchDashboardData({ advanceTick: false, fitBounds: false });

      if (data.assigned_shelter && state.map) {
        const s = data.assigned_shelter;
        state.map.flyTo({ center: [s.lon, s.lat], zoom: 12.2, duration: 500 });
        openMapPopup(
          [s.lon, s.lat],
          `<div class="kg-popup-title">SOS Assigned: ${escapeHtml(s.name)}</div>
           <div class="kg-popup-meta">
             <div><strong>Dispatch ID:</strong> ${escapeHtml(data.sos_id)}</div>
             <div><strong>Remaining Beds:</strong> <span class="tabular-nums">${s.available_beds}</span> &middot; <strong>Desk:</strong> ${escapeHtml(s.contact)}</div>
           </div>`
        );
      }
    } catch (err) {
      console.error(err);
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = "Dispatch Relief Slot";
    }
  });
}

document.addEventListener("DOMContentLoaded", async () => {
  applyTheme(document.documentElement.getAttribute("data-bs-theme") || "light");
  initMap();
  bindEvents();
  await detectBackend();
  await fetchDashboardData({ advanceTick: true, fitBounds: true });
  restartLiveLoop();
});
