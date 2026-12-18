# FogRelay Sample Data

> **Synthetic Test Fixtures Notice:** The `synth_*.jpg` files in this folder are OpenCV-generated synthetic road scenes created strictly for automated unit tests and `fog-cv-bench` sanity checks.

## Action Needed: Add 6–8 Real Road Photos
Before calibrating final CV thresholds or recording your hackathon demo, drop **6–8 real road / dashcam / phone photos** into this folder (for example:
- 2 clear daytime highway frames
- 2 overcast-sky clear road frames
- 2 moderate/dense morning fog frames
- 1–2 night / low-light road frames

Then run the CV benchmark using the `fog-cv-bench` skill or:

```powershell
.venv\Scripts\python backend\analyze\fog_metrics.py sample_data --save-clahe sample_data\tmp_clahe
```
