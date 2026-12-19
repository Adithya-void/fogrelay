(() => {
  const BUCKET_COLORS = {
    CLEAR: "#22c55e",
    HAZE: "#f59e0b",
    MODERATE: "#f97316",
    DENSE_FOG: "#ef4444",
  };

  const DEFAULT_API_BASE = "https://d7y43adgij.execute-api.ap-south-1.amazonaws.com";
  const DEFAULT_CENTER = [12.905, 77.615];
  const HALF_LIFE_MINUTES = 25;
  const BASE32 = "0123456789bcdefghjkmnpqrstuvwxyz";

  const CORRIDOR_LABELS = {
    tdr1p4: "Electronic City Elevated Expy",
    tdr1hr: "NICE Road South Corridor",
    tdr4y2: "Kempegowda Airport Rd",
  };

  const storedApiBase = localStorage.getItem("fogrelay_api_base");
  const state = {
    apiBaseUrl: (
      window.FOGRELAY_API_BASE !== undefined
        ? window.FOGRELAY_API_BASE
        : storedApiBase !== null
        ? storedApiBase
        : DEFAULT_API_BASE
    ).replace(/\/+$/, ""),
    timeWarpMinutes: 0,
    corridors: [],
    neighborBboxes: [],
    selectedPk: null,
    userLocation: null, // { lat, lon, accuracy_m, heading_deg, geohash6, roadName }
    captureLocation: null,
    capturedBlob: null,
    capturedSource: "camera_live",
    facingMode: "environment",
    cameraStream: null,
    pickingOnMap: false,
    showGrid: true,
    autoRefresh: true,
    lastSyncMs: 0,
    watchId: null,
  };

  // --- Pure Geohash6 helper for instant client-side feedback ---
  function encodeGeohash6(lat, lon) {
    let latMin = -90, latMax = 90, lonMin = -180, lonMax = 180;
    const bits = [16, 8, 4, 2, 1];
    let even = true, ch = 0, bit = 0, hash = "";
    while (hash.length < 6) {
      if (even) {
        const mid = (lonMin + lonMax) / 2;
        if (lon >= mid) { ch |= bits[bit]; lonMin = mid; } else { lonMax = mid; }
      } else {
        const mid = (latMin + latMax) / 2;
        if (lat >= mid) { ch |= bits[bit]; latMin = mid; } else { latMax = mid; }
      }
      even = !even;
      if (bit < 4) bit++;
      else { hash += BASE32[ch]; ch = 0; bit = 0; }
    }
    return hash;
  }

  function resolveCorridorName(corridor) {
    const gh = corridor.geohash6 || "";
    const raw = corridor.corridor_name || "";
    if (CORRIDOR_LABELS[gh] && (!raw || raw === `Corridor ${gh}` || raw.startsWith("CELL#"))) {
      return CORRIDOR_LABELS[gh];
    }
    return raw || CORRIDOR_LABELS[gh] || `Corridor ${gh}`;
  }

  function formatVisibility(meters) {
    const m = Number(meters);
    if (!Number.isFinite(m) || m <= 0) return "--";
    if (m >= 1000) return `~${(m / 1000).toFixed(1)} km`;
    return `~${Math.round(m)} m`;
  }

  function timeAgo(epochSec) {
    const diff = Math.max(0, Math.floor(Date.now() / 1000) - Number(epochSec || 0));
    if (diff < 60) return `${diff}s ago`;
    if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
    return `${Math.floor(diff / 3600)}h ago`;
  }

  function applyTimeWarp(corridor, offsetMin) {
    if (!offsetMin) return corridor;
    const factor = Math.pow(0.5, offsetMin / HALF_LIFE_MINUTES);
    const warped = Math.max(0.25, Math.min(1.0, Number((corridor.confidence * factor).toFixed(3))));
    return { ...corridor, confidence: warped };
  }

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // --- Map Setup (Muted OpenStreetMap Swiss-cartographic style, zero API key) ---
  const map = L.map("map", { zoomControl: false }).setView(DEFAULT_CENTER, 11);
  L.control.zoom({ position: "topright" }).addTo(map);
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: "&copy; OpenStreetMap contributors",
  }).addTo(map);

  const gridLayer = L.layerGroup().addTo(map);
  const cellLayer = L.layerGroup().addTo(map);
  const markerLayer = L.layerGroup().addTo(map);
  const userLayer = L.layerGroup().addTo(map);

  // --- Reverse Geocoding via OSM Nominatim (zero cost, graceful fallback) ---
  async function reverseGeocode(lat, lon) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 3500);
      const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lon}&zoom=16`;
      const res = await fetch(url, { signal: ctrl.signal, headers: { Accept: "application/json" } });
      clearTimeout(timer);
      if (!res.ok) return null;
      const data = await res.json();
      const addr = data.address || {};
      const road = addr.road || addr.suburb || addr.neighbourhood || addr.city_district || "";
      const area = addr.city || addr.town || addr.state_district || "";
      if (road && area) return `${road}, ${area}`;
      return road || area || null;
    } catch {
      return null;
    }
  }

  // --- Demo fallback ---
  function makeSyntheticPreviewPair(bucket) {
    const draw = (enhanced) => {
      const c = document.createElement("canvas");
      c.width = 480;
      c.height = 300;
      const ctx = c.getContext("2d");
      const alpha = bucket === "DENSE_FOG" ? 0.72 : bucket === "MODERATE" ? 0.5 : 0.08;
      ctx.fillStyle = enhanced ? "#475569" : "#94a3b8";
      ctx.fillRect(0, 0, 480, 96);
      ctx.fillStyle = enhanced ? "#1e293b" : "#334155";
      ctx.fillRect(0, 96, 480, 204);
      ctx.strokeStyle = enhanced ? "#facc15" : "#e2e8f0";
      ctx.lineWidth = 6;
      ctx.setLineDash([22, 16]);
      ctx.beginPath();
      ctx.moveTo(240, 108);
      ctx.lineTo(240, 295);
      ctx.stroke();
      ctx.fillStyle = "#ef4444";
      ctx.beginPath();
      ctx.arc(200, 160, 7, 0, Math.PI * 2);
      ctx.arc(280, 160, 7, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = `rgba(241, 245, 249, ${enhanced ? alpha * 0.32 : alpha})`;
      ctx.fillRect(0, 0, 480, 300);
      return c.toDataURL("image/jpeg", 0.85);
    };
    return { raw: draw(false), clahe: draw(true) };
  }

  function buildDemoCorridors() {
    const now = Math.floor(Date.now() / 1000);
    const d = makeSyntheticPreviewPair("DENSE_FOG");
    const m = makeSyntheticPreviewPair("MODERATE");
    const c = makeSyntheticPreviewPair("CLEAR");
    return [
      {
        pk: "CELL#tdr1p4", geohash6: "tdr1p4", cell_bbox: [12.843018, 77.651367, 12.848511, 77.662354],
        corridor_name: "Electronic City Elevated Expy", source: "synthetic_seed",
        lat: 12.8452, lon: 77.6602, fog_score: 84, bucket: "DENSE_FOG", confidence: 0.91,
        visibility_meters_est: 165, advisory_speed_kmh: "25 km/h max",
        transmission_pct: 80, contrast_loss_pct: 87, blur_loss_pct: 91,
        conflict_flag: false, low_light: false, report_count: 1, latest_epoch: now - 300,
        reports: [{ PK: "CELL#tdr1p4", SK: `REPORT#${now - 300}#d1`, report_id: "d1", fog_score: 84, bucket: "DENSE_FOG", epoch: now - 300, votes_confirm: 1, votes_clear: 0, source: "synthetic_seed", raw_url: d.raw, clahe_url: d.clahe }],
      },
      {
        pk: "CELL#tdr1hr", geohash6: "tdr1hr", cell_bbox: [12.870483, 77.530518, 12.875977, 77.541504],
        corridor_name: "NICE Road South Corridor", source: "synthetic_seed",
        lat: 12.8756, lon: 77.5415, fog_score: 55, bucket: "MODERATE", confidence: 0.88,
        visibility_meters_est: 385, advisory_speed_kmh: "40 km/h",
        transmission_pct: 50, contrast_loss_pct: 58, blur_loss_pct: 64,
        conflict_flag: false, low_light: false, report_count: 1, latest_epoch: now - 480,
        reports: [{ PK: "CELL#tdr1hr", SK: `REPORT#${now - 480}#d2`, report_id: "d2", fog_score: 55, bucket: "MODERATE", epoch: now - 480, votes_confirm: 0, votes_clear: 0, source: "synthetic_seed", raw_url: m.raw, clahe_url: m.clahe }],
      },
      {
        pk: "CELL#tdr4y2", geohash6: "tdr4y2", cell_bbox: [13.139648, 77.618408, 13.145142, 77.629395],
        corridor_name: "Kempegowda Airport Rd", source: "synthetic_seed",
        lat: 13.142, lon: 77.619, fog_score: 10, bucket: "CLEAR", confidence: 0.89,
        visibility_meters_est: 1230, advisory_speed_kmh: "Normal",
        transmission_pct: 12, contrast_loss_pct: 14, blur_loss_pct: 0,
        conflict_flag: false, low_light: false, report_count: 1, latest_epoch: now - 420,
        reports: [{ PK: "CELL#tdr4y2", SK: `REPORT#${now - 420}#d3`, report_id: "d3", fog_score: 10, bucket: "CLEAR", epoch: now - 420, votes_confirm: 0, votes_clear: 0, source: "synthetic_seed", raw_url: c.raw, clahe_url: c.clahe }],
      },
    ];
  }

  // --- Pointer/Touch Draggable Split Comparison Component ---
  function createSplitCompareHtml(rawUrl, claheUrl, idPrefix) {
    return `
      <div class="split-compare" data-split="${escapeHtml(idPrefix)}">
        <img src="${escapeHtml(claheUrl)}" alt="CLAHE enhanced preview" />
        <div class="split-overlay">
          <img src="${escapeHtml(rawUrl)}" alt="Raw camera frame" />
        </div>
        <div class="split-handle"></div>
        <span class="split-label left">RAW</span>
        <span class="split-label right">CLAHE</span>
      </div>
      <input type="range" min="0" max="100" value="50" class="sr-range" aria-label="Raw vs CLAHE comparison slider" />
    `;
  }

  function wireSplitCompare(container) {
    const box = container.querySelector(".split-compare");
    const overlay = container.querySelector(".split-overlay");
    const handle = container.querySelector(".split-handle");
    const range = container.querySelector(".sr-range");
    if (!box || !overlay || !handle || !range) return;

    const applyPct = (pct) => {
      const clamped = Math.max(0, Math.min(100, pct));
      overlay.style.clipPath = `inset(0 ${100 - clamped}% 0 0)`;
      handle.style.left = `${clamped}%`;
      range.value = String(Math.round(clamped));
    };

    const setFromClientX = (clientX) => {
      const rect = box.getBoundingClientRect();
      if (!rect.width) return;
      applyPct(((clientX - rect.left) / rect.width) * 100);
    };

    let dragging = false;
    box.addEventListener("pointerdown", (e) => {
      dragging = true;
      box.setPointerCapture(e.pointerId);
      setFromClientX(e.clientX);
    });
    box.addEventListener("pointermove", (e) => {
      if (dragging) setFromClientX(e.clientX);
    });
    box.addEventListener("pointerup", () => { dragging = false; });
    box.addEventListener("pointercancel", () => { dragging = false; });
    range.addEventListener("input", (e) => applyPct(Number(e.target.value)));
  }

  // --- SVG Exponential Decay Curve ---
  function renderDecaySvg(baseConf, activeOffset) {
    const w = 310, h = 84, padX = 24, padY = 12;
    const pts = [];
    for (let t = 0; t <= 60; t += 5) {
      const val = Math.max(0.25, Math.min(1.0, baseConf * Math.pow(0.5, t / HALF_LIFE_MINUTES)));
      const x = padX + (t / 60) * (w - padX * 2);
      const y = h - padY - ((val - 0.2) / 0.85) * (h - padY * 2);
      pts.push(`${x.toFixed(1)},${y.toFixed(1)}`);
    }
    const curVal = Math.max(0.25, Math.min(1.0, baseConf * Math.pow(0.5, activeOffset / HALF_LIFE_MINUTES)));
    const cx = padX + (activeOffset / 60) * (w - padX * 2);
    const cy = h - padY - ((curVal - 0.2) / 0.85) * (h - padY * 2);

    return `
      <div class="decay-svg-wrap">
        <svg viewBox="0 0 ${w} ${h}" width="100%" height="${h}" role="img" aria-label="Confidence decay curve over 60 minutes">
          <line x1="${padX}" y1="${h - padY}" x2="${w - padX}" y2="${h - padY}" stroke="#cbd5e1" stroke-width="1" />
          <polyline fill="none" stroke="#0f172a" stroke-width="2" points="${pts.join(" ")}" />
          <line x1="${cx}" y1="${padY}" x2="${cx}" y2="${h - padY}" stroke="#64748b" stroke-dasharray="3 3" stroke-width="1" />
          <circle cx="${cx}" cy="${cy}" r="5" fill="#0f172a" stroke="#ffffff" stroke-width="2" />
          <text x="${padX}" y="${h - 1}" font-size="9" fill="#64748b" font-family="JetBrains Mono">0m</text>
          <text x="${w / 2 - 8}" y="${h - 1}" font-size="9" fill="#64748b" font-family="JetBrains Mono">30m</text>
          <text x="${w - padX - 18}" y="${h - 1}" font-size="9" fill="#64748b" font-family="JetBrains Mono">60m</text>
          <text x="${Math.min(w - 52, Math.max(padX, cx - 14))}" y="${Math.max(10, cy - 8)}" font-size="10" font-weight="600" fill="#0f172a" font-family="JetBrains Mono">${Math.round(curVal * 100)}%</text>
        </svg>
      </div>
    `;
  }

  // --- Render Geohash Grid & User Location ---
  function renderUserAndGrid() {
    userLayer.clearLayers();
    gridLayer.clearLayers();

    if (state.userLocation) {
      const { lat, lon, accuracy_m } = state.userLocation;
      if (accuracy_m && accuracy_m < 2000) {
        L.circle([lat, lon], {
          radius: accuracy_m,
          color: "#2563eb",
          weight: 1,
          fillColor: "#2563eb",
          fillOpacity: 0.08,
        }).addTo(userLayer);
      }
      L.circleMarker([lat, lon], {
        radius: 7,
        color: "#ffffff",
        weight: 2.5,
        fillColor: "#2563eb",
        fillOpacity: 1,
      }).bindTooltip("Your GPS location", { direction: "top" }).addTo(userLayer);
    }

    if (state.showGrid && state.neighborBboxes.length) {
      state.neighborBboxes.forEach((cell) => {
        const [s, w, n, e] = cell.bbox;
        L.rectangle([[s, w], [n, e]], {
          color: cell.is_center ? "#2563eb" : "#64748b",
          weight: cell.is_center ? 1.8 : 1,
          dashArray: cell.is_center ? null : "4 4",
          fillColor: cell.is_center ? "#2563eb" : "transparent",
          fillOpacity: cell.is_center ? 0.06 : 0,
          interactive: false,
        }).addTo(gridLayer);
      });
    }
  }

  function renderPopupHtml(corridor) {
    const rep = (corridor.reports && corridor.reports[0]) || {};
    const pair = makeSyntheticPreviewPair(corridor.bucket);
    const rawUrl = rep.raw_url || pair.raw;
    const claheUrl = rep.clahe_url || pair.clahe;
    const confPct = Math.round(corridor.confidence * 100);

    return `
      <div class="popup-card">
        <h4>${escapeHtml(resolveCorridorName(corridor))}</h4>
        <div class="popup-badges">
          <span class="tag tag-${corridor.bucket}">${corridor.bucket} ${corridor.fog_score}/100</span>
          <span class="tag tag-seed mono">${confPct}% conf</span>
          <span class="tag tag-seed mono">${formatVisibility(corridor.visibility_meters_est)}</span>
        </div>
        ${createSplitCompareHtml(rawUrl, claheUrl, `popup-${corridor.geohash6}`)}
        <div class="vote-row" style="margin-top:8px;">
          <button type="button" class="vote-btn confirm" data-vote="confirm" data-pk="${escapeHtml(corridor.pk)}" data-sk="${escapeHtml(rep.SK || "")}">
            Still foggy (${rep.votes_confirm || 0})
          </button>
          <button type="button" class="vote-btn clear" data-vote="clear" data-pk="${escapeHtml(corridor.pk)}" data-sk="${escapeHtml(rep.SK || "")}">
            Cleared up (${rep.votes_clear || 0})
          </button>
        </div>
      </div>
    `;
  }

  function openInspector(rawCorridor) {
    state.selectedPk = rawCorridor.pk;
    const corridor = applyTimeWarp(rawCorridor, state.timeWarpMinutes);
    const rep = (corridor.reports && corridor.reports[0]) || {};
    const pair = makeSyntheticPreviewPair(corridor.bucket);
    const rawUrl = rep.raw_url || pair.raw;
    const claheUrl = rep.clahe_url || pair.clahe;

    const isSeed = corridor.source === "synthetic_seed" || rep.source === "synthetic_seed";
    const provHtml = `
      <span class="tag ${isSeed ? "tag-seed" : "tag-live"}">${isSeed ? "Demo seed" : "Live capture"}</span>
      <span class="tag tag-${corridor.bucket}">${corridor.bucket}</span>
      ${corridor.conflict_flag ? '<span class="tag tag-warn">Conflict</span>' : ""}
      ${corridor.low_light ? '<span class="tag tag-warn">Low light</span>' : ""}
      ${corridor.glare_warning ? '<span class="tag tag-warn">Glare risk</span>' : ""}
    `;
    document.getElementById("inspector-provenance").innerHTML = provHtml;
    document.getElementById("inspector-title").textContent = resolveCorridorName(corridor);
    document.getElementById("inspector-coords").innerHTML =
      `<span>${Number(corridor.lat).toFixed(5)}, ${Number(corridor.lon).toFixed(5)}</span><span>${escapeHtml(corridor.geohash6)}</span><span>${timeAgo(corridor.latest_epoch)}</span>`;

    const body = document.getElementById("inspector-body");
    const tdPct = corridor.transmission_pct ?? rep.transmission_pct ?? 0;
    const cPct = corridor.contrast_loss_pct ?? rep.contrast_loss_pct ?? 0;
    const bPct = corridor.blur_loss_pct ?? rep.blur_loss_pct ?? 0;

    body.innerHTML = `
      <div class="section-block">
        <h3>Raw vs CLAHE enhancement</h3>
        ${createSplitCompareHtml(rawUrl, claheUrl, `insp-${corridor.geohash6}`)}
      </div>

      <div class="metric-grid">
        <div class="metric-box">
          <span class="m-label">Fog score</span>
          <span class="m-val mono">${corridor.fog_score}<span style="font-size:12px;color:var(--ink-muted)">/100</span></span>
          <span class="m-sub">${corridor.bucket}</span>
        </div>
        <div class="metric-box">
          <span class="m-label">Est. visibility</span>
          <span class="m-val mono">${formatVisibility(corridor.visibility_meters_est)}</span>
          <span class="m-sub">Single-frame DCP est.</span>
        </div>
        <div class="metric-box">
          <span class="m-label">Advisory speed</span>
          <span class="m-val mono" style="font-size:14px">${escapeHtml(corridor.advisory_speed_kmh || "Normal")}</span>
          <span class="m-sub">Indicative guidance</span>
        </div>
        <div class="metric-box">
          <span class="m-label">Confidence</span>
          <span class="m-val mono">${Math.round(corridor.confidence * 100)}%</span>
          <span class="m-sub">${state.timeWarpMinutes ? `+${state.timeWarpMinutes}m preview` : "Current"}</span>
        </div>
      </div>

      <div class="section-block">
        <h3>CV signal breakdown</h3>
        <div class="signal-row">
          <div class="signal-head"><span>DCP Transmission Deficit (55%)</span><span class="mono">${tdPct}%</span></div>
          <div class="bar-track"><div class="bar-fill" style="width:${tdPct}%"></div></div>
        </div>
        <div class="signal-row">
          <div class="signal-head"><span>RMS Contrast Loss (25%)</span><span class="mono">${cPct}%</span></div>
          <div class="bar-track"><div class="bar-fill" style="width:${cPct}%"></div></div>
        </div>
        <div class="signal-row">
          <div class="signal-head"><span>Laplacian Blur Loss (20%)</span><span class="mono">${bPct}%</span></div>
          <div class="bar-track"><div class="bar-fill" style="width:${bPct}%"></div></div>
        </div>
      </div>

      <div class="section-block">
        <h3>Confidence Half-Life Decay (25 min)</h3>
        ${renderDecaySvg(rawCorridor.confidence, state.timeWarpMinutes)}
      </div>

      <div class="section-block">
        <h3>Crowd Verification</h3>
        <div class="vote-row">
          <button type="button" class="vote-btn confirm" data-vote="confirm" data-pk="${escapeHtml(corridor.pk)}" data-sk="${escapeHtml(rep.SK || "")}">
            Still foggy (${rep.votes_confirm || 0})
          </button>
          <button type="button" class="vote-btn clear" data-vote="clear" data-pk="${escapeHtml(corridor.pk)}" data-sk="${escapeHtml(rep.SK || "")}">
            Cleared up (${rep.votes_clear || 0})
          </button>
        </div>
      </div>
    `;

    wireSplitCompare(body);
    body.querySelectorAll(".vote-btn").forEach((btn) => {
      btn.addEventListener("click", () => submitVote(btn.dataset.pk, btn.dataset.sk, btn.dataset.vote));
    });

    document.getElementById("inspector-drawer").classList.remove("hidden");
  }

  function renderCorridors() {
    cellLayer.clearLayers();
    markerLayer.clearLayers();
    renderUserAndGrid();

    const listEl = document.getElementById("corridor-list");
    listEl.innerHTML = "";

    let denseCount = 0;
    let minVis = Infinity;

    state.corridors.forEach((rawCorridor) => {
      const corridor = applyTimeWarp(rawCorridor, state.timeWarpMinutes);
      const color = BUCKET_COLORS[corridor.bucket] || "#0f172a";
      const opacity = Math.max(0.25, Math.min(1.0, Number(corridor.confidence || 0.5)));

      if (corridor.bucket === "DENSE_FOG") denseCount++;
      if (corridor.visibility_meters_est && corridor.visibility_meters_est < minVis) {
        minVis = corridor.visibility_meters_est;
      }

      // Draw actual geohash6 bounding rectangle with confidence-linked opacity
      if (Array.isArray(corridor.cell_bbox) && corridor.cell_bbox.length === 4) {
        const [s, w, n, e] = corridor.cell_bbox;
        L.rectangle([[s, w], [n, e]], {
          color,
          weight: 1.5,
          opacity,
          fillColor: color,
          fillOpacity: opacity * 0.24,
        }).addTo(cellLayer);
      }

      const marker = L.circleMarker([corridor.lat, corridor.lon], {
        radius: 10,
        color: "#ffffff",
        weight: 2,
        opacity: 1,
        fillColor: color,
        fillOpacity: opacity,
      });

      marker.bindPopup(renderPopupHtml(corridor), { maxWidth: 310 });
      marker.on("popupopen", (ev) => {
        const el = ev.popup.getElement();
        wireSplitCompare(el);
        el.querySelectorAll(".vote-btn").forEach((btn) => {
          btn.addEventListener("click", () => submitVote(btn.dataset.pk, btn.dataset.sk, btn.dataset.vote));
        });
      });
      marker.on("click", () => openInspector(rawCorridor));
      marker.addTo(markerLayer);

      const isSeed = corridor.source === "synthetic_seed";
      const card = document.createElement("button");
      card.type = "button";
      card.className = `corridor-card bucket-${corridor.bucket}${state.selectedPk === corridor.pk ? " selected" : ""}`;
      card.innerHTML = `
        <div class="cc-top">
          <span class="cc-name">${escapeHtml(resolveCorridorName(corridor))}</span>
          <span class="cc-score mono" style="color:${color}">${corridor.fog_score}</span>
        </div>
        <div class="cc-meta">
          <span class="tag tag-${corridor.bucket}">${corridor.bucket}</span>
          <span class="tag ${isSeed ? "tag-seed" : "tag-live"}">${isSeed ? "SEED" : "LIVE"}</span>
          <span class="mono">${Math.round(corridor.confidence * 100)}%</span>
          <span class="mono">${formatVisibility(corridor.visibility_meters_est)}</span>
          ${corridor.distance_km !== undefined ? `<span class="mono">${corridor.distance_km} km</span>` : ""}
          ${corridor.conflict_flag ? '<span class="tag tag-warn">CONFLICT</span>' : ""}
        </div>
      `;
      card.addEventListener("click", () => {
        map.flyTo([corridor.lat, corridor.lon], Math.max(map.getZoom(), 14), { duration: 0.6 });
        openInspector(rawCorridor);
        document.getElementById("left-rail").classList.remove("open");
      });
      listEl.appendChild(card);
    });

    document.getElementById("kpi-cells").textContent = String(state.corridors.length);
    document.getElementById("kpi-dense").textContent = String(denseCount);
    document.getElementById("kpi-vis").textContent = Number.isFinite(minVis) ? formatVisibility(minVis) : "--";
    document.getElementById("mobile-count").textContent = String(state.corridors.length);

    if (state.selectedPk) {
      const updated = state.corridors.find((c) => c.pk === state.selectedPk);
      if (updated) openInspector(updated);
    }
  }

  function updateModeBadge() {
    const b = document.getElementById("mode-badge");
    if (state.apiBaseUrl) {
      b.textContent = "LIVE";
      b.className = "status-pill status-live";
    } else {
      b.textContent = "DEMO";
      b.className = "status-pill status-demo";
    }
  }

  async function loadCorridors() {
    updateModeBadge();
    if (!state.apiBaseUrl) {
      if (!state.corridors.length) state.corridors = buildDemoCorridors();
      state.lastSyncMs = Date.now();
      renderCorridors();
      return null;
    }

    const qs = new URLSearchParams({ include_all: "true" });
    if (state.userLocation) {
      qs.set("lat", String(state.userLocation.lat));
      qs.set("lon", String(state.userLocation.lon));
    }

    try {
      const res = await fetch(`${state.apiBaseUrl}/corridors?${qs.toString()}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      state.corridors = data.corridors || [];
      state.neighborBboxes = data.neighbor_bboxes || [];
      state.lastSyncMs = Date.now();
      renderCorridors();
      return data;
    } catch (err) {
      console.warn("API fallback to demo:", err);
      if (!state.corridors.length) state.corridors = buildDemoCorridors();
      renderCorridors();
      return null;
    }
  }

  async function submitVote(pk, sk, vote) {
    if (!state.apiBaseUrl) {
      state.corridors = state.corridors.map((c) => {
        if (c.pk !== pk) return c;
        const reports = (c.reports || []).map((r) => r.SK === sk ? {
          ...r,
          votes_confirm: vote === "confirm" ? (r.votes_confirm || 0) + 1 : r.votes_confirm || 0,
          votes_clear: vote === "clear" ? (r.votes_clear || 0) + 1 : r.votes_clear || 0,
        } : r);
        const conf = vote === "confirm" ? Math.min(1, c.confidence + 0.05) : Math.max(0.25, c.confidence - 0.1);
        return { ...c, confidence: Number(conf.toFixed(3)), reports };
      });
      renderCorridors();
      return;
    }

    await fetch(`${state.apiBaseUrl}/vote`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pk, sk, vote }),
    });
    await loadCorridors();
  }

  // --- Geolocation ---
  async function setActiveLocation(lat, lon, accuracy_m = null, heading_deg = null, fly = true) {
    const gh6 = encodeGeohash6(lat, lon);
    state.userLocation = { lat, lon, accuracy_m, heading_deg, geohash6: gh6, roadName: "" };
    state.captureLocation = { ...state.userLocation };
    document.getElementById("gps-label").textContent = `${lat.toFixed(4)}, ${lon.toFixed(4)} (${gh6})`;
    updateCaptureLocationUi();
    if (fly) map.flyTo([lat, lon], 14, { duration: 0.7 });
    loadCorridors();

    const road = await reverseGeocode(lat, lon);
    if (road && state.userLocation && encodeGeohash6(state.userLocation.lat, state.userLocation.lon) === gh6) {
      state.userLocation.roadName = road;
      if (state.captureLocation && encodeGeohash6(state.captureLocation.lat, state.captureLocation.lon) === gh6) {
        state.captureLocation.roadName = road;
        updateCaptureLocationUi();
      }
    }
  }

  function requestGps(fly = true) {
    if (!navigator.geolocation) {
      document.getElementById("gps-label").textContent = "GPS unavailable";
      return;
    }
    document.getElementById("gps-label").textContent = "Locating...";
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setActiveLocation(
          pos.coords.latitude,
          pos.coords.longitude,
          pos.coords.accuracy,
          pos.coords.heading,
          fly
        );
      },
      () => {
        document.getElementById("gps-label").textContent = "Tap to locate";
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 15000 }
    );
  }

  function updateCaptureLocationUi() {
    const loc = state.captureLocation || state.userLocation;
    const roadInput = document.getElementById("capture-road-name");
    const coordsEl = document.getElementById("capture-coords-label");
    if (!loc) {
      coordsEl.textContent = "No GPS fix yet — click Locate or Pick on map";
      return;
    }
    if (!roadInput.value || roadInput.dataset.auto === "1") {
      roadInput.value = loc.roadName || `Corridor ${loc.geohash6}`;
      roadInput.dataset.auto = "1";
    }
    const acc = loc.accuracy_m ? ` (±${Math.round(loc.accuracy_m)}m)` : "";
    coordsEl.innerHTML = `<span>${loc.lat.toFixed(5)}, ${loc.lon.toFixed(5)}</span><span>${loc.geohash6}${acc}</span>`;
  }

  // --- Camera Capture & Client-Side Compression ---
  const dialog = document.getElementById("capture-dialog");
  const videoEl = document.getElementById("camera-video");
  const previewImg = document.getElementById("capture-preview-img");
  const fallbackEl = document.getElementById("camera-fallback-msg");
  const preflightEl = document.getElementById("preflight-banner");

  function stopCamera() {
    if (state.cameraStream) {
      state.cameraStream.getTracks().forEach((t) => t.stop());
      state.cameraStream = null;
    }
    videoEl.srcObject = null;
  }

  async function startCamera() {
    stopCamera();
    previewImg.classList.add("hidden");
    videoEl.classList.remove("hidden");
    document.getElementById("sky-guide").classList.remove("hidden");
    fallbackEl.classList.add("hidden");
    document.getElementById("snap-btn").classList.remove("hidden");
    document.getElementById("retake-btn").classList.add("hidden");

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      videoEl.classList.add("hidden");
      document.getElementById("sky-guide").classList.add("hidden");
      fallbackEl.classList.remove("hidden");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: state.facingMode },
          width: { ideal: 1280 },
          height: { ideal: 720 },
        },
        audio: false,
      });
      state.cameraStream = stream;
      videoEl.srcObject = stream;
    } catch {
      videoEl.classList.add("hidden");
      document.getElementById("sky-guide").classList.add("hidden");
      fallbackEl.classList.remove("hidden");
    }
  }

  function runPreflightBrightness(canvas) {
    const ctx = canvas.getContext("2d");
    const w = canvas.width, h = canvas.height;
    const startY = Math.floor(h * 0.30);
    const data = ctx.getImageData(0, startY, w, h - startY).data;
    let sum = 0;
    const count = data.length / 4;
    for (let i = 0; i < data.length; i += 4) {
      sum += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    }
    const meanLum = sum / Math.max(1, count);
    preflightEl.classList.remove("hidden", "warn");
    if (meanLum < 45) {
      preflightEl.classList.add("warn");
      preflightEl.textContent = `Low light detected (luminance ${Math.round(meanLum)}) — report will be tagged LOW_LIGHT_ESTIMATE.`;
    } else {
      preflightEl.textContent = `Frame ready (road luminance ${Math.round(meanLum)}). Top 30% sky zone will be cropped before DCP scoring.`;
    }
  }

  function commitCapturedCanvas(canvas, source) {
    runPreflightBrightness(canvas);
    canvas.toBlob(
      (blob) => {
        if (!blob) return;
        state.capturedBlob = blob;
        state.capturedSource = source;
        previewImg.src = URL.createObjectURL(blob);
        previewImg.classList.remove("hidden");
        videoEl.classList.add("hidden");
        fallbackEl.classList.add("hidden");
        document.getElementById("snap-btn").classList.add("hidden");
        document.getElementById("retake-btn").classList.remove("hidden");
        document.getElementById("submit-frame-btn").disabled = false;
        stopCamera();
      },
      "image/jpeg",
      0.85
    );
  }

  function resizeAndCommitImage(imgEl, source) {
    const maxW = 1280;
    const srcW = imgEl.videoWidth || imgEl.naturalWidth;
    const srcH = imgEl.videoHeight || imgEl.naturalHeight;
    if (!srcW || !srcH) return;
    const scale = Math.min(1, maxW / srcW);
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(srcW * scale);
    canvas.height = Math.round(srcH * scale);
    canvas.getContext("2d").drawImage(imgEl, 0, 0, canvas.width, canvas.height);
    commitCapturedCanvas(canvas, source);
  }

  function setPipeStep(step, status) {
    const el = document.querySelector(`.pipe-step[data-step="${step}"]`);
    if (!el) return;
    el.classList.remove("active", "done");
    if (status) el.classList.add(status);
  }

  function openCaptureModal() {
    state.capturedBlob = null;
    document.getElementById("submit-frame-btn").disabled = true;
    document.getElementById("pipeline-tracker").classList.add("hidden");
    document.getElementById("capture-status-msg").textContent = "";
    preflightEl.classList.add("hidden");
    if (!state.captureLocation) {
      const center = map.getCenter();
      state.captureLocation = state.userLocation || {
        lat: center.lat,
        lon: center.lng,
        accuracy_m: null,
        heading_deg: null,
        geohash6: encodeGeohash6(center.lat, center.lng),
        roadName: "",
      };
    }
    updateCaptureLocationUi();
    dialog.showModal();
    startCamera();
  }

  // --- Wire UI Events ---
  document.getElementById("capture-open-btn").addEventListener("click", openCaptureModal);
  document.getElementById("capture-close-btn").addEventListener("click", () => {
    stopCamera();
    dialog.close();
  });
  dialog.addEventListener("close", stopCamera);

  document.getElementById("capture-road-name").addEventListener("input", (e) => {
    e.target.dataset.auto = "0";
  });
  document.getElementById("capture-relocate-btn").addEventListener("click", () => requestGps(false));
  document.getElementById("capture-pickmap-btn").addEventListener("click", () => {
    stopCamera();
    dialog.close();
    state.pickingOnMap = true;
    document.getElementById("pick-banner").classList.remove("hidden");
    map.getContainer().style.cursor = "crosshair";
  });
  document.getElementById("pick-cancel-btn").addEventListener("click", () => {
    state.pickingOnMap = false;
    document.getElementById("pick-banner").classList.add("hidden");
    map.getContainer().style.cursor = "";
  });

  map.on("click", async (e) => {
    if (!state.pickingOnMap) return;
    state.pickingOnMap = false;
    document.getElementById("pick-banner").classList.add("hidden");
    map.getContainer().style.cursor = "";
    const { lat, lng } = e.latlng;
    const gh6 = encodeGeohash6(lat, lng);
    state.captureLocation = { lat, lon: lng, accuracy_m: null, heading_deg: null, geohash6: gh6, roadName: "" };
    document.getElementById("capture-road-name").dataset.auto = "1";
    openCaptureModal();
    const road = await reverseGeocode(lat, lng);
    if (road && state.captureLocation) {
      state.captureLocation.roadName = road;
      updateCaptureLocationUi();
    }
  });

  document.getElementById("snap-btn").addEventListener("click", () => resizeAndCommitImage(videoEl, "camera_live"));
  document.getElementById("retake-btn").addEventListener("click", () => {
    state.capturedBlob = null;
    document.getElementById("submit-frame-btn").disabled = true;
    preflightEl.classList.add("hidden");
    startCamera();
  });
  document.getElementById("switch-cam-btn").addEventListener("click", () => {
    state.facingMode = state.facingMode === "environment" ? "user" : "environment";
    startCamera();
  });
  document.getElementById("upload-file-input").addEventListener("change", (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const img = new Image();
    img.onload = () => resizeAndCommitImage(img, "file_upload");
    img.src = URL.createObjectURL(file);
  });

  // Real-time Upload + Poll until AnalyzeFunction writes exact report_id
  document.getElementById("submit-frame-btn").addEventListener("click", async () => {
    if (!state.capturedBlob) return;
    const loc = state.captureLocation || state.userLocation;
    if (!loc) return;
    const roadName = document.getElementById("capture-road-name").value.trim() || `Corridor ${loc.geohash6}`;
    const statusMsg = document.getElementById("capture-status-msg");
    const submitBtn = document.getElementById("submit-frame-btn");

    submitBtn.disabled = true;
    document.getElementById("pipeline-tracker").classList.remove("hidden");
    setPipeStep("upload", "active");
    setPipeStep("analyze", "");
    setPipeStep("done", "");

    if (!state.apiBaseUrl) {
      statusMsg.textContent = "Demo mode: simulated upload complete.";
      setPipeStep("upload", "done");
      setPipeStep("analyze", "done");
      setPipeStep("done", "done");
      setTimeout(() => dialog.close(), 900);
      return;
    }

    try {
      statusMsg.textContent = "Requesting regional S3 upload URL...";
      const presignRes = await fetch(`${state.apiBaseUrl}/presign`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          lat: loc.lat,
          lon: loc.lon,
          accuracy_m: loc.accuracy_m,
          heading_deg: loc.heading_deg,
          corridor_name: roadName,
          source: state.capturedSource,
          content_type: "image/jpeg",
        }),
      });
      if (!presignRes.ok) throw new Error(`Presign HTTP ${presignRes.status}`);
      const { upload_url, report_id } = await presignRes.json();

      statusMsg.textContent = `Uploading compressed frame (${Math.round(state.capturedBlob.size / 1024)} KB) to S3...`;
      const putRes = await fetch(upload_url, {
        method: "PUT",
        headers: { "Content-Type": "image/jpeg" },
        body: state.capturedBlob,
      });
      if (!putRes.ok) throw new Error(`S3 upload HTTP ${putRes.status}`);

      setPipeStep("upload", "done");
      setPipeStep("analyze", "active");
      statusMsg.textContent = "Waiting for containerized OpenCV DCP Lambda...";

      let foundCorridor = null;
      for (let i = 1; i <= 20; i++) {
        await new Promise((r) => setTimeout(r, 1500));
        const qs = new URLSearchParams({ lat: String(loc.lat), lon: String(loc.lon), include_all: "true" });
        const pollRes = await fetch(`${state.apiBaseUrl}/corridors?${qs.toString()}`);
        if (!pollRes.ok) continue;
        const data = await pollRes.json();
        state.corridors = data.corridors || [];
        state.neighborBboxes = data.neighbor_bboxes || [];
        renderCorridors();
        foundCorridor = state.corridors.find((c) =>
          (c.reports || []).some((rep) => rep.report_id === report_id)
        );
        if (foundCorridor) break;
        statusMsg.textContent = `Scoring in ap-south-1... (${i * 1.5}s)`;
      }

      if (foundCorridor) {
        setPipeStep("analyze", "done");
        setPipeStep("done", "done");
        statusMsg.textContent = `Scored: ${foundCorridor.bucket} (${foundCorridor.fog_score}/100) · ${formatVisibility(foundCorridor.visibility_meters_est)}`;
        setTimeout(() => {
          stopCamera();
          dialog.close();
          map.flyTo([loc.lat, loc.lon], 15, { duration: 0.7 });
          openInspector(foundCorridor);
        }, 700);
      } else {
        setPipeStep("analyze", "done");
        statusMsg.textContent = "Still processing in background — refresh in a few seconds.";
        submitBtn.disabled = false;
      }
    } catch (err) {
      statusMsg.textContent = `Upload error: ${err.message}`;
      submitBtn.disabled = false;
    }
  });

  // Topbar & rail controls
  document.getElementById("locate-btn").addEventListener("click", () => requestGps(true));
  document.getElementById("refresh-btn").addEventListener("click", () => loadCorridors());
  document.getElementById("inspector-close-btn").addEventListener("click", () => {
    state.selectedPk = null;
    document.getElementById("inspector-drawer").classList.add("hidden");
    renderCorridors();
  });

  document.querySelectorAll(".seg-btn[data-offset]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".seg-btn[data-offset]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.timeWarpMinutes = Number(btn.dataset.offset);
      renderCorridors();
    });
  });

  document.getElementById("settings-toggle-btn").addEventListener("click", (e) => {
    const panel = document.getElementById("settings-panel");
    const open = panel.classList.toggle("hidden") === false;
    e.currentTarget.setAttribute("aria-expanded", String(open));
  });
  document.getElementById("toggle-grid").addEventListener("change", (e) => {
    state.showGrid = e.target.checked;
    renderUserAndGrid();
  });
  document.getElementById("toggle-autorefresh").addEventListener("change", (e) => {
    state.autoRefresh = e.target.checked;
  });

  const apiInput = document.getElementById("api-base-input");
  apiInput.value = state.apiBaseUrl;
  document.getElementById("save-api-btn").addEventListener("click", () => {
    state.apiBaseUrl = apiInput.value.trim().replace(/\/+$/, "");
    localStorage.setItem("fogrelay_api_base", state.apiBaseUrl);
    loadCorridors();
  });

  document.getElementById("mobile-rail-btn").addEventListener("click", () => {
    document.getElementById("left-rail").classList.toggle("open");
  });

  // Live sync heartbeat (15s poll when tab is visible)
  setInterval(() => {
    if (state.lastSyncMs) {
      const s = Math.floor((Date.now() - state.lastSyncMs) / 1000);
      document.getElementById("sync-label").textContent = s < 60 ? `${s}s` : `${Math.floor(s / 60)}m`;
    }
  }, 1000);

  setInterval(() => {
    if (state.autoRefresh && !document.hidden && !dialog.open) {
      loadCorridors();
    }
  }, 15000);

  // Boot
  loadCorridors();
  requestGps(false);
})();
