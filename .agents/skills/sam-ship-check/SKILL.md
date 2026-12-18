---
name: sam-ship-check
description: >-
  Pre-deployment verification for FogRelay AWS SAM: validate template.yaml,
  build containers, invoke AnalyzeFunction locally with a synthetic S3 event,
  run pytest (moto), and verify S3 and API Gateway CORS configuration.
---

# SAM Ship Check (`sam-ship-check`)

Use this skill before running `sam deploy` to verify infrastructure, container packaging, CORS, and tests.

## Steps

1. **Validate SAM Template:**
   ```powershell
   sam validate --template template.yaml --region ap-south-1 --lint
   ```
   (Use `aws-iac` MCP validation if additional CloudFormation checks are needed.)
2. **Verify CORS Configuration in `template.yaml`:**
   - Confirm `FogImagesBucket` defines `CorsConfiguration` allowing `PUT`, `GET`, `HEAD` and `AllowedOrigins`.
   - Confirm `FogRelayHttpApi` defines `CorsConfiguration` allowing `GET`, `POST`, `OPTIONS` and `AllowHeaders` (`content-type`, etc.).
3. **Build Container & Lambda Artifacts:**
   ```powershell
   sam build --use-container
   ```
   Ensure Docker Desktop WSL2 engine is running (`docker info`) before building.
4. **Local Synthetic S3 Invoke Check:**
   Generate a local S3 `ObjectCreated` event and invoke `AnalyzeFunction` locally (requires Docker):
   ```powershell
   sam local generate-event s3 put --bucket fogrelay-test --key raw/tdr1wy/1734520000_test.jpg | sam local invoke AnalyzeFunction --event -
   ```
5. **Run Full Test Suite (`moto` + unit tests):**
   ```powershell
   .venv\Scripts\pytest -q
   ```
   Confirm all tests pass with zero failures or skipped assertions.
