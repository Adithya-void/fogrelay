(() => {
  const BUCKET_COLORS = {
    CLEAR: "#22c55e",
    HAZE: "#f59e0b",
    MODERATE: "#f97316",
    DENSE_FOG: "#ef4444",
  };
  const STALE_SLATE = "#94a3b8";

  const DEFAULT_API_BASE = "https://d7y43adgij.execute-api.ap-south-1.amazonaws.com";
  const DEFAULT_CENTER = [12.905, 77.615];
  const HALF_LIFE_MINUTES = 25;
  const BASE32 = "0123456789bcdefghjkmnpqrstuvwxyz";

  const CORRIDOR_LABELS = {
    tdr1p4: "Electronic City Elevated Expy",
    tdr1hr: "NICE Road South Corridor",
    tdr4y2: "Kempegowda Airport Rd (NH44)",
  };

  const ROUTE_PRESETS = [
    { key: "gps", label: "My GPS" },
    { key: "12.8452,77.6602", label: "Electronic City" },
    { key: "12.8756,77.5415", label: "NICE Road South" },
    { key: "13.1420,77.6190", label: "Airport Rd NH44" },
    { key: "12.7973,77.7072", label: "Chandapura" },
  ];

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
    selectedReportSk: null,
    weatherCache: {},
    userLocation: null,
    captureLocation: null,
    capturedBlob: null,
    capturedSource: "camera_live",
    facingMode: "environment",
    cameraStream: null,
    pickingOnMap: false,
    showGrid: true,
    autoRefresh: true,
    lastSyncMs: 0,
  };

  // --- Color diminishing utilities for dramatic Time-Warp visual decay ---
  function hexToRgb(hex) {
    const clean = hex.replace("#", "");
    return [
      parseInt(clean.slice(0, 2), 16),
      parseInt(clean.slice(2, 4), 16),
      parseInt(clean.slice(4, 6), 16),
    ];
  }

  function blendHex(hexA, hexB, amount) {
    const t = Math.max(0, Math.min(1, amount));
    const [r1, g1, b1] = hexToRgb(hexA);
    const [r2, g2, b2] = hexToRgb(hexB);
    return `rgb(${Math.round(r1 + (r2 - r1) * t)}, ${Math.round(g1 + (g2 - g1) * t)}, ${Math.round(b1 + (b2 - b1) * t)})`;
  }

  function computeDecayVisuals(baseConf, bucket, offsetMin) {
    const decay = Math.pow(0.5, offsetMin / HALF_LIFE_MINUTES);
    const confidence = Math.max(0.25, Math.min(1.0, Number((baseConf * decay).toFixed(3))));
    const baseHex = BUCKET_COLORS[bucket] || "#171b26";
    // Diminish color saturation & alpha sharply as Time-Warp increases
    const fadeAmount = offsetMin === 0 ? 0 : Math.min(0.90, 1.0 - Math.pow(decay, 1.35));
    const displayColor = blendHex(baseHex, STALE_SLATE, fadeAmount);
    const fillOpacity = offsetMin === 0 ? Math.max(0.32, confidence) : Math.max(0.14, confidence * decay * 1.15);
    const strokeOpacity = offsetMin === 0 ? 1.0 : Math.max(0.28, decay * 1.05);
    const swatchFilter = `saturate(${(1 - fadeAmount * 0.88).toFixed(2)}) opacity(${(Math.max(0.36, 1 - fadeAmount * 0.62)).toFixed(2)})`;
    return { decay, confidence, displayColor, fillOpacity, strokeOpacity, fadeAmount, swatchFilter };
  }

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
    if (m >= 1000) return `~${(m / 1000).toFixed(1)}km`;
    return `~${Math.round(m)}m`;
  }

  function timeAgo(epochSec) {
    const diff = Math.max(0, Math.floor(Date.now() / 1000) - Number(epochSec || 0));
    if (diff < 60) return `${diff}s ago`;
    if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
    return `${Math.floor(diff / 3600)}h ago`;
  }

  function haversineKm(lat1, lon1, lat2, lon2) {
    const r = 6371;
    const p1 = (lat1 * Math.PI) / 180;
    const p2 = (lat2 * Math.PI) / 180;
    const dp = ((lat2 - lat1) * Math.PI) / 180;
    const dl = ((lon2 - lon1) * Math.PI) / 180;
    const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
    return 2 * r * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  function pointToSegmentKm(px, py, ax, ay, bx, by) {
    const cosLat = Math.cos((px * Math.PI) / 180);
    const dx = (bx - ax) * cosLat;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    let t = 0;
    if (lenSq > 0) {
      t = (((px - ax) * cosLat) * dx + (py - ay) * dy) / lenSq;
      t = Math.max(0, Math.min(1, t));
    }
    const cx = ax + (bx - ax) * t;
    const cy = ay + (by - ay) * t;
    return haversineKm(px, py, cx, cy);
  }

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // --- Map Setup ---
  const map = L.map("map", { zoomControl: false }).setView(DEFAULT_CENTER, 11);
  L.control.zoom({ position: "topright" }).addTo(map);
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: "&copy; OpenStreetMap contributors",
  }).addTo(map);

  const gridLayer = L.layerGroup().addTo(map);
  const routeLayer = L.layerGroup().addTo(map);
  const cellLayer = L.layerGroup().addTo(map);
  const markerLayer = L.layerGroup().addTo(map);
  const userLayer = L.layerGroup().addTo(map);

  // --- Open-Meteo Live Dew-Point Cross-Check (zero API key) ---
  async function fetchWeather(gh6, lat, lon) {
    if (state.weatherCache[gh6]) return state.weatherCache[gh6];
    try {
      const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,relative_humidity_2m,dew_point_2m`;
      const res = await fetch(url);
      if (!res.ok) return null;
      const d = await res.json();
      const cur = d.current || {};
      const temp = Number(cur.temperature_2m);
      const rh = Number(cur.relative_humidity_2m);
      const dew = Number(cur.dew_point_2m);
      const spread = Number((temp - dew).toFixed(1));
      const payload = { temp, rh, dew, spread };
      state.weatherCache[gh6] = payload;
      return payload;
    } catch {
      return null;
    }
  }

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

  // --- Split Comparison Slider ---
  function createSplitCompareHtml(rawUrl, claheUrl, idPrefix) {
    return `
      <div class="split-compare" data-split="${escapeHtml(idPrefix)}">
        <img src="${escapeHtml(claheUrl)}" alt="Enhanced visibility preview" />
        <div class="split-overlay">
          <img src="${escapeHtml(rawUrl)}" alt="Raw camera frame" />
        </div>
        <div class="split-handle"></div>
        <span class="split-label left">Raw</span>
        <span class="split-label right">Enhanced</span>
      </div>
      <input type="range" min="0" max="100" value="50" class="sr-range" aria-label="Raw vs Enhanced comparison slider" />
    `;
  }

  function wireSplitCompare(container) {
    const box = container.querySelector(".split-compare");
    const overlay = container.querySelector(".split-overlay");
    const handle = container.querySelector(".split-handle");
    const range = container.querySelector(".sr-range");
    if (!box || !overlay || !handle || !range) return;

    const applyPct = (pct) => {
      const c = Math.max(0, Math.min(100, pct));
      overlay.style.clipPath = `inset(0 ${100 - c}% 0 0)`;
      handle.style.left = `${c}%`;
      range.value = String(Math.round(c));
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
    box.addEventListener("pointermove", (e) => { if (dragging) setFromClientX(e.clientX); });
    box.addEventListener("pointerup", () => { dragging = false; });
    box.addEventListener("pointercancel", () => { dragging = false; });
    range.addEventListener("input", (e) => applyPct(Number(e.target.value)));
  }

  function renderDecaySvg(baseConf, activeOffset) {
    const w = 336, h = 82, padX = 22, padY = 12;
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
        <svg viewBox="0 0 ${w} ${h}" width="100%" height="${h}" role="img" aria-label="25-minute exponential confidence decay curve">
          <line x1="${padX}" y1="${h - padY}" x2="${w - padX}" y2="${h - padY}" stroke="#c2c8d5" stroke-width="1" />
          <polyline fill="none" stroke="#171b26" stroke-width="2" points="${pts.join(" ")}" />
          <line x1="${cx}" y1="${padY}" x2="${cx}" y2="${h - padY}" stroke="#2749e3" stroke-dasharray="3 3" stroke-width="1.5" />
          <rect x="${cx - 4}" y="${cy - 4}" width="8" height="8" fill="#f2b705" stroke="#171b26" stroke-width="2" />
          <text x="${padX}" y="${h - 1}" font-size="9" fill="#565f73" font-family="Chivo Mono">0m</text>
          <text x="${w / 2 - 10}" y="${h - 1}" font-size="9" fill="#565f73" font-family="Chivo Mono">30m</text>
          <text x="${w - padX - 20}" y="${h - 1}" font-size="9" fill="#565f73" font-family="Chivo Mono">60m</text>
          <text x="${Math.min(w - 50, Math.max(padX, cx - 14))}" y="${Math.max(10, cy - 8)}" font-size="10" font-weight="800" fill="#171b26" font-family="Chivo Mono">${Math.round(curVal * 100)}%</text>
        </svg>
      </div>
    `;
  }

  function renderUserAndGrid() {
    userLayer.clearLayers();
    gridLayer.clearLayers();

    if (state.userLocation) {
      const { lat, lon, accuracy_m } = state.userLocation;
      if (accuracy_m && accuracy_m < 2000) {
        L.circle([lat, lon], {
          radius: accuracy_m,
          color: "#2749e3",
          weight: 1.5,
          fillColor: "#2749e3",
          fillOpacity: 0.08,
        }).addTo(userLayer);
      }
      L.circleMarker([lat, lon], {
        radius: 7,
        color: "#ffffff",
        weight: 2.5,
        fillColor: "#2749e3",
        fillOpacity: 1,
      }).bindTooltip("Your GPS", { direction: "top" }).addTo(userLayer);
    }

    if (state.showGrid && state.neighborBboxes.length) {
      state.neighborBboxes.forEach((cell) => {
        const [s, w, n, e] = cell.bbox;
        L.rectangle([[s, w], [n, e]], {
          color: cell.is_center ? "#2749e3" : "#565f73",
          weight: cell.is_center ? 2 : 1,
          dashArray: cell.is_center ? null : "4 4",
          fillColor: cell.is_center ? "#2749e3" : "transparent",
          fillOpacity: cell.is_center ? 0.07 : 0,
          interactive: false,
        }).addTo(gridLayer);
      });
    }
  }

  function renderPopupHtml(corridor, vis) {
    const rep = (corridor.reports && corridor.reports[0]) || {};
    const confPct = Math.round(vis.confidence * 100);
    return `
      <div class="popup-card">
        <h4>${escapeHtml(resolveCorridorName(corridor))}</h4>
        <div class="popup-badges">
          <span class="tag tag-${corridor.bucket}">${corridor.bucket} ${corridor.fog_score}/100</span>
          <span class="tag tag-ink">${confPct}% conf</span>
          <span class="tag tag-ink">${formatVisibility(corridor.visibility_meters_est)}</span>
        </div>
        ${createSplitCompareHtml(rep.raw_url || "", rep.clahe_url || "", `pop-${corridor.geohash6}`)}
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

  function setTimeWarp(offsetMin) {
    state.timeWarpMinutes = offsetMin;
    document.querySelectorAll(".warp-btn[data-offset]").forEach((b) => {
      b.classList.toggle("active", Number(b.dataset.offset) === offsetMin);
    });
    const status = document.getElementById("warp-status");
    if (status) status.textContent = offsetMin ? `Preview +${offsetMin}m` : "Live";
    renderCorridors();
  }

  async function openInspector(rawCorridor) {
    const switchingCell = state.selectedPk !== rawCorridor.pk;
    state.selectedPk = rawCorridor.pk;
    const reports = rawCorridor.reports || [];
    if (switchingCell || !reports.some((r) => r.SK === state.selectedReportSk)) {
      state.selectedReportSk = reports[0] ? reports[0].SK : null;
    }
    const activeRep = reports.find((r) => r.SK === state.selectedReportSk) || reports[0] || {};
    const vis = computeDecayVisuals(rawCorridor.confidence, rawCorridor.bucket, state.timeWarpMinutes);

    const isSeed = activeRep.source === "synthetic_seed";
    document.getElementById("inspector-provenance").innerHTML = `
      <span class="tag ${isSeed ? "tag-ink" : "tag-cobalt"}">${isSeed ? "Seed" : escapeHtml(activeRep.source || "Live")}</span>
      <span class="tag tag-${activeRep.bucket || rawCorridor.bucket}">${escapeHtml(activeRep.bucket || rawCorridor.bucket)}</span>
      ${rawCorridor.conflict_flag ? '<span class="tag tag-amber">Conflict</span>' : ""}
      ${activeRep.low_light ? '<span class="tag tag-amber">Low light</span>' : ""}
      ${state.timeWarpMinutes >= 30 ? `<span class="tag tag-ink">Stale +${state.timeWarpMinutes}m</span>` : ""}
    `;
    document.getElementById("inspector-title").textContent = resolveCorridorName(rawCorridor);
    document.getElementById("inspector-coords").innerHTML = `
      <span>${Number(activeRep.lat ?? rawCorridor.lat).toFixed(5)}, ${Number(activeRep.lon ?? rawCorridor.lon).toFixed(5)}</span>
      <span>${escapeHtml(rawCorridor.geohash6)}</span>
      <span>${timeAgo(activeRep.epoch || rawCorridor.latest_epoch)}</span>
    `;

    const tdPct = activeRep.transmission_pct ?? rawCorridor.transmission_pct ?? 0;
    const cPct = activeRep.contrast_loss_pct ?? rawCorridor.contrast_loss_pct ?? 0;
    const bPct = activeRep.blur_loss_pct ?? rawCorridor.blur_loss_pct ?? 0;

    const timelineHtml = reports.length > 1
      ? `
        <div class="section-block">
          <h3>Cell report timeline (${reports.length})</h3>
          <div class="timeline-strip">
            ${reports.map((r) => `
              <button type="button" class="tl-item${r.SK === activeRep.SK ? " active" : ""}" data-sk="${escapeHtml(r.SK)}">
                <img src="${escapeHtml(r.raw_url || "")}" alt="Report thumbnail" />
                <div class="tl-meta">
                  <strong>${r.fog_score}/100</strong> ${escapeHtml(r.bucket)}<br/>
                  <span>${timeAgo(r.epoch)}</span>
                </div>
              </button>
            `).join("")}
          </div>
        </div>
      `
      : "";

    const body = document.getElementById("inspector-body");
    body.innerHTML = `
      <div class="section-block">
        <h3>Raw vs Enhanced frame</h3>
        ${createSplitCompareHtml(activeRep.raw_url || "", activeRep.clahe_url || "", `insp-${rawCorridor.geohash6}`)}
      </div>

      ${timelineHtml}

      <div class="plate-grid">
        <div class="plate-cell">
          <span class="p-lbl">Fog score</span>
          <span class="p-val">${activeRep.fog_score ?? rawCorridor.fog_score}/100</span>
          <span class="p-sub">${escapeHtml(activeRep.bucket || rawCorridor.bucket)}</span>
        </div>
        <div class="plate-cell">
          <span class="p-lbl">Est. visibility</span>
          <span class="p-val">${formatVisibility(activeRep.visibility_meters_est ?? rawCorridor.visibility_meters_est)}</span>
          <span class="p-sub">DCP single-frame est.</span>
        </div>
        <div class="plate-cell">
          <span class="p-lbl">Advisory speed</span>
          <span class="p-val" style="font-size:14px">${escapeHtml(rawCorridor.advisory_speed_kmh || "Normal")}</span>
          <span class="p-sub">Indicative</span>
        </div>
        <div class="plate-cell">
          <span class="p-lbl">Confidence</span>
          <span class="p-val">${Math.round(vis.confidence * 100)}%</span>
          <span class="p-sub">${state.timeWarpMinutes ? `+${state.timeWarpMinutes}m preview` : "Current"}</span>
        </div>
      </div>

      <div class="section-block">
        <h3>Live weather cross-check (Open-Meteo)</h3>
        <div id="weather-slot" class="weather-box">
          <span class="meta-text">Loading live humidity and dew-point spread...</span>
        </div>
      </div>

      <div class="section-block">
        <h3>CV signal breakdown</h3>
        <div class="signal-row">
          <div class="signal-head"><span>DCP transmission (55%)</span><span>${tdPct}%</span></div>
          <div class="bar-track"><div class="bar-fill" style="width:${tdPct}%"></div></div>
        </div>
        <div class="signal-row">
          <div class="signal-head"><span>RMS contrast loss (25%)</span><span>${cPct}%</span></div>
          <div class="bar-track"><div class="bar-fill" style="width:${cPct}%"></div></div>
        </div>
        <div class="signal-row">
          <div class="signal-head"><span>Laplacian blur loss (20%)</span><span>${bPct}%</span></div>
          <div class="bar-track"><div class="bar-fill" style="width:${bPct}%"></div></div>
        </div>
      </div>

      <div class="section-block">
        <h3>25m exponential decay curve</h3>
        ${renderDecaySvg(rawCorridor.confidence, state.timeWarpMinutes)}
        <div class="warp-cells" style="margin-top:8px;margin-bottom:0;">
          ${[0, 15, 30, 60].map((o) => `
            <button type="button" class="warp-btn${state.timeWarpMinutes === o ? " active" : ""}" data-insp-offset="${o}">${o === 0 ? "Now" : `+${o}m`}</button>
          `).join("")}
        </div>
      </div>

      <div class="section-block">
        <h3>Verify and share</h3>
        <div class="vote-row">
          <button type="button" class="vote-btn confirm" data-vote="confirm" data-pk="${escapeHtml(rawCorridor.pk)}" data-sk="${escapeHtml(activeRep.SK || "")}">
            Still foggy (${activeRep.votes_confirm || 0})
          </button>
          <button type="button" class="vote-btn clear" data-vote="clear" data-pk="${escapeHtml(rawCorridor.pk)}" data-sk="${escapeHtml(activeRep.SK || "")}">
            Cleared up (${activeRep.votes_clear || 0})
          </button>
        </div>
        <button type="button" id="copy-alert-btn" class="share-btn">
          Copy alert for WhatsApp
        </button>
      </div>
    `;

    wireSplitCompare(body);
    body.querySelectorAll(".tl-item").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.selectedReportSk = btn.dataset.sk;
        openInspector(rawCorridor);
      });
    });
    body.querySelectorAll("[data-insp-offset]").forEach((btn) => {
      btn.addEventListener("click", () => setTimeWarp(Number(btn.dataset.inspOffset)));
    });
    body.querySelectorAll(".vote-btn").forEach((btn) => {
      btn.addEventListener("click", () => submitVote(btn.dataset.pk, btn.dataset.sk, btn.dataset.vote));
    });
    const copyBtn = document.getElementById("copy-alert-btn");
    copyBtn.addEventListener("click", async () => {
      const msg = `FogRelay Alert: ${resolveCorridorName(rawCorridor)} (${rawCorridor.geohash6}) | ${rawCorridor.fog_score}/100 ${rawCorridor.bucket} | Est. vis ${formatVisibility(rawCorridor.visibility_meters_est)} | Advisory: ${rawCorridor.advisory_speed_kmh || "Normal"}`;
      try {
        await navigator.clipboard.writeText(msg);
        copyBtn.textContent = "Copied alert to clipboard";
      } catch {
        copyBtn.textContent = msg;
      }
      setTimeout(() => { copyBtn.textContent = "Copy alert for WhatsApp"; }, 2200);
    });

    document.getElementById("inspector-drawer").classList.remove("hidden");

    // Populate live Open-Meteo weather asynchronously
    const w = await fetchWeather(rawCorridor.geohash6, rawCorridor.lat, rawCorridor.lon);
    const wSlot = document.getElementById("weather-slot");
    if (!wSlot || state.selectedPk !== rawCorridor.pk) return;
    if (!w) {
      wSlot.innerHTML = `<span class="meta-text">Weather feed temporarily unavailable</span>`;
      return;
    }
    const isFogFavorable = w.spread <= 2.5 || w.rh >= 90;
    const isMistPossible = w.spread <= 5.0 || w.rh >= 78;
    const verdict = isFogFavorable
      ? `Physics match: fog-favorable air (T-Td ${w.spread}C)`
      : isMistPossible
      ? `Mist possible (T-Td ${w.spread}C, RH ${w.rh}%)`
      : `Dry air (T-Td ${w.spread}C): check glare or haze`;
    wSlot.innerHTML = `
      <div class="weather-stats">
        <div><span class="w-lbl">Temp</span><span class="w-val">${w.temp}C</span></div>
        <div><span class="w-lbl">Humidity</span><span class="w-val">${w.rh}%</span></div>
        <div><span class="w-lbl">Dew spread</span><span class="w-val">${w.spread}C</span></div>
      </div>
      <div class="weather-verdict${isFogFavorable ? " match" : ""}">${escapeHtml(verdict)}</div>
    `;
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
      const vis = computeDecayVisuals(rawCorridor.confidence, rawCorridor.bucket, state.timeWarpMinutes);
      if (rawCorridor.bucket === "DENSE_FOG") denseCount++;
      if (rawCorridor.visibility_meters_est && rawCorridor.visibility_meters_est < minVis) {
        minVis = rawCorridor.visibility_meters_est;
      }

      // Square-framed geohash6 polygon with dramatic color diminish on Time-Warp
      if (Array.isArray(rawCorridor.cell_bbox) && rawCorridor.cell_bbox.length === 4) {
        const [s, w, n, e] = rawCorridor.cell_bbox;
        L.rectangle([[s, w], [n, e]], {
          color: vis.displayColor,
          weight: state.timeWarpMinutes >= 30 ? 1.5 : 2,
          dashArray: state.timeWarpMinutes >= 30 ? "5 4" : null,
          opacity: vis.strokeOpacity,
          fillColor: vis.displayColor,
          fillOpacity: vis.fillOpacity * 0.36,
        }).addTo(cellLayer);
      }

      // Map marker visibly washes out in BOTH color and opacity when Time-Warp increases
      const marker = L.circleMarker([rawCorridor.lat, rawCorridor.lon], {
        radius: 11,
        color: state.timeWarpMinutes >= 60 ? "#94a3b8" : state.timeWarpMinutes >= 30 ? "#565f73" : "#171b26",
        weight: state.timeWarpMinutes >= 60 ? 1.5 : 2,
        opacity: vis.strokeOpacity,
        fillColor: vis.displayColor,
        fillOpacity: vis.fillOpacity,
      });

      marker.bindPopup(renderPopupHtml(rawCorridor, vis), { maxWidth: 300 });
      marker.on("popupopen", (ev) => {
        const el = ev.popup.getElement();
        wireSplitCompare(el);
        el.querySelectorAll(".vote-btn").forEach((btn) => {
          btn.addEventListener("click", () => submitVote(btn.dataset.pk, btn.dataset.sk, btn.dataset.vote));
        });
      });
      marker.on("click", () => openInspector(rawCorridor));
      marker.addTo(markerLayer);

      const isSelected = state.selectedPk === rawCorridor.pk;
      const row = document.createElement("button");
      row.type = "button";
      row.className = `corridor-row${isSelected ? " selected" : ""}`;
      row.innerHTML = `
        <span class="row-swatch" style="background:${BUCKET_COLORS[rawCorridor.bucket]};filter:${vis.swatchFilter};"></span>
        <div class="row-main">
          <div class="row-name">${escapeHtml(resolveCorridorName(rawCorridor))}</div>
          <div class="row-meta">
            <span>${rawCorridor.bucket}</span>
            <span>${Math.round(vis.confidence * 100)}%</span>
            <span>${formatVisibility(rawCorridor.visibility_meters_est)}</span>
            ${rawCorridor.distance_km !== undefined ? `<span>${rawCorridor.distance_km}km</span>` : ""}
            ${rawCorridor.report_count > 1 ? `<span>${rawCorridor.report_count} imgs</span>` : ""}
            ${state.timeWarpMinutes >= 30 ? `<span class="stale-badge">Stale</span>` : ""}
          </div>
        </div>
        <div class="score-plate" style="opacity:${Math.max(0.45, 1 - vis.fadeAmount * 0.55).toFixed(2)};">
          <span class="sp-num">${rawCorridor.fog_score}</span>
          <span class="sp-lbl">/100</span>
        </div>
      `;
      row.addEventListener("click", () => {
        map.flyTo([rawCorridor.lat, rawCorridor.lon], Math.max(map.getZoom(), 13), { duration: 0.5 });
        openInspector(rawCorridor);
        document.getElementById("left-board").classList.remove("open");
      });
      listEl.appendChild(row);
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

  function populateRouteDropdowns() {
    const fromSel = document.getElementById("route-from");
    const toSel = document.getElementById("route-to");
    fromSel.innerHTML = ROUTE_PRESETS.map((p) => `<option value="${p.key}">${escapeHtml(p.label)}</option>`).join("");
    toSel.innerHTML = ROUTE_PRESETS.filter((p) => p.key !== "gps").map((p) => `<option value="${p.key}">${escapeHtml(p.label)}</option>`).join("");
    toSel.selectedIndex = 0;
  }

  function parsePresetPoint(val) {
    if (val === "gps") {
      if (state.userLocation) return [state.userLocation.lat, state.userLocation.lon];
      return [12.7973, 77.7072];
    }
    const [la, lo] = val.split(",").map(Number);
    return [la, lo];
  }

  function runRouteCheck() {
    routeLayer.clearLayers();
    const a = parsePresetPoint(document.getElementById("route-from").value);
    const b = parsePresetPoint(document.getElementById("route-to").value);

    const hits = state.corridors.filter((c) => pointToSegmentKm(c.lat, c.lon, a[0], a[1], b[0], b[1]) <= 3.5);
    const worst = hits.reduce((acc, c) => (!acc || c.fog_score > acc.fog_score ? c : acc), null);

    L.polyline([a, b], {
      color: worst && worst.fog_score >= 50 ? "#ef4444" : "#2749e3",
      weight: 4,
      dashArray: "8 6",
    }).addTo(routeLayer);
    L.circleMarker(a, { radius: 6, color: "#171b26", weight: 2, fillColor: "#2749e3", fillOpacity: 1 }).addTo(routeLayer);
    L.circleMarker(b, { radius: 6, color: "#171b26", weight: 2, fillColor: "#f2b705", fillOpacity: 1 }).addTo(routeLayer);
    map.fitBounds([a, b], { padding: [56, 56] });

    const resEl = document.getElementById("route-result");
    resEl.classList.remove("hidden");
    document.getElementById("route-clear-btn").classList.remove("hidden");
    if (!worst) {
      resEl.innerHTML = `<strong>ROUTE CLEAR:</strong> no reported fog cells within 3.5km of line.`;
    } else {
      resEl.innerHTML = `<strong>${worst.bucket} (${worst.fog_score}/100)</strong> on ${escapeHtml(resolveCorridorName(worst))}. Min vis ${formatVisibility(worst.visibility_meters_est)}. Advisory: ${escapeHtml(worst.advisory_speed_kmh || "Normal")}.`;
    }
  }

  function updateModeBadge() {
    const b = document.getElementById("mode-badge");
    if (state.apiBaseUrl) {
      b.textContent = "Live";
      b.className = "live-plate";
    } else {
      b.textContent = "Demo";
      b.className = "live-plate demo";
    }
  }

  async function loadCorridors() {
    updateModeBadge();
    if (!state.apiBaseUrl) return null;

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
      console.warn("Corridor load error:", err);
      return null;
    }
  }

  async function submitVote(pk, sk, vote) {
    if (!state.apiBaseUrl) return;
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
    if (fly) map.flyTo([lat, lon], 13, { duration: 0.5 });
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
      document.getElementById("gps-label").textContent = "GPS off";
      return;
    }
    document.getElementById("gps-label").textContent = "Locating...";
    navigator.geolocation.getCurrentPosition(
      (pos) => setActiveLocation(pos.coords.latitude, pos.coords.longitude, pos.coords.accuracy, pos.coords.heading, fly),
      () => { document.getElementById("gps-label").textContent = "Locate GPS"; },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 15000 }
    );
  }

  function updateCaptureLocationUi() {
    const loc = state.captureLocation || state.userLocation;
    const roadInput = document.getElementById("capture-road-name");
    const coordsEl = document.getElementById("capture-coords-label");
    if (!loc) {
      coordsEl.textContent = "No GPS fix yet";
      return;
    }
    if (!roadInput.value || roadInput.dataset.auto === "1") {
      roadInput.value = loc.roadName || `Corridor ${loc.geohash6}`;
      roadInput.dataset.auto = "1";
    }
    const acc = loc.accuracy_m ? ` (+-${Math.round(loc.accuracy_m)}m)` : "";
    coordsEl.innerHTML = `<span>${loc.lat.toFixed(5)}, ${loc.lon.toFixed(5)}</span><span>${loc.geohash6}${acc}</span>`;
  }

  // --- Camera Capture ---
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
        video: { facingMode: { ideal: state.facingMode }, width: { ideal: 1280 }, height: { ideal: 720 } },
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
    const startY = Math.floor(canvas.height * 0.30);
    const data = ctx.getImageData(0, startY, canvas.width, canvas.height - startY).data;
    let sum = 0;
    for (let i = 0; i < data.length; i += 4) {
      sum += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    }
    const meanLum = sum / Math.max(1, data.length / 4);
    preflightEl.classList.remove("hidden", "warn");
    if (meanLum < 45) {
      preflightEl.classList.add("warn");
      preflightEl.textContent = `Low light (${Math.round(meanLum)}): will flag LOW_LIGHT_ESTIMATE.`;
    } else {
      preflightEl.textContent = `Ready (road luminance ${Math.round(meanLum)}). Top 30% sky cropped before DCP.`;
    }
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
      const c = map.getCenter();
      state.captureLocation = state.userLocation || {
        lat: c.lat, lon: c.lng, accuracy_m: null, heading_deg: null, geohash6: encodeGeohash6(c.lat, c.lng), roadName: "",
      };
    }
    updateCaptureLocationUi();
    dialog.showModal();
    startCamera();
  }

  // --- Wire Events ---
  populateRouteDropdowns();
  document.getElementById("route-check-btn").addEventListener("click", runRouteCheck);
  document.getElementById("route-clear-btn").addEventListener("click", () => {
    routeLayer.clearLayers();
    document.getElementById("route-result").classList.add("hidden");
    document.getElementById("route-clear-btn").classList.add("hidden");
  });

  document.querySelectorAll(".warp-btn[data-offset]").forEach((btn) => {
    btn.addEventListener("click", () => setTimeWarp(Number(btn.dataset.offset)));
  });

  document.getElementById("locate-btn").addEventListener("click", () => requestGps(true));
  document.getElementById("refresh-btn").addEventListener("click", () => loadCorridors());
  document.getElementById("inspector-close-btn").addEventListener("click", () => {
    state.selectedPk = null;
    document.getElementById("inspector-drawer").classList.add("hidden");
    renderCorridors();
  });

  document.getElementById("settings-toggle-btn").addEventListener("click", (e) => {
    const p = document.getElementById("settings-panel");
    const open = p.classList.toggle("hidden") === false;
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

  document.getElementById("mobile-board-btn").addEventListener("click", () => {
    document.getElementById("left-board").classList.toggle("open");
  });

  document.getElementById("capture-open-btn").addEventListener("click", openCaptureModal);
  document.getElementById("capture-close-btn").addEventListener("click", () => { stopCamera(); dialog.close(); });
  dialog.addEventListener("close", stopCamera);
  document.getElementById("capture-road-name").addEventListener("input", (e) => { e.target.dataset.auto = "0"; });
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

  document.getElementById("submit-frame-btn").addEventListener("click", async () => {
    if (!state.capturedBlob) return;
    const loc = state.captureLocation || state.userLocation;
    if (!loc || !state.apiBaseUrl) return;
    const roadName = document.getElementById("capture-road-name").value.trim() || `Corridor ${loc.geohash6}`;
    const statusMsg = document.getElementById("capture-status-msg");
    const submitBtn = document.getElementById("submit-frame-btn");

    submitBtn.disabled = true;
    document.getElementById("pipeline-tracker").classList.remove("hidden");
    setPipeStep("upload", "active");
    setPipeStep("analyze", "");
    setPipeStep("done", "");

    try {
      statusMsg.textContent = "Requesting S3 upload URL...";
      const pRes = await fetch(`${state.apiBaseUrl}/presign`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          lat: loc.lat, lon: loc.lon, accuracy_m: loc.accuracy_m, heading_deg: loc.heading_deg,
          corridor_name: roadName, source: state.capturedSource, content_type: "image/jpeg",
        }),
      });
      if (!pRes.ok) throw new Error(`Presign HTTP ${pRes.status}`);
      const { upload_url, report_id } = await pRes.json();

      statusMsg.textContent = `Uploading (${Math.round(state.capturedBlob.size / 1024)}KB)...`;
      const putRes = await fetch(upload_url, {
        method: "PUT",
        headers: { "Content-Type": "image/jpeg" },
        body: state.capturedBlob,
      });
      if (!putRes.ok) throw new Error(`S3 HTTP ${putRes.status}`);

      setPipeStep("upload", "done");
      setPipeStep("analyze", "active");
      statusMsg.textContent = "Running OpenCV DCP Lambda...";

      let found = null;
      for (let i = 1; i <= 20; i++) {
        await new Promise((r) => setTimeout(r, 1500));
        const qs = new URLSearchParams({ lat: String(loc.lat), lon: String(loc.lon), include_all: "true" });
        const pollRes = await fetch(`${state.apiBaseUrl}/corridors?${qs.toString()}`);
        if (!pollRes.ok) continue;
        const data = await pollRes.json();
        state.corridors = data.corridors || [];
        state.neighborBboxes = data.neighbor_bboxes || [];
        renderCorridors();
        found = state.corridors.find((c) => (c.reports || []).some((rep) => rep.report_id === report_id));
        if (found) break;
        statusMsg.textContent = `Scoring in ap-south-1... (${i * 1.5}s)`;
      }

      if (found) {
        setPipeStep("analyze", "done");
        setPipeStep("done", "done");
        statusMsg.textContent = `${found.bucket} ${found.fog_score}/100 (${formatVisibility(found.visibility_meters_est)})`;
        setTimeout(() => {
          stopCamera();
          dialog.close();
          map.flyTo([loc.lat, loc.lon], 14, { duration: 0.6 });
          openInspector(found);
        }, 650);
      } else {
        setPipeStep("analyze", "done");
        statusMsg.textContent = "Still scoring in background. Refresh shortly.";
        submitBtn.disabled = false;
      }
    } catch (err) {
      statusMsg.textContent = `Upload error: ${err.message}`;
      submitBtn.disabled = false;
    }
  });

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

  loadCorridors();
  requestGps(false);
})();
