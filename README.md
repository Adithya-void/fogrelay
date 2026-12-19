# FogRelay — Real-Time Road Fog Visibility Intelligence

FogRelay is a serverless, crowd-sourced highway fog visibility platform built for **AWS Winter Hacks (Dec 17–20, 2026)** targeting Indian highway corridors in `ap-south-1` (Mumbai). Drivers capture or upload road snapshots directly via S3 presigned URLs; a containerized OpenCV Lambda scores fog density using sky-cropped Dark Channel Prior (DCP), Laplacian sharpness, and RMS contrast, generates an enhanced preview (CLAHE), cross-checks live weather, and publishes confidence-decayed corridor maps to a zero-build Leaflet.js web app.

## Live Deployment (`ap-south-1`)
- **Web App (AWS Amplify):** `https://main.d2byenwprwo37r.amplifyapp.com`
- **HTTP API (API Gateway):** `https://d7y43adgij.execute-api.ap-south-1.amazonaws.com`
- **S3 Bucket:** `fogrelay-images-470441577081-ap-south-1`
- **DynamoDB Table:** `fogrelay-FogReportsTable-19SS1LGPS2QLW`

## Architecture

```mermaid
flowchart LR
    Browser["Wayfind Leaflet Client + Camera (AWS Amplify)"] -->|"1. POST /presign"| Presign["PresignFunction (Python 3.11)"]
    Browser -->|"2. Presigned PUT raw/"| S3["Amazon S3 Bucket (CORS + Events)"]
    S3 -->|"3. ObjectCreated"| Analyze["AnalyzeFunction (Container: OpenCV DCP + Enhanced Preview)"]
    Analyze -->|"4. Put processed/"| S3
    Analyze -->|"5. Write REPORT + META#SUMMARY"| DDB["DynamoDB Single Table (TTL expires_at)"]
    EB["EventBridge Scheduler (rate 10m)"] -->|"6. Decay & Conflict Check"| Decay["DecayFunction"]
    Decay --> DDB
    Browser -->|"7. GET /corridors & POST /vote"| Api["ApiFunction (Geohash6 + 8 neighbors)"]
    Api --> DDB
    Api -->|"Presigned GET raw/ & processed/"| S3
```

## Key Features
- **Sky-Cropped OpenCV DCP Scoring (`backend/analyze/fog_metrics.py`):** Drops the top 30% sky region to prevent overcast sky false positives, blends Dark Channel Prior transmission deficit with Laplacian variance and RMS contrast (`0–100` -> `CLEAR`, `HAZE`, `MODERATE`, `DENSE_FOG`), estimates visibility meters and advisory speed, emits explicit `LOW_LIGHT_ESTIMATE` flags for dark night frames, and outputs an enhanced preview (CLAHE) for human inspection.
- **Real-Time GPS & In-Browser Camera Capture:** Detects live browser location with Nominatim reverse geocoding, renders a dashed 3×3 precision-6 geohash grid (or pick any point by clicking the map), and ships a `getUserMedia` viewfinder with a top-30% sky-crop guide, client-side resize/compress, brightness pre-flight check, and live polling until Lambda finishes scoring.
- **Wayfind Departure-Board UI (`frontend/`):** Zero-build static HTML/CSS/JS + Leaflet.js on OpenStreetMap tiles (no map API key required), featuring:
  - Concise mission summary and high-contrast amber-on-ink corridor board (≥44px touch targets)
  - **`Raw vs Enhanced`** interactive before/after comparison slider inside every report inspector
  - **Cell Report Timeline** for multi-report geohash-6 cells
  - **Route Check** (`From` → `To`) highlighting the worst visibility cell along your drive
  - **Live Open-Meteo Cross-Check** (temperature, humidity, and dew-point spread — zero API key)
  - **Non-Mutating Decay Preview (`Now` / `+15m` / `+30m` / `+60m`)** with color desaturation, opacity fade (`0.25–1.0`), dashed borders, and `Stale` badges
  - One-tap **WhatsApp alert** text copy for commuter groups
- **Confidence Decay & Conflict Detection:** Exponential 25-minute half-life recalculated every 10 minutes by EventBridge Scheduler, weighted by `"Still foggy"` (`votes_confirm`) and `"Cleared up"` (`votes_clear`) votes, with conflict flagging when recent reports in the same cell disagree.

## Real Data & Test Fixtures
- Live DynamoDB/S3 corridors contain **real uploaded/captured photos only** (no synthetic seed rows). Open-licensed Wikimedia Commons reference photos are credited in [sample_data/ATTRIBUTION.md](sample_data/ATTRIBUTION.md).
- Small synthetic fixtures (`sample_data/synth_*.jpg`) are retained locally in the repo strictly for deterministic `fog-cv-bench` and `pytest` verification.

## Local Setup & Testing

```powershell
# Run unit + moto integration tests
.venv\Scripts\pytest -q

# Benchmark OpenCV scorer on sample_data/
.venv\Scripts\python backend\analyze\fog_metrics.py sample_data --save-clahe sample_data\tmp_clahe

# Validate AWS SAM template
sam validate --template template.yaml --region ap-south-1 --lint
```

To preview the frontend locally without deploying AWS resources (falls back cleanly when API is unreachable):

```powershell
python -m http.server 8080 --directory frontend
```

## Deployment (`ap-south-1`)

```powershell
sam build --use-container
sam deploy --guided
```

Host `frontend/` directly on **AWS Amplify** (zero build step) and point `API_BASE_URL` (or the UI's **Options → Backend API Endpoint** input) at your deployed `ApiEndpoint`.

## Honest Limitations
- **Nighttime Headlight Glare:** Oncoming high-beams and wet-road reflections in dark frames can inflate Dark Channel brightness; FogRelay flags dark frames (`mean_luminance < 45`) explicitly as `LOW_LIGHT_ESTIMATE` rather than claiming daytime accuracy.
- **Uniform Bright Surfaces:** Close-up bright concrete walls, white trucks, or tunnel exits filling the lower 70% of the frame can mimic low contrast and raise `fog_score`.
- **Thin-Mist Calibration:** Single-frame visual cues can score thin mist conservatively (for example, the Wikimedia Commons `A40 in Fog` reference photo scores `22 CLEAR`).
- **Single-Frame Camera Dependency:** Scoring relies on single-frame visual cues and crowd votes rather than dedicated roadside LiDAR/visibility sensors.

## AI Coding Tools Used
- **Google Antigravity** (used for workspace setup, AWS SAM & OpenCV backend scaffolding, automated test generation, MCP configuration, and UI polish).
