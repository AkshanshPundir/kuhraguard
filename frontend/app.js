/* Kuhraguard Frontend — Tabler + MapLibre GL JS (OpenStreetMap raster tiles) */

const API_BASE =
  window.location.protocol === "file:" ||
  (window.location.port && window.location.port !== "8000")
    ? "http://127.0.0.1:8000"
    : "";

const STATUS_COLORS = {
  clear: "#15803D",
  caution: "#B45309",
  severe: "#B91C1C",
};

const state = {
  region: "",
  needsBlankets: false,
  availableOnly: false,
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
    syncMapFeatures();
  });
}

function clearMapPopupsAndMarkers() {
  if (state.activePopup) {
    state.activePopup.remove();
    state.activePopup = null;
  }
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

function syncMapFeatures() {
  if (!state.map) return;

  clearMapPopupsAndMarkers();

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

  // Corridor markers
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

  // Rain Basera shelter pins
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

  // Fit bounds smoothly to visible points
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
    const res = await fetch(`${API_BASE}/route-check`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ corridor_id: corridorId }),
    });
    if (!res.ok) throw new Error(`Route check failed (${res.status})`);
    const data = await res.json();

    const panel = document.getElementById("route-check-panel");
    document.getElementById("route-check-heading").textContent =
      `${data.corridor.name} (+${data.recommended_buffer_min} min buffer)`;
    document.getElementById("route-check-mode").textContent =
      data.mode === "strands_agent" ? "Strands Agent" : "Strands Tool Fallback";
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

async function fetchDashboardData() {
  const regionParam = encodeURIComponent(state.region);
  const corridorUrl = `${API_BASE}/corridors?region=${regionParam}`;
  const shelterUrl =
    `${API_BASE}/shelters?region=${regionParam}` +
    `&needs_blankets=${state.needsBlankets}` +
    `&available_only=${state.availableOnly}`;

  const [corridorRes, shelterRes] = await Promise.all([
    fetch(corridorUrl),
    fetch(shelterUrl),
  ]);

  if (corridorRes.ok) {
    const cData = await corridorRes.json();
    state.corridors = cData.corridors || [];
  }
  if (shelterRes.ok) {
    const sData = await shelterRes.json();
    state.shelters = sData.shelters || [];
  }

  renderCorridors();
  renderShelters();
  syncMapFeatures();
}

function bindEvents() {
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
      await fetchDashboardData();
    });
  });

  document.getElementById("filter-needs-blankets").addEventListener("change", async (e) => {
    state.needsBlankets = e.target.checked;
    await fetchDashboardData();
  });

  document.getElementById("filter-beds-available").addEventListener("change", async (e) => {
    state.availableOnly = e.target.checked;
    await fetchDashboardData();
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
      const res = await fetch(`${API_BASE}/sos`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error(`SOS dispatch failed (${res.status})`);
      const data = await res.json();

      document.getElementById("sos-result-id").textContent =
        `${data.sos_id} · ${data.region} (${data.passengers} commuter${data.passengers > 1 ? "s" : ""})`;
      document.getElementById("sos-result-summary").textContent = data.dispatch_summary;
      document.getElementById("sos-result-steps").innerHTML = (data.dispatch_steps || [])
        .map((step) => `<li>${escapeHtml(step)}</li>`)
        .join("");
      document.getElementById("sos-result-box").classList.remove("d-none");

      if (data.assigned_shelter && state.map) {
        const s = data.assigned_shelter;
        state.map.flyTo({ center: [s.lon, s.lat], zoom: 12.2, duration: 500 });
        openMapPopup(
          [s.lon, s.lat],
          `<div class="kg-popup-title">SOS Assigned: ${escapeHtml(s.name)}</div>
           <div class="kg-popup-meta">
             <div><strong>Dispatch ID:</strong> ${escapeHtml(data.sos_id)}</div>
             <div><strong>Open Beds:</strong> <span class="tabular-nums">${s.available_beds}</span> &middot; <strong>Desk:</strong> ${escapeHtml(s.contact)}</div>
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
  initMap();
  bindEvents();
  await fetchDashboardData();
});
