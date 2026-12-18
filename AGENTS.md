# FogRelay — Project Guardrails & Architecture Rules

## Cloud & Infrastructure
- **Target AWS Region:** `ap-south-1` (Mumbai).
- **Infrastructure as Code:** AWS SAM (`template.yaml`). Always validate with `sam validate --template template.yaml` (and `--lint` when available) before deployment.
- **Core Pipeline:**
  `Browser -> S3 Presigned PUT (raw/) -> S3 ObjectCreated -> Containerized Python Lambda (AnalyzeFunction) -> S3 CLAHE Preview (processed/) + DynamoDB Single Table`
- **Containerized CV Lambda:** `AnalyzeFunction` MUST run as a Docker container image (`backend/analyze/Dockerfile`, Python 3.11+ base image) bundling `opencv-python-headless` and `numpy`. Never package OpenCV as a ZIP Lambda layer.
- **DynamoDB Single-Table Schema:**
  - `PK = CELL#<geohash6>`
  - `SK = REPORT#<epoch>#<id>` for individual driver reports, or `SK = META#SUMMARY` for the aggregated cell corridor summary.
  - `TTL` attribute: `expires_at` (epoch seconds).
- **Scheduled Decay Job:** EventBridge Scheduler (`ScheduleV2`) triggers `DecayFunction` every 10 minutes to recalculate corridor confidence decay and conflict flags.
- **Frontend Hosting:** Static HTML/CSS/JS + Leaflet.js under `frontend/`, hosted on AWS Amplify with zero build step.

## Fog Scoring (`backend/analyze/fog_metrics.py`)
- Crop the **top 30%** of each frame (sky region) before running Dark Channel Prior (DCP) so overcast sky does not trigger false fog positives.
- Blend DCP transmission deficit with grayscale **Laplacian variance** (blur/edge loss) and **RMS contrast** into a normalized `fog_score` (`0–100`).
- Classify into four buckets: `CLEAR` (`0–24`), `HAZE` (`25–49`), `MODERATE` (`50–74`), `DENSE_FOG` (`75–100`).
- Detect low-luminance night frames explicitly and emit `low_light: true` / `LOW_LIGHT_ESTIMATE` flag.
- Generate and store a **CLAHE-enhanced preview image** (`processed/` in S3) for side-by-side popup inspection.

## Spatial & Decay Logic
- **Spatial Query:** Encode coordinates to **Precision-6 geohash** (`~1.2 km x 0.6 km`) and query `CELL#<geohash6>` plus all **8 neighboring cells**.
- **Decay Formula:** Exponential half-life (default **25 minutes**), weighted by `votes_confirm` and `votes_clear`, while flagging conflicting recent reports (`conflict_flag = true`) and reducing confidence accordingly.

## Security & Testing Guardrails
- **Zero Hardcoded Secrets:** Never hardcode, print, or commit AWS access keys, session tokens, PATs, or `.env` files.
- **CORS:** Explicitly configure CORS on both API Gateway (`HttpApi`) and the S3 bucket (`PUT`, `GET`, `HEAD`).
- **Verification:** Run `.venv\Scripts\pytest -q` (`moto`-mocked S3/DynamoDB + CV/decay unit tests) after every backend edit, and validate `template.yaml` before deploying.
