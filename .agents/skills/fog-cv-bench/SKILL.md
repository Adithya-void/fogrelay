---
name: fog-cv-bench
description: >-
  Benchmark backend/analyze/fog_metrics.py across images in sample_data/,
  verify CLAHE outputs, and flag scoring inversions where clear images score
  higher than dense fog.
---

# Fog CV Benchmark (`fog-cv-bench`)

Use this skill whenever calibrating `backend/analyze/fog_metrics.py` or testing new road photos in `sample_data/`.

## Steps

1. Run the CV scorer CLI across `sample_data/` using the project virtual environment:
   ```powershell
   .venv\Scripts\python backend\analyze\fog_metrics.py sample_data --save-clahe sample_data\tmp_clahe
   ```
2. Inspect the printed table containing:
   - Filename (synthetic vs. real road photo)
   - `fog_score` (`0–100`)
   - `bucket` (`CLEAR`, `HAZE`, `MODERATE`, `DENSE_FOG`)
   - `transmission_deficit`, `laplacian_var`, `rms_contrast`, `mean_luminance`
   - `low_light` flag
3. Verify that CLAHE preview JPEGs were generated in `sample_data\tmp_clahe\` and are non-empty valid images.
4. Check for **scoring inversions**:
   - Confirm clear-day samples score strictly lower than moderate-fog and dense-fog samples.
   - If any clear sample scores higher than a foggy sample (or triggers `MODERATE`/`DENSE_FOG`), inspect top-30% sky crop, dark-channel patch size, or blur/contrast weights before tuning.
5. Run the CV unit test suite to ensure no regressions:
   ```powershell
   .venv\Scripts\pytest tests\test_fog_metrics.py -q
   ```
