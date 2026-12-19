# FogRelay — Real-Time Road Fog Visibility Intelligence

FogRelay is a serverless, crowd-sourced highway fog visibility platform built for **AWS Winter Hacks (Dec 17–20, 2026)** targeting Indian highway corridors in `ap-south-1` (Mumbai). Drivers upload road snapshots directly via S3 presigned URLs; a containerized OpenCV Lambda scores fog density using sky-cropped Dark Channel Prior (DCP), Laplacian sharpness, and RMS contrast, generates a CLAHE-enhanced preview, and publishes confidence-decayed corridor maps to a zero-build Leaflet.js web app.

## Live Deployment (`ap-south-1`)
- **Web App (AWS Amplify):** `https://main.d2byenwprwo37r.amplifyapp.com`
- **HTTP API (API Gateway):** `https://d7y43adgij.execute-api.ap-south-1.amazonaws.com`
- **S3 Bucket:** `fogrelay-images-470441577081-ap-south-1`
- **DynamoDB Table:** `fogrelay-FogReportsTable-19SS1LGPS2QLW`

## Architecture

```mermaid
flowchart LR
    Browser["Leaflet.js Web Client (AWS Amplify)"] -->|"1. POST /presign"| Presign["PresignFunction (Python 3.11)"]
    Browser -->|"2. Presigned PUT raw/"| S3["Amazon S3 Bucket (CORS + Events)"]
    S3 -->|"3. ObjectCreated"| Analyze["AnalyzeFunction (Container: OpenCV DCP + CLAHE)"]
    Analyze -->|"4. Put CLAHE processed/"| S3
    Analyze -->|"5. Write REPORT + META#SUMMARY"| DDB["DynamoDB Single Table (TTL expires_at)"]
    EB["EventBridge Scheduler (rate 10m)"] -->|"6. Decay & Conflict Check"| Decay["DecayFunction"]
    Decay --> DDB
    Browser -->|"7. GET /corridors & POST /vote"| Api["ApiFunction (Geohash6 + 8 neighbors)"]
    Api --> DDB
    Api -->|"Presigned GET raw/ & processed/"| S3
```

## Key Features
- **Sky-Cropped OpenCV DCP Scoring (`backend/analyze/fog_metrics.py`):** Drops the top 30% sky region to prevent overcast sky false positives, blends Dark Channel Prior transmission deficit with Laplacian variance and RMS contrast (`0–100` -> `CLEAR`, `HAZE`, `MODERATE`, `DENSE_FOG`), emits explicit `LOW_LIGHT_ESTIMATE` flags for dark night frames, and outputs a CLAHE-enhanced preview.
- **Spatial Precision-6 Geohash Grid:** Queries the driver's cell plus all 8 neighboring cells (`CELL#<geohash6>`).
- **Confidence Decay & Conflict Detection:** Exponential 25-minute half-life weighted by `"Still foggy"` (`votes_confirm`) and `"Cleared up"` (`votes_clear`) votes, with conflict flagging when recent reports disagree.
- **Zero-Build Frontend (`frontend/`):** Static HTML/CSS/JS + Leaflet.js map centered on Bengaluru corridors (Hosur Rd / Electronic City Elevated Expy, NICE Road, Kempegowda Airport Rd) with confidence-linked marker opacity (`0.25–1.0`), raw-vs-CLAHE comparison slider popups, and a non-mutating **Time-Warp (+15 / +30 / +60 min)** decay preview.

## Local Setup & Testing

```powershell
# Activate virtual environment and run unit + moto integration tests
.venv\Scripts\pytest -q

# Benchmark OpenCV scorer on sample_data/
.venv\Scripts\python backend\analyze\fog_metrics.py sample_data --save-clahe sample_data\tmp_clahe

# Validate AWS SAM template
sam validate --template template.yaml --region ap-south-1
```

To preview the frontend locally without deploying AWS resources (runs in Demo Mode automatically):

```powershell
python -m http.server 8080 --directory frontend
```

## Deployment (`ap-south-1`)

```powershell
sam build --use-container
sam deploy --guided
```

Host `frontend/` directly on **AWS Amplify** (zero build step) and paste your deployed `ApiEndpoint` output into the UI's **Backend API Endpoint** box.

## Honest Limitations
- **Nighttime Headlight Glare:** Oncoming high-beams and wet-road reflections in dark frames can inflate Dark Channel brightness; FogRelay flags dark frames (`mean_luminance < 45`) explicitly as `LOW_LIGHT_ESTIMATE` rather than claiming daytime accuracy.
- **Uniform Bright Surfaces:** Close-up bright concrete walls, white trucks, or tunnel exits filling the lower 70% of the frame can mimic low contrast and raise `fog_score`.
- **Single-Frame Camera Dependency:** Scoring relies on single-frame visual cues and driver crowd votes rather than dedicated roadside LiDAR/visibility sensors.

## AI Coding Tools Used
- **Google Antigravity** (used for workspace setup, AWS SAM & OpenCV backend scaffolding, test generation, and Antigravity customization rules/skills).
