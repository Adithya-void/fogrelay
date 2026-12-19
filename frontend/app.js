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

  const CORRIDOR_LABELS = {
    tdr1p4: "Electronic City Elevated Expy (Hosur Rd)",
    tdr1hr: "NICE Road South Corridor",
    tdr4y2: "Kempegowda Airport Rd (Yelahanka)",
  };

  function resolveCorridorName(corridor) {
    const gh = corridor.geohash6 || "";
    const rawName = corridor.corridor_name || "";
    if (CORRIDOR_LABELS[gh] && (!rawName || rawName === `Corridor ${gh}` || rawName.startsWith("CELL#"))) {
      return CORRIDOR_LABELS[gh];
    }
    return rawName || CORRIDOR_LABELS[gh] || `Corridor ${gh}`;
  }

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
    markersLayer: null,
  };

  function makeSyntheticPreviewPair(bucket) {
    const createFrame = (enhanced) => {
      const canvas = document.createElement("canvas");
      canvas.width = 320;
      canvas.height = 180;
      const ctx = canvas.getContext("2d");

      const hazeAlpha =
        bucket === "DENSE_FOG" ? 0.72 : bucket === "MODERATE" ? 0.5 : bucket === "HAZE" ? 0.28 : 0.08;

      // Sky + road horizon
      ctx.fillStyle = enhanced ? "#334155" : "#64748b";
      ctx.fillRect(0, 0, 320, 62);
      ctx.fillStyle = enhanced ? "#1e293b" : "#334155";
      ctx.fillRect(0, 62, 320, 118);

      // Highway lane markings
      ctx.strokeStyle = enhanced ? "#facc15" : "#cbd5e1";
      ctx.lineWidth = 4;
      ctx.setLineDash([14, 10]);
      ctx.beginPath();
      ctx.moveTo(160, 72);
      ctx.lineTo(160, 178);
      ctx.stroke();

      // Tail lights ahead
      ctx.fillStyle = "#ef4444";
      ctx.beginPath();
      ctx.arc(135, 95, enhanced ? 5 : 7, 0, Math.PI * 2);
      ctx.arc(185, 95, enhanced ? 5 : 7, 0, Math.PI * 2);
      ctx.fill();

      // Fog veil (reduced when CLAHE-enhanced)
      const veil = enhanced ? hazeAlpha * 0.35 : hazeAlpha;
      ctx.fillStyle = `rgba(226, 232, 240, ${veil})`;
      ctx.fillRect(0, 0, 320, 180);

      return canvas.toDataURL("image/jpeg", 0.86);
    };

    return { raw: createFrame(false), clahe: createFrame(true) };
  }

  function buildDemoCorridors(nowEpoch) {
    const densePair = makeSyntheticPreviewPair("DENSE_FOG");
    const modPair = makeSyntheticPreviewPair("MODERATE");
    const clearPair = makeSyntheticPreviewPair("CLEAR");

    return [
      {
        pk: "CELL#tdr1wy",
        geohash6: "tdr1wy",
        corridor_name: "Electronic City Elevated Expy (Hosur Rd)",
        lat: 12.8452,
        lon: 77.6602,
        fog_score: 81,
        bucket: "DENSE_FOG",
        confidence: 0.94,
        conflict_flag: false,
        low_light: false,
        report_count: 2,
        latest_epoch: nowEpoch - 4 * 60,
        reports: [
          {
            PK: "CELL#tdr1wy",
            SK: `REPORT#${nowEpoch - 240}#demo1`,
            fog_score: 81,
            bucket: "DENSE_FOG",
            epoch: nowEpoch - 240,
            votes_confirm: 3,
            votes_clear: 0,
            low_light: false,
            raw_url: densePair.raw,
            clahe_url: densePair.clahe,
          },
        ],
      },
      {
        pk: "CELL#tdr1m8",
        geohash6: "tdr1m8",
        corridor_name: "NICE Road South Corridor",
        lat: 12.8756,
        lon: 77.5415,
        fog_score: 58,
        bucket: "MODERATE",
        confidence: 0.52,
        conflict_flag: true,
        conflict_reason: "Conflicting recent CLEAR and FOG reports in cell",
        low_light: true,
        report_count: 2,
        latest_epoch: nowEpoch - 14 * 60,
        reports: [
          {
            PK: "CELL#tdr1m8",
            SK: `REPORT#${nowEpoch - 840}#demo2`,
            fog_score: 58,
            bucket: "MODERATE",
            epoch: nowEpoch - 840,
            votes_confirm: 1,
            votes_clear: 1,
            low_light: true,
            raw_url: modPair.raw,
            clahe_url: modPair.clahe,
          },
        ],
      },
      {
        pk: "CELL#tdr3d9",
        geohash6: "tdr3d9",
        corridor_name: "Kempegowda Airport Rd (Yelahanka)",
        lat: 13.142,
        lon: 77.619,
        fog_score: 14,
        bucket: "CLEAR",
        confidence: 0.88,
        conflict_flag: false,
        low_light: false,
        report_count: 1,
        latest_epoch: nowEpoch - 6 * 60,
        reports: [
          {
            PK: "CELL#tdr3d9",
            SK: `REPORT#${nowEpoch - 360}#demo3`,
            fog_score: 14,
            bucket: "CLEAR",
            epoch: nowEpoch - 360,
            votes_confirm: 2,
            votes_clear: 0,
            low_light: false,
            raw_url: clearPair.raw,
            clahe_url: clearPair.clahe,
          },
        ],
      },
    ];
  }

  function applyTimeWarp(corridor, offsetMinutes) {
    if (!offsetMinutes) {
      return corridor;
    }
    const factor = Math.pow(0.5, offsetMinutes / HALF_LIFE_MINUTES);
    const warpedConfidence = Math.max(
      0.25,
      Math.min(1.0, Number((corridor.confidence * factor).toFixed(3)))
    );
    return { ...corridor, confidence: warpedConfidence };
  }

  const map = L.map("map", { zoomControl: true }).setView(DEFAULT_CENTER, 11);
  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 18,
    attribution: "&copy; OpenStreetMap contributors",
  }).addTo(map);
  state.markersLayer = L.layerGroup().addTo(map);

  function updateModeBadge() {
    const badge = document.getElementById("mode-badge");
    if (state.apiBaseUrl) {
      badge.textContent = "LIVE AWS API";
      badge.className = "badge badge-live";
    } else {
      badge.textContent = "DEMO MODE";
      badge.className = "badge badge-demo";
    }
  }

  function renderPopupHtml(corridor) {
    const report = (corridor.reports && corridor.reports[0]) || {};
    const rawUrl = report.raw_url || makeSyntheticPreviewPair(corridor.bucket).raw;
    const claheUrl = report.clahe_url || makeSyntheticPreviewPair(corridor.bucket).clahe;
    const confPct = Math.round(corridor.confidence * 100);
    const conflictBadge = corridor.conflict_flag
      ? `<span class="pill pill-warn">CONFLICT</span>`
      : "";
    const nightBadge = corridor.low_light
      ? `<span class="pill pill-night">LOW_LIGHT_ESTIMATE</span>`
      : "";

    return `
      <div class="popup-card">
        <h3>${resolveCorridorName(corridor)}</h3>
        <div class="popup-badges">
          <span class="pill pill-${corridor.bucket}">${corridor.bucket} (${corridor.fog_score}/100)</span>
          <span class="pill" style="background:#e2e8f0">Confidence ${confPct}%</span>
          ${conflictBadge}
          ${nightBadge}
        </div>
        <div class="compare-box">
          <img src="${claheUrl}" alt="CLAHE enhanced road view" />
          <div class="compare-overlay">
            <img src="${rawUrl}" alt="Raw road camera frame" />
          </div>
          <span class="compare-label left">RAW</span>
          <span class="compare-label right">CLAHE</span>
        </div>
        <input
          type="range"
          min="0"
          max="100"
          value="50"
          class="compare-slider"
          aria-label="Compare raw frame vs CLAHE enhanced preview"
        />
        <div class="vote-row">
          <button type="button" class="vote-btn vote-confirm" data-vote="confirm" data-pk="${corridor.pk}" data-sk="${report.SK || ""}">
            Still foggy (${report.votes_confirm || 0})
          </button>
          <button type="button" class="vote-btn vote-clear" data-vote="clear" data-pk="${corridor.pk}" data-sk="${report.SK || ""}">
            Cleared up (${report.votes_clear || 0})
          </button>
        </div>
      </div>
    `;
  }

  function wirePopupInteractions(popupEl) {
    const slider = popupEl.querySelector(".compare-slider");
    const overlay = popupEl.querySelector(".compare-overlay");
    if (slider && overlay) {
      slider.addEventListener("input", (e) => {
        const rightClip = 100 - Number(e.target.value);
        overlay.style.clipPath = `inset(0 ${rightClip}% 0 0)`;
      });
    }

    popupEl.querySelectorAll(".vote-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const pk = btn.dataset.pk;
        const sk = btn.dataset.sk;
        const vote = btn.dataset.vote;
        await submitVote(pk, sk, vote);
      });
    });
  }

  function renderCorridors() {
    state.markersLayer.clearLayers();
    const listEl = document.getElementById("corridor-list");
    listEl.innerHTML = "";

    state.corridors.forEach((rawCorridor) => {
      const corridor = applyTimeWarp(rawCorridor, state.timeWarpMinutes);
      const color = BUCKET_COLORS[corridor.bucket] || "#38bdf8";
      const opacity = Math.max(0.25, Math.min(1.0, Number(corridor.confidence || 0.5)));

      const marker = L.circleMarker([corridor.lat, corridor.lon], {
        radius: 16,
        color,
        weight: 2,
        opacity,
        fillColor: color,
        fillOpacity: opacity,
      });

      marker.bindPopup(renderPopupHtml(corridor), { maxWidth: 330 });
      marker.on("popupopen", (ev) => {
        wirePopupInteractions(ev.popup.getElement());
      });
      marker.addTo(state.markersLayer);

      const card = document.createElement("div");
      card.className = "corridor-item";
      card.innerHTML = `
        <div class="corridor-item-head">
          <span>${resolveCorridorName(corridor)}</span>
          <span class="pill pill-${corridor.bucket}">${corridor.bucket}</span>
        </div>
        <div class="corridor-meta">
          <span>Score: ${corridor.fog_score}/100</span>
          <span>Conf: ${Math.round(corridor.confidence * 100)}%</span>
          ${corridor.conflict_flag ? '<span class="pill pill-warn">CONFLICT</span>' : ""}
          ${corridor.low_light ? '<span class="pill pill-night">LOW LIGHT</span>' : ""}
        </div>
      `;
      card.addEventListener("click", () => {
        map.setView([corridor.lat, corridor.lon], 13);
        marker.openPopup();
      });
      listEl.appendChild(card);
    });
  }

  async function loadCorridors() {
    updateModeBadge();
    if (!state.apiBaseUrl) {
      if (!state.corridors.length) {
        state.corridors = buildDemoCorridors(Math.floor(Date.now() / 1000));
      }
      renderCorridors();
      return;
    }

    try {
      const resp = await fetch(`${state.apiBaseUrl}/corridors`);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      state.corridors = data.corridors || [];
      renderCorridors();
    } catch (err) {
      console.warn("Falling back to demo data:", err);
      state.corridors = buildDemoCorridors(Math.floor(Date.now() / 1000));
      renderCorridors();
    }
  }

  async function submitVote(pk, sk, vote) {
    if (!state.apiBaseUrl) {
      state.corridors = state.corridors.map((c) => {
        if (c.pk !== pk) return c;
        const reports = (c.reports || []).map((r) => {
          if (r.SK !== sk) return r;
          return {
            ...r,
            votes_confirm: vote === "confirm" ? (r.votes_confirm || 0) + 1 : r.votes_confirm || 0,
            votes_clear: vote === "clear" ? (r.votes_clear || 0) + 1 : r.votes_clear || 0,
          };
        });
        const newConf = vote === "confirm" ? Math.min(1.0, c.confidence + 0.06) : Math.max(0.25, c.confidence - 0.12);
        return { ...c, confidence: Number(newConf.toFixed(3)), reports };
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

  // Wire controls
  document.querySelectorAll(".btn-chip[data-offset]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".btn-chip[data-offset]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.timeWarpMinutes = Number(btn.dataset.offset);
      renderCorridors();
    });
  });

  document.querySelectorAll(".btn-corridor").forEach((btn) => {
    btn.addEventListener("click", () => {
      map.setView([Number(btn.dataset.lat), Number(btn.dataset.lon)], Number(btn.dataset.zoom));
    });
  });

  const apiInput = document.getElementById("api-base-input");
  apiInput.value = state.apiBaseUrl;
  document.getElementById("save-api-btn").addEventListener("click", () => {
    state.apiBaseUrl = apiInput.value.trim().replace(/\/+$/, "");
    localStorage.setItem("fogrelay_api_base", state.apiBaseUrl);
    loadCorridors();
  });

  const dialog = document.getElementById("upload-dialog");
  document.getElementById("toggle-upload-btn").addEventListener("click", () => dialog.showModal());
  document.getElementById("close-upload-btn").addEventListener("click", () => dialog.close());

  document.getElementById("upload-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const statusEl = document.getElementById("upload-status");
    const fileInput = document.getElementById("upload-file");
    const file = fileInput.files[0];
    if (!file) return;

    const [latStr, lonStr, corridorName] = document.getElementById("upload-corridor").value.split(",");
    const lat = Number(latStr);
    const lon = Number(lonStr);

    if (!state.apiBaseUrl) {
      statusEl.textContent = "Demo mode: simulated upload accepted. Connect API URL for live S3/Lambda scoring.";
      setTimeout(() => dialog.close(), 1100);
      return;
    }

    try {
      statusEl.textContent = "Requesting presigned S3 upload URL...";
      const presignRes = await fetch(`${state.apiBaseUrl}/presign`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          lat,
          lon,
          corridor_name: corridorName,
          content_type: file.type || "image/jpeg",
        }),
      });
      if (!presignRes.ok) throw new Error("Presign request failed");
      const { upload_url } = await presignRes.json();

      statusEl.textContent = "Uploading frame to S3...";
      const putRes = await fetch(upload_url, {
        method: "PUT",
        headers: { "Content-Type": file.type || "image/jpeg" },
        body: file,
      });
      if (!putRes.ok) throw new Error("S3 upload failed");

      statusEl.textContent = "Uploaded! Waiting for AnalyzeFunction...";
      setTimeout(async () => {
        await loadCorridors();
        dialog.close();
      }, 2200);
    } catch (err) {
      statusEl.textContent = `Upload error: ${err.message}`;
    }
  });

  loadCorridors();
})();
